import { access, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const launcher = resolve('.local/developer.html');
await access(launcher);
if (((await stat(launcher)).mode & 0o077) !== 0)
  throw new Error(
    'Restart the app to repair the private developer launcher permissions.',
  );
const command =
  process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'explorer.exe'
      : 'xdg-open';
const child = spawn(command, [launcher], { stdio: 'ignore' });
child.on('error', () => {
  console.error('Open .local/developer.html in your browser on this computer.');
  process.exitCode = 1;
});
