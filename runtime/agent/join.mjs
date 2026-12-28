import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Fault, Waiting } from './queue.mjs';

const states = new Set([
  'submitted',
  'audio_choice',
  'updated',
  'home',
  'attention',
  'connecting',
  'waiting_room',
  'preview',
  'login_required',
  'password_required',
  'not_started',
  'denied',
  'ended',
  'network_error',
  'invalid_code',
  'in_meeting',
  'stopped',
  'audio_unavailable',
  'session_unavailable',
  'launch_failed',
  'invalid_request',
]);
const paused = new Set(['login_required', 'preview', 'password_required', 'waiting_room', 'not_started']);

// Inherit the server's desktop session. docker exec lacks the client's D-Bus address.
export function desktop(action, code = '', signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Fault('meeting_driver_failed'));
    const child = execFile(
      'python3',
      ['-B', '/opt/interva/meeting.py'],
      { signal, timeout: 22000, maxBuffer: 4096 },
      (error, stdout) => {
        if (error) return fail();
        try {
          const { state, mic_muted, target_verified } = JSON.parse(stdout);
          if (!states.has(state)) return fail();
          if (action === 'mute' || action === 'unmute') {
            if (state !== 'updated' || mic_muted !== (action === 'mute'))
              return reject(new Fault('audio_unavailable'));
          }
          resolve({ state, mic_muted, target_verified });
        } catch {
          fail();
        }
      },
    );
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify({ action, code }));
  });
}

function blocked(state) {
  if (paused.has(state)) throw new Waiting('meeting_' + state);
  if (state === 'in_meeting') throw new Fault('already_in_meeting');
  throw new Fault('meeting_' + state);
}

// A queued join is a deterministic operation, never a general-purpose model tool.
export async function runJoin({ code, signal, event, sent, driver = desktop, wait = sleep }) {
  if (!sent) {
    const initial = await driver('join', code, signal);
    if (initial.state !== 'submitted') blocked(initial.state);
    event('join_sent');
  }
  // A resumed request that reached the desktop can only observe, never dispatch twice.
  const deadline = Date.now() + 135000;
  let last,
    connected = false,
    stable = 0;
  for (let attempt = 0; attempt < 65 && Date.now() < deadline; attempt++) {
    await wait(attempt === 0 ? 500 : 1500, undefined, { signal });
    const view = await driver('status', code, signal);
    const state = view.state;
    if (state !== last) event('join_' + state);
    stable = state === last ? stable + 1 : 1;
    last = state;
    if (view.target_verified === false) throw new Fault('meeting_code_mismatch');
    if (state === 'audio_choice') {
      if (sent || connected) throw new Waiting('meeting_audio_choice');
      const audio = await driver('connect', code, signal);
      if (audio.state !== 'connecting') blocked(audio.state);
      connected = true;
      event('join_computer_audio');
      continue;
    }
    if (state === 'in_meeting') {
      if (view.mic_muted !== true) throw new Fault('meeting_mute_unverified');
      if (stable >= 2) {
        if (sent && !view.target_verified) throw new Fault('meeting_target_unverified');
        return JSON.stringify({ state, mic_muted: true, target_verified: view.target_verified === true });
      }
      continue;
    }
    if (['waiting_room', 'not_started', 'connecting'].includes(state)) continue;
    if (state === 'attention' || state === 'home') {
      if (stable >= 8) throw new Fault('meeting_join_unconfirmed');
      continue;
    }
    if (state === 'preview' && stable < 3) continue;
    blocked(state);
  }
  if (paused.has(last)) blocked(last);
  throw new Fault('meeting_join_unconfirmed');
}
