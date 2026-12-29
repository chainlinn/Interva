import { readFileSync } from 'node:fs';
import { Fault } from './queue.mjs';
import { parseBundle, extractResume } from './intake.mjs';
import { InterviewSettings, roleAgent, atomic } from './interview-config.mjs';
import { InterviewStore, terminalInterview, safeReason, minute } from './interview-store.mjs';
import { Scheduler } from './interview-scheduler.mjs';
import { sendMail, fetchReplies } from './mail.mjs';
import { busyMeetings, createMeeting, updateMeeting, cancelMeeting, reconcileMeeting } from './booking.mjs';
import { ready, preflight, connectMeeting } from './interview-room.mjs';
import { planInterview, conductInterview, reportInterview } from './interviewer.mjs';
import { enrichReport } from './evidence.mjs';

const services = {
  ready,
  extractResume,
  sendMail,
  fetchReplies,
  busyMeetings,
  createMeeting,
  updateMeeting,
  cancelMeeting,
  reconcileMeeting,
  preflight,
  connectMeeting,
  planInterview,
  conductInterview,
  enrichReport,
};
const openStates = new Set(['joining', 'interviewing']);
const resumable = new Set([
  'queued',
  'scheduled',
  'awaiting_reply',
  'proposed',
  'booking',
  'inviting',
  'reporting',
]);
const confidential = (s) =>
  s.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[邮箱]').replace(/(?<!\d)1\d{10}(?!\d)/g, '[电话]');

export class Interviews {
  constructor(runtime, home, options = {}) {
    this.runtime = runtime;
    this.now = options.now || Date.now;
    this.settings = new InterviewSettings(home);
    this.store = new InterviewStore(runtime.queue, runtime.root, this.now);
    this.deps = { ...services, ...options.services };
    const ask = (role) => (system, data, signal) => {
      const invoke = options[role] ?? roleAgent(runtime.gateway, role, this.config[role + '_model']);
      return invoke(system, data, signal);
    };
    this.ask = ask('interviewer');
    this.scheduler = new Scheduler({
      store: this.store,
      settings: this.settings,
      now: this.now,
      deps: this.deps,
      ask: ask('scheduler'),
    });
    this.locks = new Set();
    this.active = null;
    this.closed = false;
    this.polling = false;
    this.syncError = '';
    this.nextSync = 0;
    this.abort = new AbortController();
    for (const j of this.store.jobs.values()) {
      const sending = j.outbox.find((m) => m.sending);
      if (sending) {
        delete sending.sending;
        sending.failure = 'mail_outcome_unknown';
      }
      if (sending && (sending.internal || terminalInterview.has(j.state))) {
        j.notificationError = 'mail_outcome_unknown';
        this.store.save(j, 'notification_unknown');
        continue;
      }
      if (j.pending && !sending && this.scheduler.canReconcile(j) &&
          (j.state === 'booking' || (j.state === 'review' && j.reason === 'meeting_outcome_unknown')) &&
          (j.readAttempts ?? 0) < 3) continue;
      if (j.pending || sending || openStates.has(j.state)) {
        this.scheduler.review(
          j,
          j.pending ? 'meeting_outcome_unknown' : sending ? 'mail_outcome_unknown' : 'interview_interrupted',
        );
      }
    }
  }
  get config() {
    return this.settings.values;
  }
  get occupied() {
    return this.active !== null;
  }
  close() {
    this.closed = true;
    this.abort.abort();
    this.active?.abort.abort();
  }
  async submit(p) {
    const input = p.questions;
    if (input && Object.hasOwn(input, 'questionnaire') && !Object.hasOwn(input, 'items')) {
      if (Object.hasOwn(input, 'questions') || Object.hasOwn(input, 'schema_version'))
        throw new Fault('invalid_questionnaire');
      p = { ...p, questions: { items: [input] } };
    }
    const bundle = parseBundle(p);
    const key = p.request_id ?? bundle.request_id;
    if (typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(key))
      throw new Fault('invalid_request_id');
    const previous = this.store.existing(key, bundle.digest);
    if (previous) return previous;
    const resume = await this.deps.extractResume(
      bundle.resume,
      AbortSignal.any([this.abort.signal, AbortSignal.timeout(120000)]),
    );
    if (!resume?.trim()) throw new Fault('unreadable_resume');
    const result = this.store.create(bundle, key, resume, this.config);
    if (!result.reused && !this.config.enabled) {
      const j = this.store.get(result.id);
      this.scheduler.review(j, 'automation_disabled');
      return { ...this.store.summary(j), reused: false };
    }
    return result;
  }
  async dispatch(p) {
    switch (p.op) {
      case 'interview submit':
        return this.submit(p);
      case 'interview config':
        return this.settings.public();
      case 'interview configure': {
        if (this.active || this.locks.size || this.polling) throw new Fault('interview_busy');
        const mail = p.config?.mail;
        if (
          mail &&
          ['from', 'username', 'imap_host', 'imap_port'].some(
            (k) => Object.hasOwn(mail, k) && mail[k] !== this.config.mail[k],
          ) &&
          [...this.store.jobs.values()].some(
            (j) => !terminalInterview.has(j.state) && (j.invited || j.outbox.length),
          )
        )
          throw new Fault('active_mailbox');
        const saved = this.settings.save(p.config);
        this.scheduler.pollAt = 0;
        this.nextSync = 0;
        return saved;
      }
      case 'interview list':
        return {
          items: [...this.store.jobs.values()].reverse().map((j) => this.store.summary(j)),
          sync_error: this.syncError,
        };
      case 'interview status':
        return this.store.summary(this.store.get(p.id), true);
      case 'interview report': {
        const j = this.store.get(p.id);
        if (!j.report) throw new Fault('report_not_ready');
        if (!['md', 'json'].includes(p.format ?? 'md')) throw new Fault('invalid_format');
        return {
          content: readFileSync(
            this.store.file(j, p.format === 'json' ? 'report.json' : 'report.md'),
            'utf8',
          ),
        };
      }
      case 'interview cancel': {
        const j = this.store.get(p.id);
        if (terminalInterview.has(j.state)) return this.store.summary(j);
        if (j.pending || j.outbox.some((m) => m.sending)) throw new Fault('interview_busy');
        if (openStates.has(j.state) || j.state === 'reporting') throw new Fault('use_interview_finish');
        if (!j.invited && !j.meeting && !j.outbox.some((x) => x.failure === 'mail_outcome_unknown')) {
          j.state = 'cancelled';
          j.outbox = [];
          j.reason = '';
          this.store.save(j, 'cancelled');
        } else {
          if (j.state === 'review' && j.outbox.some((x) => x.failure === 'mail_outcome_unknown'))
            throw new Fault('manual_reconciliation_required');
          if (!this.config.enabled) throw new Fault('automation_disabled');
          j.cancelRequested = 'cancelled';
          j.state = 'cancelling';
          this.store.save(j, 'cancellation_requested');
        }
        return this.store.summary(j);
      }
      case 'interview control':
        return this.control(this.store.get(p.id), p);
      default:
        throw new Fault('unsupported_action');
    }
  }
  async control(j, p) {
    if (p.action === 'resume' && j.state === 'review') {
      if (this.locks.has(j.id)) throw new Fault('interview_busy');
      if (!this.config.enabled) throw new Fault('automation_disabled');
      if (j.pending && j.providerId && j.pendingSpec && j.pendingSpec.start > this.now()) {
        this.locks.add(j.id);
        try {
          await this.scheduler.reconcile(j, this.abort.signal);
          return this.store.summary(j);
        } finally {
          this.locks.delete(j.id);
        }
      }
      if (
        !resumable.has(j.previous) ||
        j.pending ||
        j.outbox.some((m) => m.sending || m.failure === 'mail_outcome_unknown')
      )
        throw new Fault('manual_reconciliation_required');
      for (const m of j.outbox)
        if (m.failure) {
          delete m.failure;
          m.attempts = 0;
        }
      j.state = j.previous;
      j.reason = '';
      this.store.save(j, 'resumed');
      return this.store.summary(j);
    }
    if (!this.active || this.active.id !== j.id || j.state !== 'interviewing')
      throw new Fault('not_interviewing');
    if (['pause', 'resume'].includes(p.action)) j.controls.paused = p.action === 'pause';
    else if (p.action === 'hint') {
      if (typeof p.hint !== 'string' || !p.hint.trim() || p.hint.length > 240)
        throw new Fault('invalid_hint');
      j.controls.hint = p.hint.trim();
    } else if (['skip', 'finish', 'takeover'].includes(p.action)) j.controls[p.action] = true;
    else throw new Fault('invalid_interview_action');
    this.store.save(j, 'operator_' + p.action);
    return this.store.summary(j);
  }
  async withLock(j, operation) {
    if (this.closed || this.locks.has(j.id)) return;
    this.locks.add(j.id);
    try {
      await operation();
    } catch (e) {
      if (!this.closed) this.scheduler.handleFailure(j, e);
    } finally {
      this.locks.delete(j.id);
    }
  }
  async sync(fresh = false) {
    if (this.polling) {
      await this.polling;
      if (!fresh || this.polling) return this.polling;
    }
    if (!fresh && this.now() < this.nextSync) return;
    if (fresh) this.scheduler.pollAt = 0;
    this.polling = this.scheduler
      .poll(this.abort.signal)
      .then(() => {
        this.syncError = '';
        this.nextSync = 0;
      })
      .catch((e) => {
        this.syncError = safeReason(e);
        this.nextSync = this.now() + 30000;
        this.scheduler.pollAt = 0;
      })
      .finally(() => {
        this.polling = null;
      });
    return this.polling;
  }
  // Run the calendar/desktop lane separately from mailbox I/O, even when a
  // large batch of invitations or a slow IMAP server is in flight.
  async tick() {
    if (!this.config.enabled || this.closed) return;
    const jobs = [...this.store.jobs.values()].filter(
      (j) => !terminalInterview.has(j.state) || j.outbox.some((m) => !m.failure),
    );
    if (!jobs.length) return;
    const due = jobs
      .filter((j) => j.state === 'scheduled' && !j.cancelRequested)
      .sort((a, b) => a.slot.start - b.slot.start);
    for (const j of due) {
      if (this.locks.has(j.id)) continue;
      const until = j.slot.start - this.now();
      if (until <= 5 * minute && !this.active) {
        if (this.store.incoming(j)) continue;
        if (
          this.runtime.current ||
          this.runtime.testing ||
          this.runtime.talkStarting ||
          this.runtime.dialog.status().enabled
        ) {
          if (until <= 0) this.scheduler.review(j, 'desktop_busy');
          continue;
        }
        if (this.now() >= j.slot.end || this.now() >= j.slot.start + this.config.no_show_minutes * minute) {
          this.scheduler.review(j, 'missed_start');
          continue;
        }
        if (!j.plan || !j.sent.includes('booked:' + j.revision)) {
          this.scheduler.review(j, 'interview_not_prepared');
          continue;
        }
        void this.withLock(j, () => this.host(j, j.revision));
        break;
      }
    }
    if (this.batch) return;
    this.batch = true;
    try {
      await this.sync();
      for (const j of jobs) {
        if (this.closed || !this.config.enabled) break;
        await this.withLock(j, async () => {
          if (j.state === 'reporting') return this.report(j);
          if (j.state === 'queued') {
            if (!this.runtime.gateway.config) throw new Fault('model_required');
            if (this.syncError) throw new Fault(this.syncError);
            await this.deps.ready(this.abort.signal);
            if (j.state !== 'queued') return;
          }
          if (j.state === 'scheduled' && !j.cancelRequested && !this.store.incoming(j)) {
            if (!j.preflight && j.slot.start - this.now() <= 15 * minute && !this.active) {
              await this.deps.preflight(this.abort.signal);
              j.preflight = true;
              this.store.save(j, 'preflight_passed');
            }
          }
          if (j.state === 'review' && j.reason === 'meeting_outcome_unknown' && !j.readAttempts)
            this.scheduler.scheduleReconciliation(j);
          if (j.state === 'booking') {
            if (j.pending && (j.readAfter > this.now() || this.syncError)) return;
            await this.sync(true);
            if (j.pending && this.syncError) return;
            if (this.syncError) throw new Fault('mail_sync_unavailable');
          }
          await this.scheduler.advance(j, this.abort.signal);
          if (
            j.state === 'scheduled' &&
            !j.cancelRequested &&
            !j.plan &&
            j.sent.includes('booked:' + j.revision)
          )
            await this.plan(j);
        });
      }
    } finally {
      this.batch = false;
    }
  }
  materials(j) {
    const m = this.store.read(j, 'materials.json');
    return { ...m, background: confidential(m.background), resume: confidential(m.resume) };
  }
  async plan(j) {
    const plan = await this.deps.planInterview({
      ...this.materials(j),
      ask: this.ask,
      signal: this.abort.signal,
    });
    this.store.write(j, 'plan.json', plan);
    j.plan = true;
    this.store.save(j, 'plan_ready');
  }
  async host(j, revision) {
    const controller = new AbortController();
    const signal = controller.signal;
    this.active = { id: j.id, abort: controller };
    const event = (type) => this.store.event(j, type);
    let room, result;
    try {
      await this.deps.preflight(signal);
      await this.sync(true);
      if (this.syncError) throw new Fault('mail_sync_unavailable');
      if (j.revision !== revision || j.state !== 'scheduled' || j.cancelRequested || this.store.incoming(j))
        return;
      if (this.now() >= j.slot.end || this.now() >= j.slot.start + this.config.no_show_minutes * minute)
        throw new Fault('missed_start');
      j.outbox = j.outbox.filter((item) => item.kind !== 'reminder');
      j.state = 'joining';
      this.store.save(j, 'joining');
      room = await this.deps.connectMeeting(j.meeting, signal, event);
      j.state = 'interviewing';
      this.store.save(j, 'interviewing');
      const { questions } = this.materials(j);
      const checkpoint = async (p) => {
        signal.throwIfAborted();
        this.store.write(j, 'progress.json', p);
        const { phase, index, followups, covered } = p;
        j.progress = { phase, index, followups, covered };
        this.store.save(j);
      };
      const control = () => {
        const value = { ...j.controls };
        j.controls = { paused: !!value.paused };
        return value;
      };
      if (!j.joinNumber) throw new Fault('invitation_unverified');
      result = await this.deps.conductInterview({
        name: j.name,
        title: j.title,
        joinNumber: j.joinNumber,
        questions,
        plan: this.store.read(j, 'plan.json'),
        ask: this.ask,
        signal,
        ...room,
        checkpoint,
        progress: null,
        ...j.slot,
        now: this.now,
        noShowMinutes: this.config.no_show_minutes,
        control,
        wait: this.deps.wait,
      });
      j.outcome = result.outcome;
      delete j.joinNumber;
      if (result.outcome === 'completed') j.state = 'reporting';
      this.store.save(j, 'session_' + result.outcome);
    } finally {
      try {
        if (room) {
          await room.silence();
          if (result && ['completed', 'declined', 'no_show'].includes(result.outcome)) await room.leave();
        }
      } catch {
        j.leaveError = 'meeting_leave_review_required';
        this.store.save(j, 'leave_unconfirmed');
      } finally {
        this.active = null;
      }
    }
    if (result.outcome === 'no_show') {
      j.state = 'no_show';
      j.reason = j.leaveError || 'no_show';
      this.scheduler.queue(j, 'no_show');
      this.scheduler.queue(j, 'review', 'no_show_notice');
      this.store.save(j, 'no_show');
      return;
    }
    if (result.outcome === 'declined') {
      j.state = 'declined';
      j.reason = j.leaveError || result.reason;
      this.scheduler.queue(j, 'review', 'consent_notice');
      this.store.save(j, 'declined');
      return;
    }
    if (result.outcome !== 'completed') {
      this.scheduler.review(j, result.reason || 'interview_interrupted');
      return;
    }
    j.state = 'reporting';
    this.store.save(j, 'reporting');
    await this.report(j);
  }
  async report(j) {
    const { questions } = this.materials(j);
    const progress = this.store.read(j, 'progress.json');
    if (!progress.consent || !progress.invitation_verified) throw new Fault('consent_required');
    const base = reportInterview({ title: j.title, questions, progress, outcome: 'completed' });
    const report = await this.deps.enrichReport({ report: base, ask: this.ask, signal: this.abort.signal });
    atomic(this.store.file(j, 'report.md'), report.markdown);
    this.store.write(j, 'report.json', report.json);
    j.report = true;
    j.state = 'completed';
    j.reason = j.leaveError || '';
    this.scheduler.queue(j, 'report');
    if (j.leaveError) this.scheduler.queue(j, 'review', 'review_leave');
    this.store.save(j, 'report_ready');
  }
}
