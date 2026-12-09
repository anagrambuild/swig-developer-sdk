import { spawnSync } from 'node:child_process';
import { delimiter, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
if (!['setup', 'build', 'start', 'admin'].includes(command))
  throw new Error(
    'Use npm run setup, npm run build, npm start, or npm run admin.',
  );
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this command through npm.');
process.chdir(fileURLToPath(new URL('../', import.meta.url)));

function run(executable, arguments_) {
  const result = spawnSync(executable, arguments_, {
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) {
  console.log(
    'Using Node 24.22.1 for the workshop. Your system Node is unchanged.',
  );
  run(process.execPath, [
    npm,
    'exec',
    '--yes',
    '--package=node@24.22.1',
    '--',
    'node',
    fileURLToPath(import.meta.url),
    command,
    ...args,
  ]);
  process.exit(0);
}

if (command === 'setup') {
  run(process.execPath, [npm, 'ci', '--no-audit', '--no-fund']);
  run(process.execPath, [
    '--import',
    'tsx',
    '--env-file-if-exists=.env.local',
    'scripts/setup.ts',
    ...args,
  ]);
} else if (command === 'build') {
  run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
  run(process.execPath, ['node_modules/vite/bin/vite.js', 'build']);
} else {
  run(process.execPath, [
    '--import',
    'tsx',
    '--env-file-if-exists=.env.local',
    command === 'start' ? 'server.ts' : 'scripts/open-admin.ts',
    ...args,
  ]);
}
