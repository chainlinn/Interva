import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Writable } from 'node:stream';
import test from 'node:test';
import { Fault } from './queue.mjs';
import { fetchReplies, renderMail, sendMail, templates } from './mail.mjs';

const config = {
  from: 'hr@example.test',
  sender_name: '面试组',
  username: 'synthetic',
  password: 'test-only',
  smtp_host: 'smtp.example.test',
  smtp_port: 465,
  imap_host: 'imap.example.test',
  imap_port: 993,
};
const mail = {
  to: 'candidate@example.test',
  subject: '面试通知',
  body: '您好！',
  messageId: 'action@example.test',
  inReplyTo: '<thread@example.test>',
};

// Capture the private stdin pipe without creating a child or opening a socket.
function fakeBridge(t, replies) {
  const calls = [];
  const mock = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'python3');
    assert.ok(!JSON.stringify([args, options]).includes(config.password));
    assert.ok(!options.shell);
    return {
      stdin: new Writable({
        write(data, encoding, done) {
          calls.push(JSON.parse(data));
          const reply = replies.shift();
          queueMicrotask(() => callback(reply instanceof Error ? reply : null, JSON.stringify(reply)));
          done();
        },
      }),
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

test('all 12 Chinese templates have fixed subjects and interpolate only known fields', () => {
  const values = {
    name: '林同学',
    title: '开发',
    slot: '周一',
    timezone: '北京时间',
    duration: '30',
    meeting_code: '123456789',
    join_url: 'https://example.test/join',
    options: '周一\n周二',
    interview_id: 'demo',
    reason: '待审核',
  };
  assert.deepEqual(Object.keys(templates), [
    'invite',
    'propose',
    'clarify',
    'alternatives',
    'booked',
    'reminder',
    'followup',
    'cancelled',
    'expired',
    'no_show',
    'report',
    'review',
  ]);
  for (const kind of Object.keys(templates)) {
    const { subject, body } = renderMail(kind, values);
    assert.match(subject, /开发/);
    assert.match(body, /\p{Script=Han}/u);
    assert.doesNotMatch(body, /[{}]|undefined/);
    if (['booked', 'reminder'].includes(kind)) {
      assert.ok(body.includes(values.join_url) && body.includes(values.meeting_code));
    }
  }
  const custom = renderMail(
    'invite',
    { ...values, name: '{{reason}}$&' },
    { invite: '你好，{{ name }}。{title}' },
  );
  assert.equal(custom.subject, renderMail('invite', values).subject);
  assert.equal(custom.body, '你好，{{reason}}$&。开发');
  assert.throws(() => renderMail('__proto__', values), Fault);
  assert.throws(() => renderMail('invite', values, { invite: '{{password}}' }), Fault);
  assert.throws(() => renderMail('invite', values, { invite: { subject: '修改' } }), Fault);
  assert.throws(() => renderMail('invite', { title: 'x\r\nBcc: x' }), Fault);
});

test('one action, one recipient, normalized ID and a cached acceptance', async (t) => {
  const calls = fakeBridge(t, [{ status: 'accepted' }]);
  const action = () => sendMail(config, { ...mail, messageId: `<${mail.messageId}>` });
  const outcomes = await Promise.all([sendMail(config, mail), action()]);
  assert.deepEqual(outcomes, [{ status: 'accepted' }, { status: 'accepted' }]);
  outcomes[0].status = 'retry';
  assert.deepEqual(await action(), { status: 'accepted' });
  await assert.rejects(sendMail(config, { ...mail, body: 'different' }), /mail_id_conflict/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config.host, config.smtp_host);
  assert.deepEqual(calls[0].input, { ...mail, messageId: `<${mail.messageId}>` });
});

test('retry is replayable, lost response is sticky, error details stay private', async (t) => {
  const calls = fakeBridge(t, [{ status: 'retry' }, new Error('private material')]);
  const action = () => sendMail(config, { ...mail, messageId: 'lost@example.test' });
  assert.deepEqual(await action(), { status: 'retry' });
  assert.deepEqual(await action(), { status: 'unknown' });
  assert.deepEqual(await action(), { status: 'unknown' });
  assert.equal(calls.length, 2);
});

test('opaque cursor and safe fetch errors', async (t) => {
  const page = { messages: [], cursor: '17:34' };
  const calls = fakeBridge(t, [page, { error: 'mail_cursor_reset' }, { error: 'private' }]);
  assert.deepEqual(await fetchReplies(config, { cursor: '', limit: 4 }), page);
  assert.equal(calls[0].config.port, 993);
  assert.deepEqual(calls[0].input, { cursor: '', limit: 4 });
  await assert.rejects(fetchReplies(config, page), /mail_cursor_reset/);
  await assert.rejects(
    fetchReplies(config, page),
    (e) => e instanceof Fault && e.message === 'mail_fetch_failed',
  );
  await assert.rejects(fetchReplies(config, { limit: 0 }), Fault);
  await assert.rejects(fetchReplies(config, {}, AbortSignal.abort()), /mail_cancelled/);
  await assert.rejects(sendMail(config, { ...mail, messageId: 'bad\n@id' }), Fault);
  assert.equal(calls.length, 3);
});

test('invalid input and pre-cancelled sends stop before launching the bridge', async (t) => {
  const calls = fakeBridge(t, []);
  const item = { ...mail, messageId: 'cancel@example.test' };
  await assert.rejects(sendMail(config, item, AbortSignal.abort()), /mail_cancelled/);
  await assert.rejects(sendMail(null, item), /invalid_mail_config/);
  await assert.rejects(sendMail(config, { ...item, subject: 'x\r\nCc: test' }), /invalid_mail_input/);
  await assert.rejects(sendMail(config, { ...item, inReplyTo: '<a@example.test' }), /invalid_message_id/);
  assert.equal(calls.length, 0);
});

test('real bridge refuses missing settings before opening a connection', async () => {
  await assert.rejects(fetchReplies({}, {}), /invalid_mail_config/);
  assert.deepEqual(await sendMail({}, { ...mail, messageId: 'offline@example.test' }), { status: 'failed' });
});
