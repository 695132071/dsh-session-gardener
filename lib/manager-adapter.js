/**
 * 让会话整理在 DSH 官方“插件 → 版本信息”里像普通插件一样检查、更新。
 *
 * 官方插件管理器只给 registry 依赖展示版本检查。本插件为了能从 GitHub main
 * 自更新，profile 里通常是本地 tarball；这里只在这一个包的官方 API 边界上做适配：
 *   listBundles   → 把它标成可检查版本（update: "registry"）
 *   listVersions  → 用插件的 GitHub 检查结果填充官方版本列表
 *   updateBundle  → 走插件已有的下载校验、HMR 安装与失败回滚，再翻译成官方结果
 * 其他包的调用全部原样转交官方实现。适配器只改内存里的服务方法，不改 profile。
 */
import {
  PACKAGE_NAME,
  compareVersions,
  parseVersion,
} from "./updater.js";

export const GITHUB_SOURCE = "github.com/695132071/dsh-session-gardener";
/** 官方把 registry 当 URL 取 host 显示；这个地址只用于显示和作为调用上下文。 */
export const GITHUB_REGISTRY = "https://github.com/695132071/dsh-session-gardener";
const METHODS = ["listBundles", "listVersions", "updateBundle"];
const RECORD_KEY = Symbol.for("dsh-session-gardener.manager-adapter.v1");
const DEFAULT_POLL_MS = 120;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

function diagnosticOf(error) {
  if (error && typeof error === "object") {
    const text = error.diagnostic || error.message || error.code;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return String(error || "未知错误");
}

function failedResult(from, to, step, diagnostic) {
  const stage = step === "remove" ? "remove" : "install";
  return {
    from,
    to,
    step,
    result: {
      changed: false,
      application: "failed",
      stage,
      target: PACKAGE_NAME,
      error: { code: "operation-error", diagnostic: diagnosticOf(diagnostic) },
    },
  };
}

function refusedVersionList(error) {
  const code = String(error?.code || "");
  return {
    status: "refused",
    problem: code.includes("NETWORK") || code.includes("TIMEOUT") ? "network" : "unknown",
    reason: diagnosticOf(error),
    attempts: [],
  };
}

function listedVersion(installed, latest) {
  const version = {
    version: latest.latestVersion,
    tags: [],
    prerelease: false,
    bundle: true,
  };
  const published = latest.publishedAt || latest.releasePublishedAt || latest.commitDate;
  if (typeof published === "string" && Number.isFinite(Date.parse(published))) {
    version.publishedAt = new Date(published).toISOString();
  }
  return {
    status: "listed",
    installed,
    registry: GITHUB_REGISTRY,
    attempts: [],
    versions: [version],
    omitted: 0,
  };
}

function statusStepToProgress(status) {
  if (!status || typeof status !== "object") return null;
  if (status.step === "removing") return "removing";
  if (status.step === "installing") return "installing";
  if (status.step === "restoring" || status.rollback === "running") return "restoring";
  return null;
}

function failureStepOf(status) {
  if (status.step === "remove") return "remove";
  if (["checking", "downloading", "verifying", "backing-up", "idle"].includes(status.step)) return "check";
  return "install";
}

/** 把插件的最终状态翻译成官方 PluginUpdateResult（含恢复结果）。 */
export function toOfficialUpdateResult(status, fallback = {}) {
  const from = typeof status?.from === "string" && status.from ? status.from : (fallback.from || "");
  const to = typeof status?.to === "string" && status.to ? status.to : (fallback.to || "");
  if (status?.status === "success") {
    const restart = Boolean(status.restartRequired);
    return {
      from,
      to,
      step: "install",
      result: {
        changed: true,
        application: restart ? "restart-required" : "applied",
        stage: "install",
        target: PACKAGE_NAME,
        bundle: true,
        version: to,
      },
    };
  }
  if (status?.status !== "failed") {
    return failedResult(from, to, "install", status?.message || "更新没有返回可识别的结果");
  }
  const step = failureStepOf(status);
  const diagnostic = [status.error, status.message].filter(Boolean).join("；") || "更新失败";
  const answer = failedResult(from, to, step, diagnostic);
  if (step === "install" && (status.rollback === "succeeded" || status.rollback === "failed")) {
    answer.restore = status.rollback === "succeeded"
      ? {
          changed: true,
          application: status.restartRequired ? "restart-required" : "applied",
          stage: "install",
          target: `${PACKAGE_NAME}@${from}`,
          bundle: true,
          version: from,
        }
      : {
          changed: false,
          application: "failed",
          stage: "install",
          target: `${PACKAGE_NAME}@${from}`,
          error: {
            code: "operation-error",
            diagnostic: status.message || `恢复 v${from} 失败，请到插件管理重新安装`,
          },
        };
  }
  return answer;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("update aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("update aborted"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function waitForSettlement(service, { signal, pollMs, timeoutMs, onStatus } = {}) {
  const started = Date.now();
  for (;;) {
    const status = await service.status();
    onStatus?.(status);
    if (status.status !== "running") return status;
    if (Date.now() - started > timeoutMs) {
      return {
        ...status,
        status: "failed",
        step: "install",
        rollback: "unknown",
        error: "等待插件更新完成超时",
        message: "更新可能仍在后台进行，请稍后刷新插件管理查看版本。",
      };
    }
    await sleep(pollMs, signal);
  }
}

/**
 * 安装适配器。重复安装（例如 HMR 卸载前新实例已加载）时共用同一组原始方法，
 * 只替换当前委托的 adapter；旧实例 dispose 不会拆掉新实例的包装。
 *
 * @param {object} manager 官方 pluginManager 服务实例
 * @param {object} service createUpdateService() 返回的更新服务
 * @param {{pollMs?: number, timeoutMs?: number}} [tuning]
 * @returns {() => void} dispose
 */
export function installManagerAdapter(manager, service, tuning = {}) {
  if (!manager || typeof manager !== "object" || !service || typeof service.start !== "function") return () => {};
  if (METHODS.some((method) => typeof manager[method] !== "function")) return () => {};

  const pollMs = Number.isFinite(tuning.pollMs) && tuning.pollMs > 0 ? tuning.pollMs : DEFAULT_POLL_MS;
  const timeoutMs = Number.isFinite(tuning.timeoutMs) && tuning.timeoutMs > 0 ? tuning.timeoutMs : DEFAULT_TIMEOUT_MS;
  let record = manager[RECORD_KEY];
  if (!record || record.manager !== manager) {
    const originals = {};
    const hadOwn = {};
    const wrappers = {};
    for (const method of METHODS) {
      originals[method] = manager[method];
      hadOwn[method] = Object.prototype.hasOwnProperty.call(manager, method);
    }
    record = { manager, originals, hadOwn, wrappers, adapter: null, disposed: false };
    const callOriginal = (method, ...args) => Reflect.apply(originals[method], manager, args);
    record.callOriginal = callOriginal;
    wrappers.listBundles = function listBundles(options) {
      return record.adapter
        ? record.adapter.listBundles(options)
        : callOriginal("listBundles", options);
    };
    wrappers.listVersions = function listVersions(name, options, signal) {
      return record.adapter
        ? record.adapter.listVersions(name, options, signal)
        : callOriginal("listVersions", name, options, signal);
    };
    wrappers.updateBundle = function updateBundle(name, version, options) {
      return record.adapter
        ? record.adapter.updateBundle(name, version, options)
        : callOriginal("updateBundle", name, version, options);
    };
    try {
      for (const method of METHODS) manager[method] = wrappers[method];
      Object.defineProperty(manager, RECORD_KEY, { value: record, configurable: true, enumerable: false, writable: true });
    } catch {
      for (const method of METHODS) {
        if (manager[method] === wrappers[method]) {
          try {
            if (hadOwn[method]) manager[method] = originals[method];
            else delete manager[method];
          } catch { /* 恢复尽力而为 */ }
        }
      }
      return () => {};
    }
  }
  const callOriginal = record.callOriginal;

  const emitProgress = (managerInstance, requestId, step) => {
    if (!requestId) return;
    try {
      const context = managerInstance.ownerContext;
      if (context && typeof context.emit === "function") {
        context.emit("plugin-manager/update-state", { requestId, step });
      }
    } catch {
      /* 进度只是装饰；不允许因此中断真实更新。 */
    }
  };

  const readOurBundle = async () => {
    const original = await callOriginal("listBundles", { names: [PACKAGE_NAME] });
    const bundle = Array.isArray(original) ? original.find((entry) => entry?.name === PACKAGE_NAME) : undefined;
    return bundle
      && bundle.installed === true
      && bundle.availability === "profile"
      && typeof bundle.version === "string"
      && parseVersion(bundle.version) !== null
      ? bundle
      : undefined;
  };

  const adapter = {
    async listBundles(options) {
      const bundles = await callOriginal("listBundles", options);
      if (!Array.isArray(bundles)) return bundles;
      return bundles.map((bundle) => {
        if (!bundle || bundle.name !== PACKAGE_NAME || !bundle.installed || bundle.availability !== "profile"
          || typeof bundle.version !== "string" || parseVersion(bundle.version) === null) return bundle;
        return { ...bundle, update: "registry", source: GITHUB_SOURCE };
      });
    },

    async listVersions(name, options, signal) {
      if (name !== PACKAGE_NAME) return callOriginal("listVersions", name, options, signal);
      const bundle = await readOurBundle();
      if (!bundle) return callOriginal("listVersions", name, options, signal);
      let latest;
      try {
        latest = await service.check();
      } catch (error) {
        return refusedVersionList(error);
      }
      if (latest?.status !== "available") {
        return {
          status: "listed",
          installed: bundle.version,
          registry: GITHUB_REGISTRY,
          attempts: [],
          versions: [],
          omitted: 0,
        };
      }
      // 没有 HMR 时 profile 里已是新版本、运行进程还是旧代码；不要给出重复更新。
      if ((compareVersions(latest.latestVersion, bundle.version) ?? 0) <= 0) {
        return {
          status: "listed",
          installed: bundle.version,
          registry: GITHUB_REGISTRY,
          attempts: [],
          versions: [],
          omitted: 0,
        };
      }
      return listedVersion(bundle.version, latest);
    },

    async updateBundle(name, version, options) {
      if (name !== PACKAGE_NAME) return callOriginal("updateBundle", name, version, options);
      const requestId = options?.requestId;
      const emit = (step) => emitProgress(manager, requestId, step);
      const beforeBundle = await readOurBundle();
      const from = beforeBundle?.version || "";
      emit("checking");
      if (options?.spec !== undefined) {
        return failedResult(from, version, "check", "此插件通过 GitHub 发布通道更新，不接受自定义 Git 规格");
      }
      if (typeof version !== "string" || parseVersion(version) === null) {
        return failedResult(from, version, "check", "更新目标版本无效，请重新检查更新");
      }
      if (!beforeBundle) {
        return failedResult(from, version, "check", "当前 profile 中没有可更新的会话整理插件");
      }
      if ((compareVersions(version, beforeBundle.version) ?? 0) <= 0) {
        return failedResult(from, version, "check", `目标版本 ${version} 不高于当前已安装版本 ${beforeBundle.version}`);
      }

      let previous;
      try {
        previous = await service.status();
      } catch (error) {
        return failedResult(from, version, "check", error);
      }
      if (previous?.status === "running") {
        return failedResult(from, version, "check", "已有更新任务正在进行，请等待它完成后重新检查");
      }
      if (previous?.runningVersion && (compareVersions(beforeBundle.version, previous.runningVersion) ?? 0) > 0) {
        return failedResult(from, version, "check", `已安装 v${beforeBundle.version}，请重启 DSH 后重新检查更新`);
      }

      let latest;
      try {
        latest = await service.check();
      } catch (error) {
        return failedResult(from, version, "check", error);
      }
      if (latest?.status !== "available") {
        return failedResult(from, version, "check", "当前已经是最新版本，没有可用更新");
      }
      if (latest.latestVersion !== version) {
        return failedResult(from, version, "check", `更新目标已变为 v${latest.latestVersion}，请关闭确认框后重新检查更新`);
      }

      const seen = new Set(["checking"]);
      const report = (status) => {
        const step = statusStepToProgress(status);
        if (step && !seen.has(step)) {
          seen.add(step);
          emit(step);
        }
      };
      try {
        const expected = {
          version: latest.latestVersion,
          channel: latest.channel,
          sha: latest.channel === "main" ? latest.sha : null,
          sha256: latest.channel === "release" ? latest.sha256 : null,
        };
        const started = await service.start(expected);
        if (started && typeof started === "object") report(started);
        const final = started && started.status !== "running"
          ? started
          : await waitForSettlement(service, { signal: options?.signal, pollMs, timeoutMs, onStatus: report });
        return toOfficialUpdateResult(final, { from, to: version });
      } catch (error) {
        return failedResult(from, version, "install", error);
      }
    },
  };

  record.adapter = adapter;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (record.adapter !== adapter) return;
    // HMR 卸载时恢复真正的官方方法；新实例若已装入则 adapter 已切换，不能动它。
    record.adapter = null;
    for (const method of METHODS) {
      if (manager[method] !== record.wrappers[method]) continue;
      try {
        if (record.hadOwn[method]) manager[method] = record.originals[method];
        else delete manager[method];
      } catch {
        /* 恢复尽力而为 */
      }
    }
    try {
      if (manager[RECORD_KEY] === record) delete manager[RECORD_KEY];
    } catch {
      /* 恢复尽力而为 */
    }
  };
}
