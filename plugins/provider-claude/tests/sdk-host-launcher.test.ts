import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateExecutablePath } from "../sdk-host/environment.mjs";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "domios launcher ")));
const bin = path.join(root, "bin");
const write = (file: string, text = "") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const launcher = path.join(bin, "claude.cmd");
const resolve = (...lines: string[]) => {
  write(launcher, ["@ECHO off", ...lines].join("\r\n"));
  return validateExecutablePath(launcher, fs, "win32", "22.24.0");
};

try {
  const script = write(path.join(bin, "node_modules", "pkg", "cli.js"));
  const native = write(path.join(bin, "node_modules", "pkg", "claude.exe"));
  const outside = write(path.join(root, "other", "claude.exe"));
  write(path.join(bin, "cmd.exe"));
  write(path.join(bin, "node.exe"));

  for (const [line, target] of [
    ['"%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*', script],
    ['"%~dp0node_modules\\pkg\\claude.exe" %*', native],
    ['"%dp0%/node_modules/pkg/cli.js" %*', script],
    ['"%~dp0\\node.exe" "%~dp0\\node_modules\\pkg\\cli.js" %*', script],
  ]) {
    const result = resolve(line);
    assert.equal(result.ok, true, line);
    assert.equal(result.path, target, line);
  }

  for (const line of [
    '"%~dp0\\..\\other\\claude.exe" %*',
    '"%~dp0node_modules\\..\\..\\other\\claude.exe" %*',
    '"%~dp0\\cmd.exe" %*',
    '"%~dp0\\node_modules" %*',
    `"${outside}" %*`,
    "volta run %~n0 %*",
    '"%~dp0\\node_modules\\pkg\\claude.exe" x -- claude %*',
  ]) {
    const result = resolve(line);
    assert.equal(result.ok, false, line);
    assert.match(result.reason ?? "", /claude\.cmd/);
  }

  // Such a launcher worked on a Node.js that starts .cmd files itself, so it must go on working there.
  resolve("volta run %~n0 %*");
  for (const [version, starts] of [
    ["18.14.0", true], ["18.20.1", true], ["18.20.2", false], ["19.9.0", true], ["20.12.1", true],
    ["20.12.2", false], ["21.7.2", true], ["21.7.3", false], ["22.0.0", false], ["24.1.0", false],
  ] as const) {
    const result = validateExecutablePath(launcher, fs, "win32", version);
    assert.equal(result.ok, starts, version);
    if (starts) assert.equal(result.path, launcher, version);
  }

  for (const comment of ["REM", "@rem", "  ::", "@::"]) {
    const result = resolve(`${comment} "%~dp0\\node_modules\\pkg\\claude.exe"`, '"%~dp0\\node_modules\\pkg\\cli.js" %*');
    assert.equal(result.path, script, `${comment} is a comment`);
  }

  // A folder link that leads out of the launcher's folder is not followed.
  fs.symlinkSync(path.dirname(outside), path.join(bin, "linked"), "junction");
  assert.equal(resolve('"%~dp0\\linked\\claude.exe" %*').ok, false);
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log("sdk-host-launcher.test.ts: all assertions passed");
