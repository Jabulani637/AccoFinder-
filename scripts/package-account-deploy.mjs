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

/**
 * Zip it with whatever the machine has: Compress-Archive here, Info-ZIP on a Linux CI
 * runner (the same artifact is built in both places, so the packer must not be Windows-only).
 */
const archived = process.platform === 'win32'
  ? spawnSync('powershell.exe', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${join(outDir, '*')}' -DestinationPath '${zipPath}' -Force`,
  ], { stdio: 'inherit' })
  : spawnSync('zip', ['-qr', zipPath, '.'], { cwd: outDir, stdio: 'inherit' });
if (archived.status !== 0) {
  throw new Error(`${process.platform === 'win32' ? 'Compress-Archive' : 'zip'} exited ${archived.status}`);
}

console.log(`artifact: ${count(outDir)} files -> ${zipPath}`);
console.log(`zip size: ${statSync(zipPath).size} bytes`);
