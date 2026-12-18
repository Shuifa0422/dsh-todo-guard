# dsh-todo-guard

让 agent 的待办清单在整个任务执行过程中**始终实时反映真实进度**，修复“前几项会勾选、后几项完成后清单不动、直到任务结束才输出结果”的问题。

更新记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 现象与根因（实测，非猜测）

分析本机 38 个含 `todo_write` 的会话：

- 24 个（63%）在**最后一次待办更新之后又跑了大量步骤**（最高 773 步），清单却停在不完整状态。
- 待办清单是 log-only 事件；上下文压缩后模型看不到它。典型会话最后一次写入后有 18 次 compress，摘要对 4 个待办项**提及 0 次**。
- 待办清单陈旧程度与“距上次更新的步数”单调相关：0–3 步时 33% 陈旧，151+ 步时 100% 陈旧（r≈0.43）。
- 系统提示词没有待办规则；`todo_write` 的工具描述只有一句 “mark each todo completed as soon as it is done”，长任务中逐渐被忽略。
- DSH 内置的可选 `reminder` 默认关闭，且默认间隔 64 步，远不足以支撑实时进度。

结论：问题出在**提示词约束强度 + 上下文管理（压缩导致清单从模型可见上下文中消失）+ 运行时无强制同步**三者叠加，不在工具执行层（所有 `todo_write` 调用均成功写入）。

## 三层保障（不改工具接口与数据结构）

1. **抗压缩的持久规则**：注册 `todo-guard:hygiene` 系统提示词 section。DSH 会在压缩后重新准入 section，因此“立即勾选、收尾校验、信任提醒”的规则不会随历史被裁掉。
2. **pre-step 陈旧提醒**：距上次 `todo_write` 超过 `intervalSteps` 个 assistant 步且清单仍有未完成项时，把**当前清单**作为 `<system-reminder>` 重新注入模型上下文，并明确要求立即 `todo_write` 补齐。清单从上下文消失后也能被恢复。
3. **收尾一致性校验**：`agent/turn-stopping` 时若仍有未完成项，且清单自上次查看后未变化，用 `agent.steer` 注入一次补齐提醒（有 `maxReconcileAttempts` 上限，避免死循环），让模型在最终回答前把已完成项标为 `completed`。

所有提醒都要求模型用**完整数组**调用 `todo_write`，与工具现有契约完全一致；不新增、不改写任何待办字段。

### 待办清单中文规则（v0.2.0 新增）

从 v0.2.0 起，**待办项的 `content` 必须用简体中文书写**（默认 `listLanguage: zh`）：该规则同时写入持久提示词 section 与两类提醒，即使对话是英文、长任务经历上下文压缩，也要求模型把待办项写成中文。`status` 保持工具 schema 规定的固定英文枚举（`pending` / `in_progress` / `completed`），不受语言设置影响。

若不需要中文约束（例如纯英文使用场景），把 `listLanguage` 设为 `en` 即可回到 v0.1.0 的行为（不注入任何语言规则）。

### 右侧独立浮动待办卡片（v0.3.0 新增）

- 新增客户端入口 `lib/client.js`，把待办清单从输入框上方（`conversation.input.dock` 的红色框位置）挪到右侧。原来的位置会压缩输出区高度，移到右侧后不再遮挡或压缩对话输出。清单渲染为一张**独立的浮动卡片**（自带 `--dsw-alias-bg-layer-1` 背景、`--dsw-radius-lg` 圆角与 `--dsw-elevation-panel` 阴影），通过 `react-dom` 的 `createPortal` 挂到 `document.body` 的专用 host 上，**不是** SessionPanel 的 section，因此与上方 dsh-context 卡片在视觉和结构上完全分开，两者之间有 8px 间隙。
- 吸附行为（磁铁）：卡片用 `document.getElementById('dsh-session-panel-' + sessionId)` 找到当前会话的右侧面板，取 `getBoundingClientRect()`，令 `top = rect.bottom + 8px`、`right = 视口宽 - rect.right`、`width = rect.width`，与面板右边缘对齐并始终贴在面板下方；`ResizeObserver` 观察面板高度、`MutationObserver` 观察面板出现/消失、`window resize` 兜底，所以 dsh-context 卡片折叠/展开或面板开合时卡片会立刻跟随。没有面板时（如 `dsh-context` 被隐藏、面板关闭或不存在）吸到右上角（`top: 12px; right: 8px`），宽度取 300–360px。卡片最大高度按 `--dsh-conversation-viewport-height - --dsh-composer-height - top - 12` 计算，不会压住输入区。
- 只在对话页面显示：composer（`conversation.input.dock` 所在位置）在切换会话视图时不会卸载，但 `conversation.view` 只会挂载当前选中的视图（如 dsh-context 的上下文页、`fleet` 编队页、billion-context 的 `bili-context` 页）。因此卡片 host 用 `MutationObserver` 监听 `document.body`，在当前会话的主 `[data-conversation-content][data-conversation-variant="main"]` 中查找 ChatView 的 `[data-chat-flow]` / `[data-chat-aside]` 标记：切到非对话视图时设置 `host.hidden = true` 隐藏卡片，切回对话视图后自动恢复显示并按当前面板位置重新吸附。
- 默认展开完整待办清单；点击摘要行折叠为只显示“已完成 · 进行中 · 待处理”，再次点击展开（沿用原待办条目的展开/收起形式）。
- 列表最多完整显示 10 条待办（每条 28px，列表 `max-height: 280px; overflow-y: auto`），超过 10 条时用滚轮向下查看。
- 单条待办文本超出可用宽度时，鼠标悬停在该行会水平滚动显示完整文字（复用 `@deepseek-ai/dsh-client-ui-primitives` 的 `MarqueeText` / `useHoverMarquee`）。
- 输入框上方的内置待办 dock 通过同 `id: "todo"`、更低 `priority` 的注册遮蔽，只有客户端插件加载时才会隐藏，卸载后自动恢复内置位置。
- 说明：`config.enabled` 只控制 host 侧的规则/提醒层；客户端 UI 随插件 bundle 加载。若需彻底关掉 UI，请从 profile 的 `bundles` 中移除 `dsh-todo-guard`（或删除 link 依赖）并重启。

> **v0.4.0 修复**：打开右侧会话侧边栏（Sidebar）时会自动隐藏浮动待办卡片，避免两者在右上角重叠打架；侧边栏收起后卡片自动恢复并按当前会话面板位置重新吸附。

## 安装（desktop profile）

插件放在工作区，通过 `link:` 挂载并加入 bundle：

1. `package.json` 的 `dsh.profile.bundles` 增加 `"dsh-todo-guard"`，
   `dependencies` 增加 `"dsh-todo-guard": "link:D:/DSH-Desktop/workspace/dsh-todo-guard"`。
2. 重启 DSH NEXT（链接与 bundle 变更需重启生效）。

也可通过插件管理器安装（若使用本地路径）。

## 配置

`config`（cordis.patch.yml 或 profile overlay）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时 `apply` 立即返回，不注册任何东西 |
| `intervalSteps` | `6` | 距上次更新多少 assistant 步后注入陈旧提醒 |
| `maxReminderChars` | `16384` | 单条提醒字符上限 |
| `promptRule` | `true` | 是否安装抗压缩提示词规则 |
| `ruleOrder` | `940` | 提示词 section 排序 |
| `enforceAtTurnStop` | `true` | 是否在收尾时校验并补齐 |
| `maxReconcileAttempts` | `2` | 收尾补齐的最大 steer 次数（防循环） |
| `listLanguage` | `zh` | 待办项 `content` 的语言：`zh` 强制简体中文；`en` 不注入语言规则（v0.1.0 行为）|

## 影响范围与回滚

- 影响范围：仅挂载该插件的 profile 中的 agent 会话；不改 `dsh-tool-todo` 的对外接口、数据结构或其它工具行为。提示词 section 会增加少量常驻 token。
- 回滚：从 profile 的 `bundles` 移除 `dsh-todo-guard`（并删除对应 `link:` 依赖），重启 DSH NEXT；只关闭规则层可把 `config.enabled` 设为 `false`（右侧清单 UI 属于客户端 bundle，需移除 bundle 才会消失）。因为插件只通过 `ctx.on` 注册监听器且均有作用域，卸载后不留残留状态。

## 验证

`test/harness.mjs` 用假 Cordis ctx / 会话日志离线验证三层行为（陈旧提醒注入、收尾补齐、防循环、开关），无需运行真实模型。
`test/client-smoke.mjs` 用轻量 React/模块加载/DOM 桩离线验证客户端：dock 遮蔽注册、portal 挂载、独立卡片样式、面板下方吸附与无面板时吸顶定位、切到非对话视图时隐藏并切回恢复，以及默认展开/折叠、10 条上限样式与长文本 marquee 接线。
