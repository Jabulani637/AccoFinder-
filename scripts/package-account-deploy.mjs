#!/usr/bin/env node
/**
 * Builds the App Service deployment artifact for services/account.
 *
 * Two things the repo layout cannot give Azure directly:
 *   - templates/layout.phtml asks for /static/accofinder.css, and locally that only
 *     resolves because dev-router.php maps /static/* onto ../../shared/ui. The
 *     deployed docroot has no such file, so shared/ui is copied into public/static.
 *   - .env stays out of the artifact. Its values arrive as App Settings, which
 *     Config::get() already prefers over the file.
 */
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const service = join(repo, 'services', 'account');
const outDir = join(repo, 'build', 'accofinder-account');
const zipPath = join(repo, 'build', 'accofinder-account.zip');

const COPIES = ['src', 'templates', 'public', '.htaccess', 'README.md'];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const item of COPIES) {
  cpSync(join(service, item), join(outDir, item), { recursive: true });
}
cpSync(join(repo, 'shared', 'ui'), join(outDir, 'public', 'static'), { recursive: true });

const count = (dir) =>
  readdirSync(dir).reduce((n, e) => {
    const p = join(dir, e);
    return n + (statSync(p).isDirectory() ? count(p) : 1);
  }, 0);

const archived = spawnSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${join(outDir, '*')}' -DestinationPath '${zipPath}' -Force`,
  ],
  { stdio: 'inherit' },
);
if (archived.status !== 0) {
  throw new Error(`Compress-Archive exited ${archived.status}`);
}

const leaked = readdirSync(outDir).filter((f) => f === '.env');
console.log(`artifact: ${count(outDir)} files -> ${zipPath}`);
console.log(`zip size: ${statSync(zipPath).size} bytes`);
console.log(`.env in artifact: ${leaked.length ? 'YES — BUG' : 'no'}`);
