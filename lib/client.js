/**
 * dsh-session-gardener — 前端。
 *
 * 挂三处：
 *   1. sidebar.workspaces.session.menu.item  右键「删除会话（永久）」
 *   2. sidebar.footer.action                 侧栏底部「会话整理」按钮
 *   3. shell.overlay                         整理面板 + 删除确认框
 *
 * 删除一律走后端 /session-gardener/api，前端不做任何文件操作。
 *
 * UI 全部使用 DSH 自己的组件与 token：
 *   MenuItemButton / Modal / Button / Tooltip / IconTrashOutlineRegular
 * 不使用 window.confirm / window.alert / title 属性这些浏览器原生物。
 * 颜色只走 --dsw-* token，深浅主题自动跟随。
 */
window.__ModuleLoader__.load({
  id: "dsh-session-gardener",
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
    const CloseIcon = primitives ? primitives.IconCloseOutlineRegular : null;
    const ChevronRightIcon = primitives ? primitives.IconChevronRightOutlineRegular : null;
    const CheckIcon = primitives ? primitives.IconCheckOutlineRegular : null;

    const API = "/session-gardener/api";
    const PANEL_ID = "dsh-session-gardener-panel";
    const STYLE_ID = "dsh-session-gardener-style";
    const PANEL_EXIT_MS = 160;

    /** 圆角方形 loading：小号用于按钮和行内，大号用于读取提示和删除遮罩。 */
    function loadingSpinner(small) {
      return h("span", {
        className: `dsh-gardener-spinner${small ? " dsh-gardener-spinner-sm" : ""}`,
        "aria-hidden": "true",
      });
    }

    /** 方形复选框图标：none 未选、mixed 部分选中、checked 全部选中。 */
    function checkboxGlyph(state) {
      const checked = state === "checked";
      const mixed = state === "mixed";
      return h(
        "span",
        {
          className: `dsh-gardener-checkbox-glyph${checked ? " is-checked" : ""}${mixed ? " is-mixed" : ""}`,
          "aria-hidden": "true",
        },
        checked && CheckIcon ? h(CheckIcon, { size: 12 }) : null,
      );
    }

    /**
     * 两枚独立的上下 chevron：全部展开时朝外，全部收起时各自翻转朝向内侧。
     * 不能旋转整枚对称图形——旋转 180° 后外观不变，必须让两枚箭头分别换向。
     */
    function expandGlyph(expanded) {
      return h(
        "span",
        {
          className: `dsh-gardener-expand-glyph${expanded ? " is-expanded" : ""}`,
          "aria-hidden": "true",
        },
        h(
          "svg",
          {
            viewBox: "0 0 16 16",
            width: 16,
            height: 16,
            fill: "none",
            focusable: "false",
          },
          h("path", {
            className: "dsh-gardener-expand-chevron dsh-gardener-expand-top",
            d: "M3.5 6.25 8 1.75l4.5 4.5",
          }),
          h("path", {
            className: "dsh-gardener-expand-chevron dsh-gardener-expand-bottom",
            d: "M3.5 9.75 8 14.25l4.5-4.5",
          }),
        ),
      );
    }

    /**
     * DSH 的 Modal 基础壳负责 portal、焦点圈定和 Esc；整理面板用 headless
     * 壳自己画标题、内容区和底栏，从而固定整扇窗的高度，并在数据到达前
     * 就保持完整轮廓。关闭时延后卸载，让遮罩和窗体都能播完淡出。
     */
    function ensureGardenerStyle() {
      if (typeof document === "undefined") return;
      const css = [
        ".dsh-gardener-confirm,.dsh-gardener-confirm[role=dialog]{",
        "width:min(560px,92vw)!important;max-width:min(560px,92vw)!important;}",
        ".dsh-gardener-confirm [role=dialog]{",
        "width:min(560px,92vw)!important;max-width:min(560px,92vw)!important;}",
        /* 整理面板：固定外框，不随加载/数据量伸缩；列表只在内容区滚动。 */
        "[role=dialog].dsh-gardener-panel-dialog{",
        "width:min(920px,94vw)!important;max-width:min(920px,94vw)!important;",
        "height:min(720px,calc(100vh - 48px))!important;max-height:calc(100vh - 48px)!important;",
        "height:min(720px,calc(100dvh - 48px))!important;max-height:calc(100dvh - 48px)!important;",
        "padding:0!important;gap:0!important;display:flex!important;overflow:hidden!important;",
        "animation:dsh-gardener-dialog-in 180ms cubic-bezier(.2,.7,.3,1) both;}",
        ".dsh-gardener-panel-dialog.dsh-gardener-panel-closing{",
        "animation:dsh-gardener-dialog-out 160ms ease-in both;}",
        ".dsh-gardener-panel{position:relative;display:flex;flex-direction:column;box-sizing:border-box;",
        "width:100%;height:100%;min-height:0;flex:1 1 auto;}",
        ".dsh-gardener-panel-head{display:flex;align-items:center;justify-content:space-between;",
        "gap:12px;flex:none;padding:22px 24px 12px;}",
        ".dsh-gardener-panel-title{margin:0;color:var(--dsw-alias-label-primary);",
        "font-size:16px;font-weight:500;line-height:24px;}",
        ".dsh-gardener-panel-close{border-radius:var(--dsw-radius-sm);cursor:pointer;",
        "width:28px;height:28px;color:var(--dsw-alias-label-secondary);background:0 0;",
        "border:none;flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0;}",
        "@media(hover:hover){.dsh-gardener-panel-close:hover{",
        "background:var(--dsw-alias-interactive-bg-hover);}}",
        ".dsh-gardener-panel-scroll{box-sizing:border-box;flex:1 1 auto;min-height:0;width:100%;",
        "padding:2px 24px 8px;overflow-y:auto;overscroll-behavior:contain;}",
        /* 路径、统计、状态条属于固定概览区，不随会话列表滚动。 */
        ".dsh-gardener-panel-overview{box-sizing:border-box;flex:none;width:100%;padding:0 24px;}",
        /* 顶层操作条固定在列表外，展开/选择/删除/刷新在同一行且不随列表滚动。 */
        ".dsh-gardener-list-tools{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex:none;flex-wrap:wrap;",
        "padding:10px 24px 8px;border-top:1px solid var(--dsw-alias-border-l4);",
        "border-bottom:1px solid var(--dsw-alias-border-l4);}",
        ".dsh-gardener-list-tools-actions,.dsh-gardener-list-tools-end{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
        ".dsh-gardener-list-tools-end{margin-left:auto;}",
        /* 可折叠分组：原生按钮作为组头，grid 1fr→0fr 让整块内容上下收展。 */
        ".dsh-gardener-group{margin-top:8px;}",
        ".dsh-gardener-group-toggle{display:flex;align-items:center;gap:8px;width:100%;min-height:42px;",
        "box-sizing:border-box;padding:6px 10px;border:0;border-radius:var(--dsw-radius-md);",
        "background:var(--dsw-alias-fill-l1,transparent);",
        "box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l4);",
        "color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:600;text-align:left;cursor:pointer;",
        "transition:background 150ms ease,box-shadow 150ms ease;}",
        ".dsh-gardener-group-toggle[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);}",
        "@media(hover:hover){.dsh-gardener-group-toggle:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover);}}",
        ".dsh-gardener-group-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px;}",
        ".dsh-gardener-group-toggle:disabled{cursor:default;opacity:.65;}",
        ".dsh-gardener-group-chevron{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;",
        "flex:none;border-radius:7px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);",
        "transition:transform 200ms cubic-bezier(.2,.7,.3,1);}",
        ".dsh-gardener-group-toggle[aria-expanded=true] .dsh-gardener-group-chevron{transform:rotate(90deg);}",
        ".dsh-gardener-group-name{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:20px;}",
        ".dsh-gardener-group-meta{color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;white-space:nowrap;}",
        ".dsh-gardener-group-meta{margin-left:auto;}",
        ".dsh-gardener-group-collapse{display:grid;grid-template-rows:1fr;opacity:1;min-height:0;overflow:hidden;",
        "transition:grid-template-rows 220ms cubic-bezier(.2,.7,.3,1),opacity 180ms ease;}",
        ".dsh-gardener-group-inner{min-height:0;overflow:hidden;}",
        ".dsh-gardener-group.is-collapsed .dsh-gardener-group-collapse{grid-template-rows:0fr;opacity:0;pointer-events:none;}",
        /* 操作按钮拉开层级：实心/描边/轻填充/危险红，避免一排都像同一种灰按钮。 */
        ".dsh-gardener-btn-soft{background:var(--dsw-alias-interactive-bg-hover)!important;",
        "color:var(--dsw-alias-label-primary)!important;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l4)!important;}",
        // 图标和文案切换前后都固定占位，宿主按钮样式后加载也不会改掉宽度。
        ".dsh-gardener-btn-select{box-sizing:border-box;flex:0 0 108px!important;width:108px!important;min-width:108px!important;",
        "padding-left:10px!important;padding-right:10px!important;}",
        "@media(hover:hover){.dsh-gardener-btn-soft:not(:disabled):hover{",
        "background:var(--dsw-alias-interactive-bg-active)!important;}}",
        ".dsh-gardener-btn-danger{color:var(--dsw-alias-state-error-primary)!important;",
        "background:var(--dsw-alias-interactive-bg-hover-danger)!important;",
        "box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary)!important;}",
        "@media(hover:hover){.dsh-gardener-btn-danger:not(:disabled):hover{filter:brightness(.97);}}",
        // 删除/清理期间覆盖整扇面板，直到 API 与列表刷新都完成才和确认框一起撤下。
        ".dsh-gardener-busy-mask{position:absolute;inset:0;z-index:20;display:flex;align-items:center;",
        "justify-content:center;background:var(--dsw-alias-bg-mask-2,rgba(0,0,0,.38));",
        "backdrop-filter:blur(1.5px);animation:dsh-gardener-mask-in 160ms ease-out both;}",
        ".dsh-gardener-busy-card{display:flex;align-items:center;gap:10px;padding:12px 16px;border-radius:12px;",
        "background:var(--dsw-alias-button-floating-fill,var(--dsw-alias-fill-l1,#fff));",
        "color:var(--dsw-alias-label-primary);box-shadow:0 8px 28px rgba(0,0,0,.18);font-size:13px;font-weight:500;}",
        // 读取时同样罩住整扇面板（含标题和关闭按钮）：半透明主题底 + 模糊，中心转圈并拦住所有点击。
        ".dsh-gardener-loading-mask{position:absolute;inset:0;z-index:30;display:flex;align-items:center;justify-content:center;",
        "pointer-events:auto;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 52%,transparent);",
        "backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:dsh-gardener-mask-in 160ms ease-out both;}",
        ".dsh-gardener-loading{display:flex;flex-direction:column;align-items:center;",
        "justify-content:center;gap:12px;min-height:420px;height:100%;",
        "color:var(--dsw-alias-label-tertiary);font-size:13px;}",
        // 圆角方形 loading：外轮廓整体旋转，大号用于读取提示/删除遮罩，小号用于按钮和行内。
        ".dsh-gardener-spinner{box-sizing:border-box;width:24px;height:24px;flex:none;border-radius:7px;",
        "border:2px solid color-mix(in srgb,currentColor 30%,transparent);border-top-color:currentColor;border-right-color:color-mix(in srgb,currentColor 62%,transparent);",
        "animation:dsh-gardener-spin 760ms linear infinite;will-change:transform;}",
        ".dsh-gardener-spinner-sm{width:16px;height:16px;border-radius:5px;}",
        ".dsh-gardener-button-loading{display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;}",
        // 官方 disabled 会把整个按钮连同 loading 图标一起压到 40% 透明度，忙碌按钮保留可读的进度提示。
        ".dsh-gardener-btn-busy:disabled{opacity:.82!important;}",
        // 工具栏的全选按钮使用真正的方形多选框字形：未选 / 部分选中 / 全选三态。
        ".dsh-gardener-checkbox-glyph{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;",
        "flex:none;width:16px;height:16px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs);",
        "background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary-foreground);}",
        ".dsh-gardener-checkbox-glyph.is-checked,.dsh-gardener-checkbox-glyph.is-mixed{",
        "border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill);}",
        ".dsh-gardener-checkbox-glyph.is-mixed::after{content:'';display:block;width:8px;height:2px;border-radius:1px;background:currentColor;}",
        // 展开时两枚 chevron 朝外；全部收起时各自绕自身中心翻面、朝内。整枚旋转因对称不会改变外观。
        ".dsh-gardener-expand-glyph{display:block;width:16px;height:16px;flex:none;line-height:0;}",
        ".dsh-gardener-expand-glyph svg{display:block;width:16px;height:16px;overflow:visible;}",
        ".dsh-gardener-expand-chevron{fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;",
        "transform-box:fill-box;transform-origin:center;transition:transform 220ms cubic-bezier(.2,.7,.3,1);}",
        ".dsh-gardener-expand-glyph.is-expanded .dsh-gardener-expand-chevron{transform:rotate(180deg);}",
        // 首次读取使用与真实结构一致的骨架屏：顶部概览在固定区，分组在滚动区，扫光动画横穿全部占位块。
        ".dsh-gardener-skeleton-overview{box-sizing:border-box;display:flex;flex-direction:column;gap:9px;padding-top:2px;padding-bottom:12px;}",
        ".dsh-gardener-skeleton-root{display:flex;align-items:center;justify-content:space-between;gap:12px;height:24px;}",
        ".dsh-gardener-skeleton-summary{display:flex;align-items:center;height:18px;}",
        ".dsh-gardener-skeleton{display:flex;flex-direction:column;gap:8px;padding:6px 0 18px;}",
        // 首次读取与手动刷新都铺完整骨架；顶部提示遮罩独立盖在整扇面板上，不随滚动区移动。
        ".dsh-gardener-loading-stage{position:relative;display:flex;flex-direction:column;width:100%;min-height:420px;}",
        ".dsh-gardener-loading-indicator{box-sizing:border-box;display:flex;align-items:center;gap:10px;max-width:calc(100% - 32px);padding:12px 16px;",
        "border-radius:12px;pointer-events:none;white-space:nowrap;",
        "background:var(--dsw-alias-button-floating-fill,var(--dsw-alias-fill-l1,#fff));",
        "color:var(--dsw-alias-label-primary);box-shadow:0 8px 28px rgba(0,0,0,.12),0 0 0 1px var(--dsw-alias-border-l4);",
        "font-size:13px;font-weight:500;}",
        // 骨架工具栏按真实按钮尺寸占位：左 108+106，右 106+57，高 36、间距 8。
        ".dsh-gardener-skeleton-toolbar{justify-content:space-between;pointer-events:none;}",
        ".dsh-gardener-skeleton-toolbar-group{display:flex;align-items:center;gap:8px;}",
        ".dsh-gardener-skeleton-button{width:108px;height:36px;border-radius:var(--dsw-radius-md);}",
        ".dsh-gardener-skeleton-button.is-expand,.dsh-gardener-skeleton-button.is-delete{width:106px;}",
        ".dsh-gardener-skeleton-button.is-refresh{width:57px;}",
        ".dsh-gardener-skeleton-bar,.dsh-gardener-skeleton-box,.dsh-gardener-skeleton-pill,.dsh-gardener-skeleton-action,.dsh-gardener-skeleton-chevron,.dsh-gardener-skeleton-button{",
        "display:block;position:relative;overflow:hidden;flex:none;border-radius:var(--dsw-radius-xs);",
        "background-color:var(--dsw-alias-bg-skeleton,var(--dsw-alias-interactive-bg-hover));",
        "background-image:linear-gradient(100deg,transparent 20%,color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent) 42%,transparent 64%);",
        "background-size:240% 100%;background-repeat:no-repeat;",
        "animation:dsh-gardener-skeleton-shimmer 1.55s linear infinite;}",
        ".dsh-gardener-skeleton-bar{height:12px;}",
        ".dsh-gardener-skeleton-sub{height:9px;}",
        ".dsh-gardener-skeleton-sizer{width:38px;height:10px;}",
        ".dsh-gardener-skeleton-group{display:flex;flex-direction:column;gap:2px;}",
        ".dsh-gardener-skeleton-group-head{box-sizing:border-box;display:flex;align-items:center;gap:8px;min-height:42px;padding:6px 10px;",
        "border-radius:var(--dsw-radius-md);background:var(--dsw-alias-fill-l1,transparent);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l4);}",
        ".dsh-gardener-skeleton-chevron{width:24px;height:24px;border-radius:7px;flex:none;}",
        ".dsh-gardener-skeleton-group-meta{width:96px;height:10px;margin-left:auto;}",
        ".dsh-gardener-skeleton-table{display:flex;flex-direction:column;}",
        ".dsh-gardener-skeleton-thead,.dsh-gardener-skeleton-row{display:grid;grid-template-columns:34px minmax(0,1fr) 88px 132px 88px;align-items:center;padding:0 6px;}",
        ".dsh-gardener-skeleton-thead{box-sizing:border-box;min-height:30px;border-bottom:1px solid var(--dsw-alias-border-l4);}",
        ".dsh-gardener-skeleton-thead .dsh-gardener-skeleton-bar{height:8px;justify-self:start;}",
        ".dsh-gardener-skeleton-row{box-sizing:border-box;min-height:58px;",
        "border-bottom:1px solid var(--dsw-alias-border-l4);}",
        ".dsh-gardener-skeleton-row:last-child{border-bottom:0;}",
        ".dsh-gardener-skeleton-box{width:16px;height:16px;border-radius:4px;justify-self:center;}",
        ".dsh-gardener-skeleton-main{display:flex;flex-direction:column;gap:7px;min-width:0;padding-right:16px;}",
        ".dsh-gardener-skeleton-pill{width:58px;height:20px;border-radius:999px;justify-self:start;}",
        ".dsh-gardener-skeleton-action{width:24px;height:24px;border-radius:var(--dsw-radius-sm);}",
        ".dsh-gardener-skeleton-actions{display:flex;align-items:center;gap:6px;}",
        // 删除后的刷新由 deleting 驱动整框忙碌遮罩；用户手动刷新才进入上面的整框骨架。
        ".dsh-gardener-row-deleting{opacity:.52;}",
        /* 只对整理面板的官方 Modal 壳改动画；确认框仍保持官方默认行为。 */
        "div[role=presentation]:has(> .dsh-gardener-panel-dialog) > div[aria-hidden=true]::after{",
        "animation:dsh-gardener-mask-in 180ms ease-out both;}",
        "div[role=presentation]:has(> .dsh-gardener-panel-dialog.dsh-gardener-panel-closing)",
        " > div[aria-hidden=true]::after{animation:dsh-gardener-mask-out 160ms ease-in both;}",
        "@keyframes dsh-gardener-mask-in{from{opacity:0}to{opacity:1}}",
        "@keyframes dsh-gardener-mask-out{from{opacity:1}to{opacity:0}}",
        "@keyframes dsh-gardener-dialog-in{from{opacity:0;transform:translateY(6px) scale(.992)}",
        "to{opacity:1;transform:translateY(0) scale(1)}}",
        "@keyframes dsh-gardener-dialog-out{from{opacity:1;transform:translateY(0) scale(1)}",
        "to{opacity:0;transform:translateY(4px) scale(.994)}}",
        "@keyframes dsh-gardener-spin{to{transform:rotate(360deg)}}",
        "@keyframes dsh-gardener-skeleton-shimmer{from{background-position:100% 0}to{background-position:0% 0}}",
        "@media(prefers-reduced-motion:reduce){",
        "[role=dialog].dsh-gardener-panel-dialog,.dsh-gardener-panel-dialog.dsh-gardener-panel-closing,",
        "div[role=presentation]:has(> .dsh-gardener-panel-dialog) > div[aria-hidden=true]::after,",
        "div[role=presentation]:has(> .dsh-gardener-panel-dialog.dsh-gardener-panel-closing)",
        " > div[aria-hidden=true]::after{animation-duration:1ms!important;}",
        ".dsh-gardener-busy-mask{animation-duration:1ms!important;}",
        ".dsh-gardener-group-collapse,.dsh-gardener-group-chevron,.dsh-gardener-expand-chevron{transition-duration:1ms!important;}",
        ".dsh-gardener-spinner{animation-duration:1.6s;}",
        ".dsh-gardener-skeleton-bar,.dsh-gardener-skeleton-box,.dsh-gardener-skeleton-pill,.dsh-gardener-skeleton-action,.dsh-gardener-skeleton-chevron,.dsh-gardener-skeleton-button{animation:none!important;}}",
        "/* 会话 id 单行显示，不再折成三行 */",
        ".dsh-gardener-id{",
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;",
        "font-variant-numeric:tabular-nums;letter-spacing:-0.1px;}",
        "/* 孤儿提示条：文案不换行，按钮不被挤成两行 */",
        ".dsh-gardener-orphanbar{flex-wrap:nowrap;}",
        ".dsh-gardener-orphanbar>button{flex:none;white-space:nowrap;}",
        "/* 侧栏展开时占满整行，让悬停背景与其它底部入口同宽 */",
        // DSH 官方 Button 的 .button 同样声明 justify-content:center；模块样式
        // 后加载时会盖过普通规则。这里需要 !important 才能让图标和文案整行靠左。
        ".dsh-gardener-trigger-wide{width:100%!important;justify-content:flex-start!important;text-align:left!important;}",
      ].join("");
      let el = document.getElementById(STYLE_ID);
      if (!el) {
        el = document.createElement("style");
        el.id = STYLE_ID;
        document.head.appendChild(el);
      }
      // 插件更新会在同一页面里替换客户端代码；旧 apply 注入的同 id 样式还在，
      // 不能看到 id 就返回，否则新组件拿到的仍是上一版 CSS（热更新后弹窗坍缩）。
      if (el.textContent !== css) el.textContent = css;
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
      if (!workspace) return "未分组";
      const title = workspace.title || baseName(workspace.path) || shortId(workspace.id);
      return displayWorkspaceTitle(title);
    }

    /**
     * 删除确认框里的失败信息。活 Agent 持有的会话由调用方附上“分组 + 标题”，
     * 让用户能直接对上是哪几条，而不是只看到一段与列表脱节的错误码。
     */
    function liveAgentHeldMessage(count) {
      return `以上「${count}」个会话存在活Agent并持有写锁，导致删除失败;\n请重启DSH后，以不进入对应会话的情况下再进行删除;`;
    }

    function attachLiveAgentTargets(caught, targets) {
      if (caught?.code !== "LIVE_AGENT_HELD") return caught;
      const attached = Array.isArray(caught.liveAgentSessions) && caught.liveAgentSessions.length > 0
        ? caught.liveAgentSessions
        : targets;
      const rows = (Array.isArray(attached) ? attached : [])
        .filter((row) => row && typeof row === "object")
        .map((row) => ({
          groupTitle: String(row.groupTitle || "未分组"),
          sessionTitle: String(row.sessionTitle || "未命名会话"),
        }));
      if (rows.length === 0) return caught;
      const error = new Error(liveAgentHeldMessage(rows.length));
      error.code = caught.code;
      error.detail = caught.detail;
      error.cause = caught;
      error.liveAgentSessions = rows;
      if (Array.isArray(caught.otherFailures)) error.otherFailures = caught.otherFailures;
      return error;
    }

    function describeDeleteFailure(caught) {
      const raw = String(caught?.message ?? caught ?? "");
      const liveAgentSessions = Array.isArray(caught?.liveAgentSessions)
        ? caught.liveAgentSessions.filter((row) => row && typeof row === "object")
        : [];
      const otherFailures = Array.isArray(caught?.otherFailures)
        ? caught.otherFailures
          .filter((row) => row && typeof row === "object")
          .map((row) => ({
            groupTitle: String(row.groupTitle || "未分组"),
            sessionTitle: String(row.sessionTitle || "未命名会话"),
            message: String(row.message || "未知错误"),
          }))
        : [];
      let message;
      if (liveAgentSessions.length > 0) {
        message = liveAgentHeldMessage(liveAgentSessions.length);
        if (otherFailures.length > 0) {
          message += `\n另有 ${otherFailures.length} 个会话因其他原因删除失败，原因见上方列表。`;
        }
      } else {
        message = caught?.code === "LIVE_AGENT_HELD"
          || /^(?:删除|批量删除|清理)失败/.test(raw) ? raw : `删除失败：${raw}`;
      }
      return { message, liveAgentSessions, otherFailures };
    }

    /** 操作结果提示：用 DSH 的 Toast 浮层，不再是表格里的行内文字。 */
    let toastState = null;
    const toastListeners = new Set();
    let toastSeq = 0;

    function pushToast(text, options = {}) {
      toastSeq += 1;
      toastState = { id: toastSeq, text, tone: options.tone === "neutral" ? "neutral" : "success" };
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

    /** 延后卸载关闭中的弹窗，让遮罩和窗体的淡出真正播完；重新打开会取消旧计时器。 */
    function useModalPresence(open) {
      const [retained, setRetained] = react.useState(open);
      react.useEffect(() => {
        if (open) {
          setRetained(true);
          return undefined;
        }
        if (!retained) return undefined;
        const timer = setTimeout(() => setRetained(false), PANEL_EXIT_MS);
        return () => clearTimeout(timer);
      }, [open, retained]);
      return { visible: open || retained, closing: !open && retained };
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

    /**
     * 发起一次确认。payload.run 是可选的异步删除任务：确认后弹窗保持打开并
     * 显示加载态，等任务真正结束才关闭。取消/错误提示仍 resolve false。
     */
    function requestDelete(payload) {
      return new Promise((resolve) => {
        setPendingRequest({ ...payload, settle: resolve });
      });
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
        const outcome = await requestDelete({
          kind: "single",
          sessionId,
          ...buildDeletePrompt(displayTitle),
          async run() {
            try {
              await api("delete", { sessionId });
              // DSH 官方事务会同步广播 workspace/session-deleted，侧边栏自行刷新。
            } catch (caught) {
              if (caught?.code !== "LIVE_AGENT_HELD") throw caught;
              let label = { groupTitle: "未分组", sessionTitle: displayTitle };
              try {
                const snapshot = await api("stats", {});
                const row = (snapshot.sessions || []).find((item) => item.sessionId === sessionId);
                if (row) {
                  const workspace = (snapshot.workspaces || []).find(
                    (item) => row.workspaceId !== null && row.workspaceId !== undefined
                      && String(item.id) === String(row.workspaceId),
                  );
                  label = {
                    groupTitle: groupTitle(workspace),
                    sessionTitle: row.title || displayTitle || shortId(sessionId),
                  };
                }
              } catch {
                // 补充名称只是优化提示，不覆盖真正的删除失败原因。
              }
              throw attachLiveAgentTargets(caught, [label]);
            }
          },
        });
        if (!outcome || !outcome.confirmed) return;
        // 确认框先关闭，再把成功提示送到最上层；失败会留在确认框里展示。
        pushToast("已永久删除");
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
    function GardenerTrigger(props) {
      const wide = props && props.wide;
      const trigger = Button
        ? h(
            Button,
            {
              variant: "ghost",
              className: wide ? "dsh-gardener-trigger-wide" : undefined,
              onClick: () => setPanelOpen(!panelOpen),
            },
            wide
              ? [trashIcon(14), h("span", { key: "label", style: { marginLeft: "6px" } }, "会话整理")]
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
            wide ? h("span", null, "会话整理") : null,
          );

      if (Tooltip) {
        return h(
          Tooltip,
          { label: "会话整理：占用 / 孤儿 / 批量删除", side: "top", delayMs: 400, portal: true },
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
      deleteFailure: {
        margin: "12px 0 0",
        padding: "10px 12px",
        borderRadius: "var(--dsw-radius-md)",
        color: "var(--dsw-alias-state-error-primary)",
        background: "var(--dsw-alias-interactive-bg-hover-danger)",
        boxShadow: "inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent)",
        fontSize: "12px",
        lineHeight: "20px",
        overflowWrap: "anywhere",
      },
      deleteFailureList: {
        margin: "0",
        padding: "0",
        listStyle: "none",
        maxHeight: "180px",
        overflowY: "auto",
        overscrollBehavior: "contain",
      },
      deleteFailureItem: {
        display: "flex",
        alignItems: "flex-start",
        gap: "6px",
      },
      deleteFailureBullet: {
        flex: "0 0 auto",
        fontWeight: 700,
      },
      deleteFailureMessage: {
        marginTop: "10px",
        paddingTop: "10px",
        borderTop: "1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent)",
        fontWeight: 500,
        whiteSpace: "pre-line",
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
        marginTop: "8px",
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
      scroll: { minHeight: 0 },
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
      if (row.protectedChild) {
        tags.push(h(Tag, { key: "protected", color: TAG_COLOR.pending }, "随父会话删除"));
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
      const hasError = isError || Boolean(error);
      const run = typeof request.run === "function" ? request.run : null;

      const settle = (value) => {
        const done = request.settle;
        setPendingRequest(null);
        setBusy(false);
        setError(null);
        if (typeof done === "function") done(value);
      };

      const confirm = async () => {
        if (busy) return;
        if (!run) {
          settle({ confirmed: true });
          return;
        }
        setBusy(true);
        setError(null);
        try {
          const value = await run();
          settle({ confirmed: true, value });
        } catch (caught) {
          setError(describeDeleteFailure(caught));
          setBusy(false);
        }
      };

      const body = [
        request.items && request.items.length > 0 && !hasError
          ? h(
              "ul",
              { key: "items", style: S.kv },
              request.items.map((item, index) => h("li", { key: index }, item)),
            )
          : null,
        error
          ? h(
              "div",
              { key: "err", role: "alert", style: S.deleteFailure },
              error.liveAgentSessions.length > 0 || error.otherFailures.length > 0
                ? h(
                    "ul",
                    { style: S.deleteFailureList },
                    [
                      ...error.liveAgentSessions.map((row, index) => h(
                        "li",
                        { key: `live-${index}`, style: S.deleteFailureItem },
                        h("span", { style: S.deleteFailureBullet, "aria-hidden": "true" }, "·"),
                        h("span", null, `分组「${row.groupTitle}」会话「${row.sessionTitle}」`),
                      )),
                      ...error.otherFailures.map((row, index) => h(
                        "li",
                        { key: `other-${index}`, style: S.deleteFailureItem },
                        h("span", { style: S.deleteFailureBullet, "aria-hidden": "true" }, "·"),
                        h("span", null, `分组「${row.groupTitle}」会话「${row.sessionTitle}」：${row.message}`),
                      )),
                    ],
                  )
                : null,
              h(
                "div",
                {
                  style: error.liveAgentSessions.length > 0 || error.otherFailures.length > 0
                    ? S.deleteFailureMessage
                    : undefined,
                },
                error.message,
              ),
            )
          : null,
      ].filter(Boolean);

      // 删除失败后，结果已确定（成功项也已不在列表里），不能再把原来的
      // 删除请求（尤其是已删掉的 ID）当成一次可重试操作。只留“知道了”
      // 让用户确认错误，原始 Promise 仍按取消结算，不会再触发成功 Toast。
      const footer = hasError
        ? [h(Button, { key: "ack", variant: "primary", onClick: () => settle(false) }, "知道了")]
        : [
            // 主操作放左边、取消放右边（按使用方要求，与 Modal 默认顺序相反）
            h(
              Button,
              {
                key: "ok",
                variant: "primary",
                className: busy ? "dsh-gardener-btn-busy" : undefined,
                disabled: busy,
                "aria-busy": busy || undefined,
                onClick: confirm,
              },
              busy
                ? h(
                    "span",
                    { className: "dsh-gardener-button-loading", role: "status", "aria-live": "polite" },
                    loadingSpinner(true),
                    request.busyLabel || "删除中…",
                  )
                : (request.confirmLabel || "永久删除"),
            ),
            h(
              Button,
              { key: "cancel", variant: "outline", disabled: busy, onClick: () => { if (!busy) settle(false); } },
              "取消",
            ),
          ];

      if (!Modal) return null;
      return h(
        Modal,
        {
          open: true,
          onClose: () => { if (!busy) settle(false); },
          closeLabel: "关闭",
          title: request.title,
          description: request.description,
          className: "dsh-gardener-confirm",
          footer,
        },
        body,
      );
    }

    // ------------------------------------------------------------ 整理面板
    function GardenerPanel() {
      const open = usePanelOpen();
      const presence = useModalPresence(open);
      const [data, setData] = react.useState(null);
      const [loading, setLoading] = react.useState(false);
      const [deleting, setDeleting] = react.useState(null);
      const [error, setError] = react.useState(null);
      const [selected, setSelected] = react.useState(() => ({}));
      const [collapsed, setCollapsed] = react.useState(() => ({}));
      /** 操作结果走 DSH 的 Toast 浮层，不再占用面板内的行。 */
      const showNote = pushToast;

      const refresh = async (options = {}) => {
        const keepError = options && options.keepError === true;
        setLoading(true);
        // 点击错误页上的刷新后先进入骨架屏，不让旧错误在请求期间一直占着画面。
        if (!keepError) setError(null);
        try {
          setData(await api("stats", {}));
          return true;
        } catch (caught) {
          setError(`读取失败：${caught.message}`);
          return false;
        } finally {
          setLoading(false);
        }
      };

      react.useEffect(() => {
        if (open) {
          // 每次打开都先回到加载态；固定窗高不会跟着 null → data 跳动。
          setData(null);
          setError(null);
          setDeleting(null);
          setCollapsed({});
          refresh();
        } else {
          // 关闭时清空选中。之前 selected 留在组件状态里，关掉再开还是勾着的。
          setSelected({});
          setError(null);
          setDeleting(null);
          setCollapsed({});
        }
      }, [open]);

      if (!presence.visible || !Modal) return null;

      const actionsLocked = loading || Boolean(deleting);
      const requestClose = () => {
        if (deleting) return;
        setPanelOpen(false);
      };
      const header = h(
        "div",
        { className: "dsh-gardener-panel-head" },
        h("h2", { className: "dsh-gardener-panel-title" }, "会话整理"),
        h(
          "button",
          {
            type: "button",
            className: "dsh-gardener-panel-close",
            "aria-label": "关闭",
            disabled: Boolean(deleting),
            onClick: requestClose,
          },
          CloseIcon ? h(CloseIcon, { size: 14 }) : "×",
        ),
      );
      const refreshStatus = deleting
        ? deleting.label
        : (loading ? "读取中…" : null);
      const refreshButton = h(
        Button,
        {
          key: "refresh",
          variant: "primary",
          className: refreshStatus ? "dsh-gardener-btn-busy" : undefined,
          disabled: actionsLocked,
          "aria-busy": actionsLocked || undefined,
          onClick: () => refresh(),
        },
        refreshStatus
          ? h(
              "span",
              { className: "dsh-gardener-button-loading", role: "status", "aria-live": "polite" },
              loadingSpinner(true),
              refreshStatus,
            )
          : "刷新",
      );
      /**
       * 唯一一排操作按钮：加载/出错时也保持同样的骨架，只是禁用或显示刷新；
       * 删除按钮不再依赖已选数量，常驻在右侧。
       */
      const renderToolbar = (controls) => h(
        "div",
        {
          className: "dsh-gardener-list-tools",
          role: "toolbar",
          "aria-label": "会话整理操作",
        },
        h(
          "div",
          { className: "dsh-gardener-list-tools-actions" },
          h(
            Button,
            {
              key: "select-toggle",
              variant: "outline",
              className: "dsh-gardener-btn-soft dsh-gardener-btn-select",
              icon: checkboxGlyph(controls.selectionState || "none"),
              disabled: controls.selectDisabled,
              onClick: controls.onToggleSelect,
            },
            controls.selectLabel,
          ),
          h(
            Button,
            {
              key: "expand-toggle",
              variant: "outline",
              className: "dsh-gardener-btn-soft",
              icon: expandGlyph(Boolean(controls.expandExpanded)),
              disabled: controls.expandDisabled,
              onClick: controls.onToggleExpand,
            },
            controls.expandLabel,
          ),
        ),
        h(
          "div",
          { className: "dsh-gardener-list-tools-end" },
          h(
            Button,
            {
              key: "delete-selected",
              variant: "outline",
              className: "dsh-gardener-btn-danger",
              icon: TrashIcon ? h(TrashIcon, { size: 14 }) : undefined,
              disabled: controls.deleteDisabled,
              onClick: controls.onDelete,
            },
            controls.deleteLabel,
          ),
          refreshButton,
        ),
      );
      const shellProps = {
        open: presence.visible,
        onClose: requestClose,
        closeLabel: "关闭",
        headless: true,
        className: `dsh-gardener-panel-dialog${presence.closing ? " dsh-gardener-panel-closing" : ""}`,
      };

      // 首次读取、错误页重试和用户手动刷新都完整回到骨架态；删除后的刷新仍由 deleting 遮罩接管。
      if (!data || (loading && !deleting)) {
        const skeletonGroups = [3, 2, 1].map((rowCount, groupIndex) => {
          const titleWidth = ["18%", "25%", "21%"][groupIndex];
          return h(
            "div",
            {
              key: `sk-group-${groupIndex}`,
              className: "dsh-gardener-skeleton-group",
              "aria-hidden": "true",
            },
            h(
              "div",
              { className: "dsh-gardener-skeleton-group-head" },
              h("span", { className: "dsh-gardener-skeleton-chevron" }),
              h("span", { className: "dsh-gardener-skeleton-bar", style: { width: titleWidth, height: "11px" } }),
              h("span", { className: "dsh-gardener-skeleton-bar dsh-gardener-skeleton-group-meta" }),
            ),
            h(
              "div",
              { className: "dsh-gardener-skeleton-table" },
              h(
                "div",
                { className: "dsh-gardener-skeleton-thead" },
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "12px", justifySelf: "center" } }),
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "30px" } }),
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "24px" } }),
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "30px" } }),
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "28px" } }),
              ),
              Array.from({ length: rowCount }, (_, rowIndex) => h(
                "div",
                { key: `sk-row-${groupIndex}-${rowIndex}`, className: "dsh-gardener-skeleton-row" },
                h("span", { className: "dsh-gardener-skeleton-box" }),
                h(
                  "span",
                  { className: "dsh-gardener-skeleton-main" },
                  h("span", {
                    className: "dsh-gardener-skeleton-bar",
                    style: { width: ["58%", "42%", "64%"][rowIndex] },
                  }),
                  h("span", {
                    className: "dsh-gardener-skeleton-bar dsh-gardener-skeleton-sub",
                    style: { width: rowIndex === 0 ? "37%" : "46%" },
                  }),
                ),
                h("span", { className: "dsh-gardener-skeleton-bar dsh-gardener-skeleton-sizer" }),
                h("span", { className: "dsh-gardener-skeleton-pill" }),
                h(
                  "span",
                  { className: "dsh-gardener-skeleton-actions" },
                  h("span", { className: "dsh-gardener-skeleton-action" }),
                  h("span", { className: "dsh-gardener-skeleton-action" }),
                ),
              )),
            ),
          );
        });
        // 顶部路径与统计属于固定概览区：加载时也用占位骨架，不能在滚动区内突然出现。
        const loadingOverview = error
          ? null
          : h(
              "div",
              {
                key: "overview-loading",
                className: "dsh-gardener-panel-overview dsh-gardener-skeleton-overview",
                "aria-hidden": "true",
              },
              h(
                "div",
                { className: "dsh-gardener-skeleton-root" },
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "42%", height: "14px" } }),
                h("span", { className: "dsh-gardener-skeleton-action" }),
              ),
              h(
                "div",
                { className: "dsh-gardener-skeleton-summary" },
                h("span", { className: "dsh-gardener-skeleton-bar", style: { width: "34%" } }),
              ),
            );
        const loadingLabel = "正在读取会话列表…";
        const skeleton = h(
          "div",
          {
            key: "loading",
            className: "dsh-gardener-loading-stage",
            "aria-hidden": "true",
          },
          h("div", { className: "dsh-gardener-skeleton" }, skeletonGroups),
        );
        const loading = error
          ? h(
              "div",
              {
                key: "error",
                className: "dsh-gardener-loading",
                role: "alert",
                style: { color: "var(--dsw-alias-state-error-primary)" },
              },
              error,
            )
          : skeleton;
        // 读取中不渲染任何真实按钮：左两枚、右两枚都用与宿主一致的等高扫光占位。
        const loadingToolbar = h(
          "div",
          {
            key: "toolbar",
            className: "dsh-gardener-list-tools dsh-gardener-skeleton-toolbar",
            "aria-hidden": "true",
          },
          h(
            "div",
            { className: "dsh-gardener-skeleton-toolbar-group" },
            h("span", { className: "dsh-gardener-skeleton-button is-select" }),
            h("span", { className: "dsh-gardener-skeleton-button is-expand" }),
          ),
          h(
            "div",
            { className: "dsh-gardener-skeleton-toolbar-group" },
            h("span", { className: "dsh-gardener-skeleton-button is-delete" }),
            h("span", { className: "dsh-gardener-skeleton-button is-refresh" }),
          ),
        );
        const loadingMask = error
          ? null
          : h(
              "div",
              {
                key: "loading-mask",
                className: "dsh-gardener-loading-mask",
                role: "status",
                "aria-live": "polite",
                "aria-label": loadingLabel,
              },
              h(
                "div",
                { className: "dsh-gardener-loading-indicator" },
                loadingSpinner(false),
                h("span", null, loadingLabel),
              ),
            );
        return h(
          Modal,
          shellProps,
          h(
            "div",
            {
              key: "panel",
              className: "dsh-gardener-panel",
              "aria-busy": error ? undefined : true,
            },
            header,
            loadingOverview,
            loadingToolbar,
            h("div", { key: "scroll", className: "dsh-gardener-panel-scroll" }, loading),
            loadingMask,
          ),
        );
      }

      const sessions = data.sessions;
      const totals = data.totals;
      const sessionById = new Map(sessions.map((row) => [row.sessionId, row]));
      const workspaceById = new Map((data.workspaces || []).map((workspace) => [String(workspace.id), workspace]));
      const failureTargetForRoot = (rootId) => {
        const row = sessionById.get(rootId);
        const workspace = row && row.workspaceId !== null && row.workspaceId !== undefined
          ? workspaceById.get(String(row.workspaceId)) || null
          : null;
        return {
          groupTitle: groupTitle(workspace),
          sessionTitle: row?.title || shortId(rootId),
        };
      };

      /**
       * DSH 只允许从有现存父会话的 subagent 一路爬到顶层根会话再删。
       * 面板把“随父会话删除”的子会话也作为可操作项，确认时明确展示父会话，
       * 实际仍把顶层父会话 id 交给 DSH 官方 cascade，绝不直接删子目录。
       * 这里不依赖后端新字段也能从当前 rows 推导，兼容仍装着旧后端的场景。
       */
      const cascadeForRow = (row) => {
        let current = row;
        const seen = new Set([row.sessionId]);
        while (current.origin === "subagent" && current.parentSession !== null && current.parentSession !== undefined) {
          if (seen.has(current.parentSession)) return null;
          const parent = sessionById.get(current.parentSession);
          if (!parent) return null;
          seen.add(parent.sessionId);
          current = parent;
        }
        if (current.sessionId === row.sessionId) return null;
        const directParent = sessionById.get(row.parentSession) || null;
        return {
          rootId: current.sessionId,
          parentId: row.parentSession,
          parentTitle: row.parentTitle || directParent?.title || shortId(row.parentSession),
          rootTitle: current.title || shortId(current.sessionId),
          indirect: current.sessionId !== row.parentSession,
        };
      };

      /**
       * 优先使用后端的禁删原因。后面的兜底让新前端短暂遇到旧后端时也不会把
       * 无法识别的条目选进批量删除；受父会话保护的条目改为可操作，但必须先把
       * 顶层父会话作为实际删除入口。待收养只是提示标签，用户可以直接删除；
       * 旧后端仍可能上报 PENDING_ADOPTION，这里一并放行。
       */
      const blockedMessage = (row) => {
        if (cascadeForRow(row)) return null;
        if (row.protectedChild || row.deleteBlockedCode === "SUBAGENT_HAS_PARENT") {
          return "父会话关系异常，无法确定要一并删除的父会话，已在面板禁用删除";
        }
        if (row.unreadable) {
          return row.deleteBlockedMessage || "无法识别会话文件，无法安全确认删除范围，已禁用删除";
        }
        if (row.deleteBlockedCode === "PENDING_ADOPTION") return null;
        if (row.deleteBlockedMessage) return row.deleteBlockedMessage;
        if (row.deleteBlocked) return "当前会话不可在整理面板中删除";
        return null;
      };
      const selectableRows = sessions.filter((row) => blockedMessage(row) === null);
      const selectedRows = selectableRows.filter((row) => selected[row.sessionId]);
      const selectedIds = selectedRows.map((row) => row.sessionId);
      const allSelectableSelected = selectableRows.length > 0
        && selectableRows.every((row) => selected[row.sessionId]);

      /** 顶栏的「全部选中 / 取消全选」只作用于当前可删除的会话。 */
      const toggleAllSessions = () => {
        if (actionsLocked || selectableRows.length === 0) return;
        setSelected(() => {
          if (allSelectableSelected) return {};
          const next = {};
          for (const row of selectableRows) next[row.sessionId] = true;
          return next;
        });
      };

      /** 实际发给后端的删除入口：普通会话是自身，受保护子会话是顶层父会话。 */
      const deletionTarget = (row) => {
        const cascade = cascadeForRow(row);
        if (cascade) return { rootId: cascade.rootId, cascade };
        return { rootId: row.sessionId, cascade: null };
      };

      const toggle = (id) => {
        if (actionsLocked) return;
        const row = sessions.find((item) => item.sessionId === id);
        if (!row || blockedMessage(row) !== null) return;
        setSelected((prev) => ({ ...prev, [id]: !prev[id] }));
      };

      /**
       * 按组全选。之前这里的实现是全局的：任何一个组的表头都调用同一个
       * toggleAll，勾一个组等于勾了全部会话——截图里「已选 5 个」就是这么来的。
       */
      const toggleGroup = (rows) => {
        if (actionsLocked) return;
        const selectable = rows.filter((row) => blockedMessage(row) === null);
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

      /**
       * 删除和 stats 刷新属于同一个前台任务：确认框保持打开并显示转圈，面板
       * 罩住 loading 遮罩，直到后端删除、列表刷新都完成才一起撤掉；成功 Toast
       * 在这之后才出现，不再先关框让用户对着旧列表等。
       */
      const deleteThenRefresh = async (operation) => {
        let result;
        let failure = null;
        try {
          result = await operation();
        } catch (caught) {
          failure = caught;
        }
        const refreshed = await refresh({ keepError: Boolean(failure) });
        if (failure) throw failure;
        return { result, refreshed };
      };

      const requestPanelDelete = async (payload, deletion, task, failureTargets = []) => {
        setDeleting(deletion);
        try {
          return await requestDelete({
            ...payload,
            async run() {
              try {
                return await task();
              } catch (caught) {
                throw attachLiveAgentTargets(caught, failureTargets);
              }
            },
          });
        } finally {
          setDeleting(null);
        }
      };

      const deleteOne = async (session) => {
        const entry = deletionTarget(session);
        const cascade = entry.cascade;
        const prompt = cascade
          ? {
              kind: "single",
              sessionId: entry.rootId,
              title: "删除子会话及父会话",
              description: `删除该子会话需要连同父会话「${cascade.parentTitle}」一起删除。`,
              items: [
                `子会话「${session.title || shortId(session.sessionId)}」将随父会话一起删除`,
                cascade.indirect
                  ? `直接父会话「${cascade.parentTitle}」由顶层父会话「${cascade.rootTitle}」统一删除`
                  : `父会话「${cascade.rootTitle}」及其全部子代理 / 侧对话后代一并永久删除`,
                cascade.indirect
                  ? `顶层父会话「${cascade.rootTitle}」及其全部子代理 / 侧对话后代一并永久删除`
                  : "父会话关联的工作区、归档、置顶引用一并清理",
                "正在运行的工作会先停止，未保存的进行中内容可能丢失",
                "普通分叉 / 回溯得到的独立会话不会一并删除；投影缓存不做在线强删",
              ].filter(Boolean),
              confirmLabel: "连同父会话删除",
            }
          : buildDeletePrompt(session.title || shortId(session.sessionId));
        const failureTargets = [failureTargetForRoot(entry.rootId)];
        const outcome = await requestPanelDelete(
          { ...prompt, sessionId: entry.rootId, busyLabel: "删除并刷新中…" },
          {
            kind: "single",
            ids: [...new Set([session.sessionId, entry.rootId])],
            label: cascade ? "删除会话及父会话并刷新…" : "删除会话并刷新…",
          },
          () => deleteThenRefresh(() => api("delete", { sessionId: entry.rootId })),
          failureTargets,
        );
        if (!outcome || !outcome.confirmed) return;
        const { refreshed } = outcome.value;
        setSelected((prev) => {
          const next = { ...prev };
          for (const row of sessions) {
            if (deletionTarget(row).rootId === entry.rootId) delete next[row.sessionId];
          }
          return next;
        });
        if (!refreshed) return;
        pushToast(cascade ? "已连同父会话永久删除" : "已永久删除");
      };

      const deleteSelected = async () => {
        if (selectedIds.length === 0) return;
        const targets = new Map();
        for (const row of selectedRows) {
          const entry = deletionTarget(row);
          if (!entry.rootId) continue;
          if (!targets.has(entry.rootId)) {
            targets.set(entry.rootId, { rootId: entry.rootId, rows: [], cascades: [] });
          }
          const target = targets.get(entry.rootId);
          target.rows.push(row);
          if (entry.cascade) target.cascades.push(entry.cascade);
        }
        const targetIds = [...targets.keys()];
        if (targetIds.length === 0) return;
        const cascadeParents = new Map();
        for (const target of targets.values()) {
          for (const cascade of target.cascades) {
            if (!cascadeParents.has(cascade.parentId)) cascadeParents.set(cascade.parentId, cascade);
          }
        }
        const cascadeCount = [...targets.values()].reduce((sum, target) => sum + target.cascades.length, 0);
        const items = selectedRows.slice(0, 6).map((row) => shortId(row.sessionId));
        if (selectedRows.length > 6) items.push(`…以及另外 ${selectedRows.length - 6} 个所选会话`);
        const parents = [...cascadeParents.values()];
        for (const cascade of parents.slice(0, 4)) {
          items.push(cascade.indirect
            ? `连同父会话「${cascade.parentTitle}」一起删除（由顶层父会话「${cascade.rootTitle}」级联）`
            : `连同父会话「${cascade.rootTitle}」一起删除，并包含它的全部子代理 / 侧对话后代`);
        }
        if (parents.length > 4) items.push(`…以及另外 ${parents.length - 4} 个需要一并删除的父会话`);
        items.push("工作区、归档、置顶中的引用一并清理");
        items.push("正在运行的工作会先停止，未保存的进行中内容可能丢失");
        items.push("普通分叉 / 回溯的独立会话不会一并删除；投影缓存不做在线强删");
        const outcome = await requestPanelDelete(
          {
            kind: "bulk",
            title: cascadeCount > 0
              ? `永久删除选中的 ${selectedRows.length} 个会话及对应父会话`
              : `永久删除选中的 ${selectedRows.length} 个会话`,
            description: cascadeCount > 0
              ? `其中 ${cascadeCount} 个随父会话删除的子会话需要连同父会话一起永久删除，父会话的全部子代理 / 侧对话后代也会一并删除，无法恢复。`
              : "会先停止正在运行的会话，再删除日志并同步工作区、归档和置顶引用，无法恢复。",
            items,
            confirmLabel: cascadeCount > 0 ? "连同父会话删除" : undefined,
            busyLabel: "删除并刷新中…",
          },
          {
            kind: "bulk",
            ids: [...new Set([...selectedIds, ...targetIds])],
            label: cascadeCount > 0 ? "删除会话及父会话并刷新…" : "批量删除并刷新…",
          },
          async () => {
            const { result, refreshed } = await deleteThenRefresh(
              () => api("deleteMany", { sessionIds: targetIds }),
            );
            const done = result.done || [];
            const failed = result.failed || [];
            if (failed.length > 0) {
              pushToast(
                `${done.length} 个会话删除成功，${failed.length} 个会话删除失败`,
                { tone: "neutral" },
              );
            }
            if (done.length > 0) {
              const doneRoots = new Set();
              const removedIds = new Set();
              for (const item of done) {
                if (item?.sessionId) doneRoots.add(item.sessionId);
                for (const id of item?.deletedIds || []) removedIds.add(id);
              }
              setSelected((prev) => {
                const next = { ...prev };
                for (const [id, on] of Object.entries(next)) {
                  if (!on) continue;
                  const row = sessionById.get(id);
                  const rootId = row ? deletionTarget(row).rootId : id;
                  if (doneRoots.has(id) || doneRoots.has(rootId) || removedIds.has(id)) delete next[id];
                }
                return next;
              });
            }
            if (failed.length > 0) {
              const details = failed.map((item) => ({
                ...failureTargetForRoot(item.sessionId),
                code: item.code,
                message: String(item.message || "未知错误").replace(/^删除失败[：:,，]\s*/, ""),
              }));
              const liveFailures = details.filter((item) => item.code === "LIVE_AGENT_HELD");
              const otherFailures = details.filter((item) => item.code !== "LIVE_AGENT_HELD");
              const error = new Error(liveFailures.length > 0
                ? liveAgentHeldMessage(liveFailures.length)
                : `删除失败：${otherFailures[0]?.message || "未知错误"}`);
              error.code = liveFailures.length === failed.length ? "LIVE_AGENT_HELD" : "DELETE_PARTIAL";
              if (liveFailures.length > 0) {
                error.liveAgentSessions = liveFailures.map((item) => ({
                  groupTitle: item.groupTitle,
                  sessionTitle: item.sessionTitle,
                }));
              }
              if (otherFailures.length > 0) error.otherFailures = otherFailures;
              throw error;
            }
            return { result, refreshed };
          },
        );
        if (!outcome || !outcome.confirmed) return;
        const { refreshed } = outcome.value;
        setSelected({});
        if (!refreshed) return;
        pushToast(cascadeCount > 0 ? "已连同对应父会话永久删除" : `已永久删除选中的 ${selectedRows.length} 个会话`);
      };

      const purgeOrphans = async () => {
        const outcome = await requestPanelDelete(
          {
            kind: "orphan",
            title: `清理 ${totals.orphanCount} 个未登记会话`,
            description: `共 ${fmtBytes(totals.orphanBytes)}。这些日志能解析但没有工作区归属，也没有可用于自动收养的 cwd。清理将逐个调用 DSH 官方删除，无法恢复。`,
            items: (data ? data.orphans : []).slice(0, 8).map((row) => shortId(row.sessionId)),
            confirmLabel: "全部清理",
            busyLabel: "清理中…",
          },
          { kind: "orphan", ids: [], label: "清理未登记会话并刷新…" },
          async () => {
            const { result, refreshed } = await deleteThenRefresh(() => api("orphans", {}));
            const cleaned = result.filter((item) => !item.skipped && !item.error).length;
            const trouble = result.filter((item) => item.error);
            if (trouble.length > 0) {
              throw new Error(`清理失败：已清理 ${cleaned} 个；${trouble.length} 个失败：${trouble[0].error}`);
            }
            return { cleaned, refreshed };
          },
        );
        if (!outcome || !outcome.confirmed) return;
        const { cleaned, refreshed } = outcome.value;
        if (refreshed) {
          pushToast(`已清理 ${cleaned} 个未登记会话`);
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

      const groupKeys = [...groups.keys()];
      const allExpanded = groupKeys.length > 0 && groupKeys.every((key) => !collapsed[key]);
      const setAllGroups = (nextCollapsed) => {
        if (actionsLocked) return;
        setCollapsed(() => {
          const next = {};
          if (nextCollapsed) for (const key of groupKeys) next[key] = true;
          return next;
        });
      };
      const toggleSection = (key) => {
        if (actionsLocked) return;
        setCollapsed((prev) => {
          const next = { ...prev };
          if (next[key]) delete next[key];
          else next[key] = true;
          return next;
        });
      };

      const overview = [];

      // 顶部：sessions 根目录 + 打开按钮；统计信息弱化放在下一行。
      overview.push(
        h(
          "div",
          {
            key: "root",
            style: {
              display: "flex",
              alignItems: "center",
              gap: "6px",
              marginBottom: "4px",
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
            data.root || data.home,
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
      overview.push(
        h(
          "div",
          { key: "summary", style: { ...S.meta, marginBottom: "10px" } },
          `${groupKeys.length} 个分组 · ${totals.count} 个会话 · 共 ${fmtBytes(totals.bytes)}`
            + (totals.unreadableCount > 0 ? ` · ${totals.unreadableCount} 个无法识别（不可删除）` : ""),
        ),
      );

      if (error) {
        overview.push(h("div", { key: "err", role: "alert", style: S.error }, error));
      }

      if (totals.orphanCount > 0) {
        overview.push(
          h(
            "div",
            { key: "orphans", className: "dsh-gardener-orphanbar", style: S.orphanBar },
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

      if (totals.cacheCount > 0) {
        overview.push(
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

      const sections = [];
      for (const [groupIndex, [groupKey, rows]] of [...groups.entries()].entries()) {
        const isCollapsed = Boolean(collapsed[groupKey]);
        const bodyId = `dsh-gardener-group-${groupIndex}`;
        const title = groupTitle(workspaceByKey.get(groupKey));
        const groupBytes = rows.reduce((sum, row) => sum + row.bytes, 0);
        const selectableRows = rows.filter((row) => blockedMessage(row) === null);
        const allInGroupSelected = selectableRows.length > 0
          && selectableRows.every((row) => selected[row.sessionId]);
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
                checked: allInGroupSelected,
                disabled: actionsLocked || selectableRows.length === 0,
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
        const tbody = rows.map((row) => {
          const problem = blockedMessage(row);
          const cascade = cascadeForRow(row);
          const rowDeleting = Boolean(
            deleting
              && Array.isArray(deleting.ids)
              && deleting.ids.includes(row.sessionId),
          );
          const rowLocked = actionsLocked || problem !== null;
          const deleteTip = problem
            || (rowDeleting
              ? "正在永久删除此会话…"
              : (actionsLocked
                ? "正在处理其他操作，请稍候"
                : (cascade
                  ? `删除此子会话（会连同父会话「${cascade.parentTitle}」一起删除）`
                  : "永久删除此会话（不可恢复）")));
          return h(
            "tr",
            {
              key: row.sessionId,
              className: rowDeleting ? "dsh-gardener-row-deleting" : undefined,
              "aria-busy": rowDeleting || undefined,
            },
            h(
              "td",
              { style: S.td },
              h("input", {
                type: "checkbox",
                checked: problem === null && Boolean(selected[row.sessionId]),
                disabled: actionsLocked || problem !== null,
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
                  className: "dsh-gardener-id",
                  style: { ...S.meta, fontFamily: "var(--dsw-font-mono, monospace)" },
                },
                shortId(row.sessionId),
                row.depth !== null && row.depth > 0 ? ` · 子会话 深度 ${row.depth}` : "",
              ),
              cascade
                ? h(
                    "div",
                    {
                      className: "dsh-gardener-parent-hint",
                      style: { ...S.meta, marginTop: "2px", whiteSpace: "normal" },
                    },
                    cascade.indirect
                      ? `随父会话「${cascade.parentTitle}」删除 · 顶层父会话「${cascade.rootTitle}」`
                      : `随父会话「${cascade.parentTitle}」删除`,
                  )
                : null,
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
                    deleteTip,
                    h(
                      Button,
                      {
                        variant: "ghost",
                        disabled: rowLocked,
                        "aria-label": problem
                          ? `不可删除：${problem}`
                          : (rowDeleting
                            ? "正在删除此会话"
                            : (cascade
                              ? `删除此子会话并连同父会话「${cascade.parentTitle}」一起删除`
                              : "永久删除此会话")),
                        onClick: () => {
                          if (problem === null) deleteOne(row);
                        },
                      },
                      rowDeleting
                        ? loadingSpinner(true)
                        : trashIcon(14),
                    ),
                  )
                : null,
            ),
          );
        });
        sections.push(
          h(
            "div",
            {
              key: groupKey || "__ungrouped__",
              className: `dsh-gardener-group${isCollapsed ? " is-collapsed" : ""}`,
              style: S.group,
            },
            h(
              "button",
              {
                type: "button",
                className: "dsh-gardener-group-toggle",
                "aria-expanded": !isCollapsed,
                "aria-controls": bodyId,
                disabled: actionsLocked,
                onClick: () => toggleSection(groupKey),
              },
              h(
                "span",
                { className: "dsh-gardener-group-chevron", "aria-hidden": "true" },
                ChevronRightIcon ? h(ChevronRightIcon, { size: 14 }) : "›",
              ),
              h("span", { className: "dsh-gardener-group-name" }, title),
              h("span", { className: "dsh-gardener-group-meta" }, `${rows.length} 个会话 · ${fmtBytes(groupBytes)}`),
            ),
            h(
              "div",
              {
                id: bodyId,
                className: "dsh-gardener-group-collapse",
                "aria-hidden": isCollapsed || undefined,
                inert: isCollapsed || undefined,
              },
              h(
                "div",
                { className: "dsh-gardener-group-inner" },
                h("table", { style: S.table }, [head, h("tbody", { key: "b" }, tbody)]),
              ),
            ),
          ),
        );
      }

      const listContent = sections.length === 0
        ? h("div", { key: "empty", style: S.meta }, loading ? "读取中…" : "没有会话")
        : h("div", { key: "list" }, sections);
      const overviewNode = h(
        "div",
        { key: "overview", className: "dsh-gardener-panel-overview" },
        overview,
      );
      const listTools = renderToolbar({
        // 两个文案同为四字，再配合等宽按钮和图标位：切换时按钮不会左右抖。
        selectLabel: allSelectableSelected ? "取消全选" : "全部选中",
        selectionState: allSelectableSelected ? "checked" : (selectedRows.length > 0 ? "mixed" : "none"),
        selectDisabled: actionsLocked || selectableRows.length === 0,
        onToggleSelect: toggleAllSessions,
        expandLabel: allExpanded ? "全部收起" : "全部展开",
        expandExpanded: allExpanded,
        expandDisabled: actionsLocked || groupKeys.length === 0,
        onToggleExpand: () => setAllGroups(allExpanded),
        deleteLabel: selectedIds.length > 0 ? `删除选中 (${selectedIds.length})` : "删除选中",
        deleteDisabled: actionsLocked || selectedIds.length === 0,
        onDelete: deleteSelected,
      });
      const busyMask = deleting
        ? h(
            "div",
            {
              key: "busy",
              className: "dsh-gardener-busy-mask",
              role: "status",
              "aria-live": "assertive",
            },
            h(
              "div",
              { className: "dsh-gardener-busy-card" },
              loadingSpinner(false),
              deleting.label || "正在处理…",
            ),
          )
        : null;
      return h(
        Modal,
        shellProps,
        h(
          "div",
          {
            key: "panel",
            className: "dsh-gardener-panel",
            "aria-busy": Boolean(deleting) || loading || undefined,
          },
          header,
          overviewNode,
          listTools,
          h("div", { key: "scroll", className: "dsh-gardener-panel-scroll" }, listContent),
          busyMask,
        ),
      );
    }

    // ------------------------------------------------------------- overlay
    /** 操作结果浮层：DSH 原生 Toast，自带进出动画，播完自己消失。 */
    function ToastHost() {
      const toast = useToastState();
      if (!toast || !Toast) return null;
      return h(Toast, {
        key: `gardener-toast-${toast.id}`,
        text: toast.text,
        tone: toast.tone === "success" ? "success" : undefined,
        onDone: () => clearToast(),
      });
    }

    function GardenerOverlay() {
      return h(
        react.Fragment,
        null,
        h(GardenerPanel, null),
        h(DeleteConfirmHost, null),
        h(ToastHost, null),
      );
    }

    // ------------------------------------------------------------------ apply
    const injectClients = ["slots"];

    function apply(ctx) {
      ensureGardenerStyle();

      ctx.slots.inject("sidebar.workspaces.session.menu.item", function* () {
        yield ctx.slots.register(
          {
            name: "sidebar.workspaces.session.menu.item",
            id: "gardener-delete",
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
            label: "会话整理",
          },
          (props) => h(GardenerTrigger, { wide: props.wide }),
        ),
      );

      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          {
            name: "shell.overlay",
            id: `${PANEL_ID}-overlay`,
            order: 12,
          },
          () => h(GardenerOverlay, null),
        ),
      );
    }

    exports.apply = apply;
    exports.inject = injectClients;
    return module.exports;
  },
});
