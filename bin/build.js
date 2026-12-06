import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const folders = ['bin', 'console', 'gateway', 'journal', 'programme', 'protocol'];
const base = fileURLToPath(new URL('../', import.meta.url));
for (const folder of folders) {
  const path = resolve(base, folder);
  const entries = readdirSync(path, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.js'));
  for (const entry of entries) {
    const checked = spawnSync(process.execPath, ['--check', resolve(path, entry.name)], { stdio: 'inherit' });
    if (checked.error) throw checked.error;
    if (checked.status !== 0) process.exit(checked.status ?? 1);
  }
}
