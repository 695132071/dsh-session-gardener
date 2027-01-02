/**
 * dsh-session-gardener 0.3.0 回归测试（DSH 0.4 官方删除事务）。
 *
 * 只在系统临时目录创建假会话；workspaceRegistry 是可控替身，用来断言插件
 * 只调 deleteSession，不自行停活、摘账本、rm 日志，也不在线强删投影缓存。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import test from "node:test";

import {
  buildStats,
  dispatch,
  purgeCaches,
  purgeOne,
  purgeOrphans,
  hasOwnLiveAgent,
  listOrphanCaches,
} from "../lib/index.js";

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gardener-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function writeSession(home, workspaceDir, sessionId, header) {
  const dir = path.join(home, "sessions", workspaceDir, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  if (header === null) {
    fs.writeFileSync(file, "not-zstd");
  } else {
    const line = `${JSON.stringify(header)}\n`;
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(line, "utf8")));
  }
  return dir;
}

function writeTitledSession(home, workspaceDir, sessionId, header, title) {
  const dir = path.join(home, "sessions", workspaceDir, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  const records = [
    JSON.stringify(header),
    JSON.stringify({ type: "session/title", data: { title } }),
  ].join("\n") + "\n";
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(records, "utf8")));
  return dir;
}

function writeProjCache(home, key) {
  const dir = path.join(home, "storages", "session_projcache", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${key}.json`);
  fs.writeFileSync(file, JSON.stringify({ key }));
  return file;
}

function namedError(name, message = "raw failure") {
  return Object.assign(new Error(message), { name });
}

function makeRegistry({ deleteSession, sessionIds = [] } = {}) {
  const calls = { archive: [], unarchive: [], detach: [], delete: [] };
  const workspace = {
    id: "ws-1",
    title: "fake",
    record: { sessionIds: [...sessionIds] },
    get sessionIds() {
      return this.record.sessionIds;
    },
  };
  const registry = {
    list: () => [workspace],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async archiveSession(...args) {
      calls.archive.push(args);
      throw new Error("插件不应自行调用 archiveSession");
    },
    async unarchiveSession(...args) {
      calls.unarchive.push(args);
      throw new Error("插件不应自行调用 unarchiveSession");
    },
  };
  if (sessionIds.length > 0) {
    workspace.detachSession = async (...args) => {
      calls.detach.push(args);
      throw new Error("插件不应自行调用 detachSession");
    };
  }
  if (deleteSession !== undefined) {
    registry.deleteSession = async (id) => {
      calls.delete.push(id);
      return deleteSession(id, calls);
    };
  }
  return { registry, calls };
}

const ctxOf = (registry) => ({ workspaceRegistry: registry });

test("单个删除只调用官方 deleteSession；不自行删日志或缓存", async (t) => {
  const home = makeHome(t);
  const dir = writeSession(home, "ws-a", "sess-1", { type: "session", id: "sess-1" });
  const child = writeSession(home, "ws-a", "sess-child", { type: "session", id: "sess-child" });
  const cache = writeProjCache(home, "sess-1");
  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-1"],
    deleteSession: async (id) => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(child, { recursive: true, force: true });
      return [id, "sess-child"];
    },
  });

  const result = await purgeOne(ctxOf(registry), "sess-1", false);

  assert.deepEqual(result, {
    sessionId: "sess-1",
    deleted: true,
    deletedIds: ["sess-1", "sess-child"],
  });
  assert.deepEqual(calls.delete, ["sess-1"]);
  assert.deepEqual(calls.archive, []);
  assert.deepEqual(calls.detach, []);
  assert.deepEqual(calls.unarchive, []);
  assert.equal(fs.existsSync(dir), false, "日志应由官方事务删除");
  assert.equal(fs.existsSync(child), false, "后代的删除由官方返回值体现");
  assert.equal(fs.existsSync(cache), true, "插件不能再手删投影缓存");
});

test("待收养会话可以主动删除，仍只调用官方 deleteSession", async (t) => {
  const home = makeHome(t);
  const pendingDir = writeSession(home, "ws-a", "pending", {
    type: "session",
    id: "pending",
    cwd: "D:\\fake",
  });
  const { registry, calls } = makeRegistry({
    sessionIds: [],
    deleteSession: async (id) => {
      fs.rmSync(pendingDir, { recursive: true, force: true });
      return [id];
    },
  });

  const stats = await buildStats(ctxOf(registry));
  const pending = stats.sessions.find((row) => row.sessionId === "pending");
  assert.equal(pending.pendingAdoption, true);
  assert.equal(pending.accounted, false);
  assert.equal(pending.deleteBlocked, false);

  const result = await purgeOne(ctxOf(registry), "pending", false);

  assert.deepEqual(result, {
    sessionId: "pending",
    deleted: true,
    deletedIds: ["pending"],
  });
  assert.deepEqual(calls.delete, ["pending"]);
  assert.equal(fs.existsSync(pendingDir), false);
});

test("旧前端传 force 不会触发第二套删除流程", async (t) => {
  makeHome(t);
  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-live"],
    deleteSession: async (id) => [id, "side-1"],
  });

  const result = await purgeOne(ctxOf(registry), "sess-live", true);

  assert.deepEqual(result.deletedIds, ["sess-live", "side-1"]);
  assert.deepEqual(calls.delete, ["sess-live"], "包括活跃会话在内只走一次官方事务");
  assert.deepEqual(calls.archive, []);
});

test("官方报写锁且活 Agent 属于本进程：不调用 scope.dispose、不重试，给出可执行的恢复文案", async (t) => {
  const home = makeHome(t);
  const dir = writeSession(home, "ws-a", "sess-live", { type: "session", id: "sess-live" });
  const disposed = [];
  const agent = {
    id: "sess-live",
    status: "idle",
    scope: {
      async dispose() {
        disposed.push("unexpected");
      },
    },
  };
  const agents = { get: (id) => (id === "sess-live" ? agent : undefined) };
  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-live"],
    deleteSession: async (id) => {
      throw namedError("SessionAlreadyOwnedError", "held by this process");
    },
  });
  const ctx = { ...ctxOf(registry), get: (name) => (name === "agents" ? agents : undefined) };

  await assert.rejects(
    () => purgeOne(ctx, "sess-live", false),
      (error) => error.code === "LIVE_AGENT_HELD"
        && error.detail === "held by this process"
        && error.message === "以上「1」个会话存在活Agent并持有写锁，导致删除失败;\n请重启DSH后，以不进入对应会话的情况下再进行删除;",
  );
  assert.deepEqual(calls.delete, ["sess-live"], "只调用一次官方事务，不盲目重试");
  assert.deepEqual(disposed, [], "scope.dispose 不是 Agent 的注销接口，绝不能调用");
  assert.deepEqual(calls.archive, []);
  assert.equal(fs.existsSync(dir), true, "未删净时不能动会话文件");
});

test("外部进程持锁：本进程没有活 Agent 时不谎称已释放，也不重试或碰文件", async (t) => {
  const home = makeHome(t);
  const dir = writeSession(home, "ws-a", "sess-external", { type: "session", id: "sess-external" });
  const agents = { get: () => undefined };
  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-external"],
    deleteSession: async () => {
      throw namedError("SessionAlreadyOwnedError", "held by another process");
    },
  });
  const ctx = { ...ctxOf(registry), get: (name) => (name === "agents" ? agents : undefined) };

  assert.equal(hasOwnLiveAgent(ctx, "sess-external"), false);
  await assert.rejects(
    () => purgeOne(ctx, "sess-external", false),
    (error) => error.code === "SESSION_BUSY" && /另一个 DSH 进程/.test(error.message),
  );
  assert.deepEqual(calls.delete, ["sess-external"]);
  assert.equal(fs.existsSync(dir), true);
});

test("本进程 Agent 检测只读、无副作用；缺少或损坏的注册表退化为官方原错误分类", async (t) => {
  const home = makeHome(t);
  const dir = writeSession(home, "ws-a", "sess-live", { type: "session", id: "sess-live" });
  assert.equal(hasOwnLiveAgent({}, "sess-live"), false, "没有 ctx.get/agents 时不报错");
  assert.equal(hasOwnLiveAgent({ get: () => { throw new Error("unavailable"); } }, "sess-live"), false);
  assert.equal(hasOwnLiveAgent({ get: () => ({ get: () => { throw new Error("closed"); } }) }, "sess-live"), false);
  assert.equal(hasOwnLiveAgent({ get: () => ({ get: () => ({ id: "different" }) }) }, "sess-live"), false);

  const agentWithoutScope = { id: "sess-live", status: "idle" };
  const agents = { get: (id) => (id === "sess-live" ? agentWithoutScope : undefined) };
  assert.equal(hasOwnLiveAgent({ get: () => agents }, "sess-live"), true, "不读取 scope，也不要求 dispose");
  assert.equal(Object.hasOwn(agentWithoutScope, "scope"), false, "诊断不能给 Agent 添加属性");

  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-live"],
    deleteSession: async () => {
      throw namedError("SessionAlreadyOwnedError", "still held");
    },
  });
  const ctx = { ...ctxOf(registry), get: (name) => (name === "agents" ? agents : undefined) };
  await assert.rejects(
    () => purgeOne(ctx, "sess-live", false),
    (error) => error.code === "LIVE_AGENT_HELD" && error.detail === "still held",
  );
  assert.deepEqual(calls.delete, ["sess-live"]);
  assert.equal(fs.existsSync(dir), true);

  const ctxNoRegistry = {
    ...ctxOf(makeRegistry({
      deleteSession: async () => {
        throw namedError("SessionAlreadyOwnedError", "external");
      },
    }).registry),
  };
  await assert.rejects(
    () => purgeOne(ctxNoRegistry, "sess-live", false),
    (error) => error.code === "SESSION_BUSY" && error.detail === "external",
  );
});

test("官方删除失败时映射错误，且不继续执行任何本地清理", async (t) => {
  const home = makeHome(t);
  const dir = writeSession(home, "ws-a", "sess-busy", { type: "session", id: "sess-busy" });
  const cache = writeProjCache(home, "sess-busy");
  const { registry, calls } = makeRegistry({
    sessionIds: ["sess-busy"],
    deleteSession: async () => {
      throw namedError("SessionAlreadyOwnedError", "locked by another process");
    },
  });

  await assert.rejects(
    () => purgeOne(ctxOf(registry), "sess-busy", false),
    (error) => error.code === "SESSION_BUSY"
      && error.detail === "locked by another process"
      && /另一个 DSH 进程/.test(error.message),
  );
  assert.deepEqual(calls.delete, ["sess-busy"]);
  assert.deepEqual(calls.archive, []);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(fs.existsSync(cache), true);
});

test("官方错误类名映射为稳定错误码，未知错误不吞掉详情", async () => {
  const cases = [
    ["WorkspaceUnknownSessionError", "SESSION_NOT_FOUND"],
    ["WorkspaceSessionDeleteOriginError", "SUBAGENT_HAS_PARENT"],
    ["WorkspaceSessionDeleteUnsupportedError", "DELETE_UNSUPPORTED"],
    ["WorkspaceSessionReleaseTimeoutError", "RELEASE_TIMEOUT"],
    ["SessionAlreadyOwnedError", "SESSION_BUSY"],
    ["WorkspaceSessionDeleteFailedError", "DELETE_FAILED"],
    ["SomeFutureError", "DELETE_FAILED"],
  ];
  for (const [name, code] of cases) {
    const { registry } = makeRegistry({
      deleteSession: async () => {
        throw namedError(name, `${name}: detail`);
      },
    });
    await assert.rejects(
      () => purgeOne(ctxOf(registry), "sess-x", false),
      (error) => error.code === code && error.detail === `${name}: detail`,
      name,
    );
  }
});

test("空 sessionId 被拒；没有 deleteSession 的旧运行时不冒险删除", async () => {
  const { registry, calls } = makeRegistry({ deleteSession: async () => [] });
  await assert.rejects(() => purgeOne(ctxOf(registry), "", false), (error) => error.code === "BAD_REQUEST");
  assert.deepEqual(calls.delete, []);

  const legacy = makeRegistry().registry;
  await assert.rejects(() => purgeOne(ctxOf(legacy), "sess-x", false), (error) => error.code === "UNSUPPORTED");
});

test("批量：子会话先被官方拒绝时延后重试，父会话级联后记为已不存在", async () => {
  const ids = ["child", "parent", "other", "other-child"];
  const parents = new Map([["child", "parent"], ["other-child", "other"]]);
  const alive = new Set(ids);
  const calls = [];
  const registry = {
    list: () => [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async deleteSession(id) {
      calls.push(id);
      if (!alive.has(id)) throw namedError("WorkspaceUnknownSessionError");
      if (parents.has(id) && alive.has(parents.get(id))) throw namedError("WorkspaceSessionDeleteOriginError");
      const descendants = [...alive].filter((candidate) => {
        let current = candidate;
        while (parents.has(current)) {
          current = parents.get(current);
          if (current === id) return true;
        }
        return candidate === id;
      });
      // 与官方一样按祖先在前返回，且后代先落盘（替身只维护集合）。
      const deleted = [id, ...descendants.filter((item) => item !== id)];
      for (const item of deleted) alive.delete(item);
      return deleted;
    },
  };

  const result = await dispatch(ctxOf(registry), "deleteMany", {
    sessionIds: ["child", "parent", "other-child", "other"],
  });

  assert.deepEqual(result.failed, []);
  assert.deepEqual(calls, ["child", "parent", "other-child", "other", "child", "other-child"]);
  assert.deepEqual(result.done.map((item) => [item.sessionId, item.deleted]), [
    ["parent", true],
    ["other", true],
    ["child", false],
    ["other-child", false],
  ]);
  assert.equal(result.done[0].deletedIds.includes("child"), true);
  assert.equal(result.done[0].deletedIds.includes("other"), false);
  assert.equal(result.done[2].alreadyGone, true);
  assert.equal(alive.size, 0);
});

test("批量：单条失败进入 failed，其余继续；不存在单独记为 alreadyGone", async () => {
  const { registry, calls } = makeRegistry({
    deleteSession: async (id) => {
      if (id === "bad") throw new Error("disk full");
      if (id === "gone") throw namedError("WorkspaceUnknownSessionError");
      return [id];
    },
  });
  const result = await dispatch(ctxOf(registry), "deleteMany", {
    sessionIds: ["bad", "gone", "good"],
  });
  assert.deepEqual(calls.delete, ["bad", "gone", "good"]);
  assert.deepEqual(result.done, [
    { sessionId: "gone", deleted: false, alreadyGone: true, deletedIds: [] },
    { sessionId: "good", deleted: true, deletedIds: ["good"] },
  ]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].sessionId, "bad");
  assert.equal(result.failed[0].code, "DELETE_FAILED");
  assert.match(result.failed[0].message, /disk full/);
});

test("未登记清理：仅合法且无 cwd 的未记账日志走官方删除", async (t) => {
  const home = makeHome(t);
  const kept = writeSession(home, "ws-a", "kept", { type: "session", id: "kept" });
  const pending = writeSession(home, "ws-a", "pending", { type: "session", id: "pending", cwd: "D:\\fake" });
  const unreadable = writeSession(home, "ws-a", "unreadable", null);
  const orphan = writeSession(home, "ws-a", "orphan", { type: "session", id: "orphan", delegationDepth: 1 });
  const busy = writeSession(home, "ws-a", "fails", { type: "session", id: "fails" });
  const orphanCache = writeProjCache(home, "orphan");
  const { registry, calls } = makeRegistry({
    sessionIds: ["kept"],
    deleteSession: async (id) => {
      if (id === "orphan") {
        fs.rmSync(orphan, { recursive: true, force: true });
        return [id, "orphan-side"];
      }
      if (id === "fails") throw namedError("SessionAlreadyOwnedError", "busy");
      throw new Error(`本不应尝试删除 ${id}`);
    },
  });

  const results = await purgeOrphans(ctxOf(registry), null);
  const byId = new Map(results.map((row) => [row.sessionId, row]));

  assert.deepEqual([...calls.delete].sort(), ["fails", "orphan"]);
  assert.deepEqual(calls.archive, []);
  assert.equal(byId.get("kept").skipped, "accounted");
  assert.equal(byId.get("pending").skipped, "adoptable");
  assert.equal(byId.get("unreadable").skipped, "unreadable");
  assert.equal(byId.get("orphan").removed, "session");
  assert.deepEqual(byId.get("orphan").deletedIds, ["orphan", "orphan-side"]);
  assert.equal(byId.get("orphan").bytes > 0, true);
  assert.equal(byId.get("fails").code, "SESSION_BUSY");
  assert.match(byId.get("fails").error, /另一个 DSH 进程/);
  assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.existsSync(unreadable), true);
  assert.equal(fs.existsSync(busy), true);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(orphanCache), true, "残留缓存留给 DSH 自动失效，不手删");
});

test("未登记清理：先删父会话，子代理由官方级联清理并记为 already-gone", async (t) => {
  const home = makeHome(t);
  const child = writeSession(home, "ws-a", "a-child", { type: "session", id: "a-child", parentSession: "z-root", origin: "subagent", delegationDepth: 1 });
  const root = writeSession(home, "ws-a", "z-root", { type: "session", id: "z-root", delegationDepth: 0 });
  const { registry, calls } = makeRegistry({
    deleteSession: async (id) => {
      if (id === "z-root") {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(child, { recursive: true, force: true });
        return ["z-root", "a-child"];
      }
      if (id === "a-child" && !fs.existsSync(child)) throw namedError("WorkspaceUnknownSessionError");
      throw namedError("WorkspaceSessionDeleteOriginError");
    },
  });
  const results = await purgeOrphans(ctxOf(registry), null);
  assert.deepEqual(calls.delete, ["z-root", "a-child"]);
  assert.equal(results.find((row) => row.sessionId === "z-root").removed, "session");
  assert.deepEqual(results.find((row) => row.sessionId === "a-child"), { sessionId: "a-child", skipped: "already-gone" });
  assert.equal(results.some((row) => row.error !== undefined), false);
});

test("统计按 workspace.id 和可见 sessionIds 归属；损坏日志标为无法识别", async (t) => {
  const home = makeHome(t);
  writeSession(home, "dir-a", "sess-a", { type: "session", id: "sess-a" });
  writeSession(home, "dir-a", "sess-b", { type: "session", id: "sess-b" });
  writeSession(home, "dir-a", "sess-hidden", { type: "session", id: "sess-hidden" });
  writeSession(home, "dir-a", "pending", { type: "session", id: "pending", cwd: "D:\\fake" });
  writeSession(home, "dir-a", "bad", null);
  writeProjCache(home, "sess-a");
  writeProjCache(home, "ghost-cache");

  // 模拟 DSH 0.4：WorkspaceEntity 没有 path；getter 过滤掉不存在的账本 id。
  // 两个工作区故意共用同一个显示标题/目录，仍必须保留各自的身份。
  const wsA = {
    id: "ws-a",
    title: "同名工作区",
    record: { sessionIds: ["sess-a", "sess-hidden", "stale-id"] },
    get sessionIds() { return ["sess-a"]; },
  };
  const wsB = {
    id: "ws-b",
    title: "同名工作区",
    record: { sessionIds: ["sess-b"] },
    get sessionIds() { return ["sess-b"]; },
  };
  const registry = {
    list: () => [wsA, wsB],
    archivedSessionIds: ["sess-b"],
    pinnedSessionIds: ["sess-a"],
  };

  const stats = await buildStats(ctxOf(registry));
  const rows = new Map(stats.sessions.map((row) => [row.sessionId, row]));

  assert.deepEqual(stats.workspaces.map((ws) => ws.id), ["ws-a", "ws-b"]);
  assert.equal(rows.has("sess-hidden"), true);
  assert.equal(rows.get("sess-a").workspaceId, "ws-a");
  assert.equal(rows.get("sess-b").workspaceId, "ws-b");
  assert.equal(rows.get("sess-b").archived, true);
  assert.equal(rows.get("sess-a").pinned, true);
  assert.equal(rows.get("sess-hidden").accounted, false, "原始 record 里的残项不能算可见归属");
  assert.equal(rows.get("sess-hidden").orphan, true);
  assert.equal(rows.get("pending").pendingAdoption, true);
  assert.equal(rows.get("pending").orphan, false);
  assert.equal(rows.get("pending").deleteBlocked, false);
  assert.equal(rows.get("pending").deleteBlockedCode, null);
  assert.equal(rows.get("pending").deleteBlockedMessage, null);
  assert.equal(rows.get("bad").unreadable, true);
  assert.equal(rows.get("bad").orphan, false, "解析失败的日志不得被猜成可删孤儿");
  assert.equal(rows.get("bad").deleteBlocked, true);
  assert.equal(rows.get("bad").deleteBlockedCode, "UNREADABLE");
  assert.equal(rows.get("sess-a").deleteBlocked, false);
  assert.equal(stats.totals.count, 5);
  assert.equal(stats.totals.orphanCount, 1);
  assert.equal(stats.totals.pendingCount, 1);
  assert.equal(stats.totals.unreadableCount, 1);
  assert.equal(stats.totals.cacheCount, 1);
  assert.equal(stats.orphanCaches[0].sessionId, "ghost-cache");
});

test("仍在主会话下的子代理提前禁删，不再显示成待收养或未登记", async (t) => {
  const home = makeHome(t);
  writeTitledSession(home, "ws-a", "root", { type: "session", id: "root" }, "项目主会话");
  writeTitledSession(home, "ws-a", "child", {
    type: "session",
    id: "child",
    origin: "subagent",
    parentSession: "root",
    delegationDepth: 1,
    cwd: "D:\\fake",
  }, "一级子代理");
  writeTitledSession(home, "ws-a", "grandchild", {
    type: "session",
    id: "grandchild",
    origin: "subagent",
    parentSession: "child",
    delegationDepth: 2,
    cwd: "D:\\fake",
  }, "二级子代理");
  writeSession(home, "ws-a", "lost-child", {
    type: "session",
    id: "lost-child",
    origin: "subagent",
    parentSession: "missing-root",
    delegationDepth: 1,
    cwd: "D:\\fake",
  });
  const registry = {
    list: () => [{
      id: "ws-a",
      title: "工作区 A",
      sessionIds: ["root"],
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };

  const stats = await buildStats(ctxOf(registry));
  const rows = new Map(stats.sessions.map((row) => [row.sessionId, row]));
  const child = rows.get("child");
  const grandchild = rows.get("grandchild");
  const lost = rows.get("lost-child");

  assert.equal(child.origin, "subagent");
  assert.equal(child.parentSession, "root");
  assert.equal(child.parentExists, true);
  assert.equal(child.protectedChild, true);
  assert.equal(child.pendingAdoption, false, "有现存父会话的子代理不能归进待收养栏");
  assert.equal(child.orphan, false);
  assert.equal(child.deleteBlocked, true);
  assert.equal(child.deleteBlockedCode, "SUBAGENT_HAS_PARENT");
  assert.match(child.deleteBlockedMessage, /删除它的主会话/);
  assert.equal(child.parentTitle, "项目主会话");
  assert.equal(child.cascadeRootId, "root");
  assert.equal(child.cascadeRootTitle, "项目主会话");
  assert.equal(grandchild.protectedChild, true);
  assert.equal(grandchild.parentTitle, "一级子代理");
  assert.equal(grandchild.cascadeRootId, "root", "多级子代理也必须爬到同一个顶层删除入口");
  assert.equal(grandchild.cascadeRootTitle, "项目主会话");

  assert.equal(lost.parentExists, false);
  assert.equal(lost.protectedChild, false);
  assert.equal(lost.pendingAdoption, true, "父会话已不存在的未记账子代理回到正常收养路径");
  assert.equal(lost.deleteBlocked, false);
  assert.equal(lost.deleteBlockedCode, null);

  assert.equal(stats.totals.protectedCount, 2);
  assert.equal(stats.totals.protectedBytes, child.bytes + grandchild.bytes);
  assert.equal(stats.totals.pendingCount, 1);
  assert.equal(stats.totals.orphanCount, 0);
});

test("投影缓存只读统计；在线强删接口明确拒绝", async (t) => {
  const home = makeHome(t);
  const cache = writeProjCache(home, "ghost-cache");
  const orphans = await listOrphanCaches();
  assert.equal(orphans.length, 1);
  await assert.rejects(() => purgeCaches(), (error) => error.code === "CACHE_CLEANUP_DISABLED");
  await assert.rejects(
    () => dispatch(ctxOf(makeRegistry().registry), "caches", {}),
    (error) => error.code === "CACHE_CLEANUP_DISABLED",
  );
  assert.equal(fs.existsSync(cache), true);
});

test("前后端源码不再保留旧式强删、两段式 force 或按 path 分组", () => {
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const backend = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(client, /groupTitle\(workspaceByKey\.get\(groupKey\)\)/);
  assert.match(client, /row\.unreadable/);
  assert.match(client, /if \(!workspace\) return "未分组"/);
  assert.match(client, /className: "dsh-gardener-panel-overview"/);
  assert.match(
    client,
    /overviewNode,\s*listTools,\s*h\("div", \{ key: "scroll", className: "dsh-gardener-panel-scroll" \}, listContent\),\s*busyMask/,
  );
  assert.match(client, /blockedMessage\(row\) === null/);
  assert.match(client, /row\.deleteBlockedMessage/);
  assert.match(client, /if \(row\.deleteBlockedCode === "PENDING_ADOPTION"\) return null;/);
  assert.doesNotMatch(client, /pendingBar|totals\.pendingCount|不提供删除|重启 DSH 会自动归位/);
  assert.doesNotMatch(backend, /PENDING_ADOPTION/);
  assert.match(client, /className: rowDeleting \? "dsh-gardener-row-deleting" : undefined/);
  assert.match(client, /Array\.isArray\(deleting\.ids\)/);
  assert.doesNotMatch(client, /busy \? "读取中…" : "没有会话"/);
  assert.doesNotMatch(client, /titleByPath|rankByPath|onClick:\s*purgeCaches|SESSION_ACTIVE|force:\s*true/);
  assert.match(backend, /await registry\.deleteSession\(sessionId\)/);
  assert.doesNotMatch(backend, /removeTarget|\.rm\(|fsp\.unlink|registry\.archiveSession\(|detachSession\(/);
});

test("会话面板契约：折叠动画、顶部操作条、级联确认与删除遮罩", () => {
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

  // 分组是整行按钮 + 唯一 chevron，动画写在 grid-template-rows 上，不再用“已展开”文字标签。
  assert.match(client, /className: "dsh-gardener-group-toggle"/);
  assert.match(client, /"aria-expanded": !isCollapsed/);
  assert.match(client, /grid-template-rows 220ms/);
  assert.match(client, /\.dsh-gardener-group\.is-collapsed \.dsh-gardener-group-collapse\{grid-template-rows:0fr;opacity:0/);
  assert.match(client, /inert: isCollapsed \|\| undefined/);
  assert.doesNotMatch(client, /dsh-gardener-group-state/);

  // 顶部固定：展开/收起/全选/删除/刷新都在滚动区外的一排工具条里。
  assert.match(client, /className: "dsh-gardener-list-tools"/);
  assert.match(client, /className: "dsh-gardener-list-tools-end"/);
  assert.match(client, /className: "dsh-gardener-btn-soft"/);
  assert.ok(client.includes(
    '"padding:10px 24px 8px;border-top:1px solid var(--dsw-alias-border-l4);",\n'
    + '        "border-bottom:1px solid var(--dsw-alias-border-l4);}",',
  ));
  assert.ok(client.includes("const loadingToolbar = h("));
  assert.ok(client.includes('className: "dsh-gardener-list-tools dsh-gardener-skeleton-toolbar"'));
  for (const modifier of ["is-select", "is-expand", "is-delete", "is-refresh"]) {
    assert.ok(client.includes(`dsh-gardener-skeleton-button ${modifier}`));
  }
  const loadingToolbarStart = client.indexOf("const loadingToolbar = h(");
  const loadingMaskStart = client.indexOf("const loadingMask = error");
  assert.ok(loadingToolbarStart > 0 && loadingMaskStart > loadingToolbarStart);
  const loadingToolbarBlock = client.slice(loadingToolbarStart, loadingMaskStart);
  assert.equal(loadingToolbarBlock.includes("Button"), false);
  assert.equal(loadingToolbarBlock.includes("renderToolbar"), false);

  // 全选按钮用真正的方形多选框字形，并按“未选/部分选中/全选”切换；按钮仍等差宽。
  assert.match(client, /selectLabel: allSelectableSelected \? "取消全选" : "全部选中"/);
  assert.match(client, /selectionState: allSelectableSelected \? "checked" : \(selectedRows\.length > 0 \? "mixed" : "none"\)/);
  assert.match(client, /icon: checkboxGlyph\(controls\.selectionState \|\| "none"\)/);
  assert.equal((client.match(/checkboxGlyph\(/g) || []).length, 2);
  assert.ok(client.includes(".dsh-gardener-checkbox-glyph{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;"));
  assert.ok(client.includes(".dsh-gardener-checkbox-glyph.is-mixed::after{content:'';display:block;width:8px;height:2px;border-radius:1px;background:currentColor;}"));
  assert.ok(client.includes(".dsh-gardener-btn-select{box-sizing:border-box;flex:0 0 108px!important;width:108px!important;min-width:108px!important;"));
  assert.ok(client.includes("className: \"dsh-gardener-btn-soft dsh-gardener-btn-select\""));
  assert.match(client, /selectDisabled: actionsLocked \|\| selectableRows\.length === 0/);
  // 全部展开/收起用两枚独立 chevron：展开朝外、收起各自翻转朝内，不再旋转整枚对称图标。
  assert.match(client, /expandLabel: allExpanded \? "全部收起" : "全部展开"/);
  assert.match(client, /expandExpanded: allExpanded,/);
  assert.match(client, /icon: expandGlyph\(Boolean\(controls\.expandExpanded\)\)/);
  assert.equal((client.match(/expandGlyph\(/g) || []).length, 2);
  assert.equal(client.includes("ChevronsUpDownIcon"), false);
  assert.equal(client.includes("ChevronDownIcon"), false);
  assert.ok(client.includes('className: "dsh-gardener-expand-chevron dsh-gardener-expand-top"'));
  assert.ok(client.includes('className: "dsh-gardener-expand-chevron dsh-gardener-expand-bottom"'));
  assert.ok(client.includes('d: "M3.5 6.25 8 1.75l4.5 4.5"'));
  assert.ok(client.includes('d: "M3.5 9.75 8 14.25l4.5-4.5"'));
  assert.ok(client.includes(".dsh-gardener-expand-glyph svg{display:block;width:16px;height:16px;overflow:visible;}"));
  assert.ok(client.includes(".dsh-gardener-expand-chevron{fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;"));
  assert.ok(client.includes("transform-box:fill-box;transform-origin:center;transition:transform 220ms cubic-bezier(.2,.7,.3,1);}"));
  assert.ok(client.includes(".dsh-gardener-expand-glyph.is-expanded .dsh-gardener-expand-chevron{transform:rotate(180deg);}"));
  assert.equal(client.includes(".dsh-gardener-expand-glyph.is-expanded{transform:rotate(180deg);}"), false);
  assert.match(client, /expandDisabled: actionsLocked \|\| groupKeys\.length === 0/);
  assert.match(client, /onToggleExpand: \(\) => setAllGroups\(allExpanded\)/);
  assert.match(client, /const selectedRows = selectableRows\.filter\(\(row\) => selected\[row\.sessionId\]\)/);
  assert.match(client, /const allSelectableSelected = selectableRows\.length > 0/);
  assert.match(client, /const toggleAllSessions = \(\) =>/);
  assert.match(client, /if \(allSelectableSelected\) return \{\};/);

  // 底部操作栏整体移除；删除按钮常驻顶栏，没有选择时禁用，有选择时带上已选数量。
  assert.doesNotMatch(client, /renderFooter|dsh-gardener-panel-foot|dsh-gardener-foot-|selectionActions|"取消选择"/);
  assert.match(
    client,
    /deleteLabel: selectedIds\.length > 0 \? `删除选中 \(\$\{selectedIds\.length\}\)` : "删除选中"/,
  );
  assert.match(client, /deleteDisabled: actionsLocked \|\| selectedIds\.length === 0/);

  // 分组数量并入汇总行并排在会话数、大小之前，不再单独占工具条左侧。
  assert.ok(client.includes("`${groupKeys.length} 个分组 · ${totals.count} 个会话 · 共 ${fmtBytes(totals.bytes)}`"));
  assert.doesNotMatch(client, /dsh-gardener-list-tools-summary/);

  // 首次读取、错误重试和手动刷新统一进入整框骨架；顶部概览、工具栏、表头与会话行都带扫光。
  assert.match(client, /if \(!data \|\| \(loading && !deleting\)\) \{/);
  assert.ok(client.includes("background-color:var(--dsw-alias-bg-skeleton,var(--dsw-alias-interactive-bg-hover));"));
  assert.ok(client.includes("background-image:linear-gradient(100deg,transparent 20%,color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent) 42%,transparent 64%);"));
  assert.ok(client.includes("@keyframes dsh-gardener-skeleton-shimmer{from{background-position:100% 0}to{background-position:0% 0}}"));
  assert.match(client, /className: "dsh-gardener-panel-overview dsh-gardener-skeleton-overview"/);
  assert.match(client, /header,\s*loadingOverview,\s*loadingToolbar,\s*h\("div", \{ key: "scroll", className: "dsh-gardener-panel-scroll" \}, loading\),\s*loadingMask,/);
  assert.match(client, /className: "dsh-gardener-skeleton-table"/);
  assert.match(client, /className: "dsh-gardener-skeleton-thead"/);
  assert.match(client, /className: "dsh-gardener-skeleton-actions"/);
  assert.match(client, /className: "dsh-gardener-skeleton"/);
  assert.match(client, /const loadingLabel = "正在读取会话列表…";/);
  assert.match(client, /"aria-label": loadingLabel/);
  assert.match(client, /const skeletonGroups = \[3, 2, 1\]/);
  assert.equal((client.match(/正在读取会话列表…/g) || []).length, 1);
  assert.match(client, /className: "dsh-gardener-loading-stage"/);
  assert.match(client, /className: "dsh-gardener-loading-indicator"/);
  assert.match(client, /h\("div", \{ className: "dsh-gardener-skeleton" \}, skeletonGroups\)/);
  // 遮罩与提示挂在整扇面板（含 header）之下并居中，不再只覆盖滚动区；半透明模糊层拦截点击。
  assert.match(client, /const loadingMask = error\s*\? null\s*: h\(\s*"div",\s*\{\s*key: "loading-mask",\s*className: "dsh-gardener-loading-mask",\s*role: "status",/);
  assert.ok(client.includes(".dsh-gardener-loading-mask{position:absolute;inset:0;z-index:30;display:flex;align-items:center;justify-content:center;"));
  assert.ok(client.includes("pointer-events:auto;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 52%,transparent);"));
  assert.ok(client.includes("backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:dsh-gardener-mask-in 160ms ease-out both;}"));
  assert.ok(client.includes(".dsh-gardener-skeleton-toolbar{justify-content:space-between;pointer-events:none;}"));
  assert.ok(client.includes(".dsh-gardener-skeleton-button{width:108px;height:36px;border-radius:var(--dsw-radius-md);}"));
  assert.ok(client.includes(".dsh-gardener-skeleton-button.is-expand,.dsh-gardener-skeleton-button.is-delete{width:106px;}"));
  assert.ok(client.includes(".dsh-gardener-skeleton-button.is-refresh{width:57px;}"));
  assert.ok(client.includes(".dsh-gardener-skeleton-bar,.dsh-gardener-skeleton-box,.dsh-gardener-skeleton-pill,.dsh-gardener-skeleton-action,.dsh-gardener-skeleton-chevron,.dsh-gardener-skeleton-button{"));
  assert.equal(client.includes("position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:1;"), false);
  assert.ok(client.includes("pointer-events:none;white-space:nowrap;"));

  // loading 为自绘圆角方形：旋转外轮廓，大小号同形；删除后刷新仍保留整框忙碌遮罩，不额外画进度条。
  assert.match(client, /className: refreshStatus \? "dsh-gardener-btn-busy" : undefined/);
  assert.ok(client.includes('className: `dsh-gardener-spinner${small ? " dsh-gardener-spinner-sm" : ""}`'));
  assert.equal((client.match(/loadingSpinner\(/g) || []).length, 6);
  assert.equal(client.includes("StateDot"), false);
  assert.equal(client.includes("loadingDot"), false);
  assert.equal(client.includes("IconChecklistOutlineRegular"), false);
  assert.equal(client.includes("IconCheckCircleFillRegular"), false);
  assert.equal(client.includes("IconChevronsUpDownOutlineRegular"), false);
  assert.ok(client.includes(".dsh-gardener-spinner{box-sizing:border-box;width:24px;height:24px;flex:none;border-radius:7px;"));
  assert.ok(client.includes("border:2px solid color-mix(in srgb,currentColor 30%,transparent);border-top-color:currentColor;border-right-color:color-mix(in srgb,currentColor 62%,transparent);"));
  assert.ok(client.includes("animation:dsh-gardener-spin 760ms linear infinite;will-change:transform;}"));
  assert.ok(client.includes(".dsh-gardener-spinner-sm{width:16px;height:16px;border-radius:5px;}"));
  assert.equal(client.includes("border-radius:50%;"), false);
  assert.ok(client.includes("@keyframes dsh-gardener-spin{to{transform:rotate(360deg)}}"));
  assert.ok(client.includes(".dsh-gardener-spinner{animation-duration:1.6s;}"));
  assert.equal(client.includes("dsh-gardener-progress"), false);
  assert.equal(client.includes("dsh-gardener-skeleton-pulse"), false);
  assert.equal(client.includes("refreshProgress"), false);
  assert.equal(client.includes("dsh-gardener-dot-inherit"), false);
  assert.ok(client.includes(".dsh-gardener-btn-busy:disabled{opacity:.82!important;}"));
  // 三态字形使用宿主 CheckIcon 与官方复选框色板，避免另画一套勾形。
  assert.ok(client.includes("const CheckIcon = primitives ? primitives.IconCheckOutlineRegular : null;"));
  assert.match(client, /checked && CheckIcon \? h\(CheckIcon, \{ size: 12 \}\) : null/);
  assert.ok(client.includes("color:var(--dsw-alias-label-primary-foreground);"));
  assert.ok(client.includes("border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs);"));
  assert.match(client, /if \(!keepError\) setError\(null\);\s*\/\/|if \(!keepError\) setError\(null\);\s*try \{/);

  // 受保护子会话可选、可删，但实际删除入口必须是顶层父会话，并明确确认级联范围。
  assert.match(client, /const cascadeForRow = \(row\) =>/);
  assert.match(client, /删除该子会话需要连同父会话「\$\{cascade\.parentTitle\}」一起删除/);
  assert.match(client, /随父会话「\$\{cascade\.parentTitle\}」删除/);
  assert.match(client, /sessionId: entry\.rootId/);
  assert.match(client, /api\("delete", \{ sessionId: entry\.rootId \}\)/);
  assert.match(client, /api\("deleteMany", \{ sessionIds: targetIds \}\)/);

  // 删除/刷新前台任务完成前：确认框和面板遮罩都在；刷新结束后才关闭并弹成功 Toast。
  assert.match(client, /const deleteThenRefresh = async \(operation\) =>/);
  assert.match(client, /const refreshed = await refresh\(\{ keepError: Boolean\(failure\) \}\)/);
  assert.match(client, /className: "dsh-gardener-busy-mask"/);
  assert.match(client, /deleting\.label \|\| "正在处理…"/);
  assert.match(client, /if \(!refreshed\) return;\s*pushToast\(cascade \? "已连同父会话永久删除"/);
  assert.match(client, /if \(!refreshed\) return;\s*pushToast\(cascadeCount > 0 \? "已连同对应父会话永久删除"/);
});

test("活 Agent 删除失败：在确认框内按实际数量提示并列出分组与会话，不在面板顶部报错", () => {
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const backend = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");

  assert.ok(backend.includes(
    'const LIVE_AGENT_HELD_MESSAGE = "以上「1」个会话存在活Agent并持有写锁，导致删除失败;\\n请重启DSH后，以不进入对应会话的情况下再进行删除;";',
  ));
  assert.ok(client.includes(
    "return `以上「${count}」个会话存在活Agent并持有写锁，导致删除失败;\\n请重启DSH后，以不进入对应会话的情况下再进行删除;`;",
  ));
  assert.match(client, /throw attachLiveAgentTargets\(caught, failureTargets\)/);
  assert.doesNotMatch(client, /return \{\s*ok: false,\s*message: caught\?\.message/);
  assert.doesNotMatch(client, /outcome\.value\.ok/);
  assert.match(client, /setError\(describeDeleteFailure\(caught\)\)/);
  assert.match(client, /style: S\.deleteFailure/);
  assert.match(client, /style: S\.deleteFailureList/);
  assert.match(client, /"ul",\s*\{ style: S\.deleteFailureList \}/);
  assert.match(client, /`分组「\$\{row\.groupTitle\}」会话「\$\{row\.sessionTitle\}」`/);
  assert.match(client, /const details = failed\.map\(\(item\) => \(\{/);
  assert.match(client, /const liveFailures = details\.filter\(\(item\) => item\.code === "LIVE_AGENT_HELD"\)/);
  assert.match(client, /error\.liveAgentSessions = liveFailures\.map\(\(item\) => \(\{/);
  assert.match(client, /error\.code = liveFailures\.length === failed\.length \? "LIVE_AGENT_HELD" : "DELETE_PARTIAL"/);
  assert.match(client, /error\.otherFailures = otherFailures/);
  assert.match(client, /deleteFailure: \{[\s\S]*?background: "var\(--dsw-alias-interactive-bg-hover-danger\)"/);
  assert.doesNotMatch(client, /setError\(`(?:批量)?删除失败/);
  assert.match(client, /message = liveAgentHeldMessage\(liveAgentSessions\.length\)/);
  assert.match(client, /const hasError = isError \|\| Boolean\(error\)/);
  assert.match(client, /const footer = hasError\s*\? \[h\(Button, \{ key: "ack", variant: "primary", onClick: \(\) => settle\(false\) \}, "知道了"\)\]/);
  // 失败项必须是浏览器原生无序列表：保留 disc 圆点和缩进，不再用 flex 与
  // 手工 span 项目符号模拟列表；长列表仍可在错误块内滚动。
  assert.match(client, /deleteFailureList: \{\s*margin: "0",\s*padding: "0 0 0 18px",\s*listStyleType: "disc",\s*listStylePosition: "outside",\s*maxHeight: "180px",\s*overflowY: "auto",/);
  assert.doesNotMatch(client, /deleteFailureItem|deleteFailureBullet|listStyle: "none"/);
  assert.equal((client.match(/h\(\s*"li",\s*\{ key: `(?:live|other)-\$\{index\}` \},/g) || []).length, 2);
  assert.match(client, /deleteFailureMessage: \{\s*marginTop: "10px",\s*paddingTop: "10px",\s*borderTop: "1px solid color-mix\(in srgb,var\(--dsw-alias-state-error-primary\) 30%,transparent\)",\s*fontWeight: 500,\s*whiteSpace: "pre-line",/);
});

test("批量部分成功：Toast 汇总成功与失败数量，确认框保留各失败的会话名", () => {
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

  assert.match(
    client,
    /if \(failed\.length > 0\) \{\s*pushToast\(\s*`\$\{done\.length\} 个会话删除成功，\$\{failed\.length\} 个会话删除失败`,\s*\{ tone: "neutral" \},\s*\);\s*\}/,
  );
  assert.match(client, /toastState = \{ id: toastSeq, text, tone: options\.tone === "neutral" \? "neutral" : "success" \}/);
  assert.match(client, /tone: toast\.tone === "success" \? "success" : undefined/);
  assert.match(client, /`分组「\$\{row\.groupTitle\}」会话「\$\{row\.sessionTitle\}」：\$\{row\.message\}`/);
  assert.match(client, /\.\.\.error\.otherFailures\.map\(\(row, index\) => h\(/);
  assert.match(client, /另有 \$\{otherFailures\.length\} 个会话因其他原因删除失败，原因见上方列表。/);
});
