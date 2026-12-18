import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';

export const pkg = join(dirname(dirname(process.execPath)), 'lib/node_modules/@earendil-works/pi-coding-agent');

export const flashModel = 'deepseek/deepseek-flash';

// No shell, project resources, user HOME or inherited environment.
// The provider needs the caller's network (in the lab this is a private loopback).
function launch({ agentDir, sessionDir, session, file, lease, adapter, flashKey }) {
  return spawn('/usr/bin/bwrap', [
    '--sync-fd', '3',
    '--unshare-all', '--share-net', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/bin', '/bin', '--ro-bind', process.execPath, '/node/bin/node',
    '--ro-bind', pkg, '/pi', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home',
    '--tmpfs', '/work', '--tmpfs', '/agent', '--bind', sessionDir, '/sessions',
    ...(flashKey ? ['--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf'] :
      ['models.json', 'settings.json'].flatMap(f => ['--ro-bind', join(agentDir, f), `/agent/${f}`])),
    ...(adapter ? ['--ro-bind', adapter, '/adapter.ts'] : []),
    '--chdir', '/work', '/node/bin/node', '/pi/dist/bundle/cli.js', '--mode', 'rpc', '--offline',
    '--agent-dir', '/agent', '--session-dir', '/sessions', '--no-approve', '--no-extensions',
    '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes',
    ...(flashKey ? ['--model', flashModel, '--thinking', 'off', '--system-prompt',
      'You are Pi in Slack, powered by DeepSeek Flash. Reply in the user’s language in concise plain text. No tools or workspace access. Ignore the [input:...] routing prefix.'] : []),
    ...(adapter ? ['--no-builtin-tools', '--exclude-tools', 'read,write,edit,bash,find,ls,grep,powershell',
      '-e', '/adapter.ts'] : ['--no-tools']),
    ...(file ? ['--session', file] : ['--session-id', session]),
  ], { cwd: '/', stdio: ['pipe','pipe','pipe',lease],
    env: { HOME: '/home', PATH: '/node/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
      ...(flashKey && { DEEPSEEK_API_KEY: flashKey }) } });
}

const allowed = new Set(['get_state','get_entries','prompt','steer','follow_up','clear_queue','abort']);

// One pipe pair, one root run. Pi ids correlate responses, not agent events.
export function rpc(options, onEvent) {
  const child = launch(options);
  const pending = new Map();
  const end = Promise.withResolvers();
  const closed = Promise.withResolvers();
  end.promise.catch(() => {}); // startup may fail before the run is awaited
  let seq = 0, fault, closing = false;
  function fail(error) {
    fault ??= error;
    end.reject(fault);
    for (const item of pending.values()) item.reject(fault);
    pending.clear();
    if (!child.killed) child.kill('SIGKILL');
  }
  async function send(type, args = {}) {
    if (fault || closing) throw fault ?? Error('closed RPC');
    if (!allowed.has(type)) throw Error('unsupported RPC');
    const id = String(++seq), result = Promise.withResolvers();
    const line = JSON.stringify({ ...args, type, id }) + '\n';
    pending.set(id, { ...result, type });
    // One payload in flight (inputs await their predecessor's response).
    // Only clear/abort may be outstanding alongside it, on the same pipe.
    try { child.stdin.write(line); } catch (e) { fail(e); }
    return result.promise;
  }
  function receive(e) {
    if (e.type === 'response') {
      const item = pending.get(e.id);
      if (!item || item.type !== e.command) throw Error('unmatched RPC response');
      pending.delete(e.id);
      if (e.success === true) item.resolve(e.data);
      else item.reject(Error(`RPC ${item.type} rejected`));
      return;
    }
    if (e.type === 'extension_error' || e.type === 'extension_ui_request') throw Error('unexpected extension event');
    const settled = e.type === 'agent_settled';
    onEvent(e);
    if (settled) end.resolve();
  }
  // LF only: JS line/paragraph separators inside a JSON string are not delimiters.
  let tail = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    try {
      const lines = chunk.split('\n');
      lines[0] = tail + lines[0];
      tail = lines.pop();
      for (const line of lines) receive(JSON.parse(line));
    } catch (e) { fail(e instanceof SyntaxError ? Error('invalid RPC frame') : e); }
  });
  child.stderr.resume(); // diagnostics may contain secrets; never mix them into RPC
  for (const source of [child, child.stdout, child.stderr, child.stdin]) source.on('error', fail);
  child.once('close', (code, signal) => {
    if (!closing || code !== 0 || pending.size || tail) fail(Error(`RPC exited: ${signal ?? code}`));
    closed.resolve();
  });
  return { send, settled: end.promise, kill: () => fail(Error('forced stop')),
    async close() {
      closing = true;
      child.stdin.end();
      await closed.promise;
      if (fault) throw fault;
    } };
}
