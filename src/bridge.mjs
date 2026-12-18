// Manual, single-process Socket Mode receiver. Only the explicit `live` CLI reads Slack tokens.
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import { setTimeout as sleep } from 'node:timers/promises';
import { openHandoff } from './handoff.mjs';
import { flashModel } from './rpc.mjs';
import { initialize, open as openCore } from './core.mjs';

class Fatal extends Error {}
const fatalAuth = new Set(['invalid_auth','not_authed','missing_scope','token_revoked','token_expired','account_inactive']);
const ping = channel('undici:websocket:ping');

async function api(io, signal, token, method, body) {
  const response = await io.fetch('https://slack.com/api/' + method, {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: { authorization: 'Bearer ' + token, ...(body && { 'content-type': 'application/json; charset=utf-8' }) },
    body: body && JSON.stringify(body),
  });
  if (response.status === 429) {
    await response.body?.cancel();
    const seconds = response.headers.get('retry-after');
    if (!/^[1-9]\d{0,4}$/.test(seconds)) throw new Fatal('invalid Retry-After');
    return { rateLimit: Number(seconds) };
  }
  if (!response.ok) { await response.body?.cancel(); throw Error('HTTP failure'); }
  const data = await response.json();
  if (method === 'auth.test') {
    const scopes = response.headers.get('x-oauth-scopes')?.split(',').map(s => s.trim());
    if (scopes && !['app_mentions:read','chat:write'].every(s => scopes.includes(s))) throw new Fatal('missing scope');
  }
  if (data?.ok !== true) {
    if (method !== 'chat.postMessage') {
      if (fatalAuth.has(data?.error)) throw new Fatal('authorization refused');
      throw Error('connection request failed');
    }
    return { ok: false, error: data?.error };
  }
  return { ok: true, team_id: data.team_id, bot_id: data.bot_id, user_id: data.user_id,
    url: data.url, channel: data.channel, ts: data.ts, message: data.message };
}

function socket(url, io, signal, store, report, online) {
  const u = new URL(url);
  if (u.protocol !== 'wss:' || !/^wss(?:-[a-z0-9-]+)?\.slack\.com$/.test(u.hostname) || u.port ||
      u.username || u.password || u.hash || !/^\/link\/?$/.test(u.pathname) || !u.searchParams.get('ticket'))
    throw new Fatal('untrusted Socket Mode URL');
  return new Promise((resolve, reject) => {
    const ws = io.dial(url);
    let finished = false, ready = false, timer = setTimeout(() => end(), 20000);
    const aborted = () => end();
    const reset = () => { clearTimeout(timer); timer = setTimeout(() => end(), io.idleMs); };
    const heartbeat = ({ websocket }) => { if (ready && websocket === ws) reset(); };
    ping.subscribe(heartbeat);
    signal.addEventListener('abort', aborted, { once: true });
    function end(err) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ping.unsubscribe(heartbeat);
      signal.removeEventListener('abort', aborted);
      online(false);
      try { ws.close(); } catch {}
      err ? reject(err) : resolve(ready);
    }
    ws.onclose = ws.onerror = () => end();
    ws.onmessage = async ev => {
      if (finished || signal.aborted) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return end(); }
      if (m?.type === 'hello') {
        if (ready || m.connection_info?.app_id !== store.target.app || m.num_connections !== 1)
          return end(new Fatal('wrong app or multiple connections'));
        ready = true; reset(); online(true);
        return;
      }
      if (m?.type === 'disconnect') return end(m.reason === 'link_disabled' ? new Fatal('link disabled') : undefined);
      if (!ready || typeof m?.envelope_id !== 'string' || !/^[\w-]{1,120}$/.test(m.envelope_id)) return end();
      reset();
      const envelope = m.envelope_id;
      let decision = 'ignored';
      try {
        if (m.type === 'events_api') decision = await store.receive(m.payload);
      } catch { return end(new Fatal('admission failed')); }
      // This ACK belongs to this connection only. send() does not prove Slack received it.
      if (finished || signal.aborted || ws.readyState !== 1) return;
      try { ws.send(JSON.stringify({ envelope_id: envelope })); }
      catch { return end(); }
      report({ phase: 'ack_queued', decision });
    };
  });
}

export async function runBridge({ tokens, report = () => {}, signal, ...config }, transport = {}) {
  const io = { fetch: globalThis.fetch, dial: url => new WebSocket(url),
    idleMs: 45000, retryMs: 1000, pollMs: 200, ...transport };
  const stop = new AbortController();
  const halted = AbortSignal.any([signal, stop.signal]);
  const pause = ms => sleep(ms, undefined, { signal: halted }).catch(() => {});
  const store = await openHandoff({ ...config, report, onFault: () => stop.abort(new Fatal('journal fault')) });
  const { target, peer } = store;
  const call = (method, body) => api(io, halted, method === 'apps.connections.open' ? tokens.app : tokens.bot, method, body);
  let piBot;
  async function listen() {
    let wait = io.retryMs;
    while (!halted.aborted) {
      try {
        const auth = await call('auth.test');
        if (auth.rateLimit) { await pause(auth.rateLimit * 1000); continue; }
        if (!auth.ok || auth.team_id !== target.team || auth.user_id !== target.user ||
            typeof auth.bot_id !== 'string' || !/^B[A-Z0-9]+$/.test(auth.bot_id) || auth.bot_id === peer.bot) throw new Fatal('wrong bot identity');
        const ticket = await call('apps.connections.open');
        if (ticket.rateLimit) { await pause(ticket.rateLimit * 1000); continue; }
        if (!ticket.ok || !URL.canParse(ticket.url)) throw new Fatal('Socket Mode unavailable');
        if (halted.aborted) break;
        await socket(ticket.url, io, halted, store, report, ready => {
          piBot = ready ? auth.bot_id : undefined;
          if (ready) { wait = io.retryMs; report({ phase: 'online' }); }
        });
      } catch (e) { if (e instanceof Fatal) throw e; }
      if (halted.aborted) break;
      report({ phase: 'reconnecting' });
      await pause(wait);
      wait = Math.min(wait * 2, 30000);
    }
  }
  async function output() {
    while (!halted.aborted) {
      if (piBot) await store.sendOne(body => call('chat.postMessage', body), piBot);
      await pause(io.pollMs);
    }
  }
  let core;
  if (config.chat) {
    try { core = await openCore(config.chat); }
    catch (e) { await store.close(); throw e; }
  }
  async function answers() {
    while (!halted.aborted) {
      if (piBot && await store.answerOne(core)) continue;
      await pause(io.pollMs);
    }
  }
  const workers = [listen(), output(), ...(core ? [answers()] : [])];
  const closeCore = () => core?.close().catch(() => {});
  halted.addEventListener('abort', closeCore, { once: true });
  try {
    await Promise.all(workers);
    if (stop.signal.aborted) throw stop.signal.reason;
  } finally {
    stop.abort();
    halted.removeEventListener('abort', closeCore);
    await Promise.allSettled(workers);
    try { await core?.close(); } finally { await store.close(); }
  }
}

async function privateJSON(path) {
  const st = await lstat(dirname(path));
  const privateToMe = s => s.uid === process.getuid() && !(s.mode & 0o077);
  if (!privateToMe(st) || !st.isDirectory() || await realpath(path) !== path) throw new Fatal('private canonical path required');
  const fd = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await fd.stat();
    if (!privateToMe(s) || !s.isFile() || s.nlink !== 1 || s.size > 65536) throw new Fatal('private file required');
    return JSON.parse(await fd.readFile('utf8'));
  } finally { await fd.close(); }
}

async function credentials(path, project) {
  try { await lstat(resolve(dirname(path), 'receiver.lock')); throw new Fatal('other receiver lock present'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const c = await privateJSON(path);
  if (typeof c.bot !== 'string' || !/^xoxb-[\w-]+$/.test(c.bot) || typeof c.app !== 'string' || !/^xapp-[\w-]+$/.test(c.app) ||
      typeof project !== 'string' || c.project !== project) throw new Fatal('wrong token configuration');
  return { bot: c.bot, app: c.app };
}

async function main(args) {
  const [mode, file, secrets, flag] = args;
  const flash = mode === 'init-flash' || (mode === 'live' && flag === '--flash');
  if (!['init','init-flash','status','live'].includes(mode) || args.length !== (mode === 'live' ? (flash ? 4 : 3) : 2))
    throw new Fatal('usage: node src/bridge.mjs init|init-flash|status|live /absolute/bridge.json [/absolute/tokens.json [--flash]]');
  const { project, dir, target, peer } = await privateJSON(file);
  const config = { project, dir, target, peer };
  if (flash) {
    const flashKey = process.env.DEEPSEEK_API_KEY;
    if (!flashKey?.trim()) throw new Fatal('DEEPSEEK_API_KEY required');
    config.chat = { dir: resolve(dir, 'flash'), model: flashModel, flashKey };
  }
  if (mode !== 'live') {
    const store = await openHandoff(config, mode === 'init');
    try {
      if (mode === 'init-flash') {
        if (store.all().some(job => job.kind === 'chat')) throw new Fatal('existing chat history');
        await (await initialize(config.chat)).close();
      } else console.log(JSON.stringify(store.all(), null, 2));
    } finally { await store.close(); }
    return;
  }
  const controller = new AbortController();
  for (const s of ['SIGINT','SIGTERM','SIGHUP']) process.once(s, () => controller.abort());
  await runBridge({ ...config, tokens: await credentials(secrets, project), signal: controller.signal,
    report: e => console.log(JSON.stringify({ time: Date.now(), ...e })) });
}
if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (e) {
    // Never print a network error, token, WebSocket ticket or raw Slack frame.
    console.error(e instanceof Fatal ? e.message : 'Bridge stopped: check identity, configuration, lock and journal.');
    process.exitCode = 1;
  }
}
