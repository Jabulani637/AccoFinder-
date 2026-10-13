'use strict';

/**
 * Installs the app's native icon assets into the projects `expo prebuild` generates.
 *
 * Nothing here is edited by hand afterwards: Continuous Native Generation deletes `android/`
 * and `ios/` on the next prebuild, so the only durable place for native resources is a plugin.
 * The sources are the copies `tools/build-app-assets.js` puts under `apps/mobile/assets/` from
 * `shared/`, which keeps the handoff's sprite and tokens the single source of truth.
 *
 * Android gets `res/drawable/ic_*.xml` (31 tintable vectors) and the palette/spacing in
 * `res/values`. The handoff's `type_styles.xml` is deliberately not installed: its parent is
 * `TextAppearance.Material3.BodyLarge`, and a prebuilt React Native app themes itself with
 * `Theme.AppCompat.DayNight.NoActionBar`, so an unresolved parent would fail the whole resource
 * link — shipping it would break the build to provide styles nothing reads yet.
 *
 * iOS imagesets are merged into the `Images.xcassets` catalog prebuild already generates and
 * already references, so no project-file surgery is needed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const SKIP_FILES = new Set(['type_styles.xml']);

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/**
 * Android resource files are additive, and Expo's own icon and splash mods write `colors.xml`
 * too. Entries are merged into an existing file rather than replacing it so the result does not
 * depend on which mod runs first.
 */
function mergeResources(src, dest) {
  if (!fs.existsSync(dest)) {
    copyFile(src, dest);
    return 'copied';
  }
  const body = (file) => {
    const text = fs.readFileSync(file, 'utf8');
    const inner = text.match(/<resources\b[^>]*>([\s\S]*)<\/resources>/);
    return { text, entries: inner ? inner[1] : '' };
  };
  const from = body(src);
  const into = body(dest);
  const existing = new Set([...into.entries.matchAll(/<(\w+)\s+name="([^"]+)"/g)].map((m) => `${m[1]}:${m[2]}`));
  const additions = [...from.entries.matchAll(/<(color|dimen|string|bool|integer)\s+name="([^"]+)"[^>]*>[\s\S]*?<\/\1>/g)]
    .filter((m) => !existing.has(`${m[1]}:${m[2]}`))
    .map((m) => `  ${m[0].trim()}`);
  if (!additions.length) return 'unchanged';
  const next = into.text.replace(/<\/resources>/, `${additions.join('\n')}\n</resources>`);
  fs.writeFileSync(dest, next);
  return `merged ${additions.length}`;
}

function eachFile(from, handle) {
  if (!fs.existsSync(from)) {
    throw new Error(`${from} is missing. Run "node tools/build-app-assets.js" before prebuild.`);
  }
  let count = 0;
  const stack = [from];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const src = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(src);
      else if (handle(src, path.relative(from, src))) count += 1;
    }
  }
  return count;
}

function installAndroidResources(projectRoot) {
  const assets = path.join(projectRoot, 'assets', 'icons', 'android');
  const res = path.join(projectRoot, 'android', 'app', 'src', 'main', 'res');
  const drawables = eachFile(path.join(assets, 'drawable'), (src, rel) => {
    if (SKIP_FILES.has(rel)) return false;
    copyFile(src, path.join(res, 'drawable', rel));
    return true;
  });
  let values = 0;
  for (const [dir, dest] of [
    [path.join(assets, 'values'), path.join(res, 'values')],
    [path.join(assets, 'values-night'), path.join(res, 'values-night')],
  ]) {
    values += eachFile(dir, (src, rel) => {
      if (SKIP_FILES.has(path.basename(rel))) return false;
      mergeResources(src, path.join(dest, rel));
      return true;
    });
  }
  return { drawables, values };
}

function installIosImagesets(projectRoot) {
  const from = path.join(projectRoot, 'assets', 'icons', 'ios', 'Icons.xcassets');
  const ios = path.join(projectRoot, 'ios');
  if (!fs.existsSync(ios)) throw new Error(`${ios} does not exist — prebuild has not generated the iOS project.`);
  // prebuild names the app folder after the display name, so find the catalog it made.
  const catalog = fs.readdirSync(ios)
    .map((entry) => path.join(ios, entry, 'Images.xcassets'))
    .find((candidate) => fs.existsSync(candidate));
  if (!catalog) throw new Error('No Images.xcassets under ios/. Expected prebuild to generate one.');
  let added = 0;
  const skipped = eachFile(from, (src, rel) => {
    if (rel === 'Contents.json') return false; // the catalog's own root manifest stays as prebuild wrote it
    copyFile(src, path.join(catalog, rel));
    added += 1;
    return true;
  });
  return { added, skipped: skipped - added, catalog: path.relative(projectRoot, catalog) };
}

module.exports = function withNativeIconAssets(config) {
  const android = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const { drawables, values } = installAndroidResources(cfg.modRequest.projectRoot);
      console.log(`  › AccoFinder native icons: ${drawables} drawables, ${values} value resources`);
      return cfg;
    },
  ]);

  return withDangerousMod(android, [
    'ios',
    async (cfg) => {
      const { added, catalog } = installIosImagesets(cfg.modRequest.projectRoot);
      console.log(`  › AccoFinder native icons: ${added} imageset files merged into ${catalog}`);
      return cfg;
    },
  ]);
};

module.exports.installAndroidResources = installAndroidResources;
module.exports.installIosImagesets = installIosImagesets;
