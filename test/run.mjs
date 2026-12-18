// One isolation boundary for every test mode. No fallback to the host network or HOME.
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, statfsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pkg } from '../src/rpc.mjs';

const args = process.argv.slice(2), root = dirname(import.meta.dirname);
const modes = args.filter(a => a !== '--nfs' && !a.startsWith('--test-name-pattern='));
const mode = modes[0], patterns = args.filter(a => a.startsWith('--test-name-pattern='));
if (modes.length > 1 || (mode !== undefined && (!['--native','--demo','--drill'].includes(mode) || patterns.length)))
  throw Error('usage: node test/run.mjs [--native|--demo|--drill|--test-name-pattern=...] [--nfs]');
const nfs = args.includes('--nfs');
if (nfs && statfsSync(root).type !== 0x6969) throw Error('--nfs requires a checkout on NFS');
const scratch = nfs && mkdtempSync(join(root, '.pi-slack-test-'));
try {
  const result = spawnSync('/usr/bin/bwrap', [
    '--unshare-all', '--new-session', '--die-with-parent',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/bin', '/bin', '--ro-bind', process.execPath, '/node/bin/node',
    '--ro-bind', pkg, '/node/lib/node_modules/@earendil-works/pi-coding-agent',
    ...['src','test','examples'].flatMap(dir => ['--ro-bind', join(root, dir), `/source/${dir}`]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home',
    ...(scratch ? ['--bind', scratch, '/lab'] : ['--tmpfs', '/lab']),
    ...(mode === '--drill' ? ['--ro-bind', execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim(), '/tmux'] : []),
    '--chdir', '/source', '/node/bin/node',
    ...(mode ? [`test/${mode.slice(2)}.mjs`] : ['--test', '--test-concurrency=1', '--test-timeout=60000', ...patterns, 'test/*.test.mjs']),
  ], { stdio: ['ignore', 'inherit', 'inherit'],
    env: { PATH: '/node/bin:/usr/bin:/bin', HOME: '/home', LANG: 'C.UTF-8', PI_OFFLINE: '1' } });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (scratch) {
    // A recursive rmSync returned success with a partial fixture still present on NFS.
    await rm(scratch, { recursive: true, maxRetries: 4 });
    if (lstatSync(scratch, { throwIfNoEntry: false })) throw Error('test state was not removed');
  }
}
