import test from 'node:test';
import assert from 'node:assert/strict';
import { Fault } from './queue.mjs';
import { planInterview, conductInterview, reportInterview } from './interviewer.mjs';

const questions = Array.from({ length: 16 }, (_, i) => ({
  id: `Q${i + 1}`,
  type: i ? 'audio_record' : 'video_upload',
  prompt: i ? `案例 ${i + 1} 的处理方法是什么？` : '请录制视频，介绍一次项目经历。',
}));
const materials = { background: '合成岗位材料', resume: '合成简历内容', questions };
const title = '测试岗位';
const replies = () => ['我同意', ...questions.map((q) => `回答${q.id}`), '没有了'];
function fixture(input = replies()) {
  let time = 1_800_000_000_000;
  const events = [],
    snapshots = [],
    speech = [];
  const advance = (ms) => {
    time += ms;
  };
  const args = {
    ...materials,
    name: '测试候选人',
    title,
    start: time,
    end: time + 30 * 60000,
    now: () => time,
    wait: async (ms) => advance(ms),
    noShowMinutes: 2,
    progress: null,
    plan: null,
    signal: new AbortController().signal,
    control: () => ({}),
    attendance: async () => {
      events.push('verified');
      return { count: 2, verified: true };
    },
    enableAudio: async () => {
      events.push('enable');
    },
    ask: async () => ({ action: 'next' }),
    checkpoint: async (p) => {
      snapshots.push(p);
    },
    voice: async ({ op, text, timeout }, { signal }) => {
      signal.throwIfAborted();
      events.push(op);
      if (op === 'speak') {
        speech.push(text);
        return { played: true };
      }
      assert.equal(op, 'listen');
      assert.ok(Number.isInteger(timeout) && timeout > 0 && timeout <= 60);
      const next = input.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Fault('listen_timeout');
      return typeof next === 'string' ? { text: next } : next;
    },
  };
  return { args, events, speech, snapshots, advance };
}

test('计划按原题 ID 绑定，屏蔽模型多余字段和异常消息', async () => {
  const plan = await planInterview({
    ...materials,
    ask: async () => ({
      items: [
        { id: 'Q16', focus: '核实结果', other: '不应保存' },
        { id: '未知', focus: '忽略' },
      ],
    }),
  });
  assert.deepEqual(
    plan.items.map((q) => q.id),
    questions.map((q) => q.id),
  );
  assert.deepEqual(plan.items[15], { id: 'Q16', focus: '核实结果' });
  await assert.rejects(
    planInterview({
      ...materials,
      ask: async () => {
        throw Error('私密');
      },
    }),
    (e) => e instanceof Fault && e.message === 'interview_plan_failed',
  );
  await assert.rejects(planInterview({ questions: questions.slice(1) }), /invalid_questions/);
});

test('完整流程按题序提问，合并分段，保留插话、追问和反问证据', async () => {
  const input = replies();
  input.splice(1, 1, { text: '先调研', partial: true }, { text: '再验证', final: true }, '访谈十个人');
  input.splice(-1, 0, '工作时间如何？');
  const { args, events, speech, snapshots } = fixture(input);
  const calls = [];
  args.control = () => (calls.length ? {} : { hint: '核实人数' });
  args.ask = async (_, data) => {
    calls.push(data);
    return calls.length === 1
      ? { action: 'followup', question: '有多少人？', evidence: '伪造事实' }
      : { action: 'next' };
  };
  const voice = args.voice;
  args.voice = async (...params) => {
    const result = await voice(...params);
    return params[0].text?.includes('第一题') ? { interrupted: true, played: false } : result;
  };
  const { progress, outcome } = await conductInterview(args);
  assert.equal(outcome, 'completed');
  assert.deepEqual(events.slice(0, 3), ['verified', 'enable', 'speak']);
  assert.equal(events.filter((e) => e === 'enable').length, 1);
  for (const term of ['AI', '不录音', '远程模型', '招聘', '留存', '同意'])
    assert.ok(speech[0].includes(term));
  assert.match(speech[1], /口述/);
  assert.doesNotMatch(speech[1], /录制视频/);
  assert.match(speech.at(-1), /再见/);
  assert.equal(progress.covered, 16);
  assert.equal(progress.followups, 1);
  assert.equal(progress.index, 15);
  assert.equal(calls[0].hint, '核实人数');
  assert.equal(calls[0].turns[0].answer, '先调研 再验证');
  assert.deepEqual(
    progress.entries.map((e) => e.id),
    questions.map((q) => q.id),
  );
  assert.equal(progress.entries[0].turns[0].interrupted, true);
  assert.equal(progress.entries[0].turns[1].answer, '访谈十个人');
  assert.equal(progress.qa[0].query, '工作时间如何？');
  assert.equal(snapshots[0].phase, 'waiting');
  assert.equal(snapshots[0].covered, 0);
  assert.ok(snapshots.some((p) => p.phase === 'closing'));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshots.at(-1))), progress);
  const report = reportInterview({ title, questions, progress, outcome });
  assert.equal(report.json.questions[15].turns[0].answer, '回答Q16');
  assert.match(report.markdown, /访谈十个人/);
  assert.match(report.markdown, /工作时间如何/);
  assert.doesNotMatch(JSON.stringify(report), /合成简历|核实人数|伪造事实|我同意/);
});

test('超过 240 字的主问题可无损分句，不拆开代理对', async () => {
  const { args, speech } = fixture();
  args.questions = structuredClone(questions);
  const long = '背景。' + '甲'.repeat(239) + '🧪'.repeat(121) + '乙'.repeat(241) + '？';
  args.questions[1].prompt = long;
  await conductInterview(args);
  assert.ok(speech.every((s) => s.trim() && s.length <= 240 && s.isWellFormed()));
  assert.equal(speech.slice(2, speech.indexOf(questions[2].prompt)).join(''), long);
});

test('等待至缺席期限，不开麦；迟到后只开麦一次', async () => {
  const absent = fixture();
  absent.args.attendance = async () => ({ count: 1, verified: true });
  const result = await conductInterview(absent.args);
  assert.equal(result.outcome, 'no_show');
  assert.equal(absent.args.now(), absent.args.start + 120000);
  assert.deepEqual(absent.events, []);
  const late = fixture();
  late.args.attendance = async () => ({
    verified: true,
    count: late.args.now() < late.args.start + 60000 ? 1 : 2,
  });
  assert.equal((await conductInterview(late.args)).progress.lateMinutes, 1);
  assert.equal(late.events.filter((e) => e === 'enable').length, 1);
});

test('人数不可信或多人时不启用音频', async () => {
  for (const state of [
    { count: 2, verified: false },
    { count: 3, verified: true },
  ]) {
    const { args, events } = fixture();
    args.attendance = async () => state;
    assert.equal((await conductInterview(args)).outcome, 'human');
    assert.deepEqual(events, []);
  }
});

test('拒绝、授权未确认、撤回、要求人工均停止，授权前的转写不落入进度', async () => {
  for (const [input, expected] of [
    [['我不同意'], 'declined'],
    [['我想想'], 'human'],
    [['同意', '撤回授权'], 'declined'],
    [['请转人工'], 'human'],
  ]) {
    const { args, snapshots } = fixture(input);
    const result = await conductInterview(args);
    assert.equal(result.outcome, expected);
    assert.equal(result.progress.covered, 0);
    assert.doesNotMatch(JSON.stringify(snapshots), /我不同意|我想想|撤回授权|请转人工/);
  }
});

test('监听中暂停取消进行中的语音操作，恢复后重听，跳题不计入覆盖', async () => {
  const input = replies();
  input.splice(2, 1);
  const { args, snapshots, speech, advance } = fixture(input);
  let pause = false,
    interrupted = false,
    skipped = false;
  const voice = args.voice;
  args.voice = async (req, opts) => {
    if (req.op === 'listen' && speech.length === 2 && !interrupted) {
      pause = true;
      return new Promise((_, reject) =>
        opts.signal.addEventListener(
          'abort',
          () => {
            interrupted = true;
            reject(new Fault('voice_unavailable'));
          },
          { once: true },
        ),
      );
    }
    return voice(req, opts);
  };
  args.control = () => {
    if (!skipped && snapshots.at(-1)?.index === 1) {
      skipped = true;
      return { skip: true };
    }
    return { paused: pause };
  };
  args.wait = async (ms) => {
    pause = false;
    advance(ms);
  };
  const { progress } = await conductInterview(args);
  assert.ok(interrupted && snapshots.some((p) => p.phase === 'paused'));
  assert.equal(progress.covered, 15);
  assert.equal(progress.entries[1].status, 'skipped');
  assert.equal(progress.entries[2].turns[0].answer, '回答Q3');
});

test('人工接管、提前结束、音频异常和外部取消都有安全结果', async () => {
  for (const [cmd, expected] of [
    [{ takeover: true }, 'human'],
    [{ finish: true }, 'completed'],
  ]) {
    const { args, snapshots, speech } = fixture();
    args.control = () => (snapshots.at(-1)?.covered ? cmd : {});
    const result = await conductInterview(args);
    assert.equal(result.outcome, expected);
    assert.equal(result.progress.covered, 1);
    assert.equal(speech.at(-1).includes('再见'), !!cmd.finish);
  }
  const { args } = fixture(['同意', Error('不能泄露的转写')]);
  const result = await conductInterview(args);
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.reason, 'listen_failed');
  assert.doesNotMatch(JSON.stringify(result), /不能泄露/);
  args.signal = AbortSignal.abort();
  assert.equal((await conductInterview(args)).reason, 'interview_aborted');
});

test('真实语音分段与超时合并，故障降级，证据安全渲染', async () => {
  const input = replies();
  input.splice(
    1,
    1,
    { text: '第一段', duration: 3 },
    { text: '<img> [链接](x)', duration: 2 },
    new Fault('listen_timeout'),
  );
  const { args } = fixture(input);
  args.ask = async () => {
    throw Error('敏感错误');
  };
  const result = await conductInterview(args);
  assert.equal(result.progress.covered, 16);
  const report = reportInterview({ title, questions, ...result });
  assert.equal(report.json.questions[0].turns[0].answer, '第一段 <img> [链接](x)');
  assert.doesNotMatch(report.markdown, /<img>|敏感错误|\[链接\]\(x\)/);
});

test('等待后暂停，恢复时再次核验人数，未达要求时不开麦', async () => {
  const { args, events, advance } = fixture();
  let count = 0,
    paused = false;
  args.attendance = async () => {
    count++;
    if (count === 1) paused = true;
    return { verified: true, count: count === 1 ? 2 : 3 };
  };
  args.control = () => ({ paused });
  args.wait = async (ms) => {
    paused = false;
    advance(ms);
  };
  assert.equal((await conductInterview(args)).outcome, 'human');
  assert.equal(count, 2);
  assert.deepEqual(events, []);
});

test('候选人中途离开立即停止，不向空会议播放后续问题', async () => {
  const { args, speech, advance } = fixture();
  args.attendance = async () => ({ verified: true, count: speech.length ? 1 : 2 });
  args.ask = async () => {
    advance(11000);
    return { action: 'next' };
  };
  const result = await conductInterview(args);
  assert.equal(result.reason, 'participant_left');
  assert.equal(result.progress.covered, 1);
  assert.equal(speech.length, 2);
});

test('明确完整授权后开始，讨论不同意见不等于撤回授权，插话要求可重问', async () => {
  const input = replies();
  input.splice(
    0,
    2,
    { text: '同意', partial: true },
    '我同意参加本次面试',
    '没听清',
    '我不同意那个方案，所以做了验证',
  );
  const { args, speech } = fixture(input);
  const voice = args.voice;
  args.voice = async (...params) => {
    const result = await voice(...params);
    return speech.length === 3 && params[0].op === 'speak' ? { interrupted: true } : result;
  };
  const result = await conductInterview(args);
  assert.equal(result.progress.covered, 16);
  assert.equal(speech[0], speech[1]);
  assert.equal(speech[2], speech[3]);
  assert.equal(result.progress.entries[0].turns[0].interrupted, true);
  assert.match(result.progress.entries[0].turns[0].answer, /做了验证/);
});

test('单题最多两次追问，全程最多八次，反问答复被打断时报告标为待跟进', async () => {
  const input = ['我同意', ...Array(24).fill('已做过一次验证'), '何时通知结果？', '没有了'];
  const { args } = fixture(input);
  args.ask = async (_, data) => ({ action: 'followup', question: `请补充第${data.turns.length}个细节？` });
  const voice = args.voice;
  args.voice = async (req, opts) =>
    req.text?.includes('供招聘团队参考') ? { played: false, interrupted: true } : voice(req, opts);
  const result = await conductInterview(args);
  assert.equal(result.progress.covered, 16);
  assert.equal(result.progress.followups, 8);
  assert.ok(result.progress.entries.every((item) => item.turns.length <= 3));
  assert.equal(result.progress.qa[0].played, false);
  const { markdown } = reportInterview({ title, questions, ...result });
  assert.match(markdown, /待招聘团队跟进/);
  assert.doesNotMatch(markdown, /供招聘团队参考/);
});

test('超时的模型不会拖住面试，跟进不挤占下一题', async () => {
  const { args, advance } = fixture();
  let first = true,
    cancelled = false;
  args.ask = async (_, data, signal) => {
    if (!first) return { action: 'next' };
    first = false;
    signal.addEventListener('abort', () => {
      cancelled = true;
    });
    advance(9000);
    return new Promise(() => {});
  };
  const result = await conductInterview(args);
  assert.ok(cancelled);
  assert.equal(result.progress.covered, 16);
  assert.equal(result.progress.followups, 0);
});

test('多次无应答转人工，检查点失败立即停止且无原始错误', async () => {
  const silent = fixture(['同意']);
  assert.equal((await conductInterview(silent.args)).reason, 'no_response');
  const { args, events } = fixture();
  args.checkpoint = async () => {
    throw new Fault('敏感数据');
  };
  await assert.rejects(
    conductInterview(args),
    (e) => e instanceof Fault && e.message === 'checkpoint_failed',
  );
  assert.deepEqual(events, []);
});

test('剩余时间不足时不追问，给反问和收尾留时间', async () => {
  const { args, speech, advance } = fixture();
  args.end = args.start + 120000;
  let asked = 0;
  args.ask = async () => {
    asked++;
    return { action: 'followup', question: '请补充？' };
  };
  const voice = args.voice;
  args.voice = async (...params) => {
    advance(3500);
    return voice(...params);
  };
  const result = await conductInterview(args);
  assert.equal(asked, 0);
  assert.ok(result.progress.covered < 16);
  assert.ok(speech.some((s) => s.includes('反问')));
  assert.ok(args.now() <= args.end);
});
