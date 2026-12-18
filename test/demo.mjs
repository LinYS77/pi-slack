// Run via `node test/run.mjs --demo` only. The mock provider listens on private loopback.
import { lab } from './lab.mjs';

let cleanup;
const l = await lab({ after(fn) { cleanup = fn; } }, { onEvent(id, e) {
  if (['agent_start','agent_end','agent_settled'].includes(e.type)) console.log('Pi', id, e.type);
} });
const first = { id: 'root', session: 'demo', create: true, text: 'first question' };
const entered = Promise.withResolvers(), release = Promise.withResolvers();
l.plan.push({ hold: () => { entered.resolve(); return release.promise; }, text: 'initial draft' },
  { text: 'revised draft' }, { text: 'final reply' }, { text: 'resumed reply' });
try {
  await l.core.submit(first);
  const early = await Promise.race([entered.promise, l.core.wait('root')]);
  if (early) throw Error(early.reason ?? early.status);
  console.log('Live:', l.core.status('root'));
  for (const kind of ['follow_up', 'steer']) {
    console.log(kind, await l.core.input({ job: 'root', id: kind, kind, text: `a ${kind} message` }));
  }
  release.resolve();
  console.log('Settled:', await l.core.wait('root'));
  await l.restart();
  console.log('Duplicate after restart:', (await l.core.submit(first)).status, 'model requests:', l.calls.length);
  await l.core.submit({ id: 'next', session: 'demo', text: 'continue' });
  console.log('Resumed:', (await l.core.wait('next')).answer);
  console.log('User inputs in native context:', l.calls.at(-1).messages.filter(x => x.role === 'user').length);
} finally {
  release.resolve();
  await cleanup();
}
