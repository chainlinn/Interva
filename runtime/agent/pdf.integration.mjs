// Executed in an isolated Debian image in CI. Exercise real Poppler + OCR
// through the public Runtime dispatch, using only a synthetic image-based PDF.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Runtime } from './server.mjs';

const root = mkdtempSync(join(tmpdir(), 'interva-ocr-'));
const runtime = new Runtime(root, root);
try {
  const pdf = execFileSync('python3', [
    '-B',
    '-c',
    `
import io, sys
from PIL import Image,ImageDraw,ImageFont
im=Image.new('RGB',(1000,1250),'white')
f=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',50)
ImageDraw.Draw(im).text((105,205), 'PROJECT DELTA', font=f,fill='black')
pdf=io.BytesIO()
im.save(pdf,'PDF')
sys.stdout.buffer.write(pdf.getvalue())`,
  ]);
  const question = (i) => ({
    id: `test_${i}`,
    type: i ? 'audio_record' : 'video_upload',
    prompt: `合成题目 ${i}`,
  });
  const req = {
    op: 'interview submit',
    background: '合成面试背景',
    resume: pdf.toString('base64'),
    questions: {
      items: [
        {
          candidate_name: '合成测试',
          candidate_email: 'fixture@example.org',
          request_id: 'ci-only',
          questionnaire: {
            schema_version: 1,
            title: '工程师',
            questions: Array.from({ length: 16 }, (_, i) => question(i)),
          },
        },
      ],
    },
  };
  const ticket = await runtime.dispatch(req);
  assert.equal(ticket.state, 'review');
  assert.equal(ticket.reason, 'automation_disabled');
  const material = JSON.parse(readFileSync(join(root, 'interviews', ticket.id, 'materials.json'), 'utf8'));
  assert.match(material.resume, /PROJECT\s+DELTA/i);
  assert.equal((await runtime.dispatch(req)).id, ticket.id);
  console.log('Synthetic image-only PDF imported and recognized. Outreach disabled.');
} finally {
  runtime.interviews.close();
  runtime.queue.db.close();
  rmSync(root, { recursive: true, force: true });
}
