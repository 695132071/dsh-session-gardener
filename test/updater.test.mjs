/**
 * 自更新测试：不访问真实 GitHub，不接触真实 profile。
 * 用假 fetch 固定 release/main/归档字节，用假 pluginManager 记录并控制
 * removeBundle / installBundle 的每一步；验证校验先于卸载、失败必回滚。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import {
  PACKAGE_NAME,
  GardenerUpdateError,
  artifactUrl,
  checkForUpdate,
  compareVersions,
  createUpdateService,
  parseVersion,
  releaseAssetUrl,
  releaseChecksumsUrl,
  validateDownloadedArchive,
} from "../lib/updater.js";

const SHA_A = "a".repeat(40);
const REPOSITORY_URL = "git+https://github.com/695132071/dsh-session-gardener.git";
const RELEASE_VERSION = "0.5.0";
const RELEASE_TAG = "v0.5.0";
const RELEASE_ASSET = `${PACKAGE_NAME}-${RELEASE_VERSION}.tgz`;
const REMOTE = {
  version: "0.4.1",
  sha: SHA_A,
  message: "feat: add plugin self-update\n\nmore detail that is not shown in the banner",
  date: "2026-12-31T09:00:00Z",
};
const MAIN_TARGET = Object.freeze({ version: "0.4.1", channel: "main", sha: SHA_A, sha256: null });

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function tarHeader(name, size, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

function tarGz(entries) {
  const chunks = [];
  for (const [name, value] of Object.entries(entries)) {
    const isDirectory = name.endsWith("/");
    const data = isDirectory ? Buffer.alloc(0) : Buffer.from(value);
    chunks.push(tarHeader(name, data.length, isDirectory ? "5" : "0"));
    if (data.length > 0) {
      chunks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding > 0) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function makeArchive({
  root = "package",
  version = RELEASE_VERSION,
  name = PACKAGE_NAME,
  repository = REPOSITORY_URL,
  extra = {},
} = {}) {
  const manifest = {
    name,
    version,
    main: "lib/index.js",
    repository: { type: "git", url: repository },
    dsh: { bundle: { patch: "./cordis.patch.yml" } },
  };
  return tarGz({
    [`${root}/package.json`]: JSON.stringify(manifest),
    [`${root}/lib/index.js`]: "export {};\n",
    [`${root}/cordis.patch.yml`]: "[]\n",
    ...extra,
  });
}

const RELEASE_ARCHIVE = makeArchive();
const RELEASE_SHA = sha256(RELEASE_ARCHIVE);

function releaseFixture({ digest = true, assetUrl, sums = true, body = "正式版发布说明\n\n更多内容" } = {}) {
  const assets = [{
    name: RELEASE_ASSET,
    browser_download_url: assetUrl ?? releaseAssetUrl(RELEASE_TAG, RELEASE_ASSET),
    size: RELEASE_ARCHIVE.length,
    ...(digest ? { digest: `sha256:${RELEASE_SHA}` } : {}),
  }];
  if (sums) {
    assets.push({
      name: "SHA256SUMS.txt",
      browser_download_url: releaseChecksumsUrl(RELEASE_TAG),
      size: 100,
    });
  }
  return {
    tag_name: RELEASE_TAG,
    name: `v${RELEASE_VERSION}`,
    draft: false,
    prerelease: false,
    body,
    published_at: "2027-01-02T03:04:05Z",
    html_url: `https://github.com/695132071/dsh-session-gardener/releases/tag/${RELEASE_TAG}`,
    assets,
  };
}

function jsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof value === "string" ? value : JSON.stringify(value);
    },
  };
}

function binaryResponse(value, status = 200) {
  const bytes = Buffer.from(value);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-length" ? String(bytes.length) : null) },
    async arrayBuffer() {
      return bytes;
    },
  };
}

function remoteFetch(overrides = {}, calls = []) {
  const remote = { ...REMOTE, ...overrides };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === "https://api.github.com/repos/695132071/dsh-session-gardener/releases?per_page=20") {
      return jsonResponse(remote.releases ?? []);
    }
    if (url === "https://api.github.com/repos/695132071/dsh-session-gardener/commits/main") {
      return jsonResponse({
        sha: remote.sha,
        html_url: `https://github.com/695132071/dsh-session-gardener/commit/${remote.sha}`,
        commit: { message: remote.message, committer: { date: remote.date } },
      });
    }
    if (url === `https://api.github.com/repos/695132071/dsh-session-gardener/contents/package.json?ref=${remote.sha}`) {
      return jsonResponse({
        name: remote.name || PACKAGE_NAME,
        version: remote.packageVersion || remote.version,
        dsh: Object.prototype.hasOwnProperty.call(overrides, "dsh")
          ? remote.dsh
          : { bundle: { patch: "./cordis.patch.yml" } },
      });
    }
    if (url === artifactUrl(remote.sha)) {
      return binaryResponse(remote.archive ?? makeArchive({
        root: `${PACKAGE_NAME}-${remote.sha}`,
        version: remote.packageVersion || remote.version,
      }));
    }
    if (url === releaseAssetUrl(RELEASE_TAG, RELEASE_ASSET)) {
      return binaryResponse(remote.releaseArchive ?? RELEASE_ARCHIVE);
    }
    if (url === releaseChecksumsUrl(RELEASE_TAG)) {
      return jsonResponse(remote.sumsText ?? `${RELEASE_SHA}  ${RELEASE_ASSET}\nother.tgz\n`);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return fetchImpl;
}

function makeEnv(t, version = "0.4.0") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-update-"));
  const home = path.join(root, "home");
  const installedDir = path.join(root, "installed");
  fs.mkdirSync(path.join(installedDir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(installedDir, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version }));
  fs.writeFileSync(path.join(installedDir, "lib", "sentinel.txt"), `installed-${version}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, installedDir };
}

function fakeManager(onRemove, onInstall) {
  const calls = [];
  return {
    calls,
    async removeBundle(spec) {
      calls.push({ op: "remove", spec });
      if (onRemove) return onRemove(spec, calls);
      return { changed: true, application: "applied", stage: "remove", target: spec };
    },
    async installBundle(spec, options) {
      calls.push({ op: "install", spec, options });
      if (onInstall) return onInstall(spec, options, calls);
      return {
        changed: true,
        application: "applied",
        stage: "install",
        target: spec,
        version: options?.expected?.version,
        enabled: true,
      };
    },
  };
}

function serviceFor(env, manager, fetchImpl, extra = {}) {
  return createUpdateService({
    home: env.home,
    installedDir: env.installedDir,
    currentVersion: "0.4.0",
    manager,
    hmrAvailable: true,
    fetchImpl,
    ...extra,
  });
}

async function terminalStatus(service, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await service.status();
    if (status.status !== "running") return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for update job");
}

function readPersistedStatus(home) {
  return JSON.parse(fs.readFileSync(path.join(home, PACKAGE_NAME, "updates", "status.json"), "utf8"));
}

test("semver：正式版高于预发布，预发布按 semver 标识符比较", () => {
  assert.deepEqual(parseVersion("0.4.0-rc.2"), {
    major: 0, minor: 4, patch: 0, prerelease: ["rc", "2"],
  });
  assert.equal(parseVersion("not-a-version"), null);
  assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("0.4.0-rc.2", "0.4.0"), -1);
  assert.equal(compareVersions("0.4.0", "0.4.0-rc.2"), 1);
  assert.equal(compareVersions("0.4.0-rc.10", "0.4.0-rc.2"), 1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.11"), -1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0-beta.2"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.1"), -1);
  assert.equal(compareVersions("1.10.0", "1.2.9"), 1);
  assert.equal(compareVersions("bad", "1.0.0"), null);
});

test("检查更新：按 main 的固定 commit 读取 package.json，只提示严格更高版本", async () => {
  const fetchCalls = [];
  const fetchImpl = remoteFetch({}, fetchCalls);
  const available = await checkForUpdate({
    currentVersion: "0.4.0",
    fetchImpl,
    now: () => Date.parse("2026-12-31T10:00:00Z"),
  });
  assert.equal(available.status, "available");
  assert.equal(available.channel, "main");
  assert.equal(available.sha256, null);
  assert.equal(available.currentVersion, "0.4.0");
  assert.equal(available.latestVersion, "0.4.1");
  assert.equal(available.sha, SHA_A);
  assert.equal(available.notes, "feat: add plugin self-update");
  assert.equal(available.publishedAt, REMOTE.date);
  assert.equal(available.checkedAt, "2026-12-31T10:00:00.000Z");
  assert.equal(available.commitUrl, `https://github.com/695132071/dsh-session-gardener/commit/${SHA_A}`);
  assert.deepEqual(fetchCalls.map((call) => call.url), [
    "https://api.github.com/repos/695132071/dsh-session-gardener/releases?per_page=20",
    "https://api.github.com/repos/695132071/dsh-session-gardener/commits/main",
    `https://api.github.com/repos/695132071/dsh-session-gardener/contents/package.json?ref=${SHA_A}`,
  ]);
  assert.equal(fetchCalls[1].init.headers["x-github-api-version"], "2022-11-28");
  assert.equal(fetchCalls[1].init.redirect, "follow");
  assert.equal(fetchCalls[2].init.headers.accept, "application/vnd.github.raw+json");
  assert.equal(fetchCalls.some((call) => call.url.includes("raw.githubusercontent.com")), false);

  const same = await checkForUpdate({ currentVersion: "0.4.1", fetchImpl });
  assert.equal(same.status, "up-to-date");
  assert.equal(same.latestVersion, "0.4.1");
  const ahead = await checkForUpdate({ currentVersion: "0.5.0", fetchImpl });
  assert.equal(ahead.status, "up-to-date");
});

test("检查更新：远端缺 dsh.bundle、包名不符或版本非法都拒绝继续", async () => {
  const cases = [
    [{ dsh: undefined }],
    [{ name: "someone-else" }],
    [{ packageVersion: "latest" }],
  ];
  for (const [overrides] of cases) {
    await assert.rejects(
      () => checkForUpdate({ currentVersion: "0.4.0", fetchImpl: remoteFetch(overrides) }),
      (error) => error instanceof GardenerUpdateError && error.code === "UPDATE_REMOTE_INVALID",
    );
  }
});

test("检查更新：GitHub 错误、限流提示与无效 SHA 不进入安装流程", async () => {
  const limited = async () => jsonResponse("API rate limit exceeded", 403);
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "0.4.0", fetchImpl: limited }),
    (error) => error.code === "UPDATE_CHECK_FAILED" && /频率限制/.test(error.message),
  );
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "0.4.0", fetchImpl: remoteFetch({ sha: "main" }) }),
    (error) => error.code === "UPDATE_REMOTE_INVALID" && /SHA/.test(error.message),
  );
});

test("main 更新成功：先下载校验源码快照，再备份并安装本地归档", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager();
  const fetchCalls = [];
  const service = serviceFor(env, manager, remoteFetch({}, fetchCalls));

  const started = await service.start(MAIN_TARGET);
  assert.equal(started.status, "running");
  assert.equal(started.from, "0.4.0");
  assert.equal(started.to, "0.4.1");
  assert.equal(started.runningVersion, "0.4.0");

  const terminal = await terminalStatus(service);
  assert.equal(terminal.status, "success");
  assert.equal(terminal.step, "done");
  assert.equal(terminal.rollback, null);
  assert.equal(terminal.restartRequired, false);
  assert.equal(terminal.channel, "main");
  assert.equal(terminal.sha, SHA_A);
  assert.equal(terminal.sha256, null);
  assert.equal(terminal.archiveSha256, sha256(makeArchive({ root: `${PACKAGE_NAME}-${SHA_A}`, version: "0.4.1" })));
  assert.match(terminal.message, /已更新到 v0\.4\.1/);
  assert.equal(manager.calls.length, 2);
  assert.deepEqual(manager.calls.map((call) => call.op), ["remove", "install"]);
  assert.equal(manager.calls[0].spec, PACKAGE_NAME);
  assert.match(manager.calls[1].spec, /^file:.*\.tgz$/);
  const installedArchive = manager.calls[1].spec.slice("file:".length);
  assert.ok(path.resolve(installedArchive).startsWith(path.resolve(env.home, PACKAGE_NAME, "updates", "downloads")));
  assert.ok(fs.existsSync(installedArchive), "交给官方管理器的是已经落盘的校验归档");
  assert.equal(sha256(fs.readFileSync(installedArchive)), terminal.archiveSha256);
  assert.deepEqual(manager.calls[1].options, {
    enabled: true,
    saveExact: true,
    expected: { name: PACKAGE_NAME, version: "0.4.1" },
  });
  assert.deepEqual(fetchCalls.map((call) => call.url), [
    "https://api.github.com/repos/695132071/dsh-session-gardener/releases?per_page=20",
    "https://api.github.com/repos/695132071/dsh-session-gardener/commits/main",
    `https://api.github.com/repos/695132071/dsh-session-gardener/contents/package.json?ref=${SHA_A}`,
    artifactUrl(SHA_A),
  ], "开始更新时必须重新核对远端，再下载同一 commit 的归档");

  assert.ok(fs.existsSync(terminal.backupPath));
  assert.equal(JSON.parse(fs.readFileSync(path.join(terminal.backupPath, "package.json"), "utf8")).version, "0.4.0");
  assert.equal(fs.readFileSync(path.join(terminal.backupPath, "lib", "sentinel.txt"), "utf8"), "installed-0.4.0");
  assert.equal(readPersistedStatus(env.home).status, "success");
  assert.equal(fs.existsSync(path.join(env.home, PACKAGE_NAME, "updates", "backups")), true);

  // 模拟卸载旧版、加载新版后：新后端从同一份共享状态读出结果，并报告当前已在目标版本。
  const reloaded = createUpdateService({
    home: env.home,
    installedDir: env.installedDir,
    currentVersion: "0.4.1",
    manager,
    hmrAvailable: true,
    fetchImpl: remoteFetch(),
  });
  const after = await reloaded.status();
  assert.equal(after.status, "success");
  assert.equal(after.runningVersion, "0.4.1");
  assert.equal(after.runtimeAtTarget, true);
});

test("安装返回失败：自动装回备份的 file: 快照，保留原始错误和备份", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager(undefined, (spec, options) => {
    if (options?.expected?.version === "0.4.1") {
      return {
        changed: false,
        application: "failed",
        stage: "install",
        target: spec,
        error: { code: "install-failed", diagnostic: "pnpm could not fetch tarball" },
      };
    }
    return { changed: true, application: "applied", stage: "install", version: options.expected.version };
  });
  const service = serviceFor(env, manager, remoteFetch());
  await service.start(MAIN_TARGET);
  const terminal = await terminalStatus(service);

  assert.equal(terminal.status, "failed");
  assert.equal(terminal.step, "rollback");
  assert.equal(terminal.rollback, "succeeded");
  assert.match(terminal.error, /pnpm could not fetch tarball/);
  assert.match(terminal.message, /已自动恢复 v0\.4\.0/);
  assert.match(terminal.message, /插件版本未变/);
  assert.deepEqual(manager.calls.map((call) => call.op), ["remove", "install", "install"]);
  const restore = manager.calls[2];
  assert.equal(restore.spec, `file:${terminal.backupPath.replace(/\\/g, "/")}`);
  assert.deepEqual(restore.options, {
    enabled: true,
    expected: { name: PACKAGE_NAME, version: "0.4.0" },
  });
  assert.equal(fs.readFileSync(path.join(terminal.backupPath, "lib", "sentinel.txt"), "utf8"), "installed-0.4.0");
  assert.equal(readPersistedStatus(env.home).rollback, "succeeded");
});

test("安装抛异常：同样回滚；启用阶段失败则先尝试移除残留的新版再装回旧版", async (t) => {
  for (const scenario of ["throw", "enable"]) {
    const env = makeEnv(t);
    let targetAttempts = 0;
    const manager = fakeManager(undefined, (spec, options) => {
      if (options?.expected?.version === "0.4.1") {
        targetAttempts += 1;
        if (scenario === "throw") throw new Error("pnpm crashed while linking");
        return {
          changed: false,
          application: "failed",
          stage: "enable",
          target: spec,
          error: { code: "enable-failed", diagnostic: "client entry did not load" },
        };
      }
      return { changed: true, application: "applied", stage: "install", version: options.expected.version };
    });
    const service = serviceFor(env, manager, remoteFetch());
    await service.start(MAIN_TARGET);
    const terminal = await terminalStatus(service);

    assert.equal(targetAttempts, 1);
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.rollback, "succeeded");
    if (scenario === "throw") {
      assert.match(terminal.error, /pnpm crashed while linking/);
      assert.deepEqual(manager.calls.map((call) => call.op), ["remove", "install", "install"]);
    } else {
      assert.match(terminal.error, /client entry did not load/);
      assert.deepEqual(manager.calls.map((call) => call.op), ["remove", "install", "remove", "install"]);
      assert.equal(manager.calls[2].spec, PACKAGE_NAME);
    }
    assert.equal(manager.calls.at(-1).spec, `file:${terminal.backupPath.replace(/\\/g, "/")}`);
    assert.equal(terminal.restartRequired, false);
  }
});

test("回滚也失败：不谎报恢复成功，status 给出两份诊断与备份位置", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager(undefined, (spec, options) => {
    if (options?.expected?.version === "0.4.1") {
      return {
        changed: false,
        application: "failed",
        stage: "install",
        error: { code: "install-failed", diagnostic: "new version unavailable" },
      };
    }
    throw new Error("restore pnpm install failed");
  });
  const service = serviceFor(env, manager, remoteFetch());
  await service.start(MAIN_TARGET);
  const terminal = await terminalStatus(service);

  assert.equal(terminal.status, "failed");
  assert.equal(terminal.rollback, "failed");
  assert.match(terminal.error, /new version unavailable/);
  assert.match(terminal.error, /restore pnpm install failed/);
  assert.match(terminal.message, /自动恢复失败/);
  assert.ok(terminal.message.includes(terminal.backupPath));
  assert.ok(fs.existsSync(terminal.backupPath));
  assert.equal(readPersistedStatus(env.home).rollback, "failed");
});

test("没有 HMR：不调用受 stop-profile 限制的 removeBundle，安装成功但要求重启", async (t) => {
  const env = makeEnv(t);
  let removed = 0;
  const manager = fakeManager(
    () => {
      removed += 1;
      throw new Error("removeBundle should not run without HMR");
    },
    (spec, options) => ({
      changed: true,
      application: "restart-required",
      stage: "enable",
      target: spec,
      version: options.expected.version,
      restartRequiredReason: "hmr-unavailable",
    }),
  );
  const service = serviceFor(env, manager, remoteFetch(), { hmrAvailable: false });
  await service.start(MAIN_TARGET);
  const terminal = await terminalStatus(service);

  assert.equal(removed, 0);
  assert.equal(terminal.status, "success");
  assert.equal(terminal.restartRequired, true);
  assert.match(terminal.message, /重启 DSH 后生效/);
  assert.deepEqual(manager.calls.map((call) => call.op), ["install"]);
  assert.match(manager.calls[0].spec, /^file:.*\.tgz$/);
  assert.equal(readPersistedStatus(env.home).restartRequired, true);
});

test("开始更新前发现远端版本或 SHA 已变化：不改动插件，也不创建备份", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager();
  const otherSha = "b".repeat(40);
  const changed = serviceFor(env, manager, remoteFetch());
  await changed.start({ ...MAIN_TARGET, sha: otherSha });
  const changedResult = await terminalStatus(changed);
  assert.equal(changedResult.status, "failed");
  assert.equal(changedResult.step, "checking");
  assert.equal(changedResult.rollback, "not-needed");
  assert.match(changedResult.error, /重新检查更新/);
  assert.equal(manager.calls.length, 0);
  assert.equal(fs.existsSync(path.join(env.home, PACKAGE_NAME, "updates", "backups")), false);

  const env2 = makeEnv(t);
  const manager2 = fakeManager();
  const alreadyNew = serviceFor(env2, manager2, remoteFetch(), { currentVersion: "0.4.1" });
  await alreadyNew.start(MAIN_TARGET);
  const upToDate = await terminalStatus(alreadyNew);
  assert.equal(upToDate.status, "failed");
  assert.match(upToDate.error, /无需更新/);
  assert.equal(manager2.calls.length, 0);
});

test("同一时刻只跑一个更新任务；缺少官方 pluginManager 时拒绝启动", async (t) => {
  const env = makeEnv(t);
  let release;
  let remoteCalls = 0;
  const baseFetch = remoteFetch({}, []);
  const slowFetch = async (url, init) => {
    if (url.endsWith("/commits/main")) {
      remoteCalls += 1;
      await new Promise((resolve) => { release = resolve; });
    }
    return baseFetch(url, init);
  };
  const manager = fakeManager();
  const service = serviceFor(env, manager, slowFetch);
  const first = await service.start(MAIN_TARGET);
  const deadline = Date.now() + 2000;
  while (remoteCalls === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(remoteCalls, 1);
  const second = await service.start(MAIN_TARGET);
  assert.equal(first.status, "running");
  assert.equal(second.status, "running");
  assert.equal(second.startedAt, first.startedAt);
  assert.equal(remoteCalls, 1, "第二个 start 应返回当前任务，而不是再发起检查");
  release();
  const terminal = await terminalStatus(service);
  assert.equal(terminal.status, "success");
  assert.equal(manager.calls.filter((call) => call.op === "remove").length, 1);
  assert.equal(manager.calls.filter((call) => call.op === "install").length, 1);

  await assert.rejects(
    () => createUpdateService({
      home: env.home,
      installedDir: env.installedDir,
      currentVersion: "0.4.0",
      manager: null,
      hmrAvailable: true,
      fetchImpl: remoteFetch(),
    }).start(MAIN_TARGET),
    (error) => error.code === "UPDATE_UNAVAILABLE" && /pluginManager/.test(error.message),
  );
});

test("上次更新在 running 时中断：再次读取状态标为 failed/unknown，不假装仍在运行", async (t) => {
  const env = makeEnv(t);
  const statusFile = path.join(env.home, PACKAGE_NAME, "updates", "status.json");
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify({
    schema: 1,
    status: "running",
    step: "removing",
    from: "0.4.0",
    to: "0.4.1",
    sha: SHA_A,
    startedAt: "2026-12-31T09:00:00.000Z",
  }));
  const service = serviceFor(env, fakeManager(), remoteFetch());
  const status = await service.status();
  assert.equal(status.status, "failed");
  assert.equal(status.rollback, "unknown");
  assert.match(status.error, /中断/);
  assert.equal(status.runtimeAtTarget, false);
  assert.equal(readPersistedStatus(env.home).status, "failed");
});

test("检查更新：优先正式 Release，固定官方资产地址并校验 SHA256SUMS.txt", async () => {
  const calls = [];
  const info = await checkForUpdate({
    currentVersion: "0.4.0",
    fetchImpl: remoteFetch({ releases: [releaseFixture()] }, calls),
    now: () => Date.parse("2027-01-03T00:00:00Z"),
  });
  assert.equal(info.status, "available");
  assert.equal(info.channel, "release");
  assert.equal(info.latestVersion, RELEASE_VERSION);
  assert.equal(info.tag, RELEASE_TAG);
  assert.equal(info.sha, null);
  assert.equal(info.sha256, RELEASE_SHA);
  assert.equal(info.assetName, RELEASE_ASSET);
  assert.equal(info.assetUrl, releaseAssetUrl(RELEASE_TAG, RELEASE_ASSET));
  assert.equal(info.checksumUrl, releaseChecksumsUrl(RELEASE_TAG));
  assert.equal(info.notes, "正式版发布说明");
  assert.equal(info.checkedAt, "2027-01-03T00:00:00.000Z");
  assert.equal(info.commitUrl, null);
  assert.deepEqual(calls.map((call) => call.url), [
    "https://api.github.com/repos/695132071/dsh-session-gardener/releases?per_page=20",
    releaseChecksumsUrl(RELEASE_TAG),
  ]);
  assert.equal(calls.some((call) => call.url.includes("/commits/main")), false, "正式版可用时不应再查询 main");
});

test("检查更新：正式版缺清单时可使用 GitHub asset digest；无校验值或非官方 URL 均拒绝", async () => {
  const digestOnly = await checkForUpdate({
    currentVersion: "0.4.0",
    fetchImpl: remoteFetch({ releases: [releaseFixture({ sums: false })] }),
  });
  assert.equal(digestOnly.channel, "release");
  assert.equal(digestOnly.sha256, RELEASE_SHA);
  assert.equal(digestOnly.checksumUrl, null);

  for (const [overrides, pattern] of [
    [{ releases: [releaseFixture({ digest: false, sums: false })] }, /SHA-256/],
    [{ releases: [releaseFixture({ assetUrl: "https://example.invalid/evil.tgz" })] }, /官方地址/],
    [{ releases: [releaseFixture({ digest: false })], sumsText: `${"0".repeat(64)}  other.tgz\n` }, /SHA-256/],
  ]) {
    await assert.rejects(
      () => checkForUpdate({ currentVersion: "0.4.0", fetchImpl: remoteFetch(overrides) }),
      (error) => error instanceof GardenerUpdateError && error.code === "UPDATE_REMOTE_INVALID" && pattern.test(error.message),
    );
  }
  // 草稿与预发布不算正式版，继续回退到 main 开发快照。
  const draft = { ...releaseFixture(), draft: true };
  const fallback = await checkForUpdate({ currentVersion: "0.4.0", fetchImpl: remoteFetch({ releases: [draft] }) });
  assert.equal(fallback.channel, "main");
});

test("正式版更新成功：重新核对 tag 与校验值，下载校验后才卸载并安装本地包", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager();
  const fetchCalls = [];
  const service = serviceFor(env, manager, remoteFetch({ releases: [releaseFixture()] }, fetchCalls));
  await service.start({ version: RELEASE_VERSION, channel: "release", sha: null, sha256: RELEASE_SHA });
  const terminal = await terminalStatus(service);

  assert.equal(terminal.status, "success");
  assert.equal(terminal.channel, "release");
  assert.equal(terminal.sha, null);
  assert.equal(terminal.sha256, RELEASE_SHA);
  assert.equal(terminal.archiveSha256, RELEASE_SHA);
  assert.equal(terminal.to, RELEASE_VERSION);
  assert.deepEqual(manager.calls.map((call) => call.op), ["remove", "install"]);
  assert.match(manager.calls[1].spec, /^file:.*\.tgz$/);
  const localArchive = manager.calls[1].spec.slice("file:".length);
  assert.ok(path.resolve(localArchive).startsWith(path.resolve(env.home, PACKAGE_NAME, "updates", "downloads")));
  assert.equal(sha256(fs.readFileSync(localArchive)), RELEASE_SHA);
  assert.deepEqual(fetchCalls.map((call) => call.url), [
    "https://api.github.com/repos/695132071/dsh-session-gardener/releases?per_page=20",
    releaseChecksumsUrl(RELEASE_TAG),
    releaseAssetUrl(RELEASE_TAG, RELEASE_ASSET),
  ]);
  assert.equal(fetchCalls.some((call) => call.url.includes("/commits/main")), false);
  assert.equal(readPersistedStatus(env.home).sha256, RELEASE_SHA);
});

test("正式版归档 SHA-256 不匹配：在备份/卸载前失败，不触碰当前版本和 pluginManager", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager();
  const service = serviceFor(env, manager, remoteFetch({
    releases: [releaseFixture()],
    releaseArchive: Buffer.from("tampered release bytes"),
  }));
  await service.start({ version: RELEASE_VERSION, channel: "release", sha: null, sha256: RELEASE_SHA });
  const terminal = await terminalStatus(service);

  assert.equal(terminal.status, "failed");
  assert.equal(terminal.step, "verifying");
  assert.equal(terminal.rollback, "not-needed");
  assert.match(terminal.error, /SHA-256 校验失败/);
  assert.match(terminal.message, /当前安装未改动/);
  assert.equal(manager.calls.length, 0);
  assert.equal(fs.existsSync(path.join(env.home, PACKAGE_NAME, "updates", "backups")), false);
  assert.equal(fs.existsSync(path.join(env.home, PACKAGE_NAME, "updates", "downloads")), false);
});

test("检查后出现更高优先级正式版：客户端给的 main 目标作废，不下载或卸载", async (t) => {
  const env = makeEnv(t);
  const manager = fakeManager();
  const service = serviceFor(env, manager, remoteFetch({ releases: [releaseFixture()] }));
  await service.start(MAIN_TARGET);
  const terminal = await terminalStatus(service);
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.step, "checking");
  assert.match(terminal.error, /正式版 v0\.5\.0/);
  assert.equal(manager.calls.length, 0);
});

test("归档校验：拒绝根目录外条目、路径穿越、链接条目、版本或仓库身份不符", () => {
  const validate = (archive, overrides = {}) => validateDownloadedArchive(archive, {
    channel: "release",
    version: RELEASE_VERSION,
    sha256: sha256(archive),
    ...overrides,
  });
  assert.equal(validate(RELEASE_ARCHIVE).version, RELEASE_VERSION);
  const outsideRoot = makeArchive({ extra: { "other-root/file.txt": "x" } });
  const traversal = makeArchive({ extra: { "package/../escaped.txt": "x" } });
  const wrongVersion = makeArchive({ version: "0.4.9" });
  const wrongRepository = makeArchive({ repository: "https://example.invalid/fork.git" });
  const wrongName = makeArchive({ name: "someone-else" });
  const symlink = zlib.gzipSync(Buffer.concat([tarHeader("package/link", 0, "2"), Buffer.alloc(1024)]));
  for (const [archive, pattern] of [
    [outsideRoot, /根目录之外/],
    [traversal, /路径段/],
    [wrongVersion, /版本与更新目标不一致/],
    [wrongRepository, /repository 不是本仓库/],
    [wrongName, /包名/],
    [symlink, /不允许的 tar 条目类型/],
  ]) {
    assert.throws(
      () => validate(archive),
      (error) => error instanceof GardenerUpdateError && error.code === "UPDATE_ARCHIVE_INVALID" && pattern.test(error.message),
    );
  }
  // main 归档的根目录必须恰好是 <repo>-<commit>，不能拿别的 SHA 的归档顶替。
  const mainArchive = makeArchive({ root: `${PACKAGE_NAME}-${"b".repeat(40)}`, version: "0.4.1" });
  assert.throws(
    () => validateDownloadedArchive(mainArchive, { channel: "main", version: "0.4.1", sha: SHA_A }),
    (error) => error.code === "UPDATE_ARCHIVE_INVALID" && /根目录之外/.test(error.message),
  );
});

test("源码契约：更新只走官方插件页，清理弹窗不再带自更新入口", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const backend = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.equal(pkg.version, "0.6.16");
  assert.doesNotMatch(backend, /dispose\.call\(agent\.scope\)|releaseOwnLiveAgent/);
  assert.equal(pkg.bin["dsh-session-gardener"], "bin/dsh-session-gardener.mjs");
  assert.equal(pkg.files.includes("bin"), true);
  assert.match(pkg.description, /官方插件页/);
  assert.doesNotMatch(pkg.description, /插件内更新/);
  assert.match(client, /request\.confirmLabel \|\| "永久删除"/);
  assert.doesNotMatch(client, /检查更新|updateCheck|updateStart|updateStatus|CLIENT_VERSION|dsh-gardener-wide/);
  assert.equal(client.includes("headless: true"), true);
  assert.equal(client.includes("dsh-gardener-panel-closing"), true);
  assert.equal(client.includes("StateDot"), false);
  assert.equal(client.includes("dsh-gardener-spinner"), true);
  // 热更新时旧样式节点还在；必须刷新内容，不能仅凭 id 存在就跳过注入。
  assert.doesNotMatch(client, /if \(document\.getElementById\(STYLE_ID\)\) return;/);
  assert.match(client, /if \(el\.textContent !== css\) el\.textContent = css;/);
  assert.match(client, /height:min\(720px,calc\(100dvh - 48px\)\)!important/);
  // 官方 Button 的 .button 也会声明 justify-content:center；展开态必须压过它。
  assert.match(client, /\.dsh-gardener-trigger-wide\{width:100%!important;justify-content:flex-start!important;text-align:left!important;\}/);
  assert.match(backend, /installManagerAdapter\(ctx\.get\("pluginManager"\)/);
  assert.match(backend, /import \{ installManagerAdapter \} from "\.\/manager-adapter\.js"/);
  assert.equal(pkg.repository.url, REPOSITORY_URL);
});
