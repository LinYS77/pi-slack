// Sacrificial controller. No real URLs or credentials can be supplied by this fixture.
import assert from 'node:assert/strict';
import { runBridge } from '../src/bridge.mjs';
assert.equal(process.cwd(), '/source');
const { config, port, stage } = JSON.parse(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536);
await runBridge({ ...config, signal: new AbortController().signal,
  tokens: { bot: 'xoxb-fixture', app: 'xapp-fixture' },
  report(e) {
    if (e.phase === 'online') process.stdout.write('online\n');
    if (e.phase === stage) process.kill(process.pid, 'SIGKILL');
  } }, {
  fetch: (url, init) => fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init),
  dial: () => new WebSocket(`ws://127.0.0.1:${port}`), pollMs: 10,
});
