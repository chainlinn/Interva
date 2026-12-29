import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Queue, Fault, Waiting } from './queue.mjs';
import { Gateway, AgentPreferences, runPi } from './agent.mjs';
import { taskFiles, names, authStatus, schedule, capabilities } from './tools.mjs';
import { voice, voiceEnabled, voiceNames } from './voice.mjs';
import { desktop, runJoin } from './join.mjs';
import { Conversation } from './dialog.mjs';
import { Interviews } from './interviews.mjs';

// This runtime owns the queue even if every management connection disappears.
export class Runtime {
  constructor(root, home) {
    this.root = root;
    this.queue = new Queue(root);
    this.gateway = new Gateway(home);
    this.preferences = new AgentPreferences(home);
    this.dialog = new Conversation({ gateway: this.gateway, preferences: this.preferences });
    this.talkStarting = false;
    this.current = null;
    this.testing = false;
    this.interviews = new Interviews(this, home);
  }

  async tick() {
    if (this.current || this.testing || this.talkStarting || this.interviews.occupied) return;
    const task = this.queue.claim();
    if (!task) return;
    const abort = new AbortController();
    this.current = { id: task.id, kind: task.kind, abort };
    const preferences = this.preferences.values;
    const timer = setTimeout(
      () => abort.abort(),
      ['join', 'check'].includes(task.kind) ? 180000 : preferences.timeout * 1000,
    );
    const event = (type, tool) => this.queue.event(task.id, type, tool);
    try {
      const files = taskFiles(this.root, task.id);
      let result;
      if (task.kind === 'join') {
        if (!voiceEnabled) throw new Waiting('voice_not_enabled');
        if (task.audio && !this.gateway.config) throw new Waiting('model_required');
        if (this.dialog.status().enabled) throw new Fault('already_in_meeting');
        result = await runJoin({
          code: task.text,
          signal: abort.signal,
          event,
          sent: this.queue.logs(task.id).some((e) => e.type === 'join_sent'),
        });
        abort.signal.throwIfAborted();
        // The call outlives its join task and never owns the queue. A normal join
        // observes device state only until the operator releases the mic.
        await this.dialog.start();
        if (abort.signal.aborted) {
          await this.dialog.stop();
          abort.signal.throwIfAborted();
        }
        if (task.audio) {
          try {
            abort.signal.throwIfAborted();
            await desktop('unmute', '', abort.signal);
            abort.signal.throwIfAborted();
          } catch (err) {
            await this.dialog.stop();
            await desktop('mute').catch(() => {});
            throw err;
          }
          result = JSON.stringify({ ...JSON.parse(result), mic_muted: false, dialog: true });
        }
        event(task.audio ? 'dialog_started' : 'dialog_armed');
      } else if (task.kind === 'check') {
        // Explicit offline diagnostic. Never presented as a model-generated result.
        const tools = capabilities(files);
        async function run(name, args = {}) {
          event('tool_start', name);
          const output = await tools[name][2](args, abort.signal);
          event('tool_ok', name);
          return output;
        }
        const status = await run('meeting_status');
        const clip = await run('meeting_screenshot');
        result = JSON.stringify({ ...status, screenshot: clip.file });
        await run('workspace_write', { name: 'report.json', content: result });
      } else {
        if (task.audio && this.dialog.ownsAudio()) throw new Fault('dialog_active');
        result = await runPi({
          gateway: this.gateway,
          text: task.text,
          files,
          event,
          signal: abort.signal,
          requireTools: task.require_tools,
          grounded: task.kind === 'agent',
          audio: task.audio === true,
          preferences,
        });
      }
      if (abort.signal.aborted) throw new Fault('task_timeout');
      this.queue.finish(task.id, 'succeeded', null, result);
    } catch (e) {
      const reason = abort.signal.aborted
        ? 'task_timeout'
        : e instanceof Fault
          ? e.message
          : 'execution_failed';
      this.queue.finish(task.id, e instanceof Waiting ? 'waiting_for_user' : 'failed', reason);
    } finally {
      clearTimeout(timer);
      this.current = null;
    }
  }

  async dispatch(p) {
    const q = this.queue;
    if (!p || typeof p !== 'object') throw new Fault('invalid_request');
    if (typeof p.op === 'string' && p.op.startsWith('interview ')) return this.interviews.dispatch(p);
    if (
      this.interviews.occupied &&
      [
        'join',
        'talk start',
        'mic unmute',
        'speak',
        'listen',
        'model configure',
        'model set',
        'model clear',
        'model test',
      ].includes(p.op)
    )
      throw new Fault('interview_busy');
    const permitted = voiceEnabled && p.audio === true ? [...names, ...voiceNames] : names;
    if (p.audio === true && !voiceEnabled) throw new Fault('voice_not_enabled');
    switch (p.op) {
      case 'meeting status':
        return desktop('status');
      case 'join':
        if (!voiceEnabled) throw new Fault('voice_not_enabled');
        if (typeof p.code !== 'string' || !/^[0-9]{9,11}$/.test(p.code))
          throw new Fault('invalid_meeting_code');
        return q.submit({
          kind: 'join',
          text: p.code,
          after: p.after,
          at: p.at,
          request_id: p.request_id,
          audio: p.audio === true,
        });
      case 'talk status':
        return this.dialog.status();
      case 'talk stop':
        if (this.current?.kind === 'join' || this.talkStarting) throw new Fault('join_in_progress');
        return this.dialog.stop();
      case 'talk start': {
        if (!voiceEnabled) throw new Fault('voice_not_enabled');
        if (this.current || this.testing || this.talkStarting) throw new Fault('agent_busy');
        if (!this.gateway.config) throw new Fault('model_required');
        this.talkStarting = true;
        try {
          if (!this.dialog.status().enabled && (await desktop('status')).state !== 'in_meeting')
            throw new Fault('meeting_not_confirmed');
          await this.dialog.start();
          await desktop('unmute');
          return this.dialog.status();
        } finally {
          this.talkStarting = false;
        }
      }
      case 'mic mute':
      case 'mic unmute':
        if (!voiceEnabled) throw new Fault('voice_not_enabled');
        if (this.current?.kind === 'join' && p.op === 'mic unmute') throw new Fault('join_in_progress');
        if (p.op === 'mic mute') {
          this.dialog.pause();
          const result = await desktop('mute');
          this.dialog.pause();
          return result;
        }
        return desktop('unmute');
      case 'audio status':
        return { ...(await voice({ op: 'status' })), dialog: this.dialog.status() };
      case 'audio test':
        return voice({ op: 'test' });
      case 'speak':
      case 'listen':
        if (this.dialog.ownsAudio()) throw new Fault('dialog_active');
        return voice(p);
      case 'interrupt':
        return voice(p);
      case 'ping':
        return { ready: true };
      case 'status':
        return {
          state: this.current || this.interviews.occupied ? 'running' : 'idle',
          current_task: this.current?.id || '',
          dialog: voiceEnabled ? this.dialog.status() : undefined,
          ...this.gateway.status(),
          tmeet: await authStatus(),
          voice: voiceEnabled
            ? await voice({ op: 'local_status' }).catch(() => ({ output: 'offline' }))
            : undefined,
          tasks: q.list(8),
          events: q.logs(),
        };
      case 'tools':
        return { tools: names, optional_voice: voiceEnabled ? voiceNames : [] };
      case 'settings':
        return {
          model: this.gateway.publicConfig(),
          agent: this.preferences.values,
          tools: names,
          optional_voice: voiceEnabled ? voiceNames : [],
          voice_enabled: voiceEnabled,
        };
      case 'agent configure':
        return this.preferences.save(p);
      case 'model configure':
        if (this.dialog.ownsAudio()) throw new Fault('dialog_active');
        if (this.current || this.testing) throw new Fault('agent_busy');
        return this.gateway.configure(p);
      case 'model status':
        return {
          ...this.gateway.status(),
          endpoint: this.gateway.config ? new URL(this.gateway.config.base_url).origin : '',
          has_key: !!this.gateway.config?.api_key,
        };
      case 'model set':
      case 'model clear':
        if (this.dialog.ownsAudio()) throw new Fault('dialog_active');
        if (this.current || this.testing) throw new Fault('agent_busy');
        if (p.op === 'model set') this.gateway.set(p);
        else this.gateway.clear();
        return this.gateway.status();
      case 'model test':
        if (this.current || this.testing) throw new Fault('agent_busy');
        this.testing = true;
        try {
          await runPi({
            gateway: this.gateway,
            text: 'Reply OK',
            check: true,
            signal: AbortSignal.timeout(30000),
          });
          return this.gateway.status();
        } finally {
          this.testing = false;
        }
      case 'ask':
        return q.submit({ ...p, kind: 'ask' });
      case 'task submit':
        if (
          p.require_tools !== undefined &&
          (!Array.isArray(p.require_tools) ||
            p.require_tools.length > permitted.length ||
            p.require_tools.some((name) => !permitted.includes(name)))
        )
          throw new Fault('invalid_tool');
        return q.submit({ ...p, kind: 'agent' });
      case 'task check':
        return q.submit({ ...p, kind: 'check', text: 'offline_health_check' });
      case 'task get': {
        const task = q.get(p.id);
        let artifacts = [];
        try {
          artifacts = readdirSync(join(this.root, 'tasks', task.id)).filter((f) =>
            /^[a-zA-Z0-9_-]{1,64}\.(md|txt|json|png)$/.test(f),
          );
        } catch {}
        if (task.kind === 'join') delete task.text;
        return { ...task, artifacts };
      }
      case 'task list':
        return { tasks: q.list() };
      case 'task logs':
        return { events: q.logs(p.id) };
      case 'task resume':
        return q.resume(p.id);
      case 'task cancel': {
        const task = q.finish(p.id, 'cancelled', 'cancelled_by_user');
        if (this.current?.id === p.id) this.current.abort.abort();
        return task;
      }
      case 'task file': {
        const id = q.get(p.id).id;
        try {
          const body = taskFiles(this.root, id).read(p.file, true);
          return { content: body.toString('base64') };
        } catch {
          throw new Fault('artifact_unavailable');
        }
      }
      case 'tmeet status':
        return { tmeet: await authStatus() };
      case 'tmeet list':
        return { meetings: await schedule() };
      case 'tmeet get':
        return { meetings: await schedule(p.id) };
      default:
        throw new Fault('unsupported_action');
    }
  }
}

function main() {
  process.umask(0o077);
  const runtime = new Runtime('/workspace', '/home/meeting');
  const socket = '/tmp/interva/agent.sock';
  rmSync(socket, { force: true });
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.url !== '/rpc' || req.method !== 'POST') throw new Fault('invalid_request');
      let buf = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        buf += chunk;
        if (buf.length > 16 * 1024 * 1024) throw new Fault('request_too_large');
      }
      const request = JSON.parse(buf);
      if (request?.op !== 'interview submit' && Buffer.byteLength(buf) > 65536)
        throw new Fault('request_too_large');
      const result = await runtime.dispatch(request);
      res.end(JSON.stringify({ ok: true, data: result }));
    } catch (e) {
      res.end(JSON.stringify({ ok: false, error: e instanceof Fault ? e.message : 'request_failed' }));
    }
  });
  server.listen(socket, () => chmodSync(socket, 0o600));
  const desktop = spawn('/usr/local/bin/interva-meeting', [], { stdio: 'ignore' });
  const worker = voiceEnabled
    ? spawn('/opt/interva/audio/venv/bin/python3', ['-B', '/opt/interva/audio/audio.py'], {
        stdio: ['ignore', 'ignore', 'inherit'],
      })
    : null;
  const timer = setInterval(() => runtime.tick().catch(() => shutdown(1)), 500);
  const scheduleTimer = setInterval(() => runtime.interviews.tick().catch(() => shutdown(1)), 1000);
  let exiting = false;
  function shutdown(code) {
    if (exiting) return;
    exiting = true;
    clearInterval(timer);
    clearInterval(scheduleTimer);
    runtime.interviews.close();
    if (runtime.current) {
      runtime.queue.finish(runtime.current.id, 'failed', 'runtime_interrupted');
      runtime.current.abort.abort();
    }
    runtime.dialog.stop();
    server.close();
    worker?.kill('SIGTERM');
    desktop.kill('SIGTERM');
    runtime.queue.db.close();
    process.exit(code);
  }
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => shutdown(0));
  worker?.once('exit', () => shutdown(1));
  worker?.once('error', () => shutdown(1));
  desktop.once('exit', () => shutdown(1));
  desktop.once('error', () => shutdown(1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
