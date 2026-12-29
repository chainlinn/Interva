import { randomUUID, randomInt } from 'node:crypto';
import { Fault } from './queue.mjs';
import { renderMail } from './mail.mjs';
import { findSlots, interpretReply } from './scheduler.mjs';
import { terminalInterview, safeReason, overlap, minute, hour } from './interview-store.mjs';

function format(slot, timezone) {
  if (!slot) return '';
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return fmt.formatRange(slot.start, slot.end);
}

// Scheduler owns mailing and appointments. No function in this module reads
// the PDF, question list, interview transcript, or the model's report.
export class Scheduler {
  constructor({ store, settings, deps, now, ask }) {
    Object.assign(this, { store, settings, deps, now, ask });
    this.pollAt = 0;
  }
  get config() {
    return this.settings.values;
  }
  policy(j) {
    return { ...this.config, timezone: j.zone, duration_minutes: j.duration };
  }
  queue(j, kind, key = kind, options = []) {
    if (j.sent.includes(key) || j.outbox.some((x) => x.key === key)) return;
    const c = this.config;
    const internal = ['report', 'review'].includes(kind);
    const slot = kind === 'propose' ? j.hold : j.slot;
    const { subject, body } = renderMail(
      kind,
      {
        name: j.name,
        title: j.title,
        slot: format(slot, j.zone),
        timezone: j.zone,
        duration: String(j.duration),
        options: options.map((s) => format(s, j.zone)).join('\n'),
        reason: j.reason,
        meeting_code: j.meeting?.code || '',
        join_url: j.meeting?.url || '',
        interview_id: j.id,
      },
      c.templates,
    );
    // The proof of access is delivered only to the candidate and checked locally.
    const footer =
      kind === 'booked'
        ? '\n\n本场面试编号为 ' +
          j.joinNumber +
          '。进会并同意转写后，请向面试官逐位读出这个编号。无需提供任何登录密码或短信验证码。'
        : '';
    j.outbox.push({
      kind,
      key,
      revision: j.revision,
      id: `<iv.${randomUUID()}@${c.mail.from.split('@')[1]}>`,
      internal,
      to: internal ? c.organizer_email : j.email,
      subject,
      body: body + footer,
      parent: internal ? '' : j.replyTo || j.lastMessage || '',
      attempts: 0,
      at: this.now(),
    });
  }
  review(j, reason) {
    if (j.state !== 'review') j.previous = j.state;
    j.state = 'review';
    j.reason = reason;
    if (!j.outbox.some((x) => x.internal) && this.config.enabled)
      this.queue(j, 'review', `review:${j.revision}:${reason}`);
    this.store.save(j, 'review_' + reason);
  }
  async poll(signal) {
    const { mail } = this.config;
    const account = JSON.stringify([mail.imap_host, mail.imap_port, mail.username, mail.from]);
    const cursor = this.store.cursor(account);
    if (this.now() >= this.pollAt || !cursor) {
      this.pollAt = this.now() + 30000;
      let next = cursor;
      for (let i = 0; i < 8; i++) {
        const batch = await this.deps.fetchReplies(mail, { cursor: next, limit: 40 }, signal);
        if (!batch.cursor) throw new Fault('invalid_mail_cursor');
        this.store.ingest(account, batch);
        if (!batch.more && batch.messages.length < 40) return;
        if (batch.cursor === next) throw new Fault('invalid_mail_cursor');
        next = batch.cursor;
      }
      throw new Fault('mail_backlog');
    }
  }
  async send(j, item, signal) {
    if (item.at > this.now()) return;
    // Persist before the irreversible step. An unacknowledged DATA may already
    // have delivered the message, so an interrupted attempt is never replayed.
    item.attempts++;
    item.sending = true;
    this.store.save(j, 'mail_' + item.kind + '_sending');
    let result;
    try {
      result = await this.deps.sendMail(
        this.config.mail,
        { to: item.to, subject: item.subject, body: item.body, messageId: item.id, inReplyTo: item.parent },
        signal,
      );
    } catch {
      result = { status: 'unknown' };
    }
    delete item.sending;
    if (result.status === 'accepted') {
      if (item !== j.outbox[0]) j.outbox.unshift(...j.outbox.splice(j.outbox.indexOf(item), 1));
      this.store.accepted(j, item);
      return;
    }
    if (result.status === 'retry' && item.attempts < 5) {
      item.at = this.now() + 30000 * 2 ** (item.attempts - 1);
      this.store.save(j, 'mail_retry');
      return;
    }
    item.failure = result.status === 'unknown' ? 'mail_outcome_unknown' : 'mail_failed';
    if (item.internal || terminalInterview.has(j.state)) {
      j.notificationError = item.failure;
      if (!item.internal && terminalInterview.has(j.state)) this.queue(j, 'review', 'review_notification');
      this.store.save(j, 'notification_failed');
      return;
    }
    this.review(j, item.failure);
  }
  async availability(j, windows, signal) {
    const c = this.policy(j);
    const now = this.now();
    const remote = await this.deps.busyMeetings(
      now - c.buffer_minutes * minute,
      now + c.horizon_days * 24 * hour,
      signal,
    );
    const busy = [...remote.filter((x) => x.id !== j.meeting?.id || !j.meeting), ...this.store.busy(j)];
    if (j.slot) busy.push(j.slot);
    const config = { ...c, lead_minutes: Math.max(6, c.lead_minutes) };
    return {
      slots: findSlots({ windows, busy, now, config }),
      alternatives: () => findSlots({ windows: [], busy, now, config }),
    };
  }
  async propose(j, windows, signal) {
    const { slots, alternatives } = await this.availability(j, windows, signal);
    if (j.cancelRequested) return;
    j.outbox = j.outbox.filter(
      (m) => !['propose', 'alternatives', 'clarify', 'followup', 'reminder'].includes(m.kind),
    );
    delete j.hold;
    if (slots.length) {
      this.store.reserve(j, slots[0], this.policy(j));
      this.queue(j, 'propose', `proposal:${j.replyTo}`);
    } else {
      const choices = alternatives();
      if (!choices.length) {
        this.review(j, 'no_available_slot');
        return;
      }
      j.state = 'awaiting_reply';
      this.queue(j, 'alternatives', `alternatives:${j.replyTo}`, choices);
    }
  }
  async interpret(j, msg, signal) {
    const inTime = j.hold && j.hold.until > this.now() && j.hold.message === msg.ref;
    const proposal = inTime ? { start: j.hold.start, end: j.hold.end } : null;
    const decision = await interpretReply({
      text: msg.text,
      receivedAt: msg.receivedAt,
      timezone: j.zone,
      proposal,
      booked: j.slot ?? null,
      ask: this.ask,
      signal,
    });
    if (j.cancelRequested) return;
    j.replyTo = msg.id;
    const originalInvite =
      !j.slot && !j.hold && ['invite', 'followup', 'clarify', 'alternatives'].includes(msg.kind);
    if (msg.ref !== j.lastMessage && !inTime && !originalInvite) {
      this.store.event(j, 'stale_reply');
      if (['decline', 'reschedule', 'human'].includes(decision.intent))
        this.review(j, 'stale_change_request');
      return;
    }
    if (decision.intent === 'clarify') {
      j.clarifications = (j.clarifications ?? 0) + 1;
      if (j.clarifications > 2) {
        this.review(j, 'clarification_limit');
        return;
      }
    } else if (decision.intent !== 'ignore') j.clarifications = 0;
    switch (decision.intent) {
      case 'ignore':
        return;
      case 'human':
        this.review(j, 'candidate_requests_human');
        return;
      case 'decline':
        j.cancelRequested = 'declined';
        return;
      case 'confirm':
        if (proposal && j.hold.until > this.now()) {
          j.state = 'booking';
          return;
        }
        break;
      case 'reschedule':
      case 'availability':
        await this.propose(j, decision.windows, signal);
        return;
    }
    if (j.slot && !j.hold) {
      // Acknowledgements of an already booked slot need no response.
      if (/^(?:确认|收到|好的?|可以|谢谢|没问题|ok)[！!。\s]*$/iu.test(msg.text.trim())) return;
      this.review(j, 'booked_reply_unclear');
      return;
    }
    if (inTime && j.hold.until > this.now()) {
      j.state = 'proposed';
      this.queue(j, 'propose', `reconfirm:${msg.id}`);
      return;
    }
    if (j.hold) delete j.hold;
    j.state = 'awaiting_reply';
    this.queue(j, 'clarify', `clarify:${msg.id}`);
  }
  async book(j, signal) {
    const h = j.hold;
    if (!h || this.now() >= h.until) {
      this.expireHold(j);
      return;
    }
    const gap = this.config.buffer_minutes * minute;
    const events = await this.deps.busyMeetings(h.start - gap, h.end + gap, signal);
    if (j.cancelRequested) return;
    if (this.now() >= h.until) {
      this.expireHold(j);
      return;
    }
    if (
      [...events.filter((x) => !j.meeting || x.id !== j.meeting.id), ...this.store.busy(j)].some((b) =>
        overlap(h, b, gap),
      )
    ) {
      await this.propose(j, [], signal);
      return;
    }
    const slot = { start: h.start, end: h.end };
    const revision = j.revision + 1;
    const spec = {
      id: j.id,
      title: `技术面试 · ${j.id.slice(0, 8)} · ${revision}`,
      ...slot,
      timezone: j.zone,
      revision,
    };
    j.pending = j.meeting ? 'update' : 'create';
    j.pendingSpec = spec;
    this.store.save(j, 'meeting_' + j.pending + '_pending');
    const meeting = j.meeting
      ? await this.deps.updateMeeting(j.meeting, spec, signal)
      : await this.deps.createMeeting(spec, signal);
    this.completeBooking(j, meeting, slot, revision);
  }
  completeBooking(j, meeting, slot, revision) {
    delete j.pendingSpec;
    delete j.providerId;
    j.joinNumber = String(randomInt(1000, 10000));
    j.meeting = meeting;
    j.slot = slot;
    j.revision = revision;
    j.state = 'scheduled';
    j.reason = '';
    j.bookedAt = this.now();
    j.reminded = [];
    j.plan = false;
    j.preflight = false;
    delete j.hold;
    delete j.pending;
    this.queue(j, 'booked', `booked:${revision}`);
    this.store.save(j, 'meeting_booked');
  }
  expireHold(j) {
    delete j.hold;
    j.outbox = j.outbox.filter((m) => m.kind !== 'propose');
    j.state = 'awaiting_reply';
    this.store.save(j, 'slot_expired');
  }
  async cancel(j, signal) {
    if (j.pending) {
      this.review(j, 'meeting_outcome_unknown');
      return;
    }
    if (j.meeting) {
      j.pending = 'cancel';
      this.store.save(j, 'meeting_cancel_pending');
      await this.deps.cancelMeeting(j.meeting, signal);
      delete j.pending;
      delete j.meeting;
    }
    j.state = j.cancelRequested;
    j.reason = '';
    delete j.cancelRequested;
    delete j.hold;
    j.outbox = [];
    delete j.joinNumber;
    if (j.invited && j.state === 'cancelled') this.queue(j, 'cancelled');
    this.store.save(j, j.state);
  }
  async advance(j, signal) {
    const n = this.now();
    if (j.cancelRequested && j.state !== 'review') return this.cancel(j, signal);
    if (j.hold && j.hold.until <= n && !j.pending && j.state !== 'review') this.expireHold(j);
    const keep = (m) =>
      m.internal ||
      (m.kind === 'cancelled' && j.state === 'cancelled') ||
      (m.kind === 'expired' && j.state === 'expired') ||
      (m.kind === 'no_show' && j.state === 'no_show') ||
      (!terminalInterview.has(j.state) &&
        m.revision === j.revision &&
        (m.kind !== 'reminder' || (j.slot && j.slot.start - 5 * minute > n && j.state === 'scheduled')));
    const outbox = j.outbox.filter(keep);
    if (outbox.length !== j.outbox.length) {
      j.outbox = outbox;
      this.store.save(j, 'obsolete_mail_dropped');
    }
    const item = j.outbox.find((m) => !m.failure && (j.state !== 'review' || m.internal));
    if (j.state === 'review' || terminalInterview.has(j.state)) {
      if (item) return this.send(j, item, signal);
      return;
    }
    const msg = this.store.incoming(j);
    if (msg) {
      await this.interpret(j, msg, signal);
      this.store.queue.transaction(() => {
        this.store.save(j, 'reply_handled');
        this.store.consume(msg);
      });
      return;
    }
    if (item) return this.send(j, item, signal);
    if (j.state === 'queued') {
      j.state = 'inviting';
      this.queue(j, 'invite');
      this.store.save(j, 'invite_queued');
      return;
    }
    if (j.state === 'booking') return this.book(j, signal);
    if (j.state === 'scheduled') {
      for (const offset of this.config.reminders) {
        const due = j.slot.start - offset * minute;
        if (due > j.bookedAt && due <= n && n < j.slot.start - 5 * minute && !j.reminded.includes(offset)) {
          j.reminded.push(offset);
          if (!this.config.reminders.some((x) => x < offset && j.slot.start - x * minute <= n))
            this.queue(j, 'reminder', `remind:${j.revision}:${offset}`);
          this.store.save(j);
          return;
        }
      }
      return;
    }
    if (j.slot && j.slot.start - 15 * minute <= n) {
      this.review(j, 'reschedule_unresolved');
      return;
    }
    if (j.invited && !j.hold && !j.slot && n >= j.invited + this.config.expire_hours * hour) {
      j.state = 'expired';
      this.queue(j, 'expired');
      this.store.save(j, 'expired');
      return;
    }
    if (
      j.invited &&
      !j.hold &&
      !j.slot &&
      n >= j.invited + this.config.followup_hours * hour &&
      !j.sent.includes('followup')
    ) {
      this.queue(j, 'followup');
      this.store.save(j);
    }
  }
  handleFailure(j, e) {
    const reason = safeReason(e);
    if (j.pending && /^[0-9]{13,24}$/.test(e?.providerId)) j.providerId = e.providerId;
    if (j.pending && reason !== 'meeting_outcome_unknown' && e instanceof Fault) delete j.pending;
    this.review(j, j.pending ? 'meeting_outcome_unknown' : reason);
  }
}
