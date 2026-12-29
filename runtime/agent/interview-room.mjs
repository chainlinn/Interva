import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Fault } from './queue.mjs';
import { authStatus } from './tools.mjs';
import { meetingRoute } from './dialog.mjs';
import { desktop, runJoin } from './join.mjs';
import { voice, voiceEnabled } from './voice.mjs';
import { checkAttendance, leaveMeeting } from './booking.mjs';

const script = fileURLToPath(new URL('./interview_desktop.py', import.meta.url));
function inspectMeeting(action, code, signal) {
  return new Promise((resolve, reject) => {
    const fail = () =>
      reject(new Fault(action === 'leave' ? 'meeting_leave_review_required' : 'meeting_target_unverified'));
    const child = execFile(
      'python3',
      ['-B', script],
      {
        signal,
        timeout: 20000,
        maxBuffer: 4096,
        env: action === 'leave' ? { ...process.env, INTERVA_VERIFIED_HOST_CODE: code } : process.env,
      },
      (error, stdout) => {
        if (error) return fail();
        try {
          if (JSON.parse(stdout).ok === true) return resolve();
        } catch {
          /* private desktop */
        }
        fail();
      },
    );
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify({ action, code }));
  });
}

export async function ready() {
  if (!voiceEnabled) throw new Fault('voice_not_enabled');
  if ((await authStatus()) !== 'authorized') throw new Fault('tmeet_authorization_required');
}

export async function preflight(signal) {
  await ready();
  const status = await voice({ op: 'status' }, { signal });
  if (!status.tts_ready || !status.stt) throw new Fault('voice_unavailable');
  if ((await desktop('status', '', signal)).state !== 'home') throw new Fault('meeting_home_required');
}

// The host has no mail, report or task tools. Bind to the verified meeting and
// one PulseAudio stream, not a desktop window title or the next call that opens.
export async function connectMeeting(meeting, signal, event) {
  await runJoin({ code: meeting.code, signal, event, sent: false });
  await inspectMeeting('verify', meeting.code, signal);
  const bound = await meetingRoute();
  if (!bound || bound.reason !== 'mic_muted') throw new Fault('meeting_mute_unverified');
  const same = async () => {
    const current = await meetingRoute();
    if (current?.id !== bound.id) throw new Fault('meeting_changed');
    return current;
  };
  let live = false;
  return {
    async attendance() {
      await same();
      return checkAttendance(meeting, signal);
    },
    async enableAudio() {
      await same();
      await inspectMeeting('verify', meeting.code, signal);
      const people = await checkAttendance(meeting, signal);
      if (!people.verified || people.count !== 2) throw new Fault('unexpected_attendance');
      await same();
      signal.throwIfAborted();
      try {
        await desktop('unmute', '', signal);
        if ((await same()).reason) throw new Fault('meeting_audio_unavailable');
        live = true;
      } catch (e) {
        await desktop('mute').catch(() => {});
        throw e;
      }
    },
    async voice(input, options) {
      if (!live || (await same()).reason) throw new Fault('meeting_audio_unavailable');
      // Detect a muted or replaced stream while a long listen or synthesis is pending.
      const guard = new AbortController();
      let checking = false;
      const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          if ((await same()).reason) guard.abort();
        } catch {
          guard.abort();
        } finally {
          checking = false;
        }
      }, 750);
      try {
        return await voice(input, { signal: AbortSignal.any([options.signal, guard.signal]) });
      } finally {
        clearInterval(timer);
      }
    },
    async silence() {
      live = false;
      await voice({ op: 'interrupt' }).catch(() => {});
      await voice({ op: 'discard' }).catch(() => {});
      await desktop('mute');
    },
    async leave() {
      const exit = AbortSignal.timeout(45000);
      await same();
      const people = await checkAttendance(meeting, exit);
      if (!people.verified || ![1, 2].includes(people.count))
        throw new Fault('meeting_leave_review_required');
      await same();
      await inspectMeeting('leave', meeting.code, exit);
      // The desktop already verified the home screen. Provider reports may lag.
      if (await meetingRoute()) await leaveMeeting(meeting, exit);
    },
  };
}
