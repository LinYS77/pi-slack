// Fixed peer protocol. Only direct owner messages can enter the optional text chat.
import { randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { hash, journal } from './journal.mjs';

// Copy only pinned fields, in stable order, before any asynchronous work.
function identity(ids, prefixes) {
  const copy = {};
  for (const [key, allowed] of Object.entries(prefixes)) {
    const id = ids?.[key];
    if (typeof id !== 'string' || !/^[A-Z][A-Z0-9]{3,30}$/.test(id) || !allowed.includes(id[0]))
      throw Error('invalid Slack identity');
    copy[key] = id;
  }
  return Object.freeze(copy);
}
const timestamp = s => typeof s === 'string' && /^\d{10}\.\d{6}$/.test(s);
const matches = (field, expected) => field === undefined || field === expected;

function sameProfile(b, { user, bot, app }, team) {
  return b === undefined || (b && typeof b === 'object' && !Array.isArray(b) && !b.deleted &&
    matches(b.id, bot) && matches(b.app_id, app) && matches(b.user_id, user) && matches(b.team_id, team));
}

// Plain text posts can acquire Slack-generated rich_text. Never trust a fallback
// that disagrees with what the recipient actually sees (including quoted tags).
function nativeBlocks({ blocks, text }, recipient) {
  if (blocks === undefined) return true;
  if (!Array.isArray(blocks)) return false;
  if (!blocks.length) return true;
  const sections = blocks[0]?.elements, parts = sections?.[0]?.elements;
  if (blocks.length !== 1 || blocks[0]?.type !== 'rich_text' || !Array.isArray(sections) || sections.length !== 1 ||
      sections[0]?.type !== 'rich_text_section' || !Array.isArray(parts) || parts[0]?.type !== 'user' ||
      parts[0].user_id !== recipient || parts[0].style?.code) return false;
  const rest = parts.slice(1);
  return rest.every(x => x?.type === 'text' && typeof x.text === 'string') &&
    (`<@${recipient}>` + rest.map(x => x.text).join('')).trim() === text.trim();
}

const sensitive = text => /\b(?:xox[baprs]-|xapp-|sk-|gh[pousr]_|github_pat_)[\w-]{8,}|-----BEGIN [^-]*PRIVATE KEY|\bBearer\s+\S+/i.test(text);

function plainReply(result) {
  if (result.status !== 'done') return 'Pi 未能完成本次回答。请检查本地状态，不会自动重发。';
  if (sensitive(result.answer)) return 'Pi 已拦截疑似含密钥的回答。';
  const text = result.answer.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return text.length <= 3900 ? text : text.slice(0, 3860) + '\n…（回答过长，已截断）';
}

export function route({ target, peer, chat }, p, reject = () => {}) {
  const e = p?.event, { team, channel, user, app, owner } = target;
  if (p?.type !== 'event_callback' || typeof p.event_id !== 'string' || !/^Ev[A-Za-z0-9]{1,80}$/.test(p.event_id) ||
      e?.type !== 'app_mention') return reject('event');
  if (p.team_id !== team || !matches(p.context_team_id, team) || !matches(p.is_ext_shared_channel, false)) return reject('workspace');
  if (p.api_app_id !== app) return reject('recipient');
  if (e.channel !== channel || ![undefined,'channel','group'].includes(e.channel_type)) return reject('channel');
  if (e.edited !== undefined || e.hidden) return reject('modified');
  if (e.user === user) return reject('self');
  if (!timestamp(e.ts) || (e.thread_ts !== undefined && (!timestamp(e.thread_ts) || e.thread_ts > e.ts))) return reject('timestamp');
  const b = e.bot_profile;
  if (![e.team, e.team_id, e.user_team, e.source_team, e.user_profile?.team, b?.team_id].every(x => matches(x, team)))
    return reject('team_conflict');
  if (e.app_id === target.relay || b?.app_id === target.relay) return reject('relay');
  const direct = e.user === owner && [e.subtype, e.bot_id, b, e.app_id].every(v => v === undefined);
  if (typeof e.text !== 'string' || e.text.length > (direct && chat ? 4000 : 150) || e.files?.length || e.attachments?.length)
    return reject('content');
  const text = e.text.trim(), prefix = `<@${user}> `;
  if (!text.startsWith(prefix)) return reject('mention');
  if (!nativeBlocks(e, user)) return reject('blocks');
  const cmd = text.slice(prefix.length).trim();
  const base = { event: p.event_id, ts: e.ts, thread: e.thread_ts ?? e.ts };
  if (direct) {
    const m = /^(ping|status)(?: ([A-Za-z0-9][A-Za-z0-9-]{0,39}))?$/.exec(cmd);
    if (m && !(m[1] === 'ping' && m[2])) return { ...base, actor: 'owner', kind: m[1], query: m[2] };
    if (!chat || !cmd || /^(?:ping|status|核验|确认)(?:\s|$)/i.test(cmd) || /<[@!#]/.test(cmd)) return reject('command');
    const prompt = cmd.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    if (sensitive(prompt)) return reject('content');
    return { ...base, actor: 'owner', kind: 'chat', prompt };
  }
  // api_app_id identifies the recipient, not the sender. Names are never authority.
  if (e.user !== peer.user) return reject('sender');
  if (e.bot_id !== peer.bot) return reject('peer_bot');
  if ((e.app_id ?? b?.app_id) !== peer.app || !matches(e.app_id, peer.app)) return reject('peer_app');
  if (!matches(e.subtype, 'bot_message') || !sameProfile(b, peer, team)) return reject('peer_profile');
  const task = /^核验 ([A-Za-z0-9][A-Za-z0-9-]{0,39}) (即时|延迟)$/.exec(cmd);
  if (task) return { ...base, actor: 'peer', kind: task[2], id: task[1] };
  const reply = /^确认 ([A-Za-z0-9][A-Za-z0-9-]{0,39}) ([0-9a-f]{32})$/.exec(cmd);
  if (reply) return { ...base, actor: 'peer', kind: 'echo', id: reply[1], proof: hash(reply[2]) };
  return reject('command');
}

const delayMs = kind => kind === '延迟' ? 120_000 : 0;
const micros = ts => BigInt(ts.replace('.', ''));
const after = (job, ts) => timestamp(ts) && ts > job.ts && micros(ts) - micros(job.ts) >= BigInt(delayMs(job.kind)) * 1000n;

function delivered(data, body, job, piBot, target, recipient) {
  const m = data?.message;
  return data?.ok === true && data.channel === body.channel && after(job, data.ts) &&
    m?.ts === data.ts && m.thread_ts === body.thread_ts && m.text === body.text &&
    (m.user === target.user || (piBot && m.bot_id === piBot && m.user === undefined)) &&
    matches(m.bot_id, piBot) && matches(m.app_id, target.app) && sameProfile(m.bot_profile, { ...target, bot: piBot }, target.team) &&
    matches(m.team, target.team) && matches(m.type, 'message') && matches(m.subtype, 'bot_message') &&
    (!body.mrkdwn || (matches(m.mrkdwn, true) && nativeBlocks(m, recipient)));
}

// One independent log. Serialize decisions, never HTTP waits.
export async function openHandoff(config, fresh = false) {
  const { dir, project, clock = Date.now, report = () => {}, onFault = () => {} } = config;
  const chat = !!config.chat, threads = new Set();
  const target = identity(config.target, { team: 'T', channel: 'CG', owner: 'UW', user: 'UW', app: 'A', relay: 'A' });
  const peer = identity(config.peer, { user: 'UW', bot: 'B', app: 'A' });
  if (new Set([target.owner, target.user, peer.user]).size !== 3 ||
      new Set([target.app, target.relay, peer.app]).size !== 3) throw Error('conflicting Slack identities');
  if (typeof project !== 'string' || project === '/' || await realpath(project) !== project || !(await stat(project)).isDirectory())
    throw Error('canonical project directory required');
  const events = new Set(), messages = new Set(), slots = new Set(), jobs = new Map(), pending = new Set();
  let tail = Promise.resolve(), busy, closing, fault, nextPost = 0;
  function status(id) {
    const job = jobs.get(id);
    if (!job) return;
    const { proof, reply, prompt, ...view } = job;
    return { ...view, confirmed: job.delivery === 'posted' && !!job.echo && job.echo > job.posted };
  }
  function apply([op, row]) {
    const { id, event, ts } = row;
    if (event) { events.add(event); messages.add(ts); }
    if (op === 'skip') return;
    if (op === 'refuse') { jobs.set(id, { ...row, delivery: 'refused', attempts: 0 }); return; }
    if (op === 'take') {
      jobs.set(id, { ...row, delivery: 'pending', attempts: 0 });
      if (row.actor === 'peer') slots.add(row.thread + row.kind);
      if (row.kind === 'chat') threads.add(row.thread);
      pending.add(id);
      return;
    }
    const job = jobs.get(id);
    if (op === 'answer') { job.reply = row.reply; delete job.prompt; }
    else if (op === 'echo') Object.assign(job, { echo: ts, echoEvent: event });
    else if (op === 'post') {
      // A crash from here on may have left a real Slack message. Never blindly resend.
      Object.assign(job, { delivery: 'unknown', proof: row.proof, echo: undefined, attempted: row.at });
      job.attempts++;
      delete job.retryAt;
      nextPost = row.at + 1000;
      pending.delete(id);
    } else if (op === 'result') {
      Object.assign(job, row);
      if (job.delivery === 'pending' || job.delivery === 'failed') job.proof = job.echo = job.echoEvent = undefined;
      if (job.delivery === 'pending') pending.add(id);
      nextPost = Math.max(nextPost, row.ended + 1000, row.retryAt ?? 0);
    } else throw Error('unknown handoff record');
  }
  function stop(e) { if (!fault) { fault = e; onFault(e); } }
  const profile = hash(JSON.stringify(['handoff/2', project, target, peer]));
  const log = await journal(dir, fresh, profile, apply, stop);
  function serial(action) {
    const run = tail.then(() => { if (fault) throw fault; return action(); });
    tail = run.catch(stop);
    return run;
  }
  async function save(op, row) {
    await log.append([op, row]);
    apply([op, row]);
    if (op !== 'skip' && op !== 'refuse') report({ phase: op, ...status(row.id) });
  }
  function ownerReply({ kind, query }) {
    if (kind === 'ping') return chat ? 'pong · Pi · 本次未调用模型' : 'pong · Pi · 无模型';
    if (!query) return `Pi · ${chat ? `${config.chat.model} 对话已启用` : '仅交接核验'} · 待发送 ${pending.size}`;
    const j = status(query);
    if (!j) return '未找到核验记录';
    if (j.delivery === 'refused') return `${query} · 未接手：本串该模式已使用`;
    const receipt = j.confirmed ? '已确认' : j.echo ? '收到匹配回码，交付时序未核实' : '未确认';
    return `${query} · 已接手 · Slack ${j.delivery} · 对端${receipt}`;
  }
  async function receive(payload) {
    if (closing || fault) throw Error('handoff unavailable');
    // Never interpolate untrusted field values, message IDs, or challenge text.
    function reject(reason) {
      const e = payload?.event;
      report({ phase: 'rejected', reason, hasUser: !!e?.user, hasBot: !!e?.bot_id,
        hasApp: !!e?.app_id, hasProfileApp: !!e?.bot_profile?.app_id, hasBlocks: !!e?.blocks });
    }
    const req = route({ target, peer, chat }, payload, reject);
    if (!req) return 'ignored';
    return serial(async () => {
      const { event, ts, kind, thread } = req;
      if (events.has(event) || messages.has(ts)) {
        if (events.has(event) && messages.has(ts)) await log.check(); // never ACK from RAM alone
        else await save('skip', { event, ts }); // bind both aliases before acknowledging
        return 'duplicate';
      }
      const id = req.id ?? 'owner:' + ts, prior = jobs.get(id);
      if (kind === 'echo') {
        if (prior?.proof === req.proof && prior.thread === thread && after(prior, ts) &&
            (!prior.posted || ts > prior.posted) && !status(id).confirmed && (!prior.echo || ts > prior.echo)) {
          await save('echo', { event, ts, id });
          return 'echo';
        }
      } else if (!prior) {
        if (req.actor === 'peer' && slots.has(thread + kind)) {
          await save('refuse', req); // freeze negative decisions too, even across thread changes
          reject('slot_used');
          return 'refused';
        }
        const at = clock();
        await save('take', { ...req, id, at, due: at + delayMs(kind),
          ...(kind === 'chat' ? { create: !threads.has(thread) } : req.actor === 'owner' ? { reply: ownerReply(req) } : {}) });
        return 'taken';
      }
      await save('skip', { event, ts }); // a refused receipt must never become valid on redelivery
      if (prior?.thread === thread && prior.kind === kind) return 'duplicate';
      reject(kind === 'echo' ? 'receipt' : 'id_conflict');
      return 'refused';
    });
  }
  // Single model worker. Never wait on Pi inside the admission or HTTP queues.
  // Both IDs and create are stable across a crash between RPC settlement and answer persistence.
  async function answerOne(core) {
    const j = [...pending].map(id => jobs.get(id)).find(job => job.prompt);
    if (!j || closing) return false;
    const id = 'm' + j.ts.replace('.', ''), session = 's' + j.thread.replace('.', '');
    await core.submit({ id, session, create: j.create, text: j.prompt });
    const result = await core.wait(id);
    if (!result || result.status === 'unknown') throw Error('uncertain model state');
    if (result.status === 'queued') return false; // shutting down, resume on next open
    await serial(() => save('answer', { id: j.id, reply: plainReply(result) }));
    return true;
  }
  async function send(post, piBot) {
    const ticket = await serial(async () => {
      const now = clock();
      if (now < nextPost || closing) return;
      const id = [...pending].find(key => {
        const job = jobs.get(key);
        return job.due <= now && (job.kind !== 'chat' || (chat && job.reply));
      });
      if (!id) return;
      const j = jobs.get(id), mention = j.actor === 'peer';
      const code = mention ? randomBytes(16).toString('hex') : undefined;
      const text = mention ? `<@${peer.user}> Pi 已接手${j.kind}核验。请在原串原生点名 Pi，只回复：确认 ${id} ${code}` : j.reply;
      await save('post', { id, at: now, proof: mention ? hash(code) : undefined });
      return { j, body: { channel: target.channel, thread_ts: j.thread, text, mrkdwn: mention,
        reply_broadcast: false, parse: 'none', unfurl_media: false, unfurl_links: false } };
    });
    if (!ticket) return false;
    const { j, body } = ticket;
    let data;
    try { data = await post(body); } catch { /* timeout/reset: delivery unknown */ }
    await serial(async () => {
      const result = { id: j.id, delivery: 'unknown', ended: clock() };
      if (delivered(data, body, j, piBot, target, peer.user)) Object.assign(result, { delivery: 'posted', posted: data.ts });
      else if (Number.isSafeInteger(data?.rateLimit) && data.rateLimit > 0) {
        result.retryAt = result.ended + data.rateLimit * 1000;
        if (!j.echo) result.delivery = j.attempts < 3 ? 'pending' : 'failed';
      } else if (data?.ok === false && ['invalid_auth','token_revoked','missing_scope','not_in_channel',
        'channel_not_found','is_archived','no_permission'].includes(data.error)) result.delivery = 'failed';
      await save('result', result);
    });
    return true;
  }
  return { target, peer, receive, status, answerOne, all: () => Array.from(jobs.keys(), status),
    sendOne(post, piBot) {
      if (closing || fault) return Promise.reject(Error('handoff unavailable'));
      return busy ??= send(post, piBot).finally(() => { busy = undefined; });
    },
    close() {
      return closing ??= Promise.allSettled([busy, tail]).then(log.close);
    } };
}
