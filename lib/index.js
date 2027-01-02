/**
 * dsh-session-gardener — 服务端。
 *
 * DSH 0.4 起，永久删除的唯一入口是 workspaceRegistry.deleteSession()。
 * 它负责停止运行中的会话、取得写锁、删除子代理/侧对话后代、回收账本/归档/
 * 置顶引用并广播 workspace/session-deleted。插件不再自行归档、摘账本或 rm 会话。
 *
 * DSH 0.4.0-rc.2 的会话控制器恢复 Agent 时丢弃了 AgentHandle.dispose，空闲
 * 会话仍被本进程的活 Agent 持有写锁，官方删除因此会报 SessionAlreadyOwnedError。
 * 该版本的公开插件 API 没有按会话注销已存在 Agent 的入口；agent.scope.dispose()
 * 只停内部作用域，不会执行创建 Agent 时的外层 teardown，也不能释放写锁。
 * 因此，若官方事务报锁且本进程确有一个同 id 的活 Agent，只报告明确的宿主限制
 * LIVE_AGENT_HELD；找不到本进程活 Agent 时仍报 SESSION_BUSY，绝不解锁文件、
 * 强行删除或尝试停活。文件删除、后代级联、账本与归档同步始终只由官方完成。
 *
 * 投影缓存由 session-projcache 自己持有（0.4 为 per-record，写回在后台进行）。
 * 运行时直接删缓存文件既没有公开 API，也会与未落盘的写入竞争；残留条目由
 * 缓存身份校验自动失效。本插件只统计它们，不再提供运行时强删。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { updateServiceFromContext } from "./updater.js";
import { installManagerAdapter } from "./manager-adapter.js";

const name = "dsh-session-gardener";
const inject = ["webServer", "workspaceRegistry", "pluginManager"];
const ROUTE = "/session-gardener/api";
const CONFIG = {
  /** 单个请求体上限，防御性上限；正常请求只有几十字节。 */
  maxBody: 1024 * 1024,
};

const execFileAsync = promisify(execFile);

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

/** 自报版本，用来确认运行中的进程到底加载了哪一份代码。 */
function readOwnVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "unknown";
  }
}

function sessionsRoot() {
  return path.join(dshHome(), "sessions");
}

function projCacheDir() {
  return path.join(dshHome(), "storages", "session_projcache", "sessions");
}

async function safeReaddir(dir) {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

async function exists(target) {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try {
          total += (await fsp.stat(full)).size;
        } catch {
          /* 并发删除时忽略 */
        }
      }
    }
  }
  return total;
}

/**
 * DSH 的 `session.v4.jsonl.zstd` 不是单个 zstd 帧，而是**多帧容器**：
 * 第一帧只装 header 记录，之后每批事件一帧（见 dsh-session-persistence-jsonl
 * 的 `encodeFirst` → `Buffer.concat([headerFrame, eventFrame])`）。
 *
 * 关键：`zlib.zstdDecompressSync` 只解第一帧。在 Electron 版 Node 里实测，
 * 对 186 KB 的会话它只返回 210 字节（就那一行 header），流式 API 也一样。
 * 所以必须自己切帧边界，逐帧解压——算法照抄 DSH 的 `scanZstdFrames`。
 */
const ZSTD_MAGIC = 4247762216; // 0xFD2FB528，按小端读

/** 扫描完整帧的 [start, end)。遇到不完整/非法结构就停在已识别处。 */
function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return frames;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) return frames;
    offset += 4;
    if (offset === buffer.length) return frames;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) return frames; // 保留位非零 = 结构损坏
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes =
      contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeader = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeader) return frames;
    offset += remainingHeader;
    for (;;) {
      if (buffer.length - offset < 3) return frames;
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) return frames; // 保留块类型
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return frames;
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return frames;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/** 解一帧；失败返回 null，绝不因为一帧坏掉就放弃整个会话。 */
function decodeFrame(buffer, frame) {
  try {
    return zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * 读会话头 + 判断是否空白会话。
 *
 * 空白会话 = 一条 `turn/start` 都没有。点「新会话」但没发消息时，DSH 只写了
 * header 那一帧，没有事件帧。DSH 侧边栏对空白会话有过滤：只有「当前选中」的
 * 那一个才显示（`session.blank && id !== current` 直接返回 false），
 * 于是磁盘上有、侧边栏看不见——这正是「文件夹里 6 个、侧边栏 5 个」的成因。
 *
 * 解压失败按「非空白」处理：宁可少标，不可误标。
 */
function readSessionMeta(dir) {
  const fp = path.join(dir, "session.v4.jsonl.zstd");
  try {
    const buf = fs.readFileSync(fp);
    if (typeof zlib.zstdDecompressSync !== "function") {
      return { header: null, blank: false, turns: 0, frames: 0, lineCount: 0 };
    }
    const frames = scanZstdFrames(buf);
    // 没有可识别的帧结构（旧格式/单帧/损坏）：整体解一次兜底
    if (frames.length === 0) {
      const whole = buf.length === 0 ? null : decodeFrame(buf, { start: 0, end: buf.length });
      if (whole === null) return { header: null, blank: false, turns: 0, frames: 0, lineCount: 0 };
      return parseRecords(whole, 1);
    }
    let header = null;
    let turns = 0;
    let lineCount = 0;
    let decoded = 0;
    const titles = [];
    for (const frame of frames) {
      const plain = decodeFrame(buf, frame);
      if (plain === null) continue;
      decoded += 1;
      for (const line of plain.split("\n")) {
        if (line.length < 2) continue;
        lineCount += 1;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof record !== "object" || record === null) continue;
        if (header === null && record.type === "session") {
          header = record;
          continue;
        }
        if (record.type === "turn/start") {
          turns += 1;
          continue;
        }
        // 标题会随生成和用户重命名多次写入，取最后一条才准。
        if (record.type === "session/title") {
          const value = record.data && record.data.title;
          if (typeof value === "string" && value.trim() !== "") titles.push(value.trim());
        }
      }
    }
    return {
      header,
      title: titles.length > 0 ? titles[titles.length - 1] : null,
      blank: turns === 0,
      turns,
      frames: frames.length,
      decoded,
      lineCount,
    };
  } catch {
    return { header: null, title: null, blank: false, turns: 0, frames: 0, lineCount: 0 };
  }
}

/** 解析一整段 JSONL 文本。 */
function parseRecords(raw, frames) {
  let header = null;
  let turns = 0;
  let lineCount = 0;
  const titles = [];
  for (const line of raw.split("\n")) {
    if (line.length < 2) continue;
    lineCount += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    if (header === null && record.type === "session") {
      header = record;
      continue;
    }
    if (record.type === "turn/start") {
      turns += 1;
      continue;
    }
    if (record.type === "session/title") {
      const value = record.data && record.data.title;
      if (typeof value === "string" && value.trim() !== "") titles.push(value.trim());
    }
  }
  return {
    header,
    title: titles.length > 0 ? titles[titles.length - 1] : null,
    blank: turns === 0,
    turns,
    frames,
    lineCount,
  };
}

/** 流式解压：底层走 ZSTD_decompressStream，可连续解多帧（sync 版只解第一帧）。 */
function inflateAll(buf) {
  return new Promise((resolve, reject) => {
    if (typeof zlib.createZstdDecompress !== "function") {
      reject(new Error("createZstdDecompress 不可用"));
      return;
    }
    const chunks = [];
    const stream = zlib.createZstdDecompress();
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
    stream.end(buf);
  });
}

/** 只要头。保留给外部调用与测试。 */
function readHeader(dir) {
  return readSessionMeta(dir).header;
}

/**
 * 列会话目录。
 *
 * `adoptable` 是孤儿判定的核心：DSH 启动时 `bootstrap(headers)` 会按 header
 * 的 `cwd` 给未记账的会话新建工作区（见 dsh-workspace/lib/index.js 的收养分支）。
 * 所以「header 能读出 cwd」的会话迟早会被收回去，不算垃圾——不能当孤儿删。
 */
async function listSessions() {
  const root = sessionsRoot();
  const out = [];
  for (const wsName of await safeReaddir(root)) {
    const wsPath = path.join(root, wsName);
    const wsStat = await fsp.stat(wsPath).catch(() => null);
    if (wsStat === null || !wsStat.isDirectory()) continue;
    for (const sessionId of await safeReaddir(wsPath)) {
      const dir = path.join(wsPath, sessionId);
      const st = await fsp.stat(dir).catch(() => null);
      if (st === null || !st.isDirectory()) continue;
      const meta = readSessionMeta(dir);
      const header = meta.header;
      out.push({
        sessionId,
        workspaceDir: wsName,
        dir,
        bytes: await dirSize(dir),
        mtime: st.mtimeMs,
        depth: header?.delegationDepth ?? null,
        cwd: header?.cwd ?? null,
        createdAt: header?.createdAt ?? null,
        preset: header?.agentPreset ?? null,
        origin: typeof header?.origin === "string" ? header.origin : null,
        parentSession: typeof header?.parentSession === "string" && header.parentSession !== ""
          ? header.parentSession
          : null,
        hasHeader: header !== null,
        adoptable: header !== null && typeof header.cwd === "string" && header.cwd.trim() !== "",
        blank: meta.blank,
        turns: meta.turns,
        title: meta.title,
        frames: meta.frames ?? 0,
        lineCount: meta.lineCount,
      });
    }
  }
  return out;
}

/** 投影缓存里没有对应会话目录的残留条目，仅供统计；这里不删除任何文件。 */
async function listOrphanCaches() {
  const dir = projCacheDir();
  const sessionIds = new Set((await listSessions()).map((s) => s.sessionId));
  const out = [];
  for (const name of await safeReaddir(dir)) {
    if (!name.endsWith(".json")) continue;
    const sessionId = name.slice(0, -5);
    if (sessionIds.has(sessionId)) continue;
    const fp = path.join(dir, name);
    const st = await fsp.lstat(fp).catch(() => null);
    if (st === null) continue;
    out.push({ sessionId, path: fp, bytes: st.size, link: st.isSymbolicLink() });
  }
  return out;
}

/** 读取注册表：已记账的会话 id 集合 + 工作区视图。 */
function readRegistry(ctx) {
  const registry = ctx.workspaceRegistry;
  const accounted = new Map();
  const workspaces = [];
  for (const workspace of registry.list()) {
    // 0.4 的 WorkspaceEntity.sessionIds 会过滤掉不再有有效日志的账本残项；
    // 和侧边栏用同一份视图，避免把看不见的旧记录误当成“已登记”。
    const ids = workspace.sessionIds ?? [];
    const owner = { id: workspace.id, path: workspace.path ?? null };
    workspaces.push({
      id: workspace.id,
      path: workspace.path,
      title: workspace.title ?? path.basename(workspace.path ?? ""),
      sessionIds: [...ids],
    });
    for (const id of ids) {
      // 一个 Id 只属于一个工作区（DSH 的账本不变量）。保留首项以保证显示稳定。
      if (!accounted.has(id)) accounted.set(id, owner);
    }
  }
  return {
    accounted,
    workspaces,
    archived: new Set(registry.archivedSessionIds ?? []),
    pinned: new Set(registry.pinnedSessionIds ?? []),
  };
}

async function buildStats(ctx) {
  const reg = readRegistry(ctx);
  const sessions = await listSessions();
  const knownIds = new Set(sessions.map((s) => s.sessionId));
  const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));
  const cascadeRootOf = (session) => {
    let current = session;
    const seen = new Set([session.sessionId]);
    while (current.origin === "subagent" && current.parentSession !== null && current.parentSession !== undefined) {
      if (seen.has(current.parentSession)) return null;
      const parent = sessionById.get(current.parentSession);
      if (!parent) return null;
      seen.add(parent.sessionId);
      current = parent;
    }
    return current.sessionId === session.sessionId ? null : current;
  };
  const rows = sessions.map((s) => {
    const owner = reg.accounted.get(s.sessionId);
    const accounted = owner !== undefined;
    const parentExists = s.parentSession !== null && knownIds.has(s.parentSession);
    // 与官方 WorkspaceRegistry.deleteSession 的保护条件一致：只有仍然挂在
    // 现存父会话下的 subagent 不能作为删除入口；侧对话、已失去父会话的子代理
    // 以及普通根会话仍由官方事务处理。
    const protectedChild = s.origin === "subagent" && parentExists;
    // 未记账但 header 可读且有 cwd：DSH 可能把它收进工作区，整理面板只打
    // 「待收养」提示标签，不阻止用户主动删除。受父会话保护的子代理不走这条，
    // 它会随主会话整体删除。
    const pendingAdoption = !accounted && s.adoptable && !protectedChild;
    const cascadeRoot = protectedChild ? cascadeRootOf(s) : null;
    const directParent = s.parentSession !== null ? sessionById.get(s.parentSession) : null;
    // 可预知的禁删原因：UI 据此提前置灰并给出原因，而不是等用户点了才报错。
    // 运行中会话被「另一个 DSH 进程」持有的内核写锁无法在点删前可靠判断，
    // 仍由官方删除事务在点击时检查并返回 SESSION_BUSY。
    let blocked = null;
    if (!s.hasHeader) {
      blocked = {
        code: "UNREADABLE",
        message: "无法识别会话文件，无法安全确认删除范围，已禁用删除",
      };
    } else if (protectedChild) {
      blocked = {
        code: "SUBAGENT_HAS_PARENT",
        message: "该子会话的父会话仍然存在，请改为删除它的主会话（会自动包含子代理/侧对话后代）",
      };
    }
    return {
      sessionId: s.sessionId,
      workspaceDir: s.workspaceDir,
      workspaceId: owner?.id ?? null,
      workspacePath: owner?.path ?? null,
      bytes: s.bytes,
      mtime: s.mtime,
      depth: s.depth,
      cwd: s.cwd,
      createdAt: s.createdAt,
      preset: s.preset,
      origin: s.origin,
      parentSession: s.parentSession,
      parentExists,
      parentTitle: directParent?.title ?? null,
      protectedChild,
      cascadeRootId: cascadeRoot?.sessionId ?? null,
      cascadeRootTitle: cascadeRoot?.title ?? null,
      blank: s.blank,
      turns: s.turns,
      title: s.title,
      frames: s.frames,
      lineCount: s.lineCount,
      hasHeader: s.hasHeader,
      accounted,
      pendingAdoption,
      // 只把「能解出合法 header、确实未登记且无 cwd」的目录列为未登记会话。
      // 读不出 header（损坏、非 v4、未来格式）的目录不猜、不删。
      orphan: !accounted && s.hasHeader && !s.adoptable && !protectedChild,
      unreadable: !s.hasHeader,
      deleteBlocked: blocked !== null,
      deleteBlockedCode: blocked?.code ?? null,
      deleteBlockedMessage: blocked?.message ?? null,
      archived: reg.archived.has(s.sessionId),
      pinned: reg.pinned.has(s.sessionId),
      dir: s.dir,
    };
  });
  const orphans = rows.filter((r) => r.orphan);
  const pending = rows.filter((r) => r.pendingAdoption);
  const protectedChildren = rows.filter((r) => r.protectedChild);
  const blanks = rows.filter((r) => r.blank);
  const caches = await listOrphanCaches();
  return {
    workspaces: reg.workspaces,
    sessions: rows,
    orphans,
    pending,
    orphanCaches: caches,
    totals: {
      count: rows.length,
      bytes: rows.reduce((sum, r) => sum + r.bytes, 0),
      orphanCount: orphans.length,
      orphanBytes: orphans.reduce((sum, r) => sum + r.bytes, 0),
      pendingCount: pending.length,
      pendingBytes: pending.reduce((sum, r) => sum + r.bytes, 0),
      protectedCount: protectedChildren.length,
      protectedBytes: protectedChildren.reduce((sum, r) => sum + r.bytes, 0),
      blankCount: blanks.length,
      blankBytes: blanks.reduce((sum, r) => sum + r.bytes, 0),
      unreadableCount: rows.filter((r) => r.unreadable).length,
      cacheCount: caches.length,
      cacheBytes: caches.reduce((sum, r) => sum + r.bytes, 0),
      archivedCount: rows.filter((r) => r.archived).length,
    },
    // 面板统计的是 sessions/ 下的东西，标题就该显示 sessions 目录，
    // 不是 DSH_HOME 本身（那里还有 profiles、storages、node_modules 等）。
    root: sessionsRoot(),
    home: dshHome(),
  };
}

function codedError(code, message, detail, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  error.detail = detail ?? null;
  return error;
}

const DELETE_ERROR_CODES = {
  WorkspaceUnknownSessionError: ["SESSION_NOT_FOUND", "会话不存在，可能已被删除，或 DSH 尚未识别该会话"],
  WorkspaceSessionDeleteOriginError: ["SUBAGENT_HAS_PARENT", "该子会话的父会话仍然存在，请改为删除它的主会话（会自动包含子代理/侧对话后代）"],
  WorkspaceSessionDeleteUnsupportedError: ["DELETE_UNSUPPORTED", "当前 DSH 会话存储不支持永久删除"],
  WorkspaceSessionReleaseTimeoutError: ["RELEASE_TIMEOUT", "会话未能在限定时间内停止并释放写锁，请稍后重试"],
  SessionAlreadyOwnedError: ["SESSION_BUSY", "另一个 DSH 进程正持有该会话的写锁，请关闭占用它的进程后重试"],
  WorkspaceSessionDeleteFailedError: ["DELETE_FAILED", "DSH 未能删净该会话；部分记录可能仍存在，请刷新后重试"],
};

const LIVE_AGENT_HELD_MESSAGE = "以上「1」个会话存在活Agent并持有写锁，导致删除失败;\n请重启DSH后，以不进入对应会话的情况下再进行删除;";

/** 把 DSH 的类名稳定性转换成前端可展示的错误；不吞掉原始 detail。 */
function normalizeDeleteError(error) {
  const raw = String(error?.message ?? error);
  const mapped = DELETE_ERROR_CODES[error?.name];
  if (mapped !== undefined) return codedError(mapped[0], mapped[1], raw, error);
  // 保留已经编码过的错误（例如测试替身或 DSH 将来补充的 code）。
  if (typeof error?.code === "string" && error.code !== "") {
    return codedError(error.code, raw, raw, error);
  }
  return codedError("DELETE_FAILED", `删除失败：${raw}`, raw, error);
}

/**
 * 永久删除一个会话及其后代会话。全部交给 DSH 的官方删除事务。
 *
 * force 仅为兼容旧版前端保留，已经没有「先拒绝、再强删」两段式：官方入口
 * 本身就会停止活动、等待释放并取得写锁，因此活跃会话也必须先告知用户。
 * @returns {{sessionId: string, deleted: true, deletedIds: string[]}}
 */
async function purgeOne(ctx, sessionId, _force) {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw codedError("BAD_REQUEST", "sessionId 不能为空");
  }
  const registry = ctx.workspaceRegistry;
  if (typeof registry?.deleteSession !== "function") {
    throw codedError("UNSUPPORTED", "当前 DSH 的 workspaceRegistry 没有 deleteSession，请升级或更换 DSH 版本");
  }
  try {
    const deleted = await registry.deleteSession(sessionId);
    const deletedIds = Array.isArray(deleted) ? [...deleted] : [];
    return { sessionId, deleted: true, deletedIds };
  } catch (error) {
    // 只有官方事务亲自报写锁冲突时，才有必要判断锁是不是本进程的活 Agent
    // 持有的。诊断只读 {}，不碰 Agent 或作用域，也不重试官方事务。
    if (error?.name === "SessionAlreadyOwnedError" && hasOwnLiveAgent(ctx, sessionId)) {
      const raw = String(error?.message ?? error);
      throw codedError(
        "LIVE_AGENT_HELD",
        LIVE_AGENT_HELD_MESSAGE,
        raw,
        error,
      );
    }
    throw normalizeDeleteError(error);
  }
}

/**
 * 只读诊断：本进程 agents 注册表中是否有同 id 的活 Agent。
 *
 * 不能拿它来“停活”：DSH 0.4.0-rc.2 的 AgentRegistry 只公开 get()，返回的
 * Agent 没有 factory 闭包里的 handle.dispose；其 scope.dispose() 也不是
 * 注销入口。缺少 ctx.get/agents 或访问抛错时按未发现处理，保留官方删除的
 * 原始错误分类。
 */
function hasOwnLiveAgent(ctx, sessionId) {
  try {
    const agents = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
    if (typeof agents?.get !== "function") return false;
    const agent = agents.get(sessionId);
    return agent !== undefined && agent !== null && agent.id === sessionId;
  } catch {
    return false;
  }
}

/**
 * 清理「未登记且无 cwd」的合法会话目录，仍然必须走官方 deleteSession。
 * 能被收养的（header 有 cwd）跳过；损坏/无法解析的目录跳过；刚被前一项
 * 级联删除的会话视为已清理。不再直接 rm 任何会话目录或缓存。
 */
async function purgeOrphans(ctx, only) {
  const reg = readRegistry(ctx);
  const wanted = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
  // DSH 只允许从一个后代树的根发起永久删除，父会话会连同后代一起清掉。
  // 按深度从浅到深处理：先删父，随后子会话返回 SESSION_NOT_FOUND 正是已随父清理。
  const sessions = (await listSessions()).sort((a, b) => (a.depth ?? Number.MAX_SAFE_INTEGER) - (b.depth ?? Number.MAX_SAFE_INTEGER));
  const results = [];
  for (const session of sessions) {
    if (wanted !== null && !wanted.has(session.sessionId)) continue;
    if (reg.accounted.has(session.sessionId)) {
      results.push({ sessionId: session.sessionId, skipped: "accounted" });
      continue;
    }
    if (session.adoptable) {
      results.push({ sessionId: session.sessionId, skipped: "adoptable" });
      continue;
    }
    if (!session.hasHeader) {
      results.push({ sessionId: session.sessionId, skipped: "unreadable" });
      continue;
    }
    try {
      const result = await purgeOne(ctx, session.sessionId);
      results.push({
        sessionId: session.sessionId,
        removed: "session",
        deletedIds: result.deletedIds,
        bytes: session.bytes,
      });
    } catch (error) {
      if (error?.code === "SESSION_NOT_FOUND") {
        results.push({ sessionId: session.sessionId, skipped: "already-gone" });
      } else {
        results.push({ sessionId: session.sessionId, error: error?.message ?? String(error), code: error?.code ?? "ERROR" });
      }
    }
  }
  return results;
}

/**
 * DSH 0.4 的缓存写回在后台进行，且没有删除 API。清理按钮已下线：这里故意
 * 抛错，防止旧前端或 API 调用误以为仍可在线强删。残留缓存会由缓存身份校验失效。
 */
async function purgeCaches() {
  throw codedError(
    "CACHE_CLEANUP_DISABLED",
    "DSH 0.4 的投影缓存在后台写回且没有删除 API；为避免与运行中的写入竞争，不再在线强删缓存。残留条目会在读取时自动失效。",
  );
}

/** 在系统文件管理器里打开一个目录。explorer 成功也可能返回非零退出码，故吞错。 */
async function openDirectory(target) {
  try {
    if (process.platform === "win32") {
      await execFileAsync("explorer.exe", [target]);
    } else if (process.platform === "darwin") {
      await execFileAsync("open", [target]);
    } else {
      await execFileAsync("xdg-open", [target]);
    }
  } catch {
    /* 已打开与否都无法确认，交给前端提示已请求 */
  }
  return { dir: target };
}

/** 打开 sessions 根目录本身（面板标题旁那个按钮）。 */
async function revealRoot() {
  const root = sessionsRoot();
  await mkdirSafe(root);
  return openDirectory(root);
}

async function mkdirSafe(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch {
    /* 已存在或无权创建，后续打开会自己报错 */
  }
}

/** 在系统文件管理器里定位会话目录（Windows 用 /select 高亮那一项）。 */
async function revealSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") {
    const error = new Error("sessionId 不能为空");
    error.code = "BAD_REQUEST";
    throw error;
  }
  let target = null;
  for (const wsName of await safeReaddir(sessionsRoot())) {
    const candidate = path.join(sessionsRoot(), wsName, sessionId);
    if (await exists(candidate)) {
      target = candidate;
      break;
    }
  }
  if (target === null) {
    const error = new Error("找不到该会话目录");
    error.code = "NOT_FOUND";
    throw error;
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync("explorer.exe", [`/select,${target}`]);
    } else if (process.platform === "darwin") {
      await execFileAsync("open", ["-R", target]);
    } else {
      await execFileAsync("xdg-open", [path.dirname(target)]);
    }
  } catch {
    /* 已打开与否都无法确认，交给前端提示已请求 */
  }
  return { sessionId, dir: target };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > CONFIG.maxBody) reject(new Error("请求体过大"));
    });
    req.on("end", () => {
      if (body.trim() === "") return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON: ${error.message}`));
      }
    });
    req.on("error", reject);
  });
}

async function dispatch(ctx, method, args) {
  switch (method) {
    case "ping":
      return {
        ok: true,
        home: dshHome(),
        version: readOwnVersion(),
        zstd: typeof zlib.zstdDecompressSync === "function",
        node: process.versions.node,
      };
    case "stats":
      return buildStats(ctx);
    case "delete":
      // 旧前端可能还带 force；官方 deleteSession 本身就是会停活的唯一事务。
      return purgeOne(ctx, args.sessionId);
    case "deleteMany": {
      const ids = Array.isArray(args.sessionIds) ? args.sessionIds : [];
      const done = [];
      const failed = [];
      const deferred = [];
      for (const id of ids) {
        try {
          done.push(await purgeOne(ctx, id));
        } catch (error) {
          if (error?.code === "SESSION_NOT_FOUND") {
            // 同批的父会话先删掉了它，或它已经不存在：对调用方而言目标已消失。
            done.push({ sessionId: id, deleted: false, alreadyGone: true, deletedIds: [] });
          } else if (error?.code === "SUBAGENT_HAS_PARENT") {
            // 它的主会话可能排在后面；全部删完后再试一次，仍失败才算失败。
            deferred.push(id);
          } else {
            failed.push({ sessionId: id, code: error?.code ?? "ERROR", message: String(error?.message ?? error) });
          }
        }
      }
      for (const id of deferred) {
        try {
          done.push(await purgeOne(ctx, id));
        } catch (error) {
          if (error?.code === "SESSION_NOT_FOUND") {
            done.push({ sessionId: id, deleted: false, alreadyGone: true, deletedIds: [] });
          } else {
            failed.push({ sessionId: id, code: error?.code ?? "ERROR", message: String(error?.message ?? error) });
          }
        }
      }
      return { done, failed };
    }
    case "orphans":
      return purgeOrphans(ctx, args.sessionIds);
    case "caches":
      return purgeCaches();
    case "reveal":
      return revealSession(String(args.sessionId || ""));
    case "revealRoot":
      return revealRoot();
    case "updateCheck":
      return updateServiceFromContext(ctx).check();
    case "updateStatus":
      return updateServiceFromContext(ctx).status();
    case "updateStart":
      return updateServiceFromContext(ctx).start(args);
    case "probe": {
      // 诊断：对比 sync 与流式解压同一个文件，确认运行时 zlib 的实际行为。
      const resolved = path.resolve(String(args.path || ""));
      if (!resolved.startsWith(path.resolve(sessionsRoot()))) {
        const error = new Error("只允许探测 sessions 目录内的文件");
        error.code = "BAD_REQUEST";
        throw error;
      }
      const buf = await fsp.readFile(resolved);
      const out = {
        compressed: buf.length,
        hasStream: typeof zlib.createZstdDecompress,
        fnSource: String(zlib.zstdDecompressSync).slice(0, 160),
        syncLen: -1,
        syncError: null,
        streamLen: -1,
        streamError: null,
      };
      try {
        out.syncLen = zlib.zstdDecompressSync(buf).length;
      } catch (error) {
        out.syncError = String(error?.message ?? error);
      }
      try {
        out.streamLen = (await inflateAll(buf)).length;
      } catch (error) {
        out.streamError = String(error?.message ?? error);
      }
      return out;
    }
    default: {
      const error = new Error(`未知方法: ${String(method)}`);
      error.code = "BAD_METHOD";
      throw error;
    }
  }
}

function apply(ctx) {
  // 官方插件页只对 registry 依赖显示“版本信息 / 检查更新”。把本插件在 GitHub 上的
  // 发布通道适配到官方 pluginManager 的三个方法，更新界面完全复用官方弹窗与进度状态。
  ctx.effect(
    () => installManagerAdapter(ctx.get("pluginManager"), updateServiceFromContext(ctx)),
    "dsh-session-gardener: official plugin manager update bridge",
  );
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "prefix",
        path: ROUTE,
        handler: async (req, res) => {
          const send = (payload) => {
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(payload));
          };
          if (req.method !== "POST") {
            res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, code: "METHOD_NOT_ALLOWED", error: "只接受 POST" }));
            return;
          }
          try {
            const body = await readJsonBody(req);
            const result = await dispatch(ctx, body.method, body.args ?? {});
            send({ ok: true, result });
          } catch (error) {
            send({
              ok: false,
              code: error?.code ?? "ERROR",
              error: String(error?.message ?? error),
              detail: error?.detail ?? null,
            });
          }
        },
      }),
    "dsh-session-gardener: /session-gardener/api routes",
  );
}

export {
  name,
  inject,
  apply,
  buildStats,
  dispatch,
  purgeOne,
  hasOwnLiveAgent,
  purgeOrphans,
  purgeCaches,
  listOrphanCaches,
  readSessionMeta,
  readHeader,
  updateServiceFromContext,
};
