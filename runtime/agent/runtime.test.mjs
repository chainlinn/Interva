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
import { Fault, Waiting } from './queue.mjs';
import { Conversation, Phrases, reply, route } from './dialog.mjs';
import { roleAgent } from './interview-config.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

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

test('select only matching Tencent audio streams on this instance, with no fixed indexes', () => {
  const media = {
    client: '73',
    properties: { 'application.name': 'Wemeet VoiceEngine', 'application.process.binary': 'wemeetapp' },
  };
  const snapshot = {
    sinks: [{ name: 'interva_speaker', index: 15 }],
    sources: [{ name: 'interva_mic', index: 9 }],
    sink_inputs: [{ ...media, index: 12, sink: 15 }],
    source_outputs: [{ ...media, index: 13, source: 9 }],
  };
  assert.deepEqual(route(snapshot), { id: '73:12', reason: '' });
  snapshot.sources[0].mute = true;
  assert.equal(route(snapshot).reason, 'mic_muted');
  snapshot.sources[0].mute = false;
  snapshot.source_outputs[0].corked = true;
  assert.equal(route(snapshot).reason, 'client_muted');
  snapshot.source_outputs = [];
  assert.equal(route(snapshot).reason, 'client_muted');
  snapshot.sink_inputs[0].sink = 8;
  assert.equal(route(snapshot), null);
});

async function until(ok) {
  for (let n = 0; n < 300; n++) {
    if (ok()) return;
    await sleep(5);
  }
  assert.fail('timed out waiting for a conversation transition');
}

test('incremental speech keeps numbers intact and flushes short tails', () => {
  const p = new Phrases();
  assert.deepEqual(p.push('总共是3.'), []);
  assert.deepEqual(p.push('14万元。下一步'), ['总共是3.14万元。']);
  assert.deepEqual(p.push('呢？', true), ['下一步呢？']);
  const english = new Phrases();
  assert.deepEqual(english.push('One simple example. More'), ['One simple example.']);
  assert.deepEqual(english.push(' text!', true), ['More text!']);
  const long = new Phrases().push('长'.repeat(250), true);
  assert.equal(long.join('').length, 240);
  assert.ok(long[0].length <= 18);
});

function mockDialog(t, answer) {
  const ctx = { media: { id: 'first', reason: 'mic_muted' }, spoken: [], reads: 0, discarded: 0, heard: [] };
  ctx.dialog = new Conversation({
    gateway: { config: {} },
    preferences: { values: {} },
    poll: 5,
    probe: async () => ctx.media,
    answer,
    audio: async (p, { signal, produce } = {}) => {
      if (p.op === 'discard') {
        ctx.discarded++;
        return {};
      }
      if (p.op === 'stream') {
        await produce((text) => ctx.spoken.push(text), signal);
        return { played: true };
      }
      assert.equal(p.op, 'listen');
      ctx.reads++;
      if (ctx.reads === 1) throw new Fault('listen_timeout');
      while (!ctx.heard.length) await sleep(2, undefined, { signal });
      return { text: ctx.heard.shift() };
    },
  });
  t.after(() => ctx.dialog.stop());
  return ctx;
}

test('one loop, two conversation turns, silent timeout, pause, resume, then leave', async (t) => {
  const lengths = [];
  const c = mockDialog(t, async (_g, _p, msgs) => {
    lengths.push(msgs.length);
    return { role: 'assistant', content: [{ type: 'text', text: 'private response' }] };
  });
  await Promise.all([c.dialog.start(), c.dialog.start()]);
  assert.equal(c.dialog.status().phase, 'paused');
  assert.equal(c.dialog.status().reason, 'mic_muted');
  assert.equal(c.reads, 0);
  c.media.reason = '';
  await until(() => c.dialog.status().phase === 'listening');
  assert.equal(c.dialog.status().reason, '');
  c.heard.push('private one', 'private two');
  await until(() => c.dialog.status().turns === 2);
  assert.deepEqual(lengths, [1, 3]);
  assert.equal(c.reads, 4);
  assert.doesNotMatch(JSON.stringify(c.dialog.status()), /private/);
  c.media.reason = 'mic_muted';
  await until(() => c.dialog.status().phase === 'paused' && c.discarded === 1);
  const before = c.reads;
  c.heard.push('after pause');
  await sleep(20);
  assert.equal(c.reads, before);
  c.media.reason = '';
  await until(() => c.dialog.status().turns === 3);
  c.media = null;
  await until(() => !c.dialog.status().enabled);
  assert.equal(c.dialog.status().reason, 'meeting_ended');
  c.media = { id: 'new', reason: '' };
  c.heard.push('new meeting');
  await c.dialog.start();
  await until(() => c.dialog.status().turns === 1);
  assert.equal(lengths.at(-1), 1);
  await c.dialog.stop();
  assert.equal(c.dialog.status().enabled, false);
});

test('playback can begin before the model completes and speech order is stable', async (t) => {
  let finish;
  const c = mockDialog(t, async (_g, _p, _messages, _signal, emit) => {
    await emit('第一段回答。');
    await new Promise((resolve) => {
      finish = resolve;
    });
    await emit('再补充一点。');
    return { role: 'assistant', content: [{ type: 'text', text: '第一段回答。再补充一点。' }] };
  });
  c.media.reason = '';
  c.heard.push('test');
  await c.dialog.start();
  await until(() => !!finish);
  assert.deepEqual(c.spoken, ['第一段回答。']);
  assert.equal(c.dialog.status().turns, 0);
  finish();
  await until(() => c.dialog.status().turns === 1);
  assert.deepEqual(c.spoken, ['第一段回答。', '再补充一点。']);
  assert.doesNotMatch(JSON.stringify(c.dialog.status()), /回答|补充|test/);
});

test('changed stream and operator stop discard in-flight model responses', async (t) => {
  for (const action of ['stop', 'change']) {
    let release;
    const c = mockDialog(
      t,
      async () =>
        new Promise((r) => {
          release = r;
        }),
    );
    c.media.reason = '';
    c.heard.push('private');
    await c.dialog.start();
    await until(() => c.dialog.status().phase === 'thinking');
    if (action === 'change') c.media.id = 'other';
    const stopped = action === 'stop' ? c.dialog.stop() : Promise.resolve();
    release({ role: 'assistant', content: [{ type: 'text', text: 'late' }] });
    await stopped;
    await until(() => !c.dialog.status().enabled);
    assert.deepEqual(c.spoken, []);
  }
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

test('direct provider requests include the right system instructions without mixing roles', async (t) => {
  const requests = [];
  const http = createServer(async (req, res) => {
    requests.push(JSON.parse(await new Response(req).text()));
    const delta = { role: 'assistant', content: '{"ok":true}' };
    const chunk = {
      id: 'test',
      object: 'chat.completion.chunk',
      model: 'demo',
      created: 123,
      choices: [{ index: 0, delta, finish_reason: 'stop' }],
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  const gateway = { config: { base_url: `http://127.0.0.1:${http.address().port}/v1`, model: 'demo' } };
  const signal = AbortSignal.timeout(5000);
  const senders = ['scheduler', 'interviewer'];
  for (const role of senders) {
    const ask = roleAgent(gateway, role, role);
    assert.deepEqual(await ask(`${role}-instruction`, { example: role }, signal), { ok: true });
  }
  await reply(
    gateway,
    { prompt: 'dialog-instruction', max_tokens: 100, timeout: 5 },
    [{ role: 'user', content: 'sample', timestamp: Date.now() }],
    signal,
    () => {},
  );
  assert.equal(requests.length, 3);
  for (const [i, name] of [...senders, 'dialog'].entries()) {
    const { messages, tools } = requests[i];
    assert.deepEqual(
      messages.map((m) => m.role),
      ['system', 'user'],
    );
    assert.ok(messages[0].content.includes(`${name}-instruction`));
    assert.ok(!tools?.length);
    if (i < 2) {
      assert.equal(requests[i].model, name);
      assert.deepEqual(JSON.parse(messages[1].content), { example: name });
    }
  }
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
