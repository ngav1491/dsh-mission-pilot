    const DICTS = Object.freeze({ en: DICT_EN, vi: DICT_VI })

    function interpolate(template, params) {
      if (!params) return template
      return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match)
    }

    function normalizeLocaleId(raw) {
      const tag = String(raw || 'en').toLowerCase()
      return tag === 'vi' || tag.startsWith('vi-') ? 'vi' : 'en'
    }

    function createLocalTranslator(localeId) {
      const dict = DICTS[normalizeLocaleId(localeId)] || DICT_EN
      return (key, params) => interpolate(dict[key] ?? DICT_EN[key] ?? key, params)
    }

    function readService(ctx, name) {
      if (!ctx) return undefined
      if (typeof ctx.get === 'function') {
        try {
          const value = ctx.get(name)
          if (value !== undefined) return value
        } catch { /* ignore */ }
      }
      try {
        return ctx[name]
      } catch {
        return undefined
      }
    }

    /**
     * Resolve a Mission API route against `document.baseURI` only when an explicit
     * `<base href>` element exists for a non-root subpath or when running from a
     * cross-origin Electron host, while keeping canonical `/api/mission-pilot/...`
     * on same-origin SPA routes (e.g. `/sessions/<id>`) and Node tests.
     */
    function resolveMissionApiUrl(route) {
      const normalized = typeof route === 'string' ? route : ''
      if (!normalized) return normalized
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        const rel = normalized.replace(/^\/+/, '')
        const hasBaseTag = typeof document.querySelector === 'function' && Boolean(document.querySelector('base[href]'))
        if (typeof URL === 'function') {
          try {
            const base = new URL(document.baseURI)
            const nonRootBase = Boolean(base.pathname && base.pathname !== '/' && base.pathname !== '/index.html')
            const differentOrigin = typeof location !== 'undefined'
              && typeof location?.origin === 'string'
              && base.origin !== location.origin
            if ((hasBaseTag && nonRootBase) || differentOrigin) {
              return new URL(rel, base).toString()
            }
          } catch { /* keep canonical root-relative route */ }
        } else if (hasBaseTag) {
          const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)(\/[^?#]*)?/i.exec(document.baseURI)
          if (match) {
            const origin = match[1]
            const pathname = match[2] || '/'
            if (pathname !== '/' && pathname !== '/index.html') {
              const dir = pathname.endsWith('/') ? pathname : pathname.slice(0, pathname.lastIndexOf('/') + 1)
              return `${origin}${dir}${rel}`
            }
          }
        }
      }
      return normalized
    }

    function activeLocaleOf(ctx) {
      const locale = readService(ctx, 'locale')
      const snap = typeof locale?.getSnapshot === 'function'
        ? locale.getSnapshot()
        : typeof locale?.getLocale === 'function'
          ? locale.getLocale()
          : null
      return snap?.active || 'en'
    }

    function translateFor(ctx, key, params) {
      const locale = readService(ctx, 'locale')
      if (typeof locale?.bind === 'function') {
        try {
          const bound = locale.bind(NS)
          const value = bound(key, params)
          if (value !== key || !(key in DICT_EN)) return value
        } catch { /* fall back to local dictionary */ }
      }
      return createLocalTranslator(activeLocaleOf(ctx))(key, params)
    }

    const NOOP_STORE = Object.freeze({
      subscribe: () => () => {},
      getSnapshot: () => undefined,
    })

    function useMissionT(ctx, propT) {
      const locale = readService(ctx, 'locale')
      const subscribe = React.useCallback(
        listener => (typeof locale?.subscribe === 'function' ? locale.subscribe(listener) : () => {}),
        [locale],
      )
      const getSnapshot = React.useCallback(() => {
        if (typeof locale?.getSnapshot === 'function') return locale.getSnapshot()
        if (typeof locale?.getLocale === 'function') return locale.getLocale()
        return null
      }, [locale])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const active = snapshot?.active || 'en'
      return React.useCallback((key, params) => {
        if (typeof propT === 'function') {
          const value = propT(key, params)
          if (value !== key || !(key in DICT_EN)) return value
        }
        if (typeof locale?.bind === 'function') {
          try {
            const value = locale.bind(NS)(key, params)
            if (value !== key || !(key in DICT_EN)) return value
          } catch { /* fall back to local dictionary */ }
        }
        return createLocalTranslator(active)(key, params)
      }, [propT, locale, active])
    }

    function useMissionProjection({ useProjection, missionFace, sessions, sessionId }) {
      // Snapshot-primary projection reading (Audit F-11): the face store's
      // `getSnapshot()` is the reliable primary path; `useProjection` hook
      // value and `faceOf` are fallbacks. `faceOf` may be absent on some
      // hosts — never throw, just fall through to the hook/snapshot.
      const fromHook = typeof useProjection === 'function' ? useProjection('mission') : undefined
      let resolvedFace = missionFace ?? null
      if (!resolvedFace && sessionId && typeof sessions?.binding === 'function') {
        try {
          const projections = sessions.binding(sessionId)?.session?.projections
          resolvedFace = typeof projections?.faceOf === 'function' ? projections.faceOf('mission') : null
        } catch { resolvedFace = null }
      }
      const store = resolvedFace && typeof resolvedFace.subscribe === 'function' && typeof resolvedFace.getSnapshot === 'function'
        ? resolvedFace
        : NOOP_STORE
      const fromFace = React.useSyncExternalStore(
        React.useCallback(cb => store.subscribe(cb), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
      )
      // Primary: live snapshot value from the face store — including an
      // explicit cleared (`null`) snapshot, which must win over stale
      // hook/list fallbacks. Only when NO live face store exists (absent
      // `faceOf`) does the hook value serve as fallback.
      if (store !== NOOP_STORE) return fromFace ?? null
      return fromHook
    }

    let fallbackPanelSeq = 0

    function sanitizeDomIdSegment(raw) {
      return String(raw ?? '').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '')
    }

    function usePanelId(prefix, sessionId) {
      const reactId = typeof React.useId === 'function' ? React.useId() : null
      const fallbackRef = React.useRef(null)
      if (fallbackRef.current === null) {
        fallbackPanelSeq += 1
        fallbackRef.current = `p${fallbackPanelSeq}`
      }
      const instancePart = sanitizeDomIdSegment(reactId) || fallbackRef.current
      const sessionPart = sessionId ? sanitizeDomIdSegment(sessionId) : ''
      return sessionPart ? `${prefix}-${sessionPart}-${instancePart}` : `${prefix}-${instancePart}`
    }

    const FOCUS_CSS = [
      '.mp-control:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-state-business-primary);',
      '  outline-offset: 2px;',
      '}',
      '.mp-sr-only {',
      '  position: absolute;',
      '  width: 1px;',
      '  height: 1px;',
      '  padding: 0;',
      '  margin: -1px;',
      '  overflow: hidden;',
      '  clip: rect(0, 0, 0, 0);',
      '  white-space: nowrap;',
      '  border: 0;',
      '}',
      '.mp-interactive-card {',
      '  transition: background-color 120ms ease, border-color 120ms ease;',
      '}',
      '@media (hover: hover) {',
      '  .mp-interactive-card:hover {',
      '    background: var(--dsw-alias-interactive-bg-hover);',
      '    border-color: var(--dsw-alias-border-l3);',
      '  }',
      '}',
      '.mp-interactive-card[data-highlighted="true"] {',
      '  border-color: var(--dsw-alias-state-business-primary);',
      '  background: var(--dsw-alias-state-business-tertiary);',
      '}',
      '.mp-interactive-card[data-selected="true"] {',
      '  border-color: var(--dsw-alias-state-business-primary);',
      '  box-shadow: inset 0 0 0 1px var(--dsw-alias-state-business-primary);',
      '}',
      '.mp-board-body {',
      '  container-type: inline-size;',
      '}',
      '.mp-drawer {',
      '  position: absolute;',
      '  inset: 0;',
      '  z-index: 6;',
      '  display: flex;',
      '  flex-direction: column;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  border-left: 1px solid var(--dsw-alias-border-l2);',
      '  min-width: 0;',
      '  min-height: 0;',
      '  overflow: hidden;',
      '}',
      '@container (min-width: 720px) {',
      '  .mp-drawer {',
      '    position: static;',
      '    flex: 0 0 min(420px, 44%);',
      '    max-width: 480px;',
      '    height: 100%;',
      '  }',
      '}',
      '.mp-markdown {',
      '  color: var(--dsw-alias-label-primary);',
      '  font-size: 13px;',
      '  line-height: 1.65;',
      '  overflow-wrap: anywhere;',
      '}',
      '.mp-tail-card {',
      '  margin-top: 8px;',
      '}',
      '.mp-kanban-board {',
      '  display: flex;',
      '  gap: 8px;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  padding-bottom: 4px;',
      '  overscroll-behavior-x: contain;',
      '  min-width: 0;',
      '}',
      '.mp-kanban-col {',
      '  flex: 0 0 212px;',
      '  min-width: 192px;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 8px;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-height: 88px;',
      '  max-height: 440px;',
      '}',
      '.mp-kanban-col-list {',
      '  list-style: none;',
      '  margin: 0;',
      '  padding: 0;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  overflow-y: auto;',
      '  overscroll-behavior: contain;',
      '  min-height: 0;',
      '  flex: 1 1 auto;',
      '}',
      '@container (min-width: 780px) {',
      '  .mp-kanban-board {',
      '    display: grid;',
      '    grid-template-columns: repeat(4, minmax(0, 1fr));',
      '    overflow-x: hidden;',
      '  }',
      '  .mp-kanban-col {',
      '    flex: initial;',
      '    min-width: 0;',
      '  }',
      '}',
      '.mp-progress-track {',
      '  display: flex;',
      '  width: 100%;',
      '  height: 5px;',
      '  border-radius: 999px;',
      '  overflow: hidden;',
      '  background: var(--dsw-alias-bg-layer-3);',
      '}',
      '.mp-progress-track-thin {',
      '  height: 3px;',
      '}',
      '.mp-stepper {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-wrap: wrap;',
      '}',
      '.mp-milestone-strip {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  overflow-x: auto;',
      '  padding-bottom: 2px;',
      '  min-width: 0;',
      '}',
      '.mp-dual-val-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));',
      '  gap: 6px;',
      '  min-width: 0;',
      '}',
      '@keyframes mp-dash-flow {',
      '  from { stroke-dashoffset: 28; }',
      '  to { stroke-dashoffset: 0; }',
      '}',
      '@keyframes mp-pulse-ring {',
      '  0%, 100% { stroke-opacity: 0.22; stroke-width: 1.5; opacity: 0.78; }',
      '  50% { stroke-opacity: 0.85; stroke-width: 2.8; opacity: 0.35; }',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .mp-topo-edge-flow, .mp-topo-halo-active, .mp-topo-halo-warn, .mp-topo-halo-error, .mp-gantt-bar-active {',
      '    animation: none !important;',
      '  }',
      '}',
      '.mp-cockpit-root {',
      '  position: relative;',
      '  isolation: isolate;',
      '  display: flex;',
      '  flex-direction: column;',
      '  flex: 1 1 auto;',
      '  width: 100%;',
      '  height: 100%;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  box-sizing: border-box;',
      '  overflow: hidden;',
      '  color: var(--dsw-alias-label-primary);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  font-size: 12px;',
      '}',
      '.mp-cockpit-header {',
      '  flex: 0 0 auto;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  padding: 12px 20px 10px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-header-top {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-header-bottom {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-title-block {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-title {',
      '  margin: 0;',
      '  font-size: 15px;',
      '  line-height: 22px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '  overflow-wrap: anywhere;',
      '}',
      '.mp-cockpit-actions {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  flex-wrap: wrap;',
      '  flex-shrink: 0;',
      '}',
      '.mp-cockpit-body-row {',
      '  position: relative;',
      '  display: flex;',
      '  flex: 1 1 auto;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  container-type: inline-size;',
      '}',
      '.mp-cockpit-scroll {',
      '  flex: 1 1 auto;',
      '  min-height: 0;',
      '  min-width: 0;',
      '  overflow-y: auto;',
      '  overflow-x: hidden;',
      '  overscroll-behavior: contain;',
      '  box-sizing: border-box;',
      '  padding: 16px 20px;',
      '}',
      '.mp-cockpit-stack {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 14px;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-grid {',
      '  display: grid;',
      '  grid-template-columns: minmax(0, 1fr);',
      '  gap: 14px;',
      '  min-width: 0;',
      '}',
      '@container (min-width: 980px) {',
      '  .mp-cockpit-grid {',
      '    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);',
      '    align-items: start;',
      '  }',
      '}',
      '.mp-cockpit-hud-wrap {',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  padding: 14px;',
      '  border-radius: 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel-head {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-cockpit-panel-title {',
      '  margin: 0;',
      '  font-size: 13px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.mp-cockpit-empty-card {',
      '  max-width: 560px;',
      '  margin: 48px auto 0;',
      '  padding: 24px;',
      '  border-radius: 12px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  text-align: center;',
      '  align-items: center;',
      '}',
      '.mp-cockpit-empty-title {',
      '  margin: 0;',
      '  font-size: 15px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.mp-topo-wrap, .mp-topology-wrap, .mp-topo-shell {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '  min-width: 0;',
      '}',
      '.mp-topo-header {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-topo-svg-scroll, .mp-topology-svg-wrap, .mp-topo-canvas-wrap {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.mp-topo-svg {',
      '  display: block;',
      '  width: 100%;',
      '  height: auto;',
      '}',
      '.mp-topo-edge-flow {',
      '  stroke-dasharray: 6 6;',
      '  animation: mp-dash-flow 1.1s linear infinite;',
      '}',
      '.mp-topo-halo-active {',
      '  animation: mp-pulse-ring 2.2s ease-in-out infinite;',
      '}',
      '.mp-topo-halo-warn {',
      '  animation: mp-pulse-ring 1.7s ease-in-out infinite;',
      '}',
      '.mp-topo-halo-error {',
      '  animation: mp-pulse-ring 1.15s ease-in-out infinite;',
      '}',
      '.mp-topo-node {',
      '  transition: opacity 120ms ease;',
      '}',
      '.mp-topo-node-clickable {',
      '  cursor: pointer;',
      '}',
      '.mp-topo-node-clickable:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-state-business-primary);',
      '  outline-offset: 2px;',
      '}',
      '@media (hover: hover) {',
      '  .mp-topo-node-clickable:hover > rect:nth-of-type(2) {',
      '    stroke: var(--dsw-alias-state-business-primary);',
      '  }',
      '}',
      '.mp-topo-feed {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 6px;',
      '  padding: 8px 10px;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  min-width: 0;',
      '}',
      '.mp-topo-feed-agents, .mp-topo-feed-events {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 4px;',
      '  min-width: 0;',
      '}',
      '.mp-topo-feed-agent, .mp-topo-feed-event {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 8px;',
      '  flex-wrap: wrap;',
      '  min-width: 0;',
      '}',
      '.mp-dag-wrap, .mp-dag-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-dag-legend {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 10px;',
      '  flex-wrap: wrap;',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-label-secondary);',
      '}',
      '.mp-dag-scroll {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '  overflow-y: hidden;',
      '  border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '}',
      '.mp-dag-edge {',
      '  transition: opacity 120ms ease, stroke-width 120ms ease;',
      '}',
      '.mp-dag-node {',
      '  cursor: pointer;',
      '  transition: opacity 120ms ease;',
      '}',
      '.mp-dag-node-rect {',
      '  transition: fill 120ms ease, stroke 120ms ease;',
      '}',
      '.mp-dag-node:focus-visible .mp-dag-node-rect {',
      '  stroke: var(--dsw-alias-state-business-primary);',
      '  stroke-width: 2;',
      '}',
      '@media (hover: hover) {',
      '  .mp-dag-node:hover .mp-dag-node-rect {',
      '    fill: var(--dsw-alias-interactive-bg-hover);',
      '  }',
      '  .mp-gantt-bar:not(:disabled):hover {',
      '    filter: brightness(1.06);',
      '  }',
      '}',
      '.mp-gantt-wrap, .mp-gantt-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-gantt-axis {',
      '  position: relative;',
      '  height: 20px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  font-size: 10px;',
      '  color: var(--dsw-alias-label-tertiary);',
      '  font-variant-numeric: tabular-nums;',
      '}',
      '.mp-gantt-lane {',
      '  display: grid;',
      '  grid-template-columns: 110px minmax(0, 1fr);',
      '  align-items: center;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-gantt-track {',
      '  position: relative;',
      '  height: 24px;',
      '  border-radius: 6px;',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  overflow: hidden;',
      '}',
      '.mp-gantt-bar {',
      '  position: absolute;',
      '  top: 2px;',
      '  bottom: 2px;',
      '  border-radius: 4px;',
      '  padding: 0 6px;',
      '  font-size: 10px;',
      '  line-height: 18px;',
      '  white-space: nowrap;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  cursor: pointer;',
      '  transition: width 250ms linear, filter 120ms ease;',
      '}',
      '.mp-gantt-bar-live {',
      '  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3);',
      '}',
      '.mp-gantt-bar-active {',
      '  animation: mp-pulse-ring 2.2s ease-in-out infinite;',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .mp-gantt-bar { transition: none; }',
      '}',
      '.mp-kpi-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(215px, 1fr));',
      '  gap: 10px;',
      '  min-width: 0;',
      '}',
      '.mp-kpi-card {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  padding: 12px 14px;',
      '  border-radius: 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-2);',
      '  min-width: 0;',
      '  transition: border-color 120ms ease;',
      '}',
      '.mp-kpi-title {',
      '  margin: 0;',
      '  font-size: 11px;',
      '  font-weight: 600;',
      '  color: var(--dsw-alias-label-secondary);',
      '  text-transform: uppercase;',
      '  letter-spacing: 0.03em;',
      '}',
      '.mp-quality-grid {',
      '  display: grid;',
      '  grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));',
      '  gap: 12px;',
      '  min-width: 0;',
      '}',
      '.mp-matrix-wrap, .mp-matrix-table-wrap {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '  overflow-x: auto;',
      '}',
      '.mp-matrix-table {',
      '  width: 100%;',
      '  border-collapse: collapse;',
      '  font-size: 11px;',
      '}',
      '.mp-matrix-table th, .mp-matrix-table td {',
      '  padding: 6px 8px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1);',
      '  text-align: left;',
      '}',
      '.mp-matrix-row {',
      '  transition: border-color 120ms ease, background-color 120ms ease;',
      '}',
      '.mp-matrix-cell {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  min-width: 52px;',
      '  padding: 2px 6px;',
      '  border-radius: 999px;',
      '  font-size: 10px;',
      '  font-weight: 600;',
      '  border: 1px solid var(--dsw-alias-border-l1);',
      '  background: var(--dsw-alias-bg-layer-1);',
      '  color: var(--dsw-alias-label-secondary);',
      '  cursor: pointer;',
      '  transition: background-color 120ms ease, border-color 120ms ease;',
      '}',
      '@media (hover: hover) {',
      '  .mp-kpi-card:hover { border-color: var(--dsw-alias-border-l2); }',
      '  .mp-matrix-row:hover { border-color: var(--dsw-alias-border-l3); }',
      '  .mp-matrix-cell:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '}',
      '.mp-chart-wrap, .mp-chart-panel {',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 8px;',
      '  min-width: 0;',
      '}',
      '.mp-chart-scroll {',
      '  width: 100%;',
      '  overflow-x: auto;',
      '}',
      '.mp-chart-svg {',
      '  width: 100%;',
      '  height: auto;',
      '  display: block;',
      '}',
    ].join('\n')

    function injectStyles() {
      if (typeof document === 'undefined' || !document?.head || typeof document.createElement !== 'function') {
        return () => {}
      }
      const existing = typeof document.head.querySelector === 'function'
        ? document.head.querySelector(`style[${STYLE_ATTR}]`)
        : null
      if (existing) {
        existing.textContent = FOCUS_CSS
        return () => {}
      }
      const style = document.createElement('style')
      style.setAttribute(STYLE_ATTR, '1')
      style.textContent = FOCUS_CSS
      document.head.appendChild(style)
      return () => {
        try {
          if (typeof style.remove === 'function') style.remove()
          else if (style.parentNode && typeof style.parentNode.removeChild === 'function') {
            style.parentNode.removeChild(style)
          }
        } catch { /* late unload */ }
      }
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '760px', color: 'var(--dsw-alias-label-primary)' },
      wrapCompact: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0, color: 'var(--dsw-alias-label-primary)' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '14px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      title: { fontSize: '13px', fontWeight: 600, margin: 0, color: 'var(--dsw-alias-label-primary)' },
      grid: { display: 'grid', gridTemplateColumns: '140px minmax(0, 1fr)', gap: '8px', alignItems: 'center' },
      gridCompact: { display: 'grid', gridTemplateColumns: '112px minmax(0, 1fr)', gap: '6px', alignItems: 'center' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      select: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      actions: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      button: { padding: '6px 14px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      buttonPrimary: { background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-primary-foreground)', borderColor: 'transparent' },
      buttonCompact: { padding: '3px 8px', fontSize: '11px', borderRadius: '5px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      disclosure: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: '4px 0', background: 'transparent', border: 'none', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', fontWeight: 600, cursor: 'pointer', textAlign: 'left' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', margin: 0 },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px', margin: 0 },
      warnNotice: { color: 'var(--dsw-alias-state-warn-label)', background: 'var(--dsw-alias-state-warn-tertiary)', padding: '8px 10px', borderRadius: '6px', fontSize: '12px', margin: 0 },
      envAlertWarn: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', fontSize: '12px' },
      envAlertError: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
      conflictNotice: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-bg-layer-2)' },
      stickyBar: { position: 'sticky', top: '0px', zIndex: 2, display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      dock: {
        boxSizing: 'border-box',
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        width: 'calc(100% - var(--dsh-composer-side-clearance, 16px) * 2 - var(--dsh-composer-dock-inset, 8px) * 4)',
        maxWidth: 'calc(var(--dsh-composer-card-max-width, 780px) - var(--dsh-composer-dock-inset, 8px) * 4)',
        maxHeight: 'min(42vh, 280px)',
        overflow: 'hidden',
        margin: '0 auto',
        padding: '6px 10px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-specific-menu)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '18px',
      },
      dockHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', minWidth: 0, flexShrink: 0 },
      dockMain: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 200px' },
      dockTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', lineHeight: '18px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      dockActions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, flexWrap: 'wrap' },
      dockBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 },
      dockBtnAccent: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      dockToggle: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, fontSize: '11px', lineHeight: '1', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flexShrink: 0 },
      dockMeta: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flexShrink: 0, fontSize: '11px', lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)' },
      dockPill: { padding: '1px 6px', lineHeight: '15px', whiteSpace: 'nowrap', flexShrink: 0 },
      dockError: { margin: 0, flexShrink: 0, fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere', wordBreak: 'break-word', maxHeight: '46px', overflowY: 'auto' },
      dockDetails: { display: 'flex', flexDirection: 'column', flex: '0 1 auto', minHeight: 0, gap: '5px', paddingTop: '6px', marginTop: '2px', borderTop: '1px solid var(--dsw-alias-border-l1)', maxHeight: '140px', overflowY: 'auto', overscrollBehavior: 'contain', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      dockDetailText: { margin: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      dockTaskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
      dockTaskItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 },
      dockTaskSubject: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', border: '1px solid var(--dsw-alias-border-l1)' },
      pillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      pillSuccess: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      pillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      pillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      boardShell: { position: 'relative', display: 'flex', flexDirection: 'column', flex: '1 1 auto', height: '100%', minHeight: 0, minWidth: 0, boxSizing: 'border-box', overflow: 'hidden', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      boardHeader: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)', minWidth: 0 },
      boardBodyRow: { position: 'relative', display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0, overflow: 'hidden' },
      boardScroll: { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', boxSizing: 'border-box', padding: '12px 14px 20px' },
      boardInner: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 },
      boardWrap: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', height: '100%', minHeight: 0, minWidth: 0, boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', gap: '12px', padding: '14px', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      segmented: { display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '2px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', flexShrink: 0 },
      segBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '5px', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', whiteSpace: 'nowrap' },
      segBtnActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)' },
      searchInput: { flex: '1 1 140px', minWidth: '120px', boxSizing: 'border-box', padding: '4px 8px', fontSize: '11px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      taskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' },
      taskCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
      taskCardInteractive: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0, cursor: 'pointer' },
      drawerHeader: { flex: '0 0 auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
      drawerScroll: { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', boxSizing: 'border-box', padding: '12px 14px 20px' },
      chipBtn: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l2)', cursor: 'pointer' },
      codeChip: { display: 'inline-flex', alignItems: 'center', padding: '1px 6px', borderRadius: '5px', fontSize: '11px', lineHeight: '16px', fontFamily: 'monospace', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l1)', overflowWrap: 'anywhere' },
      headerBtn: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      dot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0 },
      sessionMark: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px' },
      tailCard: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', minWidth: 0 },
      tailHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      tailSection: { display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '6px', borderTop: '1px solid var(--dsw-alias-border-l1)' },
      tailHeading: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      tailList: { margin: 0, paddingLeft: '16px', display: 'flex', flexDirection: 'column', gap: '4px' },
      tailItem: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '4px 0' },
      tailPre: { margin: 0, padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '11px', lineHeight: '16px', fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '340px', overflowY: 'auto' },
      kanbanColHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', paddingBottom: '4px', borderBottom: '1px solid var(--dsw-alias-border-l1)', flexShrink: 0 },
      kanbanCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '8px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0, cursor: 'pointer' },
      kanbanEmpty: { margin: 0, padding: '10px 4px', textAlign: 'center', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      progressSegDone: { background: 'var(--dsw-alias-state-success-primary)', height: '100%', transition: 'width 160ms ease' },
      progressSegRunning: { background: 'var(--dsw-alias-state-business-primary)', height: '100%', transition: 'width 160ms ease' },
      progressSegProblem: { background: 'var(--dsw-alias-state-error-primary)', height: '100%', transition: 'width 160ms ease' },
      stepPill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-tertiary)', border: '1px solid var(--dsw-alias-border-l1)' },
      stepPillDone: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      stepPillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)' },
      stepPillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      stepPillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      stepConnector: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '10px', userSelect: 'none' },
      milestoneChip: { display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '2px 8px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', flexShrink: 0, cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
      milestoneChipActive: { borderColor: 'var(--dsw-alias-state-business-primary)', background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)' },
      dualValCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '7px 9px', borderRadius: '7px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', minWidth: 0 },
    }
