import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { Fault } from './queue.mjs';

const maxPDF = 10 * 1024 * 1024;
const maxPages = 8;
const maxText = 128 * 1024;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function text(value, limit, code, multiline = false) {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value) > limit ||
    !value.isWellFormed() ||
    !value.trim() ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value) ||
    (!multiline && /[\r\n\t\u2028\u2029]/u.test(value))
  )
    throw new Fault(code);
  return value.trim();
}

function identifier(value, code) {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_.:@-]{1,128}$/u.test(value)) throw new Fault(code);
  return value;
}

function mailbox(value) {
  const address = text(value, 254, 'invalid_candidate_email');
  const [local, domain, ...rest] = address.split('@');
  if (
    rest.length ||
    !domain?.includes('.') ||
    local.length > 64 ||
    !/^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) ||
    /(^\.|\.\.|\.$)/.test(local) ||
    !domain.split('.').every((s) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(s))
  ) {
    throw new Fault('invalid_candidate_email');
  }
  return `${local}@${domain.toLowerCase()}`;
}

const fields = new Map();
for (const [key, labels] of Object.entries({
  candidate_name: [
    'candidatename',
    'candidate',
    'name',
    'applicantname',
    '姓名',
    '候选人',
    '候选人姓名',
    '候选人名称',
    '候選人',
    '候選人姓名',
    '应聘者姓名',
    '氏名',
    '候補者名',
    '지원자명',
  ],
  candidate_email: [
    'candidateemail',
    'candidateemailaddress',
    'email',
    'emailaddress',
    'applicantemail',
    '邮箱',
    '邮箱地址',
    '电子邮箱',
    '电子邮件',
    '电子邮件地址',
    '联系邮箱',
    '候选人邮箱',
    '候选人email',
    '候选人电子邮箱',
    '候选人邮件地址',
    '候选人电子邮件',
    '应聘者邮箱',
    '電子郵件',
    '候選人信箱',
    '候選人電子郵件',
    '信箱',
    'メールアドレス',
    '이메일',
  ],
  candidate_id: ['candidateid', '候选人id', '候选人编号', '候選人id', '候選人編號', '候補者id', '지원자id'],
  request_id: ['requestid', '请求id', '请求编号', '請求id', 'リクエストid', '요청id'],
  batch_name: ['batchname', '批次名称', '批次名', '批次', '批次名稱', 'バッチ名', '배치명'],
})) {
  for (const label of labels) fields.set(label, key);
}

// Only explicit metadata lines can supply an address. Never search prose for a recipient.
function metadata(background) {
  const result = {};
  let fence;
  for (let line of background.split(/\r\n?|\n/)) {
    line = line.trim();
    const mark = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence) continue;
    line = line.replace(/^(?:[-*+]|#{1,6})\s+/, '');
    const match = line.startsWith('|')
      ? line.match(/^\|([^|]{1,80})\|([^|]*)\|?$/)
      : line.match(/^([^:：=]{1,80})[:：=](.*)$/);
    if (!match) continue;
    const label = match[1]
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s_*`-]/g, '');
    // Bilingual labels such as “邮箱 (Candidate Email)” must agree on one field.
    const labels = label.split(/[()/]/).filter(Boolean);
    const key = fields.get(labels[0]);
    if (!key || !labels.every((part) => fields.get(part) === key)) continue;
    let value = match[2]
      .trim()
      .replace(/^\*\*\s+/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .trim();
    value = value.replace(/^([`'"])(.*)\1$/, '$2');
    if (key === 'candidate_email') value = value.replace(/^<([^<>]+)>$/, '$1');
    if (Object.hasOwn(result, key) && result[key] !== value) throw new Fault('conflicting_metadata');
    result[key] = value;
  }
  return result;
}

function parseQuestions(form) {
  const invalid = 'invalid_questionnaire';
  if (
    !record(form) ||
    form.schema_version !== 1 ||
    !Array.isArray(form.questions) ||
    Object.hasOwn(form, 'items')
  )
    throw new Fault(invalid);
  if (form.questions.length !== 16) throw new Fault('expected_16_questions');
  const title = text(form.title, 512, invalid);
  const ids = new Set();
  const questions = Array.from(form.questions, (q, i) => {
    if (!record(q) || q.type !== (i === 0 ? 'video_upload' : 'audio_record')) throw new Fault(invalid);
    const id = Number.isSafeInteger(q.id) ? q.id : identifier(q.id, invalid);
    if (ids.has(String(id))) throw new Fault(invalid);
    ids.add(String(id));
    const question = { id, type: q.type, prompt: text(q.prompt, 8192, invalid, true) };
    if (q.instructions !== undefined && q.instructions !== '') {
      question.instructions = text(q.instructions, 8192, invalid, true);
    }
    return question;
  });
  return { title, questions };
}

function checkPDF(buffer) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length > maxPDF ||
    !/^%PDF-(?:1\.[0-7]|2\.0)\s/.test(buffer.toString('latin1', 0, 9))
  )
    throw new Fault('invalid_resume');
}

export function parseBundle(payload) {
  if (!record(payload)) throw new Fault('invalid_bundle');
  const { background, questions: input, resume: encoded } = payload;
  text(background, maxText, 'invalid_background', true);
  if (!record(input)) throw new Fault('invalid_questionnaire');
  let info, form;
  if (Object.hasOwn(input, 'items')) {
    if (
      !Array.isArray(input.items) ||
      input.items.length !== 1 ||
      !record(input.items[0]) ||
      Object.hasOwn(input, 'questions') ||
      Object.hasOwn(input, 'schema_version')
    )
      throw new Fault('invalid_evaluation');
    info = input.items[0];
    form = info.questionnaire;
  } else {
    info = metadata(background);
    form = input;
  }
  const { title, questions } = parseQuestions(form);
  const name = text(info.candidate_name, 256, 'invalid_candidate_name');
  const email = mailbox(info.candidate_email);
  const id =
    info.candidate_id === undefined ? hash(email) : identifier(info.candidate_id, 'invalid_candidate_id');
  const candidate = { id, name, email };
  const batch = info.batch_name === undefined ? '' : text(info.batch_name, 512, 'invalid_batch_name');
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(maxPDF / 3))
    throw new Fault('invalid_resume');
  const resume = Buffer.from(encoded, 'base64');
  checkPDF(resume);
  if (resume.toString('base64') !== encoded) throw new Fault('invalid_resume');
  const digest = hash(JSON.stringify([candidate, batch, title, questions, background, hash(resume)]));
  const request_id =
    info.request_id === undefined ? digest : identifier(info.request_id, 'invalid_request_id');
  return { request_id, candidate, title, questions, background, resume, digest };
}

// Debian's Python launcher replaces itself with the tool. Limits survive exec, and
// cancellation kills the actual tool. PDF, page images and text use pipes only.
const limitTool = `
import os, resource, sys
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_CPU, (10, 10))
resource.setrlimit(resource.RLIMIT_AS, (768 << 20, 768 << 20))
os.execv(sys.argv[1], sys.argv[1:])
`;

function run(tool, args, input, signal, maxBuffer = maxText) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const argv = ['-I', '-B', '-S', '-c', limitTool, `/usr/bin/${tool}`, ...args];
    const child = childProcess.execFile(
      '/usr/bin/python3',
      argv,
      {
        encoding: 'buffer',
        maxBuffer,
        timeout: 15000,
        killSignal: 'SIGKILL',
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
      },
      (error, stdout) => {
        signal.removeEventListener('abort', kill);
        if (error) reject(new Fault('resume_extraction_failed'));
        else resolve(stdout);
      },
    );
    // Node 22's execFile abort path can send SIGTERM regardless of killSignal.
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    child.stdin.once('error', kill);
    child.stdin.end(input);
  });
}

function clean(buffer) {
  return new TextDecoder('utf-8', { fatal: true })
    .decode(buffer)
    .replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '');
}

export async function extractResume(buffer, signal) {
  checkPDF(buffer);
  const deadline = AbortSignal.timeout(45000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    // Poppler emits a form feed after each page, including pages with no text.
    const raw = await run(
      'pdftotext',
      ['-enc', 'UTF-8', '-f', '1', '-l', String(maxPages + 1), '-', '-'],
      buffer,
      stop,
    );
    const pages = clean(raw)
      .replace(/\f[\r\n]*$/, '')
      .split('\f', maxPages + 1);
    if (pages.length > maxPages) throw new Fault('resume_too_many_pages');
    for (let i = 0; i < pages.length; i++) {
      pages[i] = pages[i].trim();
      if (/[\p{L}\p{N}]/u.test(pages[i])) continue;
      const page = String(i + 1);
      const args = ['-f', page, '-l', page, '-singlefile', '-gray', '-scale-to', '2000', '-'];
      const image = await run('pdftoppm', args, buffer, stop, 4 * 1024 * 1024);
      if (!image.length) throw new Fault('resume_extraction_failed');
      pages[i] = clean(await run('tesseract', ['stdin', 'stdout', '-l', 'chi_sim+eng'], image, stop)).trim();
    }
    stop.throwIfAborted();
    const result = pages.filter(Boolean).join('\n\n');
    if (!/[\p{L}\p{N}]/u.test(result)) throw new Fault('resume_no_text');
    if (Buffer.byteLength(result) > maxText) throw new Fault('resume_text_too_large');
    return result;
  } catch (error) {
    if (signal?.aborted) throw new Fault('resume_cancelled');
    if (deadline.aborted) throw new Fault('resume_timeout');
    throw error instanceof Fault ? error : new Fault('resume_extraction_failed');
  }
}
