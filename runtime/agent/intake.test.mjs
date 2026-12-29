import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { PassThrough } from 'node:stream';
import { Fault } from './queue.mjs';
import { parseBundle, extractResume } from './intake.mjs';

const pdf = Buffer.from('%PDF-1.7\nsynthetic\n%%EOF\n');
const resume = pdf.toString('base64');
const background = '- **候选人姓名**：测试甲\n- **邮箱：** test+one@EXAMPLE.ORG\n';
function form() {
  return {
    schema_version: 1,
    title: '开发岗位',
    questions: Array.from({ length: 16 }, (_, i) => ({
      id: `Q-${16 - i}`,
      type: i ? 'audio_record' : 'video_upload',
      prompt: `问题 ${i + 1}`,
      ...(i ? {} : { instructions: '请口述。' }),
    })),
  };
}
const item = () => ({
  candidate_name: '乙',
  candidate_email: 'second@example.org',
  candidate_id: 'c.02',
  request_id: 'req-2',
  batch_name: '第一批',
  questionnaire: form(),
});
const bundle = (questions = form(), overrides = {}) =>
  parseBundle({ background, resume, questions, ...overrides });
const fault = (message) => (e) => e instanceof Fault && e.message === message;

test('singleton uses its own metadata and preserves ordered IDs, types and instructions', () => {
  const entry = item();
  entry.questionnaire.questions[5].id = 42;
  const result = bundle({ items: [entry] });
  assert.deepEqual(result.candidate, { id: 'c.02', name: '乙', email: 'second@example.org' });
  assert.equal(result.request_id, 'req-2');
  assert.equal(result.title, '开发岗位');
  assert.deepEqual(result.questions, entry.questionnaire.questions);
  assert.deepEqual(result.resume, pdf);
  assert.equal(result.background, background);
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  assert.equal(result.digest, bundle({ items: [{ ...entry, request_id: 'other' }] }).digest);
  entry.questionnaire.questions[0].prompt += ' changed';
  assert.notEqual(result.digest, bundle({ items: [entry] }).digest);
});

test('invalid evaluations never fall back to another candidate or bare questionnaire', () => {
  for (const items of [
    undefined,
    null,
    {},
    [],
    [null],
    [item(), item()],
    [{}],
    [{ ...item(), candidate_email: undefined }],
    [{ ...item(), candidate_name: '' }],
    [{ ...item(), questionnaire: null }],
    [{ ...item(), request_id: 'bad\r\nvalue' }],
    [{ ...item(), candidate_id: {} }],
    [{ ...item(), batch_name: 7 }],
  ]) {
    assert.throws(() => bundle({ items }), Fault);
  }
  assert.throws(() => bundle({ ...form(), items: [item()] }), fault('invalid_evaluation'));
  assert.throws(() => bundle({ ...form(), items: [] }), fault('invalid_evaluation'));
});

test('bare questionnaire reads explicit multilingual Markdown fields and stable defaults', () => {
  const first = bundle();
  assert.equal(first.candidate.name, '测试甲');
  assert.equal(first.candidate.email, 'test+one@example.org');
  assert.equal(first.request_id, first.digest);
  assert.equal(first.digest, bundle().digest);
  const md =
    '---\ncandidate_name: "测试甲"\nCandidate E-mail: test+one@example.org\n' +
    '候选人编号：C-002\nrequest_id: `req_02`\n批次名称：春季\n---';
  const second = bundle(form(), { background: md });
  assert.deepEqual(second.candidate, { ...first.candidate, id: 'C-002' });
  assert.equal(second.request_id, 'req_02');
  assert.notEqual(second.digest, first.digest);
  const table = '| 氏名 | テスト |\n| メールアドレス | test+one@example.org |';
  assert.equal(bundle(form(), { background: table }).candidate.id, first.candidate.id);
  const bilingual = '**姓名（Candidate Name）：** **测试甲**\n邮箱 / Email: <test+one@example.org>';
  assert.deepEqual(bundle(form(), { background: bilingual }).candidate, first.candidate);
});

test('no recipient guessing, conflicting fields, header injection or malformed mailboxes', () => {
  for (const value of [
    'a',
    'a@example',
    'a@example..org',
    'a..b@example.org',
    'a@-a.org',
    'a@example.org,b@example.org',
    'a@example.org\r\nBcc: other@example.org',
    'test <a@example.org>',
    'a@b@c.org',
  ]) {
    assert.throws(
      () => bundle({ items: [{ ...item(), candidate_email: value }] }),
      fault('invalid_candidate_email'),
    );
  }
  for (const md of [
    '姓名：甲\n联系其他人 other@example.org',
    '姓名：甲\n```\nEmail: other@example.org\n```',
    background + 'email: other@example.org',
    '邮箱：user@example.org',
    '姓名：甲\n邮箱：a@example.org\0',
    '\udfff',
    ' ',
  ]) {
    assert.throws(() => bundle(form(), { background: md }), Fault);
  }
});

test('schema, count, type sequence, unique IDs, prompts and instructions are required as specified', () => {
  for (const change of [
    (f) => {
      f.schema_version = '1';
    },
    (f) => {
      f.title = '';
    },
    (f) => f.questions.pop(),
    (f) => f.questions.push(f.questions[1]),
    (f) => {
      f.questions[0].type = 'audio_record';
    },
    (f) => {
      f.questions[7].type = 'video_upload';
    },
    (f) => {
      f.questions[3].id = 'Q-16';
    },
    (f) => {
      f.questions[1].id = '';
    },
    (f) => {
      f.questions[1].prompt = ' ';
    },
    (f) => {
      f.questions[1].instructions = {};
    },
    (f) => {
      delete f.questions[4];
    },
  ]) {
    const questionnaire = form();
    change(questionnaire);
    assert.throws(
      () => bundle(questionnaire),
      fault(questionnaire.questions.length === 16 ? 'invalid_questionnaire' : 'expected_16_questions'),
    );
  }
});

test('PDF and base64 validation rejects malformed and oversized input', async () => {
  for (const value of [
    null,
    pdf,
    '',
    'YQ==',
    `data:application/pdf;base64,${resume}`,
    `${resume}\n`,
    `${resume}!`,
    `${resume}=`,
    'A'.repeat(14 * 1024 * 1024),
  ]) {
    assert.throws(() => bundle(form(), { resume: value }), fault('invalid_resume'));
  }
  await assert.rejects(extractResume(Buffer.from('bad')), fault('invalid_resume'));
});

// Capture the real launcher arguments and pipes without installing or invoking system tools.
function tools(t, outputs) {
  const calls = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    const stdin = new PassThrough();
    const call = { file, args: args.slice(5), options };
    calls.push(call);
    stdin.once('data', (input) => {
      call.input = input;
      const output = outputs.shift();
      queueMicrotask(() =>
        output instanceof Error ? callback(output) : callback(null, Buffer.from(output)),
      );
    });
    return {
      stdin,
      kill: (signal) => {
        call.killed = signal;
      },
    };
  });
  return calls;
}

test('text PDFs stay in pipes and do not invoke OCR', async (t) => {
  const calls = tools(t, ['  第一页\fSecond page\n\f']);
  assert.equal(await extractResume(pdf), '第一页\n\nSecond page');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/usr/bin/python3');
  assert.deepEqual(calls[0].input, pdf);
  assert.deepEqual(calls[0].args, ['/usr/bin/pdftotext', '-enc', 'UTF-8', '-f', '1', '-l', '9', '-', '-']);
  assert.equal(calls[0].options.env.OMP_THREAD_LIMIT, '1');
  assert.ok(calls[0].options.maxBuffer && calls[0].options.timeout);
});

test('mixed PDF keeps leading and trailing scanned pages in order and renders each once', async (t) => {
  const calls = tools(t, ['\ftext\f\f', 'img1', ' 扫描页 1\n', 'img3', ' scanned 3\n']);
  assert.equal(await extractResume(pdf), '扫描页 1\n\ntext\n\nscanned 3');
  assert.equal(calls.length, 5);
  for (const i of [1, 3]) {
    assert.deepEqual(calls[i].args, [
      '/usr/bin/pdftoppm',
      '-f',
      String(i),
      '-l',
      String(i),
      '-singlefile',
      '-gray',
      '-scale-to',
      '2000',
      '-',
    ]);
    assert.deepEqual(calls[i].input, pdf);
    assert.deepEqual(calls[i + 1].args, ['/usr/bin/tesseract', 'stdin', 'stdout', '-l', 'chi_sim+eng']);
    assert.equal(calls[i + 1].input.toString(), `img${i}`);
  }
});

test('limits, empty OCR, malformed UTF-8 and private tool errors fail closed', async (t) => {
  const calls = tools(t, [
    '\f'.repeat(9),
    '\f',
    'img',
    '  ',
    Buffer.from([0xff]),
    new Error('private details'),
    '\f\f',
    'img',
    '甲'.repeat(24000),
    'img',
    '乙'.repeat(24000),
  ]);
  for (const code of [
    'resume_too_many_pages',
    'resume_no_text',
    'resume_extraction_failed',
    'resume_extraction_failed',
    'resume_text_too_large',
  ]) {
    await assert.rejects(extractResume(pdf), fault(code));
  }
  assert.equal(calls.length, 11);
});

test('cancellation before and during a call is sanitized and stops subsequent steps', async (t) => {
  const controller = new AbortController();
  const calls = tools(t, ['\f']);
  await assert.rejects(extractResume(pdf, AbortSignal.abort('private')), fault('resume_cancelled'));
  assert.equal(calls.length, 0);
  const result = extractResume(pdf, controller.signal);
  controller.abort(new Error('private'));
  await assert.rejects(result, fault('resume_cancelled'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].killed, 'SIGKILL');
});
