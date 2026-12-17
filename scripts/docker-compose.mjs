import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const commit = git('rev-parse', '--verify', 'HEAD^{commit}');
const changes = git('status', '--porcelain', '--untracked-files=normal');
const revision = changes ? `${commit}-dirty` : commit;

const result = spawnSync('docker', ['compose', ...process.argv.slice(2)], {
  cwd: root,
  env: { ...process.env, SHICAO_GIT_REVISION: revision },
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
