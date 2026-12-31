/**
 * dsh-session-gardener — 自更新。
 *
 * 更新来源参考本机插件 dsh-purge-community 的做法：
 *   1. 优先正式 GitHub Release（固定 tag、固定官方资产 URL、SHA-256 校验）；
 *   2. 仓库还没有可用正式版时，回退到 main 的固定 commit 源码快照；
 *   3. 先把安装包下载到本地并校验 SHA-256、归档路径、包名、版本和仓库身份，
 *      校验通过后才备份、卸载旧版并安装本地包；
 *   4. 真正的卸载/安装仍交给 DSH 0.4 的 pluginManager，失败时自动装回备份。
 * 不在插件里直接改 profile 或 node_modules。
 *
 * 自更新会把正在运行的插件卸载掉，所以进度写入 DSH_HOME，并在进程级共享；
 * 新加载出来的后端仍能读到同一次更新的结果。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const PACKAGE_NAME = "dsh-session-gardener";
export const REPOSITORY = Object.freeze({ owner: "695132071", name: "dsh-session-gardener" });

const SCHEMA = 1;
const FETCH_TIMEOUT_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_DIAGNOSTIC = 4_000;
const SHARED_KEY = Symbol.for("dsh-session-gardener.updater.shared.v1");
const RELEASES_PER_PAGE = 20;
const REPOSITORY_URLS = Object.freeze([
  `git+https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}.git`,
  `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}.git`,
]);
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export class GardenerUpdateError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = "GardenerUpdateError";
    this.code = code;
    this.detail = detail === null ? null : clip(detail, MAX_DIAGNOSTIC);
  }
}

function clip(value, limit = MAX_DIAGNOSTIC) {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function messageOf(error) {
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return String(error);
}

// ---------------------------------------------------------------- versions

/** @returns {{major:number,minor:number,patch:number,prerelease:string[]}|null} */
export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = VERSION_PATTERN.exec(value.trim().replace(/^v(?=\d)/i, ""));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** @returns {number|null} null when either side is not a semantic version. */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate, installed) {
  const order = compareVersions(candidate, installed);
  if (order === null) {
    throw new GardenerUpdateError(
      "UPDATE_VERSION_INVALID",
      `无法比较版本号：${String(candidate)} / ${String(installed)}`,
    );
  }
  return order > 0;
}

// --------------------------------------------------------------- transport

function githubHeaders() {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": `${PACKAGE_NAME}-updater`,
    "cache-control": "no-cache",
  };
}

async function fetchText(fetchImpl, url, headers, label) {
  if (typeof fetchImpl !== "function") {
    throw new GardenerUpdateError("UPDATE_FETCH_UNAVAILABLE", "当前 Node 运行时不支持 fetch，无法检查更新");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetchImpl(url, { headers, redirect: "follow", signal: controller.signal });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new GardenerUpdateError(
        timedOut ? "UPDATE_CHECK_TIMEOUT" : "UPDATE_CHECK_FAILED",
        timedOut ? `${label}超时（${FETCH_TIMEOUT_MS / 1000} 秒）` : `无法连接 ${label}：${messageOf(error)}`,
        messageOf(error),
      );
    }
    let text;
    try {
      text = await response.text();
    } catch (error) {
      throw new GardenerUpdateError(
        controller.signal.aborted ? "UPDATE_CHECK_TIMEOUT" : "UPDATE_CHECK_FAILED",
        `${label}响应读取失败：${messageOf(error)}`,
        messageOf(error),
      );
    }
    if (!response.ok) {
      let hint = "";
      if (response.status === 403 && /rate limit/i.test(text)) {
        hint = "（GitHub 未登录请求可能触发了频率限制，请稍后再试）";
      } else if (response.status === 404) {
        hint = "（仓库或 main 分支暂不可用）";
      }
      throw new GardenerUpdateError(
        "UPDATE_CHECK_FAILED",
        `${label}返回 HTTP ${response.status}${hint}`,
        clip(text, 1_200),
      );
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(fetchImpl, url, headers, label) {
  const text = await fetchText(fetchImpl, url, headers, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", `${label}不是合法 JSON`, messageOf(error));
  }
}

function downloadHeaders() {
  return {
    accept: "application/octet-stream",
    "user-agent": `${PACKAGE_NAME}-updater`,
    "cache-control": "no-cache",
  };
}

async function fetchArchiveBytes(fetchImpl, url, { label, maxBytes = MAX_DOWNLOAD_BYTES }) {
  if (typeof fetchImpl !== "function") {
    throw new GardenerUpdateError("UPDATE_FETCH_UNAVAILABLE", "当前 Node 运行时不支持 fetch，无法下载更新");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: downloadHeaders(),
        redirect: "follow",
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new GardenerUpdateError(
        timedOut ? "UPDATE_DOWNLOAD_TIMEOUT" : "UPDATE_DOWNLOAD_FAILED",
        timedOut ? `下载${label}超时（${DOWNLOAD_TIMEOUT_MS / 1000} 秒）` : `无法下载${label}：${messageOf(error)}`,
        messageOf(error),
      );
    }
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new GardenerUpdateError(
        "UPDATE_DOWNLOAD_TOO_LARGE",
        `${label}体积超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB），已拒绝下载`,
        `Content-Length=${declared}`,
      );
    }
    let bytes;
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new GardenerUpdateError(
        timedOut ? "UPDATE_DOWNLOAD_TIMEOUT" : "UPDATE_DOWNLOAD_FAILED",
        `${label}响应读取失败：${messageOf(error)}`,
        messageOf(error),
      );
    }
    if (!response.ok) {
      throw new GardenerUpdateError(
        "UPDATE_DOWNLOAD_FAILED",
        `${label}返回 HTTP ${response.status}`,
        clip(bytes.toString("utf8"), 1_200),
      );
    }
    if (bytes.length === 0) {
      throw new GardenerUpdateError("UPDATE_DOWNLOAD_FAILED", `${label}为空文件`);
    }
    if (bytes.length > maxBytes) {
      throw new GardenerUpdateError(
        "UPDATE_DOWNLOAD_TOO_LARGE",
        `${label}体积超过安全上限（${Math.round(maxBytes / 1024 / 1024)} MiB），已拒绝`,
        `实际 ${bytes.length} 字节`,
      );
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

export function artifactUrl(sha) {
  // 必须以 .tar.gz 结尾：pluginManager.parseInstallSpec 只把这种 URL 识别为 tarball。
  // GitHub 会把这个归档地址重定向到 codeload 的同一 commit 快照。
  return `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/archive/${sha}.tar.gz`;
}

export function commitUrl(sha) {
  return `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/commit/${sha}`;
}

function validateRemoteManifest(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", "远端 package.json 结构无效");
  }
  if (manifest.name !== PACKAGE_NAME) {
    throw new GardenerUpdateError(
      "UPDATE_REMOTE_INVALID",
      `远端包名不是 ${PACKAGE_NAME}`,
      `实际为 ${String(manifest.name)}`,
    );
  }
  if (parseVersion(manifest.version) === null) {
    throw new GardenerUpdateError(
      "UPDATE_REMOTE_INVALID",
      "远端 package.json 的 version 不是合法 semver",
      String(manifest.version),
    );
  }
  if (!manifest.dsh || typeof manifest.dsh !== "object" || !manifest.dsh.bundle || typeof manifest.dsh.bundle !== "object") {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", "远端包没有声明 dsh.bundle，不能作为插件安装");
  }
  return manifest;
}

export function releaseAssetUrl(tag, assetName) {
  return `https://github.com/${REPOSITORY.owner}/${REPOSITORY.name}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

export function releaseChecksumsUrl(tag) {
  return releaseAssetUrl(tag, "SHA256SUMS.txt");
}

function stableReleaseVersion(release) {
  if (!release || typeof release !== "object" || release.draft !== false || release.prerelease !== false) return null;
  if (typeof release.tag_name !== "string") return null;
  const match = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(release.tag_name);
  return match ? match[1] : null;
}

function checksumFromSums(text, assetName) {
  let found = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(line);
    if (!match || match[2] !== assetName) continue;
    const digest = match[1].toLowerCase();
    if (found !== null && found !== digest) {
      throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", `SHA256SUMS.txt 中 ${assetName} 的校验值不一致`);
    }
    found = digest;
  }
  if (found === null) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", `SHA256SUMS.txt 中没有 ${assetName} 的 SHA-256 校验值`);
  }
  return found;
}

/**
 * 正式版本是首选：tag 必须固定，资产只能来自本仓库的官方 release 下载地址。
 * 校验值优先取同版本官方 SHA256SUMS.txt；没有清单时使用 GitHub 资产 digest。
 * 找不到比当前版本新的正式版时返回 null，由 main 快照作为开发通道兜底。
 */
async function readOfficialRelease({ currentVersion, fetchImpl }) {
  const apiBase = `https://api.github.com/repos/${REPOSITORY.owner}/${REPOSITORY.name}`;
  const releases = await fetchJson(
    fetchImpl,
    `${apiBase}/releases?per_page=${RELEASES_PER_PAGE}`,
    githubHeaders(),
    "GitHub 发行列表",
  );
  if (!Array.isArray(releases)) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", "GitHub 返回的发行列表结构无效");
  }
  const candidates = releases
    .map((release) => ({ release, version: stableReleaseVersion(release) }))
    .filter(({ release, version }) => version !== null && isNewerVersion(version, currentVersion))
    .sort((left, right) => compareVersions(right.version, left.version));
  if (candidates.length === 0) return null;

  const { release, version } = candidates[0];
  const tag = release.tag_name;
  const assetName = `${PACKAGE_NAME}-${version}.tgz`;
  const expectedAssetUrl = releaseAssetUrl(tag, assetName);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((candidate) => candidate?.name === assetName);
  if (!asset || asset.browser_download_url !== expectedAssetUrl) {
    throw new GardenerUpdateError(
      "UPDATE_REMOTE_INVALID",
      `正式版 v${version} 缺少官方地址的安装包 ${assetName}，已拒绝更新`,
      asset ? `实际资产地址：${String(asset.browser_download_url)}` : "发行中没有该资产",
    );
  }
  const declaredSize = Number(asset.size);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_DOWNLOAD_BYTES) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", `正式版安装包超过 ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MiB 上限`);
  }

  const sumsAsset = assets.find((candidate) => candidate?.name === "SHA256SUMS.txt");
  const expectedSumsUrl = releaseChecksumsUrl(tag);
  let checksumUrl = null;
  let sha256;
  if (sumsAsset) {
    if (sumsAsset.browser_download_url !== expectedSumsUrl) {
      throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", "正式版的 SHA256SUMS.txt 地址不属于本仓库官方 release");
    }
    const checksumText = await fetchText(fetchImpl, expectedSumsUrl, downloadHeaders(), "发行包校验清单");
    sha256 = checksumFromSums(checksumText, assetName);
    checksumUrl = expectedSumsUrl;
  } else {
    const match = typeof asset.digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest) : null;
    if (!match) {
      throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", `正式版 v${version} 没有可用的 SHA-256 校验值，已拒绝更新`);
    }
    sha256 = match[1].toLowerCase();
  }

  const body = typeof release.body === "string" ? release.body : "";
  const firstLine = body.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  return {
    status: "available",
    channel: "release",
    currentVersion,
    latestVersion: version,
    tag,
    sha: null,
    sha256,
    assetName,
    assetUrl: expectedAssetUrl,
    checksumUrl,
    notes: clip(firstLine, 300),
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
    releaseUrl: typeof release.html_url === "string" ? release.html_url : null,
  };
}

/**
 * 没有正式版时回退到 main：读取当前 commit，再按同一 commit 读取 package.json。
 * 远端版本必须严格大于当前版本；main 上修了代码但没升版本不会被当成更新。
 */
async function readMainSnapshot(currentVersion, fetchImpl) {
  const apiBase = `https://api.github.com/repos/${REPOSITORY.owner}/${REPOSITORY.name}`;
  const commit = await fetchJson(
    fetchImpl,
    `${apiBase}/commits/main`,
    githubHeaders(),
    "GitHub 提交信息",
  );
  const sha = typeof commit?.sha === "string" ? commit.sha.toLowerCase() : "";
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new GardenerUpdateError("UPDATE_REMOTE_INVALID", "GitHub 返回的 commit SHA 无效", String(commit?.sha));
  }
  // 固定到同一个 SHA 读清单。走 GitHub API 的 contents 端点而不是 raw.githubusercontent.com：
  // 后者在部分网络下不可达；API 和后面的 codeload 下载通道是两套独立入口。
  const contentsUrl = `${apiBase}/contents/package.json?ref=${sha}`;
  const manifest = validateRemoteManifest(await fetchJson(
    fetchImpl,
    contentsUrl,
    { ...githubHeaders(), accept: "application/vnd.github.raw+json" },
    "远端 package.json",
  ));
  const latestVersion = manifest.version;
  const available = isNewerVersion(latestVersion, currentVersion);
  const commitMessage = typeof commit?.commit?.message === "string" ? commit.commit.message : "";
  return {
    status: available ? "available" : "up-to-date",
    channel: "main",
    currentVersion,
    latestVersion,
    tag: null,
    sha,
    sha256: null,
    assetName: null,
    assetUrl: null,
    checksumUrl: null,
    notes: clip(commitMessage.split(/\r?\n/, 1)[0].trim(), 300),
    publishedAt: typeof commit?.commit?.committer?.date === "string" ? commit.commit.committer.date : null,
    releaseUrl: null,
  };
}

export async function checkForUpdate({ currentVersion, fetchImpl = globalThis.fetch, now = Date.now }) {
  if (parseVersion(currentVersion) === null) {
    throw new GardenerUpdateError("UPDATE_VERSION_INVALID", `当前插件版本无法识别：${String(currentVersion)}`);
  }
  const release = await readOfficialRelease({ currentVersion, fetchImpl });
  const result = release || await readMainSnapshot(currentVersion, fetchImpl);
  return {
    ...result,
    checkedAt: new Date(now()).toISOString(),
    commitUrl: result.sha ? commitUrl(result.sha) : null,
  };
}

// -------------------------------------------------------------- archives

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function archiveError(message, detail = null) {
  return new GardenerUpdateError("UPDATE_ARCHIVE_INVALID", message, detail);
}

function normalizeArchiveEntryName(rawName) {
  if (typeof rawName !== "string" || rawName.length === 0 || rawName.includes("\0")
    || rawName.includes("\\") || rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw archiveError("安装包包含不安全的绝对路径或非法字符", String(rawName).slice(0, 300));
  }
  const isDirectory = rawName.endsWith("/");
  const body = isDirectory ? rawName.slice(0, -1) : rawName;
  const parts = body.split("/");
  if (!body || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw archiveError("安装包包含空路径、. 或 .. 路径段", rawName.slice(0, 300));
  }
  return { path: parts.join("/"), isDirectory };
}

function readTarOctal(header, offset, length, label) {
  const field = header.subarray(offset, offset + length);
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    throw archiveError(`安装包 tar 头使用了不支持的 ${label} 编码`);
  }
  const text = field.toString("ascii").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw archiveError(`安装包 tar 头的 ${label} 不是八进制数`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw archiveError(`安装包 tar 头的 ${label} 数值无效`);
  return value;
}

function readTarString(header, offset, length) {
  const bytes = header.subarray(offset, offset + length);
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? bytes.length : end).toString("utf8");
}

function parsePaxPath(data) {
  const result = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw archiveError("安装包 PAX 扩展头格式无效");
    const lengthText = data.subarray(offset, space).toString("ascii");
    if (!/^\d+$/.test(lengthText)) throw archiveError("安装包 PAX 扩展头长度无效");
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || length <= 0 || end > data.length) {
      throw archiveError("安装包 PAX 扩展头越界");
    }
    const record = data.subarray(space + 1, end).toString("utf8").replace(/\n$/, "");
    const equals = record.indexOf("=");
    if (equals <= 0) throw archiveError("安装包 PAX 扩展头缺少键值");
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (key === "path") result.path = value;
    if (key === "size" && !/^\d+$/.test(value)) throw archiveError("安装包 PAX 大小无效");
    offset = end;
  }
  return result;
}

/**
 * 只接受常规文件和目录。符号链接、硬链接、设备、FIFO、稀疏文件全部拒绝，
 * 因此解包到内存后不存在“先写链接再由后续条目跟随写出根目录”的攻击面。
 */
function readTarEntries(raw) {
  const entries = new Map();
  let offset = 0;
  let ended = false;
  let pendingPax = null;
  let pendingLongName = null;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    const expectedChecksum = readTarOctal(header, 148, 8, "checksum");
    let actualChecksum = 0;
    for (let index = 0; index < 512; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    if (expectedChecksum !== actualChecksum) throw archiveError("安装包 tar 头校验和不匹配", `块偏移 ${offset}`);
    const size = readTarOctal(header, 124, 12, "size");
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > raw.length) {
      throw archiveError("安装包 tar 条目越过归档结尾");
    }
    const paddedSize = Math.ceil(size / 512) * 512;
    const nextOffset = dataStart + paddedSize;
    if (!Number.isSafeInteger(nextOffset) || nextOffset > raw.length) {
      throw archiveError("安装包 tar 条目填充越过归档结尾");
    }
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const data = raw.subarray(dataStart, dataEnd);
    offset = nextOffset;

    if (type === "x" || type === "g") {
      const pax = parsePaxPath(data);
      if (type === "x") pendingPax = { ...(pendingPax || {}), ...pax };
      continue;
    }
    if (type === "L") {
      pendingLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "K") continue;

    const standardName = readTarString(header, 0, 100);
    const magic = header.subarray(257, 263).toString("ascii");
    const prefix = magic.startsWith("ustar") ? readTarString(header, 345, 155) : "";
    const rawName = pendingPax?.path ?? pendingLongName ?? (prefix ? `${prefix}/${standardName}` : standardName);
    const paxSize = pendingPax?.size === undefined ? null : Number(pendingPax.size);
    pendingPax = null;
    pendingLongName = null;
    if (paxSize !== null && paxSize !== size) throw archiveError("安装包条目的 PAX 大小与 tar 头不一致");
    if (type !== "0" && type !== "5") {
      throw archiveError(`安装包包含不允许的 tar 条目类型：${JSON.stringify(type)}`, rawName.slice(0, 300));
    }
    const normalized = normalizeArchiveEntryName(rawName);
    if (type === "5" && !normalized.isDirectory) throw archiveError("安装包目录条目缺少结尾 /", normalized.path);
    if (type === "0" && normalized.isDirectory) throw archiveError("安装包常规文件条目不应以 / 结尾", normalized.path);
    if (entries.has(normalized.path)) throw archiveError("安装包包含重复路径", normalized.path);
    entries.set(normalized.path, normalized.isDirectory
      ? { kind: "directory" }
      : { kind: "file", data });
  }
  if (!ended) throw archiveError("安装包 tar 归档缺少结束块，可能被截断");
  return entries;
}

function repositoryBelongsToProject(manifest) {
  const repository = manifest.repository;
  const url = typeof repository === "string" ? repository : repository?.url;
  return typeof url === "string" && REPOSITORY_URLS.includes(url);
}

function manifestRelativePath(value, label) {
  if (typeof value !== "string" || value.length === 0) throw archiveError(`安装包 package.json 缺少 ${label}`);
  const cleaned = value.replace(/^\.\//, "");
  const normalized = normalizeArchiveEntryName(cleaned);
  if (normalized.isDirectory) throw archiveError(`安装包 package.json 的 ${label} 指向目录`);
  return normalized.path;
}

/**
 * 在写入磁盘或调用 pluginManager 之前校验下载的 .tgz：
 * 校验 SHA-256 → 解压并逐条检查 tar → 检查唯一根目录和清单身份/必要文件。
 */
export function validateDownloadedArchive(bytes, { channel, version, sha = null, sha256 = null }) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length === 0 || bytes.length > MAX_DOWNLOAD_BYTES) throw archiveError("安装包为空或超过体积上限");
  const actualSha256 = sha256Hex(bytes);
  let root;
  if (channel === "release") {
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new GardenerUpdateError("UPDATE_TARGET_MISMATCH", "正式版更新目标缺少合法的 SHA-256 校验值，请重新检查更新");
    }
    if (actualSha256 !== sha256.toLowerCase()) {
      throw new GardenerUpdateError(
        "UPDATE_CHECKSUM_FAILED",
        "安装包 SHA-256 校验失败，下载内容与正式版发布清单不一致，已拒绝安装",
        `期望 ${sha256.toLowerCase()}；实际 ${actualSha256}`,
      );
    }
    root = "package";
  } else if (channel === "main") {
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new GardenerUpdateError("UPDATE_TARGET_MISMATCH", "main 更新目标缺少合法的 commit SHA，请重新检查更新");
    }
    root = `${REPOSITORY.name}-${sha}`;
  } else {
    throw new GardenerUpdateError("UPDATE_TARGET_MISMATCH", `未知更新通道：${String(channel)}`);
  }
  if (parseVersion(version) === null) throw archiveError("安装包目标版本无效");

  let raw;
  try {
    raw = zlib.gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw archiveError("安装包不是有效的 gzip/tar.gz 归档，或解压后超过体积上限", messageOf(error));
  }
  if (raw.length > MAX_UNPACKED_BYTES) throw archiveError("安装包解压后超过体积上限");
  const entries = readTarEntries(raw);
  if (entries.size === 0) throw archiveError("安装包为空");
  for (const entryPath of entries.keys()) {
    if (entryPath !== root && !entryPath.startsWith(`${root}/`)) {
      throw archiveError("安装包包含根目录之外的条目", entryPath);
    }
  }
  const manifestEntry = entries.get(`${root}/package.json`);
  if (!manifestEntry || manifestEntry.kind !== "file") throw archiveError("安装包根目录缺少 package.json");
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.data.toString("utf8"));
    validateRemoteManifest(manifest);
  } catch (error) {
    if (error instanceof GardenerUpdateError) throw archiveError(`安装包清单无效：${error.message}`, error.detail);
    throw archiveError("安装包 package.json 不是合法 JSON", messageOf(error));
  }
  if (manifest.version !== version) {
    throw archiveError("安装包版本与更新目标不一致", `期望 ${version}，实际 ${String(manifest.version)}`);
  }
  if (!repositoryBelongsToProject(manifest)) {
    throw archiveError(
      "安装包 package.json 的 repository 不是本仓库，已拒绝安装",
      typeof manifest.repository === "string" ? manifest.repository : JSON.stringify(manifest.repository ?? null),
    );
  }
  const mainFile = manifestRelativePath(manifest.main, "main");
  const patchFile = manifestRelativePath(manifest.dsh.bundle.patch, "dsh.bundle.patch");
  for (const relative of [mainFile, patchFile]) {
    const entry = entries.get(`${root}/${relative}`);
    if (!entry || entry.kind !== "file") throw archiveError(`安装包缺少清单声明的文件：${relative}`);
  }
  return {
    sha256: actualSha256,
    root,
    version,
    manifestName: manifest.name,
    fileCount: [...entries.values()].filter((entry) => entry.kind === "file").length,
  };
}

async function cacheVerifiedArchive({ paths, bytes, version, sha256 }) {
  try {
    await fsp.mkdir(paths.downloads, { recursive: true });
    const target = path.join(paths.downloads, `${PACKAGE_NAME}-${version}-${sha256.slice(0, 16)}.tgz`);
    const existing = await fsp.readFile(target).catch(() => null);
    if (existing !== null && existing.length === bytes.length && sha256Hex(existing) === sha256) return target;
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(temporary, bytes, { mode: 0o600 });
    try {
      await fsp.rename(temporary, target);
    } catch (error) {
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
      await fsp.rm(target, { force: true });
      await fsp.rename(temporary, target);
    }
    return target;
  } catch (error) {
    if (error instanceof GardenerUpdateError) throw error;
    throw new GardenerUpdateError("UPDATE_CACHE_FAILED", `无法保存已校验的安装包：${messageOf(error)}`, messageOf(error));
  }
}

// ------------------------------------------------------------ local status

function updatePaths(home) {
  const root = path.join(home, PACKAGE_NAME, "updates");
  return {
    root,
    status: path.join(root, "status.json"),
    backups: path.join(root, "backups"),
    downloads: path.join(root, "downloads"),
  };
}

function sharedStore(home) {
  if (!globalThis[SHARED_KEY]) globalThis[SHARED_KEY] = new Map();
  const key = path.resolve(home);
  let shared = globalThis[SHARED_KEY].get(key);
  if (!shared) {
    shared = { job: null, lastStatus: null };
    globalThis[SHARED_KEY].set(key, shared);
  }
  return shared;
}

function isStatus(value) {
  return value !== null && typeof value === "object"
    && value.schema === SCHEMA
    && ["running", "success", "failed"].includes(value.status);
}

async function readStatusFile(file) {
  try {
    const value = JSON.parse(await fsp.readFile(file, "utf8"));
    return isStatus(value) ? value : null;
  } catch {
    return null;
  }
}

async function writeStatusFile(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await fsp.rename(temporary, file);
  } catch (error) {
    // Windows 上目标文件偶尔会被并发读取方短暂占用，退化为覆盖写。
    await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fsp.rm(temporary, { force: true }).catch(() => {});
    if (!["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code)) throw error;
  }
}

function publicStatus(status, runningVersion) {
  const atTarget = status.status === "success" && typeof status.to === "string"
    && (compareVersions(runningVersion, status.to) ?? -1) >= 0;
  return {
    schema: SCHEMA,
    status: status.status,
    step: status.step,
    from: status.from ?? null,
    to: status.to ?? null,
    channel: status.channel ?? null,
    sha: status.sha ?? null,
    sha256: status.sha256 ?? null,
    archiveSha256: status.archiveSha256 ?? null,
    runningVersion,
    startedAt: status.startedAt ?? null,
    updatedAt: status.updatedAt ?? null,
    finishedAt: status.finishedAt ?? null,
    restartRequired: Boolean(status.restartRequired),
    rollback: status.rollback ?? null,
    error: status.error ?? null,
    message: status.message ?? null,
    backupPath: status.backupPath ?? null,
    runtimeAtTarget: atTarget,
  };
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function diagnosticOf(error) {
  if (error instanceof GardenerUpdateError) return error.message;
  return clip(messageOf(error));
}

function resultFailure(result) {
  return !result
    || result.application === "failed"
    || result.application === "cancelled"
    || Boolean(result.error);
}

function resultDiagnostic(result) {
  if (!result) return "插件管理器没有返回结果";
  const error = result.error;
  if (error && typeof error === "object") {
    const text = error.diagnostic || error.message || error.code || JSON.stringify(error);
    return clip(`[${result.stage || "unknown"}/${result.application || "unknown"}] ${text}`);
  }
  if (error) return clip(`[${result.stage || "unknown"}/${result.application || "unknown"}] ${String(error)}`);
  return clip(`[${result.stage || "unknown"}/${result.application || "unknown"}] 操作失败`);
}

function installationLabel(result) {
  if (!result) return "无结果";
  return clip(
    `${result.application || "unknown"}${result.version ? ` v${result.version}` : ""}${result.restartReason ? `（${result.restartReason}）` : ""}`,
    300,
  );
}

async function backupInstalled({ installedDir, backupsDir, fromVersion, now }) {
  const stamp = nowIso(now).replace(/[:.]/g, "-");
  const suffix = crypto.randomBytes(3).toString("hex");
  const snapshot = path.join(backupsDir, `${fromVersion}-${stamp}-${suffix}`);
  await fsp.mkdir(backupsDir, { recursive: true });
  const stat = await fsp.stat(installedDir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new GardenerUpdateError("UPDATE_BACKUP_FAILED", `找不到当前安装目录：${installedDir}`);
  }
  try {
    await fsp.cp(installedDir, snapshot, {
      recursive: true,
      dereference: true,
      force: false,
      errorOnExist: true,
    });
    const manifest = JSON.parse(await fsp.readFile(path.join(snapshot, "package.json"), "utf8"));
    if (manifest.name !== PACKAGE_NAME || manifest.version !== fromVersion) {
      throw new Error(
        `备份校验失败：期望 ${PACKAGE_NAME}@${fromVersion}，实际 ${String(manifest.name)}@${String(manifest.version)}`,
      );
    }
  } catch (error) {
    await fsp.rm(snapshot, { recursive: true, force: true }).catch(() => {});
    if (error instanceof GardenerUpdateError) throw error;
    throw new GardenerUpdateError("UPDATE_BACKUP_FAILED", `备份当前版本失败：${messageOf(error)}`, messageOf(error));
  }
  return snapshot;
}

function fileSpecFor(snapshot) {
  return `file:${snapshot.replace(/\\/g, "/")}`;
}

function defaultInstalledDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function defaultHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

/**
 * 更新服务工厂。每个依赖都可注入，便于在临时目录和假 pluginManager 上回归测试。
 * manager / hmrAvailable 只在真正开始更新时使用，检查更新和读取状态不需要它们。
 */
export function createUpdateService(options = {}) {
  const home = options.home || defaultHome();
  const currentVersion = options.currentVersion
    ?? (options.packageDir ? readPackageVersion(options.packageDir) : readPackageVersion(defaultInstalledDir()));
  const installedDir = options.installedDir || options.packageDir || defaultInstalledDir();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const manager = options.manager || null;
  const hmrAvailable = options.hmrAvailable === undefined ? false : Boolean(options.hmrAvailable);
  const paths = updatePaths(home);
  const shared = sharedStore(home);

  const remember = (status) => {
    status.updatedAt = nowIso(now);
    shared.lastStatus = status;
  };
  const persist = async (status) => {
    remember(status);
    await writeStatusFile(paths.status, status).catch(() => {});
  };
  const setStep = async (job, step) => {
    if (shared.job !== job) return;
    job.status.step = step;
    await persist(job.status);
  };
  const finish = async (job, patch) => {
    const finishedAt = nowIso(now);
    const finalStatus = { ...job.status, ...patch, finishedAt, updatedAt: finishedAt };
    // 先把终态落盘，再释放内存任务槽。否则轮询会在最后一次写入完成前读到终态，
    // 页面随即刷新或重载时可能撞上磁盘里仍为 running 的旧内容。
    shared.lastStatus = finalStatus;
    await writeStatusFile(paths.status, finalStatus).catch(() => {});
    if (shared.job === job) shared.job = null;
    return finalStatus;
  };

  const service = {
    async check() {
      return checkForUpdate({ currentVersion, fetchImpl, now });
    },

    async status() {
      if (shared.job) return publicStatus(shared.job.status, currentVersion);
      if (shared.lastStatus) return publicStatus(shared.lastStatus, currentVersion);
      const saved = await readStatusFile(paths.status);
      if (saved === null) {
        return publicStatus({ status: "idle", step: "idle" }, currentVersion);
      }
      if (saved.status === "running") {
        // 进程级共享里没有这个任务：上次更新的进程已退出，不能继续假装仍在运行。
        saved.status = "failed";
        saved.rollback = "unknown";
        saved.error = "上次更新在完成前中断，无法确认新旧版本是否完整；请重新打开会话整理面板重试，或到 DSH 插件管理检查插件是否已加载。";
        saved.finishedAt = nowIso(now);
        saved.updatedAt = saved.finishedAt;
        await writeStatusFile(paths.status, saved).catch(() => {});
      }
      return publicStatus(saved, currentVersion);
    },

    async start(expected = {}) {
      if (shared.job) return publicStatus(shared.job.status, currentVersion);
      if (!manager || typeof manager.installBundle !== "function"
        || (hmrAvailable && (typeof manager.removeBundle !== "function" || typeof manager.installBundle !== "function"))) {
        throw new GardenerUpdateError(
          "UPDATE_UNAVAILABLE",
          "当前 DSH 没有提供可用的 pluginManager，无法在插件内安装更新；请先在 DSH 插件管理中完成一次更新。",
        );
      }
      if (parseVersion(expected?.version) === null) {
        throw new GardenerUpdateError("UPDATE_INVALID_TARGET", "更新目标版本无效，请重新检查更新");
      }
      const expectedChannel = expected?.channel;
      if (expectedChannel !== "release" && expectedChannel !== "main") {
        throw new GardenerUpdateError("UPDATE_INVALID_TARGET", "更新目标通道无效，请重新检查更新");
      }
      const expectedSha = typeof expected?.sha === "string" ? expected.sha.toLowerCase() : "";
      const expectedSha256 = typeof expected?.sha256 === "string" ? expected.sha256.toLowerCase() : "";
      if (expectedChannel === "main" && !/^[0-9a-f]{40}$/.test(expectedSha)) {
        throw new GardenerUpdateError("UPDATE_INVALID_TARGET", "更新目标 commit 无效，请重新检查更新");
      }
      if (expectedChannel === "release" && !/^[0-9a-f]{64}$/.test(expectedSha256)) {
        throw new GardenerUpdateError("UPDATE_INVALID_TARGET", "更新目标缺少合法的 SHA-256 校验值，请重新检查更新");
      }

      const startedAt = nowIso(now);
      const status = {
        schema: SCHEMA,
        status: "running",
        step: "checking",
        from: currentVersion,
        to: expected.version,
        channel: expectedChannel,
        sha: expectedChannel === "main" ? expectedSha : null,
        sha256: expectedChannel === "release" ? expectedSha256 : null,
        archiveSha256: null,
        archivePath: null,
        startedAt,
        updatedAt: startedAt,
        finishedAt: null,
        restartRequired: false,
        rollback: null,
        error: null,
        message: `正在核对 GitHub ${expectedChannel === "release" ? "正式发行" : "main 快照"}…`,
        backupPath: null,
      };
      const job = { id: crypto.randomUUID(), status };
      // 先占用任务槽，再落盘；同一时刻只能有一个自更新。
      shared.job = job;
      shared.lastStatus = null;
      try {
        await writeStatusFile(paths.status, status);
      } catch (error) {
        shared.job = null;
        throw new GardenerUpdateError("UPDATE_STATE_FAILED", `无法写入更新状态：${messageOf(error)}`, messageOf(error));
      }

      const run = async () => {
        try {
          await setStep(job, "checking");
          const latest = await checkForUpdate({ currentVersion, fetchImpl, now });
          if (latest.status !== "available") {
            throw new GardenerUpdateError(
              "UPDATE_NOT_AVAILABLE",
              `当前 v${currentVersion} 已经是最新版本或高于远端 v${latest.latestVersion}，无需更新。`,
            );
          }
          const sameTarget = latest.channel === expectedChannel
            && latest.latestVersion === expected.version
            && (latest.channel === "release" ? latest.sha256 === expectedSha256 : latest.sha === expectedSha);
          if (!sameTarget) {
            const targetLabel = latest.channel === "release"
              ? `正式版 v${latest.latestVersion}（sha256 ${latest.sha256.slice(0, 12)}…）`
              : `main 快照 v${latest.latestVersion}（${latest.sha.slice(0, 7)}）`;
            throw new GardenerUpdateError(
              "UPDATE_TARGET_CHANGED",
              `远端更新目标已变为 ${targetLabel}，请关闭确认框后重新检查更新。`,
            );
          }
          status.to = latest.latestVersion;
          status.sha = latest.sha;
          status.sha256 = latest.sha256;
          const targetLabel = latest.channel === "release"
            ? `正式版 v${latest.latestVersion}`
            : `main 快照 v${latest.latestVersion}（${latest.sha.slice(0, 7)}）`;
          status.message = `正在下载${targetLabel}的安装包…`;
          await setStep(job, "downloading");
          const archiveUrl = latest.channel === "release" ? latest.assetUrl : artifactUrl(latest.sha);
          const archiveBytes = await fetchArchiveBytes(fetchImpl, archiveUrl, { label: `${targetLabel}安装包` });
          status.message = "正在校验安装包 SHA-256、归档路径与包身份…";
          await setStep(job, "verifying");
          const verified = validateDownloadedArchive(archiveBytes, {
            channel: latest.channel,
            version: latest.latestVersion,
            sha: latest.sha,
            sha256: latest.sha256,
          });
          const archivePath = await cacheVerifiedArchive({
            paths,
            bytes: archiveBytes,
            version: latest.latestVersion,
            sha256: verified.sha256,
          });
          status.archiveSha256 = verified.sha256;
          status.archivePath = archivePath;
          await persist(status);

          status.message = `正在备份当前版本 v${currentVersion}…`;
          await setStep(job, "backing-up");
          const snapshot = await backupInstalled({
            installedDir,
            backupsDir: paths.backups,
            fromVersion: currentVersion,
            now,
          });
          status.backupPath = snapshot;
          await persist(status);

          // 没有 HMR 时 removeBundle 会以 stop-profile 拒绝；官方安装器允许覆盖当前依赖，
          // 装完后由 DSH 在下次启动加载。有 HMR 时按官方更新顺序：先卸载自己，再安装。
          if (hmrAvailable) {
            status.message = "正在卸载旧版本…";
            await setStep(job, "removing");
            let removal;
            try {
              removal = await manager.removeBundle(PACKAGE_NAME);
            } catch (error) {
              await finish(job, {
                status: "failed",
                step: "remove",
                rollback: "not-needed",
                error: `卸载旧版本失败：${diagnosticOf(error)}`,
                message: "旧版本未被替换；可以直接重试，或到 DSH 插件管理检查插件状态。",
              });
              return;
            }
            if (resultFailure(removal)) {
              await finish(job, {
                status: "failed",
                step: "remove",
                rollback: "not-needed",
                error: `卸载旧版本失败：${resultDiagnostic(removal)}`,
                message: "旧版本未被替换；可以直接重试，或到 DSH 插件管理检查插件状态。",
              });
              return;
            }
          }

          status.message = `安装包已校验，正在安装 v${latest.latestVersion}…`;
          await setStep(job, "installing");
          let installResult = null;
          let installThrown = null;
          try {
            installResult = await manager.installBundle(fileSpecFor(archivePath), {
              enabled: true,
              saveExact: true,
              expected: { name: PACKAGE_NAME, version: latest.latestVersion },
            });
          } catch (error) {
            installThrown = error;
          }

          if (!hmrAvailable) {
            if (installThrown === null && !resultFailure(installResult)) {
              const restartRequired = installResult.application === "restart-required";
              await finish(job, {
                status: "success",
                step: "done",
                restartRequired,
                message: restartRequired
                  ? `已安装 v${latest.latestVersion}，重启 DSH 后生效。`
                  : `已安装 v${latest.latestVersion}。`,
              });
            } else {
              await finish(job, {
                status: "failed",
                step: "install",
                rollback: "not-needed",
                error: installThrown !== null
                  ? `安装新版本失败：${diagnosticOf(installThrown)}`
                  : `安装新版本失败：${resultDiagnostic(installResult)}`,
                message: "安装器应已回滚本次依赖变更；请刷新 DSH 插件管理确认当前版本。",
              });
            }
            return;
          }

          if (installThrown === null && !resultFailure(installResult)) {
            const restartRequired = installResult.application === "restart-required";
            const overridden = installResult.application === "overridden";
            await finish(job, {
              status: "success",
              step: "done",
              restartRequired,
              message: restartRequired
                ? `已安装 v${latest.latestVersion}，重启 DSH 后生效。`
                : overridden
                  ? `已安装 v${latest.latestVersion}，但启用状态被其他配置覆盖，请到 DSH 插件管理确认。`
                  : `已更新到 v${latest.latestVersion}。`,
            });
            return;
          }

          // 目标安装失败：旧版本已在 removeBundle 中被移走，必须把本地快照装回。
          const installError = installThrown !== null
            ? diagnosticOf(installThrown)
            : resultDiagnostic(installResult);
          status.message = "安装新版本失败，正在恢复旧版本…";
          status.rollback = "running";
          await setStep(job, "restoring");
          // 若新版本已落盘但启用失败，它仍占着依赖；先移除，才能装回旧版。
          if (installResult && installResult.stage === "enable") {
            try {
              await manager.removeBundle(PACKAGE_NAME);
            } catch {
              // 下面的恢复安装会给出最终诊断；这里不吞掉原始安装错误。
            }
          }
          let restoreResult = null;
          let restoreThrown = null;
          try {
            restoreResult = await manager.installBundle(fileSpecFor(snapshot), {
              enabled: true,
              expected: { name: PACKAGE_NAME, version: currentVersion },
            });
          } catch (error) {
            restoreThrown = error;
          }
          if (restoreThrown === null && !resultFailure(restoreResult)) {
            await finish(job, {
              status: "failed",
              step: "rollback",
              rollback: "succeeded",
              restartRequired: restoreResult.application === "restart-required",
              error: `安装 v${latest.latestVersion} 失败：${installError}`,
              message: restoreResult.application === "restart-required"
                ? `新版本未装成，已恢复 v${currentVersion}；请重启 DSH 确认旧版本重新启用。`
                : `新版本未装成，已自动恢复 v${currentVersion}；插件版本未变。`,
            });
          } else {
            const restoreError = restoreThrown !== null
              ? diagnosticOf(restoreThrown)
              : resultDiagnostic(restoreResult);
            await finish(job, {
              status: "failed",
              step: "rollback",
              rollback: "failed",
              error: `安装 v${latest.latestVersion} 失败：${installError}；恢复 v${currentVersion} 也失败：${restoreError}`,
              message: `自动恢复失败。请到 DSH 插件管理重新安装 ${PACKAGE_NAME}；旧版本已备份到：${snapshot}`,
            });
          }
        } catch (error) {
          // 走到这里通常是远端检查、目标变化或备份失败，均发生在移除旧版本之前。
          await finish(job, {
            status: "failed",
            step: status.step === "installing" ? "install" : status.step,
            rollback: "not-needed",
            error: diagnosticOf(error),
            message: "更新没有开始替换插件，当前安装未改动。",
          });
        } finally {
          if (shared.job === job) shared.job = null;
        }
      };

      // 后台执行，让 HTTP 响应先回到浏览器；随后插件可能被卸载并重新加载。
      void run();
      return publicStatus(status, currentVersion);
    },
  };
  return service;
}

function readPackageVersion(packageDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

/** 从 Cordis ctx 取官方服务；只在调用时解析，避免插件启动顺序影响。 */
export function updateServiceFromContext(ctx, overrides = {}) {
  const get = (name) => {
    if (ctx && typeof ctx.get === "function") return ctx.get(name);
    return ctx ? ctx[name] : undefined;
  };
  return createUpdateService({
    home: defaultHome(),
    packageDir: defaultInstalledDir(),
    manager: get("pluginManager"),
    hmrAvailable: Boolean(get("hmr")),
    ...overrides,
  });
}

export { defaultInstalledDir };
