import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import test from 'node:test';
import { Fault } from './queue.mjs';
import {
  busyMeetings,
  cancelMeeting,
  checkAttendance,
  createMeeting,
  leaveMeeting,
  reconcileMeeting,
  updateMeeting,
} from './booking.mjs';

const start = Date.parse('2031-03-03T09:00:00+08:00');
const end = start + 1800000;
const spec = {
  id: 'local-only',
  revision: 7,
  title: '面试 $(echo test) --password',
  start,
  end,
  timezone: 'Asia/Shanghai',
};
const meeting = {
  id: '9000000000000000001',
  code: '012345678',
  url: 'https://meeting.tencent.com/dm/Synthetic01',
};
const other = '9000000000000000002';
const settings = {
  only_user_join_type: 1,
  auto_record_type: 'none',
  auto_asr: false,
  auto_in_waiting_room: false,
};
const info = {
  meeting_id: meeting.id,
  meeting_code: meeting.code,
  join_url: meeting.url,
  password: '',
  settings,
  start_time: '2031-03-03T09:00:00+08:00',
  end_time: new Date(end).toISOString(),
  join_meeting_role: 'creator',
  meeting_type: '普通会议',
  status: '待开始',
};
const detail = (patch = {}) => ({ meeting_info_list: [{ ...info, ...patch }] });
const live = detail({ status: '会议中' });
const host = { open_id: 'host', left_time: '', user_role: '创建者+主持人' };
const guest = { ms_open_id: 'guest', left_time: '', user_role: '游客' };
const unverified = { count: 0, verified: false };
const fault = (message) => (error) => error instanceof Fault && error.message === message;
const unknown = fault('meeting_outcome_unknown');
const expected = {
  ...spec,
  id: 'b654fee0-7cc7-4e4a-889b-2e550da33b11',
  title: '技术面试 · b654fee0 · 7',
};
const saved = (patch = {}) => detail({ subject: expected.title, ...patch });
function hasReceipt(error) {
  assert.ok(unknown(error));
  assert.equal(error.providerId, meeting.id);
  assert.equal(JSON.stringify(error), '{}');
  assert.deepEqual(Object.getOwnPropertyNames(error).sort(), ['message', 'providerId', 'stack']);
  assert.ok(!error.stack.includes(meeting.id));
  return true;
}

// Every test intercepts execFile before it can invoke a binary, including unexpected calls.
test.beforeEach((t) => {
  const calls = [],
    replies = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, args, options });
    const data = replies.shift();
    if (data instanceof Error) callback(data, '', data.stderr);
    else if (typeof data === 'string') callback(null, data, '');
    else callback(null, JSON.stringify({ ok: true, code: 0, data }), '');
  });
  t.replies = replies;
  t.calls = calls;
  t.commands = () => calls.map(({ args }) => args.slice(0, 2).join(' '));
});

function checkBookingFlags({ file, args, options }) {
  assert.equal(file, 'tmeet');
  assert.ok(!options.shell && options.timeout && options.maxBuffer);
  for (const [flag, expected] of Object.entries({
    '--subject': spec.title,
    '--start': new Date(start).toISOString(),
    '--end': new Date(end).toISOString(),
    '--timezone': spec.timezone,
    '--join-type': '1',
    '--auto-record-type': 'none',
  })) {
    assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf(flag) + 1], expected);
  }
  assert.ok(args.includes('--waiting-room=false') && args.includes('--auto-asr=false'));
  assert.ok(!args.some((arg) => /^--(password|invitees)(=|$)/.test(arg) || arg === spec.id));
}

test('创建普通会议只交付官方短链，标题整体传参，外部可入且不录制、不发邀请', async (t) => {
  t.replies.push(detail(), detail());
  const signal = new AbortController().signal;
  assert.deepEqual(await createMeeting(spec, signal), meeting);
  assert.deepEqual(t.commands(), ['meeting create', 'meeting get']);
  assert.deepEqual(t.calls[1].args.slice(2), ['--meeting-link', meeting.url]);
  checkBookingFlags(t.calls[0]);
  assert.equal(t.calls[0].options.signal, signal);
});

test('回读缺失时仅按长 ID 补查一次，不重复创建', async (t) => {
  const receipt = { meeting_info_list: [{ meeting_id: meeting.id }] };
  t.replies.push(receipt, detail({ settings: { ...settings, only_user_join_type: 'all' } }), receipt);
  assert.deepEqual(await createMeeting(spec), meeting);
  assert.deepEqual(t.commands(), ['meeting create', 'meeting get', 'meeting get']);
  assert.deepEqual(t.calls[1].args.slice(2), ['--meeting-id', meeting.id]);
});

test('短链必须解析到同一会议，若核验失败不重新创建', async (t) => {
  for (const lookup of [
    detail({ meeting_id: other }),
    detail({ meeting_code: '999999999' }),
    detail({ password: '123456' }),
    detail({ status: '已取消' }),
    new Error('synthetic timeout'),
  ]) {
    t.replies.push(detail(), lookup);
    await assert.rejects(createMeeting(spec), unknown);
  }
  assert.equal(t.commands().filter((cmd) => cmd === 'meeting create').length, 5);
});

test('两次回读均未能确认无密码时不交付链接', async (t) => {
  const omitted = detail({ password: undefined });
  t.replies.push(omitted, omitted, omitted, detail({ password: undefined, has_password: false }));
  await assert.rejects(createMeeting(spec), unknown);
  assert.deepEqual(await createMeeting(spec), meeting);
});

test('拒绝密码、受限入会、强制录制、伪造短链及回读时段冲突', async (t) => {
  const patches = [
    { password: '123456' },
    { has_password: true },
    { meeting_code: 'xyz' },
    { meeting_id: 9000000000000000001 },
    { start_time: start + 1000 },
    { status: '已取消' },
    { meeting_type: '周期性会议' },
    ...[2, 3, 'internal', undefined].map((only_user_join_type) => ({
      settings: { ...settings, only_user_join_type },
    })),
    ...[{ auto_record_type: 'cloud' }, { auto_in_waiting_room: true }, { auto_asr: true }].map((s) => ({
      settings: { ...settings, ...s },
    })),
    ...[
      'http://meeting.tencent.com/dm/test',
      'https://meeting.tencent.com.invalid/dm/test',
      'https://meeting.tencent.com@invalid.test/dm/test',
      'https://meeting.tencent.com/recording/test',
      `${meeting.url}?pwd=secret`,
      `${meeting.url}#extra`,
      `${meeting.url}\n`,
      `${meeting.url}/../bad`,
    ].map((join_url) => ({ join_url })),
  ];
  for (const patch of patches) {
    t.replies.push(detail(patch));
    await assert.rejects(createMeeting(spec), unknown);
  }
  assert.equal(t.calls.length, patches.length);
});

test('更新用预约 ID 并核对所有权，缺失角色时从本人日程核验', async (t) => {
  t.replies.push(
    detail({ join_meeting_role: undefined }),
    detail({ join_meeting_role: '创建者' }),
    {},
    detail(),
    detail(),
  );
  assert.deepEqual(await updateMeeting(meeting, spec), meeting);
  assert.deepEqual(t.commands(), [
    'meeting get',
    'meeting list',
    'meeting update',
    'meeting get',
    'meeting get',
  ]);
  const call = t.calls[2];
  checkBookingFlags(call);
  assert.deepEqual(call.args.slice(2, 4), ['--meeting-id', meeting.id]);
});

test('错误目标、非本人、已开始或周期会议均不修改', async (t) => {
  for (const data of [
    detail({ meeting_id: other }),
    detail({ meeting_code: '111111111' }),
    live,
    detail({ join_meeting_role: 'invitee' }),
    detail({ meeting_type: 1 }),
  ]) {
    t.replies.push(data, data);
    await assert.rejects(updateMeeting(meeting, spec), Fault);
    await assert.rejects(cancelMeeting(meeting), Fault);
  }
  assert.ok(t.commands().every((cmd) => cmd === 'meeting get'));
});

test('取消核对回读，已取消则不重发，冲突回读转人工', async (t) => {
  const closed = detail({ status: 'MEETING_STATE_CANCELLED' });
  t.replies.push(detail(), closed, closed, detail(), detail({ status: '已取消', meeting_id: other }));
  assert.equal(await cancelMeeting(meeting), undefined);
  assert.equal(await cancelMeeting(meeting), undefined);
  await assert.rejects(cancelMeeting(meeting), unknown);
  assert.deepEqual(t.commands(), [
    'meeting get',
    'meeting cancel',
    'meeting get',
    'meeting get',
    'meeting cancel',
  ]);
  assert.deepEqual(t.calls[1].args.slice(2), ['--meeting-id', meeting.id]);
});

test('写入中断、输出损坏、补查失败仅给出安全的不确定错误，不重放', async (t) => {
  const timeout = new Error('synthetic sensitive diagnostic');
  t.replies.push(timeout, detail(), '{', detail(), {}, timeout, detail(), detail({ meeting_id: other }));
  await assert.rejects(createMeeting(spec), unknown);
  await assert.rejects(cancelMeeting(meeting), unknown);
  await assert.rejects(updateMeeting(meeting, spec), unknown);
  await assert.rejects(updateMeeting(meeting, spec), unknown);
  assert.deepEqual(
    t.commands().filter((cmd) => cmd !== 'meeting get'),
    ['meeting create', 'meeting cancel', 'meeting update', 'meeting update'],
  );
});

test('已知 ID 随不确定错误保留，不能进入消息、堆栈或 JSON，更新取消只信原 ID', async (t) => {
  t.replies.push(
    detail({ password: '876543' }),
    { meeting_info_list: [{ meeting_id: meeting.id }] },
    new Error('timeout'),
    detail(),
    detail({ meeting_id: other }),
    detail(),
    new Error('timeout'),
  );
  await assert.rejects(createMeeting(spec), hasReceipt);
  await assert.rejects(createMeeting(spec), hasReceipt);
  await assert.rejects(updateMeeting(meeting, spec), hasReceipt);
  await assert.rejects(cancelMeeting(meeting), hasReceipt);
  for (const data of [
    detail({ meeting_id: meeting.code }),
    detail({ meeting_id: Number(meeting.id) }),
    { meeting_info_list: [info, info] },
    new Error('timeout'),
  ]) {
    t.replies.push(data);
    await assert.rejects(createMeeting(spec), (error) => unknown(error) && !('providerId' in error));
  }
});

test('只读对账按长 ID 及短链接双向核对，瞬时读取失败仅重试读取', async (t) => {
  t.replies.push(new Error('timeout'), saved(), saved());
  assert.deepEqual(await reconcileMeeting(meeting.id, expected), meeting);
  assert.deepEqual(t.commands(), ['meeting get', 'meeting get', 'meeting get']);
  assert.deepEqual(t.calls[1].args.slice(2), ['--meeting-id', meeting.id]);
  assert.deepEqual(t.calls[2].args.slice(2), ['--meeting-link', meeting.url]);
});

test('对账通过本人日程补验所有权和空密码，字段缺失不等于有密码或无密码', async (t) => {
  const sparse = saved({ join_meeting_role: undefined, password: undefined });
  t.replies.push(
    sparse,
    saved({ join_meeting_role: '创建者' }),
    sparse,
    sparse,
    saved({ password: undefined }),
    sparse,
    sparse,
    saved({ join_meeting_role: '被邀请者' }),
  );
  assert.deepEqual(await reconcileMeeting(meeting.id, expected), meeting);
  await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  assert.ok(t.commands().every((cmd) => ['meeting get', 'meeting list'].includes(cmd)));
});

test('详情和短链都省略密码时可用同一场本人日程补证，拒绝旧轮次证据', async (t) => {
  const sparse = saved({ password: undefined });
  t.replies.push(sparse, sparse, saved(), sparse, sparse, saved({ subject: '技术面试 · b654fee0 · 6' }));
  assert.deepEqual(await reconcileMeeting(meeting.id, expected), meeting);
  await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  assert.deepEqual(t.commands().slice(0, 3), ['meeting get', 'meeting get', 'meeting list']);
});

test('对账拒绝 ID、标题、轮次、时段、场次类型、权限及设置冲突', async (t) => {
  await assert.rejects(reconcileMeeting(meeting.code, expected), fault('meeting_invalid_target'));
  for (const patch of [
    { revision: 8 },
    { id: 'aaaaaaaa-0000-0000-0000-000000000000' },
    { title: '技术面试' },
  ])
    await assert.rejects(reconcileMeeting(meeting.id, { ...expected, ...patch }), hasReceipt);
  assert.equal(t.calls.length, 0);
  for (const patch of [
    { meeting_id: other },
    { subject: '技术面试 · b654fee0 · 6' },
    { subject: undefined },
    { start_time: start + 1000 },
    { end_time: end - 1000 },
    { meeting_type: 1 },
    { status: '会议中' },
    { join_meeting_role: 'hoster' },
    { password: '876543' },
    { join_url: `${meeting.url}?pwd=876543` },
    ...[
      { only_user_join_type: 3 },
      { auto_record_type: 'cloud' },
      { auto_asr: true },
      { auto_in_waiting_room: true },
      { auto_record_type: undefined },
    ].map((s) => ({ settings: { ...settings, ...s } })),
  ]) {
    t.replies.push(saved(patch));
    await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  }
  for (const patch of [
    { meeting_id: other },
    { subject: 'other' },
    { password: '876543' },
    { start_time: end },
  ]) {
    t.replies.push(saved(), saved(patch));
    await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  }
  assert.ok(t.commands().every((cmd) => cmd === 'meeting get'));
});

test('企业短链仅接受腾讯会议下的一层合法租户名，仍须回读同一会议', async (t) => {
  const url = 'https://test-team.meeting.tencent.com/dm/Example_01';
  t.replies.push(saved({ join_url: url }), saved({ join_url: url }));
  assert.deepEqual(await reconcileMeeting(meeting.id, expected), { ...meeting, url });
  for (const host of ['-team', 'team-', 'bad.test', 'a'.repeat(64), 'a@team', 'a:80', 'team_1']) {
    t.replies.push(saved({ join_url: 'https://' + host + '.meeting.tencent.com/dm/Example_01' }));
    await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  }
  assert.equal(t.calls.length, 9);
});

test('回执省略口令时日历、ID、短链和会议号四处一致才能恢复', async (t) => {
  const url = 'https://team.meeting.tencent.com/dm/ExternalTest';
  const row = (patch = {}) => saved({
    time_zone: expected.timezone,
    password: undefined,
    join_url: url,
    join_meeting_role: undefined,
    ...patch,
  });
  const calendar = row({ join_meeting_role: '创建者', settings: { allow_multi_device: false } });
  t.replies.push(row(), calendar, row(), row());
  assert.deepEqual(await reconcileMeeting(meeting.id, expected), { ...meeting, url });
  assert.deepEqual(t.calls.map(({ args }) => args[2]), [
    '--meeting-id', '--show-all-sub', '--meeting-link', '--meeting-code',
  ]);
  for (const patch of [
    { meeting_id: other }, { subject: undefined }, { meeting_code: '999999999' },
    { start_time: start + 1000 }, { time_zone: 'UTC' }, { join_url: meeting.url },
    { password: '123456' }, { has_password: true }, { enable_enroll: true },
    { disable_invitation: 1 }, { status: '已取消' },
    ...[{ auto_record_type: 'cloud' }, { auto_asr: true }, { auto_in_waiting_room: true },
      { only_allow_enterprise_user_join: true }, { only_enterprise_user_allowed: true },
      { only_user_join_type: undefined }].map((s) => ({ settings: { ...settings, ...s } })),
  ]) {
    t.replies.push(row(), calendar, row(), row(patch));
    await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  }
  t.replies.push(row(), calendar, row({ subject: undefined }));
  await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  assert.ok(t.commands().every((cmd) => ['meeting get', 'meeting list'].includes(cmd)));
});

test('对账遇到权限拒绝或中止不重试，不写入', async (t) => {
  t.replies.push(Object.assign(new Error('secret'), { stderr: JSON.stringify({ ok: false, code: 9042 }) }));
  await assert.rejects(reconcileMeeting(meeting.id, expected), hasReceipt);
  await assert.rejects(reconcileMeeting(meeting.id, expected, AbortSignal.abort()), hasReceipt);
  assert.deepEqual(t.commands(), ['meeting get']);
});

test('明确拒绝映射为安全错误，核验无权限时不使用导出接口', async (t) => {
  const denied = (code) =>
    Object.assign(new Error('secret'), { stderr: JSON.stringify({ ok: false, code, message: 'secret' }) });
  t.replies.push(denied(1004), live, denied(9042));
  await assert.rejects(createMeeting(spec), fault('tmeet_authorization_required'));
  await assert.rejects(checkAttendance(meeting), fault('tmeet_permission_denied'));
  assert.deepEqual(t.commands(), ['meeting create', 'meeting get', 'report participants']);
});

test('参数校验和预先中止都发生在进程启动前', async (t) => {
  await assert.rejects(createMeeting(spec, AbortSignal.abort()), fault('meeting_aborted'));
  for (const patch of [{ start: end }, { timezone: 'Bad/Zone' }, { start: start + 1 }, { title: 'x\ny' }])
    await assert.rejects(createMeeting({ ...spec, ...patch }), Fault);
  await assert.rejects(updateMeeting(null, spec), Fault);
  await assert.rejects(cancelMeeting({ ...meeting, id: meeting.code }), Fault);
  await assert.rejects(busyMeetings('bad', end), Fault);
  assert.equal(t.calls.length, 0);
});

test('分页日程保留两侧重叠、展开子会议，排除相邻和已取消会议，毫秒排序去重', async (t) => {
  const left = { meeting_id: meeting.id, start_time: String(start / 1000 - 60), end_time: start + 1000 };
  t.replies.push(
    {
      next_page_token: 'next',
      meeting_info_list: [
        {
          meeting_id: other,
          sub_meetings: [
            { start_time: end - 1000, end_time: end + 60000 },
            { start_time: end, end_time: end + 60000 },
            { start_time: start, end_time: end, status: 'MEETING_STATE_CANCELLED' },
          ],
        },
        left,
      ],
    },
    { meeting_info_list: [left, { ...left, end_time: start }, { ...info, status: '已取消' }] },
  );
  assert.deepEqual(await busyMeetings(start, end), [
    { start: start - 60000, end: start + 1000, id: meeting.id },
    { start: end - 1000, end: end + 60000, id: other },
  ]);
  assert.deepEqual(t.commands(), ['meeting list', 'meeting list']);
  assert.deepEqual(t.calls[1].args.slice(-2), ['--page-token', 'next']);
  assert.ok(t.calls[0].args.includes('--show-all-sub'));
});

test('日程缺页或格式异常不能当成空闲', async (t) => {
  const page = { ...detail(), next_page_token: 'loop' };
  t.replies.push(
    page,
    page,
    detail({ start_time: 'bad' }),
    { meeting_info_list: [], total_count: 1 },
    {},
    { meeting_info_list: [] },
  );
  for (let i = 0; i < 4; i++) await assert.rejects(busyMeetings(start, end), Fault);
  assert.deepEqual(await busyMeetings(start, end), []);
  t.replies.push({ meeting_number: 0 });
  assert.deepEqual(await busyMeetings(start, end), []);
});

test('实时参会人数包括创建者主持人，跨页排除已经离会的历史记录', async (t) => {
  t.replies.push(
    live,
    {
      meeting_id: meeting.id,
      participants: [{ ...guest, left_time: info.start_time }, host],
      next_page_token: 'p2',
    },
    { participants: [guest], total_count: 3 },
    live,
    { participants: [host] },
    live,
    { participants: [host, guest, { ...guest, ms_open_id: 'third' }] },
  );
  assert.deepEqual(await checkAttendance(meeting), { count: 2, verified: true });
  assert.deepEqual(await checkAttendance(meeting), { count: 1, verified: true });
  assert.deepEqual(await checkAttendance(meeting), { count: 3, verified: true });
  assert.deepEqual(t.calls[2].args, [
    'report',
    'participants',
    '--meeting-id',
    meeting.id,
    '--page-size',
    '100',
    '--page-token',
    'p2',
  ]);
});

test('目标不匹配、人数不全、身份重复、无主持人或离会时间不明均不放行', async (t) => {
  for (const data of [detail(), detail({ status: '会议中', meeting_code: '111111111' }), '{']) {
    t.replies.push(data);
    assert.deepEqual(await checkAttendance(meeting), unverified);
  }
  assert.deepEqual(t.commands(), ['meeting get', 'meeting get', 'meeting get']);
  for (const report of [
    { meeting_id: other, participants: [host, guest] },
    { total_count: 3, participants: [host, guest] },
    { participants: [guest] },
    { participants: [host, host] },
    { participants: [host, { ...guest, left_time: undefined }] },
    { participants: [host, { ...guest, left_time: 'bad' }] },
    { participants: [host, guest], has_more: true },
    { participant_count: 2 },
    new Error('timeout'),
  ]) {
    t.replies.push(live, report);
    assert.deepEqual(await checkAttendance(meeting), unverified);
  }
});

test('离会仅在已确认无人时成功，进行中要求人工复核，不取消或踢人', async (t) => {
  t.replies.push(detail({ status: 'MEETING_STATE_NULL' }), live, detail({ meeting_id: other }));
  assert.equal(await leaveMeeting(meeting), undefined);
  await assert.rejects(leaveMeeting(meeting), fault('meeting_leave_review_required'));
  await assert.rejects(leaveMeeting(meeting), fault('meeting_target_mismatch'));
  assert.deepEqual(t.commands(), ['meeting get', 'meeting get', 'meeting get']);
});
