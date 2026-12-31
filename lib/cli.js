import fs from "node:fs";
import path from "node:path";
import { spawnSync as defaultSpawnSync } from "node:child_process";

export const PACKAGE_NAME = "dsh-session-gardener";
export const DEFAULT_PROFILE = "desktop";
export const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

export const USAGE = `dsh-session-gardener ${VERSION} — 把会话整理插件安装到 DSH Desktop

用法：
  npx -y dsh-session-gardener@latest [install] [选项]
  npx -y dsh-session-gardener@latest uninstall [选项]

命令：
  install              安装或更新本插件（默认命令）
  uninstall            从 DSH profile 卸载本插件

选项：
  --profile <name>     DSH profile 名称，默认 ${DEFAULT_PROFILE}
  --dsh <path>         指定 dsh CLI 的完整路径；也可设置 DSH_CLI 环境变量
  --dry-run            只打印将要执行的 DSH 命令，不实际安装
  -h, --help           显示本帮助
  -v, --version        显示版本

请先完全退出 DSH Desktop，再运行安装或卸载命令；完成后重新打开 DSH。
`;

const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseProfile(value) {
  if (!value) throw new CliError("--profile 需要一个 profile 名称");
  if (!PROFILE_PATTERN.test(value)) {
    throw new CliError(
      "profile 名称只能包含字母、数字、点、下划线和连字符，且不能以符号开头",
    );
  }
  return value;
}

export function parseArgs(argv) {
  let action = null;
  let profile = DEFAULT_PROFILE;
  let dsh = null;
  let dryRun = false;

  const setAction = (next) => {
    if (action && action !== next) throw new CliError(`不能同时指定 ${action} 和 ${next}`);
    action = next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help" || arg === "help") {
      return { action: "help", profile, dsh, dryRun };
    }
    if (arg === "-v" || arg === "--version" || arg === "version") {
      return { action: "version", profile, dsh, dryRun };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const value = arg === "--profile" ? argv[++i] : arg.slice("--profile=".length);
      profile = parseProfile(value);
      continue;
    }
    if (arg === "--dsh" || arg.startsWith("--dsh=")) {
      const value = arg === "--dsh" ? argv[++i] : arg.slice("--dsh=".length);
      if (!value) throw new CliError("--dsh 需要一个 CLI 路径");
      dsh = value;
      continue;
    }
    if (arg === "install") {
      setAction("install");
      continue;
    }
    if (arg === "uninstall" || arg === "remove") {
      setAction("uninstall");
      continue;
    }
    if (arg.startsWith("-")) throw new CliError(`未知选项：${arg}`);
    throw new CliError(`未知命令：${arg}`);
  }

  return { action: action ?? "install", profile, dsh, dryRun };
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function pathDelimiter(platform) {
  return platform === "win32" ? ";" : ":";
}

function pathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

export function resolveDsh({
  explicit = null,
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
} = {}) {
  const p = pathApi(platform);
  const configured = explicit || env.DSH_CLI;
  if (configured) {
    const resolved = p.isAbsolute(configured) ? configured : p.resolve(cwd, configured);
    if (!isFile(resolved)) throw new CliError(`找不到指定的 dsh CLI：${resolved}`);
    return resolved;
  }

  const pathValue = env.PATH || env.Path || "";
  const directories = pathValue
    .split(pathDelimiter(platform))
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  if (platform === "win32") {
    const extensions = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
    for (const directory of directories) {
      for (const extension of extensions) {
        const candidate = p.join(directory, `dsh${extension}`);
        if (isFile(candidate)) return candidate;
      }
    }

    const suffixes = [
      ["Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"],
      ["DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"],
    ];
    const roots = [env.LOCALAPPDATA, env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean);
    for (const root of roots) {
      for (const suffix of suffixes) {
        const candidate = p.join(root, ...suffix);
        if (isFile(candidate)) return candidate;
      }
    }
  } else {
    for (const directory of directories) {
      const candidate = p.join(directory, "dsh");
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (isFile(candidate)) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
    if (env.HOME) {
      const candidate = p.join(env.HOME, ".local", "bin", "dsh");
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (isFile(candidate)) return candidate;
      } catch {
        // Not installed in the conventional user location.
      }
    }
  }

  throw new CliError(
    "找不到 dsh CLI。请确认已安装 DSH Desktop 且 dsh 在 PATH 中，或使用 --dsh 指定路径，或设置 DSH_CLI。",
  );
}

export function pluginArgs(action, profile) {
  if (action !== "install" && action !== "uninstall") {
    throw new CliError(`不支持的插件操作：${action}`);
  }
  const verb = action === "install" ? "add" : "remove";
  const spec = action === "install" ? `${PACKAGE_NAME}@${VERSION}` : PACKAGE_NAME;
  return ["plugin", "--profile", profile, verb, spec];
}

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

export function commandFor(
  dshPath,
  args,
  { platform = process.platform, env = process.env } = {},
) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(dshPath)) {
    return {
      command: [dshPath, ...args].map(quoteCmd).join(" "),
      args: [],
      shell: true,
    };
  }
  if (/\.(mjs|cjs|js)$/i.test(dshPath)) {
    return { command: process.execPath, args: [dshPath, ...args] };
  }
  return { command: dshPath, args: [...args] };
}

export function formatCommand(dshPath, args, options = {}) {
  return [dshPath, ...args]
    .map((part) => (/[\s"]/u.test(part) ? quoteCmd(part) : part))
    .join(" ");
}

export function invokeDsh(
  dshPath,
  args,
  {
    platform = process.platform,
    env = process.env,
    spawnSync = defaultSpawnSync,
    stdio = "inherit",
  } = {},
) {
  const launch = commandFor(dshPath, args, { platform, env });
  const result = spawnSync(launch.command, launch.args, {
    stdio,
    env,
    shell: launch.shell === true,
    windowsHide: true,
  });
  if (result.error) throw new CliError(`无法启动 dsh CLI：${result.error.message}`);
  if (result.status === null) {
    throw new CliError(`dsh CLI 被信号 ${result.signal ?? "unknown"} 中断`);
  }
  return result.status;
}

export function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    platform = process.platform,
    cwd = process.cwd(),
    spawnSync = defaultSpawnSync,
  } = {},
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`错误：${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.action === "help") {
    stdout.write(USAGE);
    return 0;
  }
  if (options.action === "version") {
    stdout.write(`${PACKAGE_NAME} ${VERSION}\n`);
    return 0;
  }

  const args = pluginArgs(options.action, options.profile);
  if (options.dryRun) {
    stdout.write(`${formatCommand("dsh", args)}\n`);
    return 0;
  }

  let dshPath;
  try {
    dshPath = resolveDsh({ explicit: options.dsh, env, platform, cwd });
    const status = invokeDsh(dshPath, args, { platform, env, spawnSync });
    if (status !== 0) {
      stderr.write(`dsh CLI 退出码 ${status}，${options.action === "install" ? "安装" : "卸载"}未完成。\n`);
      return status;
    }
  } catch (error) {
    stderr.write(`错误：${error.message}\n`);
    return 1;
  }

  if (options.action === "install") {
    stdout.write(
      `已通过 DSH 安装 dsh-session-gardener@${VERSION} 到 ${options.profile} profile。请重新打开 DSH Desktop，在“插件”页确认插件已启用。\n`,
    );
  } else {
    stdout.write(`已从 ${options.profile} profile 卸载 dsh-session-gardener。请重新打开 DSH Desktop。\n`);
  }
  return 0;
}
