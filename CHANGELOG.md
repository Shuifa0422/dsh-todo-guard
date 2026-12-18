# Changelog

## 0.4.0 (2026-12-18)

### 修复：右侧会话侧边栏打开时隐藏待办卡片
- 修复浮动待办卡片与右侧会话侧边栏（Sidebar）抢占右上角、UI 打架的问题：侧边栏展开时自动隐藏卡片，收起后自动恢复显示并按当前面板位置重新吸附。
- 侧边栏面板挂载后只切换 `data-sidebar-right-open` 属性，因此在 `document.body` 的 `MutationObserver` 上新增对该属性的监听（`attributes: true` + `attributeFilter`），保证开合瞬间即时响应。
- 示例：host 侧提示词规则/提醒逻辑不变；`test/client-smoke.mjs` 增加侧边栏开合隐藏/恢复的离线用例。

## 0.3.0 (2026-12-17)

### 新增：右侧独立浮动待办卡片（client UI）
- 新增 `lib/client.js` 客户端入口与 `./client` export，把待办清单从输入框上方（`conversation.input.dock`）移到右侧。
- 清单渲染为独立浮动卡片（`react-dom` portal 到 `document.body`），与上方 dsh-context 卡片在视觉和结构上分开，间隔 8px；自动吸附在右侧会话面板下方并跟随其折叠/展开，面板不存在时吸到右上角（`top: 12px; right: 8px`）。
- 默认展开；点击摘要行折叠为只显示“已完成 · 进行中 · 待处理”。
- 列表最多完整显示 10 条（每条 28px，`max-height: 280px; overflow-y: auto`），超出部分用滚轮查看。
- 单条待办文本过长时，鼠标悬停该行会水平滚动显示完整文字（`MarqueeText` / `useHoverMarquee`）。
- 只在当前会话的对话视图显示；切到 dsh-context、编队等非对话视图时自动隐藏，切回后恢复。
- 遮蔽输入框上方的内置 todo dock（同 `id: "todo"`、更低 `priority`），客户端插件卸载后自动恢复内置位置。
- host 侧规则与提醒层行为不变。

## 0.2.0

- 待办项 `content` 强制使用简体中文（默认 `listLanguage: "zh"`），`status` 保持英文枚举；设为 `en` 回到 v0.1.0 行为。
- 持久提示词规则与两类提醒同步注入语言规则。

## 0.1.0

- 初始发布：抗压缩的持久提示词 section、pre-step 陈旧清单提醒、收尾一致性校验，保持 `todo_write` 接口与数据结构不变。
