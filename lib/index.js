/**
 * dsh-todo-guard — keep an agent's todo list truthful for the WHOLE task.
 *
 * ## Why this exists (root cause this plugin fixes)
 *
 * `todo_write` is a whole-list replacement whose model-facing description says
 * "mark each todo completed as soon as it is done". In long tasks that single
 * instruction decays: the model checks off the first few items, then stops.
 * Analysis of 38 real sessions showed 24 (63%) ends with a list frozen at a
 * partially-complete state while the agent ran hundreds more steps. The list
 * itself is a log-only event; after context compaction it is buried (in one
 * session, 18 post-write folds echoed 0/4 of its items), so the model no longer
 * sees the list it is supposed to update, and nothing re-injects it.
 *
 * DSH already ships an opt-in `reminder` in `dsh-tool-todo`, but it is OFF by
 * default and its 64-step interval is far too sparse for real-time progress.
 *
 * This plugin adds three independent layers, without changing the todo tool's
 * public interface or data shape:
 *
 *   1. A durable system-prompt section (survives compaction via section
 *      admission) stating the immediate-update rule up front.
 *   2. A pre-step reminder that re-injects the CURRENT list after N unchanged
 *      assistant steps — so even a list dropped from visible context is
 *      restored to the model before it continues.
 *   3. A turn-stopping guard that, when the task ends with unfinished items,
 *      steers one reconciliation message so the model can mark finished work
 *      completed before its final answer (bounded to avoid a loop).
 *
 * ## Dependency strategy
 *
 * Installed as a `link:` package, Node resolves imports from this real path,
 * where `@deepseek-ai/*` is NOT reachable. So this module imports only
 * `node:crypto` and uses Cordis service injection (`inject`) for the one
 * service it needs (`systemPrompt`). All event hooks go through `ctx.on`,
 * which is core Cordis and needs no import. User messages are built as plain
 * objects (DSH validates id/role/content/source.kind, all satisfied here).
 *
 * @module dsh-todo-guard
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name. */
export const name = 'todo-guard'

/** Only the system-prompt registry is a hard dependency; events come via ctx.on. */
export const inject = ['systemPrompt']

/** Defaults are conservative and safe; every value is overridable in the patch row. */
const DEFAULTS = Object.freeze({
  enabled: true,
  /** Assistant steps with no todo update before a stale-list reminder is injected. */
  intervalSteps: 6,
  /** Hard cap on characters in one injected reminder. */
  maxReminderChars: 16384,
  /** Install the durable system-prompt hygiene rule. */
  promptRule: true,
  /** Sort order for the prompt section (distinct from first-party sections). */
  ruleOrder: 940,
  /** Reconcile unfinished items at the end of a turn before the final answer. */
  enforceAtTurnStop: true,
  /** Max end-of-turn reconciliation steers for one unfinished list (loop guard). */
  maxReconcileAttempts: 2,
  /**
   * Language required for todo item `content`. 'zh' forces Simplified Chinese;
   * 'en' keeps the original behaviour (no language rule). `status` always stays
   * the fixed English enum required by the tool schema.
   */
  listLanguage: 'zh',
})

/**
 * Language rule fragments, injected into the durable section and both reminders.
 * Only `content` is localised; `status` is a fixed enum from the tool schema.
 */
const LANGUAGE_TEXT = {
  zh: {
    rule: '- Write every todo item `content` in Chinese (简体中文), regardless of the language of the conversation, the user message, or this tool description. Never leave any item content in English. Keep `status` as the fixed English enum: pending / in_progress / completed.',
    reminder: 'Every todo item `content` MUST be written in Chinese (简体中文) — translate any English item content into Chinese. Keep `status` as the fixed English enum (pending / in_progress / completed).',
  },
  en: { rule: '', reminder: '' },
}

function languageText(language) {
  return LANGUAGE_TEXT[language] ?? LANGUAGE_TEXT.zh
}

/**
 * Durable prompt rule. Unlike a normal message this is a registered section:
 * DSH re-admits sections after compaction, so the rule survives context folds.
 */
function makeRuleText(language) {
  return [
  'Todo list hygiene (todo_write):',
  '- todo_write REPLACES the whole list — resend every item as {content, status}, with no extra fields.',
  '- The instant a step is done, call todo_write in that same response to mark it completed. Never batch finishes until the end.',
  '- Keep the item in progress as in_progress; leave not-yet-started items pending.',
  '- Before your final answer, make one last todo_write so every item you actually finished is completed; never leave finished work pending/in_progress.',
  '- A <system-reminder> quoting the current todo list is authoritative even if you cannot see the original write in your context. Rebuild the full array from it and reconcile, without mentioning the reminder to the user.',
  '- If tracking is no longer useful, clear the list explicitly with todo_write and todos: [].',
  ...(languageText(language).rule ? [languageText(language).rule] : []),
  ].join('\n')
}

/** Stable identity for one ordered list; used to detect real list changes. */
function fingerprint(todos) {
  return JSON.stringify(todos.map(t => [t.status, t.content]))
}

function unfinished(todos) {
  return Array.isArray(todos) ? todos.filter(t => t.status !== 'completed') : []
}

/** Per-session mutable state with a lazy getter. */
function stateOf(states, session) {
  if (session === undefined || session === null) return undefined
  let st = states.get(session)
  if (st === undefined) {
    // attempts: hard cap on end-of-turn steers for one unfinished task.
    // lastSteerFingerprint: list as of our last steer, to detect "ignored".
    st = { todos: null, steps: 0, attempts: 0, lastSteerFingerprint: null }
    states.set(session, st)
  }
  return st
}

/** Render the numbered list, bounded to maxChars with unfinished items prioritized. */
function listText(todos, maxChars) {
  const lines = todos.map((t, i) => `${i + 1}. [${t.status}] ${t.content}`)
  const full = lines.join('\n')
  if (full.length <= maxChars) return full
  const open = unfinished(todos)
  const kept = open.map(t => `[${t.status}] ${t.content}`)
  const notice = '… (list truncated; rebuild the COMPLETE array from what you know, do not guess omitted items)'
  let out = kept.join('\n')
  if (out.length + notice.length + 1 > maxChars) out = kept.slice(0, 3).join('\n')
  return out + '\n' + notice
}

function makeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'todo-guard',
      form: 'snapshot',
      sections: [{ name: 'todo-guard', text }],
    },
  }
}

function staleReminder(todos, steps, maxChars, language) {
  const body = listText(todos, maxChars)
  return [
    '<system-reminder>',
    `[todo-guard] Your todo list has not changed in the last ${steps} steps while work continued.`,
    'This is the CURRENT list — trust it even if you can no longer see the original write in your context:',
    '',
    body,
    '',
    'Reconcile it with your real progress NOW: call todo_write with the COMPLETE array, marking every finished item completed (do not save updates for the end), keeping current work in_progress and later work pending.',
    ...(languageText(language).reminder ? [languageText(language).reminder] : []),
    'Do not mention this reminder to the user.',
    '</system-reminder>',
  ].join('\n')
}

function reconcileReminder(todos, maxChars, language) {
  const body = listText(todos, maxChars)
  return [
    '<system-reminder>',
    '[todo-guard] You are about to finish, but your todo list still has unfinished items:',
    '',
    body,
    '',
    'Before your final answer, call todo_write with the COMPLETE array and mark every item you actually finished as completed. Leave genuinely undone items pending and say so. Never deliver a final result with finished work still marked pending/in_progress.',
    ...(languageText(language).reminder ? [languageText(language).reminder] : []),
    'Do not mention this reminder to the user.',
    '</system-reminder>',
  ].join('\n')
}

/**
 * Apply the plugin.
 * @param {object} ctx - Cordis plugin context (systemPrompt injected; ctx.on is core).
 * @param {object} [config] - patch-row overrides.
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (!cfg.enabled) return

  const interval = Math.max(1, Math.floor(cfg.intervalSteps))
  const maxChars = Math.max(512, Math.floor(cfg.maxReminderChars))
  const maxAttempts = Math.max(1, Math.floor(cfg.maxReconcileAttempts))
  const language = cfg.listLanguage === 'en' ? 'en' : 'zh'

  /** Session object -> mutable reminder state. WeakMap so disposed sessions are collected. */
  const states = new WeakMap()

  // Layer 1: durable prompt rule (re-admitted after compaction).
  if (cfg.promptRule) {
    ctx.systemPrompt.section({
      name: 'todo-guard:hygiene',
      order: cfg.ruleOrder,
      text: makeRuleText(language),
      interpolate: false,
    })
  }

  // Track the committed list and assistant-step distance from the last write.
  ctx.on('session/event', (session, event) => {
    const st = stateOf(states, session)
    if (st === undefined) return
    if (event.type === 'todo/write') {
      const todos = Array.isArray(event.data?.todos) ? event.data.todos : []
      st.todos = todos
      st.steps = 0
      // A genuinely new/changed list resets the reconcile budget: the model
      // acted on our previous nudge. An identical list does not, so an ignored
      // reminder cannot restart the loop.
      const fp = fingerprint(todos)
      if (fp !== st.lastSteerFingerprint) st.attempts = 0
      if (unfinished(todos).length === 0) st.attempts = 0
    } else if (event.type === 'assistant/message' && unfinished(st.todos).length > 0) {
      st.steps += 1
    }
  })

  // Layer 2: inject the current list when it has gone stale.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const st = stateOf(states, agent.session)
    if (st === undefined || unfinished(st.todos).length === 0) return decision
    if (st.steps < interval) return decision

    st.steps = 0
    const text = staleReminder(st.todos, interval, maxChars, language)
    return {
      ...decision,
      messages: [...decision.messages, makeMessage(text)],
    }
  }, { prepend: true })

  // Layer 3: reconcile unfinished work before the final answer.
  if (cfg.enforceAtTurnStop) {
    ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
      if (signal.aborted) return
      const st = stateOf(states, agent.session)
      if (st === undefined) return
      const open = unfinished(st.todos)
      if (open.length === 0 || st.attempts >= maxAttempts) return

      st.attempts += 1
      st.lastSteerFingerprint = fingerprint(st.todos)
      agent.steer(makeMessage(reconcileReminder(st.todos, maxChars, language)))
    })
  }
}
