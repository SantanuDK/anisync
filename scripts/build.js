// AniSync - Build the Chrome Web Store package
//
// Copies the extension (manifest, background, content, popup, icons, data) into
// dist/chrome-store/ together with your git-ignored background/private-config.js
// (MAL Client ID), and zips it as dist/anisync-chrome-store-<version>.zip, ready to
// upload to the Chrome Web Store.
//
// Usage: node scripts/build.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'chrome-store');
const INCLUDE = ['manifest.json', 'background', 'content', 'popup', 'icons', 'data'];
const EXCLUDE = ['background/private-config.example.js'];

const PRIVATE_CONFIG_FILE = path.join(ROOT, 'background/private-config.js');
if (!fs.existsSync(PRIVATE_CONFIG_FILE)) {
  console.error('Missing background/private-config.js: copy background/private-config.example.js and fill in your MAL Client ID.');
  process.exit(1);
}
// Read the config the way the extension does (a plain script defining a global)
const sandbox = {};
vm.runInNewContext(`${fs.readFileSync(PRIVATE_CONFIG_FILE, 'utf8')}\nthis.result = ANISYNC_PRIVATE;`, sandbox);
if (!sandbox.result?.malClientId || sandbox.result.malClientId === 'YOUR_MAL_CLIENT_ID') {
  console.error('background/private-config.js has no MAL Client ID yet.');
  process.exit(1);
}

function copy(src, dest) {
  if (fs.statSync(src).isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copy(path.join(src, entry), path.join(dest, entry));
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function zipDir(outDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  // Prefer Windows' bsdtar (supports zip); Git Bash's GNU tar does not.
  const winTar = process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const tar = winTar && fs.existsSync(winTar) ? winTar : 'tar';
  try {
    const entries = fs.readdirSync(outDir); // manifest.json at the zip root, not in a subfolder
    execFileSync(tar, ['-a', '-c', '-f', zipPath, '-C', outDir, ...entries], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

console.log('Building AniSync...');
fs.rmSync(OUT, { recursive: true, force: true });
for (const item of INCLUDE) copy(path.join(ROOT, item), path.join(OUT, item));
for (const rel of EXCLUDE) fs.rmSync(path.join(OUT, rel), { force: true });

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const zipPath = path.join(DIST, `anisync-chrome-store-${version}.zip`);
const zipped = zipDir(OUT, zipPath);
console.log(`  chrome-store: ${path.relative(ROOT, OUT)}` +
  (zipped ? `  ->  ${path.relative(ROOT, zipPath)}` : '  (zip it manually; tar not available)'));
console.log('Done.');
