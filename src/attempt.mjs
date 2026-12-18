import { prepare } from './session.mjs';
import { rpc } from './rpc.mjs';

// Correlation, never authorization. Also keeps /commands and templates out of position zero.
const prompt = req => ({ message: `[input:${req.id}]\n${req.text}`, images: req.images });

// Pi owns context projection. We accept a much narrower invariant: one new linear
// segment, only our user inputs, and no edits except omissions of failed attempts.
function outcome(job, before, delta, trace) {
  let parent = before;
  const messages = new Map(), consumed = new Set();
  for (const entry of delta.entries) {
    if (!entry.id || entry.parentId !== parent) throw Error('unexpected branch');
    parent = entry.id;
    if (entry.type === 'context_edit') {
      const target = messages.get(entry.targetId);
      if (entry.replacement !== null || !['error','length'].includes(target?.stopReason))
        throw Error('unexpected context edit');
    }
    if (entry.type !== 'message') continue;
    const m = entry.message;
    messages.set(entry.id, m);
    if (m.role !== 'user') continue;
    const text = m.content[0]?.text;
    const id = /^\[input:([\w-]+)\]\n/.exec(text)?.[1];
    const req = consumed.size ? job.inputs.get(id)?.req : job.req;
    if (!req || consumed.has(id) || m.content[0].type !== 'text' || text !== prompt(req).message ||
        m.content.length !== 1 + req.images.length || req.images.some((image, i) => {
          const actual = m.content[i + 1];
          return actual.type !== 'image' || actual.mimeType !== image.mimeType || actual.data !== image.data;
        })) throw Error('unattributed input');
    consumed.add(id);
  }
  if (parent !== delta.leafId || !consumed.has(job.id)) throw Error('unconfirmed root');
  const inputs = Object.fromEntries([...job.inputs.keys()].map(id => [id, consumed.has(id) ? 'consumed' : 'missed']));
  if (job.cancelled) return { status: 'cancelled', piAborted: trace.aborted, inputs };
  const last = [...messages.values()].at(-1);
  const failed = reason => ({ status: 'failed', reason, inputs });
  if (!trace.ended || !trace.last || last?.role !== 'assistant' || JSON.stringify(last) !== trace.last)
    throw Error('inconsistent assistant entry');
  if (trace.aborted) return failed('aborted');
  if (trace.compactFailed) return failed('compaction');
  if (last.stopReason !== 'stop') return failed(last.stopReason);
  if (consumed.size !== job.inputs.size + 1) return failed('missed input');
  const answer = last.content.filter(c => c.type === 'text').map(c => c.text).join('');
  return answer.trim() ? { status: 'done', answer, inputs } : failed('empty answer');
}

export async function execute(options, job, previous, bind) {
  if (job.cancelled) return { status: 'cancelled' };
  const { sessionDir, unchanged, checkpoint } = await prepare(options.dir, job.session, previous);
  if (job.cancelled) return { status: 'cancelled' };
  const trace = {};
  let sent = false;
  const child = rpc({ ...options, sessionDir, session: job.session, file: previous?.file }, e => {
    if (!sent) throw Error('unexpected event before prompt');
    // An in-flight steer can still queue *after* settlement. Drain and clear
    // that stale queue; any evidence of a new run is an attribution failure.
    if (trace.settled && e.type !== 'queue_update') throw Error('event after settlement');
    if (e.type === 'agent_start') { trace.ended = false; trace.last = undefined; }
    if (e.type === 'agent_end') trace.ended = true;
    if (e.type === 'message_end' && e.message.role === 'assistant') trace.last = JSON.stringify(e.message);
    if (e.type === 'compaction_end' && (e.aborted || e.errorMessage)) trace.compactFailed = true;
    if (e.type === 'agent_settled') {
      trace.settled = true;
      trace.aborted = e.aborted;
      if (!job.cancelled) job.status = 'settling';
    }
    // Events are best-effort observations, not final answers or RPC responses.
    if (options.onEvent) {
      try { Promise.resolve(options.onEvent(job.id, e)).catch(() => {}); } catch {}
    }
  });
  const state = async () => {
    const s = await child.send('get_state');
    if (s.sessionId !== job.session || (previous && s.sessionFile !== previous.file) ||
        `${s.model?.provider}/${s.model?.id}` !== options.model) throw Error('unexpected session or model');
    return s;
  };
  let start, result, delta, accepted = false, aborting, timer;
  // A preflight abort can return OK and still let the prompt start. Fence locally,
  // then abort only *after* started. A stuck RPC never certifies cancellation.
  job.stop = force => {
    if (force) return child.kill();
    timer ??= setTimeout(child.kill, options.cancelGraceMs ?? 3000);
    if (accepted && !trace.settled && !aborting) {
      aborting = child.send('clear_queue').then(() => child.send('abort')).catch(child.kill);
    }
  };
  try {
    start = await state();
    if (start.isStreaming || start.isCompacting || start.pendingMessageCount) throw Error('dirty startup');
    const before = await child.send('get_entries', { since: previous?.leaf });
    if (previous && (before.entries.length || previous.leaf !== before.leafId)) throw Error('unexpected cursor');
    if (before.entries.some(x => !['model_change','thinking_level_change'].includes(x.type))) throw Error('unexpected initial entries');
    job.images = start.model.input.includes('image');
    if (!job.cancelled && job.req.images.length && !job.images) return { status: 'rejected', reason: 'text-only model' };
    if (!job.cancelled) await bind({ sessionId: start.sessionId, file: start.sessionFile, leaf: before.leafId, model: options.model });
    if (job.cancelled) return { status: 'cancelled' };
    job.status = 'preflight';
    sent = true; // A failed or unacknowledged write is not proof of non-dispatch.
    const { disposition } = await child.send('prompt', prompt(job.req));
    if (disposition !== 'started') throw Error('prompt not started');
    accepted = true;
    job.send = async req => (await child.send(req.kind, prompt(req))).disposition;
    if (job.cancelled) job.stop();
    else if (!trace.settled) job.status = 'running';
    await child.settled;
    await Promise.all([job.drain, aborting]);
    const final = await state();
    if (final.isStreaming || final.isCompacting || start.sessionFile !== final.sessionFile) throw Error('not idle');
    if (final.pendingMessageCount) {
      await child.send('clear_queue');
      if ((await state()).pendingMessageCount) throw Error('remaining queue');
    }
    delta = await child.send('get_entries', { since: before.leafId });
    result = outcome(job, before.leafId, delta, trace);
    delta.entries.unshift(...before.entries); // include initial metadata only for the disk comparison
  } finally {
    job.send = undefined;
    try { await child.close(); } finally { clearTimeout(timer); job.stop = undefined; }
    // Only a clean exit with the original bytes can certify a local refusal.
    if (!sent) await unchanged();
  }
  const saved = await checkpoint(start.sessionFile, delta);
  if (job.cancelled) return { ...saved, status: 'cancelled', inputs: result.inputs, piAborted: trace.aborted };
  return { ...result, ...saved };
}
