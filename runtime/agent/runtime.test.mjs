import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from './server.mjs';
import { taskFiles } from './tools.mjs';
import { runJoin } from './join.mjs';
import { Waiting } from './queue.mjs';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'interva-')));
  const start = () => new Runtime(dir, dir);
  let runtime = start();
  t.after(() => {
    runtime.queue.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    runtime,
    restart() {
      runtime.queue.db.close();
      runtime = start();
      return runtime;
    },
  };
}

test('retry, recovery, deadlines and cancellation survive a fresh process', async (t) => {
  const f = fixture(t);
  const q = f.runtime.queue;
  const spec = { text: 'check', after: 3600, request_id: 'test' };
  const first = q.submit(spec);
  assert.equal(q.submit(spec).task_id, first.task_id);
  assert.throws(() => q.submit({ ...spec, text: 'new' }), /request_id_conflict/);
  assert.equal(q.claim(), null);
  const running = q.submit({ text: 'next' });
  assert.equal(q.claim().id, running.task_id);
  const again = f.restart();
  assert.equal(again.queue.get(running.task_id).reason, 'runtime_interrupted');
  assert.equal(again.queue.get(first.task_id).state, 'queued');
  await again.dispatch({ op: 'task cancel', id: first.task_id });
  assert.equal(again.queue.get(first.task_id).state, 'cancelled');
  assert.equal(again.queue.submit(spec).state, 'cancelled');
});

test('missing gateway pauses, manual retry is explicit', async (t) => {
  const { runtime } = fixture(t);
  const task = await runtime.dispatch({ op: 'task submit', text: 'test' });
  await runtime.tick();
  assert.equal(runtime.queue.get(task.task_id).reason, 'model_required');
  assert.equal((await runtime.dispatch({ op: 'task resume', id: task.task_id })).state, 'queued');
  await assert.rejects(
    runtime.dispatch({ op: 'task submit', text: 'hi', require_tools: ['shell'] }),
    /invalid_tool/,
  );
  await assert.rejects(runtime.dispatch({ op: 'shell' }), /unsupported_action/);
});

test('voice is opt-in, persisted and part of the idempotency key', async (t) => {
  const f = fixture(t);
  const spec = { text: 'test', request_id: 'audio-test', require_tools: ['speak'] };
  await assert.rejects(f.runtime.dispatch({ op: 'task submit', ...spec }), /invalid_tool/);
  await assert.rejects(f.runtime.dispatch({ op: 'ask', audio: true, text: 'test' }), /voice_not_enabled/);
  assert.deepEqual((await f.runtime.dispatch({ op: 'tools' })).optional_voice, []);
  const { task_id } = f.runtime.queue.submit({ ...spec, audio: true });
  const { queue } = f.restart();
  assert.equal(queue.get(task_id).audio, true);
  assert.throws(() => queue.submit(spec), /request_id_conflict/);
  assert.doesNotMatch(JSON.stringify(queue.list()), /audio-test|speak/);
});

test('join requires explicit CLI authorization and does not leak meeting codes', async (t) => {
  const { runtime } = fixture(t);
  const req = { op: 'join', code: '123456789', request_id: 'case1' };
  await assert.rejects(runtime.dispatch(req), /voice_not_enabled/);
  const spec = { kind: 'join', text: req.code, request_id: req.request_id, after: 30 };
  const first = runtime.queue.submit(spec);
  assert.equal(runtime.queue.submit(spec).task_id, first.task_id);
  assert.throws(() => runtime.queue.submit({ ...spec, text: '999999999' }), /request_id_conflict/);
  assert.throws(() => runtime.queue.submit({ ...spec, text: '123&url=x' }), /invalid_task/);
  assert.equal(runtime.queue.claim(), null);
  const view = await runtime.dispatch({ op: 'task get', id: first.task_id });
  assert.equal(view.kind, 'join');
  assert.doesNotMatch(JSON.stringify([view, runtime.queue.list(), runtime.queue.logs()]), /123456789/);
  await runtime.dispatch({ op: 'task cancel', id: first.task_id });
  assert.equal(runtime.queue.get(first.task_id).state, 'cancelled');
});

test('join only succeeds after two matching observations, never on launcher exit', async () => {
  const events = [];
  const drive = (views, sent = false) =>
    runJoin({
      code: '123456789',
      sent,
      event: (e) => events.push(e),
      wait: async () => {},
      driver: async (action) => {
        assert.equal(action, sent ? 'status' : 'join');
        sent = true;
        const next = views.shift();
        return typeof next === 'string' ? { state: next, mic_muted: true } : next;
      },
    });
  await assert.rejects(
    drive(['login_required']),
    (e) => e instanceof Waiting && e.message === 'meeting_login_required',
  );
  assert.deepEqual(events, []);
  const hit = { state: 'in_meeting', mic_muted: true, target_verified: true };
  const result = await drive(['submitted', 'connecting', 'waiting_room', hit, hit]);
  assert.deepEqual(JSON.parse(result), hit);
  assert.deepEqual(events, ['join_sent', 'join_connecting', 'join_waiting_room', 'join_in_meeting']);
  await assert.rejects(drive(['submitted', 'password_required']), /meeting_password_required/);
  await assert.rejects(drive(['submitted', { ...hit, target_verified: false }]), /meeting_code_mismatch/);
  await assert.rejects(drive(['submitted', { ...hit, mic_muted: false }]), /meeting_mute_unverified/);
  await assert.rejects(drive(['submitted', ...Array(8).fill('home')]), /meeting_join_unconfirmed/);
  await assert.rejects(drive(['in_meeting']), /already_in_meeting/);
  await assert.rejects(drive(['in_meeting', 'in_meeting'], true), /meeting_target_unverified/);
  assert.deepEqual(JSON.parse(await drive([hit, hit], true)), hit);
});

test('computer audio requires a fresh join, only connects once', async () => {
  const actions = [];
  const states = ['submitted', 'audio_choice', 'connecting', 'audio_choice'];
  await assert.rejects(
    runJoin({
      code: '123456789',
      sent: false,
      event() {},
      wait: async () => {},
      driver: async (action) => {
        actions.push(action);
        return { state: states.shift() };
      },
    }),
    /meeting_audio_choice/,
  );
  assert.deepEqual(actions, ['join', 'status', 'connect', 'status']);
});

test('public settings redact the model key and bind keep to the original endpoint', async (t) => {
  const f = fixture(t);
  const input = {
    op: 'model configure',
    base_url: 'https://example.org/v1/',
    model: 'example',
    key_mode: 'replace',
    api_key: 'local-test-secret',
  };
  const saved = await f.runtime.dispatch(input);
  assert.equal(saved.has_key, true);
  assert.equal(saved.base_url, 'https://example.org/v1');
  assert.doesNotMatch(JSON.stringify(saved), /local-test-secret/);
  const keep = { ...input, key_mode: 'keep', model: 'other', api_key: undefined };
  await assert.rejects(
    f.runtime.dispatch({ ...keep, base_url: 'https://example.net/v1' }),
    /gateway_key_required/,
  );
  await f.runtime.dispatch(keep);
  assert.equal(f.runtime.gateway.config.api_key, 'local-test-secret');
  const cfg = { op: 'agent configure', prompt: 'speak briefly', timeout: 240, max_tokens: 800 };
  await f.runtime.dispatch(cfg);
  await assert.rejects(f.runtime.dispatch({ ...cfg, timeout: 9 }), /invalid_agent_settings/);
  const runtime = f.restart();
  const settings = await runtime.dispatch({ op: 'settings' });
  assert.equal(settings.model.model, 'other');
  assert.doesNotMatch(JSON.stringify(settings), /local-test-secret/);
  assert.equal(settings.agent.prompt, cfg.prompt);
  assert.equal(settings.agent.max_tokens, 800);
  assert.equal(statSync(runtime.preferences.path).mode & 0o777, 0o600);
  assert.equal((await runtime.dispatch({ ...input, key_mode: 'none' })).has_key, false);
});

test('workspace and gateway isolation', async (t) => {
  const { dir, runtime } = fixture(t);
  const { task_id: id } = runtime.queue.submit({ text: 'private prompt' });
  const files = taskFiles(dir, id);
  files.write('report.md', 'ok');
  assert.equal(files.read('report.md').toString(), 'ok');
  assert.throws(() => files.write('report.md', 'overwrite'), /file_exists/);
  assert.throws(() => files.read('../state.db'), /invalid_filename/);
  await assert.rejects(
    runtime.dispatch({ op: 'model set', base_url: 'http://person:pass@example.org', model: 'bad' }),
    /invalid_gateway/,
  );
  await runtime.dispatch({
    op: 'model set',
    base_url: 'http://127.0.0.1:9000/v1',
    model: 'demo',
    api_key: 'test-secret',
  });
  assert.equal(statSync(runtime.gateway.path).mode & 0o777, 0o600);
  symlinkSync(runtime.gateway.path, join(dir, 'tasks', id, 'test.json'));
  assert.throws(() => files.read('test.json'));
  const safe = JSON.stringify([runtime.gateway.status(), runtime.queue.list(), runtime.queue.logs()]);
  assert.doesNotMatch(safe, /test-secret|private prompt|127\.0\.0\.1/);
});

// Exercise Pi's actual tool-call protocol against a loopback transport fixture.
test('real Pi loop, tool evidence, sanitized events and missing evidence', async (t) => {
  const { runtime, dir } = fixture(t);
  let count = 0;
  const http = createServer(async (req, res) => {
    const payload = JSON.parse(await new Response(req).text());
    assert.equal(req.headers.authorization, 'Bearer test-only');
    assert.equal(req.url, '/v1/chat/completions');
    assert.ok(payload.tools.every((tool) => !['speak', 'listen', 'interrupt'].includes(tool.function.name)));
    const first = ++count === 1;
    if (first) assert.equal(payload.tool_choice.function.name, 'workspace_write');
    const delta = first
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'testcall',
              type: 'function',
              function: {
                name: 'workspace_write',
                arguments: JSON.stringify({ name: 'report.md', content: 'verified' }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'done' };
    const chunk = {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'test',
      created: 123,
      choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  runtime.gateway.set({
    base_url: `http://127.0.0.1:${http.address().port}/v1`,
    model: 'test',
    api_key: 'test-only',
  });
  const { task_id: id } = await runtime.dispatch({
    op: 'task submit',
    text: 'write private report',
    require_tools: ['workspace_write'],
  });
  await runtime.tick();
  assert.equal(runtime.queue.get(id).state, 'succeeded');
  assert.equal(taskFiles(dir, id).read('report.md').toString(), 'verified');
  assert.equal(count, 2);
  assert.doesNotMatch(JSON.stringify(runtime.queue.logs(id)), /private report|test-only|verified/);
  const next = runtime.queue.submit({ text: 'report' });
  await runtime.tick();
  assert.equal(runtime.queue.get(next.task_id).reason, 'missing_tool_evidence');
});
