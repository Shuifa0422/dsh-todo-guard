// Client half of dsh-todo-guard: moves the todo list out of the composer dock
// (the red box above the input, where opening it squeezed the conversation
// output) and shows it as its own floating card under the right-hand session
// panel — the "context" card (environment / dsh-context / background tasks).
// The card is a separate module surface with its own background, radius and
// shadow; it is not a SessionPanel section. It keeps an 8px gap below the
// panel and re-anchors through a ResizeObserver + DOM observation whenever the
// panel grows, folds, opens, closes or disappears; without a panel it sticks
// to the top-right corner (12px / 8px) like the context card does.
//
// The card is rendered through a portal into a body-level host, so the
// session panel's clipping, scrolling and section flow never affect it, and
// the composer dock stays visually empty. The composer dock entry with id
// `todo` is shadowed at lower priority so the built-in list renders nothing
// while this session-scoped component still receives the standard session
// props (useProjection('todos'), sessionId, t). The card hides whenever the
// active Session View is not the chat view (上下文 / 编队 / ...): the composer
// stays mounted across views, so the chat view's own DOM markers decide
// whether the floating card is shown. It also hides while the right Sidebar
// (会话侧边栏) is expanded, so the two never fight over the top-right corner.
//
// Plain JS, no build step: the desktop profile links this package from the
// workspace, where @deepseek-ai/* is not resolvable from Node. The browser
// shared module table supplies react, react/jsx-runtime, react-dom and
// ui-primitives.

window.__ModuleLoader__.load({
  id: 'dsh-todo-guard',
  factory: (require) => {
    const React = require('react')
    const { jsx, jsxs } = require('react/jsx-runtime')
    const { createPortal } = require('react-dom')
    const {
      StateDot,
      MarqueeText,
      useHoverMarquee,
      IconChecklistOutlineRegular,
      IconChevronUpOutlineRegular,
      IconChevronDownOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives')

    const NS = 'todo-guard'
    const CSS_ID = 'dsh-todo-guard/styles'
    const DOCK_SLOT = 'conversation.input.dock'
    const PANEL_ID_PREFIX = 'dsh-session-panel-'
    const GAP = 8
    const EDGE = 8
    const TOP = 12
    const MIN_WIDTH = 300
    const MAX_WIDTH = 360
    const MIN_HEIGHT = 96
    const COMPOSER_FALLBACK = 152

    const ZH = {
      title: '任务',
      'progress.done': '{done} 已完成',
      'progress.active': '{active} 进行中',
      'progress.pending': '{pending} 待处理',
      'status.completed': '已完成',
      'status.inProgress': '进行中',
      'status.pending': '待处理',
    }
    const EN = {
      title: 'Tasks',
      'progress.done': '{done} completed',
      'progress.active': '{active} in progress',
      'progress.pending': '{pending} pending',
      'status.completed': 'Completed',
      'status.inProgress': 'In progress',
      'status.pending': 'Pending',
    }

    const CSS = `
      .dtg-portal-host{position:static}
      /* A standalone floating module: own surface, own radius, own shadow.
         It sits under the session panel and never joins that card's flow. */
      .dtg-card{position:fixed;top:12px;right:8px;z-index:15;display:flex;flex-direction:column;gap:2px;box-sizing:border-box;width:min(360px,calc(100vw - 16px));min-width:0;max-height:calc(100dvh - 36px);padding:6px 8px;overflow:hidden;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-panel);color:var(--dsw-alias-label-primary)}
      .dtg-header{display:flex;flex:none;align-items:center;gap:10px;width:100%;min-height:24px;padding:2px 4px;box-sizing:border-box;border:0;border-radius:var(--dsw-radius-sm);background:transparent;font:inherit;text-align:left;cursor:pointer;color:var(--dsw-alias-label-tertiary)}
      .dtg-header:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .dtg-header:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
      .dtg-lead{display:grid;flex:none;place-items:center;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}
      .dtg-title{flex:none;font-size:13px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
      .dtg-progress{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;font-weight:400;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
      .dtg-chevron{display:grid;flex:none;place-items:center;color:var(--dsw-alias-label-tertiary)}
      /* Ten complete rows of 28px each; the rest of the list scrolls. */
      .dtg-list{display:flex;flex-direction:column;gap:0;flex:0 1 auto;min-height:0;margin:0;padding:0;list-style:none;max-height:280px;overflow-y:auto;overscroll-behavior:contain;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
      .dtg-item{display:flex;flex:none;align-items:center;gap:10px;min-width:0;min-height:28px;box-sizing:border-box;padding:4px 4px;border-radius:var(--dsw-radius-sm);font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
      .dtg-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .dtg-glyph{display:grid;flex:none;place-items:center;width:16px;height:16px}
      .dtg-content{flex:1 1 auto;min-width:0;font-size:13px;line-height:20px}
    `

    function statusKind(status) {
      if (status === 'completed') return 'completed'
      if (status === 'in_progress') return 'inProgress'
      return 'pending'
    }

    function statusDot(status) {
      if (status === 'completed') return 'done'
      if (status === 'in_progress') return 'ongoing'
      return 'idle'
    }

    function progressLabel(todos, t) {
      let done = 0
      let active = 0
      let pending = 0
      for (const todo of todos) {
        if (todo.status === 'completed') done += 1
        else if (todo.status === 'in_progress') active += 1
        else if (todo.status === 'pending') pending += 1
      }
      const parts = []
      if (done > 0) parts.push(t('progress.done', { done }))
      if (active > 0) parts.push(t('progress.active', { active }))
      if (pending > 0) parts.push(t('progress.pending', { pending }))
      return parts.join('\u2002·\u2002')
    }

    function parsePx(value, fallback) {
      const n = Number.parseFloat(value)
      return Number.isFinite(n) && n > 0 ? n : fallback
    }

    // Placement of the floating card in viewport coordinates. With a visible
    // session panel the card sits GAP below it, shares its right edge and
    // width, so it follows the panel's folds like a magnet while staying a
    // separate module. Without a panel it sticks to the top-right corner.
    function placementFor(panelRect, viewportWidth, viewportHeight, composerHeight) {
      if (panelRect !== null && panelRect.width > 0 && panelRect.height > 0) {
        const top = Math.round(panelRect.bottom + GAP)
        return {
          top,
          right: Math.max(EDGE, Math.round(viewportWidth - panelRect.right)),
          width: Math.round(panelRect.width),
          maxHeight: Math.max(MIN_HEIGHT, Math.floor(viewportHeight - composerHeight - top - 12)),
        }
      }
      const top = TOP
      return {
        top,
        right: EDGE,
        width: Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, viewportWidth - 48))),
        maxHeight: Math.max(MIN_HEIGHT, Math.floor(viewportHeight - composerHeight - top - 12)),
      }
    }

    function findPanel(sessionId) {
      if (typeof document === 'undefined' || typeof sessionId !== 'string' || sessionId.length === 0) return null
      const el = document.getElementById(`${PANEL_ID_PREFIX}${sessionId}`)
      return el !== null && el.isConnected ? el : null
    }

    // The composer dock stays mounted while a Session shows one of its other
    // Views (上下文 / 编队 / ...): only the active `conversation.view` is
    // rendered, but the composer lives outside that view area. The chat view
    // always carries `[data-chat-flow]` / `[data-chat-aside]`; when it is not
    // mounted the conversation page is not showing, so the card must hide
    // instead of floating over the plugin's page.
    function isChatViewActive(sessionId) {
      if (typeof document === 'undefined' || typeof sessionId !== 'string' || sessionId.length === 0) return false
      const roots = document.querySelectorAll('[data-conversation-content][data-conversation-variant="main"]')
      for (const root of roots) {
        if (root.getAttribute('data-conversation-session') !== sessionId) continue
        if (root.querySelector('[data-chat-flow], [data-chat-aside]') !== null) return true
      }
      return false
    }

    // The right Sidebar (会话侧边栏) expands over the same top-right region the
    // floating card occupies. While any sidebar panel is open the two visuals
    // fight, so the card hides until the Sidebar is collapsed again. The panel
    // element stays mounted and only toggles `data-sidebar-right-open`, so the
    // body observer below must watch that attribute as well as childList.
    function isSidebarOpen() {
      if (typeof document === 'undefined') return false
      return document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]') !== null
    }

    function measureInto(card, panel) {
      if (typeof window === 'undefined' || typeof document === 'undefined') return
      const root = document.documentElement
      const viewportWidth = (root && root.clientWidth) || window.innerWidth || 1024
      const viewportHeight = (root && root.clientHeight) || window.innerHeight || 768
      let panelRect = null
      if (panel !== null && panel.isConnected) {
        const rect = panel.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) panelRect = rect
      }
      const styleSource = panel !== null ? panel : root
      const computed = styleSource ? window.getComputedStyle(styleSource) : null
      const viewportVar = parsePx(
        computed ? computed.getPropertyValue('--dsh-conversation-viewport-height') : '',
        viewportHeight,
      )
      const composer = parsePx(
        computed ? computed.getPropertyValue('--dsh-composer-height') : '',
        COMPOSER_FALLBACK,
      )
      const placement = placementFor(panelRect, viewportWidth, viewportVar, composer)
      card.style.top = `${placement.top}px`
      card.style.right = `${placement.right}px`
      card.style.width = `${placement.width}px`
      card.style.maxHeight = `${placement.maxHeight}px`
    }

    // One row: the status dot plus the text. The marquee hook is attached to
    // the row and moves only text wider than the cell while the pointer is on
    // that row (touch pointers and fitting text stay still).
    function TodoItem({ todo, t }) {
      const textRef = React.useRef(null)
      const marquee = useHoverMarquee(textRef)
      const kind = statusKind(todo.status)
      const label = t(`status.${kind}`)
      return jsxs('li', {
        className: 'dtg-item',
        'data-status': todo.status,
        ...marquee,
        children: [
          jsx('span', {
            className: 'dtg-glyph',
            role: 'img',
            'aria-label': label,
            children: jsx(StateDot, { state: statusDot(todo.status) }),
          }, 'glyph'),
          jsx(MarqueeText, {
            ref: textRef,
            className: 'dtg-content',
            children: todo.content,
          }, 'content'),
        ],
      })
    }

    // The floating card. Defaults to expanded (the full list) so the panel is
    // readable at a glance; clicking the summary row folds it back to just the
    // 已完成 / 进行中 / 待处理 counts, mirroring the original todo dock's
    // toggle form.
    function TodoCard({ todos, t, sessionId }) {
      const [collapsed, setCollapsed] = React.useState(false)
      const cardRef = React.useRef(null)
      const useLayout = React.useLayoutEffect ?? React.useEffect

      useLayout(() => {
        const card = cardRef.current
        if (card === null || typeof window === 'undefined' || typeof document === 'undefined') return undefined
        let panel = null
        let resizeObserver = null

        const measure = () => { measureInto(card, panel) }

        const bind = (next) => {
          if (next === panel) return
          if (resizeObserver !== null) {
            resizeObserver.disconnect()
            resizeObserver = null
          }
          panel = next
          if (panel !== null && typeof ResizeObserver !== 'undefined') {
            resizeObserver = new ResizeObserver(() => { measure() })
            resizeObserver.observe(panel)
          }
          measure()
        }

        const reconcile = () => { bind(findPanel(sessionId)); measure() }

        reconcile()
        const onResize = () => { reconcile() }
        window.addEventListener('resize', onResize)

        const mutation = typeof MutationObserver !== 'undefined'
          ? new MutationObserver(() => {
            const current = findPanel(sessionId)
            if (current !== panel) reconcile()
          })
          : null
        if (mutation !== null) mutation.observe(document.body, { childList: true, subtree: true })

        return () => {
          window.removeEventListener('resize', onResize)
          if (mutation !== null) mutation.disconnect()
          if (resizeObserver !== null) resizeObserver.disconnect()
        }
      }, [sessionId])

      return jsxs('section', {
        ref: cardRef,
        className: 'dtg-card',
        'data-testid': 'todo-guard-panel',
        'aria-label': t('title'),
        children: [
          jsxs('button', {
            type: 'button',
            className: 'dtg-header',
            'aria-expanded': !collapsed,
            onClick: () => { setCollapsed(value => !value) },
            children: [
              jsx('span', { className: 'dtg-lead', 'aria-hidden': true, children: jsx(IconChecklistOutlineRegular, {}) }, 'lead'),
              jsx('span', { className: 'dtg-title', children: t('title') }, 'title'),
              jsx('span', { className: 'dtg-progress', children: progressLabel(todos, t) }, 'progress'),
              jsx('span', {
                className: 'dtg-chevron',
                'aria-hidden': true,
                children: jsx(collapsed ? IconChevronUpOutlineRegular : IconChevronDownOutlineRegular, {}),
              }, 'chevron'),
            ],
          }),
          collapsed
            ? null
            : jsx('ul', {
                className: 'dtg-list',
                children: todos.map((todo, index) => jsx(TodoItem, { todo, t }, `${index}\u0000${todo.content}`)),
              }),
        ],
      })
    }

    // Session-scoped dock adapter. It shadows the built-in dock so nothing is
    // drawn above the composer, reads the session's `todos` projection and
    // portals the floating card into a body-level host.
    const absentProjection = () => undefined

    function FloatingTodoDock(props) {
      const useProjection = typeof props?.useProjection === 'function' ? props.useProjection : absentProjection
      const todos = useProjection('todos')
      const sessionId = props?.sessionId
      const t = props?.t
      const [host, setHost] = React.useState(null)

      React.useEffect(() => {
        if (typeof document === 'undefined' || document.body === undefined || document.body === null) return undefined
        const el = document.createElement('div')
        el.className = 'dtg-portal-host'
        el.setAttribute('data-todo-guard-host', '')
        const syncVisibility = () => {
          const visible = isChatViewActive(sessionId) && !isSidebarOpen()
          if (el.hidden !== !visible) el.hidden = !visible
        }
        syncVisibility()
        document.body.append(el)
        setHost(el)
        const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(syncVisibility)
        if (observer !== null) {
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-sidebar-right-open'],
          })
        }
        return () => {
          if (observer !== null) observer.disconnect()
          el.remove()
        }
      }, [sessionId])

      if (host === null || !Array.isArray(todos) || todos.length === 0) return null
      return createPortal(jsx(TodoCard, { todos, t, sessionId }), host)
    }

    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined
        const existing = document.querySelector(`style[data-plugin-css="${CSS_ID}"]`)
        if (existing !== null) {
          existing.textContent = CSS
          return undefined
        }
        const style = document.createElement('style')
        style.dataset.pluginCss = CSS_ID
        style.textContent = CSS
        document.head.append(style)
        return () => { style.remove() }
      }, 'dsh-todo-guard: styles')

      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-todo-guard: dictionaries')

      // A lower priority shadows the built-in `conversation.input.dock` entry
      // with id `todo` (the red-box location above the composer); unloading
      // this plugin restores the built-in dock automatically.
      ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register(
        { name: DOCK_SLOT, id: 'todo', priority: -1, locale: NS },
        FloatingTodoDock,
      ))
    }

    return { name: 'dsh-todo-guard', apply, inject: ['slots', 'locale'] }
  },
})
