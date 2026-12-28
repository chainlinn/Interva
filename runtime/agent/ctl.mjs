import http from 'node:http';
import { voice } from './voice.mjs';

if (process.argv[2] === 'transcribe') {
  try {
    const body = Buffer.from(await new Response(process.stdin).arrayBuffer());
    const data = await voice({ op: 'transcribe', size: body.length }, { body });
    process.stdout.write(JSON.stringify({ ok: true, data }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error.message }));
  }
} else {
  const data = process.argv[2] === 'ping' ? '{"op":"ping"}' : await new Response(process.stdin).text();
  const req = http.request(
    { socketPath: '/tmp/interva/agent.sock', method: 'POST', path: '/rpc', timeout: 260000 },
    (res) => res.pipe(process.stdout),
  );
  req.on('timeout', () => req.destroy());
  req.on('error', () => {
    process.exitCode = 1;
  });
  req.end(data);
}
