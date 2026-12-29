import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Fault } from './queue.mjs';

const subjects = {
  invite: '面试邀请',
  propose: '请确认面试时间',
  clarify: '请补充面试时间',
  alternatives: '请另选面试时间',
  booked: '面试已预约',
  reminder: '面试提醒',
  followup: '面试时间待确认',
  cancelled: '面试已取消',
  expired: '面试邀请已过期',
  no_show: '面试未能进行',
  report: '面试报告已生成',
  review: '面试需要人工处理',
};
const meeting = '时间：{{slot}}（{{timezone}}）\n腾讯会议号：{{meeting_code}}\n入会链接：{{join_url}}';
export const templates = Object.freeze({
  invite:
    '{{name}}，您好！\n\n想邀请您参加「{{title}}」的 AI 语音面试，大约需要 {{duration}} 分钟。\n\n{{slot}}方便吗？如果合适，直接回信告诉我就好，我会把腾讯会议邀请发给您。想换时间的话，说个大概就行。\n\n面试会在本地转写语音，由远程模型处理文字，记录和报告供招聘团队复核。您也可以选择不参加，或回复申请人工面试。',
  propose:
    '{{name}}，您好！\n\n那我们约在{{slot}}，您看方便吗？',
  clarify: '{{name}}，您好！\n\n您大概哪天方便？告诉我上午、下午或晚上就行，我来找个合适的时间。',
  alternatives:
    '{{name}}，您好！\n\n您提到的时间暂时排不开，换到{{options}}方便吗？',
  booked: `{{name}}，您好！\n\n「{{title}}」面试已预约。\n${meeting}\n\n如需改期或取消，请直接回复本邮件。`,
  reminder: `{{name}}，您好！\n\n提醒您按时参加「{{title}}」面试。\n${meeting}\n请提前检查麦克风和网络。`,
  followup:
    '{{name}}，您好！\n\n「{{title}}」面试时间仍待确认。如您愿意参加，请直接回复方便的日期和时间段（{{timezone}}）。',
  cancelled: '{{name}}，您好！\n\n「{{title}}」面试已取消，无需入会。如有疑问，请回复本邮件。',
  expired: '{{name}}，您好！\n\n「{{title}}」面试邀请已过期。如仍有意参加，请联系招聘负责人重新发起邀约。',
  no_show:
    '{{name}}，您好！\n\n我们未能在约定时间与您完成「{{title}}」面试。如需重新安排，请联系招聘负责人重新发起邀约。',
  report: '「{{title}}」的面试报告已生成，请在系统中查看。\n面试编号：{{interview_id}}',
  review: '「{{title}}」需要人工处理。\n面试编号：{{interview_id}}\n原因：{{reason}}',
});

const fields = new Set([
  'name',
  'title',
  'slot',
  'options',
  'meeting_code',
  'join_url',
  'interview_id',
  'timezone',
  'duration',
  'reason',
]);

export function renderMail(kind, values, overrides = {}) {
  if (!Object.hasOwn(templates, kind) || !values || !overrides) throw new Fault('invalid_mail_template');
  const template = Object.hasOwn(overrides, kind) ? overrides[kind] : templates[kind];
  if (typeof template !== 'string' || !template.trim()) throw new Fault('invalid_mail_template');
  function value(key) {
    const v = Object.hasOwn(values, key) ? values[key] : '';
    if (!fields.has(key) || typeof v !== 'string') throw new Fault('invalid_mail_template');
    return v;
  }
  const title = value('title').trim();
  if (/[\r\n\0]/.test(title)) throw new Fault('invalid_mail_header');
  const sameThread = ['propose', 'clarify', 'alternatives', 'booked', 'followup'].includes(kind);
  const subject = (sameThread ? 'Re: ' + subjects.invite : subjects[kind]) + (title ? `｜${title}` : '');
  const body = template.replace(/\{\{\s*(\w+)\s*\}\}|\{(\w+)\}/g, (_, a, b) => value(a || b));
  return { subject, body };
}

const script = fileURLToPath(new URL('./mail_bridge.py', import.meta.url));
const errors = new Set([
  'invalid_mail_config',
  'invalid_mail_cursor',
  'mail_cursor_reset',
  'mail_fetch_failed',
]);

// Only stdin carries account data. Neither the child environment nor diagnostics need it.
function bridge(op, config, input, signal) {
  if (signal?.aborted) throw new Fault('mail_cancelled');
  if (!config || typeof config !== 'object') throw new Fault('invalid_mail_config');
  const { from, sender_name, username, password } = config;
  const protocol = op === 'send' ? 'smtp' : 'imap';
  const account = {
    from,
    sender_name,
    username,
    password,
    host: config[`${protocol}_host`],
    port: config[`${protocol}_port`],
  };
  const json = JSON.stringify({ op, config: account, input });
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      ['-I', '-B', script],
      {
        env: { PATH: process.env.PATH },
        timeout: 60000,
        signal,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout) => {
        let result;
        if (!err) {
          try {
            result = JSON.parse(stdout);
          } catch {
            /* A lost SMTP response is ambiguous. */
          }
        }
        if (op === 'send') {
          const status = result?.status;
          resolve({ status: ['accepted', 'failed', 'retry'].includes(status) ? status : 'unknown' });
        } else if (typeof result?.cursor === 'string' && Array.isArray(result.messages)) {
          resolve(result);
        } else {
          const code = errors.has(result?.error) ? result.error : 'mail_fetch_failed';
          reject(new Fault(signal?.aborted ? 'mail_cancelled' : code));
        }
      },
    );
    child.stdin.on('error', () => {}); // execFile handles early exit and cancellation.
    child.stdin.end(json);
  });
}

function messageKey(id) {
  if (
    typeof id !== 'string' ||
    id.length > 512 ||
    /[^\x21-\x7e]/.test(id) ||
    !/^<?[^<>@]+@[^<>@]+>?$/.test(id) ||
    id.startsWith('<') !== id.endsWith('>')
  )
    throw new Fault('invalid_message_id');
  return id.startsWith('<') ? id : `<${id}>`;
}

// Coalesce concurrent sends and guard recent outcomes. The coordinator must persist
// accepted/unknown across restarts and only automatically replay explicit retry.
const sends = new Map();
const recent = new Set();
export async function sendMail(config, { to, subject, body, messageId, inReplyTo, references }, signal) {
  if (![to, subject, body].every((v) => typeof v === 'string' && v.trim()) || /[\r\n\0]/.test(to + subject))
    throw new Fault('invalid_mail_input');
  const input = {
    to,
    subject,
    body,
    messageId: messageKey(messageId),
    inReplyTo: inReplyTo ? messageKey(inReplyTo) : '',
    ...(references?.length ? { references: references.map(messageKey) } : {}),
  };
  const key = JSON.stringify([config?.from, input.messageId]);
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const prior = sends.get(key);
  if (prior) {
    if (digest !== prior.digest) throw new Fault('mail_id_conflict');
    return { status: await prior.status };
  }
  const status = bridge('send', config, input, signal).then((result) => result.status);
  sends.set(key, { digest, status });
  try {
    const outcome = await status;
    if (outcome === 'accepted' || outcome === 'unknown') {
      recent.add(key);
      if (recent.size > 1024) {
        const oldest = recent.values().next().value;
        sends.delete(oldest);
        recent.delete(oldest);
      }
    }
    return { status: outcome };
  } finally {
    if (!recent.has(key)) sends.delete(key);
  }
}

export async function fetchReplies(config, { cursor = '', limit = 20 } = {}, signal) {
  if (typeof cursor !== 'string' || !Number.isSafeInteger(limit) || limit < 1)
    throw new Fault('invalid_mail_cursor');
  return bridge('fetch', config, { cursor, limit: Math.min(50, limit) }, signal);
}
