'use strict';

/**
 * Packages ReChrome as a standalone Windows executable.
 *
 * An Electron app is just the Electron runtime with `resources/app` next to it,
 * so this copies the installed runtime, renames electron.exe to ReChrome.exe and
 * drops the browser's source in as the app payload. No extra build tooling.
 *
 *   npm run build      -> dist/ReChrome-win32-x64/ReChrome.exe
 */

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const APP_NAME = 'ReChrome';
const OUT_DIR = path.join(root, 'dist', `${APP_NAME}-win32-x64`);
const runtimeDir = path.join(root, 'node_modules', 'electron', 'dist');
const runtimeExe = path.join(runtimeDir, process.platform === 'win32' ? 'electron.exe' : 'electron');

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

if (!fs.existsSync(runtimeExe)) {
  fail('Electron runtime not found. Run "npm install" first.');
}

console.log(`Packaging ${APP_NAME}...`);

// Retry: Windows can keep a handle on files of a still-running build.
fs.rmSync(OUT_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.cpSync(runtimeDir, OUT_DIR, { recursive: true });

// The runtime binary becomes our executable.
const exeTarget = path.join(OUT_DIR, `${APP_NAME}.exe`);
fs.renameSync(path.join(OUT_DIR, path.basename(runtimeExe)), exeTarget);

// Electron's built-in placeholder app is not needed.
fs.rmSync(path.join(OUT_DIR, 'resources', 'default_app.asar'), { force: true });

// App payload.
const appDir = path.join(OUT_DIR, 'resources', 'app');
fs.mkdirSync(appDir, { recursive: true });
fs.cpSync(path.join(root, 'src'), path.join(appDir, 'src'), { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  `${JSON.stringify(
    {
      name: pkg.name,
      productName: pkg.productName,
      version: pkg.version,
      description: pkg.description,
      main: pkg.main,
      license: pkg.license,
    },
    null,
    2
  )}\n`,
  'utf8'
);

const walk = (dir) => {
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    bytes += entry.isDirectory() ? walk(full) : fs.statSync(full).size;
  }
  return bytes;
};

console.log(`  executable : ${path.relative(root, exeTarget)}`);
console.log(`  app files  : src/ -> resources/app/src`);
console.log(`  size       : ${Math.round(walk(OUT_DIR) / 1024 / 1024)} MB`);
console.log('\nDone. Double-click ReChrome.exe or run it from the command line.');
