// Full CLI, real tmux + TLS + HTTP CONNECT + WebSocket. Only loopback exists.
// No production endpoints, app registrations, tokens or real peer runtime are used.
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createServer as http } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import example from '../examples/bridge.json' with { type: 'json' };
import { pkg } from '../src/rpc.mjs';

assert.equal(process.cwd(), '/source');
assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
const { target, peer } = example;
const codes = new Set();
const [,, mode] = process.argv;
if (mode === 'peer') {
  // This disposable stand-in learns the challenge from the posted text only.
  if (process.argv[3]) console.log(`<@${target.user}> 核验 ${process.argv[3]} ${process.argv[4]}`);
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  if (text) {
    assert(text.startsWith(`<@${peer.user}> `));
    const command = /确认 (?:NOW|LATER) [0-9a-f]{32}$/.exec(text);
    assert(command);
    console.log(`<@${target.user}> ${command[0]}`);
  }
  process.exit(0);
}
const { WebSocketServer } = createRequire(pkg + '/package.json')('ws');
const project = '/lab/project', secret = '/lab/private', log = '/lab/output';
mkdirSync(project);
mkdirSync(secret, { mode: 0o700 });
writeFileSync(secret + '/bridge.json', JSON.stringify({ ...example, project, dir: '/lab/state' }), { mode: 0o600 });
writeFileSync(secret + '/tokens.json', JSON.stringify({ project, bot: 'xoxb-test-only', app: 'xapp-test-only' }), { mode: 0o600 });
writeFileSync('/lab/cnf', '[req]\ndistinguished_name=dn\n[dn]\n[ext]\nsubjectAltName=DNS:slack.com,DNS:wss-primary.slack.com\nbasicConstraints=critical,CA:TRUE\n');
execFileSync('/usr/bin/openssl', ['req','-x509','-newkey','rsa:2048','-days','1','-nodes','-config','/lab/cnf',
  '-extensions','ext','-subj','/CN=offline','-keyout','/lab/key','-out','/lab/cert'], { stdio: 'ignore' });
const root = `${Math.floor(Date.now() / 1000) - 60}.000001`;
const blocks = (user_id, text) => [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
  { type: 'user', user_id }, { type: 'text', text: text.slice(text.indexOf(' ')) },
] }] }];
let seq = 0, socket, live, idleAt, oldPid, newPid;
const acks = new Set(), posted = [], methods = [], tunnels = [];
const stamp = (now = Date.now()) => `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, '0')}${String(++seq).padStart(3, '0')}`;
function startPeer(...args) {
  const p = spawn(process.execPath, ['test/drill.mjs','peer',...args], { env: {}, stdio: ['pipe','pipe','inherit'] });
  p.stdout.on('data', data => {
    const text = data.toString().trim();
    const id = 'E' + seq;
    socket.send(JSON.stringify({ type: 'events_api', envelope_id: id, payload: { type: 'event_callback',
      team_id: target.team, api_app_id: target.app, event_id: 'Ev' + id, is_ext_shared_channel: false,
      event: { type: 'app_mention', user: peer.user, bot_id: peer.bot, bot_profile: { id: peer.bot, app_id: peer.app },
        channel: target.channel, text, blocks: blocks(target.user, text), ts: stamp(), thread_ts: root } } }));
  });
  return p;
}
const server = createServer({ key: readFileSync('/lab/key'), cert: readFileSync('/lab/cert') }, async (req, res) => {
  methods.push(req.url);
  const app = req.url === '/api/apps.connections.open';
  assert(req.headers.authorization === 'Bearer ' + (app ? 'xapp-test-only' : 'xoxb-test-only'));
  const ok = body => res.end(JSON.stringify({ ok: true, ...body }));
  if (app) return ok({ url: 'wss://wss-primary.slack.com/link/?ticket=local-only' });
  if (req.url === '/api/auth.test') {
    res.setHeader('x-oauth-scopes', 'chat:write,app_mentions:read');
    return ok({ user_id: target.user, team_id: target.team, bot_id: 'BPITEST' });
  }
  assert.equal(req.url, '/api/chat.postMessage');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const b = JSON.parse(raw), ts = stamp();
  assert.equal(b.channel, target.channel);
  assert(b.thread_ts === root && b.mrkdwn === true && b.reply_broadcast === false);
  assert(b.text.startsWith(`<@${peer.user}> `) && b.text.match(/<@/g)?.length === 1);
  assert(!codes.has(b.text.slice(-32)));
  codes.add(b.text.slice(-32));
  posted.push(Date.now());
  ok({ channel: b.channel, ts, message: { ...b, blocks: blocks(peer.user, b.text), user: target.user, bot_id: 'BPITEST', ts } });
  if (posted.length === 2) {
    assert(idleAt && Date.now() - idleAt > 115000 && !live);
    live = startPeer(); newPid = live.pid;
    assert.notEqual(oldPid, newPid);
  }
  live.stdin.end(b.text);
});
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  socket = ws;
  ws.on('message', bytes => acks.add(JSON.parse(bytes.toString()).envelope_id));
  ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: target.app } }));
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const proxy = http();
proxy.on('connect', (req, downstream, head) => {
  assert(['slack.com:443','wss-primary.slack.com:443'].includes(req.url));
  tunnels.push(req.url);
  const upstream = connect(server.address().port, '127.0.0.1', () => {
    downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(downstream).pipe(upstream);
  });
  for (const s of [upstream,downstream]) s.on('error', () => { upstream.destroy(); downstream.destroy(); });
});
proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
const env = { ...process.env, SHELL: '/bin/bash', TERM: 'xterm', NODE_EXTRA_CA_CERTS: '/lab/cert',
  HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}` };
const tmux = (...args) => execFileSync('/tmux', ['-S','/tmp/test.sock','-f','/dev/null',...args], { env, stdio: 'pipe' });
const action = verb => ['/source/src/bridge.mjs', verb, secret + '/bridge.json'];
const lines = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
async function until(check, seconds = 10) {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) throw Error(`timeout: ${check}; methods=${methods}; tunnels=${tunnels}; events=${lines().length}`);
    await sleep(50);
  }
}
const heartbeat = setInterval(() => { if (socket?.readyState === 1) socket.ping(); }, 5000);
try {
  writeFileSync(log, '');
  execFileSync(process.execPath, action('init'));
  tmux('new-session','-d','-s','drill','-c','/tmp', `exec /node/bin/node --use-env-proxy ${action('live').join(' ')} ${secret}/tokens.json >>${log} 2>/lab/error`);
  await until(() => lines().some(x => x.phase === 'online'));
  live = startPeer('NOW','即时');
  await until(() => lines().some(x => x.id === 'NOW' && x.confirmed));
  console.log(JSON.stringify({ case: 'tmux + TLS + WSS, synthetic peer', immediate: true, posted: posted.length }));
  assert.equal(posted.length, 1);
  live = startPeer('LATER','延迟'); oldPid = live.pid;
  const exited = once(live, 'close');
  await until(() => acks.size === 3 && lines().some(x => x.id === 'LATER' && x.phase === 'take'));
  live.stdin.end(); assert.deepEqual(await exited, [0,null]); live = undefined; idleAt = Date.now();
  console.log(JSON.stringify({ case: 'dispatch process exited', oldPid, postsBeforeIdle: posted.length }));
  await until(() => acks.size === 4 && lines().some(x => x.id === 'LATER' && x.confirmed), 145);
  const events = lines(), later = events.find(x => x.id === 'LATER' && x.confirmed);
  assert(later.attempted - later.at >= 120000 && posted.length === 2 && codes.size === 2);
  for (const code of codes) assert(!readFileSync(log, 'utf8').includes(code));
  tmux('send-keys','-t','drill','C-c');
  await until(() => socket.readyState === 3);
  await sleep(300);
  const saved = JSON.parse(execFileSync(process.execPath, action('status')));
  assert(saved.length === 2 && saved.every(j => j.confirmed && j.attempts === 1));
  console.log(JSON.stringify({ case: 'delayed mock wake', oldPid, newPid, delayMs: later.attempted - later.at,
    idleMs: posted[1] - idleAt, acks: acks.size, posted: posted.length, echoes: saved.filter(j => j.confirmed).length,
    methods, tunnels, realSlack: false, realPeer: false }));
} catch (e) {
  try { console.error(readFileSync('/lab/error', 'utf8').slice(-300)); } catch {}
  throw e;
} finally {
  clearInterval(heartbeat);
  try { tmux('kill-server'); } catch {}
  for (const ws of wss.clients) ws.terminate();
  wss.close(); server.closeAllConnections(); server.close(); proxy.close();
}
