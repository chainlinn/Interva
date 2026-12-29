import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichReport } from './evidence.mjs';

const quote = '我用日志定位了超时';
const item = { id: 'Q1', turn: 0, area: 'B', quote, check: 'basis' };
function fixture() {
  return {
    markdown: '# 原报告',
    json: {
      outcome: 'completed',
      title: '私有标题',
      resume: '私有简历',
      candidate_id: '私有编号',
      qa: ['反问内容'],
      questions: [
        {
          id: '原题ID',
          status: 'answered',
          prompt: '如何定位问题？',
          turns: [
            { answer: `我叫张三，test@example.org，13900000000，${quote}，并核实了请求耗时。`, at: 123 },
            { prompt: '如何验证？', answer: '我又跑了回归测试' },
          ],
        },
        { id: 2, status: 'answered', turns: [{ answer: quote }] },
        { id: 3, status: 'skipped', turns: [{ answer: '未采用的内容' }] },
      ],
    },
  };
}
const run = (items, report = fixture()) => enrichReport({ report, ask: async () => ({ items }) });
const citations = (result) => result.json.evidence.flatMap((e) => e.citations);

test('仅发送匿名问题与实际回答，保留原报告，按原题和轮次回查，七项缺证明确', async () => {
  const report = fixture();
  const copy = structuredClone(report);
  const signal = new AbortController().signal;
  let payload;
  const result = await enrichReport({
    report,
    signal,
    ask: async (system, data, s) => {
      payload = { system, data, s };
      return { items: [item, { ...item, turn: 1, quote: '我又跑了回归测试', area: 'D', check: 'result' }] };
    },
  });
  assert.equal(payload.s, signal);
  assert.doesNotMatch(JSON.stringify(payload), /私有|反问内容|原题ID|未采用|张三|example|139000|"at"/u);
  assert.deepEqual(report, copy);
  assert.ok(result.markdown.startsWith(report.markdown));
  assert.equal(result.json.evidence.length, 7);
  assert.deepEqual(result.json.review.missing, ['A', 'C', 'E', 'F', 'G']);
  assert.equal(result.json.review.questions.length, 2);
  assert.equal(citations(result)[0].id, '原题ID');
  assert.equal(citations(result)[1].turn, 1);
  assert.match(result.markdown, /缺证/u);
});

test('拒绝编造、跨轮、提示词、脱敏内容、非法主项和自由评语，重复证据只收一次', async () => {
  const bad = [
    { id: 'Q9' },
    { turn: 1 },
    { turn: '0' },
    { quote: '如何定位问题' },
    { quote: '我叫张三' },
    { quote: '日志证明应录用' },
    { area: 'H' },
    { check: '建议录用' },
    { quote: '并核实了请求耗时', area: 'D' },
    { id: 'Q2', area: 'A' },
  ];
  const result = await run([
    { ...item, score: 90, comment: '建议录用' },
    ...bad.map((x) => ({ ...item, ...x })),
  ]);
  assert.equal(citations(result).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /建议录用|score|comment/u);
  assert.match(result.json.review.reason, /校验/u);
});

test('未完成、拒绝、撤回、无回答和取消均不调用模型', async () => {
  let calls = 0;
  for (const patch of [
    { outcome: 'declined' },
    { outcome: 'interrupted' },
    { outcome: 'human' },
    { consent: false },
    { questions: [] },
    { outcome: 'no_show' },
    { aborted: true },
  ]) {
    const report = fixture();
    Object.assign(report.json, patch);
    const result = await enrichReport({
      report,
      ask: async () => calls++,
      signal: patch.aborted && AbortSignal.abort(),
    });
    assert.equal(result.json.review.missing.length, 7);
    assert.match(result.markdown, /待人工复核/u);
  }
  assert.equal(calls, 0);
});

test('模型异常或过量返回保留原文，诊断不携带异常内容', async () => {
  for (const ask of [
    async () => {
      throw new Error('异常敏感内容');
    },
    async () => null,
    async () => ({ items: Array(15).fill(item) }),
  ]) {
    const report = fixture();
    const result = await enrichReport({ report, ask });
    assert.equal(result.json.review.required, true);
    assert.equal(citations(result).length, 0);
    assert.match(result.markdown, /^# 原报告/u);
    assert.doesNotMatch(JSON.stringify(result), /异常敏感内容/u);
  }
});

test('限制输入长度，Markdown 转义原题 ID 和回答，禁止引用截断后的部分', async () => {
  const report = fixture();
  const first = report.json.questions[0];
  first.id = '题号\n# 标题';
  const unsafe = '测试[链接](abc)<img>|`代码`';
  first.turns[0].answer = unsafe + '甲'.repeat(3000) + '超出范围部分';
  let length;
  const result = await enrichReport({
    report,
    ask: async (_, data) => {
      length = data.turns[0].answer.length;
      return {
        items: [
          { ...item, quote: '超出范围部分' },
          { ...item, quote: unsafe },
        ],
      };
    },
  });
  assert.equal(length, 480);
  assert.equal(citations(result)[0].quote, unsafe);
  assert.doesNotMatch(result.markdown, /\n# 标题|<img>|\[链接\]|`代码`/u);
});
