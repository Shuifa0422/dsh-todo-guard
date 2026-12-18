// Offline smoke test for the client half (lib/client.js). It loads the
// hand-written module-loader bundle against a tiny React/primitives/DOM stub,
// checks the dock shadow registration, the portal mount and the rendered todo
// card, and exercises its panel-attached / top-corner placement. No browser,
// no build step; run with: node test/client-smoke.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

// --- tiny hook runtime (hooks persist across renders by call index) --------
const hooks = { states: [], refs: [], effects: [], index: 0, dirty: false }

function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

function useState(initial) {
  const i = hooks.index++
  if (!(i in hooks.states)) hooks.states[i] = typeof initial === 'function' ? initial() : initial
  return [hooks.states[i], (next) => {
    const value = typeof next === 'function' ? next(hooks.states[i]) : next
    if (!Object.is(value, hooks.states[i])) {
      hooks.states[i] = value
      hooks.dirty = true
    }
  }]
}
function useRef(initial) {
  const i = hooks.index++
  if (!(i in hooks.refs)) hooks.refs[i] = { current: initial }
  return hooks.refs[i]
}
function makeEffectHook() {
  return (fn, deps) => {
    const i = hooks.index++
    const slot = hooks.effects[i] ?? (hooks.effects[i] = {})
    if (deps === undefined || !sameDeps(slot.deps, deps)) {
      slot.pending = fn
      slot.deps = deps
    }
  }
}
const useEffect = makeEffectHook()
const useLayoutEffect = makeEffectHook()

function flushEffects() {
  for (let i = 0; i < hooks.effects.length; i++) {
    const slot = hooks.effects[i]
    if (slot === undefined || slot.pending === undefined) continue
    const fn = slot.pending
    slot.pending = undefined
    if (typeof slot.cleanup === 'function') slot.cleanup()
    const cleanup = fn()
    slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
  }
}

const React = { useState, useRef, useEffect, useLayoutEffect }

function jsx(type, props, key) {
  const { children, ...rest } = props ?? {}
  return { type, props: { ...rest, ...(key === undefined ? {} : { key }), ...(children === undefined ? {} : { children }) } }
}
const jsxRuntime = { jsx, jsxs: jsx }

// --- primitives + react-dom stubs ------------------------------------------
const StateDot = (props) => ({ type: 'StateDot', props })
const MarqueeText = (props) => ({ type: 'MarqueeText', props })
const Icon = () => null
const useHoverMarquee = () => ({ onPointerEnter() {}, onPointerLeave() {} })
const primitives = {
  StateDot,
  MarqueeText,
  useHoverMarquee,
  IconChecklistOutlineRegular: Icon,
  IconChevronUpOutlineRegular: Icon,
  IconChevronDownOutlineRegular: Icon,
}

const PORTAL = Symbol('portal')
const portals = []
function createPortal(children, container) {
  const node = { type: PORTAL, props: { children, container } }
  portals.push(node)
  return node
}

const fakeRequire = (id) => {
  if (id === 'react') return React
  if (id === 'react/jsx-runtime') return jsxRuntime
  if (id === 'react-dom') return { createPortal }
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  throw new Error(`unexpected client require: ${id}`)
}

// --- fake DOM / window stubs ------------------------------------------------
const styleNodes = []
const bodyChildren = []
const panelElements = new Map()
const windowListeners = new Map()
const resizeObservers = []
const mutationObservers = []

class FakeResizeObserver {
  constructor(callback) {
    this.callback = callback
    this.observed = []
    resizeObservers.push(this)
  }
  observe(el) { this.observed.push(el) }
  disconnect() { this.observed = [] }
}
class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback
    this.options = null
    mutationObservers.push(this)
  }
  observe(target, options) { this.target = target; this.options = options }
  disconnect() { this.target = null }
}

function createFakeElement(tag) {
  return {
    tag,
    dataset: {},
    style: {},
    textContent: '',
    className: '',
    attrs: {},
    hidden: false,
    setAttribute(name, value) { this.attrs[name] = value },
    remove() {
      const i = bodyChildren.indexOf(this)
      if (i >= 0) bodyChildren.splice(i, 1)
    },
  }
}

let chatViewMounted = true
let sidebarOpen = false
const sidebarPanel = {}
const conversationRoot = {
  getAttribute(name) {
    if (name === 'data-conversation-session') return 'sess-1'
    if (name === 'data-conversation-variant') return 'main'
    return null
  },
  querySelector(selector) {
    return selector.includes('data-chat') && chatViewMounted ? {} : null
  },
}

const fakeDocument = {
  querySelector: (selector) => (selector.includes('data-sidebar-right-open') && sidebarOpen ? sidebarPanel : null),
  querySelectorAll: (selector) => selector.includes('data-conversation-content') ? [conversationRoot] : [],
  createElement: (tag) => createFakeElement(tag),
  head: { append(node) { styleNodes.push(node) } },
  body: { append(node) { bodyChildren.push(node) } },
  getElementById: (id) => panelElements.get(id) ?? null,
  documentElement: { clientWidth: 1200, clientHeight: 900 },
}

const fakeWindow = {
  __ModuleLoader__: { load(def) { loadedDefinition = def } },
  innerWidth: 1200,
  innerHeight: 900,
  addEventListener(type, fn) {
    let set = windowListeners.get(type)
    if (set === undefined) { set = new Set(); windowListeners.set(type, set) }
    set.add(fn)
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn)
  },
  getComputedStyle: () => ({
    getPropertyValue(name) {
      if (name === '--dsh-conversation-viewport-height') return '900px'
      if (name === '--dsh-composer-height') return '152px'
      return ''
    },
  }),
}

// --- module loader ----------------------------------------------------------
let loadedDefinition
vm.runInNewContext(clientSource, {
  window: fakeWindow,
  document: fakeDocument,
  ResizeObserver: FakeResizeObserver,
  MutationObserver: FakeMutationObserver,
})
assert.ok(loadedDefinition, 'client bundle registered a module definition')
assert.equal(loadedDefinition.id, 'dsh-todo-guard')

const plugin = loadedDefinition.factory(fakeRequire)
assert.equal(plugin.name, 'dsh-todo-guard')
assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots'])
assert.equal(typeof plugin.apply, 'function')

// --- fake ctx: capture effects, locale dictionaries, slot registrations -----
let dictionaries = null
const registrations = []
const injections = []
const slotEntries = new Map()
const slotListeners = new Map()
const t = (key, params) => {
  let text = dictionaries?.zh?.[key] ?? key
  if (params) text = text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
  return text
}
function emitSlot(name) {
  for (const listener of [...(slotListeners.get(name) ?? [])]) listener()
}
const ctx = {
  effect(fn, label) {
    assert.equal(typeof fn, 'function', `effect ${label} has a callback`)
    const cleanup = fn()
    assert.ok(cleanup === undefined || typeof cleanup === 'function', `effect ${label} returns a valid cleanup`)
    return cleanup
  },
  locale: {
    register(ns, dicts) { dictionaries = { ns, ...dicts }; return () => {} },
    bind(ns) { assert.equal(ns, 'todo-guard'); return t },
  },
  slots: {
    inject(name, callback) {
      injections.push(name)
      const cleanup = callback()
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    register(options, component) {
      const entry = { options, component }
      registrations.push(entry)
      const entries = slotEntries.get(options.name) ?? []
      entries.push(entry)
      entries.sort((a, b) => ((a.options.priority ?? 0) - (b.options.priority ?? 0))
        || ((a.options.order ?? 0) - (b.options.order ?? 0)))
      slotEntries.set(options.name, entries)
      emitSlot(options.name)
      return () => {
        const list = slotEntries.get(options.name) ?? []
        const index = list.indexOf(entry)
        if (index < 0) return
        list.splice(index, 1)
        emitSlot(options.name)
      }
    },
    entriesOfSlot(name) { return [...(slotEntries.get(name) ?? [])] },
    subscribe(name, listener) {
      let set = slotListeners.get(name)
      if (set === undefined) { set = new Set(); slotListeners.set(name, set) }
      set.add(listener)
      return () => { set.delete(listener) }
    },
  },
}
plugin.apply(ctx)

// Styles, locale dictionaries, and the dock shadow registration landed.
assert.equal(styleNodes.length, 1, 'style element injected')
const CSS = styleNodes[0].textContent
assert.match(CSS, /\.dtg-card\{[^}]*position:fixed/)
assert.match(CSS, /\.dtg-card\{[^}]*background:var\(--dsw-alias-bg-layer-1\)/)
assert.match(CSS, /\.dtg-card\{[^}]*box-shadow:var\(--dsw-elevation-panel\)/)
assert.match(CSS, /\.dtg-list\{[^}]*max-height:280px[^}]*overflow-y:auto/)
assert.match(CSS, /\.dtg-item\{[^}]*min-height:28px/)
assert.match(CSS, /\.dtg-title\{/)
assert.deepEqual({ ...dictionaries.zh }, {
  title: '任务',
  'progress.done': '{done} 已完成',
  'progress.active': '{active} 进行中',
  'progress.pending': '{pending} 待处理',
  'status.completed': '已完成',
  'status.inProgress': '进行中',
  'status.pending': '待处理',
})
assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort())

assert.deepEqual(injections, ['conversation.input.dock'])
assert.equal(registrations.length, 1, 'the todo card is not registered as a session panel section')
const dockReg = registrations[0]
assert.equal(dockReg.options.name, 'conversation.input.dock')
assert.equal(dockReg.options.id, 'todo')
assert.equal(dockReg.options.priority, -1, 'lower priority shadows the built-in todo dock')
assert.equal(dockReg.options.locale, 'todo-guard')
assert.equal(typeof dockReg.component, 'function')

// --- render helpers ---------------------------------------------------------
const HOST_NODE = '__host'

function expand(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (node.type === PORTAL) {
    return { type: 'portal', props: { ...node.props, children: expand(node.props.children) } }
  }
  if (typeof node.type === 'function') {
    if (node.type === StateDot || node.type === MarqueeText || node.type === Icon) return node
    return expand(node.type(node.props))
  }
  const { children, ref, ...rest } = node.props ?? {}
  let host = null
  if (ref && typeof ref === 'object' && ref.current && ref.current.type === node.type && ref.current[HOST_NODE]) {
    host = ref.current
  }
  if (host === null) {
    host = { type: node.type, style: {}, [HOST_NODE]: true }
    if (ref && typeof ref === 'object') ref.current = host
  }
  host.type = node.type
  host.className = rest.className
  host.props = { ...rest, ...(ref === undefined ? {} : { ref }), children: expand(children) }
  return host
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  if (node.props) findAll(node.props.children, predicate, out)
  return out
}

function renderComponent(component, props) {
  let tree = null
  for (let pass = 0; pass < 8; pass++) {
    hooks.dirty = false
    hooks.index = 0
    tree = expand(jsx(component, props))
    flushEffects()
    if (!hooks.dirty) break
  }
  return tree
}

// --- first render: session panel present ------------------------------------
const panelEl = {
  isConnected: true,
  getBoundingClientRect: () => ({ top: 80, bottom: 500, left: 640, right: 1000, width: 360, height: 420 }),
}
panelElements.set('dsh-session-panel-sess-1', panelEl)

const todos = [
  ...Array.from({ length: 3 }, (_, i) => ({ content: `已完成项 ${i + 1}`, status: 'completed' })),
  ...Array.from({ length: 2 }, (_, i) => ({ content: `进行中项 ${i + 1}`, status: 'in_progress' })),
  ...Array.from({ length: 7 }, (_, i) => ({ content: `待处理项 ${i + 1}`, status: 'pending' })),
]
assert.equal(todos.length, 12)

const dockProps = (sessionId, list = todos) => ({
  sessionId,
  t,
  useProjection: (key) => (key === 'todos' ? list : undefined),
})

let tree = renderComponent(dockReg.component, dockProps('sess-1'))
assert.equal(bodyChildren.length, 1, 'a body-level portal host was created')
assert.equal(portals.length > 0, true, 'the card was rendered through a portal')
assert.equal(portals[portals.length - 1].props.container, bodyChildren[0])

const findCard = () => findAll(tree, n => n.type === 'section' && n.props?.className === 'dtg-card')[0]
let card = findCard()
assert.ok(card, 'floating card exists')
assert.equal(card.style.top, '508px', 'card attaches 8px below the session panel')
assert.equal(card.style.right, '200px', 'card shares the panel right edge')
assert.equal(card.style.width, '360px', 'card shares the panel width')
assert.equal(card.style.maxHeight, '228px', 'card stops above the composer')
assert.ok(resizeObservers.some(ro => ro.observed.includes(panelEl)), 'panel is observed for height changes')
assert.ok(windowListeners.get('resize')?.size > 0, 'window resize listener installed')
assert.ok(mutationObservers.some(mo => mo.target === fakeDocument.body), 'body mutation observer watches panel appearance')
assert.equal(bodyChildren[0].hidden, false, 'card host is visible on the chat view')

// Switching to another Session View (上下文 / 编队 / ...) unmounts the chat
// view while the composer dock stays mounted; the card host must hide.
chatViewMounted = false
for (const observer of mutationObservers) observer.callback()
assert.equal(bodyChildren[0].hidden, true, 'card host hides when the active view is not chat')
chatViewMounted = true
for (const observer of mutationObservers) observer.callback()
assert.equal(bodyChildren[0].hidden, false, 'card host returns when the chat view returns')

// Opening the right Sidebar (会话侧边栏) hides the card, closing it restores
// the card. The panel element stays mounted; only the attribute toggles, and
// the observer must be configured to watch that attribute.
assert.ok(mutationObservers.some(mo => mo.options?.attributes === true
  && mo.options?.attributeFilter?.includes('data-sidebar-right-open')),
  'body observer watches the sidebar-open attribute')
sidebarOpen = true
for (const observer of mutationObservers) observer.callback()
assert.equal(bodyChildren[0].hidden, true, 'card hides while the right Sidebar is open')
sidebarOpen = false
for (const observer of mutationObservers) observer.callback()
assert.equal(bodyChildren[0].hidden, false, 'card returns after the right Sidebar closes')

// Default expanded: title + progress header and all 12 rows (CSS caps visible rows at 10).
let header = findAll(card, n => n.type === 'button')[0]
assert.equal(header.props['aria-expanded'], true)
const expectedProgress = '3 已完成\u2002·\u20022 进行中\u2002·\u20027 待处理'
assert.equal(findAll(header, n => n.props?.className === 'dtg-title')[0].props.children, '任务')
assert.equal(findAll(header, n => n.props?.className === 'dtg-progress')[0].props.children, expectedProgress)

let list = findAll(card, n => n.type === 'ul')
assert.equal(list.length, 1, 'default state is expanded (ul rendered)')
assert.equal(list[0].props.className, 'dtg-list')
const items = findAll(card, n => n.type === 'li')
assert.equal(items.length, 12, 'all todos are rendered into the scrollable list')
assert.equal(items[0].props.className, 'dtg-item')
assert.equal(items[0].props['data-status'], 'completed')
assert.equal(typeof items[0].props.onPointerEnter, 'function', 'row receives marquee pointer handlers')
assert.equal(typeof items[0].props.onPointerLeave, 'function')
const longText = findAll(items[0], n => n.type === MarqueeText)[0]
assert.ok(longText, 'row text is a MarqueeText')
assert.equal(longText.props.className, 'dtg-content')

// Click the summary row: collapses to the counts only.
header.props.onClick()
tree = renderComponent(dockReg.component, dockProps('sess-1'))
card = findCard()
assert.equal(findAll(card, n => n.type === 'ul').length, 0, 'collapsed state hides the list')
header = findAll(card, n => n.type === 'button')[0]
assert.equal(header.props['aria-expanded'], false)
assert.equal(findAll(header, n => n.props?.className === 'dtg-progress')[0].props.children, expectedProgress)

// Click again: expands back to the full list.
header.props.onClick()
tree = renderComponent(dockReg.component, dockProps('sess-1'))
card = findCard()
assert.equal(findAll(card, n => n.type === 'ul').length, 1, 'second click expands the list again')

// --- without a session panel: sticks to the top-right corner ----------------
panelElements.delete('dsh-session-panel-sess-1')
const observedBefore = resizeObservers.find(ro => ro.observed.includes(panelEl))
tree = renderComponent(dockReg.component, dockProps('sess-2'))
card = findCard()
assert.equal(card.style.top, '12px', 'without a panel the card sticks to the top')
assert.equal(card.style.right, '8px')
assert.equal(card.style.width, '360px')
assert.equal(card.style.maxHeight, '724px')
assert.equal(observedBefore.observed.length, 0, 'the old panel observer is disconnected')
assert.equal(bodyChildren.length, 1, 'the previous session host was replaced')
assert.equal(portals[portals.length - 1].props.container, bodyChildren[0], 'the portal targets the new host')
assert.equal(bodyChildren[0].hidden, true, 'a conversation root for another session does not count as chat')

// --- empty list renders nothing (and therefore removes the floating card) ---
tree = renderComponent(dockReg.component, dockProps('sess-2', []))
assert.equal(tree, null, 'empty todo list renders null')

console.log('client-smoke: all checks passed')
