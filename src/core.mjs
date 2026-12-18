import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pkg, flashModel } from './rpc.mjs';
import { hash, journal } from './journal.mjs';
import { execute } from './attempt.mjs';

const valid = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(x);
const digest = req => hash(JSON.stringify(req));
function content({ id, text, images = [] }) {
  if (!valid(id) || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 1024 ** 2 ||
      !Array.isArray(images) || images.length > 8) throw Error('invalid input');
  let remaining = 16 * 1024 ** 2;
  return { id, text, images: Array.from(images, ({ type, mimeType, data }) => {
    if (type !== 'image' || !['image/png','image/jpeg','image/webp','image/gif'].includes(mimeType) ||
        typeof data !== 'string' || !data || (remaining -= data.length) < 0 ||
        Buffer.from(data, 'base64').toString('base64') !== data) throw Error('invalid image');
    return { type, mimeType, data };
  }) };
}

// Configuration is operator-owned, immutable for this state root, never input.
async function profile({ model, agentDir, adapter, flashKey }) {
  if (flashKey !== undefined) {
    if (model !== flashModel || agentDir !== undefined || adapter !== undefined ||
        typeof flashKey !== 'string' || !flashKey.trim()) throw Error('invalid Flash profile');
    return digest(['builtin-flash/1', model]); // never hash or journal a credential
  }
  if (!isAbsolute(agentDir)) throw Error('absolute agent directory required');
  const files = ['models.json', 'settings.json'].map(name => join(agentDir, name));
  if (adapter) files.push(adapter);
  const hashes = await Promise.all(files.map(async path => hash(await readFile(path))));
  return digest([model, ...hashes]);
}

// Creation is a one-time operator action, not an option in reusable config.
export const initialize = config => connect(config, true);
export const open = config => connect(config, false);

async function connect(config, fresh) {
  const options = Object.freeze({ ...config });
  if (![options.dir, options.adapter ?? '/'].every(isAbsolute) || typeof options.model !== 'string')
    throw Error('absolute paths and explicit provider/model required');
  if (JSON.parse(await readFile(join(pkg, 'package.json'))).version !== '1.10.0') throw Error('Pi 1.10.0 required');
  const signature = await profile(options);
  const sessions = new Map(), jobs = new Map();
  let running = Promise.resolve(), active, fault, closing;
  function reserve(req) {
    if (sessions.has(req.session) === req.create) throw Error('session missing or already exists');
    if (req.create) sessions.set(req.session, {});
    const job = { id: req.id, session: req.session, req, digest: digest(req), inputs: new Map(),
      status: 'queued', completion: Promise.withResolvers() };
    jobs.set(req.id, job);
    return job;
  }
  function finish(job, result) {
    job.status = result.status;
    job.req = undefined;
    for (const input of job.inputs.values()) input.req = undefined;
    const session = sessions.get(job.session);
    if (result.file) session.checkpoint = result;
    if (result.status === 'interrupted') session.blocked = true;
    if (result.inputs) Object.freeze(result.inputs);
    job.result = Object.freeze({ id: job.id, session: job.session, anchor: job.anchor, ...result });
    job.completion.resolve(job.result);
  }
  function replay([type, id, data]) {
    const job = jobs.get(id);
    if (type === 'accept') reserve(data);
    else if (type === 'start') job.status = 'running';
    else if (type === 'bind') job.anchor = Object.freeze(data);
    else if (type === 'cancel') job.cancelled = true;
    else if (type === 'input') job.inputs.set(data.id, data);
    else if (type === 'finish') finish(job, data);
    else throw Error('unknown log record');
  }
  function fail(error) {
    if (fault) return;
    fault = error;
    if (active) { active.cancelled = true; active.stop?.(true); }
    for (const job of jobs.values()) if (!job.result) finish(job, { status: 'unknown' });
  }
  const log = await journal(options.dir, fresh, signature, replay, fail);
  async function commit(job, result) {
    if (fault) return;
    await log.append(['finish', job.id, result]);
    finish(job, result);
  }
  // The FIFO serializes roots only. Control never waits on a previous run.
  function enqueue(job) {
    running = running.then(async () => {
      if (fault || closing || job.status !== 'queued') return;
      const session = sessions.get(job.session);
      job.status = 'committing';
      if (session.blocked) return commit(job, { status: 'blocked' });
      active = job;
      job.status = 'starting';
      await log.append(['start', job.id]);
      let result;
      try {
        if (await profile(options) !== signature) throw Error('execution profile mismatch');
        result = await execute({ ...options, lease: log.fd }, job, session.checkpoint, async anchor => {
          await log.append(['bind', job.id, anchor]);
          job.anchor = Object.freeze(anchor);
        });
      } catch (e) { result = { status: 'interrupted', reason: e.message }; }
      if (!fault) {
        job.status = 'committing';
        await commit(job, result);
      }
    }).catch(fail).finally(() => { active = undefined; });
  }
  try {
    for (const job of jobs.values()) if (job.status === 'running') {
      await commit(job, { status: 'interrupted', reason: job.cancelled ? 'unconfirmed cancellation' : 'unclean shutdown' });
    }
  } catch (e) { await log.close().catch(() => {}); throw e; }
  for (const job of jobs.values()) if (job.status === 'queued') enqueue(job);
  function status(id) {
    const j = jobs.get(id);
    return j && (j.result ?? { id, session: j.session, status: j.status, anchor: j.anchor });
  }
  function cancel(id) {
    if (closing || fault) throw Error('controller unavailable');
    const job = jobs.get(id);
    if (!job || job.result || job.cancelled || job.status === 'committing') return status(id);
    job.cancelled = true;
    job.status = 'stopping';
    if (active === job) {
      log.append(['cancel', id]); // Ordered before finish; don't delay stop behind a stalled disk.
      job.stop?.();
    } else commit(job, { status: 'cancelled' }).catch(fail);
    return status(id);
  }
  return {
    async submit(input) {
      if (closing || fault) throw Error('controller unavailable');
      const { id, session, create = false } = input;
      if (!valid(session) || !/[A-Za-z0-9]$/.test(session) || typeof create !== 'boolean') throw Error('invalid session');
      const req = { ...content(input), session, create };
      let job = jobs.get(id);
      if (job && job.digest !== digest(req)) throw Error('request id conflict');
      if (!job) {
        job = reserve(req);
        job.status = 'accepting';
        job.ready = log.append(['accept', id, req]).then(() => {
          if (!job.cancelled) {
            job.status = 'queued';
            enqueue(job);
          }
        }, cause => {
          // No ACK. A complete record may still be recovered and run without a retry.
          throw Object.assign(Error(`accept unknown: ${cause.message}`, { cause }), { code: 'ACCEPT_UNKNOWN', id });
        });
      }
      await job.ready;
      return status(id);
    },
    async input(input) {
      if (closing || fault) throw Error('controller unavailable');
      const { id, kind } = input;
      const job = jobs.get(input.job);
      if (id === input.job || !['steer','follow_up'].includes(kind)) throw Error('invalid input');
      const req = { ...content(input), kind };
      const old = job?.inputs.get(id);
      if (old) {
        if (old.digest !== digest(req)) throw Error('input id conflict');
        return job.result ? job.result.inputs?.[id] ?? 'unknown' : old.receipt;
      }
      if (job?.status !== 'running') throw Error('job not running');
      if (req.images.length && !job.images) throw Error('text-only model');
      const key = { id, digest: digest(req) };
      // The model-facing body is already recorded by Pi when consumed. Never
      // replay these commands independently into another process.
      const saved = log.append(['input', job.id, key]);
      const receipt = Promise.all([job.drain, saved]).then(() =>
        job.status === 'running' ? job.send(req) : 'missed');
      job.inputs.set(id, { ...key, req, receipt });
      job.drain = receipt.catch(() => {});
      return receipt;
    },
    status, cancel,
    wait(id) { return jobs.get(id)?.completion.promise; },
    close() {
      if (closing) return closing;
      if (active && !fault) cancel(active.id);
      return closing = running.then(log.close).finally(() => {
        for (const job of jobs.values()) if (!job.result) job.completion.resolve(status(job.id));
      });
    },
  };
}
