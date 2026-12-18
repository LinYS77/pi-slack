// Do not open a questionable transcript with Pi: even reading it can migrate or
// repair the source. Only this core's own v3, single-writer sessions are eligible.
import { constants as F } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { syncDir } from './journal.mjs';

async function scan(dir, file, verify) {
  if (file !== '/sessions/' + basename(file) || !file.endsWith('.jsonl')) throw Error('bad Pi file');
  const fd = await open(join(dir, basename(file)), F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()) throw Error('unsafe transcript');
    if (verify) await fd.sync();
    const data = Buffer.alloc(256 * 1024), hash = createHash('sha256');
    let pos = 0;
    while (pos < st.size) {
      const { bytesRead } = await fd.read(data, 0, Math.min(st.size - pos, data.length), pos);
      if (!bytesRead) throw Error('short transcript');
      const chunk = data.subarray(0, bytesRead);
      if (!pos && verify) verify(chunk);
      hash.update(chunk);
      pos += bytesRead;
    }
    const after = await fd.stat();
    if (after.size !== pos || after.ctimeMs !== st.ctimeMs) throw Error('transcript changed');
    return hash;
  } finally { await fd.close(); }
}

export async function prepare(dir, key, previous) {
  const sessionDir = join(dir, 'session-' + key);
  async function unchanged() {
    if (!(await lstat(sessionDir)).isDirectory()) throw Error('unsafe session directory');
    if (!previous) {
      if ((await readdir(sessionDir)).length) throw Error('session path already used');
      return;
    }
    const prefix = await scan(sessionDir, previous.file);
    if (prefix.copy().digest('hex') !== previous.sha) throw Error('session changed outside controller');
    return prefix;
  }
  if (!previous) {
    // A prior pre-dispatch refusal can leave an empty directory. Never recreate its parent.
    await mkdir(sessionDir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    await syncDir(dir);
  }
  let expected = await unchanged();
  return { sessionDir, unchanged, async checkpoint(file, delta) {
    // Compare the actual bytes *after Pi exits* with the verified prefix plus the
    // exact new entries Pi reported. Never synthesize, edit, or repair a session.
    const hash = await scan(sessionDir, file, chunk => {
      if (previous) return;
      const line = chunk.subarray(0, chunk.indexOf(10) + 1);
      const h = JSON.parse(line.toString());
      if (h.type !== 'session' || h.version !== 3 || h.id !== key || h.cwd !== '/work' || h.parentSession)
        throw Error('unexpected Pi header');
      expected = createHash('sha256').update(line);
    });
    for (const entry of delta.entries) expected.update(JSON.stringify(entry) + '\n');
    const sha = hash.digest('hex');
    if (sha !== expected.digest('hex')) throw Error('RPC and disk disagree');
    await syncDir(sessionDir);
    return { file, leaf: delta.leafId, sha };
  } };
}
