import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CliError,
  PACKAGE_NAME,
  VERSION,
  commandFor,
  invokeDsh,
  parseArgs,
  pluginArgs,
  resolveDsh,
  runCli,
} from "../lib/cli.js";

test("CLI 默认安装 desktop profile，其他参数解析正确", () => {
  assert.deepEqual(parseArgs([]), {
    action: "install",
    profile: "desktop",
    dsh: null,
    dryRun: false,
  });
  assert.deepEqual(parseArgs(["install", "--profile", "work", "--dry-run"]), {
    action: "install",
    profile: "work",
    dsh: null,
    dryRun: true,
  });
  assert.deepEqual(parseArgs(["remove", "--profile=test_1", "--dsh=C:\\dsh.cmd"]), {
    action: "uninstall",
    profile: "test_1",
    dsh: "C:\\dsh.cmd",
    dryRun: false,
  });
  assert.equal(parseArgs(["--help"]).action, "help");
  assert.equal(parseArgs(["version"]).action, "version");
});

test("CLI 拒绝未知参数和可能注入命令的 profile", () => {
  assert.throws(() => parseArgs(["--unknown"]), CliError);
  assert.throws(() => parseArgs(["cleanup"]), CliError);
  assert.throws(() => parseArgs(["--profile", "desktop & calc"]), CliError);
  assert.throws(() => parseArgs(["--profile", ""]), CliError);
  assert.throws(() => parseArgs(["install", "uninstall"]), CliError);
  assert.throws(() => parseArgs(["--dsh"]), CliError);
});

test("CLI 生成固定的 DSH 插件安装/卸载命令", () => {
  assert.deepEqual(pluginArgs("install", "desktop"), [
    "plugin",
    "--profile",
    "desktop",
    "add",
    `${PACKAGE_NAME}@${VERSION}`,
  ]);
  assert.deepEqual(pluginArgs("uninstall", "desktop"), [
    "plugin",
    "--profile",
    "desktop",
    "remove",
    PACKAGE_NAME,
  ]);
});

test("CLI 优先采用 --dsh / DSH_CLI 的合法路径", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, process.platform === "win32" ? "dsh.cmd" : "dsh");
  fs.writeFileSync(cli, "fixture");

  assert.equal(resolveDsh({ explicit: cli, env: {} }), cli);
  assert.equal(resolveDsh({ env: { DSH_CLI: cli } }), cli);
  assert.throws(() => resolveDsh({ explicit: path.join(root, "missing") }), CliError);
});

test("CLI 可沿 PATH 和 PATHEXT 发现 dsh", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = process.platform === "win32" ? "dsh.CMD" : "dsh";
  const cli = path.join(root, filename);
  fs.writeFileSync(cli, "fixture");
  if (process.platform !== "win32") fs.chmodSync(cli, 0o755);
  const env = { PATH: root, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  assert.equal(resolveDsh({ env }), path.join(root, process.platform === "win32" ? "dsh.cmd" : "dsh"));
});

test("Windows 的 .cmd 经 shell 调用，POSIX 直接执行", () => {
  const args = ["plugin", "--profile", "desktop", "add", `${PACKAGE_NAME}@${VERSION}`];
  const win = commandFor("C:\\Program Files\\DeepSeek Harness\\dsh.cmd", args, {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  });
  assert.deepEqual(win.args, []);
  assert.equal(win.shell, true);
  assert.match(win.command, /^"C:\\Program Files\\DeepSeek Harness\\dsh\.cmd" "plugin" "--profile"/);
  assert.match(win.command, /dsh-session-gardener@\d+\.\d+\.\d+/);

  const posix = commandFor("/usr/local/bin/dsh", args, { platform: "linux", env: {} });
  assert.deepEqual(posix, { command: "/usr/local/bin/dsh", args });
});

test("实际启动假 dsh 时参数被原样转发", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-spawn-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, "argv.txt");
  const args = ["plugin", "--profile", "fixture profile", "add", `${PACKAGE_NAME}@${VERSION}`];
  let cli;
  if (process.platform === "win32") {
    cli = path.join(root, "dsh.cmd");
    fs.writeFileSync(cli, `@echo off\r\n> "${log}" echo %*\r\n`);
  } else {
    cli = path.join(root, "dsh");
    fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" > "${log}"\n`);
    fs.chmodSync(cli, 0o755);
  }
  const status = invokeDsh(cli, args, { stdio: "ignore" });
  assert.equal(status, 0);
  const recorded = fs.readFileSync(log, "utf8");
  assert.match(recorded, /plugin/);
  assert.match(recorded, /--profile/);
  assert.match(recorded, /fixture profile/);
  assert.match(recorded, /dsh-session-gardener@\d+\.\d+\.\d+/);
});

test("runCli --version/--dry-run 不启动 DSH；安装调用官方 plugin add", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-runcli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let out = "";
  let err = "";
  const stdout = { write: (value) => { out += String(value); } };
  const stderr = { write: (value) => { err += String(value); } };
  const cli = path.join(root, process.platform === "win32" ? "dsh.cmd" : "dsh");
  fs.writeFileSync(cli, "fixture");
  if (process.platform !== "win32") fs.chmodSync(cli, 0o755);

  assert.equal(runCli(["--version"], { stdout, stderr }), 0);
  assert.match(out, /dsh-session-gardener \d+\.\d+\.\d+/);

  out = "";
  assert.equal(runCli(["--dry-run", "--profile", "work"], { stdout, stderr }), 0);
  assert.match(out, /^dsh plugin --profile work add dsh-session-gardener@\d+\.\d+\.\d+/);

  let called = null;
  assert.equal(
    runCli(["--profile", "work", "--dsh", cli], {
      stdout,
      stderr,
      spawnSync(command, args) {
        called = { command, args };
        return { status: 0, signal: null };
      },
    }),
    0,
  );
  if (process.platform === "win32") {
    assert.match(called.command, new RegExp(`^"${cli.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
    assert.match(called.command, /"plugin" "--profile" "work" "add" "dsh-session-gardener@\d+\.\d+\.\d+"/);
  } else {
    assert.equal(called.command, cli);
    assert.deepEqual(called.args, ["plugin", "--profile", "work", "add", `${PACKAGE_NAME}@${VERSION}`]);
  }

  assert.equal(runCli(["--dry-run", "--profile", "bad name"], { stdout, stderr }), 2);
  assert.match(err, /profile 名称/);
});
