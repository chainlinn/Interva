import childProcess from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Fault } from './queue.mjs';

// tencentcloud/tencentmeeting-cli v1.1.5: docs/command.md, cmd/meeting/{get,list,readback}.go.
const unknown = 'meeting_outcome_unknown';
const invalid = 'meeting_invalid_response';
const providerId = (s) => typeof s === 'string' && /^\d{13,24}$/.test(s);
// The desktop adapter accepts at most 11 digits, even though tmeet also knows 12-digit codes.
const meetingCode = (s) => typeof s === 'string' && /^\d{9,11}$/.test(s);
const pending = (s) => ['待开始', 'MEETING_STATE_INIT'].includes(s);
const active = (s) => ['会议中', 'MEETING_STATE_STARTED'].includes(s);
const cancelled = (s) => ['已取消', 'MEETING_STATE_CANCELLED'].includes(s);
const inactive = (s) =>
  cancelled(s) ||
  [
    '已删除',
    '无状态',
    '已回收',
    'MEETING_STATE_ENDED',
    'MEETING_STATE_NULL',
    'MEETING_STATE_RECYCLED',
  ].includes(s);
const creator = (role) => role === 'creator' || role === '创建者';

// Internal reconciliation only. The ID must not appear in the message, stack or JSON diagnostics.
function uncertain(id) {
  const error = new Fault(unknown);
  if (providerId(id)) Object.defineProperty(error, 'providerId', { value: id });
  return error;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Never propagate a child error: it contains argv, stderr and possibly the entire response.
async function request(args, signal, write = false, knownId) {
  if (signal?.aborted) throw new Fault('meeting_aborted');
  const failure = write ? unknown : 'meeting_query_failed';
  return new Promise((resolve, reject) => {
    const fail = (code) => reject(code === unknown ? uncertain(knownId) : new Fault(code));
    try {
      const options = { signal, timeout: 15000, maxBuffer: 1024 * 1024 };
      childProcess.execFile('tmeet', args, options, (err, stdout, stderr) => {
        const result = parse(err ? stderr : stdout);
        if (signal?.aborted) {
          const rows = result?.data?.meeting_info_list;
          if (write && result?.ok === true && result.code === 0 && Array.isArray(rows) && rows.length === 1)
            knownId ??= rows[0]?.meeting_id;
          return fail(write ? unknown : 'meeting_aborted');
        }
        if (err?.code === 'ENOENT' || err?.code === 'EACCES') return fail('tmeet_unavailable');
        if (result?.ok === false) {
          if (result.code === 1004) return fail('tmeet_authorization_required');
          if (result.code === 9042) return fail('tmeet_permission_denied');
          if (result.code === 1000) return fail('meeting_invalid_request');
        }
        if (err || result?.ok !== true || result.code !== 0) return fail(failure);
        resolve(result.data);
      });
    } catch {
      fail('meeting_invalid_request');
    }
  });
}

function validateWindow(start, end) {
  if (![start, end].every((n) => Number.isSafeInteger(n) && n > 0 && n < 253402300800000) || end <= start)
    throw new Fault('meeting_invalid_time');
}

function millis(value) {
  if (
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value)
  ) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  if ((typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{10}(\d{3})?$/.test(value))
    return Number(value) * (String(value).length === 10 ? 1000 : 1);
  throw new Fault(invalid);
}

// Refuse cyclic or incomplete pages. A partial calendar must never look like free time.
async function* pages(args, field, size, signal) {
  const seen = new Set();
  let token = '';
  let total;
  let received = 0;
  for (let page = 0; page < 100; page++) {
    const flags = ['--page-size', String(size)];
    if (token) flags.push('--page-token', token);
    const data = await request([...args, ...flags], signal);
    if (field === 'meeting_info_list' && data?.meeting_number === 0 && data.meeting_info_list == null)
      data.meeting_info_list = [];
    const rows = data?.[field];
    if (!Array.isArray(rows) || rows.length > size || rows.some((row) => !row || typeof row !== 'object'))
      throw new Fault(invalid);
    if (data.total_count !== undefined) {
      const count = data.total_count;
      if (!Number.isSafeInteger(count) || count < 0 || (total !== undefined && total !== count))
        throw new Fault(invalid);
      total = count;
    }
    received += rows.length;
    token = data.next_page_token ?? '';
    if (typeof token !== 'string' || token.length > 4096 || token.includes('\0') || seen.has(token))
      throw new Fault(invalid);
    if (!token) {
      if (data.has_more || (total !== undefined && total !== received)) throw new Fault(invalid);
      if (
        rows.length === size &&
        total === undefined &&
        data.next_page_token == null &&
        data.has_more !== false
      )
        throw new Fault(invalid);
    }
    yield data;
    if (!token) return;
    seen.add(token);
  }
  throw new Fault(invalid);
}

function calendar(signal) {
  // v1.1.5 internal/utils/filter.go uses containment for --start/--end, losing overlaps.
  return pages(['meeting', 'list', '--show-all-sub', '1'], 'meeting_info_list', 20, signal);
}

export async function busyMeetings(start, end, signal) {
  validateWindow(start, end);
  const busy = new Map();
  for await (const { meeting_info_list } of calendar(signal)) {
    for (const row of meeting_info_list) {
      if (inactive(row.status)) continue;
      const id = row.meeting_id;
      if (
        !providerId(id) ||
        row.has_more_sub_meeting ||
        (row.sub_meetings != null && !Array.isArray(row.sub_meetings))
      )
        throw new Fault(invalid);
      for (const item of row.sub_meetings?.length ? row.sub_meetings : [row]) {
        if (!item) throw new Fault(invalid);
        if (inactive(item.status)) continue;
        const from = millis(item.start_time),
          to = millis(item.end_time);
        if (from >= to) throw new Fault(invalid);
        if (from < end && to > start) busy.set(`${id}/${from}/${to}`, { start: from, end: to, id });
      }
    }
  }
  return [...busy.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function single(data) {
  const rows = data?.meeting_info_list;
  if (!Array.isArray(rows) || rows.length !== 1 || !providerId(rows[0]?.meeting_id)) throw new Fault(invalid);
  return rows[0];
}

async function detail(id, signal) {
  return single(await request(['meeting', 'get', '--meeting-id', id], signal));
}

function ordinary(row) {
  return [0, '0', '普通会议'].includes(row.meeting_type) && !row.sub_meetings?.length;
}

async function target(meeting, signal) {
  if (!providerId(meeting?.id) || !meetingCode(meeting.code)) throw new Fault('meeting_invalid_target');
  const row = await detail(meeting.id, signal);
  if (row.meeting_id !== meeting.id || row.meeting_code !== meeting.code || !ordinary(row))
    throw new Fault('meeting_target_mismatch');
  return row;
}

async function requireOwner(row, signal, checkCalendar = false) {
  // join_meeting_role is converted on list, but is not always supplied on get.
  if (row.join_meeting_role !== undefined && !creator(row.join_meeting_role))
    throw new Fault('meeting_owner_unverified');
  if (checkCalendar || row.join_meeting_role === undefined) {
    for await (const { meeting_info_list } of calendar(signal)) {
      const match = meeting_info_list.find((item) => item.meeting_id === row.meeting_id);
      if (!match) continue;
      if (match.meeting_code === row.meeting_code && creator(match.join_meeting_role)) return match;
      break;
    }
  } else return row;
  throw new Fault('meeting_owner_unverified');
}

function restricted(row) {
  const { password, has_password, settings } = row;
  return (
    (password !== undefined && password !== '') ||
    (has_password !== undefined && has_password !== false) ||
    row.enable_enroll ||
    row.disable_invitation ||
    settings?.only_allow_enterprise_user_join ||
    settings?.only_enterprise_user_allowed ||
    settings?.password ||
    settings?.auto_in_waiting_room ||
    settings?.auto_asr ||
    (settings?.auto_record_type !== undefined && settings.auto_record_type !== 'none') ||
    (settings?.only_user_join_type !== undefined && ![1, '1', 'all'].includes(settings.only_user_join_type))
  );
}

function safeSettings(row) {
  return row.settings?.only_user_join_type !== undefined && !restricted(row);
}

function interviewSettings(row) {
  return (
    safeSettings(row) &&
    row.settings.auto_record_type === 'none' &&
    row.settings.auto_asr === false &&
    row.settings.auto_in_waiting_room === false
  );
}

// The tenant label is a single DNS label. Resolve the link via tmeet, never HTTP.
const shortLink = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?meeting\.tencent\.com\/dm\/[A-Za-z0-9_-]{1,128}$/;
const passwordless = (item) => item.password === '' || item.has_password === false;

function agrees(row, item, complete = false) {
  const match = (key) => (!complete && item[key] === undefined) || item[key] === row[key];
  const time = (key) => (!complete && item[key] === undefined) || millis(item[key]) === millis(row[key]);
  return (
    row.meeting_id === item.meeting_id && !restricted(item) &&
    match('meeting_code') && match('join_url') &&
    ((!complete && row.subject === undefined) || match('subject')) &&
    time('start_time') && time('end_time') &&
    ((!complete && item.status === undefined) || pending(item.status)) &&
    ((!complete && item.meeting_type === undefined) || ordinary(item)) &&
    (item.join_meeting_role === undefined || creator(item.join_meeting_role))
  );
}

// v1.1.5 create.go sends an empty password. Some tenants omit both password
// fields on all reads. Only reconcile a known Interva receipt in that case.
async function verifyLink(row, signal, ownerRow = row, spec = null) {
  const { meeting_id: id, meeting_code: code, join_url: url } = row;
  if (typeof url !== 'string' || !shortLink.test(url)) throw new Fault(unknown);
  const lookup = single(await request(['meeting', 'get', '--meeting-link', url], signal));
  if (!agrees(row, lookup)) throw new Fault(unknown);
  if (spec && ownerRow === row && !passwordless(row) && !passwordless(lookup))
    ownerRow = await requireOwner(row, signal, true);
  if (!agrees(row, ownerRow)) throw new Fault(unknown);
  if (![row, ownerRow, lookup].some(passwordless)) {
    if (
      !spec || !creator(ownerRow.join_meeting_role) ||
      !agrees(row, ownerRow, true) || !agrees(row, lookup, true) ||
      !interviewSettings(lookup) || row.time_zone !== spec.timezone || lookup.time_zone !== spec.timezone
    ) throw new Fault(unknown);
    const byCode = single(await request(['meeting', 'get', '--meeting-code', code], signal));
    if (!agrees(row, byCode, true) || !interviewSettings(byCode) || byCode.time_zone !== spec.timezone)
      throw new Fault(unknown);
  }
  return { id, code, url };
}

async function book(meeting, spec, signal) {
  const { title, start, end, timezone } = spec ?? {};
  validateWindow(start, end);
  if (
    start % 1000 ||
    end % 1000 ||
    typeof title !== 'string' ||
    !title.trim() ||
    /[\x00-\x1f\x7f]/.test(title) ||
    typeof timezone !== 'string' ||
    !timezone
  )
    throw new Fault('meeting_invalid_request');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new Fault('meeting_invalid_time');
  }
  const args = ['meeting'];
  if (meeting === null) {
    args.push('create');
  } else {
    const row = await target(meeting, signal);
    if (!pending(row.status) || !safeSettings(row)) throw new Fault('meeting_not_editable');
    await requireOwner(row, signal);
    args.push('update', '--meeting-id', row.meeting_id);
  }
  // The interview ID and revision are local. tmeet has no idempotency flag. Never replay a write.
  args.push(
    '--subject',
    title,
    '--start',
    new Date(start).toISOString(),
    '--end',
    new Date(end).toISOString(),
    '--timezone',
    timezone,
    '--join-type',
    '1',
    '--waiting-room=false',
    '--auto-record-type',
    'none',
    '--auto-asr=false',
  );
  let id = meeting?.id;
  const data = await request(args, signal, true, id);
  try {
    // Default read-after-write can fall back to a sparse write receipt. Only retry the read.
    let row = data?.meeting_info_list === undefined && meeting ? null : single(data);
    id ??= row.meeting_id;
    if (row && (row.meeting_id !== id || restricted(row))) throw new Fault(unknown);
    if (
      !row?.join_url ||
      !row.settings ||
      !row.status ||
      !row.meeting_code ||
      !row.start_time ||
      !row.end_time ||
      row.meeting_type === undefined
    )
      row = await detail(id, signal);
    if (
      row.meeting_id !== id ||
      !ordinary(row) ||
      !pending(row.status) ||
      !meetingCode(row.meeting_code) ||
      millis(row.start_time) !== start ||
      millis(row.end_time) !== end ||
      !safeSettings(row) ||
      (row.join_meeting_role !== undefined && !creator(row.join_meeting_role))
    )
      throw new Fault(unknown);
    return await verifyLink(row, signal);
  } catch {
    throw uncertain(id);
  }
}

// Read-only recovery of a single known receipt. Never search by title or replay the mutation.
export async function reconcileMeeting(id, spec, signal) {
  if (!providerId(id)) throw new Fault('meeting_invalid_target');
  const { id: interviewId, title, revision, start, end } = spec ?? {};
  // Match the exact subject generated by Scheduler.book, including its eight-character ID prefix.
  if (
    typeof interviewId !== 'string' ||
    interviewId.length < 8 ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    title !== `技术面试 · ${interviewId.slice(0, 8)} · ${revision}`
  )
    throw uncertain(id);
  try {
    validateWindow(start, end);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const row = await detail(id, signal);
        if (
          row.meeting_id !== id ||
          row.subject !== title ||
          !ordinary(row) ||
          !pending(row.status) ||
          !meetingCode(row.meeting_code) ||
          millis(row.start_time) !== start ||
          millis(row.end_time) !== end ||
          !interviewSettings(row)
        )
          throw uncertain(id);
        const ownerRow = await requireOwner(row, signal);
        return await verifyLink(row, signal, ownerRow, spec);
      } catch (error) {
        if (attempt || signal?.aborted || ![invalid, 'meeting_query_failed'].includes(error.message))
          throw error;
        await sleep(250, undefined, { signal });
      }
    }
  } catch {
    throw uncertain(id);
  }
}

export async function createMeeting(spec, signal) {
  return book(null, spec, signal);
}

export async function updateMeeting(meeting, spec, signal) {
  if (!meeting) throw new Fault('meeting_invalid_target');
  return book(meeting, spec, signal);
}

export async function cancelMeeting(meeting, signal) {
  const row = await target(meeting, signal);
  if (cancelled(row.status)) return;
  if (!pending(row.status)) throw new Fault('meeting_not_editable');
  await requireOwner(row, signal);
  const data = await request(
    ['meeting', 'cancel', '--meeting-id', row.meeting_id],
    signal,
    true,
    row.meeting_id,
  );
  try {
    const after = data?.meeting_info_list ? single(data) : await detail(row.meeting_id, signal);
    if (after.meeting_id !== row.meeting_id || !cancelled(after.status)) throw new Fault(unknown);
  } catch {
    throw uncertain(row.meeting_id);
  }
}

export async function checkAttendance(meeting, signal) {
  const unverified = { count: 0, verified: false };
  try {
    const row = await target(meeting, signal);
    if (!active(row.status) || !safeSettings(row)) return unverified;
    await requireOwner(row, signal);
    const args = ['report', 'participants', '--meeting-id', row.meeting_id];
    const present = new Set();
    let hosts = 0;
    for await (const data of pages(args, 'participants', 100, signal)) {
      if (
        (data.meeting_id !== undefined && data.meeting_id !== row.meeting_id) ||
        (data.meeting_code !== undefined && data.meeting_code !== row.meeting_code)
      )
        return unverified;
      // references/tmeet-report-participants.md: all visits, including people who have left.
      for (const person of data.participants) {
        if (person.left_time !== '') {
          millis(person.left_time);
          continue;
        }
        const key = person.open_id || person.ms_open_id;
        if (typeof key !== 'string' || !key.trim() || present.has(key)) return unverified;
        present.add(key);
        if ([3, '3', '创建者+主持人'].includes(person.user_role)) hosts++;
      }
    }
    return hosts === 1 ? { count: present.size, verified: true } : unverified;
  } catch (error) {
    if (signal?.aborted) throw new Fault('meeting_aborted');
    if (error instanceof Fault && error.message === 'tmeet_permission_denied') throw error;
    return unverified;
  }
}

export async function leaveMeeting(meeting, signal) {
  const row = await target(meeting, signal);
  // meeting_status.go: INIT/NULL also mean no one is in the meeting. v1.1.5 has no
  // end/leave command. Cancel applies to pending bookings only, kick targets other people.
  if (inactive(row.status) || pending(row.status)) return;
  throw new Fault('meeting_leave_review_required');
}
