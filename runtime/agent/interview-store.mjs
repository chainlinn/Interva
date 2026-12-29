// One owner (the container runtime) writes SQLite. Never hold a transaction
// across a model, mail, calendar or desktop operation.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Fault } from './queue.mjs';
import { atomic } from './interview-config.mjs';

export const minute = 60000;
export const hour = 60 * minute;
export const terminalInterview = new Set(['cancelled', 'declined', 'completed', 'no_show', 'expired']);
export const safeReason = (e) =>
  e instanceof Fault && /^[a-z][a-z0-9_]{1,63}$/.test(e.message) ? e.message : 'interview_failed';
export const overlap = (a, b, buffer) => a.start < b.end + buffer && b.start < a.end + buffer;

export class InterviewStore {
  constructor(queue, root, now) {
    this.queue = queue;
    this.db = queue.db;
    this.root = join(root, 'interviews');
    this.now = now;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS interviews(id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS interview_events(seq INTEGER PRIMARY KEY, job TEXT NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS interview_log ON interview_events(job,seq);
      CREATE TABLE IF NOT EXISTS interview_mail(id TEXT PRIMARY KEY, job TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS interview_replies(id TEXT PRIMARY KEY, job TEXT NOT NULL, data TEXT);
      CREATE INDEX IF NOT EXISTS interview_incoming ON interview_replies(job);
      CREATE TABLE IF NOT EXISTS interview_cursor(account TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.jobs = new Map(
      this.db
        .prepare('SELECT id,data FROM interviews ORDER BY rowid')
        .all()
        .map((r) => [r.id, JSON.parse(r.data)]),
    );
  }
  get(id) {
    const j = this.jobs.get(id);
    if (!j) throw new Fault('interview_not_found');
    return j;
  }
  file(j, name) {
    return join(this.root, j.id, name);
  }
  read(j, name) {
    return JSON.parse(readFileSync(this.file(j, name), 'utf8'));
  }
  write(j, name, value) {
    atomic(this.file(j, name), JSON.stringify(value));
  }
  event(j, type) {
    this.db.prepare('INSERT INTO interview_events(job,at,type) VALUES (?,?,?)').run(j.id, this.now(), type);
  }
  save(j, event) {
    j.updated_at = this.now();
    this.db.prepare('UPDATE interviews SET data=? WHERE id=?').run(JSON.stringify(j), j.id);
    if (event) this.event(j, event);
  }
  existing(request, digest) {
    const row = this.db.prepare('SELECT id FROM interviews WHERE request_id=?').get(request);
    if (!row) return null;
    const j = this.get(row.id);
    if (j.digest !== digest) throw new Fault('request_id_conflict');
    return { ...this.summary(j), reused: true };
  }
  create(bundle, request, text, config) {
    const existing = this.existing(request, bundle.digest);
    if (existing) return existing;
    const { candidate, title, questions, background, resume, digest } = bundle;
    const j = {
      id: randomUUID(),
      digest,
      name: candidate.name,
      email: candidate.email,
      title,
      state: 'queued',
      reason: '',
      revision: 0,
      created_at: this.now(),
      updated_at: this.now(),
      progress: { phase: 'pending', index: 0, covered: 0, followups: 0 },
      controls: {},
      sent: [],
      outbox: [],
      zone: config.timezone,
      duration: config.duration_minutes,
      reminded: [],
      plan: false,
    };
    const dir = join(this.root, j.id);
    mkdirSync(dir, { mode: 0o700 });
    try {
      atomic(join(dir, 'resume.pdf'), resume);
      this.write(j, 'materials.json', { background, resume: text, questions });
      this.queue.transaction(() => {
        this.db
          .prepare('INSERT INTO interviews(id,request_id,data) VALUES(?,?,?)')
          .run(j.id, request, JSON.stringify(j));
        this.event(j, 'queued');
      });
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    this.jobs.set(j.id, j);
    return { ...this.summary(j), reused: false };
  }
  summary(j, detail = false) {
    const { id, name, title, state, reason, revision, progress, created_at, updated_at } = j;
    const slot = j.slot ?? j.hold;
    const result = {
      id,
      name,
      title,
      state,
      reason,
      revision,
      progress: { ...progress },
      created_at,
      updated_at,
      start: slot?.start ?? null,
      end: slot?.end ?? null,
      hold_until: j.hold?.until ?? null,
      timezone: j.zone,
      proposed_start: j.hold?.start ?? null,
      proposed_end: j.hold?.end ?? null,
      report_ready: !!j.report,
      notification_error: j.notificationError || '',
    };
    if (detail)
      result.events = this.db
        .prepare('SELECT at,type FROM interview_events WHERE job=? ORDER BY seq')
        .all(id);
    return result;
  }
  busy(except) {
    const result = [];
    for (const j of this.jobs.values()) {
      if (j === except || terminalInterview.has(j.state)) continue;
      if (j.slot) result.push(j.slot);
      if (j.hold && (j.hold.until > this.now() || j.pending || j.state === 'booking')) result.push(j.hold);
    }
    return result;
  }
  reserve(j, slot, config, queueProposal) {
    // All writes are serialized. Recheck against the current rows after remote
    // availability queries, which may have overlapped another reply.
    this.queue.transaction(() => {
      if (this.busy(j).some((b) => overlap(slot, b, config.buffer_minutes * minute)))
        throw new Fault('slot_taken');
      j.hold = {
        ...slot,
        until: Math.min(this.now() + config.hold_minutes * minute, slot.start - 5 * minute),
      };
      if (j.hold.until <= this.now()) {
        delete j.hold;
        throw new Fault('proposal_expired');
      }
      j.state = 'proposed';
      queueProposal();
      this.save(j, 'slot_held');
    });
  }
  cursor(account) {
    return this.db.prepare('SELECT value FROM interview_cursor WHERE account=?').get(account)?.value ?? '';
  }
  ingest(account, { cursor, messages }) {
    this.queue.transaction(() => {
      for (const msg of messages) {
        // Some relays prepend a hex tag to our outbound Message-ID. Resolve only
        // references, keeping the sender's own ID intact for replies and deduplication.
        const refs = [msg.inReplyTo, ...(msg.references ?? []).slice().reverse()].filter(Boolean);
        const canonical = (id) => id.replace(/^<[0-9a-fA-F]{16}\+(?=iv\.)/, '<');
        const lookup = this.db.prepare('SELECT job,data FROM interview_mail WHERE id=?');
        const links = [...new Set(refs.map(canonical))]
          .map((id) => ({ id, row: lookup.get(id) }))
          .filter((x) => x.row);
        if (!links.length || new Set(links.map((x) => x.row.job)).size !== 1) continue;
        const { id: ref, row } = links[0];
        const j = this.get(row.job);
        if (terminalInterview.has(j.state) || j.email.toLowerCase() !== msg.from.toLowerCase()) continue;
        // Retain only matching plain replies, not attachments or other inbox contents.
        this.db
          .prepare('INSERT OR IGNORE INTO interview_replies(id,job,data) VALUES(?,?,?)')
          .run(
            msg.id,
            j.id,
            JSON.stringify({
              id: msg.id,
              ref,
              wireRef: refs.find((id) => canonical(id) === ref),
              kind: row.data,
              text: msg.text,
              receivedAt: msg.receivedAt,
            }),
          );
      }
      this.db
        .prepare(
          'INSERT INTO interview_cursor(account,value) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET value=excluded.value',
        )
        .run(account, cursor);
    });
  }
  incoming(j) {
    const row = this.db
      .prepare('SELECT data FROM interview_replies WHERE job=? AND data IS NOT NULL ORDER BY rowid LIMIT 1')
      .get(j.id);
    return row ? JSON.parse(row.data) : null;
  }
  consume(msg) {
    this.db.prepare('UPDATE interview_replies SET data=NULL WHERE id=?').run(msg.id);
  }
  remember(j, role, text, at) {
    // Keep only this interview's negotiation. Never pass access codes or booking links back to the model.
    const excerpt = text.slice(0, 1600).replace(/https?:\/\/\S+|[^\s<>]+@[^\s<>]+|\d{7,}/giu, '[已省略]');
    j.history = [...(j.history ?? []), { role, text: excerpt, at }].slice(-16);
  }
  accepted(j, item) {
    this.queue.transaction(() => {
      if (!item.internal) {
        this.db
          .prepare('INSERT INTO interview_mail(id,job,data) VALUES(?,?,?)')
          .run(item.id, j.id, item.kind);
        j.lastMessage = item.id;
        j.references = [...(item.references ?? []), item.id].slice(-12);
        if (['invite', 'clarify', 'alternatives', 'propose', 'followup'].includes(item.kind)) {
          this.remember(j, 'organizer', item.body, this.now());
        }
      }
      j.sent.push(item.key);
      j.outbox.shift();
      if (item.kind === 'invite') {
        j.state = j.hold ? 'proposed' : 'awaiting_reply';
        j.invited = this.now();
      }
      if (['invite', 'propose', 'alternatives'].includes(item.kind) && j.hold) j.hold.message = item.id;
      this.save(j, 'mail_' + item.kind + '_accepted');
    });
  }
}
