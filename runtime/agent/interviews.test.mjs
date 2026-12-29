import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Runtime } from './server.mjs';
import { Interviews } from './interviews.mjs';
import { Fault } from './queue.mjs';

const minute = 60_000;
const origin = Date.parse('2031-01-06T00:00:00Z'); // Monday, 08:00 in Shanghai
const bundle = (who = 'one') => ({
  op: 'interview submit',
  background: '投递制造业工程师。内部备注 INTERNAL_ONLY',
  resume: Buffer.from('%PDF-1.4\nsynthetic').toString('base64'),
  questions: {
    items: [
      {
        candidate_name: '测试' + who,
        candidate_email: who + '@example.org',
        request_id: 'req-' + who,
        questionnaire: {
          schema_version: 1,
          title: '交付工程师',
          questions: Array.from({ length: 16 }, (_, i) => ({
            id: 'q' + i,
            type: i ? 'audio_record' : 'video_upload',
            prompt: '问题' + i + '，请描述一次真实项目。',
          })),
        },
      },
    ],
  },
});
const config = {
  enabled: true,
  lead_minutes: 30,
  organizer_email: 'operator@example.org',
  mail: {
    from: 'hiring@example.org',
    smtp_host: 'smtp.example.org',
    imap_host: 'imap.example.org',
    username: 'synthetic',
    password: 'synthetic-only',
  },
};
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'iv-fixture-'));
  const x = {
    now: origin,
    inbox: [],
    mail: [],
    created: [],
    updated: [],
    cancelled: [],
    busy: [],
    speech: [],
    connections: [],
    enabled: 0,
    ended: 0,
    muted: 0,
    agents: [],
    attendance: 2,
    send: 'accepted',
    turns: [],
    actions: [],
  };
  const services = {
    extractResume: async () => 'PDF_ONLY 订单系统',
    ready: async () => {},
    preflight: async () => {},
    fetchReplies: async (_c, { cursor }) => {
      if (x.mailDown) throw new Fault('mail_fetch_failed');
      return { messages: x.inbox.slice(Number(cursor || 0)), cursor: String(x.inbox.length) };
    },
    sendMail: async (_c, message) => {
      x.mail.push(message);
      return { status: x.send };
    },
    busyMeetings: async () => x.busy,
    createMeeting: async (spec) => {
      x.created.push(spec);
      if (x.sparse)
        throw Object.assign(new Fault('meeting_outcome_unknown'), { providerId: '1234567890000' });
      if (x.ambiguous) throw new Fault('meeting_outcome_unknown');
      return { id: '1234567890000', code: '123456789', url: 'https://meeting.tencent.com/dm/demo' };
    },
    updateMeeting: async (m, spec) => {
      x.updated.push(spec);
      return m;
    },
    cancelMeeting: async (m) => {
      x.cancelled.push(m.id);
    },
    reconcileMeeting: async (id, spec) => {
      assert.equal(spec.id, x.created[0].id);
      return { id, code: '123456789', url: 'https://meeting.tencent.com/dm/demo' };
    },
    wait: async (ms) => {
      x.now += ms;
    },
    connectMeeting: async (m) => {
      x.connections.push(m.id);
      return {
        attendance: async () => ({ count: x.attendance, verified: true }),
        enableAudio: async () => {
          x.enabled++;
        },
        silence: async () => {
          x.muted++;
        },
        leave: async () => {
          x.ended++;
          if (x.leaveFail) throw new Fault('meeting_leave_review_required');
        },
        voice: async (req) => {
          if (req.op === 'speak') {
            x.speech.push(req.text);
            return { played: true };
          }
          assert.equal(req.op, 'listen');
          return { text: x.turns.shift() ?? '', final: true };
        },
      };
    },
  };
  x.restart = () => {
    x.runtime?.queue.db.close();
    const runtime = new Runtime(dir, dir);
    runtime.gateway.config = { model: 'test-only' };
    runtime.interviews = new Interviews(runtime, dir, {
      services,
      now: () => x.now,
      scheduler: async (_instruction, data) => {
        x.agents.push(['scheduler', data]);
        if (data.text === '确认') return { intent: 'confirm', windows: [] };
        if (data.text === '放弃面试') return { intent: 'decline', windows: [] };
        const day = origin + Math.floor((x.now - origin) / (1440 * minute)) * 1440 * minute;
        return {
          intent: data.booked ? 'reschedule' : 'availability',
          windows: [
            {
              start: day + (data.text === '改期' ? 1440 : 0) * minute,
              end: day + (data.text === '改期' ? 1440 + 480 : 480) * minute,
            },
          ],
        };
      },
      interviewer: async (_instruction, data) => {
        x.agents.push(['interviewer', data]);
        if (data.questions) return { items: data.questions.map((q) => ({ id: q.id, focus: '订单去重' })) };
        if (data.question)
          return data.question.id === 'q1' && data.turns.length === 1
            ? { action: 'followup', question: '你发现重复后做了什么？' }
            : { action: 'next' };
        return { items: [] };
      },
    });
    x.runtime = runtime;
    x.svc = runtime.interviews;
  };
  x.restart();
  t.after(() => {
    x.runtime.interviews.close();
    x.runtime.queue.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  x.request = (p) => x.runtime.dispatch(p);
  x.tick = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await x.svc.tick();
      x.now += 1000;
    }
  };
  x.reply = (to, text, parent = x.mail.filter((m) => m.to === to + '@example.org').at(-1)?.messageId) => {
    x.now += 31000;
    const msg = {
      id: `<reply-${x.inbox.length}@example.org>`,
      from: to + '@example.org',
      text,
      inReplyTo: parent,
      receivedAt: x.now,
    };
    x.inbox.push(msg);
    return msg;
  };
  x.status = (id) => x.request({ op: 'interview status', id });
  x.setup = async () => x.request({ op: 'interview configure', config });
  x.book = async () => {
    await x.setup();
    const { id } = await x.request(bundle());
    await x.tick(2);
    x.reply('one', '明天有空');
    await x.tick(2);
    x.reply('one', '确认');
    await x.tick(3);
    const j = await x.status(id);
    assert.equal(j.state, 'scheduled', JSON.stringify(j));
    return j;
  };
  x.join = async (j) => {
    x.now = j.start - 4 * minute;
    await x.tick();
    for (let i = 0; i < 100 && x.svc.locks.size; i++) await sleep(3);
    assert.equal(x.svc.locks.size, 0);
    return x.status(j.id);
  };
  return x;
}

test('default is offline, no implicit send after enabling, retries deduplicate and credentials stay private', async (t) => {
  const x = fixture(t);
  const a = await x.request(bundle());
  assert.equal(a.reason, 'automation_disabled');
  const view = await x.setup();
  assert.equal(view.mail.has_password, true);
  assert.ok(!JSON.stringify(view).includes('synthetic-only'));
  assert.equal(statSync(x.svc.settings.path).mode & 0o777, 0o600);
  await assert.rejects(
    x.request({ op: 'interview configure', config: { mail: { imap_host: 'different.example.org' } } }),
    /mail_password_required/,
  );
  await x.tick(2);
  assert.equal(x.mail.length, 0);
  await x.request({ op: 'interview control', id: a.id, action: 'resume' });
  await x.tick(2);
  assert.equal(x.mail.length, 1);
  x.restart();
  assert.equal((await x.request(bundle())).id, a.id);
  await assert.rejects(x.request({ ...bundle(), background: 'changed' }), /request_id_conflict/);
  assert.equal(x.mail.length, 1);
});

const relayId = (id) => id.replace(/^</, '<0123456789abCDef+');

test('first invitation holds one real slot and conversational assent books it once', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  x.busy = [{ start: origin + 60 * minute, end: origin + 120 * minute }];
  await x.tick(2);
  const first = await x.status(id);
  assert.equal(first.state, 'proposed');
  assert.ok(first.start >= x.busy[0].end + 15 * minute);
  assert.match(x.mail[0].body, /北京时间.*周一.*\d\d:\d\d–\d\d:\d\d/);
  assert.doesNotMatch(x.mail[0].body, /Asia\/Shanghai|具体日期|回复“确认”/);
  assert.equal(x.created.length, 0);
  x.restart();
  x.svc.scheduler.ask = async (_, data) => {
    assert.equal(data.history.length, 1);
    assert.equal(data.history[0].role, 'organizer');
    assert.equal(data.proposal.start, first.start);
    return { intent: 'confirm', windows: [] };
  };
  const message = x.reply('one', '可以的啊', relayId(x.mail[0].messageId));
  x.inbox.push(message);
  await x.tick(4);
  assert.equal((await x.status(id)).state, 'scheduled');
  assert.equal(x.created.length, 1);
  assert.equal(x.created[0].start, first.start);
  assert.equal(x.mail[1].subject, 'Re: ' + x.mail[0].subject);
  assert.deepEqual(x.mail[1].references, [message.inReplyTo, message.id]);
  assert.match(x.mail[1].body, /腾讯会议号/);
});

test('broad preferences, a later time after restart and a conditional reply stay in one negotiation', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  const tomorrow = origin + 1440 * minute;
  function respond(_, data) {
    if (data.text === '可以，不过要先问领导')
      return { intent: 'clarify', windows: [], reply: '好，等您和领导确认后再告诉我就行。' };
    if (data.text === '合适的啊') return { intent: 'confirm', windows: [] };
    const later = data.text === '能晚一点吗';
    if (later) {
      assert.equal(data.proposal.start, tomorrow + 480 * minute);
      assert.equal(data.history[1].text, '我明天下午都有空');
      assert.match(data.history[2].text, /16:00/);
    }
    return {
      intent: 'availability',
      windows: [{ start: tomorrow + (later ? 510 : 300) * minute, end: tomorrow + 600 * minute }],
      preferred: tomorrow + (later ? 540 : 480) * minute,
      reply: later ? '可以，往后挪到{slot}怎么样？' : '那就约在{slot}，您看方便吗？',
    };
  }
  x.svc.scheduler.ask = respond;
  x.reply('one', '我明天下午都有空');
  await x.tick(2);
  assert.match(x.mail[1].body, /16:00–17:00/);
  x.restart();
  x.svc.scheduler.ask = respond;
  x.reply('one', '能晚一点吗');
  await x.tick(2);
  assert.match(x.mail[2].body, /往后挪到.*17:00–18:00/);
  x.reply('one', '合适的啊', x.mail[1].messageId);
  await x.tick(2);
  assert.equal(x.created.length, 0);
  x.reply('one', '可以，不过要先问领导');
  await x.tick(2);
  assert.match(x.mail.at(-1).body, /领导.*[\s\S]*17:00/);
  assert.equal(x.created.length, 0);
  x.reply('one', '合适的啊');
  await x.tick(3);
  assert.equal(x.created.length, 1);
  assert.equal(x.created[0].start, tomorrow + 540 * minute);
});

test('weekend evenings end by 20:00, blocked preferences get one confirmable alternative', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  const start = origin + (5 * 24 + 11) * 60 * minute;
  x.svc.scheduler.ask = async (_, data) => data.text === 'OK'
    ? { intent: 'confirm', windows: [] }
    : { intent: 'availability', windows: [{ start, end: start + 120 * minute }], preferred: start,
        reply: 'https://example.invalid/ {slot}' };
  x.reply('one', '周六晚上七点有空');
  await x.tick(2);
  assert.match(x.mail[1].body, /周六.*19:00–20:00/);
  assert.doesNotMatch(x.mail[1].body, /https/);
  x.busy = [{ start, end: start + 60 * minute }];
  x.reply('one', 'OK');
  await x.tick(3);
  assert.equal(x.created.length, 0);
  const other = await x.status(id);
  assert.equal(other.state, 'proposed');
  assert.notEqual(other.start, start);
  assert.equal(x.mail.at(-1).body.match(/–/gu).length, 1);
  x.reply('one', 'OK');
  await x.tick(3);
  assert.equal(x.created[0].start, other.start);
});

test('relay-prefixed invite and proposal references survive restart and confirm once', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  const invite = relayId(x.mail[0].messageId);
  const reply = x.reply('one', '明天下午有空', invite);
  reply.id = '<0123456789abcdef+iv.sender@example.org>';
  reply.references = [invite];
  await x.tick(2);
  assert.equal((await x.status(id)).state, 'proposed');
  assert.equal(x.mail[1].inReplyTo, reply.id);
  x.restart();
  const proposal = relayId(x.mail[1].messageId);
  const confirmation = x.reply('one', '确认', proposal);
  confirmation.references = [invite, proposal];
  x.inbox.push(confirmation);
  await x.tick(4);
  assert.equal((await x.status(id)).state, 'scheduled');
  assert.equal(x.created.length, 1);
});

test('relay aliases require a known full ID, one job and the matching sender', async (t) => {
  const x = fixture(t);
  await x.setup();
  const a = await x.request(bundle());
  const b = await x.request(bundle('two'));
  await x.tick(2);
  const [first, second] = x.mail.map((m) => m.messageId);
  const alias = relayId(first);
  x.reply('two', '有空', alias);
  x.reply('one', '有空', alias.replace('@example.org', '@other.example.org'));
  x.reply('one', '有空', alias.replace('<0', '<z'));
  x.reply('one', '有空', alias.replace('<0', '<'));
  x.reply('one', '有空', relayId(alias));
  x.reply('one', '有空', first).references = [relayId(second)];
  await x.tick(2);
  assert.equal(x.agents.length, 0);
  assert.equal(x.mail.length, 2);
  assert.equal((await x.status(a.id)).state, 'proposed');
  assert.equal((await x.status(b.id)).state, 'proposed');
  x.reply('one', '有空', '').references = [alias];
  await x.tick(2);
  assert.equal((await x.status(a.id)).state, 'proposed');
  assert.equal((await x.status(b.id)).state, 'proposed');
  assert.equal(x.agents.length, 1);
  assert.equal(x.mail.length, 3);
  assert.equal(x.mail.at(-1).to, 'one@example.org');
});

test('two candidates, concurrent availability, spoof, duplicate and late replies', async (t) => {
  const x = fixture(t);
  await x.setup();
  const a = await x.request(bundle());
  const b = await x.request(bundle('two'));
  await x.tick(2);
  const original = x.mail[0].messageId;
  x.reply('two', '确认', original);
  await x.tick();
  assert.equal(x.created.length, 0);
  x.reply('one', '有空');
  x.reply('two', '有空');
  await x.tick(2);
  const a1 = await x.status(a.id),
    b1 = await x.status(b.id);
  assert.equal(a1.state, 'proposed');
  assert.equal(b1.state, 'proposed');
  const [earlier, later] = [a1, b1].sort((left, right) => left.start - right.start);
  assert.ok(later.start >= earlier.end + 15 * minute);
  x.reply('one', '确认', original);
  await x.tick();
  assert.equal(x.created.length, 0);
  const m = x.reply('one', '确认');
  x.inbox.push(m);
  await x.tick(4);
  assert.equal(x.created.length, 1);
  x.restart();
  await x.tick(2);
  assert.equal(x.created.length, 1);
  assert.equal(x.mail.filter((m) => m.body.includes('/dm/demo')).length, 1);
  assert.doesNotMatch(JSON.stringify(await x.status(a.id)), /hiring@|one@|123456789|PDF_ONLY|INTERNAL_ONLY/);
});

test('an expired hold cannot be confirmed and a changed external calendar is rechecked', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  x.reply('one', '有空');
  await x.tick(2);
  let j = await x.status(id);
  x.busy = [{ id: 'busy', start: j.start, end: j.end }];
  x.reply('one', '确认');
  await x.tick(3);
  assert.equal(x.created.length, 0);
  j = await x.status(id);
  assert.equal(j.state, 'proposed');
  x.now = j.hold_until + 1;
  x.reply('one', '确认');
  await x.tick(3);
  assert.equal(x.created.length, 0);
});

test('reschedule preserves the original booking until confirmed, then invalidates old start; cancellation releases it', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  x.reply('one', '改期');
  await x.tick(2);
  assert.equal((await x.status(j.id)).start, j.start);
  assert.equal(x.updated.length, 0);
  x.reply('one', '确认');
  await x.tick(4);
  const next = await x.status(j.id);
  assert.equal(next.revision, 2);
  assert.ok(next.start > j.start);
  x.now = j.start;
  await x.tick();
  assert.equal(x.connections.length, 0);
  await x.request({ op: 'interview cancel', id: j.id });
  await x.tick(2);
  assert.equal((await x.status(j.id)).state, 'cancelled');
  assert.equal(x.cancelled.length, 1);
  x.now = next.start;
  await x.tick();
  assert.equal(x.connections.length, 0);
});

test('complete 16-topic interview, answer-specific followup, independent contexts, report and notification survive restart', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  const number = x.mail.find((m) => m.body.includes('本场面试编号')).body.match(/编号为 ([0-9]{4})/)[1];
  x.turns = [
    '我同意',
    number,
    ...Array.from({ length: 17 }, (_, i) => '我在订单中发现重复并且修复了问题' + i),
    '没有',
  ];
  const done = await x.join(j);
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.equal(done.progress.covered, 16);
  assert.equal(done.progress.followups, 1);
  assert.equal(x.enabled, 1);
  assert.equal(x.ended, 1);
  assert.equal(x.muted, 1);
  assert.ok(x.speech.includes('你发现重复后做了什么？'));
  for (const [role, data] of x.agents) {
    const s = JSON.stringify(data);
    if (role === 'scheduler') assert.doesNotMatch(s, /PDF_ONLY|INTERNAL_ONLY|问题1/);
    else assert.doesNotMatch(s, /@example.org|明天有空|reply-/);
  }
  x.restart();
  await x.tick();
  const report = JSON.parse((await x.request({ op: 'interview report', id: j.id, format: 'json' })).content);
  assert.equal(report.questions.length, 16);
  assert.equal(report.questions[1].turns.length, 2);
  assert.equal(report.evidence.length, 7);
  assert.match((await x.request({ op: 'interview report', id: j.id, format: 'md' })).content, /16\/16/);
  assert.equal(x.mail.at(-1).to, config.organizer_email);
  assert.doesNotMatch(x.mail.at(-1).body, /PDF_ONLY|发现重复/);
});

for (const [count, answers, outcome] of [
  [1, [], 'no_show'],
  [3, [], 'review'],
  [2, ['不同意'], 'declined'],
  [2, ['我同意', '不清楚', '我不知道'], 'review'],
]) {
  test('attendance and consent stop before question one: ' + outcome, async (t) => {
    const x = fixture(t);
    const j = await x.book();
    x.attendance = count;
    x.turns = answers;
    const done = await x.join(j);
    assert.equal(done.state, outcome);
    assert.equal(x.enabled, count === 2 ? 1 : 0);
    assert.equal(done.progress.covered, 0);
    assert.equal(
      x.speech.some((s) => s.includes('问题0')),
      false,
    );
    await assert.rejects(x.request({ op: 'interview report', id: j.id }), /report_not_ready/);
  });
}

test('mailbox is checked before joining and a late decline cancels the booking', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  x.reply('one', '放弃面试');
  await x.join(j);
  await x.tick(4);
  assert.equal(x.connections.length, 0);
  assert.equal(x.cancelled.length, 1);
  assert.equal((await x.status(j.id)).state, 'declined');
});

test('offline mailbox blocks opening the microphone and does not block read-only status', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  x.mailDown = true;
  const view = await x.join(j);
  assert.equal(view.state, 'review');
  assert.equal(x.connections.length, 0);
});

test('notification failure is distinct from cancellation and never repeats a remote cancellation', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  await x.request({ op: 'interview cancel', id: j.id });
  x.send = 'unknown';
  await x.tick(2);
  x.restart();
  await x.request({ op: 'interview cancel', id: j.id });
  await x.tick(3);
  const view = await x.status(j.id);
  assert.equal(view.state, 'cancelled');
  assert.equal(view.notification_error, 'mail_outcome_unknown');
  assert.equal(x.cancelled.length, 1);
});

test('server restart with an in-flight write fails closed; known ID is reconciled read-only', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  x.reply('one', '有空');
  await x.tick(2);
  x.sparse = true;
  x.reply('one', '确认');
  await x.tick(2);
  x.restart();
  const before = await x.status(id);
  assert.equal(before.state, 'booking');
  assert.doesNotMatch(JSON.stringify(before), /1234567890000/);
  await x.tick(3);
  const after = await x.status(id);
  assert.equal(after.state, 'scheduled');
  assert.equal(after.events.filter((e) => e.type === 'meeting_reconciled').length, 1);
  assert.equal(x.mail.filter((m) => m.to === config.organizer_email).length, 0);
  assert.equal(x.mail.filter((m) => m.body.includes('/dm/demo')).length, 1);
  assert.equal(x.created.length, 1);
});

test('legacy review recovers after restart with automation enabled, only once', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  x.sparse = true;
  x.reply('one', '确认');
  await x.tick(2);
  x.svc.scheduler.review(x.svc.store.get(id), 'meeting_outcome_unknown');
  await x.request({ op: 'interview configure', config: { enabled: false } });
  x.restart();
  await x.tick(5);
  assert.equal((await x.status(id)).state, 'review');
  assert.equal(x.mail.length, 1);
  await x.setup();
  await x.tick(4);
  x.restart();
  await x.tick(3);
  assert.equal(x.created.length, 1);
  assert.equal(x.mail.length, 2);
  assert.equal(x.mail[1].to, 'one@example.org');
  assert.equal((await x.status(id)).state, 'scheduled');
});

test('failed checks stay read-only with bounded backoff across restart, then explicit recovery', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick(2);
  x.sparse = true;
  x.reply('one', '确认');
  await x.tick(2);
  let reads = 0;
  const fail = async () => {
    reads++;
    throw new Fault('meeting_outcome_unknown');
  };
  x.svc.scheduler.deps.reconcileMeeting = fail;
  await x.tick(3);
  assert.equal(reads, 1);
  x.restart();
  x.svc.scheduler.deps.reconcileMeeting = fail;
  await x.tick(40);
  assert.equal(reads, 3);
  assert.equal((await x.status(id)).state, 'review');
  assert.equal(x.mail.filter((m) => m.to === config.organizer_email).length, 1);
  assert.equal(x.mail.filter((m) => m.body.includes('/dm/demo')).length, 0);
  x.restart();
  await x.tick(4);
  assert.equal((await x.status(id)).state, 'review');
  await x.request({ op: 'interview control', id, action: 'resume' });
  await x.tick(3);
  assert.equal(x.created.length, 1);
  assert.equal((await x.status(id)).state, 'scheduled');
});

test('outstanding reminder is retired at start; delayed provider exit does not erase report', async (t) => {
  const x = fixture(t);
  const j = await x.book();
  x.now = j.start - 29 * minute;
  await x.tick();
  x.send = 'retry';
  await x.tick();
  x.leaveFail = true;
  x.send = 'accepted';
  x.turns = ['我同意', x.svc.store.get(j.id).joinNumber, ...Array(17).fill('我核验过实际订单内容。'), '没有'];
  const view = await x.join(j);
  assert.equal(view.report_ready, true);
  assert.equal(view.reason, 'meeting_leave_review_required');
  await x.tick(3);
  assert.equal(x.mail.filter((m) => m.subject.includes('面试提醒')).length, 1);
});

test('a reply to an earlier invite after a reminder is valid; mixed references are not', async (t) => {
  const x = fixture(t);
  await x.setup();
  const a = await x.request(bundle());
  await x.request(bundle('two'));
  await x.tick(2);
  const original = x.mail[0].messageId,
    foreign = x.mail[1].messageId;
  const invalid = x.reply('one', '有空', original);
  invalid.references = [foreign];
  await x.tick();
  assert.equal((await x.status(a.id)).state, 'proposed');
  assert.equal(x.agents.length, 0);
  x.now += 49 * 60 * minute;
  await x.tick(2);
  assert.ok(x.mail.at(-1).body.includes('待确认'));
  assert.equal(x.mail.at(-1).subject, 'Re: ' + x.mail[1].subject);
  const msg = x.reply('one', '有空', '<prior-inbound@example.org>');
  msg.references = [original];
  await x.tick(2);
  assert.equal((await x.status(a.id)).state, 'proposed');
});

test('recovery does not repeat a pending SMTP delivery or an interrupted interview', async (t) => {
  const x = fixture(t);
  await x.setup();
  const { id } = await x.request(bundle());
  await x.tick();
  const j = x.svc.store.get(id);
  j.outbox[0].sending = true;
  x.svc.store.save(j);
  x.restart();
  await x.tick(2);
  assert.equal((await x.status(id)).reason, 'mail_outcome_unknown');
  assert.equal(x.mail.filter((m) => m.to === 'one@example.org').length, 0);
  const second = await x.request(bundle('two'));
  const b = x.svc.store.get(second.id);
  b.state = 'interviewing';
  x.svc.store.save(b);
  x.restart();
  await x.tick(2);
  assert.equal((await x.status(b.id)).reason, 'interview_interrupted');
  assert.equal(x.connections.length, 0);
});

test('misconfigured templates stop before delivery; mobile configuration does not expose credentials', async (t) => {
  const x = fixture(t);
  await x.setup();
  await assert.rejects(
    x.request({ op: 'interview configure', config: { templates: { booked: '省略时间与链接' } } }),
    /incomplete_mail_template/,
  );
  assert.ok(!JSON.stringify(await x.request({ op: 'interview config' })).includes('synthetic-only'));
  assert.deepEqual(x.mail, []);
});

test('lost mail acknowledgement or ambiguous meeting creation is never replayed', async (t) => {
  const x = fixture(t);
  await x.setup();
  x.send = 'unknown';
  const a = await x.request(bundle());
  await x.tick(2);
  x.restart();
  x.send = 'accepted';
  await x.tick(3);
  assert.equal((await x.status(a.id)).state, 'review');
  assert.equal(x.mail.filter((m) => m.to === 'one@example.org').length, 1);
  const b = await x.request(bundle('two'));
  await x.tick(2);
  x.reply('two', '有空');
  await x.tick(2);
  x.ambiguous = true;
  x.reply('two', '确认');
  await x.tick(2);
  x.restart();
  await x.tick(3);
  assert.equal(x.created.length, 1);
  assert.equal((await x.status(b.id)).reason, 'meeting_outcome_unknown');
  await assert.rejects(
    x.request({ op: 'interview control', id: b.id, action: 'resume' }),
    /manual_reconciliation_required/,
  );
});
