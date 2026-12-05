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
      const fromHook = typeof useProjection === 'function' ? useProjection('mission') : undefined
      const resolvedFace = missionFace
        ?? (sessionId && typeof sessions?.binding === 'function'
          ? sessions.binding(sessionId)?.session?.projections?.faceOf?.('mission')
          : null)
      const store = resolvedFace && typeof resolvedFace.subscribe === 'function' && typeof resolvedFace.getSnapshot === 'function'
        ? resolvedFace
        : NOOP_STORE
      const fromFace = React.useSyncExternalStore(
        React.useCallback(cb => store.subscribe(cb), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
        React.useCallback(() => store.getSnapshot(), [store]),
      )
      return fromHook !== undefined ? fromHook : fromFace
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
    ].join('\n')

    function injectStyles() {
      if (typeof document === 'undefined' || !document?.head || typeof document.createElement !== 'function') {
        return () => {}
      }
      const existing = typeof document.head.querySelector === 'function'
        ? document.head.querySelector(`style[${STYLE_ATTR}]`)
        : null
      if (existing) return () => {}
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
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '14px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      title: { fontSize: '13px', fontWeight: 600, margin: 0, color: 'var(--dsw-alias-label-primary)' },
      grid: { display: 'grid', gridTemplateColumns: '140px minmax(0, 1fr)', gap: '8px', alignItems: 'center' },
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
      dockHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', minWidth: 0 },
      dockMain: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: '1 1 200px' },
      dockTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', lineHeight: '18px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      dockActions: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, flexWrap: 'wrap' },
      dockBtn: { padding: '2px 8px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 },
      dockBtnAccent: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      dockToggle: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '22px', height: '22px', padding: 0, fontSize: '11px', lineHeight: '1', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flexShrink: 0 },
      dockMeta: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px', lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)' },
      dockPill: { padding: '1px 6px', lineHeight: '15px', whiteSpace: 'nowrap', flexShrink: 0 },
      dockError: { margin: 0, fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere', wordBreak: 'break-word', maxHeight: '46px', overflowY: 'auto' },
      dockDetails: { display: 'flex', flexDirection: 'column', gap: '5px', paddingTop: '6px', marginTop: '2px', borderTop: '1px solid var(--dsw-alias-border-l1)', maxHeight: '140px', overflowY: 'auto', fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      dockDetailText: { margin: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' },
      dockTaskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
      dockTaskItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 },
      dockTaskSubject: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-secondary)', border: '1px solid var(--dsw-alias-border-l1)' },
      pillActive: { background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent' },
      pillSuccess: { background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-state-success-primary)', borderColor: 'transparent' },
      pillWarn: { background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderColor: 'transparent' },
      pillError: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)' },
      boardWrap: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '14px', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      taskList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' },
      taskCard: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)' },
      headerBtn: { display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '3px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      dot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0 },
      sessionMark: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '16px', height: '16px' },
    }
