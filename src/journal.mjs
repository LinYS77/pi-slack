import { constants as F } from 'node:fs';
import { mkdir, lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';

export const hash = text => createHash('sha256').update(text).digest('hex');
export async function syncDir(dir) {
  const d = await open(dir, F.O_DIRECTORY | F.O_NOFOLLOW);
  try { await d.sync(); } finally { await d.close(); }
}

// The flock belongs to the open file description, not to the short-lived flock command.
export async function journal(dir, fresh, profile, replay, fault) {
  if (fresh) {
    if (join(await realpath(dirname(dir)), basename(dir)) !== dir) throw Error('non-canonical state path');
    await mkdir(dir, { mode: 0o700 }); // EEXIST must never become recovery
  }
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077 || await realpath(dir) !== dir)
    throw Error('state directory must be private, owned and canonical');
  const flags = F.O_RDWR | F.O_NOFOLLOW | (fresh ? F.O_CREAT | F.O_EXCL : 0);
  const lockPath = join(dir, 'lock'), path = join(dir, 'journal');
  const lease = await open(lockPath, flags, 0o600);
  let file, chain = '', tail = Promise.resolve(), length = 0n;
  // An open fd survives rename/unlink. Never ACK through detached files.
  async function checkPaths(loading = false) {
    for (const [name, handle] of [[path, file], [lockPath, lease]]) {
      const [actual, held] = await Promise.all([lstat(name, { bigint: true }), handle.stat({ bigint: true })]);
      if (actual.ino !== held.ino || actual.dev !== held.dev || !held.isFile() || held.nlink !== 1n ||
          held.uid !== BigInt(st.uid) || held.mode & 0o077n) throw Error('unsafe or replaced state file');
      if (!loading && handle === file && held.size !== length) throw Error('journal length changed');
    }
  }
  async function close() {
    try { await tail; } finally {
      try { await file?.close(); } finally { await lease.close(); }
    }
  }
  // A hash chain alone cannot detect losing a complete suffix. Reuse the
  // locked file for the last acknowledged digest. It may lag, never lead.
  async function seal(digest, visible) {
    await file.sync();
    if (digest !== visible && (await lease.write(digest, 0, 'ascii')).bytesWritten !== 64) throw Error('short seal write');
    await lease.sync();
    await checkPaths();
    chain = digest;
  }
  function ordered(action) {
    tail = tail.then(action);
    tail.catch(fault); // latch: no later append or duplicate ACK after a failed check
    return tail;
  }
  function append(record) {
    const data = JSON.stringify(record);
    return ordered(async () => {
      await checkPaths();
      const digest = hash(chain + data);
      const bytes = Buffer.from(digest + ' ' + data + '\n');
      if ((await file.write(bytes)).bytesWritten !== bytes.length) throw Error('short journal write');
      length += BigInt(bytes.length);
      await seal(digest);
    });
  }
  try {
    const lock = spawn('/usr/bin/flock', ['-n', '3'], { cwd: '/', env: {}, stdio: ['ignore','ignore','ignore',lease.fd] });
    if ((await once(lock, 'close'))[0] !== 0) throw Error('state locked');
    file = await open(path, flags | F.O_APPEND, 0o600);
    await checkPaths(!fresh);
    const header = ['pi-rpc/1', profile];
    if (fresh) {
      await append(header);
    } else {
      const sealed = await lease.readFile('latin1'); // Node's 'ascii' decoder drops the high bit
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      let pending = '', previous;
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        length += BigInt(chunk.length);
        const lines = decoder.decode(chunk, { stream: true }).split('\n');
        lines[0] = pending + lines[0];
        pending = lines.pop();
        for (const line of lines) {
          const data = line.slice(65), digest = hash(chain + data);
          if (!line.startsWith(digest + ' ')) throw Error('journal integrity failure');
          if (chain) replay(JSON.parse(data));
          else if (data !== JSON.stringify(header)) throw Error('journal header mismatch');
          previous = chain;
          chain = digest;
        }
      }
      decoder.decode(); // reject a partial final code point, even after a complete LF
      if (!chain || pending) throw Error('missing or torn journal');
      // Each append waits for the preceding seal. Only one record can be in flight.
      if (!sealed || (sealed !== chain && sealed !== previous)) throw Error('invalid seal or truncated journal');
      // A prior sync may have failed even when both writes are visible.
      await seal(chain, sealed);
    }
    await syncDir(dir);
    await syncDir(dirname(dir));
    return { append, check: () => ordered(() => checkPaths()), close, fd: lease.fd };
  } catch (e) { await close().catch(() => {}); throw e; }
}
