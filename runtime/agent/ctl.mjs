import http from 'node:http';
const data = process.argv[2] === 'ping' ? '{"op":"ping"}' : await new Response(process.stdin).text();
const req = http.request(
  { socketPath: '/tmp/interva/agent.sock', method: 'POST', path: '/rpc', timeout: 45000 },
  (res) => {
    res.pipe(process.stdout);
  },
);
req.on('timeout', () => req.destroy());
req.on('error', () => {
  process.exitCode = 1;
});
req.end(data);
