import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const now = () => new Date().toISOString();
export const terminal = new Set(['succeeded', 'failed', 'cancelled']);
export class Fault extends Error {}
export class Waiting extends Fault {}

// Only this process opens the DB for writing. One event loop serializes all transitions.
export class Queue {
  constructor(root) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'state.db'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY, request_id TEXT UNIQUE, spec TEXT NOT NULL,
        state TEXT NOT NULL, created_at TEXT NOT NULL, run_at TEXT NOT NULL,
        started_at TEXT, finished_at TEXT, reason TEXT, result TEXT
      );
      CREATE INDEX IF NOT EXISTS due ON tasks(state, run_at);
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, at TEXT NOT NULL,
        type TEXT NOT NULL, tool TEXT
      );
      CREATE INDEX IF NOT EXISTS task_events ON events(task_id, seq);
    `);
    // A killed process may already have used a tool. Never replay running work blindly.
    for (const { id } of this.db.prepare("SELECT id FROM tasks WHERE state='running'").all()) {
      this.finish(id, 'failed', 'runtime_interrupted');
    }
  }

  event(id, type, tool = null) {
    this.db.prepare('INSERT INTO events(task_id,at,type,tool) VALUES (?,?,?,?)').run(id, now(), type, tool);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  submit({ text, after = 0, at = '', request_id = '', kind = 'agent', require_tools = [], audio = false }) {
    if (
      !['agent', 'check', 'ask', 'join'].includes(kind) ||
      (kind === 'join' && !/^[0-9]{9,11}$/.test(text)) ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 8192
    )
      throw new Fault('invalid_task');
    if (typeof request_id !== 'string' || !/^[a-zA-Z0-9._-]{0,100}$/.test(request_id))
      throw new Fault('invalid_request_id');
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      after > 31536000 ||
      (at && (after || !Number.isFinite(Date.parse(at))))
    )
      throw new Fault('invalid_time');
    const spec = JSON.stringify({
      text,
      kind,
      after,
      at,
      require_tools,
      ...(audio === true ? { audio: true } : {}),
    });
    return this.transaction(() => {
      const existing = request_id
        ? this.db.prepare('SELECT * FROM tasks WHERE request_id=?').get(request_id)
        : this.db
            .prepare(
              "SELECT * FROM tasks WHERE spec=? AND request_id IS NULL AND state IN ('queued','running','waiting_for_user')",
            )
            .get(spec);
      if (existing) {
        if (spec !== existing.spec) throw new Fault('request_id_conflict');
        return { task_id: existing.id, state: existing.state, run_at: existing.run_at, reused: true };
      }
      const id = randomUUID();
      const when = new Date(at || Date.now() + after * 1000).toISOString();
      this.db
        .prepare("INSERT INTO tasks(id,request_id,spec,state,created_at,run_at) VALUES(?,?,?,'queued',?,?)")
        .run(id, request_id || null, spec, now(), when);
      this.event(id, 'queued');
      return { task_id: id, state: 'queued', run_at: when, reused: false };
    });
  }

  get(id) {
    if (typeof id !== 'string') throw new Fault('invalid_task_id');
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!row) throw new Fault('task_not_found');
    const { spec, ...rest } = row;
    return { ...rest, ...JSON.parse(spec) };
  }

  list(limit = 30) {
    return this.db
      .prepare(
        'SELECT id,state,created_at,run_at,started_at,finished_at,reason FROM tasks ORDER BY rowid DESC LIMIT ?',
      )
      .all(limit);
  }

  logs(id) {
    if (id !== undefined) {
      this.get(id);
      return this.db
        .prepare('SELECT seq,at,task_id,type,tool FROM events WHERE task_id=? ORDER BY seq')
        .all(id);
    }
    return this.db.prepare('SELECT seq,at,task_id,type,tool FROM events ORDER BY seq DESC LIMIT 20').all();
  }

  claim() {
    const row = this.db
      .prepare("SELECT id FROM tasks WHERE state='queued' AND run_at<=? ORDER BY run_at,rowid LIMIT 1")
      .get(now());
    if (!row) return null;
    return this.transaction(() => {
      this.db
        .prepare("UPDATE tasks SET state='running',started_at=?,reason=NULL WHERE id=?")
        .run(now(), row.id);
      this.event(row.id, 'running');
      return this.get(row.id);
    });
  }

  resume(id) {
    if (this.get(id).state !== 'waiting_for_user') throw new Fault('task_not_waiting');
    return this.transaction(() => {
      this.db.prepare("UPDATE tasks SET state='queued',reason=NULL,run_at=? WHERE id=?").run(now(), id);
      this.event(id, 'resumed');
      return { task_id: id, state: 'queued' };
    });
  }

  finish(id, state, reason = null, result = null) {
    const old = this.get(id);
    if (terminal.has(old.state)) return { task_id: id, state: old.state };
    return this.transaction(() => {
      this.db
        .prepare('UPDATE tasks SET state=?,reason=?,result=?,finished_at=? WHERE id=?')
        .run(state, reason, result, terminal.has(state) ? now() : null, id);
      this.event(id, state);
      return { task_id: id, state };
    });
  }
}
