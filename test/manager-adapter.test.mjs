import test from "node:test";
import assert from "node:assert/strict";
import {
  GITHUB_REGISTRY,
  GITHUB_SOURCE,
  installManagerAdapter,
  toOfficialUpdateResult,
} from "../lib/manager-adapter.js";
import { PACKAGE_NAME } from "../lib/updater.js";

const SHA = "a".repeat(40);
const RECORD_KEY = Symbol.for("dsh-session-gardener.manager-adapter.v1");

function ourBundle(overrides = {}) {
  return {
    name: PACKAGE_NAME,
    version: "0.5.0",
    installed: true,
    availability: "profile",
    update: null,
    source: "file",
    ...overrides,
  };
}

function latest(overrides = {}) {
  return {
    status: "available",
    latestVersion: "0.6.0",
    channel: "main",
    sha: SHA,
    sha256: null,
    publishedAt: "2027-01-02T03:04:05.000Z",
    ...overrides,
  };
}

function managerFixture(bundles = [ourBundle()]) {
  const calls = [];
  const manager = {
    calls,
    bundles,
    emitted: [],
    ownerContext: { emit(name, payload) { manager.emitted.push({ name, payload }); } },
    async listBundles(options) {
      calls.push({ method: "listBundles", options, self: this });
      return manager.bundles;
    },
    async listVersions(name, options, signal) {
      calls.push({ method: "listVersions", name, options, signal, self: this });
      return { original: "versions", name };
    },
    async updateBundle(name, version, options) {
      calls.push({ method: "updateBundle", name, version, options, self: this });
      return { original: "update", name, version };
    },
  };
  return manager;
}

function serviceFixture({ checkResult = latest(), checkError, statusQueue = [], startResult, startError } = {}) {
  const calls = [];
  const queue = [...statusQueue];
  let lastStatus;
  const service = {
    calls,
    async check() {
      calls.push({ method: "check" });
      if (checkError) throw checkError;
      return checkResult;
    },
    async status() {
      calls.push({ method: "status" });
      if (queue.length > 0) lastStatus = queue.shift();
      return lastStatus || { status: "success", runningVersion: "0.5.0" };
    },
    async start(expected) {
      calls.push({ method: "start", expected });
      if (startError) throw startError;
      return startResult || {
        status: "success",
        from: "0.5.0",
        to: expected.version,
        step: "done",
        rollback: null,
        restartRequired: false,
      };
    },
  };
  return service;
}

test("listBundles：只给本插件的已安装 profile 条目接入官方更新入口", async () => {
  const manager = managerFixture([
    ourBundle(),
    { name: "other-plugin", installed: true, availability: "profile", version: "1.0.0", update: null, source: "npm" },
    ourBundle({ availability: "builtin" }),
    ourBundle({ installed: false }),
    ourBundle({ version: "not-semver" }),
  ]);
  const service = serviceFixture();
  const dispose = installManagerAdapter(manager, service);
  const result = await manager.listBundles({ names: [PACKAGE_NAME] });

  assert.equal(manager.calls.length, 1);
  assert.deepEqual(manager.calls[0].options, { names: [PACKAGE_NAME] });
  assert.equal(manager.calls[0].self, manager);
  assert.equal(result[0].update, "registry");
  assert.equal(result[0].source, GITHUB_SOURCE);
  for (const untouched of result.slice(1)) {
    assert.notEqual(untouched.update, "registry");
  }
  assert.equal(service.calls.length, 0);
  dispose();
});

test("listVersions：本插件读取 GitHub 版本，其他插件原样交给官方管理器", async () => {
  const manager = managerFixture();
  const service = serviceFixture();
  const dispose = installManagerAdapter(manager, service);

  const others = await manager.listVersions("someone-else", { force: true }, undefined);
  assert.deepEqual(others, { original: "versions", name: "someone-else" });
  assert.equal(service.calls.length, 0);
  assert.equal(manager.calls[0].name, "someone-else");
  assert.deepEqual(manager.calls[0].options, { force: true });

  const listed = await manager.listVersions(PACKAGE_NAME, {}, undefined);
  assert.equal(listed.status, "listed");
  assert.equal(listed.installed, "0.5.0");
  assert.equal(listed.registry, GITHUB_REGISTRY);
  assert.deepEqual(listed.versions, [{
    version: "0.6.0",
    tags: [],
    prerelease: false,
    bundle: true,
    publishedAt: "2027-01-02T03:04:05.000Z",
  }]);
  assert.deepEqual(service.calls, [{ method: "check" }]);
  assert.deepEqual(manager.calls.at(-1).options, { names: [PACKAGE_NAME] });
  dispose();
});

test("listVersions：已是最新或检查失败时仍可展示版本页，不伪造可更新版本", async () => {
  const upToDate = serviceFixture({ checkResult: { status: "up-to-date", latestVersion: "0.5.0" } });
  const manager = managerFixture();
  let dispose = installManagerAdapter(manager, upToDate);
  assert.deepEqual(await manager.listVersions(PACKAGE_NAME), {
    status: "listed",
    installed: "0.5.0",
    registry: GITHUB_REGISTRY,
    attempts: [],
    versions: [],
    omitted: 0,
  });
  dispose();

  for (const [error, problem] of [
    [Object.assign(new Error("GitHub rate limit"), { code: "NETWORK_RATE_LIMIT" }), "network"],
    [new Error("坏了"), "unknown"],
  ]) {
    const failing = serviceFixture({ checkError: error });
    const nextManager = managerFixture();
    dispose = installManagerAdapter(nextManager, failing);
    assert.deepEqual(await nextManager.listVersions(PACKAGE_NAME), {
      status: "refused",
      problem,
      reason: error.message,
      attempts: [],
    });
    dispose();
  }
});

test("updateBundle：目标校验不通过时不启动安装、不发更新事件", async () => {
  const manager = managerFixture();
  const service = serviceFixture();
  const dispose = installManagerAdapter(manager, service);

  const delegated = await manager.updateBundle("other-plugin", "2.0.0", { requestId: "other" });
  assert.deepEqual(delegated, { original: "update", name: "other-plugin", version: "2.0.0" });
  assert.equal(service.calls.length, 0);

  const attempts = [
    [PACKAGE_NAME, "0.6.0", { spec: "github:other/repo", requestId: "a" }, /不接受自定义 Git 规格/],
    [PACKAGE_NAME, "bad", { requestId: "c" }, /目标版本无效/],
    [PACKAGE_NAME, "0.5.0", { requestId: "d" }, /不高于当前已安装版本/],
    [PACKAGE_NAME, "0.4.0", { requestId: "e" }, /不高于当前已安装版本/],
  ];
  for (const [name, version, options, expected] of attempts) {
    const result = await manager.updateBundle(name, version, options);
    assert.equal(result.step, "check");
    assert.equal(result.result.changed, false);
    assert.match(result.result.error.diagnostic, expected);
  }
  assert.equal(service.calls.filter((call) => call.method === "start").length, 0);

  const noBundle = managerFixture([]);
  installManagerAdapter(noBundle, service);
  const missing = await noBundle.updateBundle(PACKAGE_NAME, "0.6.0", { requestId: "g" });
  assert.match(missing.result.error.diagnostic, /没有可更新的会话整理插件/);
  assert.equal(service.calls.filter((call) => call.method === "start").length, 0);
  dispose();
});

test("updateBundle：安装前重新检查官方前置状态、GitHub 最新版与目标版本", async () => {
  const cases = [
    {
      name: "已有任务运行",
      statusQueue: [{ status: "running" }],
      checkResult: latest(),
      diagnostic: /已有更新任务正在进行/,
    },
    {
      name: "磁盘已领先运行中代码",
      statusQueue: [{ status: "success", runningVersion: "0.5.0" }],
      bundle: ourBundle({ version: "0.6.0" }),
      requested: "0.7.0",
      checkResult: latest({ latestVersion: "0.7.0" }),
      diagnostic: /请重启 DSH/,
    },
    {
      name: "远端没有更新",
      statusQueue: [{ status: "success", runningVersion: "0.5.0" }],
      checkResult: { status: "up-to-date" },
      diagnostic: /已经是最新版本/,
    },
    {
      name: "目标版本已经过时",
      statusQueue: [{ status: "success", runningVersion: "0.5.0" }],
      checkResult: latest({ latestVersion: "0.7.0" }),
      diagnostic: /目标已变为 v0\.7\.0/,
    },
    {
      name: "远端检查报错",
      statusQueue: [{ status: "success", runningVersion: "0.5.0" }],
      checkError: new Error("GitHub 503"),
      diagnostic: /GitHub 503/,
    },
  ];
  for (const entry of cases) {
    const manager = managerFixture([entry.bundle || ourBundle()]);
    const service = serviceFixture({
      statusQueue: entry.statusQueue,
      checkResult: entry.checkResult,
      checkError: entry.checkError,
    });
    const dispose = installManagerAdapter(manager, service);
    const result = await manager.updateBundle(PACKAGE_NAME, entry.requested || "0.6.0", { requestId: entry.name });
    assert.equal(result.step, "check", entry.name);
    assert.equal(result.result.changed, false, entry.name);
    assert.equal(result.result.application, "failed", entry.name);
    assert.match(result.result.error.diagnostic, entry.diagnostic, entry.name);
    assert.equal(service.calls.some((call) => call.method === "start"), false, entry.name);
    assert.deepEqual(manager.emitted, [{ name: "plugin-manager/update-state", payload: { requestId: entry.name, step: "checking" } }], entry.name);
    dispose();
  }
});

test("updateBundle：成功时传固定通道/摘要并翻译为官方 applied 结果", async () => {
  const manager = managerFixture();
  const service = serviceFixture();
  const dispose = installManagerAdapter(manager, service);
  const result = await manager.updateBundle(PACKAGE_NAME, "0.6.0", { requestId: "r1" });

  assert.deepEqual(result, {
    from: "0.5.0",
    to: "0.6.0",
    step: "install",
    result: {
      changed: true,
      application: "applied",
      stage: "install",
      target: PACKAGE_NAME,
      bundle: true,
      version: "0.6.0",
    },
  });
  assert.deepEqual(service.calls, [
    { method: "status" },
    { method: "check" },
    { method: "start", expected: { version: "0.6.0", channel: "main", sha: SHA, sha256: null } },
  ]);
  assert.deepEqual(manager.emitted, [
    { name: "plugin-manager/update-state", payload: { requestId: "r1", step: "checking" } },
  ]);
  dispose();
});

test("updateBundle：持续轮询进度、转发去重事件并保留需要重启的官方语义", async () => {
  const manager = managerFixture();
  const service = serviceFixture({
    statusQueue: [
      { status: "success", runningVersion: "0.5.0" },
      { status: "running", step: "installing", rollback: null },
      { status: "success", from: "0.5.0", to: "0.6.0", step: "done", rollback: null, restartRequired: true },
    ],
    startResult: { status: "running", step: "removing", rollback: null },
  });
  const dispose = installManagerAdapter(manager, service, { pollMs: 2, timeoutMs: 200 });
  const result = await manager.updateBundle(PACKAGE_NAME, "0.6.0", { requestId: "r2" });

  assert.equal(result.result.application, "restart-required");
  assert.equal(result.result.changed, true);
  assert.deepEqual(manager.emitted.map((event) => event.payload.step), ["checking", "removing", "installing"]);
  assert.equal(service.calls.filter((call) => call.method === "status").length, 3);
  dispose();
});

test("updateBundle：轮询超时或启动抛错时明确返回失败，不伪装成成功", async () => {
  const manager = managerFixture();
  const service = serviceFixture({
    statusQueue: [{ status: "success" }, { status: "running", step: "installing" }],
    startResult: { status: "running", step: "removing" },
  });
  let dispose = installManagerAdapter(manager, service, { pollMs: 2, timeoutMs: 5 });
  const timedOut = await manager.updateBundle(PACKAGE_NAME, "0.6.0", {});
  assert.equal(timedOut.step, "install");
  assert.equal(timedOut.result.changed, false);
  assert.match(timedOut.result.error.diagnostic, /等待插件更新完成超时/);
  dispose();

  const throwingManager = managerFixture();
  const throwingService = serviceFixture({ startError: new Error("磁盘已满") });
  dispose = installManagerAdapter(throwingManager, throwingService);
  const thrown = await throwingManager.updateBundle(PACKAGE_NAME, "0.6.0", {});
  assert.equal(thrown.step, "install");
  assert.equal(thrown.result.application, "failed");
  assert.match(thrown.result.error.diagnostic, /磁盘已满/);
  dispose();
});

test("toOfficialUpdateResult：安装失败附带官方恢复结果，回滚失败绝不谎报", () => {
  const base = { from: "0.5.0", to: "0.6.0" };
  assert.deepEqual(toOfficialUpdateResult({
    ...base,
    status: "success",
    restartRequired: true,
  }), {
    ...base,
    step: "install",
    result: {
      changed: true,
      application: "restart-required",
      stage: "install",
      target: PACKAGE_NAME,
      bundle: true,
      version: "0.6.0",
    },
  });

  const restored = toOfficialUpdateResult({
    ...base,
    status: "failed",
    step: "rollback",
    rollback: "succeeded",
    error: "新版无法启用",
    message: "已自动恢复 v0.5.0",
  });
  assert.equal(restored.step, "install");
  assert.equal(restored.result.changed, false);
  assert.equal(restored.result.application, "failed");
  assert.equal(restored.result.error.code, "operation-error");
  assert.match(restored.result.error.diagnostic, /新版无法启用.*已自动恢复/);
  assert.deepEqual(restored.restore, {
    changed: true,
    application: "applied",
    stage: "install",
    target: `${PACKAGE_NAME}@0.5.0`,
    bundle: true,
    version: "0.5.0",
  });

  const restoreFailed = toOfficialUpdateResult({
    ...base,
    status: "failed",
    step: "rollback",
    rollback: "failed",
    error: "新版失败",
    message: "自动恢复失败：pnpm 无法安装备份",
  });
  assert.equal(restoreFailed.restore.changed, false);
  assert.equal(restoreFailed.restore.application, "failed");
  assert.match(restoreFailed.restore.error.diagnostic, /自动恢复失败/);

  const removeFailed = toOfficialUpdateResult({
    ...base,
    status: "failed",
    step: "remove",
    rollback: "not-needed",
    error: "无法卸载旧版",
    message: "未改版本",
  });
  assert.equal(removeFailed.step, "remove");
  assert.equal(removeFailed.result.stage, "remove");
  assert.equal("restore" in removeFailed, false);

  const checkFailed = toOfficialUpdateResult({
    ...base,
    status: "failed",
    step: "checking",
    rollback: "not-needed",
    error: "远端变化",
  });
  assert.equal(checkFailed.step, "check");
  assert.equal(checkFailed.result.stage, "install");

  const unknown = toOfficialUpdateResult({ status: "running", from: "0.5.0", to: "0.6.0" });
  assert.equal(unknown.step, "install");
  assert.equal(unknown.result.changed, false);
});

test("卸载恢复官方方法，重复安装按 HMR 交接而不会互相拆台", async () => {
  const installedBundles = [ourBundle()];
  const originalListBundles = async () => installedBundles;
  const manager = {
    listBundles: originalListBundles,
    listVersions: async () => ({ original: true }),
    updateBundle: async () => ({ original: true }),
  };
  const first = installManagerAdapter(manager, serviceFixture());
  const wrappers = {
    listBundles: manager.listBundles,
    listVersions: manager.listVersions,
    updateBundle: manager.updateBundle,
  };
  assert.ok(manager[RECORD_KEY]);
  assert.notEqual(manager.listBundles, originalListBundles);

  const secondService = serviceFixture({ checkResult: latest({ latestVersion: "0.7.0" }), statusQueue: [{
    status: "success", runningVersion: "0.5.0",
  }] });
  const second = installManagerAdapter(manager, secondService);
  first();
  assert.equal(manager.listBundles, wrappers.listBundles, "旧实例卸载不能恢复掉新实例的包装");
  assert.ok(manager[RECORD_KEY]);
  const result = await manager.listVersions(PACKAGE_NAME);
  assert.equal(result.versions[0].version, "0.7.0");

  second();
  second();
  assert.equal(manager.listBundles, originalListBundles);
  assert.equal(manager[RECORD_KEY], undefined);
  assert.equal(await manager.listBundles(), await originalListBundles());
});

test("缺少官方方法或参数无效时安全降级，不抛错、不改对象", () => {
  const partial = { listBundles() {} };
  const dispose = installManagerAdapter(partial, serviceFixture());
  dispose();
  assert.deepEqual(Object.keys(partial), ["listBundles"]);
  assert.doesNotThrow(() => installManagerAdapter(null, null)());
  assert.doesNotThrow(() => installManagerAdapter({}, {})());
});
