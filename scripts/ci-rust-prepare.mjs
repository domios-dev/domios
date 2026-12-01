// Caller: CI tests-rust.yml
import fs from 'node:fs';
import path from 'node:path';

const bundles = ['src-tauri/bundled-cli'];
const CORE_APP_STUB_MARKER = '<!-- ci-rust-prepare-core-app-stub -->';

function coreAppDirs() {
  if (!fs.existsSync('apps')) return [];
  return fs
    .readdirSync('apps', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join('apps', entry.name, 'domios-app.json')))
    .map((entry) => path.join('apps', entry.name));
}

if (process.argv[2] !== 'cleanup' && process.platform === 'win32') {
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0');
  if (!fs.existsSync(path.join(powershell, 'powershell.exe'))) throw new Error('Windows PowerShell missing');
  fs.appendFileSync(process.env.GITHUB_PATH, powershell + '\n');
}
if (process.argv[2] === 'cleanup') {
  for (const directory of bundles) {
    if (!fs.existsSync(directory)) continue;
    for (const file of fs.readdirSync(directory)) {
      const target = path.join(directory, file);
      if (fs.statSync(target).isFile() && fs.statSync(target).size === 0) fs.unlinkSync(target);
    }
  }
  for (const appDir of coreAppDirs()) {
    const distDir = path.join(appDir, 'dist');
    const index = path.join(distDir, 'index.html');
    if (fs.existsSync(index) && fs.readFileSync(index, 'utf8').includes(CORE_APP_STUB_MARKER)) {
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  }
} else {
  fs.mkdirSync('dist', { recursive: true });
  fs.mkdirSync(bundles[0], { recursive: true });
  if (!fs.readdirSync(bundles[0]).length) fs.writeFileSync(path.join(bundles[0], process.platform === 'win32' ? 'codeterm.exe' : 'codeterm'), '');
  for (const appDir of coreAppDirs()) {
    const distDir = path.join(appDir, 'dist');
    const index = path.join(distDir, 'index.html');
    if (!fs.existsSync(index)) {
      fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
      fs.writeFileSync(index, `<!doctype html><html><head>${CORE_APP_STUB_MARKER}</head><body><div id="root"></div><script type="module" src="./assets/ci-stub.js"></script></body></html>\n`);
      fs.writeFileSync(path.join(distDir, 'assets', 'ci-stub.js'), '// ci-rust-prepare compile fixture\n');
    }
  }
}
