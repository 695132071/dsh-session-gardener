# dsh-session-gardener

给 DSH 加一个「永久删除会话」入口和会话整理面板。**0.3.0 起适配 DSH 0.4，删除由宿主的 `workspaceRegistry.deleteSession()` 官方事务完成；0.5.0 起在 DSH 官方「插件 → 版本信息」里检查并更新插件。**

> 删除进不了回收站，无法恢复。请只选自己不再需要的会话。

### 0.6.2

- `npx` 安装时固定安装**本次 CLI 的精确版本**（当前为 `dsh-session-gardener@0.6.2`），不再依赖 npm/pnpm 的 `latest` 标签元数据同步时差，确保首次安装就拿到当前最新版。

### 0.6.1

- 新增 `npx` 安装入口：`npx -y dsh-session-gardener@latest` 会调用本机 `dsh plugin --profile desktop add`，自动安装或更新本插件；按提示重启 DSH 即可。
- 支持 `--profile <name>`、`--dsh <cli路径>`、`--dry-run`，以及 `npx -y dsh-session-gardener@latest uninstall` 卸载。

### 0.6.0

- 项目、插件标识和界面标题统一改为 **dsh-session-gardener / 会话整理**，和 npm 包名保持一致。
- 从 0.6.0 起请使用新的包名、GitHub 仓库和更新源。**0.5.x 不能通过内置更新跨包名升级**，请先卸载旧插件 `dsh-session-reaper`，再安装 `dsh-session-gardener`；旧会话数据不会被卸载插件删除。
- 原有删除、更新和界面修复全部保留：固定头部/底部的整理面板、未分组、禁删与悬停原因、写锁错误提示、检查与更新回滚。

### 0.5.3

- 整理面板的路径、占用汇总、当前错误、待收养/缓存提示和批量操作区固定，仅会话列表滚动。
- 删除会话时在确认框、行和底部操作区显示执行中状态，直到官方删除事务结束才关闭确认框；`SESSION_BUSY` 等写锁错误仍明确显示，不强行解锁或绕过官方事务。
- 显示“未分组”会话组。
- 仍挂在主会话下的子代理、等待认领的残留和损坏/无法读取的日志会在行内预先禁删；勾选框和删除键置灰，悬停可看原因。跨进程写锁只能由宿主在提交删除时判定，因此仍在提交后报告 `SESSION_BUSY`。

### 0.5.2

- 修复侧栏展开态的「会话整理」按钮文案居中：覆盖 DSH 官方 `Button` 的 `justify-content: center`，让图标与文案作为一组占满整行并靠左对齐。

### 0.5.1

- 修复从 0.5.0 热更新后整理面板样式仍停在上一版的问题；现在注入样式时会覆盖同 id 的旧规则，新面板的固定宽高、遮罩与进出动画立即生效。

## 0.5.0 新增：接入官方插件更新

版本检查与更新入口完全跟随 DSH 原生插件页，和 `billion-context`、`dsh-context` 等插件的使用方式一致：

- 已安装列表显示本插件版本、代码来源和运行状态；打开插件详情即可看到 **版本信息 / 检查更新**。即使已经是最新版本，仍会请求 GitHub 并显示检查结果。
- 有更新时使用官方的新版本列表、确认框、更新进度和「需要重启」提示；本插件不再在清理弹窗里放更新按钮，也不会自己绘制更新对话框。
- 适配器只在内存中包装本插件的 `listBundles`、`listVersions`、`updateBundle`，让从本地 `.tgz` 或 GitHub 源码安装的副本也能被官方页面检查和更新；其他插件的所有调用原样交给官方管理器，不修改 profile 依赖声明。

### 更新通道与校验

更新目标版本必须**严格高于**当前已安装版本；同版本重新提交或旧版本不会被当成更新。更新来源按以下顺序选择：

1. **优先正式 GitHub Release**：只接受非 draft、非 prerelease 且 tag 为 `vX.Y.Z` 的正式版。安装包名必须是 `dsh-session-gardener-X.Y.Z.tgz`，下载地址必须精确等于本仓库该 tag 的官方 release 资产 URL。SHA-256 优先读取同版本 release 中的 `SHA256SUMS.txt`（同样校验官方 URL）；没有清单时使用该 GitHub 资产的 `digest: sha256:...`。两者都没有就拒绝更新，不会“先装了再说”。
2. **回退 `main` 源码快照**：仓库还没有比当前版本更高的正式版时，通过 GitHub API 读取 `main` 当前 commit，再按**同一个完整 commit SHA** 读取 `package.json`。正式版可用时不会查询或安装 `main`。

### 更新过程

1. 官方页面发起更新后，适配器重新核对远端目标。若版本、通道、commit 或 SHA-256 与确认时不同（例如期间发布了新正式版），会在改动前拒绝并要求重新检查。
2. 下载安装包到内存（上限 50 MiB，超时 60 秒）并校验。正式版检查下载字节的 SHA-256；随后无论正式版还是 main，都在内存中解压并逐条检查 tar：**只允许常规文件和目录**，拒绝绝对路径、`..`、反斜杠、链接/设备等特殊条目、重复路径和根目录之外的条目；根目录只能是 `package/`（正式版）或 `dsh-session-gardener-<完整 commit>/`（main），并检查 `package.json` 的包名、目标版本、`repository` 指向 `695132071/dsh-session-gardener`、`main` 与 `dsh.bundle.patch` 文件真实存在。
3. 校验通过才把归档写入 `DSH_HOME/dsh-session-gardener/updates/downloads/`，再把当前安装目录备份到 `DSH_HOME/dsh-session-gardener/updates/backups/`。下载、校验或备份失败都发生在卸载之前，旧版本保持原样。
4. 交给 DSH 官方 `pluginManager` 卸载旧版并安装**刚才校验过的本地 `.tgz`**（`file:` 路径）。插件不直接修改 profile 或 `node_modules`。没有 HMR 时只调用安装器覆盖，不调用受限制的卸载接口。
5. 官方页面显示检查、下载、备份、卸载、安装、恢复和重启提示。更新成功后后端可能已热替换，按页面提示刷新界面或重启 DSH。
6. 安装或启用失败时，自动用刚才的本地备份装回旧版，保留失败原因、原始版本和备份目录。**回滚也是安装操作，若同时遇到磁盘/网络故障可能失败**；此时会明确报告恢复失败并给出备份路径，需要到 DSH 插件管理重新安装或手动使用备份。

更新状态保存在 `DSH_HOME/dsh-session-gardener/updates/status.json`，记录来源通道、commit、SHA-256、归档校验值和备份位置。若 DSH 在更新中途退出，下次启动会把未结束的任务标为无法确认，不会假装仍在运行。

> 在线更新依赖仓库已推送更高的版本号：正式版通过 GitHub Release 发布，开发版通过 `main` 回退。只改本地源码或只替换磁盘文件不会让其他安装发现新版本。GitHub 未登录请求有频率限制，遇到限流请稍后重试。

## 会话整理

### 0.3.0 起适配 DSH 0.4 的删除事务

- **分组**：按稳定的 `workspace.id` 分组，只认可见的 `workspace.sessionIds`，不再依赖已移除的 `workspace.path`。
- **删除**：统一调用官方 `deleteSession`，由其停活、串行化、删除后代并同步账本/归档/置顶。不再自行递归删文件、手动删投影缓存或提供强制旁路。
- **批量删除**：先把父会话与子代理一起删除，已被父级联删掉的子会话记为「已不存在」，单条失败不影响其他条目。
- **统计与残留**：读取官方实体 getter，识别损坏/无法解析日志、等待 DSH 认领的新日志和未登记但可清理的日志。损坏日志不猜、不删；投影缓存只读统计，残留由 DSH 自动失效。

### 功能

- **侧边栏右键 → 删除会话（永久）**：确认框列明会删除的日志、子代理/侧对话后代和工作区引用，确认后走官方事务。
- **侧边栏底部「会话整理」面板**：固定高度的模态框，先显示加载状态再列出会话；按工作区查看占用，支持多选、批量删除和未登记日志清理。
- **统计口径**：`pending` 是尚未被 DSH 认领、可能正被写入的日志；`unreadable` 是解析失败的日志；两者都不自动删除。只有确实未登记且没有 `cwd` 的完整日志才列入未登记清理。
- 全部使用 DSH 原生组件（Modal / Button / Tooltip / Toast），跟随深浅色主题。

## 安装 / 首次使用

要求 **DSH ≥ 0.4.0-rc.2**。新安装或从旧包迁移到 0.6.x 时，请按下面的方式安装；装好 0.6.0 后，后续版本才能在官方插件页里自动检查和更新。

### 一条命令安装 / 更新（npx）

请先**完全退出 DSH Desktop**，然后在终端运行：

```powershell
npx -y dsh-session-gardener@latest
```

这条命令会使用 PATH 中的 `dsh` CLI，把与本次 `npx` 相同版本的插件安装到 `desktop` profile（当前为 `add dsh-session-gardener@0.6.2`）。装完重新打开 DSH Desktop，在「插件」页确认插件已启用即可；之后可在官方插件详情里检查和更新后续版本。

其他 profile 或 `dsh` 不在 PATH 时：

```powershell
npx -y dsh-session-gardener@latest --profile work
npx -y dsh-session-gardener@latest --dsh "D:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"
```

只想预览实际会执行的 DSH 命令时加 `--dry-run`。卸载：

```powershell
npx -y dsh-session-gardener@latest uninstall
```

> `npx` 安装的是本插件的命令行入口；DSH 插件本身仍由 DSH 的官方插件管理器安装进对应 profile。需要在运行 `npx` 的机器上已经安装 DSH Desktop / `dsh` CLI。

在 DSH 界面里：

「插件」页 → 右上角 **+ 添加插件** → 输入 npm 包名或仓库地址 → 安装：

```
dsh-session-gardener
```

仓库地址（npm 包发布前也可直接从源码安装）：

```
https://github.com/695132071/dsh-session-gardener
```

命令行（`desktop` 换成你的 profile，需先完全退出桌面端再操作）：

```powershell
dsh plugin --profile desktop add https://codeload.github.com/695132071/dsh-session-gardener/tar.gz/refs/heads/main
```

本地开发/自测可在本目录执行 `npm pack` 后安装生成的 `.tgz`：

```powershell
dsh plugin --profile desktop add .\dsh-session-gardener-0.6.2.tgz
```

即使通过本地 `.tgz` 安装，0.5.0 起也会在官方插件页显示版本信息并在发布更高版本后提供更新。

### 发布一个可在线更新的版本

1. 把 `package.json` 的版本提升为 `X.Y.Z`，推送代码并创建 tag `vX.Y.Z`。
2. 在仓库执行 `npm pack`，得到 `dsh-session-gardener-X.Y.Z.tgz`。
3. 正式版：在 GitHub 创建**非 draft、非 prerelease** 的 Release，tag 填 `vX.Y.Z`，上传该 `.tgz`。可选但推荐同时上传 `SHA256SUMS.txt`，格式为 `<64位 sha256>  dsh-session-gardener-X.Y.Z.tgz`；不上传时 GitHub 在资产上提供的 SHA-256 digest 会被使用。
4. 开发版：不创建正式 Release，只把更高的版本推到 `main` 即可走固定 commit 的源码快照回退。
5. 已安装旧版的用户打开官方插件详情点「检查更新」，或在新版可用时点击更新。

### 版本检查或更新失败时

- **显示已是最新**：当前已安装版本不低于 GitHub 正式版与 `main` 中的版本；检查完成后官方页面仍会显示检查时间和重新检查入口。
- **正式版被拒绝**：检查 tag 是否 `vX.Y.Z`、资产是否准确命名并上传到该 Release、资产 URL 是否属于本仓库、`SHA256SUMS.txt` 是否包含该文件的正确校验值。下载后的校验值不匹配或归档结构/版本/仓库身份不符也会明确报错，且不会卸载旧版。
- **限流 / 超时**：官方版本信息会显示失败原因，稍后重新检查即可；不会改动当前插件。
- **需要重启**：宿主没有热更新（HMR）或插件只能延迟加载时，新文件已装在 profile，但当前进程仍运行旧代码。按提示重启 DSH 后再次检查。
- **自动恢复失败**：先完全退出 DSH，再从插件管理重新安装本插件或使用状态中给出的备份目录。不要只凭界面上的失败文字判断当前版本。
- **源码安装不会自动同步**：从 `main` 安装的副本不是活动开发 worktree；修改本地源码不会影响 DSH 中已安装的插件，需要重新打包安装。

## 使用

- **单个删除**：侧边栏会话右键 → 删除会话（永久）。
- **批量 / 看占用**：点侧边栏底部的整理图标，勾选可删会话后删除；路径、汇总和批量按钮固定，会话列表单独滚动，没有归属工作区的会话归入「未分组」。
- **子代理 / 侧对话**：随所属根会话一起删除；独立 fork 按 DSH 语义保留。仍挂在现存主会话下的子代理显示「随父会话删除」并禁删，主会话删除后会由官方事务级联清理，不适合单独删除。
- **删除失败**：确认框和底部操作区会在官方事务执行期间显示加载状态。`SESSION_BUSY` 表示另一个 DSH 进程持有写锁；插件不会强删锁文件或绕过官方删除事务，请在占用它的 DSH 进程中结束相关会话或关闭该进程后重试。超时或磁盘错误也不会触发插件的任何本地补删。

## 验证

```powershell
node --test
node --check .\lib\index.js
node --check .\lib\client.js
node --check .\lib\updater.js
node --check .\lib\manager-adapter.js
node --check .\lib\cli.js
node --check .\bin\dsh-session-gardener.mjs
```

测试仅在系统临时目录模拟 DSH 状态、删除事务、正式版/正式清单、main 归档和插件管理器，不读取或删除真实会话，不访问真实 GitHub，也不触发真实自更新。它校验插件只经官方入口删除、错误映射、批量父子级联处理、统计口径、缓存只读策略，以及正式版优先、官方资产 URL、SHA-256 不匹配拒绝、tar 路径/链接/版本/仓库身份校验、下载校验先于备份卸载、固定 SHA、官方管理器调用顺序、失败回滚、并发保护、中断状态恢复和官方插件页适配器边界。

## 已知边界

- 永久删除不可恢复；投影缓存不在线手删，孤立缓存会暂时占据磁盘，等 DSH 自行清理。
- 无法解析的日志不提供自动清理。
- 若删除后侧边栏在旧宿主或浏览器缓存下仍显示旧行，重新加载界面；0.4 正常会由官方删除事件广播刷新。
- 适配器依赖 DSH 0.4.0-rc.2 的官方 `pluginManager` 接口；若未来 DSH 改变官方页面检查更新的判定方式，需要同步更新适配器。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-session-gardener
```
