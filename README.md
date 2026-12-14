# dsh-todo-guard

让 agent 的待办清单在整个任务执行过程中**始终实时反映真实进度**，修复“前几项会勾选、后几项完成后清单不动、直到任务结束才输出结果”的问题。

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

## 影响范围与回滚

- 影响范围：仅挂载该插件的 profile 中的 agent 会话；不改 `dsh-tool-todo` 的对外接口、数据结构或其它工具行为。提示词 section 会增加少量常驻 token。
- 回滚：从 profile 的 `bundles` 移除 `dsh-todo-guard`（并删除对应 `link:` 依赖），重启 DSH NEXT；或把 `config.enabled` 设为 `false`。因为插件只通过 `ctx.on` 注册监听器且均有作用域，卸载后不留残留状态。

## 验证

`test/harness.mjs` 用假 Cordis ctx / 会话日志离线验证三层行为（陈旧提醒注入、收尾补齐、防循环、开关），无需运行真实模型。
