import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  constants as fs,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Fault, Waiting } from './queue.mjs';

const exec = promisify(execFile);
const run = (file, args, signal, options = {}) =>
  exec(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, signal, ...options });
export const names = [
  'meeting_status',
  'meeting_screenshot',
  'schedule_list',
  'schedule_get',
  'workspace_read',
  'workspace_write',
];

export async function authStatus() {
  try {
    const { stdout, stderr } = await run('tmeet', ['auth', 'status'], undefined, { timeout: 4000 });
    const text = stdout + stderr;
    if (/not logged in/i.test(text)) return 'unauthorized';
    if (/RefreshToken:\s*expired/i.test(text)) return 'expired';
    return /logged in/i.test(text) ? 'authorized' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function schedule(id, signal) {
  if (id !== undefined && !/^\d{1,24}$/.test(id)) throw new Fault('invalid_meeting_id');
  if ((await authStatus()) !== 'authorized') throw new Waiting('tmeet_authorization_required');
  const args = id === undefined ? ['list', '--page-size', '10'] : ['get', '--meeting-id', id];
  let data;
  try {
    const { stdout } = await run('tmeet', ['meeting', ...args], signal);
    const response = JSON.parse(stdout);
    if (!response.ok) throw new Error();
    data = response.data;
  } catch (e) {
    let code;
    try {
      code = JSON.parse(e.stderr).code;
    } catch {}
    if (code === 1004) throw new Waiting('tmeet_authorization_required');
    throw new Fault(code === 9042 ? 'tmeet_permission_denied' : 'tmeet_query_failed');
  }
  const rows =
    data.meeting_info_list ?? data.meeting_list ?? data.meetings ?? (Array.isArray(data) ? data : null);
  if (!Array.isArray(rows)) throw new Fault('tmeet_unknown_response');
  // Only project schedule fields. Do not send passwords, links, transcripts or attendees to the model.
  return rows.slice(0, 10).map((row) => {
    const filtered = {};
    for (const key of ['meeting_id', 'meeting_code', 'subject', 'start_time', 'end_time', 'status']) {
      if (typeof row[key] === 'string' || Number.isSafeInteger(row[key]))
        filtered[key] = String(row[key]).slice(0, 180);
    }
    return filtered;
  });
}

export function taskFiles(root, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Fault('invalid_task_id');
  const dir = resolve(root, 'tasks', id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Fault('invalid_workspace');
  function path(name, allowImage = false) {
    if (
      typeof name !== 'string' ||
      (!(allowImage && name === 'screen.png') && !/^[a-zA-Z0-9_-]{1,64}\.(md|txt|json)$/.test(name))
    )
      throw new Fault('invalid_filename');
    return join(dir, name);
  }
  return {
    write(name, body, image = false) {
      if (Buffer.byteLength(body) > (image ? 5 * 1024 * 1024 : 32768)) throw new Fault('file_too_large');
      // Exclusive creation also defeats symlinks and hard links to existing files.
      const file = path(name, image);
      try {
        writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const prev = this.read(name, image);
        if (!prev.equals(Buffer.from(body))) throw new Fault('file_exists');
      }
      return { file: name, bytes: Buffer.byteLength(body) };
    },
    read(name, image = false) {
      const fd = openSync(path(name, image), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > (image ? 5 * 1024 * 1024 : 32768))
          throw new Fault('invalid_file');
        return readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    },
  };
}

export async function meetingStatus(signal) {
  try {
    const { stdout } = await run('interva-observe', ['status'], signal);
    const { client, account } = JSON.parse(stdout);
    return { client, account };
  } catch {
    throw new Fault('observation_failed');
  }
}

export function capabilities(files) {
  const string = { type: 'string' };
  const file = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}\\.(md|txt|json)$' };
  return {
    meeting_status: [
      'Check the current Tencent Meeting client and sign-in state.',
      {},
      (_, signal) => meetingStatus(signal),
    ],
    meeting_screenshot: [
      'Save the current virtual screen as screen.png. Returns metadata only. Never upload the image.',
      {},
      async (_, signal) => {
        const status = await meetingStatus(signal);
        const { account } = status;
        if (['scan', 'confirm', 'expired', 'unknown', 'attention'].includes(account))
          throw new Waiting('protected_screen');
        let png;
        try {
          ({ stdout: png } = await run('python3', ['/opt/interva/capture.py'], signal, {
            encoding: 'buffer',
            maxBuffer: 5 * 1024 * 1024,
          }));
        } catch {
          throw new Waiting('protected_screen');
        }
        return { ...status, ...files.write('screen.png', png, true) };
      },
    ],
    schedule_list: [
      'List up to ten meetings using the authorized tmeet account.',
      {},
      (_, signal) => schedule(undefined, signal),
    ],
    schedule_get: [
      'Get meeting details by numeric meeting_id, not the meeting code.',
      { meeting_id: string },
      (p, signal) => schedule(p.meeting_id, signal),
    ],
    workspace_read: [
      'Read a UTF-8 text file belonging to this task.',
      { name: file },
      (p) => files.read(p.name).toString('utf8'),
    ],
    workspace_write: [
      'Save a new text report in this task, for example report.md.',
      { name: file, content: string },
      (p) => files.write(p.name, p.content),
    ],
  };
}
