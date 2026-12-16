/**
 * Offline verification for dsh-todo-guard.
 *
 * Fake Cordis ctx + session log that emits `session/event` on every append,
 * so the plugin's real state tracking runs. No DSH internals, no model. Run:
 *   node test/harness.mjs
 *
 * Reproduces the reported bug (list frozen while work continues), then shows
 * the plugin injecting stale + reconcile reminders that restore the list.
 */
import assert from 'node:assert/strict'
import { apply, name, inject } from '../lib/index.js'

/** A fake ctx: Cordis-style on() with prepend, waterfall chains, plain fire. */
function makeCtx() {
  const ls = new Map()
  const sections = []
  return {
    sections,
    _listeners: ls,
    systemPrompt: { section(s) { sections.push(s); return () => {} } },
    on(type, fn, opts = {}) {
      const arr = ls.get(type) ?? []
      if (opts.prepend) arr.unshift(fn)
      else arr.push(fn)
      ls.set(type, arr)
      return () => {}
    },
    count(type) { return (ls.get(type) ?? []).length },
    async chain(type, payload, base) {
      const arr = ls.get(type) ?? []
      const run = async (i, decision) => {
        if (i >= arr.length) return decision
        return arr[i](payload, async () => run(i + 1, decision))
      }
      return run(0, base)
    },
    async fire(type, ...args) {
      for (const fn of [...(ls.get(type) ?? [])]) await fn(...args)
    },
  }
}

/** Session that reports each append to the ctx, like a real DSH session. */
class FakeSession {
  constructor(ctx, id) { this.ctx = ctx; this.id = id; this.events = [] }
  append(type, data) {
    const event = { type, data }
    this.events.push(event)
    // fire-and-forget: our listeners are synchronous state updates
    this.ctx.fire('session/event', this, event)
    return event
  }
}

class FakeAgent {
  constructor(session) { this.session = session; this.steered = [] }
  steer(message) { this.steered.push(message) }
}

const text = m => m.content.map(c => c.text).join('\n')
const enter = () => ({ kind: 'enter', messages: [] })

// ---------------------------------------------------------------------------
console.log('1) metadata + disabled switch')
assert.equal(name, 'todo-guard')
assert.deepEqual(inject, ['systemPrompt'])
{
  const ctx = makeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.sections.length, 0, 'disabled installs no prompt section')
  assert.equal(ctx.count('agent/pre-step'), 0)
  assert.equal(ctx.count('agent/turn-stopping'), 0)
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('2) durable prompt rule installed verbatim, no interpolation')
{
  const ctx = makeCtx()
  apply(ctx, {})
  assert.equal(ctx.sections.length, 1)
  assert.equal(ctx.sections[0].name, 'todo-guard:hygiene')
  assert.equal(ctx.sections[0].interpolate, false)
  assert.match(ctx.sections[0].text, /complete/)
  assert.match(ctx.sections[0].text, /completed/)
  assert.match(ctx.sections[0].text, /system-reminder/i)
  assert.match(ctx.sections[0].text, /Chinese/, 'zh rule is installed by default')
  assert.match(ctx.sections[0].text, /简体中文/)
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('3) REPRODUCTION: frozen list + work continuing -> stale reminder')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 6, enforceAtTurnStop: false })
  const session = new FakeSession(ctx, 's1')
  const agent = new FakeAgent(session)
  // Model completes step 1, then goes quiet for many steps — the exact
  // frozen-list scenario seen in 24/38 real sessions.
  session.append('todo/write', { todos: [
    { content: 'step 1', status: 'completed' },
    { content: 'step 2', status: 'in_progress' },
    { content: 'step 3', status: 'pending' },
    { content: 'step 4', status: 'pending' },
    { content: 'step 5', status: 'pending' },
  ] })
  for (let i = 0; i < 5; i++) session.append('assistant/message', {})
  let d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: false } }, enter())
  assert.equal(d.messages.length, 0, 'no nag below interval')
  session.append('assistant/message', {}) // 6th
  d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: false } }, enter())
  assert.equal(d.messages.length, 1, 'reminder at interval restores the frozen list')
  assert.match(text(d.messages[0]), /\[completed\] step 1/)
  assert.match(text(d.messages[0]), /\[pending\] step 5/)
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('4) stale reminder quotes CURRENT list, resets counter')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 6, enforceAtTurnStop: false })
  const session = new FakeSession(ctx, 's2')
  const agent = new FakeAgent(session)
  session.append('todo/write', { todos: [
    { content: 'first', status: 'completed' },
    { content: 'second', status: 'in_progress' },
    { content: 'third', status: 'pending' },
  ] })
  const payload = { agent, signal: { aborted: false } }
  for (let i = 0; i < 5; i++) session.append('assistant/message', {})
  let d = await ctx.chain('agent/pre-step', payload, enter())
  assert.equal(d.messages.length, 0)
  session.append('assistant/message', {})
  d = await ctx.chain('agent/pre-step', payload, enter())
  assert.equal(d.messages.length, 1)
  const t = text(d.messages[0])
  assert.match(t, /current list/i)
  assert.match(t, /todo_write/)
  assert.match(t, /do not mention/i)
  assert.match(t, /Chinese/, 'stale reminder enforces Chinese content')
  // Counter reset -> no immediate repeat.
  session.append('assistant/message', {})
  d = await ctx.chain('agent/pre-step', payload, enter())
  assert.equal(d.messages.length, 0, 'counter resets after injection')
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('5) rejected decision / aborted signal are untouched')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 1 })
  const session = new FakeSession(ctx, 's3')
  const agent = new FakeAgent(session)
  session.append('todo/write', { todos: [{ content: 'x', status: 'pending' }] })
  session.append('assistant/message', {})
  let d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: false } }, { kind: 'reject' })
  assert.equal(d.kind, 'reject')
  d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: true } }, enter())
  assert.equal(d.messages.length, 0, 'no injection when aborted')
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('6) turn-stopping reconciles unfinished list, bounded (loop-safe)')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 100, enforceAtTurnStop: true, maxReconcileAttempts: 2 })
  const session = new FakeSession(ctx, 's4')
  const agent = new FakeAgent(session)
  session.append('todo/write', { todos: [
    { content: 'done', status: 'completed' },
    { content: 'undone', status: 'pending' },
  ] })
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 1)
  assert.match(text(agent.steered[0]), /final answer/)
  assert.match(text(agent.steered[0]), /\[pending\] undone/)
  assert.match(text(agent.steered[0]), /Chinese/, 'reconcile reminder enforces Chinese content')
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 2)
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 2, 'no steer beyond maxReconcileAttempts')
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('7) all-completed list is never nagged')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 1, enforceAtTurnStop: true })
  const session = new FakeSession(ctx, 's5')
  const agent = new FakeAgent(session)
  session.append('todo/write', { todos: [{ content: 'only', status: 'completed' }] })
  for (let i = 0; i < 10; i++) session.append('assistant/message', {})
  const d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: false } }, enter())
  assert.equal(d.messages.length, 0)
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 0)
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('8) ignored reminder stays bounded; changed list resets budget')
{
  const ctx = makeCtx()
  apply(ctx, { intervalSteps: 100, enforceAtTurnStop: true, maxReconcileAttempts: 1 })
  const session = new FakeSession(ctx, 's6')
  const agent = new FakeAgent(session)
  const a = [{ content: 'a', status: 'pending' }]
  session.append('todo/write', { todos: a })
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 1)
  // Model ignored the nudge: re-writing the SAME list must not reset the cap.
  session.append('todo/write', { todos: a.map(x => ({ ...x })) })
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 1, 'identical list does not reset cap')
  // A genuinely changed list is progress and resets the budget.
  session.append('todo/write', { todos: [{ content: 'b', status: 'in_progress' }] })
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 2, 'changed list resets budget')
  console.log('   ok')
}

// ---------------------------------------------------------------------------
console.log('9) listLanguage=en restores original behaviour (no Chinese rule)')
{
  const ctx = makeCtx()
  apply(ctx, { listLanguage: 'en', intervalSteps: 1, enforceAtTurnStop: true })
  assert.equal(ctx.sections.length, 1)
  assert.doesNotMatch(ctx.sections[0].text, /Chinese|简体中文/, 'no language rule in section')
  const session = new FakeSession(ctx, 's7')
  const agent = new FakeAgent(session)
  session.append('todo/write', { todos: [
    { content: 'step 1', status: 'completed' },
    { content: 'step 2', status: 'in_progress' },
  ] })
  session.append('assistant/message', {})
  const d = await ctx.chain('agent/pre-step', { agent, signal: { aborted: false } }, enter())
  assert.equal(d.messages.length, 1)
  assert.doesNotMatch(text(d.messages[0]), /Chinese|简体中文/, 'no language rule in stale reminder')
  await ctx.fire('agent/turn-stopping', { agent, signal: { aborted: false } })
  assert.equal(agent.steered.length, 1)
  assert.doesNotMatch(text(agent.steered[0]), /Chinese|简体中文/, 'no language rule in reconcile reminder')
  console.log('   ok')
}

console.log('\nALL CHECKS PASSED — three layers verified offline.')
