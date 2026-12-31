/**
 * dsh-session-reaper — 前端。
 *
 * 挂三处：
 *   1. sidebar.workspaces.session.menu.item  右键「删除会话（永久）」
 *   2. sidebar.footer.action                 侧栏底部「会话清理」按钮
 *   3. shell.overlay                         清理面板 + 删除确认框
 *
 * 删除一律走后端 /session-reaper/api，前端不做任何文件操作。
 *
 * UI 全部使用 DSH 自己的组件与 token：
 *   MenuItemButton / Modal / Button / Tooltip / IconTrashOutlineRegular
 * 不使用 window.confirm / window.alert / title 属性这些浏览器原生物。
 * 颜色只走 --dsw-* token，深浅主题自动跟随。
 */
window.__ModuleLoader__.load({
  id: "dsh-session-reaper",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;

    // ---------------------------------------------------------- primitives
    // DSH 把 primitives 作为全局模块注入（web-frontend 的模块注册表里就有），
    // 这里的 require 一定成功；万一上游改了，退回 null 走降级渲染。
    let primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives") || null;
    } catch (error) {
      primitives = null;
    }

    const MenuItemButton = primitives ? primitives.MenuItemButton : null;
    const Modal = primitives ? primitives.Modal : null;
    const Button = primitives ? primitives.Button : null;
    const Tooltip = primitives ? primitives.Tooltip : null;
    const Toast = primitives ? primitives.Toast : null;
    const TrashIcon = primitives ? primitives.IconTrashOutlineRegular : null;
    const BrowseIcon = primitives ? primitives.IconBrowseOutlineRegular : null;

    const API = "/session-reaper/api";
    const PANEL_ID = "dsh-session-reaper-panel";
    const STYLE_ID = "dsh-session-reaper-style";
    // 与 package.json 的 version 同步；用于判断热更新后浏览器里是否还是旧界面。
    const CLIENT_VERSION = "0.4.0";
    const UPDATE_POLL_MS = 900;
    const UPDATE_POLL_LIMIT_MS = 120000;

    /**
     * Modal 的宽度只能通过 className 覆盖（DSH 自己也是给 Modal 传 CSS module
     * class 来控制宽度）。这里注一段极小的样式：外层面板 + 内层 [role=dialog]
     * 都写一遍，className 无论落在哪一层都能命中。
     */
    function ensureReaperStyle() {
      if (typeof document === "undefined") return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = [
        ".dsh-reaper-wide,.dsh-reaper-wide[role=dialog]{",
        "width:min(920px,94vw)!important;max-width:min(920px,94vw)!important;}",
        ".dsh-reaper-wide [role=dialog]{",
        "width:min(920px,94vw)!important;max-width:min(920px,94vw)!important;}",
        ".dsh-reaper-confirm,.dsh-reaper-confirm[role=dialog]{",
        "width:min(560px,92vw)!important;max-width:min(560px,92vw)!important;}",
        ".dsh-reaper-confirm [role=dialog]{",
        "width:min(560px,92vw)!important;max-width:min(560px,92vw)!important;}",
        "/* 会话 id 单行显示，不再折成三行 */",
        ".dsh-reaper-id{",
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
        "font-variant-numeric:tabular-nums;letter-spacing:-0.1px;}",
        "/* 孤儿提示条：文案不换行，按钮不被挤成两行 */",
        ".dsh-reaper-orphanbar{flex-wrap:nowrap;}",
        ".dsh-reaper-orphanbar>button{flex:none;white-space:nowrap;}",
      ].join("");
      document.head.appendChild(el);
    }

    // ---------------------------------------------------------------- rpc
    async function api(method, args) {
      const res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, args: args || {} }),
      });
      let data;
      try {
        data = await res.json();
      } catch (error) {
        throw new Error(`后端无响应（HTTP ${res.status}）`);
      }
      if (!data.ok) {
        const failure = new Error(data.error || "请求失败");
        failure.code = data.code || "ERROR";
        throw failure;
      }
      return data.result;
    }

    /**
     * DSH 0.4 的 deleteSession 会先停止活动会话，再级联删除 subagent / side
     * 后代并更新工作区、归档、置顶引用。投影缓存不随删除同步清理，所以这里
     * 不再对用户承诺「自动清缓存」，而是在第一次确认里说明会停活和级联范围。
     */
    function buildDeletePrompt(label) {
      return {
        title: "永久删除会话",
        description: `会话「${label}」将被永久删除，无法恢复。`,
        items: [
          "会话日志，以及它的子代理 / 侧对话后代",
          "工作区、归档、置顶中的引用",
          "正在运行的工作会先停止，未保存的进行中内容可能丢失",
          "普通分叉 / 回溯得到的独立会话不会一并删除",
          "投影缓存不做在线强删，残留条目会由 DSH 自动忽略",
        ],
      };
    }


    // ------------------------------------------------------------- format
    function fmtBytes(n) {
      if (!n || n < 1024) return `${n || 0} B`;
      const units = ["KB", "MB", "GB", "TB"];
      let value = n / 1024;
      let i = 0;
      while (value >= 1024 && i < units.length - 1) {
        value /= 1024;
        i += 1;
      }
      return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[i]}`;
    }

    function shortId(id) {
      const text = String(id || "");
      return text.length > 26 ? `${text.slice(0, 12)}…${text.slice(-6)}` : text;
    }

    function fmtTime(value) {
      if (!value) return "";
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
    }

    function baseName(p) {
      if (!p) return "";
      const parts = String(p).split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : String(p);
    }

    /**
     * 工作区显示名。DSH 的规则是 `title === "default-workspace"` 时换成当前语言的
     * 「默认工作区」（见 ui-workspace 的 workspaceDisplayTitle），这里照抄。
     */
    function displayWorkspaceTitle(title) {
      return title === "default-workspace" ? "默认工作区" : title;
    }

    function groupTitle(workspace) {
      if (!workspace) return "未登记";
      const title = workspace.title || baseName(workspace.path) || shortId(workspace.id);
      return displayWorkspaceTitle(title);
    }

    /** 操作结果提示：用 DSH 的 Toast 浮层，不再是表格里的行内文字。 */
    let toastState = null;
    const toastListeners = new Set();
    let toastSeq = 0;

    function pushToast(text) {
      toastSeq += 1;
      toastState = { id: toastSeq, text };
      for (const listener of toastListeners) listener();
    }

    function clearToast() {
      toastState = null;
      for (const listener of toastListeners) listener();
    }

    function useToastState() {
      const [value, setValue] = react.useState(toastState);
      react.useEffect(() => {
        const listener = () => setValue(toastState);
        toastListeners.add(listener);
        return () => {
          toastListeners.delete(listener);
        };
      }, []);
      return value;
    }

    function trashIcon(size) {
      return TrashIcon ? h(TrashIcon, { size: size || 14 }) : "\u232b";
    }

    /**
     * 给操作按钮套一层 DSH 的 Tooltip。中间垫一个 span：Tooltip 靠 ref 定位，
     * 而 Button 是函数组件不保证转发 ref，垫 span 更稳。
     */
    function withTip(label, node) {
      if (!Tooltip) return node;
      return h(
        Tooltip,
        { label, side: "top", delayMs: 400, portal: true },
        h("span", { style: { display: "inline-flex", alignItems: "center" } }, node),
      );
    }

    // --------------------------------------------------------------- 面板开关
    let panelOpen = false;
    const panelListeners = new Set();

    function setPanelOpen(next) {
      if (panelOpen === next) return;
      panelOpen = next;
      for (const listener of panelListeners) listener();
    }

    function usePanelOpen() {
      const [open, setOpen] = react.useState(panelOpen);
      react.useEffect(() => {
        const listener = () => setOpen(panelOpen);
        panelListeners.add(listener);
        return () => {
          panelListeners.delete(listener);
        };
      }, []);
      return open;
    }

    // ------------------------------------------------------- 确认请求队列
    // 菜单项只负责"发起请求"，真正渲染 Modal 的是 shell.overlay 里的
    // ConfirmHost —— 和 DSH 自己 ArchiveConfirmDialog 的做法一致。
    let pendingRequest = null;
    const requestListeners = new Set();

    function setPendingRequest(next) {
      pendingRequest = next;
      for (const listener of requestListeners) listener();
    }

    function usePendingRequest() {
      const [value, setValue] = react.useState(pendingRequest);
      react.useEffect(() => {
        const listener = () => setValue(pendingRequest);
        requestListeners.add(listener);
        return () => {
          requestListeners.delete(listener);
        };
      }, []);
      return value;
    }

    /** 发起一次删除确认。返回 Promise<boolean>，确认后 resolve true。 */
    function requestDelete(payload) {
      return new Promise((resolve) => {
        setPendingRequest({ ...payload, settle: resolve });
      });
    }

    function showError(title, message) {
      // 错误也用同一个 Modal 宿主，避免 window.alert 这种浏览器原生弹窗。
      requestDelete({ kind: "error", title, description: message, items: [] });
    }

    // ------------------------------------------------------------- 菜单项
    function DeleteSessionMenuItem(props) {
      const sessionId = props.sessionId;
      const displayTitle = props.displayTitle || props.sessionId;
      const useMenuOpenState = props.useMenuOpenState;
      const menuState = typeof useMenuOpenState === "function" ? useMenuOpenState() : null;
      const setMenuOpen = menuState && typeof menuState[1] === "function" ? menuState[1] : null;

      const onSelect = async () => {
        if (setMenuOpen) setMenuOpen(false);
        const confirmed = await requestDelete({
          kind: "single",
          sessionId,
          ...buildDeletePrompt(displayTitle),
        });
        if (!confirmed) return;
        try {
          await api("delete", { sessionId });
          // DSH 官方事务会同步广播 workspace/session-deleted，侧边栏自行刷新。
          pushToast("已永久删除");
        } catch (error) {
          showError("删除失败", error.message);
        }
      };

      if (MenuItemButton) {
        return h(
          MenuItemButton,
          { onSelect, icon: trashIcon(14) },
          "删除会话（永久）",
        );
      }
      return h(
        "button",
        {
          type: "button",
          onClick: onSelect,
          style: {
            display: "flex",
            alignItems: "center",
            gap: "8px",
            width: "100%",
            minHeight: "32px",
            border: "none",
            background: "transparent",
            color: "var(--dsw-alias-state-error-primary)",
            padding: "0 10px",
            borderRadius: "var(--dsw-radius-md)",
            cursor: "pointer",
            font: "inherit",
            fontSize: "14px",
            textAlign: "left",
          },
        },
        trashIcon(14),
        h("span", null, "删除会话（永久）"),
      );
    }

    // ------------------------------------------------------------ 侧栏按钮
    function ReaperTrigger(props) {
      const wide = props && props.wide;
      const trigger = Button
        ? h(
            Button,
            { variant: "ghost", onClick: () => setPanelOpen(!panelOpen) },
            wide
              ? [trashIcon(14), h("span", { key: "label", style: { marginLeft: "6px" } }, "会话清理")]
              : trashIcon(16),
          )
        : h(
            "button",
            {
              type: "button",
              onClick: () => setPanelOpen(!panelOpen),
              style: {
                display: "flex",
                alignItems: "center",
                gap: "6px",
                width: wide ? "100%" : "auto",
                border: "none",
                background: "transparent",
                color: "var(--dsw-alias-label-secondary)",
                cursor: "pointer",
                padding: "6px 8px",
                borderRadius: "var(--dsw-radius-md)",
                font: "inherit",
                fontSize: "13px",
              },
            },
            trashIcon(14),
            wide ? h("span", null, "会话清理") : null,
          );

      if (Tooltip) {
        return h(
          Tooltip,
          { label: "会话清理：占用 / 孤儿 / 批量删除", side: "top", delayMs: 400, portal: true },
          trigger,
        );
      }
      return trigger;
    }

    // ------------------------------------------------------------------ 样式
    const S = {
      kv: {
        margin: "0 0 12px",
        padding: "0 0 0 18px",
        color: "var(--dsw-alias-label-secondary)",
        fontSize: "13px",
        lineHeight: 1.7,
      },
      error: {
        margin: "12px 0 0",
        color: "var(--dsw-alias-state-error-primary)",
        fontSize: "12px",
      },
      meta: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" },
      row: { display: "flex", alignItems: "center", gap: "10px" },
      head: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        marginBottom: "10px",
      },
      orphanBar: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "10px",
        marginBottom: "10px",
        padding: "8px 10px",
        borderRadius: "var(--dsw-radius-md)",
        border: "1px solid var(--dsw-alias-state-error-primary)",
        background: "var(--dsw-alias-interactive-bg-hover-danger)",
      },
      /** 待收养：只读提示，故意不用危险色，也不给删除按钮。 */
      pendingBar: {
        marginBottom: "10px",
        padding: "8px 10px",
        borderRadius: "var(--dsw-radius-md)",
        border: "1px solid var(--dsw-alias-border-l4)",
        background: "var(--dsw-alias-fill-l1, transparent)",
      },
      table: { width: "100%", borderCollapse: "collapse" },
      th: {
        textAlign: "left",
        fontSize: "11px",
        fontWeight: 600,
        color: "var(--dsw-alias-label-caption)",
        padding: "6px",
        borderBottom: "1px solid var(--dsw-alias-border-l4)",
        textAlign: "center",
        whiteSpace: "nowrap",
      },
      td: {
        padding: "6px",
        borderBottom: "1px solid var(--dsw-alias-border-l4)",
        verticalAlign: "middle",
        color: "var(--dsw-alias-label-primary)",
        fontSize: "13px",
        textAlign: "center",
      },
      group: {
        marginTop: "16px",
        fontSize: "12px",
        fontWeight: 600,
        color: "var(--dsw-alias-label-secondary)",
      },
      tag: {
        display: "inline-block",
        padding: "0 6px",
        borderRadius: "999px",
        fontSize: "11px",
        lineHeight: "16px",
        marginLeft: "6px",
        border: "1px solid currentColor",
        opacity: 0.85,
      },
      scroll: { maxHeight: "46vh", overflow: "auto" },
      updateBar: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "10px",
        marginBottom: "10px",
        padding: "9px 10px",
        borderRadius: "var(--dsw-radius-md)",
        border: "1px solid var(--dsw-alias-border-l4)",
        background: "var(--dsw-alias-fill-l1, transparent)",
      },
      updateText: {
        flex: "1 1 280px",
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "3px",
        fontSize: "13px",
        lineHeight: "18px",
        color: "var(--dsw-alias-label-primary)",
        overflowWrap: "anywhere",
      },
      updateActions: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "8px",
        flex: "none",
      },
      updateError: {
        color: "var(--dsw-alias-state-error-primary)",
        fontSize: "12px",
        lineHeight: "17px",
        whiteSpace: "pre-wrap",
      },
      updateSuccess: {
        color: "var(--dsw-alias-state-success-primary)",
        fontSize: "12px",
        lineHeight: "17px",
        whiteSpace: "pre-wrap",
      },
    };

    /**
     * 状态标签：
     *   正常 绿 / 空会话 灰 / 未登记 红 / 无法识别 灰 / 待收养 橙 / 已归档 淡蓝 / 置顶 蓝
     */
    const TAG_COLOR = {
      normal: "var(--dsw-alias-state-success-primary)",
      blank: "var(--dsw-alias-state-idle-primary)",
      orphan: "var(--dsw-alias-state-error-primary)",
      unreadable: "var(--dsw-alias-state-idle-primary)",
      pending: "var(--dsw-alias-state-warn-primary)",
      archived: "var(--dsw-alias-state-business-tertiary)",
      pinned: "var(--dsw-alias-state-business-primary)",
    };

    function Tag({ children, color }) {
      return h(
        "span",
        { style: { ...S.tag, color: color || "var(--dsw-alias-label-tertiary)" } },
        children,
      );
    }

    /**
     * 状态列。未登记 ≠ 无法识别：前者是合法日志但没有工作区归属，后者无法由
     * 官方 API 识别，插件不会对其执行任何删除。其余状态可以叠加。
     */
    function TdStatusTags({ row }) {
      const tags = [];
      if (row.orphan) tags.push(h(Tag, { key: "orphan", color: TAG_COLOR.orphan }, "未登记"));
      else if (row.pendingAdoption) {
        tags.push(h(Tag, { key: "pending", color: TAG_COLOR.pending }, "待收养"));
      }
      if (row.unreadable) tags.push(h(Tag, { key: "unreadable", color: TAG_COLOR.unreadable }, "无法识别"));
      if (row.blank) tags.push(h(Tag, { key: "blank", color: TAG_COLOR.blank }, "空会话"));
      if (row.archived) tags.push(h(Tag, { key: "archived", color: TAG_COLOR.archived }, "已归档"));
      if (row.pinned) tags.push(h(Tag, { key: "pinned", color: TAG_COLOR.pinned }, "置顶"));
      if (tags.length === 0) {
        tags.push(h(Tag, { key: "normal", color: TAG_COLOR.normal }, "正常"));
      }
      return tags;
    }

    // ------------------------------------------------------------ 确认框
    function DeleteConfirmHost() {
      const request = usePendingRequest();
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState(null);

      if (!request) return null;

      const isError = request.kind === "error";

      const settle = (value) => {
        const done = request.settle;
        setPendingRequest(null);
        setBusy(false);
        setError(null);
        if (typeof done === "function") done(value);
      };

      const body = isError
        ? []
        : [
            request.items && request.items.length > 0
              ? h(
                  "ul",
                  { key: "items", style: S.kv },
                  request.items.map((item, index) => h("li", { key: index }, item)),
                )
              : null,
            error ? h("div", { key: "err", role: "alert", style: S.error }, error) : null,
          ].filter(Boolean);

      const footer = isError
        ? [h(Button, { key: "ack", variant: "primary", onClick: () => settle(false) }, "知道了")]
        : [
            // 主操作放左边、取消放右边（按使用方要求，与 Modal 默认顺序相反）
            h(
              Button,
              { key: "ok", variant: "primary", disabled: busy, onClick: () => settle(true) },
              busy ? "处理中…" : (request.confirmLabel || "永久删除"),
            ),
            h(
              Button,
              { key: "cancel", variant: "outline", disabled: busy, onClick: () => settle(false) },
              "取消",
            ),
          ];

      if (!Modal) return null;
      return h(
        Modal,
        {
          open: true,
          onClose: () => settle(false),
          closeLabel: "关闭",
          title: request.title,
          description: request.description,
          className: "dsh-reaper-confirm",
          footer,
        },
        body,
      );
    }

    // ------------------------------------------------------------ 清理面板
    function ReaperPanel() {
      const open = usePanelOpen();
      const [data, setData] = react.useState(null);
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState(null);
      const [selected, setSelected] = react.useState(() => ({}));
      const [updateInfo, setUpdateInfo] = react.useState(null);
      const [updateState, setUpdateState] = react.useState(null);
      const [updateBusy, setUpdateBusy] = react.useState(false);
      const [updateError, setUpdateError] = react.useState(null);
      const updateTimer = react.useRef(null);
      const pollGeneration = react.useRef(0);

      /** 操作结果走 DSH 的 Toast 浮层，不再占用面板内的行。 */
      const showNote = pushToast;

      const refresh = async () => {
        setBusy(true);
        try {
          setData(await api("stats", {}));
          setError(null);
        } catch (caught) {
          setError(`读取失败：${caught.message}`);
        } finally {
          setBusy(false);
        }
      };

      /**
       * 自更新会短暂卸载本插件，API 路由可能在这几秒内返回 404 / 非 JSON。
       * 因此轮询遇到网络错误不立刻报失败，而是在总时限内继续等新后端或恢复后的旧后端。
       */
      const startUpdatePolling = () => {
        const token = (pollGeneration.current += 1);
        const startedAt = Date.now();
        if (updateTimer.current) clearTimeout(updateTimer.current);

        const tick = async () => {
          if (token !== pollGeneration.current) return;
          let next = null;
          try {
            next = await api("updateStatus", {});
          } catch (caught) {
            // 卸载/安装间隙的正常断连；下面按总时限继续重试。
          }
          if (token !== pollGeneration.current) return;
          if (next) {
            setUpdateState(next);
            if (next.status !== "running") {
              updateTimer.current = null;
              if (next.status === "success") {
                setUpdateError(null);
                pushToast(`已更新到 v${next.to}`);
              }
              return;
            }
          }
          if (Date.now() - startedAt > UPDATE_POLL_LIMIT_MS) {
            setUpdateState((prev) => (
              prev && prev.status === "running"
                ? { ...prev, status: "unknown", step: "waiting", message: "更新期间插件暂时不可达，结果尚未确认。" }
                : prev
            ));
            setUpdateError("等待更新结果超时。请关闭后重新打开面板查看状态；若插件未恢复，请到 DSH 插件管理确认版本或重新安装。");
            return;
          }
          updateTimer.current = setTimeout(tick, UPDATE_POLL_MS);
        };
        tick();
      };

      const resumeUpdate = async () => {
        if (updateTimer.current) clearTimeout(updateTimer.current);
        const token = (pollGeneration.current += 1);
        try {
          const current = await api("updateStatus", {});
          if (token !== pollGeneration.current) return;
          setUpdateState(current);
          if (current.status === "running") {
            setUpdateError(null);
            startUpdatePolling();
          }
        } catch (caught) {
          if (token !== pollGeneration.current) return;
          setUpdateError(`读取更新状态失败：${caught.message}`);
        }
      };

      const checkUpdate = async () => {
        if (updateBusy) return;
        if (updateState && updateState.status === "running") return;
        setUpdateBusy(true);
        setUpdateError(null);
        setUpdateState(null);
        try {
          const info = await api("updateCheck", {});
          setUpdateInfo(info);
          if (info.status === "up-to-date") {
            pushToast(`当前 v${info.currentVersion} 已是最新版本`);
          }
        } catch (caught) {
          setUpdateInfo(null);
          setUpdateError(`检查更新失败：${caught.message}`);
        } finally {
          setUpdateBusy(false);
        }
      };

      const installUpdate = async () => {
        if (!updateInfo || updateInfo.status !== "available" || updateBusy) return;
        if (updateState && updateState.status === "running") return;
        const from = updateInfo.currentVersion || CLIENT_VERSION;
        const target = updateInfo.latestVersion;
        const isRelease = updateInfo.channel === "release";
        const confirmed = await requestDelete({
          kind: "update",
          title: `更新会话清理到 v${target}？`,
          description: isRelease
            ? `将从 v${from} 更新到正式版 v${target}（${updateInfo.tag || `v${target}`}）。`
            : `将从 v${from} 更新到 main 快照 v${target}（${String(updateInfo.sha).slice(0, 7)}）。`,
          items: [
            isRelease
              ? "从 GitHub 本仓库的正式 Release 下载安装包，按发布清单校验 SHA-256，并检查归档路径与包身份后再安装"
              : "从 GitHub main 的固定 commit 下载源码快照，校验归档路径、包版本与仓库身份后再安装",
            "先下载并校验到本地；若下载或校验失败，不会卸载当前版本",
            "安装包交给 DSH 官方插件管理器，以本地文件方式安装",
            "支持热重载时，安装期间会短暂停用当前插件，不能清理会话",
            "安装失败会自动尝试恢复旧版本；若恢复也失败，会给出本地备份位置",
            "若当前环境不能热重载，安装完成后需要重启 DSH 才会生效",
          ],
          confirmLabel: `更新到 v${target}`,
        });
        if (!confirmed) return;
        setUpdateBusy(true);
        setUpdateError(null);
        try {
          const started = await api("updateStart", {
            version: target,
            channel: updateInfo.channel,
            sha: updateInfo.sha || null,
            sha256: updateInfo.sha256 || null,
          });
          setUpdateState(started);
          setUpdateInfo(null);
          if (started.status === "running") {
            startUpdatePolling();
          } else if (started.status === "failed") {
            setUpdateError(started.error || started.message || "更新失败");
          }
        } catch (caught) {
          setUpdateError(`启动更新失败：${caught.message}`);
        } finally {
          setUpdateBusy(false);
        }
      };

      react.useEffect(() => {
        if (open) {
          setUpdateError(null);
          setUpdateInfo(null);
          refresh();
          resumeUpdate();
        } else {
          // 关闭时清空选中。之前 selected 留在组件状态里，关掉再开还是勾着的。
          setSelected({});
          setError(null);
          setUpdateInfo(null);
          setUpdateError(null);
        }
        return () => {
          pollGeneration.current += 1;
          if (updateTimer.current) {
            clearTimeout(updateTimer.current);
            updateTimer.current = null;
          }
        };
      }, [open]);

      if (!open || !Modal) return null;

      const sessions = data ? data.sessions : [];
      const totals = data
        ? data.totals
        : {
            count: 0,
            bytes: 0,
            orphanCount: 0,
            orphanBytes: 0,
            pendingCount: 0,
            pendingBytes: 0,
            unreadableCount: 0,
            cacheCount: 0,
            cacheBytes: 0,
          };
      const selectedIds = Object.keys(selected).filter((id) => (
        selected[id] && !sessions.some((row) => row.sessionId === id && row.unreadable)
      ));
      const isUpdateRunning = Boolean(updateState && updateState.status === "running");
      const actionsLocked = busy || updateBusy || isUpdateRunning;
      const shownVersion = (updateState && updateState.runningVersion && updateState.runningVersion !== "unknown"
        ? updateState.runningVersion
        : null) || (updateInfo && updateInfo.currentVersion) || CLIENT_VERSION;
      const backendUpdated = Boolean(updateState && updateState.status === "success" && updateState.runtimeAtTarget);
      const clientStale = backendUpdated && CLIENT_VERSION !== updateState.runningVersion;
      const runtimePending = Boolean(
        updateState && updateState.status === "success" && !updateState.restartRequired && !backendUpdated,
      );
      const shownUpdateError = updateError
        || (updateState && updateState.status === "failed" ? (updateState.error || updateState.message) : null);

      const toggle = (id) => setSelected((prev) => ({ ...prev, [id]: !prev[id] }));

      /**
       * 按组全选。之前这里的实现是全局的：任何一个组的表头都调用同一个
       * toggleAll，勾一个组等于勾了全部会话——截图里「已选 5 个」就是这么来的。
       */
      const toggleGroup = (rows) => {
        const selectable = rows.filter((row) => !row.unreadable);
        if (selectable.length === 0) return;
        const allSelected = selectable.every((row) => selected[row.sessionId]);
        setSelected((prev) => {
          const next = { ...prev };
          for (const row of selectable) {
            if (allSelected) delete next[row.sessionId];
            else next[row.sessionId] = true;
          }
          return next;
        });
      };

      const revealSessionDir = async (row) => {
        try {
          await api("reveal", { sessionId: row.sessionId });
        } catch (caught) {
          pushToast(`打开目录失败：${caught.message}`);
        }
      };

      const revealRootDir = async () => {
        try {
          await api("revealRoot", {});
        } catch (caught) {
          pushToast(`打开 sessions 目录失败：${caught.message}`);
        }
      };

      const deleteOne = async (session) => {
        const confirmed = await requestDelete({
          kind: "single",
          sessionId: session.sessionId,
          ...buildDeletePrompt(session.title || shortId(session.sessionId)),
        });
        if (!confirmed) return;
        setBusy(true);
        try {
          await api("delete", { sessionId: session.sessionId });
          await refresh();
          pushToast("已永久删除");
        } catch (caught) {
          setError(`删除失败：${caught.message}`);
          await refresh();
        } finally {
          setBusy(false);
        }
      };

      const deleteSelected = async () => {
        if (selectedIds.length === 0) return;
        const confirmed = await requestDelete({
          kind: "bulk",
          title: `永久删除选中的 ${selectedIds.length} 个会话`,
          description: "会先停止正在运行的会话，再删除日志并同步工作区、归档和置顶引用，无法恢复。",
          items: selectedIds.slice(0, 8).map((id) => shortId(id)).concat(
            selectedIds.length > 8 ? [`…以及另外 ${selectedIds.length - 8} 个`] : [],
            ["子代理 / 侧对话后代一并删除；普通分叉 / 回溯的独立会话不会一并删除"],
            ["未保存的进行中内容可能丢失；投影缓存不做在线强删"],
          ),
        });
        if (!confirmed) return;
        setBusy(true);
        try {
          const result = await api("deleteMany", { sessionIds: selectedIds });
          setSelected({});
          await refresh();
          const failed = result.failed || [];
          if (failed.length > 0) {
            setError(`删除 ${result.done.length} 个；${failed.length} 个失败：${failed[0].message}`);
            return;
          }
          pushToast(`已完成：${result.done.length} 个所选会话已删除或不存在`);
        } catch (caught) {
          setError(`批量删除失败：${caught.message}`);
        } finally {
          setBusy(false);
        }
      };

      const purgeOrphans = async () => {
        const confirmed = await requestDelete({
          kind: "orphan",
          title: `清理 ${totals.orphanCount} 个未登记会话`,
          description: `共 ${fmtBytes(totals.orphanBytes)}。这些日志能解析但没有工作区归属，也没有可用于自动收养的 cwd。清理将逐个调用 DSH 官方删除，无法恢复。`,
          items: (data ? data.orphans : []).slice(0, 8).map((row) => shortId(row.sessionId)),
        });
        if (!confirmed) return;
        setBusy(true);
        try {
          const result = await api("orphans", {});
          await refresh();
          const cleaned = result.filter((item) => !item.skipped && !item.error).length;
          const trouble = result.filter((item) => item.error);
          if (trouble.length > 0) {
            setError(`已清理 ${cleaned} 个；${trouble.length} 个失败：${trouble[0].error}`);
          } else {
            pushToast(`已清理 ${cleaned} 个未登记会话`);
          }
        } catch (caught) {
          setError(`清理失败：${caught.message}`);
        } finally {
          setBusy(false);
        }
      };

      // 分组顺序 + 组内顺序都要跟 DSH 侧边栏一致：
      //   组顺序 = registry.workspaceIds（data.workspaces 的顺序）
      //   组内顺序 = workspace.sessionIds（账本里的显示顺序，不是目录扫描顺序）
      // 关键：组的键必须是 workspace.id，不是 path。两个工作区可以指向同一路径，
      // 用 path 建 Map 会把两个组压成一个（甚至在没有重复插入时丢掉整组记录）。
      const workspaceByKey = new Map();
      const order = [];
      const rankByKey = new Map();
      for (const workspace of data ? data.workspaces : []) {
        const key = `workspace:${String(workspace.id)}`;
        workspaceByKey.set(key, workspace);
        order.push(key);
        rankByKey.set(
          key,
          new Map(workspace.sessionIds.map((id, index) => [id, index])),
        );
      }
      const groups = new Map();
      for (const key of order) groups.set(key, []);
      const loose = [];
      for (const session of sessions) {
        const key = session.workspaceId === null || session.workspaceId === undefined
          ? null
          : `workspace:${String(session.workspaceId)}`;
        if (key !== null && groups.has(key)) groups.get(key).push(session);
        else loose.push(session);
      }
      for (const key of order) {
        const rows = groups.get(key);
        if (rows.length === 0) {
          groups.delete(key);
          continue;
        }
        const rank = rankByKey.get(key);
        if (rank !== undefined) {
          const tail = Number.MAX_SAFE_INTEGER;
          rows.sort((left, right) => {
            const a = rank.has(left.sessionId) ? rank.get(left.sessionId) : tail;
            const b = rank.has(right.sessionId) ? rank.get(right.sessionId) : tail;
            return a - b;
          });
        }
      }
      // 未登记的按最近修改时间倒序，跟 DSH 的 Ungrouped 一致
      loose.sort((left, right) => (right.mtime ?? 0) - (left.mtime ?? 0));
      if (loose.length > 0) groups.set("", loose);

      const body = [];

      // 顶部：sessions 根目录 + 打开按钮；统计信息弱化放在下一行。
      // marginTop:-20px 抵消 Modal 内 `_body_` 自带的 margin-top:20px ——
      // 那 20px 原本用来和 description 分隔，这里没有 description，留着就是一段空白。
      body.push(
        h(
          "div",
          {
            key: "root",
            style: {
              display: "flex",
              alignItems: "center",
              gap: "6px",
              marginTop: "-20px",
              marginBottom: "2px",
            },
          },
          h(
            "span",
            {
              style: {
                fontFamily: "var(--dsw-font-mono, monospace)",
                fontSize: "13px",
                wordBreak: "break-all",
                color: "var(--dsw-alias-label-primary)",
              },
            },
            data ? data.root || data.home : "读取中…",
          ),
          Button && BrowseIcon
            ? withTip(
                "在资源管理器中打开",
                h(
                  Button,
                  { variant: "ghost", onClick: revealRootDir },
                  h(BrowseIcon, { size: 14 }),
                ),
              )
            : null,
        ),
      );
      body.push(
        h(
          "div",
          { key: "summary", style: { ...S.meta, marginBottom: "10px" } },
          `${totals.count} 个会话 · 共 ${fmtBytes(totals.bytes)}`
            + (totals.unreadableCount > 0 ? ` · ${totals.unreadableCount} 个无法识别（不可删除）` : ""),
        ),
      );

      // 自更新栏：优先 GitHub 正式 Release，开发版回退 main 固定 commit；
      // 下载校验通过后才交给 DSH 官方 pluginManager，不直接改依赖文件。
      const runningLabel = updateState && updateState.step === "checking" ? "正在核对 GitHub 更新来源…"
        : updateState && updateState.step === "downloading" ? "正在下载安装包…"
          : updateState && updateState.step === "verifying" ? "正在校验安装包 SHA-256 与内容…"
            : updateState && updateState.step === "backing-up" ? "正在备份当前版本…"
              : updateState && updateState.step === "removing" ? "正在卸载旧版本…"
                : updateState && updateState.step === "installing" ? "正在安装新版本…"
                  : updateState && updateState.step === "restoring" ? "安装失败，正在恢复旧版本…"
                    : "正在更新…";
      const updateLines = [];
      updateLines.push(
        h(
          "div",
          { key: "line" },
          h("strong", null, `会话清理 v${shownVersion}`),
          updateInfo && updateInfo.status === "available" && !isUpdateRunning
            ? h(
                "span",
                { style: S.meta },
                ` · 发现新版本 v${updateInfo.latestVersion}${updateInfo.channel === "release" ? "（正式版）" : updateInfo.channel === "main" ? "（main 开发快照）" : ""}`,
              )
            : null,
          updateInfo && updateInfo.status === "up-to-date" && !isUpdateRunning
            ? h(
                "span",
                { style: S.meta },
                ` · 已是最新版本${updateInfo.latestVersion !== updateInfo.currentVersion ? `（远端 main 快照为 v${updateInfo.latestVersion}）` : ""}`,
              )
            : null,
          isUpdateRunning
            ? h("span", { style: S.meta }, ` · 正在更新到 v${updateState.to || "…"}`)
            : null,
        ),
      );
      if (updateInfo && updateInfo.status === "available" && !isUpdateRunning) {
        updateLines.push(
          h(
            "div",
            { key: "available", style: S.meta },
            [
              updateInfo.channel === "release"
                ? `正式版 ${updateInfo.tag || `v${updateInfo.latestVersion}`} · SHA-256 ${String(updateInfo.sha256 || "").slice(0, 12)}…`
                : `main commit ${String(updateInfo.sha || "").slice(0, 7)}`,
              updateInfo.notes || "",
              fmtTime(updateInfo.publishedAt),
            ].filter(Boolean).join(" · "),
          ),
        );
      }
      if (isUpdateRunning) {
        updateLines.push(
          h("div", { key: "running", style: S.meta }, updateState.message || runningLabel),
        );
      }
      if (shownUpdateError) {
        updateLines.push(
          h("div", { key: "err", role: "alert", style: S.updateError }, shownUpdateError),
        );
        if (updateState && updateState.status === "failed" && updateState.message && updateState.message !== shownUpdateError) {
          updateLines.push(h("div", { key: "err-note", style: S.meta }, updateState.message));
        }
      } else if (updateState && updateState.status === "success") {
        updateLines.push(
          h(
            "div",
            { key: "done", style: S.updateSuccess },
            updateState.message || `已更新到 v${updateState.to}。`,
          ),
        );
        if (clientStale) {
          updateLines.push(
            h("div", { key: "stale-ui", style: S.meta }, "新版本后端已就绪，当前页面还是旧界面；刷新页面即可加载新界面。"),
          );
        } else if (runtimePending) {
          updateLines.push(
            h("div", { key: "stale-runtime", style: S.meta }, "新版本已安装，当前运行的后端仍是旧版；请刷新页面或重启 DSH 使新版本生效。"),
          );
        }
      }
      const updateActions = [
        h(
          Button,
          { key: "check", variant: "outline", disabled: actionsLocked, onClick: checkUpdate },
          updateBusy && !isUpdateRunning ? "处理中…" : "检查更新",
        ),
      ];
      if (updateInfo && updateInfo.status === "available" && !isUpdateRunning) {
        updateActions.push(
          h(
            Button,
            { key: "install", variant: "primary", disabled: actionsLocked, onClick: installUpdate },
            updateBusy ? "处理中…" : `更新到 v${updateInfo.latestVersion}`,
          ),
        );
      }
      if (clientStale || runtimePending) {
        updateActions.push(
          h(
            Button,
            { key: "reload", variant: "primary", disabled: updateBusy, onClick: () => window.location.reload() },
            "刷新界面",
          ),
        );
      }
      body.push(
        h(
          "div",
          { key: "update", style: S.updateBar },
          h("div", { style: S.updateText }, updateLines),
          h("div", { style: S.updateActions }, updateActions),
        ),
      );

      if (error) {
        body.push(h("div", { key: "err", role: "alert", style: S.error }, error));
      }

      if (totals.orphanCount > 0) {
        body.push(
          h(
            "div",
            { key: "orphans", className: "dsh-reaper-orphanbar", style: S.orphanBar },
            h(
              "span",
              null,
              h("strong", null, `${totals.orphanCount} 个未登记会话`),
              h(
                "span",
                { style: S.meta },
                ` · ${fmtBytes(totals.orphanBytes)} · 日志可解析，但没有工作区归属，也没有可供自动收养的 cwd`,
              ),
            ),
            Button
              ? h(
                  Button,
                  { variant: "primary", disabled: actionsLocked, onClick: purgeOrphans },
                  "全部清理",
                )
              : null,
          ),
        );
      }

      if (totals.pendingCount > 0) {
        body.push(
          h(
            "div",
            { key: "pending", style: S.pendingBar },
            h(
              "span",
              null,
              h("strong", null, `${totals.pendingCount} 个会话待收养`),
              h(
                "span",
                { style: S.meta },
                ` · ${fmtBytes(totals.pendingBytes)} · 当前不在账本里，但 header 有 cwd，重启 DSH 会自动归位。不提供删除。`,
              ),
            ),
          ),
        );
      }

      if (totals.cacheCount > 0) {
        body.push(
          h(
            "div",
            { key: "caches", style: { ...S.row, marginBottom: "10px" } },
            h(
              "span",
              { style: S.meta },
              `${totals.cacheCount} 条残留投影缓存 · ${fmtBytes(totals.cacheBytes)} · 仅统计；DSH 会自动忽略，不在线强删`,
            ),
          ),
        );
      }

      if (selectedIds.length > 0) {
        body.push(
          h(
            "div",
            { key: "bulk", style: { ...S.row, marginBottom: "10px" } },
            h("span", { style: S.meta }, `已选 ${selectedIds.length} 个`),
            Button
              ? h(
                  Button,
                  { variant: "primary", disabled: actionsLocked, onClick: deleteSelected },
                  "删除选中",
                )
              : null,
            Button
              ? h(
                  Button,
                  { variant: "outline", onClick: () => setSelected({}) },
                  "取消选择",
                )
              : null,
          ),
        );
      }

      const sections = [];
      for (const [groupKey, rows] of groups) {
        const groupBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
        const head = h(
          "thead",
          { key: "h" },
          h(
            "tr",
            null,
            h(
              "th",
              { style: { ...S.th, width: "28px" } },
              h("input", {
                type: "checkbox",
                checked: rows.some((row) => !row.unreadable)
                  && rows.filter((row) => !row.unreadable).every((row) => selected[row.sessionId]),
                disabled: rows.every((row) => row.unreadable),
                onChange: () => toggleGroup(rows),
                style: { accentColor: "var(--dsw-alias-state-business-primary)" },
              }),
            ),
            h("th", { style: { ...S.th, textAlign: "left" } }, "会话"),
            h("th", { style: { ...S.th, width: "88px" } }, "大小"),
            h("th", { style: { ...S.th, width: "132px" } }, "状态"),
            h("th", { style: { ...S.th, width: "88px" } }, "操作"),
          ),
        );
        const tbody = rows.map((row) =>
          h(
            "tr",
            { key: row.sessionId },
            h(
              "td",
              { style: S.td },
              h("input", {
                type: "checkbox",
                checked: Boolean(selected[row.sessionId]),
                disabled: Boolean(row.unreadable),
                onChange: () => toggle(row.sessionId),
                style: { accentColor: "var(--dsw-alias-state-business-primary)" },
              }),
            ),
            h(
              "td",
              { style: { ...S.td, textAlign: "left" } },
              // 标题这一行是给人看的；ID 缩到下面一行给机器看。
              h(
                "div",
                {
                  style: {
                    fontWeight: row.title ? 500 : 400,
                    wordBreak: "break-word",
                    lineHeight: "18px",
                  },
                },
                row.title || shortId(row.sessionId),
              ),
              h(
                "div",
                {
                  className: "dsh-reaper-id",
                  style: { ...S.meta, fontFamily: "var(--dsw-font-mono, monospace)" },
                },
                shortId(row.sessionId),
                row.depth !== null && row.depth > 0 ? ` · 子会话 深度 ${row.depth}` : "",
              ),
            ),
            h("td", { style: S.td }, fmtBytes(row.bytes)),
            h(
              "td",
              { style: S.td },
              h(TdStatusTags, { row }),
            ),
            h(
              "td",
              { style: { ...S.td, width: "88px", whiteSpace: "nowrap" } },
              Button && BrowseIcon
                ? withTip(
                    "在资源管理器中打开",
                    h(
                      Button,
                      { variant: "ghost", onClick: () => revealSessionDir(row) },
                      h(BrowseIcon, { size: 14 }),
                    ),
                  )
                : null,
              Button
                ? withTip(
                    "永久删除此会话（不可恢复）",
                    h(
                      Button,
                      { variant: "ghost", disabled: actionsLocked || Boolean(row.unreadable), onClick: () => deleteOne(row) },
                      trashIcon(14),
                    ),
                  )
                : null,
            ),
          ),
        );
        sections.push(
          h(
            "div",
            { key: groupKey, style: S.group },
            h(
              "div",
              { style: S.row },
              h("span", null, groupTitle(workspaceByKey.get(groupKey))),
              h("span", { style: S.meta }, ` · ${rows.length} 个 · ${fmtBytes(groupBytes)}`),
            ),
            h("table", { style: S.table }, [head, h("tbody", { key: "b" }, tbody)]),
          ),
        );
      }

      if (sections.length === 0) {
        body.push(
          h("div", { key: "empty", style: S.meta }, busy ? "读取中…" : "没有会话"),
        );
      } else {
        body.push(h("div", { key: "list", style: S.scroll }, sections));
      }

      const footer = [
        h(
          Button,
          { key: "refresh", variant: "primary", disabled: actionsLocked, onClick: refresh },
          busy ? "读取中…" : "刷新",
        ),
        h(
          Button,
          { key: "close", variant: "ghost", onClick: () => setPanelOpen(false) },
          "关闭",
        ),
      ];

      return h(
        Modal,
        {
          open: true,
          onClose: () => setPanelOpen(false),
          closeLabel: "关闭",
          title: "会话清理",
          // 路径和统计都放进 children 自己排版（路径 + 按钮一行、统计弱化一行），
          // 不再用 description —— 它只能放纯文本，塞不进按钮。
          className: "dsh-reaper-wide",
          footer,
        },
        body,
      );
    }

    // ------------------------------------------------------------- overlay
    /** 操作结果浮层：DSH 原生 Toast，自带进出动画，播完自己消失。 */
    function ToastHost() {
      const toast = useToastState();
      if (!toast || !Toast) return null;
      return h(Toast, {
        key: `reaper-toast-${toast.id}`,
        text: toast.text,
        tone: "success",
        onDone: () => clearToast(),
      });
    }

    function ReaperOverlay() {
      return h(
        react.Fragment,
        null,
        h(ReaperPanel, null),
        h(DeleteConfirmHost, null),
        h(ToastHost, null),
      );
    }

    // ------------------------------------------------------------------ apply
    const injectClients = ["slots"];

    function apply(ctx) {
      ensureReaperStyle();

      ctx.slots.inject("sidebar.workspaces.session.menu.item", function* () {
        yield ctx.slots.register(
          {
            name: "sidebar.workspaces.session.menu.item",
            id: "reaper-delete",
            order: 500,
          },
          DeleteSessionMenuItem,
        );
      });

      ctx.slots.inject("sidebar.footer.action", () =>
        ctx.slots.register(
          {
            name: "sidebar.footer.action",
            id: PANEL_ID,
            order: 6,
            label: "会话清理",
          },
          (props) => h(ReaperTrigger, { wide: props.wide }),
        ),
      );

      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          {
            name: "shell.overlay",
            id: `${PANEL_ID}-overlay`,
            order: 12,
          },
          () => h(ReaperOverlay, null),
        ),
      );
    }

    exports.apply = apply;
    exports.inject = injectClients;
    return module.exports;
  },
});
