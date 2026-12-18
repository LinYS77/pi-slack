// Real Pi and HTTP/SSE. Only the provider is scripted.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs';
import { open as file } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { initialize, open } from '../src/core.mjs';

export const png = { type: 'image', mimeType: 'image/png', data:
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };

export async function lab(t, options = {}) {
  assert.equal(process.cwd(), '/source', 'use node test/run.mjs');
  const base = mkdtempSync('/lab/fixture-');
  const calls = [], plan = [], events = [];
  const server = createServer(async (req, res) => {
    const buffers = [];
    for await (const b of req) buffers.push(b);
    const n = calls.push(JSON.parse(Buffer.concat(buffers).toString()));
    const step = plan.shift() ?? { text: `reply-${n}` };
    if (step.hold) await step.hold();
    if (res.destroyed) return;
    if (step.status) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'api_error', code: 'server_error', message: 'Service Unavailable' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null, extra = {}) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + n, model: calls[n-1].model, object: 'chat.completion.chunk', created: 1700000000,
      choices: [{ index: 0, delta, finish_reason }], ...extra,
    }) + '\n\n');
    chunk({ role: 'assistant' });
    if (step.tools) chunk({ tool_calls: step.tools.map(([name, args], index) => ({
      index, id: `call_${n}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) });
    else chunk({ content: step.text ?? 'done' });
    const input = step.input ?? 46;
    chunk({}, step.reason ?? (step.tools ? 'tool_calls' : 'stop'), {
      usage: { prompt_tokens: input, completion_tokens: 4, total_tokens: input + 4 },
    });
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const agentDir = base + '/agent';
  mkdirSync(agentDir);
  const config = (name, value) => writeFileSync(`${agentDir}/${name}.json`, JSON.stringify(value));
  config('models', { providers: { lab: { api: 'openai-completions', apiKey: 'dummy',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    models: [{ id: 'a', input: ['text', 'image'], contextWindow: 8192, maxTokens: 1024 },
      { id: 'b', input: ['text'], contextWindow: 8192, maxTokens: 1024 }],
  } } });
  config('settings', { defaultProvider: 'lab', defaultModel: options.model === 'lab/b' ? 'b' : 'a', cacheWarming: 'off',
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, provider: { maxRetries: 0 } },
    compaction: { enabled: true, keepRecentTokens: 125, reserveTokens: 512 } });
  const params = { dir: base + '/state', agentDir, model: 'lab/a', onEvent: (job, event) => events.push({job, event}), ...options };
  const ctx = { server, plan, calls, events, params, config, base,
    async restart() { await this.core?.close(); this.core = await open(params); } };
  t.after(async () => {
    server.closeAllConnections(); server.close();
    await ctx.core?.close();
  });
  ctx.core = await initialize(params);
  return ctx;
}

// Inject only at the OS persistence boundary, never into core/RPC methods.
export async function intercept(t, l, method, hook, name = 'journal') {
  const path = l.params.dir + '/' + name;
  const probe = await file(path);
  const prototype = Object.getPrototypeOf(probe), original = prototype[method];
  await probe.close();
  return t.mock.method(prototype, method, function (...args) {
    const call = () => original.apply(this, args);
    return readlinkSync(`/proc/self/fd/${this.fd}`) === path ? hook(call, ...args) : call();
  });
}

export const first = { id: 'r1', session: 's1', create: true, text: 'hello' };
export async function run(core, req = first) {
  await core.submit(req);
  return core.wait(req.id);
}
