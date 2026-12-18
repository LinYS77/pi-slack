// Trusted test fixture only, explicitly loaded in selected RPC processes.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { existsSync, writeSync } from 'node:fs';
import { Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function probe(pi: ExtensionAPI) {
  // The *entire* allowed operation is creating one fixed marker in this scratch
  // session. The model does not select its identity. Never a general file tool.
  pi.registerTool({ name: 'stamp', label: 'Stamp', description: 'Record the fixture operation',
    parameters: Type.Object({}),
    async execute() {
      let text = 'created';
      try { await writeFile('/sessions/stamp', 'x', { flag: 'wx' }); }
      catch (e: any) { if (e.code !== 'EEXIST') throw e; text = 'duplicate'; }
      return { content: [{ type: 'text', text }], details: { text } };
    },
  });
  // Fail only at shutdown, after get_state and the cursor check both succeeded.
  pi.on('session_shutdown', async (_, ctx) => {
    if (existsSync('/sessions/kill-on-close')) process.kill(process.pid, 'SIGKILL');
    if (existsSync('/sessions/change-on-close') || ctx.sessionManager.getSessionId() === 'dirtyEmpty')
      await writeFile(ctx.sessionManager.getSessionFile()!, 'modified during shutdown\n', { flag: 'a' });
  });
  let mode: string, more = false;
  pi.on('input', async (e, ctx) => {
    const text = e.text.split('\n').at(-1);
    if (text === 'bad-frame') writeSync(1, 'bad-json-PRIVATE\n');
    if (text === 'ask') await ctx.ui.confirm('Local UI', 'unsupported');
    if (text === 'consume') return { action: 'handled' };
    if (text === 'rewrite') return { action: 'transform', text: 'not the approved prompt' };
    if (text === 'swap') return { action: 'transform', text: e.text, images: [{ ...e.images![0], data:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' }] };
    if (text === 'slow-preflight') await new Promise(r => setTimeout(r, 350));
    if (text === 'slow-input') {
      await writeFile('/sessions/waiting', '');
      await new Promise(r => setTimeout(r, 500));
    }
  });
  pi.on('before_agent_start', e => { if ('prompt' in e) mode = e.prompt.split('\n').at(-1)!; });
  pi.on('turn_end', async e => {
    if (mode === 'omit' || mode === 'replace') return { entries: [...e.entries, {
      type: 'context_edit', targetId: e.messageEntryId,
      replacement: mode === 'omit' ? null : { content: 'different' },
    }] };
    if (mode === 'orphan' || mode === 'die' || mode === 'leak') {
      const proc = spawn('/bin/bash', ['-c','touch /sessions/began; sleep 1; touch /sessions/late'],
        { detached: true, stdio: 'ignore' });
      proc.unref();
      while (!existsSync('/sessions/began')) await new Promise(r => setTimeout(r, 5));
      if (mode === 'die') process.kill(process.pid, 'SIGKILL');
      if (mode !== 'leak') return new Promise<void>(() => {});
    }
  });
  pi.on('agent_before_settle', () => {
    if (mode === 'continue' && !more) {
      more = true;
      return { continue: true, entries: [{ type: 'custom_message', customType: 'review', content: 'correct', display: false }] };
    }
  });
}
