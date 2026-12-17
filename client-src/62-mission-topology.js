    const TOPO_WIDTH = 964
    const TOPO_CONTENT_TOP = 44
    const TOPO_COL1_X = 20
    const TOPO_COL1_W = 188
    const TOPO_COL_GAP_12 = 54
    const TOPO_COL2_X = TOPO_COL1_X + TOPO_COL1_W + TOPO_COL_GAP_12
    const TOPO_COL2_W = 244
    const TOPO_COL_GAP_23 = 54
    const TOPO_COL3_W = 166
    const TOPO_COL_GAP_34 = 50
    const TOPO_COL4_W = 164
    const TOPO_PAD_RIGHT = 24
    const TOPO_POOL_PAD_X = 14
    const TOPO_POOL_PAD_Y = 14
    const TOPO_POOL_GAP_X = 12
    const TOPO_POOL_GAP_Y = 10
    const TOPO_AGENT_H = 62
    const TOPO_AGENT_GAP = 12
    const TOPO_HUB_H = 124
    const TOPO_VAL_H = 74
    const TOPO_VAL_GAP = 24
    const TOPO_RECENT_EVENT_PULSE_MS = 15_000
    const TOPO_MAX_EXEC_NODES = 6
    const TOPO_SINGLE_COL_LIMIT = 8
    const TOPO_WRAPUP_RING_R = 9
    const TOPO_WRAPUP_RING_C = 2 * Math.PI * TOPO_WRAPUP_RING_R

    const FLOW_ZOOM_MIN = 0.25
    const FLOW_ZOOM_MAX = 2.5
    const FLOW_ZOOM_STEP = 0.15
    const FLOW_FIT_MAX_SCALE = 1.2

    function clampFlowZoom(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return 1
      return Math.round(Math.min(FLOW_ZOOM_MAX, Math.max(FLOW_ZOOM_MIN, n)) * 1000) / 1000
    }

    function computeFlowFitScale(contentWidth, contentHeight, viewportWidth, viewportHeight, options = null) {
      const cw = Number(contentWidth)
      const ch = Number(contentHeight)
      if (!Number.isFinite(cw) || cw <= 0 || !Number.isFinite(ch) || ch <= 0) return 1
      const padX = Number.isFinite(Number(options?.paddingX)) ? Number(options.paddingX) : 20
      const padY = Number.isFinite(Number(options?.paddingY)) ? Number(options.paddingY) : 20
      const maxFitScale = Number.isFinite(Number(options?.maxFitScale)) && Number(options.maxFitScale) > 0
        ? Math.min(FLOW_ZOOM_MAX, Number(options.maxFitScale))
        : FLOW_FIT_MAX_SCALE
      const minScale = Number.isFinite(Number(options?.minScale)) && Number(options.minScale) > 0
        ? Math.max(FLOW_ZOOM_MIN, Number(options.minScale))
        : FLOW_ZOOM_MIN
      const vw = Number(viewportWidth)
      const vh = Number(viewportHeight)
      const scaleX = Number.isFinite(vw) && vw > 0
        ? Math.max(120, vw - padX) / cw
        : maxFitScale
      const scaleY = Number.isFinite(vh) && vh > 0
        ? Math.max(120, vh - padY) / ch
        : maxFitScale
      const raw = Math.min(scaleX, scaleY, maxFitScale)
      return clampFlowZoom(Math.max(minScale, raw))
    }

    function FlowViewport({
      contentWidth,
      contentHeight,
      ariaLabel,
      dataAttr = 'flow',
      extraControls = null,
      defaultExpanded = false,
      renderContent = null,
      children,
      t,
    }) {
      const viewportRef = React.useRef(null)
      const panRef = React.useRef({ active: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0 })
      const scaleRef = React.useRef(1)
      const [zoomMode, setZoomMode] = React.useState('fit')
      const [manualZoom, setManualZoom] = React.useState(1)
      const [expanded, setExpanded] = React.useState(Boolean(defaultExpanded))
      const [isPanning, setIsPanning] = React.useState(false)
      const [measuredSize, setMeasuredSize] = React.useState({ width: 0, height: 0 })

      React.useEffect(() => {
        const el = viewportRef.current
        if (!el) return undefined
        const measure = () => {
          const nextW = Math.round(Number(el.clientWidth) || 0)
          const nextH = Math.round(Number(el.clientHeight) || 0)
          if (nextW <= 0 && nextH <= 0) return
          setMeasuredSize(prev => (
            Math.abs(prev.width - nextW) < 2 && Math.abs(prev.height - nextH) < 2
              ? prev
              : { width: nextW, height: nextH }
          ))
        }
        measure()
        let observer = null
        if (typeof ResizeObserver === 'function') {
          try {
            observer = new ResizeObserver(measure)
            observer.observe(el)
          } catch {
            observer = null
          }
        }
        const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        if (hasWin) window.addEventListener('resize', measure)
        const handleNativeWheel = event => {
          if (!event || (!event.ctrlKey && !event.metaKey)) return
          event.preventDefault?.()
          const delta = (event.deltaY ?? 0) < 0 ? 0.12 : -0.12
          const next = clampFlowZoom((scaleRef.current || 1) + delta)
          setZoomMode('manual')
          setManualZoom(next)
        }
        const hasElListen = typeof el.addEventListener === 'function'
        if (hasElListen) el.addEventListener('wheel', handleNativeWheel, { passive: false })
        return () => {
          try { observer?.disconnect?.() } catch { /* ignore */ }
          if (hasWin) window.removeEventListener('resize', measure)
          if (hasElListen) el.removeEventListener('wheel', handleNativeWheel)
        }
      }, [expanded])

      React.useEffect(() => {
        if (!isPanning) return undefined
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const handleMove = event => {
          const pan = panRef.current
          const el = viewportRef.current
          if (!pan.active || !el) return
          const dx = (event?.clientX ?? pan.startX) - pan.startX
          const dy = (event?.clientY ?? pan.startY) - pan.startY
          el.scrollLeft = Math.max(0, pan.scrollLeft - dx)
          el.scrollTop = Math.max(0, pan.scrollTop - dy)
        }
        const handleUp = () => {
          panRef.current.active = false
          setIsPanning(false)
        }
        window.addEventListener('mousemove', handleMove)
        window.addEventListener('mouseup', handleUp)
        window.addEventListener('blur', handleUp)
        return () => {
          window.removeEventListener('mousemove', handleMove)
          window.removeEventListener('mouseup', handleUp)
          window.removeEventListener('blur', handleUp)
        }
      }, [isPanning])

      const effectiveViewportW = measuredSize.width > 0 ? measuredSize.width : 980
      const effectiveViewportH = measuredSize.height > 0 ? measuredSize.height : (expanded ? 760 : 500)
      const fitScale = computeFlowFitScale(contentWidth, contentHeight, effectiveViewportW, effectiveViewportH, {
        maxFitScale: expanded ? 1.35 : FLOW_FIT_MAX_SCALE,
      })
      const scale = zoomMode === 'fit' ? fitScale : clampFlowZoom(manualZoom)
      scaleRef.current = scale
      const zoomPct = Math.round(scale * 100)
      const scaledWidth = Math.max(1, Math.round(contentWidth * scale))
      const scaledHeight = Math.max(1, Math.round(contentHeight * scale))
      const isPannable = scaledWidth > (effectiveViewportW - 18) || scaledHeight > (effectiveViewportH - 18)

      const stepZoom = delta => {
        const snapped = Math.round((scale + delta) * 20) / 20
        setZoomMode('manual')
        setManualZoom(clampFlowZoom(snapped))
      }

      const handleFit = () => {
        setZoomMode('fit')
        const el = viewportRef.current
        if (el) {
          el.scrollLeft = 0
          el.scrollTop = 0
        }
      }

      const handleReset100 = () => {
        setZoomMode('manual')
        setManualZoom(1)
      }

      const handleMouseDown = event => {
        if (!event || event.button !== 0) return
        if (event.target?.closest?.('[role="button"], button, a, input, select, textarea')) return
        const el = viewportRef.current
        if (!el) return
        const canScroll = isPannable
          || el.scrollWidth > el.clientWidth + 2
          || el.scrollHeight > el.clientHeight + 2
        if (!canScroll) return
        panRef.current = {
          active: true,
          startX: event.clientX ?? 0,
          startY: event.clientY ?? 0,
          scrollLeft: el.scrollLeft ?? 0,
          scrollTop: el.scrollTop ?? 0,
        }
        setIsPanning(true)
      }

      const handleKeyDown = event => {
        if (!event || event.target?.closest?.('input, textarea, select')) return
        if (event.key === '+' || event.key === '=') {
          event.preventDefault?.()
          stepZoom(FLOW_ZOOM_STEP)
        } else if (event.key === '-' || event.key === '_') {
          event.preventDefault?.()
          stepZoom(-FLOW_ZOOM_STEP)
        } else if (event.key === '0') {
          event.preventDefault?.()
          handleFit()
        }
      }

      const readoutText = zoomMode === 'fit'
        ? topoT(t, 'cockpit.flow.zoomFitValue', { pct: zoomPct }, 'Fit · {pct}%')
        : `${zoomPct}%`

      return h('div', {
        className: 'mp-flow-shell',
        'data-mission-flow-shell': dataAttr,
      },
        h('div', {
          className: 'mp-flow-toolbar',
          role: 'toolbar',
          'aria-label': topoT(t, 'cockpit.flow.zoomControlsAria', null, 'Flow zoom and viewport controls'),
          'data-mission-flow-zoom-controls': dataAttr,
        },
          h('div', { className: 'mp-flow-toolbar-group' },
            extraControls || null,
            h('span', { className: 'mp-flow-hint' },
              topoT(t, 'cockpit.flow.panHint', null, 'Drag to pan · Ctrl+scroll to zoom'))),
          h('div', { className: 'mp-flow-toolbar-group' },
            h('div', { className: 'mp-flow-zoom-group' },
              h('button', {
                type: 'button',
                className: 'mp-control mp-flow-zoom-btn',
                disabled: scale <= FLOW_ZOOM_MIN + 0.001,
                title: topoT(t, 'cockpit.flow.zoomOut', null, 'Zoom out'),
                'aria-label': topoT(t, 'cockpit.flow.zoomOut', null, 'Zoom out'),
                'data-mission-flow-zoom-out': dataAttr,
                onClick: () => stepZoom(-FLOW_ZOOM_STEP),
              }, '−'),
              h('span', {
                className: 'mp-flow-zoom-readout',
                role: 'status',
                'data-mission-flow-zoom-value': String(zoomPct),
                'data-mission-flow-zoom-mode': zoomMode,
              }, readoutText),
              h('button', {
                type: 'button',
                className: 'mp-control mp-flow-zoom-btn',
                disabled: scale >= FLOW_ZOOM_MAX - 0.001,
                title: topoT(t, 'cockpit.flow.zoomIn', null, 'Zoom in'),
                'aria-label': topoT(t, 'cockpit.flow.zoomIn', null, 'Zoom in'),
                'data-mission-flow-zoom-in': dataAttr,
                onClick: () => stepZoom(FLOW_ZOOM_STEP),
              }, '+'),
              h('button', {
                type: 'button',
                className: 'mp-control mp-flow-zoom-btn',
                'aria-pressed': zoomMode === 'fit',
                title: topoT(t, 'cockpit.flow.zoomFitTitle', null, 'Auto-fit entire diagram to viewport'),
                'data-mission-flow-zoom-fit': dataAttr,
                onClick: handleFit,
              }, topoT(t, 'cockpit.flow.zoomFit', null, 'Fit')),
              h('button', {
                type: 'button',
                className: 'mp-control mp-flow-zoom-btn',
                'aria-pressed': zoomMode === 'manual' && zoomPct === 100,
                title: topoT(t, 'cockpit.flow.zoomResetTitle', null, 'Reset zoom to 100% actual size'),
                'data-mission-flow-zoom-reset': dataAttr,
                onClick: handleReset100,
              }, topoT(t, 'cockpit.flow.zoomReset', null, '100%'))),
            h('button', {
              type: 'button',
              className: 'mp-control mp-flow-zoom-btn',
              style: {
                border: '1px solid var(--dsw-alias-border-l2)',
                background: expanded ? 'var(--dsw-alias-state-business-tertiary)' : 'var(--dsw-alias-bg-layer-2)',
                color: expanded ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-secondary)',
                height: '26px',
                padding: '0 8px',
              },
              'aria-pressed': expanded,
              title: topoT(t, 'cockpit.flow.expandTitle', null, 'Toggle taller diagram viewport'),
              'data-mission-flow-expand': dataAttr,
              onClick: () => setExpanded(cur => !cur),
            }, expanded
              ? topoT(t, 'cockpit.flow.collapse', null, 'Compact view')
              : topoT(t, 'cockpit.flow.expand', null, 'Expand')))),
        h('div', {
          ref: viewportRef,
          className: 'mp-flow-viewport',
          tabIndex: 0,
          role: 'region',
          'aria-label': ariaLabel || undefined,
          'data-mission-flow-viewport': dataAttr,
          'data-expanded': expanded ? 'true' : 'false',
          'data-pannable': isPannable ? 'true' : 'false',
          'data-panning': isPanning ? 'true' : 'false',
          onMouseDown: handleMouseDown,
          onKeyDown: handleKeyDown,
        },
          h('div', {
            className: 'mp-flow-stage',
            'data-mission-flow-stage': dataAttr,
          },
            typeof renderContent === 'function'
              ? renderContent({ scale, zoomPct, scaledWidth, scaledHeight, zoomMode, expanded })
              : (typeof children === 'function'
                ? children({ scale, zoomPct, scaledWidth, scaledHeight, zoomMode, expanded })
                : children))))
    }

    const TOPO_ADVISOR_ROLES = new Set(['planning_advisor', 'plan_advisor', 'advise', 'planning_critic'])
    const TOPO_PLANNING_SCOUTS = Object.freeze([
      Object.freeze({ role: 'codebase_scout', titleKey: 'cockpit.topology.scoutCodebase', fallback: 'Codebase Scout' }),
      Object.freeze({ role: 'web_researcher', titleKey: 'cockpit.topology.scoutWeb', fallback: 'Web Researcher' }),
      Object.freeze({ role: 'capability_curator', titleKey: 'cockpit.topology.scoutCapabilities', fallback: 'Capability Curator' }),
    ])

    function topoT(t, key, params, fallback) {
      if (typeof t === 'function') {
        const value = t(key, params)
        if (typeof value === 'string' && value && value !== key) return value
      }
      return interpolate(fallback, params)
    }

    function clipTopoText(raw, maxLen) {
      const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return ''
      if (text.length <= maxLen) return text
      return `${text.slice(0, Math.max(1, maxLen - 1))}…`
    }

    function formatTopoBranch(rawBranch, maxLen = 22) {
      const text = String(rawBranch ?? '').trim()
      if (!text) return ''
      if (text.length <= maxLen) return text
      const parts = text.split('/').filter(Boolean)
      if (parts.length >= 2) {
        const tail = parts[parts.length - 1]
        const head = parts[0]
        const compact = `${head}/…/${tail}`
        if (compact.length <= maxLen) return compact
        return clipTopoText(`…/${tail}`, maxLen)
      }
      return clipTopoText(text, maxLen)
    }

    function formatTopoModel(route) {
      if (!route) return null
      if (typeof route === 'string') return clipTopoText(route, 24) || null
      if (typeof route === 'object') {
        const model = String(route.model ?? '').trim()
        const provider = String(route.provider ?? '').trim()
        if (model) return clipTopoText(model, 24)
        if (provider) return clipTopoText(provider, 24)
      }
      return null
    }

    function formatTopoToolBadge(currentTool) {
      const name = typeof currentTool === 'string'
        ? currentTool.trim()
        : (typeof currentTool?.name === 'string' ? currentTool.name.trim() : '')
      if (!name) return null
      const lower = name.toLowerCase()
      let icon = '⚙️'
      if (lower === 'bash' || lower === 'pwsh' || lower.includes('shell') || lower.includes('bash') || lower.includes('pwsh')) {
        icon = '💻'
      } else if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('apply')) {
        icon = '🛠️'
      } else if (lower.includes('read') || lower.includes('grep') || lower.includes('glob') || lower.includes('find') || lower.includes('search') || lower === 'ls' || lower === 'view') {
        icon = '🔍'
      } else if (lower.includes('web') || lower.includes('fetch') || lower.includes('http')) {
        icon = '🌐'
      } else if (lower === 'structured_output') {
        icon = '📋'
      }
      return `${icon} ${clipTopoText(name, 14)}`
    }

    function computeTopoWrapUp(job, mission, nowMs) {
      if (!job || typeof job !== 'object') return { progress: null, remainingMs: null }
      const state = job.state || 'running'
      if (state !== 'running') return { progress: null, remainingMs: null }
      const deadlineMs = Number(job.deadlineMs)
      const startedAt = Number(job.startedAt)
      if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || !Number.isFinite(startedAt) || startedAt <= 0) {
        return { progress: null, remainingMs: null }
      }
      const deadlineAt = startedAt + deadlineMs
      const remainingMs = Math.max(0, deadlineAt - nowMs)
      const defaultLead = Number(DEFAULTS?.workerSoftWrapUpLeadMs) || 240_000
      const rawLead = Number(mission?.workerSoftWrapUpLeadMs)
      const configuredLead = Number.isFinite(rawLead) && rawLead > 0 ? rawLead : defaultLead
      const windowMs = deadlineMs > configuredLead
        ? configuredLead
        : Math.max(30_000, Math.round(deadlineMs * 0.35))
      if (remainingMs > windowMs) {
        return { progress: null, remainingMs }
      }
      const elapsedInWindow = Math.max(0, windowMs - remainingMs)
      const progress = Math.min(1, Math.max(0.02, Math.round((elapsedInWindow / windowMs) * 1000) / 1000))
      return { progress, remainingMs }
    }

    function deriveJobHealth(job, wrapUpProgress, hasWrapUpEvent = false) {
      if (!job || typeof job !== 'object') return 'idle'
      const state = String(job.state || 'running')
      if (job.stallState === 'stalled' || state === 'stalled') return 'stalled'
      if (state === 'failed' || state === 'error' || state === 'timeout') return 'error'
      if (job.stallState === 'warning' || state === 'stopping-unconfirmed' || state === 'stopping' || state === 'retrying' || state === 'blocked') {
        return 'warn'
      }
      if (state === 'running') {
        if (wrapUpProgress !== null || hasWrapUpEvent) return 'wrapup'
        return 'active'
      }
      if (state === 'completed' || state === 'settled') return 'done'
      return 'idle'
    }

    function deriveVerdictHealth(verdict) {
      if (verdict === 'PASS' || verdict === 'PASS_WITH_NOTES' || verdict === 'APPROVE' || verdict === 'APPROVE_WITH_NOTES') {
        return 'done'
      }
      if (verdict === 'RETRY' || verdict === 'REVISE') return 'warn'
      if (verdict === 'ERROR' || verdict === 'FAIL') return 'error'
      return 'idle'
    }

    function deriveTaskHealth(task) {
      if (!task || typeof task !== 'object') return 'idle'
      if (task.status === 'in_progress') return 'active'
      if (task.status === 'failed' || task.integrationStatus === 'failed' || task.integrationStatus === 'out_of_scope') return 'error'
      if (task.status === 'blocked' || task.integrationStatus === 'conflict') return 'warn'
      if (task.status === 'completed') return 'done'
      return 'idle'
    }

    function healthToTone(health) {
      if (health === 'stalled' || health === 'error') return 'error'
      if (health === 'wrapup' || health === 'warn') return 'warn'
      if (health === 'active') return 'active'
      if (health === 'done') return 'done'
      return 'idle'
    }

    function topoToneColors(tone) {
      if (tone === 'error') {
        return {
          stroke: 'var(--dsw-alias-state-error-primary)',
          fill: 'var(--dsw-alias-state-error-primary)',
          fillOpacity: 0.1,
          pillBg: 'var(--dsw-alias-state-error-primary)',
          pillBgOpacity: 0.14,
          pillText: 'var(--dsw-alias-state-error-primary)',
          dot: 'var(--dsw-alias-state-error-primary)',
        }
      }
      if (tone === 'warn') {
        return {
          stroke: 'var(--dsw-alias-state-warn-label)',
          fill: 'var(--dsw-alias-state-warn-tertiary)',
          fillOpacity: 0.65,
          pillBg: 'var(--dsw-alias-state-warn-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-warn-label)',
          dot: 'var(--dsw-alias-state-warn-label)',
        }
      }
      if (tone === 'active') {
        return {
          stroke: 'var(--dsw-alias-state-business-primary)',
          fill: 'var(--dsw-alias-state-business-tertiary)',
          fillOpacity: 0.45,
          pillBg: 'var(--dsw-alias-state-business-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-business-primary)',
          dot: 'var(--dsw-alias-state-business-primary)',
        }
      }
      if (tone === 'done') {
        return {
          stroke: 'var(--dsw-alias-state-success-primary)',
          fill: 'var(--dsw-alias-state-success-tertiary)',
          fillOpacity: 0.4,
          pillBg: 'var(--dsw-alias-state-success-tertiary)',
          pillBgOpacity: 1,
          pillText: 'var(--dsw-alias-state-success-primary)',
          dot: 'var(--dsw-alias-state-success-primary)',
        }
      }
      return {
        stroke: 'var(--dsw-alias-border-l2)',
        fill: 'var(--dsw-alias-bg-layer-2)',
        fillOpacity: 1,
        pillBg: 'var(--dsw-alias-bg-layer-3)',
        pillBgOpacity: 1,
        pillText: 'var(--dsw-alias-label-secondary)',
        dot: 'var(--dsw-alias-label-tertiary)',
      }
    }

    function topoCubicHorizontalPath(x1, y1, x2, y2) {
      const dx = Math.max(24, Math.round(Math.abs(x2 - x1) * 0.5))
      return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
    }

    function topoVerticalPath(x1, y1, x2, y2) {
      return `M ${x1} ${y1} L ${x2} ${y2}`
    }

    function topoReturnBusPath(fromX, fromY, toX, toY, channelY) {
      const r = 12
      const yMid = Math.max(channelY, fromY + 18, toY + 18)
      return [
        `M ${fromX} ${fromY}`,
        `L ${fromX} ${yMid - r}`,
        `Q ${fromX} ${yMid}, ${fromX - r} ${yMid}`,
        `L ${toX + r} ${yMid}`,
        `Q ${toX} ${yMid}, ${toX} ${yMid - r}`,
        `L ${toX} ${toY}`,
      ].join(' ')
    }

    function normalizeRecentEvents(liveActivity) {
      const raw = Array.isArray(liveActivity?.recentEvents) ? liveActivity.recentEvents : []
      return raw
        .filter(item => item && typeof item === 'object')
        .map((item, idx) => ({
          id: item.id || `evt-${idx}-${item.at ?? 0}`,
          at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0,
          kind: String(item.kind || 'event'),
          from: item.from ? String(item.from) : null,
          to: item.to ? String(item.to) : null,
          label: typeof item.label === 'string' ? item.label : '',
          status: item.status ? String(item.status) : null,
          taskId: item.taskId ? String(item.taskId) : null,
          milestoneId: item.milestoneId ? String(item.milestoneId) : null,
          childId: item.childId ? String(item.childId) : null,
        }))
    }

    function matchesEventEndpoint(rawEndpoint, node) {
      if (!rawEndpoint || !node) return false
      const norm = String(rawEndpoint).toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (!norm) return false
      const idNorm = String(node.id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '')
      if (norm === idNorm) return true
      if (node.taskId && norm === String(node.taskId).toLowerCase().replace(/[^a-z0-9_-]/g, '')) return true
      if (node.childId && norm === String(node.childId).toLowerCase().replace(/[^a-z0-9_-]/g, '')) return true
      if (node.kind === 'lead' && (norm === 'lead' || norm.includes('lead') || norm.includes('architect'))) return true
      if (node.kind === 'integration' && (norm === 'integration' || norm.includes('integrat'))) return true
      if (node.kind === 'plan_review' && (norm.includes('review') || norm.includes('plan'))) return true
      if (node.kind === 'host_gate' && (norm.includes('host_gate') || norm.includes('hostgate') || norm === 'gate')) return true
      if (node.kind === 'scrutiny' && (norm.includes('scrutiny') || norm === 'validator')) return true
      if (node.kind === 'user_testing' && (norm.includes('user_testing') || norm.includes('usertesting'))) return true
      if (node.kind === 'advisor' && (norm.includes('advisor') || norm.includes('critic') || norm === 'advise')) return true
      if (node.kind === 'research' && node.researchRole && norm.includes(node.researchRole.toLowerCase())) return true
      if (node.kind === 'research' && norm === 'research') return true
      if ((node.kind === 'worker' || node.kind === 'task') && node.workerName) {
        const wNorm = String(node.workerName).toLowerCase().replace(/[^a-z0-9_-]/g, '')
        if (wNorm && (norm === wNorm || norm.includes(wNorm))) return true
      }
      return false
    }

    function isEdgeMatchedByFreshEvent(edge, fromNode, toNode, freshEvents) {
      if (!Array.isArray(freshEvents) || freshEvents.length === 0) return false
      for (const ev of freshEvents) {
        const kind = ev.kind
        const entityMatch = Boolean(
          (edge.taskId && ev.taskId && edge.taskId === ev.taskId)
          || (edge.childId && ev.childId && edge.childId === ev.childId)
          || (Array.isArray(edge.taskIds) && ev.taskId && edge.taskIds.includes(ev.taskId))
          || (Array.isArray(edge.childIds) && ev.childId && edge.childIds.includes(ev.childId)),
        )
        const endpointMatch = matchesEventEndpoint(ev.from, fromNode) && matchesEventEndpoint(ev.to, toNode)
        if (endpointMatch) return true

        if (edge.kind === 'dispatch') {
          if ((kind === 'dispatch' || kind === 'wrapup' || kind === 'stall' || kind === 'escalation' || kind === 'guard_denial')
            && (entityMatch || matchesEventEndpoint(ev.to, toNode) || matchesEventEndpoint(ev.from, toNode))) {
            return true
          }
          if (kind === 'advisory' && toNode?.kind === 'advisor') return true
        } else if (edge.kind === 'integrate') {
          if ((kind === 'worker_complete' || kind === 'integration')
            && (entityMatch || matchesEventEndpoint(ev.from, fromNode))) {
            return true
          }
          if (kind === 'integration' && !ev.taskId && !ev.childId && fromNode?.isRunning) {
            return true
          }
        } else if (edge.kind === 'review') {
          if (kind === 'advisory' && fromNode?.kind === 'advisor') return true
          if (kind === 'worker_complete' && (entityMatch || matchesEventEndpoint(ev.from, fromNode))) return true
        } else if (edge.kind === 'validate_entry') {
          if (kind === 'validation_start' || kind === 'integration') return true
        } else if (edge.kind === 'validation_chain') {
          if (kind === 'validation_start' && (!ev.to || String(ev.to).toLowerCase().includes('scrutiny') || String(ev.to).toLowerCase().includes('validator'))) {
            return true
          }
          if (kind === 'validation_handoff' && matchesEventEndpoint(ev.from, fromNode)) return true
        } else if (edge.kind === 'validation_handoff') {
          if (kind === 'validation_handoff') return true
          if (kind === 'validation_start' && String(ev.to || '').toLowerCase().includes('user')) return true
        } else if (edge.kind === 'feedback') {
          if (kind === 'validation_verdict' || kind === 'wake' || kind === 'escalation') return true
          if (kind === 'advisory' && fromNode?.kind === 'plan_review') return true
        }
      }
      return false
    }

    function prioritizeExecutionNodes(activeJobs, tasks, maxNodes = Infinity) {
      const workerJobs = activeJobs.filter(job => {
        const role = String(job?.role || 'worker')
        return role !== 'validator' && role !== 'research' && !TOPO_ADVISOR_ROLES.has(role)
      })
      const taskById = new Map()
      for (const task of tasks) {
        if (task?.id) taskById.set(task.id, task)
      }

      const representedTaskIds = new Set()
      const entries = []
      for (let i = 0; i < workerJobs.length; i++) {
        const job = workerJobs[i]
        const task = job.taskId ? taskById.get(job.taskId) ?? null : null
        if (task?.id) representedTaskIds.add(task.id)
        entries.push({ job, task, priority: 0, idx: i })
      }

      const remainingTasks = tasks
        .filter(task => task && task.id && !representedTaskIds.has(task.id))
        .map((task, idx) => {
          let priority = 4
          if (task.status === 'in_progress') priority = 1
          else if (isProblemTask(task)) priority = 2
          else if (task.status === 'completed') priority = 3
          const recency = Math.max(
            Number.isFinite(Number(task.finishedAt)) ? Number(task.finishedAt) : 0,
            Number.isFinite(Number(task.startedAt)) ? Number(task.startedAt) : 0,
          )
          return { job: null, task, priority, recency, idx }
        })

      remainingTasks.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority
        if (a.priority === 3) {
          if (b.recency !== a.recency) return b.recency - a.recency
          return b.idx - a.idx
        }
        return a.idx - b.idx
      })

      const hasLimit = Number.isFinite(maxNodes) && maxNodes > 0
      const targetCount = hasLimit ? Math.max(entries.length, Math.floor(maxNodes)) : Infinity
      for (const item of remainingTasks) {
        if (entries.length >= targetCount) break
        entries.push(item)
      }
      return entries
    }

    function buildMissionTopologyModel(mission, liveActivity, nowMs = Date.now(), options = null) {
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
      const compact = Boolean(options?.compact)
      const explicitMax = Number(options?.maxExecNodes)
      const maxExecNodes = Number.isFinite(explicitMax) && explicitMax > 0
        ? Math.floor(explicitMax)
        : (compact ? TOPO_MAX_EXEC_NODES : Infinity)
      const phase = typeof mission?.phase === 'string' && mission.phase ? mission.phase : 'planning'
      const isPlanning = phase === 'planning'
      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const recentEvents = normalizeRecentEvents(liveActivity)
      const freshEvents = recentEvents.filter(ev => ev.at > 0 && (ts - ev.at) <= TOPO_RECENT_EVENT_PULSE_MS && (ts - ev.at) >= -5_000)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
      const blockedText = blockedReasonText(mission)
      const advisoryView = resolveAdvisoryView(mission)
      const validationHistory = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []
      const isSingleMode = mission?.validationMode === 'single'

      const hasWrapUpEventFor = (job, task) => freshEvents.some(ev => (
        ev.kind === 'wrapup'
        && ((job?.childId && ev.childId === job.childId) || (task?.id && ev.taskId === task.id) || (job?.taskId && ev.taskId === job.taskId))
      ))

      // 1. Build Column 2 entries (phase-adaptive).
      const col2Raw = []
      if (isPlanning) {
        const usedJobKeys = new Set()
        const keyOf = j => j?.runId || j?.childId || j?.name || null
        for (const scout of TOPO_PLANNING_SCOUTS) {
          const active = activeJobs.find(j => j.role === 'research' && j.researchRole === scout.role) ?? null
          const recent = !active
            ? [...recentJobs].reverse().find(j => j.role === 'research' && j.researchRole === scout.role) ?? null
            : null
          if (active && keyOf(active)) usedJobKeys.add(keyOf(active))
          const job = active || recent
          const wrap = active ? computeTopoWrapUp(active, mission, ts) : { progress: null, remainingMs: null }
          const health = active
            ? deriveJobHealth(active, wrap.progress, hasWrapUpEventFor(active, null))
            : (recent ? deriveJobHealth(recent, null, false) : (mission?.approved ? 'done' : 'idle'))
          const idleMs = active ? resolveIdleMs(active, ts) : null
          const idleText = active && idleMs !== null && (idleMs >= 1_000 || active.stallState === 'warning' || active.stallState === 'stalled')
            ? formatIdleAge(active, ts)
            : null
          col2Raw.push({
            id: `scout-${scout.role}`,
            column: 2,
            kind: 'research',
            researchRole: scout.role,
            titleKey: scout.titleKey,
            titleFallback: scout.fallback,
            title: job?.name ? `@${job.name}` : scout.fallback,
            subtitle: active
              ? (formatTopoModel(active.route) || scout.fallback)
              : (recent ? (recent.error ? clipTopoText(recent.error, 30) : (formatTopoModel(recent.route) || scout.fallback)) : null),
            badge: active?.stallState === 'stalled' ? 'STALLED' : (active?.stallState === 'warning' ? 'SLOW' : null),
            health,
            isRunning: Boolean(active && (active.state === 'running' || !active.state)),
            currentTool: active ? formatTopoToolBadge(active.currentTool) : null,
            currentToolTarget: active?.currentTool?.target ? String(active.currentTool.target) : null,
            wrapUpProgress: wrap.progress,
            wrapUpRemainingMs: wrap.remainingMs,
            idleText,
            childId: job?.childId ?? null,
            subagentMode: job?.subagentMode || 'one-shot',
            taskId: null,
            runId: active?.runId ?? recent?.runId ?? null,
            routeModel: formatTopoModel(job?.route),
            personaText: formatPersonaBadge(job)?.text ?? null,
            workerName: job?.name ?? null,
            startedAt: job?.startedAt ?? null,
            deadlineMs: Number(active?.deadlineMs ?? 0) || 0,
            stallState: active?.stallState ?? null,
            stallReason: active?.stallReason ?? null,
            canRescue: Boolean(active),
            rescueTarget: active?.runId || active?.childId || active?.name || null,
          })
        }

        // Extra custom research jobs if any
        for (const extra of activeJobs) {
          if (extra.role !== 'research') continue
          const k = keyOf(extra)
          if (k && usedJobKeys.has(k)) continue
          const wrap = computeTopoWrapUp(extra, mission, ts)
          const health = deriveJobHealth(extra, wrap.progress, hasWrapUpEventFor(extra, null))
          const idleMs = resolveIdleMs(extra, ts)
          col2Raw.push({
            id: `research-${k || col2Raw.length}`,
            column: 2,
            kind: 'research',
            researchRole: extra.researchRole || 'research',
            title: extra.name ? `@${extra.name}` : 'Research Scout',
            subtitle: formatTopoModel(extra.route) || extra.researchRole || 'research',
            badge: null,
            health,
            isRunning: extra.state === 'running' || !extra.state,
            currentTool: formatTopoToolBadge(extra.currentTool),
            currentToolTarget: extra.currentTool?.target ? String(extra.currentTool.target) : null,
            wrapUpProgress: wrap.progress,
            wrapUpRemainingMs: wrap.remainingMs,
            idleText: idleMs !== null && idleMs >= 1_000 ? formatIdleAge(extra, ts) : null,
            childId: extra.childId ?? null,
            subagentMode: extra.subagentMode || 'one-shot',
            taskId: null,
            runId: extra.runId ?? null,
            routeModel: formatTopoModel(extra.route),
            personaText: formatPersonaBadge(extra)?.text ?? null,
            workerName: extra.name ?? null,
            startedAt: extra.startedAt ?? null,
            deadlineMs: Number(extra.deadlineMs ?? 0) || 0,
            stallState: extra.stallState ?? null,
            stallReason: extra.stallReason ?? null,
            canRescue: true,
            rescueTarget: extra.runId || extra.childId || extra.name || null,
          })
        }

        // Plan Advisor / Critic node
        const activeAdvisor = activeJobs.find(j => TOPO_ADVISOR_ROLES.has(String(j?.role || ''))) ?? null
        const recentAdvisor = !activeAdvisor
          ? [...recentJobs].reverse().find(j => TOPO_ADVISOR_ROLES.has(String(j?.role || ''))) ?? null
          : null
        const advJob = activeAdvisor || recentAdvisor
        const advRunning = Boolean(activeAdvisor || mission?.inFlightAdvisor || mission?.inFlightCritic)
        const advWrap = activeAdvisor ? computeTopoWrapUp(activeAdvisor, mission, ts) : { progress: null, remainingMs: null }
        const advHealth = activeAdvisor
          ? deriveJobHealth(activeAdvisor, advWrap.progress, hasWrapUpEventFor(activeAdvisor, null))
          : (advRunning
            ? 'active'
            : (advisoryView?.verdict
              ? deriveVerdictHealth(advisoryView.verdict)
              : (recentAdvisor ? deriveJobHealth(recentAdvisor, null, false) : 'idle')))
        const advIdleMs = activeAdvisor ? resolveIdleMs(activeAdvisor, ts) : null
        col2Raw.push({
          id: 'advisor',
          column: 2,
          kind: 'advisor',
          titleKey: 'cockpit.topology.planAdvisor',
          titleFallback: 'Plan Advisor',
          title: activeAdvisor?.name ? `@${activeAdvisor.name}` : 'Plan Advisor',
          subtitle: advisoryView?.summary
            ? clipTopoText(advisoryView.summary, 30)
            : (formatTopoModel(advJob?.route) || (advisoryView?.stance ? String(advisoryView.stance) : null)),
          badge: advisoryView?.verdict ? String(advisoryView.verdict) : null,
          health: advHealth,
          isRunning: advRunning,
          currentTool: activeAdvisor ? formatTopoToolBadge(activeAdvisor.currentTool) : null,
          currentToolTarget: activeAdvisor?.currentTool?.target ? String(activeAdvisor.currentTool.target) : null,
          wrapUpProgress: advWrap.progress,
          wrapUpRemainingMs: advWrap.remainingMs,
          idleText: activeAdvisor && advIdleMs !== null && advIdleMs >= 1_000 ? formatIdleAge(activeAdvisor, ts) : null,
          childId: advJob?.childId ?? null,
          subagentMode: advJob?.subagentMode || 'one-shot',
          taskId: null,
          runId: advJob?.runId ?? null,
          routeModel: formatTopoModel(advJob?.route),
          personaText: formatPersonaBadge(advJob)?.text ?? null,
          workerName: advJob?.name ?? null,
          startedAt: advJob?.startedAt ?? null,
          deadlineMs: Number(activeAdvisor?.deadlineMs ?? 0) || 0,
          stallState: activeAdvisor?.stallState ?? null,
          stallReason: activeAdvisor?.stallReason ?? null,
          canRescue: Boolean(activeAdvisor),
          rescueTarget: activeAdvisor?.runId || activeAdvisor?.childId || activeAdvisor?.name || null,
        })
      } else {
        const execItems = prioritizeExecutionNodes(activeJobs, tasks, maxExecNodes)
        if (execItems.length === 0) {
          col2Raw.push({
            id: 'worker-standby',
            column: 2,
            kind: 'worker',
            titleKey: 'cockpit.topology.workerStandby',
            titleFallback: 'Worker Pool',
            subtitleKey: 'cockpit.topology.workerStandbySub',
            subtitleFallback: 'Ready for next wave',
            title: 'Worker Pool',
            subtitle: 'Ready for next wave',
            badge: null,
            health: phase === 'completed' ? 'done' : 'idle',
            isRunning: false,
            currentTool: null,
            currentToolTarget: null,
            wrapUpProgress: null,
            wrapUpRemainingMs: null,
            idleText: null,
            childId: null,
            subagentMode: 'one-shot',
            taskId: null,
            runId: null,
            routeModel: null,
            personaText: null,
            workerName: null,
            startedAt: null,
            deadlineMs: 0,
            stallState: null,
            stallReason: null,
            canRescue: false,
            rescueTarget: null,
          })
        } else {
          for (let idx = 0; idx < execItems.length; idx++) {
            const { job, task } = execItems[idx]
            const isActiveJob = Boolean(job)
            const wrap = isActiveJob ? computeTopoWrapUp(job, mission, ts) : { progress: null, remainingMs: null }
            const health = isActiveJob
              ? deriveJobHealth(job, wrap.progress, hasWrapUpEventFor(job, task))
              : deriveTaskHealth(task)
            const idleMs = isActiveJob ? resolveIdleMs(job, ts) : null
            const idleText = isActiveJob && idleMs !== null && (idleMs >= 1_000 || job.stallState === 'warning' || job.stallState === 'stalled')
              ? formatIdleAge(job, ts)
              : null
            const persona = formatPersonaBadge(job, task?.personaEmoji ?? null) || formatPersonaBadge(task)
            const workerName = job?.name || task?.workerName || null
            const routeModel = formatTopoModel(job?.route || task?.route)
            const nodeId = task?.id
              ? `task-${task.id}`
              : `worker-${job?.runId || job?.name || idx}`
            const titleText = workerName && task?.id
              ? `@${workerName} · ${task.id}`
              : (workerName ? `@${workerName}` : (task?.id || `Worker ${idx + 1}`))
            const subParts = [
              task?.subject ? clipTopoText(task.subject, 28) : null,
              !task?.subject && persona ? persona.text : null,
              !task?.subject && routeModel ? routeModel : null,
            ].filter(Boolean)
            let badge = null
            if (task?.integrationStatus === 'conflict') badge = 'CONFLICT'
            else if (task?.integrationStatus === 'out_of_scope') badge = 'OUT OF SCOPE'
            else if (task?.status === 'blocked') badge = 'BLOCKED'
            else if (task?.status === 'failed') badge = 'FAILED'
            else if (job?.reusedWorktree) badge = 'Warm Retry'
            else if (task?.milestoneId) badge = String(task.milestoneId)
            col2Raw.push({
              id: nodeId,
              column: 2,
              kind: isActiveJob ? 'worker' : 'task',
              title: titleText,
              subtitle: subParts[0] || (routeModel || ''),
              badge,
              health,
              isRunning: Boolean(isActiveJob && (job.state === 'running' || !job.state)) || (!isActiveJob && task?.status === 'in_progress'),
              currentTool: isActiveJob ? formatTopoToolBadge(job.currentTool) : null,
              currentToolTarget: job?.currentTool?.target ? String(job.currentTool.target) : null,
              wrapUpProgress: wrap.progress,
              wrapUpRemainingMs: wrap.remainingMs,
              idleText,
              childId: job?.childId ?? task?.childId ?? null,
              subagentMode: job?.subagentMode || 'one-shot',
              taskId: task?.id ?? job?.taskId ?? null,
              runId: job?.runId ?? null,
              routeModel,
              personaText: persona?.text ?? null,
              workerName,
              integrationStatus: task?.integrationStatus ?? null,
              taskStatus: task?.status ?? null,
              startedAt: job?.startedAt ?? task?.startedAt ?? null,
              deadlineMs: Number(job?.deadlineMs ?? 0) || 0,
              stallState: job?.stallState ?? null,
              stallReason: job?.stallReason ?? null,
              retryAttempt: Number.isInteger(job?.retryAttempt) ? job.retryAttempt : 0,
              reusedWorktree: Boolean(job?.reusedWorktree),
              canRescue: Boolean(isActiveJob),
              rescueTarget: job?.runId || task?.id || job?.childId || null,
            })
          }
        }
      }

      // 2. Adaptive horizontal & vertical geometry (1-col direct flow for <=8; 2/3/4-col Worker Pool for 9+)
      const col2SubCols = isPlanning || col2Raw.length <= TOPO_SINGLE_COL_LIMIT
        ? 1
        : (col2Raw.length <= 18 ? 2 : (col2Raw.length <= 36 ? 3 : 4))
      const col2CardW = col2SubCols === 1
        ? TOPO_COL2_W
        : (col2SubCols === 2 ? 228 : 212)
      const col2Rows = col2SubCols === 1
        ? col2Raw.length
        : Math.ceil(col2Raw.length / col2SubCols)
      const col2AreaW = col2SubCols === 1
        ? TOPO_COL2_W
        : (TOPO_POOL_PAD_X * 2 + col2SubCols * col2CardW + (col2SubCols - 1) * TOPO_POOL_GAP_X)
      const col2TotalH = col2SubCols === 1
        ? (col2Raw.length * TOPO_AGENT_H + Math.max(0, col2Raw.length - 1) * TOPO_AGENT_GAP)
        : (TOPO_POOL_PAD_Y * 2 + col2Rows * TOPO_AGENT_H + Math.max(0, col2Rows - 1) * TOPO_POOL_GAP_Y)

      const col3X = TOPO_COL2_X + col2AreaW + TOPO_COL_GAP_23
      const col4X = col3X + TOPO_COL3_W + TOPO_COL_GAP_34
      const totalWidth = col4X + TOPO_COL4_W + TOPO_PAD_RIGHT

      const col4TotalH = 3 * TOPO_VAL_H + 2 * TOPO_VAL_GAP
      const innerHeight = Math.max(col2TotalH, col4TotalH, 270)
      const contentBottom = TOPO_CONTENT_TOP + innerHeight
      const feedbackChannelY = contentBottom + 32
      const height = feedbackChannelY + 28

      // Position Column 2 nodes centered vertically inside innerHeight
      const col2StartY = TOPO_CONTENT_TOP + Math.round((innerHeight - col2TotalH) / 2)
      const poolFrame = col2SubCols >= 2
        ? {
          x: TOPO_COL2_X,
          y: col2StartY,
          w: col2AreaW,
          h: col2TotalH,
          subCols: col2SubCols,
          rows: col2Rows,
          count: col2Raw.length,
        }
        : null
      const col2Nodes = col2Raw.map((item, idx) => {
        if (col2SubCols === 1) {
          const y = col2StartY + idx * (TOPO_AGENT_H + TOPO_AGENT_GAP)
          return {
            ...item,
            x: TOPO_COL2_X,
            y,
            w: col2CardW,
            h: TOPO_AGENT_H,
            cx: TOPO_COL2_X + Math.round(col2CardW / 2),
            cy: y + Math.round(TOPO_AGENT_H / 2),
          }
        }
        const row = Math.floor(idx / col2SubCols)
        const subCol = idx % col2SubCols
        const x = TOPO_COL2_X + TOPO_POOL_PAD_X + subCol * (col2CardW + TOPO_POOL_GAP_X)
        const y = col2StartY + TOPO_POOL_PAD_Y + row * (TOPO_AGENT_H + TOPO_POOL_GAP_Y)
        return {
          ...item,
          poolRow: row,
          poolCol: subCol,
          x,
          y,
          w: col2CardW,
          h: TOPO_AGENT_H,
          cx: x + Math.round(col2CardW / 2),
          cy: y + Math.round(TOPO_AGENT_H / 2),
        }
      })

      // 3. Column 1: Lead Architect node
      const leadY = TOPO_CONTENT_TOP + Math.round((innerHeight - TOPO_HUB_H) / 2)
      let leadHealth = 'idle'
      if (blockedText || mission?.stoppingUnconfirmed || mission?.planningBlockedReason) leadHealth = 'error'
      else if (mission?.paused || awaitingClarification || mission?.pendingReapproval || mission?.planningState === 'stalled') leadHealth = 'warn'
      else if (phase === 'completed') leadHealth = 'done'
      else if (mission) leadHealth = 'active'

      const stats = missionTaskStats(mission)
      const leadNode = {
        id: 'lead',
        column: 1,
        kind: 'lead',
        x: TOPO_COL1_X,
        y: leadY,
        w: TOPO_COL1_W,
        h: TOPO_HUB_H,
        cx: TOPO_COL1_X + Math.round(TOPO_COL1_W / 2),
        cy: leadY + Math.round(TOPO_HUB_H / 2),
        titleKey: 'cockpit.topology.leadTitle',
        titleFallback: 'Lead Architect',
        title: 'Lead Architect',
        subtitle: mission?.title ? clipTopoText(mission.title, 22) : (mission?.objective ? clipTopoText(mission.objective, 22) : ''),
        badge: phase,
        paused: Boolean(mission?.paused),
        blocked: Boolean(blockedText || mission?.stoppingUnconfirmed),
        blockedText: blockedText || null,
        awaitingClarification,
        pendingReapproval: Boolean(mission?.pendingReapproval),
        health: leadHealth,
        isRunning: leadHealth === 'active',
        currentTool: null,
        currentToolTarget: null,
        wrapUpProgress: null,
        wrapUpRemainingMs: null,
        idleText: null,
        childId: null,
        subagentMode: 'one-shot',
        taskId: null,
        runId: null,
        routeModel: formatTopoModel(mission?.approvedRoutingSnapshot?.lead),
        personaText: null,
        doneTasks: stats.done,
        totalTasks: stats.total,
        canRescue: false,
        rescueTarget: null,
      }

      // 4. Column 3: Integration Hub OR Plan Review Card
      const col3Y = TOPO_CONTENT_TOP + Math.round((innerHeight - TOPO_HUB_H) / 2)
      let col3Node
      if (isPlanning) {
        const hasPendingReview = Boolean(mission?.pendingReview)
        const planReviewHealth = (mission?.planningBlockedReason || mission?.planningState === 'stalled')
          ? 'error'
          : (hasPendingReview || mission?.pendingReapproval || awaitingClarification
            ? 'warn'
            : (mission?.approved
              ? 'done'
              : (col2Nodes.some(n => n.isRunning) ? 'active' : 'idle')))
        col3Node = {
          id: 'plan-review',
          column: 3,
          kind: 'plan_review',
          x: col3X,
          y: col3Y,
          w: TOPO_COL3_W,
          h: TOPO_HUB_H,
          cx: col3X + Math.round(TOPO_COL3_W / 2),
          cy: col3Y + Math.round(TOPO_HUB_H / 2),
          titleKey: 'cockpit.topology.planReviewTitle',
          titleFallback: 'Plan Review Card',
          title: 'Plan Review Card',
          subtitle: mission?.planHash ? shortCommit(mission.planHash) : (mission?.planVersion ? `v${mission.planVersion}` : ''),
          badge: hasPendingReview ? 'PENDING' : (mission?.approved ? 'APPROVED' : null),
          hasPendingReview,
          approved: Boolean(mission?.approved),
          planVersion: Number(mission?.planVersion ?? 0) || 0,
          taskCount: tasks.length,
          health: planReviewHealth,
          isRunning: col2Nodes.some(n => n.isRunning),
          currentTool: null,
          currentToolTarget: null,
          wrapUpProgress: null,
          wrapUpRemainingMs: null,
          idleText: null,
          childId: null,
          subagentMode: 'one-shot',
          taskId: null,
          runId: null,
          routeModel: null,
          personaText: null,
          canRescue: false,
          rescueTarget: null,
        }
      } else {
        const intObj = mission?.integration && typeof mission.integration === 'object' ? mission.integration : null
        const integratedCount = tasks.filter(item => item?.integrationStatus === 'integrated' || (item?.status === 'completed' && item?.integratedHead)).length
        const conflictTaskIds = Array.isArray(intObj?.conflictTaskIds) ? intObj.conflictTaskIds.filter(Boolean) : []
        const taskConflicts = tasks.filter(item => item?.integrationStatus === 'conflict').length
        const conflictCount = Math.max(conflictTaskIds.length, taskConflicts)
        const outOfScopeCount = tasks.filter(item => item?.integrationStatus === 'out_of_scope').length
        const headSha = shortCommit(intObj?.headSha)
        const branchLabel = formatTopoBranch(intObj?.branch, 20)
        const hasFreshIntegrationEvent = freshEvents.some(ev => ev.kind === 'integration' || ev.kind === 'worker_complete')
        let intHealth = 'idle'
        if (outOfScopeCount > 0) intHealth = 'error'
        else if (conflictCount > 0) intHealth = 'warn'
        else if (hasFreshIntegrationEvent) intHealth = 'active'
        else if (integratedCount > 0 || headSha) intHealth = 'done'

        col3Node = {
          id: 'integration',
          column: 3,
          kind: 'integration',
          x: col3X,
          y: col3Y,
          w: TOPO_COL3_W,
          h: TOPO_HUB_H,
          cx: col3X + Math.round(TOPO_COL3_W / 2),
          cy: col3Y + Math.round(TOPO_HUB_H / 2),
          titleKey: 'cockpit.topology.integrationTitle',
          titleFallback: 'Integration Hub',
          title: 'Integration Hub',
          subtitle: branchLabel || 'integration',
          headSha,
          integratedCount,
          conflictCount,
          outOfScopeCount,
          badge: headSha || null,
          health: intHealth,
          isRunning: hasFreshIntegrationEvent,
          currentTool: null,
          currentToolTarget: null,
          wrapUpProgress: null,
          wrapUpRemainingMs: null,
          idleText: null,
          childId: null,
          subagentMode: 'one-shot',
          taskId: null,
          runId: null,
          routeModel: null,
          personaText: null,
          canRescue: false,
          rescueTarget: null,
        }
      }

      // 5. Column 4: Validation Pipeline (Host Gate -> Scrutiny -> User Testing)
      const valStartY = TOPO_CONTENT_TOP + Math.round((innerHeight - col4TotalH) / 2)
      const activeValidators = activeJobs.filter(j => j?.role === 'validator')
      const activeScrutiny = activeValidators.find(j => j.validatorKind === 'scrutiny' || !j.validatorKind) ?? null
      const activeUserTesting = activeValidators.find(j => j.validatorKind === 'user_testing' || j.validatorKind === 'userTesting') ?? null

      const hostGate = mission?.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      const hostGateRunning = Boolean(
        !isPlanning
        && (freshEvents.some(ev => ev.kind === 'validation_start' && String(ev.to || '').toLowerCase().includes('host'))
          || (phase === 'validating' && activeValidators.length === 0 && !hostGate)),
      )
      let hostGateHealth = 'idle'
      if (hostGateRunning) hostGateHealth = 'active'
      else if (hostGate?.status === 'pass') hostGateHealth = 'done'
      else if (hostGate?.status === 'fail' || hostGate?.status === 'error') hostGateHealth = 'error'
      else if (hostGate?.status === 'running') hostGateHealth = 'active'
      const hostGateDur = hostGate && Number.isFinite(Number(hostGate.durationMs)) ? formatWireDuration(hostGate.durationMs) : null

      const hostGateNode = {
        id: 'val-host-gate',
        column: 4,
        kind: 'host_gate',
        x: col4X,
        y: valStartY,
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: col4X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.hostGate',
        titleFallback: 'Host Gate',
        title: 'Host Gate',
        subtitle: hostGate?.source
          ? [String(hostGate.source), hostGateDur].filter(Boolean).join(' · ')
          : (hostGateDur || (hostGate?.summary ? clipTopoText(hostGate.summary, 20) : '')),
        badge: hostGateRunning ? 'RUNNING' : (hostGate?.status ? String(hostGate.status).toUpperCase() : null),
        health: hostGateHealth,
        isRunning: hostGateHealth === 'active',
        currentTool: null,
        currentToolTarget: null,
        wrapUpProgress: null,
        wrapUpRemainingMs: null,
        idleText: null,
        childId: null,
        subagentMode: 'one-shot',
        taskId: null,
        runId: null,
        routeModel: null,
        personaText: null,
        canRescue: false,
        rescueTarget: null,
      }

      const lastScrutinyHistory = [...validationHistory].reverse().find(hItem => (hItem?.validatorKind || hItem?.kind) === 'scrutiny') ?? null
      const scrutinyRecord = mission?.scrutinyValidation
        || lastScrutinyHistory
        || ((mission?.lastValidation && (mission.lastValidation.validatorKind === 'scrutiny' || isSingleMode)) ? mission.lastValidation : null)
      const scrutinyWrap = activeScrutiny ? computeTopoWrapUp(activeScrutiny, mission, ts) : { progress: null, remainingMs: null }
      const scrutinyHealth = activeScrutiny
        ? deriveJobHealth(activeScrutiny, scrutinyWrap.progress, hasWrapUpEventFor(activeScrutiny, null))
        : deriveVerdictHealth(scrutinyRecord?.verdict)
      const scrutinyIdleMs = activeScrutiny ? resolveIdleMs(activeScrutiny, ts) : null
      const scrutinyBudget = mission?.validationBudget?.activeKinds?.scrutiny ?? null
      const scrutinyBudgetText = scrutinyBudget
        ? `${Math.max(Number(scrutinyBudget.attempts ?? 0), Number(scrutinyBudget.rounds ?? 0))}/${Number(scrutinyBudget.max ?? mission?.maxValidationRounds ?? 3)}`
        : null
      const scrutinyChildId = activeScrutiny?.childId
        ?? scrutinyRecord?.childId
        ?? mission?.lastValidation?.childIds?.scrutiny
        ?? (isSingleMode ? mission?.lastValidation?.childId : null)
        ?? null

      const scrutinyNode = {
        id: 'val-scrutiny',
        column: 4,
        kind: 'scrutiny',
        x: col4X,
        y: valStartY + TOPO_VAL_H + TOPO_VAL_GAP,
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: col4X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + TOPO_VAL_H + TOPO_VAL_GAP + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.scrutiny',
        titleFallback: 'Scrutiny',
        title: 'Scrutiny',
        subtitle: formatTopoModel(activeScrutiny?.route || scrutinyRecord?.route)
          || (activeScrutiny?.name ? `@${activeScrutiny.name}` : (scrutinyRecord?.validatorName ? `@${scrutinyRecord.validatorName}` : '')),
        badge: activeScrutiny ? 'RUNNING' : (scrutinyRecord?.verdict ? String(scrutinyRecord.verdict) : null),
        budgetText: scrutinyBudgetText,
        verdict: scrutinyRecord?.verdict ?? null,
        health: scrutinyHealth,
        isRunning: Boolean(activeScrutiny && (activeScrutiny.state === 'running' || !activeScrutiny.state)),
        currentTool: activeScrutiny ? formatTopoToolBadge(activeScrutiny.currentTool) : null,
        currentToolTarget: activeScrutiny?.currentTool?.target ? String(activeScrutiny.currentTool.target) : null,
        wrapUpProgress: scrutinyWrap.progress,
        wrapUpRemainingMs: scrutinyWrap.remainingMs,
        idleText: activeScrutiny && scrutinyIdleMs !== null && scrutinyIdleMs >= 1_000 ? formatIdleAge(activeScrutiny, ts) : null,
        childId: scrutinyChildId,
        subagentMode: activeScrutiny?.subagentMode || 'one-shot',
        taskId: null,
        runId: activeScrutiny?.runId ?? null,
        routeModel: formatTopoModel(activeScrutiny?.route || scrutinyRecord?.route),
        personaText: formatPersonaBadge(activeScrutiny)?.text ?? null,
        workerName: activeScrutiny?.name ?? scrutinyRecord?.validatorName ?? null,
        startedAt: activeScrutiny?.startedAt ?? null,
        deadlineMs: Number(activeScrutiny?.deadlineMs ?? 0) || 0,
        stallState: activeScrutiny?.stallState ?? null,
        stallReason: activeScrutiny?.stallReason ?? null,
        canRescue: Boolean(activeScrutiny),
        rescueTarget: activeScrutiny?.runId || activeScrutiny?.childId || activeScrutiny?.name || null,
      }

      const lastUtHistory = [...validationHistory].reverse().find(hItem => {
        const k = hItem?.validatorKind || hItem?.kind
        return k === 'user_testing' || k === 'userTesting'
      }) ?? null
      const utRecord = mission?.userTestingValidation || lastUtHistory || null
      const utSkipped = Boolean(isSingleMode || utRecord?.skipped)
      const utWrap = activeUserTesting ? computeTopoWrapUp(activeUserTesting, mission, ts) : { progress: null, remainingMs: null }
      const utHealth = activeUserTesting
        ? deriveJobHealth(activeUserTesting, utWrap.progress, hasWrapUpEventFor(activeUserTesting, null))
        : (utSkipped ? 'idle' : deriveVerdictHealth(utRecord?.verdict))
      const utIdleMs = activeUserTesting ? resolveIdleMs(activeUserTesting, ts) : null
      const utBudget = mission?.validationBudget?.activeKinds?.user_testing ?? null
      const utBudgetText = !isSingleMode && utBudget
        ? `${Math.max(Number(utBudget.attempts ?? 0), Number(utBudget.rounds ?? 0))}/${Number(utBudget.max ?? mission?.maxValidationRounds ?? 3)}`
        : null
      const utChildId = activeUserTesting?.childId
        ?? utRecord?.childId
        ?? mission?.lastValidation?.childIds?.userTesting
        ?? null

      const userTestingNode = {
        id: 'val-user-testing',
        column: 4,
        kind: 'user_testing',
        x: col4X,
        y: valStartY + 2 * (TOPO_VAL_H + TOPO_VAL_GAP),
        w: TOPO_COL4_W,
        h: TOPO_VAL_H,
        cx: col4X + Math.round(TOPO_COL4_W / 2),
        cy: valStartY + 2 * (TOPO_VAL_H + TOPO_VAL_GAP) + Math.round(TOPO_VAL_H / 2),
        titleKey: 'cockpit.topology.userTesting',
        titleFallback: 'User Testing',
        title: 'User Testing',
        subtitle: formatTopoModel(activeUserTesting?.route || utRecord?.route)
          || (activeUserTesting?.name ? `@${activeUserTesting.name}` : (utRecord?.validatorName ? `@${utRecord.validatorName}` : '')),
        badge: activeUserTesting
          ? 'RUNNING'
          : (utRecord?.verdict ? String(utRecord.verdict) : (isSingleMode ? 'SINGLE' : (utRecord?.skipped ? 'SKIPPED' : null))),
        budgetText: utBudgetText,
        verdict: utRecord?.verdict ?? null,
        skipped: utSkipped,
        singleMode: isSingleMode,
        health: utHealth,
        isRunning: Boolean(activeUserTesting && (activeUserTesting.state === 'running' || !activeUserTesting.state)),
        currentTool: activeUserTesting ? formatTopoToolBadge(activeUserTesting.currentTool) : null,
        currentToolTarget: activeUserTesting?.currentTool?.target ? String(activeUserTesting.currentTool.target) : null,
        wrapUpProgress: utWrap.progress,
        wrapUpRemainingMs: utWrap.remainingMs,
        idleText: activeUserTesting && utIdleMs !== null && utIdleMs >= 1_000 ? formatIdleAge(activeUserTesting, ts) : null,
        childId: utChildId,
        subagentMode: activeUserTesting?.subagentMode || 'one-shot',
        taskId: null,
        runId: activeUserTesting?.runId ?? null,
        routeModel: formatTopoModel(activeUserTesting?.route || utRecord?.route),
        personaText: formatPersonaBadge(activeUserTesting)?.text ?? null,
        workerName: activeUserTesting?.name ?? utRecord?.validatorName ?? null,
        startedAt: activeUserTesting?.startedAt ?? null,
        deadlineMs: Number(activeUserTesting?.deadlineMs ?? 0) || 0,
        stallState: activeUserTesting?.stallState ?? null,
        stallReason: activeUserTesting?.stallReason ?? null,
        canRescue: Boolean(activeUserTesting),
        rescueTarget: activeUserTesting?.runId || activeUserTesting?.childId || activeUserTesting?.name || null,
      }

      const nodes = [leadNode, ...col2Nodes, col3Node, hostGateNode, scrutinyNode, userTestingNode]
      const nodeById = new Map(nodes.map(n => [n.id, n]))

      // 6. Edges
      const edges = []
      const pushEdge = edge => {
        const fromNode = nodeById.get(edge.from)
        const toNode = nodeById.get(edge.to)
        const eventPulse = isEdgeMatchedByFreshEvent(edge, fromNode, toNode, freshEvents)
        const pulsing = Boolean(edge.pulsing || eventPulse)
        const active = Boolean(edge.active || pulsing)
        const tone = edge.tone || (pulsing ? 'active' : (active ? 'active' : 'idle'))
        edges.push({
          ...edge,
          active,
          pulsing,
          tone: pulsing && tone === 'idle' ? 'active' : tone,
        })
      }

      // Col 1 (Lead) -> Col 2 (Agents/Workers) and Col 2 -> Col 3 (Integration Hub / Plan Review)
      if (col2SubCols === 1 || !poolFrame) {
        for (const target of col2Nodes) {
          const targetRunning = Boolean(target.isRunning)
          const active = targetRunning || target.health === 'warn' || target.health === 'stalled' || target.health === 'wrapup' || target.health === 'done'
          const tone = healthToTone(target.health)
          pushEdge({
            id: `e-lead-${target.id}`,
            from: leadNode.id,
            to: target.id,
            path: topoCubicHorizontalPath(leadNode.x + leadNode.w, leadNode.cy, target.x - 3, target.cy),
            kind: 'dispatch',
            active,
            pulsing: targetRunning,
            tone,
            taskId: target.taskId,
            childId: target.childId,
          })
        }

        for (const source of col2Nodes) {
          const isDoneOrIntegrated = source.health === 'done' || source.integrationStatus === 'integrated'
          const isProblem = source.integrationStatus === 'conflict' || source.integrationStatus === 'out_of_scope' || source.health === 'error'
          const active = Boolean(source.isRunning || isDoneOrIntegrated || isProblem)
          const tone = isProblem
            ? (source.integrationStatus === 'conflict' ? 'warn' : 'error')
            : (source.isRunning ? 'active' : (isDoneOrIntegrated ? 'done' : 'idle'))
          pushEdge({
            id: `e-${source.id}-${col3Node.id}`,
            from: source.id,
            to: col3Node.id,
            path: topoCubicHorizontalPath(source.x + source.w, source.cy, col3Node.x - 3, col3Node.cy),
            kind: isPlanning ? 'review' : 'integrate',
            active,
            pulsing: Boolean(source.isRunning),
            tone,
            taskId: source.taskId,
            childId: source.childId,
          })
        }
      } else {
        for (let r = 0; r < poolFrame.rows; r++) {
          const rowNodes = col2Nodes.slice(r * col2SubCols, (r + 1) * col2SubCols)
          if (rowNodes.length === 0) continue
          const rowCy = rowNodes[0].cy
          const rowTaskIds = rowNodes.map(n => n.taskId).filter(Boolean)
          const rowChildIds = rowNodes.map(n => n.childId).filter(Boolean)
          const anyRunning = rowNodes.some(n => n.isRunning)
          const anyError = rowNodes.some(n => n.health === 'stalled' || n.health === 'error')
          const anyWarn = rowNodes.some(n => n.health === 'warn' || n.health === 'wrapup')
          const anyDone = rowNodes.some(n => n.health === 'done')
          const dispatchTone = anyError ? 'error' : (anyWarn ? 'warn' : (anyRunning ? 'active' : (anyDone ? 'done' : 'idle')))
          pushEdge({
            id: `e-lead-pool-row-${r}`,
            from: leadNode.id,
            to: rowNodes[0].id,
            path: topoCubicHorizontalPath(leadNode.x + leadNode.w, leadNode.cy, poolFrame.x - 3, rowCy),
            kind: 'dispatch',
            active: anyRunning || anyError || anyWarn || anyDone,
            pulsing: anyRunning,
            tone: dispatchTone,
            taskId: rowTaskIds.length === 1 ? rowTaskIds[0] : null,
            childId: rowChildIds.length === 1 ? rowChildIds[0] : null,
            taskIds: rowTaskIds,
            childIds: rowChildIds,
          })

          const anyIntegratedOrDone = rowNodes.some(n => n.health === 'done' || n.integrationStatus === 'integrated')
          const anyConflict = rowNodes.some(n => n.integrationStatus === 'conflict')
          const anyOutOfScopeOrError = rowNodes.some(n => n.integrationStatus === 'out_of_scope' || n.health === 'error')
          const integrateTone = anyOutOfScopeOrError
            ? 'error'
            : (anyConflict ? 'warn' : (anyRunning ? 'active' : (anyIntegratedOrDone ? 'done' : 'idle')))
          pushEdge({
            id: `e-pool-row-${r}-${col3Node.id}`,
            from: rowNodes[rowNodes.length - 1].id,
            to: col3Node.id,
            path: topoCubicHorizontalPath(poolFrame.x + poolFrame.w, rowCy, col3Node.x - 3, col3Node.cy),
            kind: isPlanning ? 'review' : 'integrate',
            active: anyRunning || anyIntegratedOrDone || anyConflict || anyOutOfScopeOrError,
            pulsing: anyRunning,
            tone: integrateTone,
            taskId: rowTaskIds.length === 1 ? rowTaskIds[0] : null,
            childId: rowChildIds.length === 1 ? rowChildIds[0] : null,
            taskIds: rowTaskIds,
            childIds: rowChildIds,
          })
        }
      }

      // Col 3 -> Col 4 (Host Gate)
      const anyValidatorRunning = Boolean(hostGateNode.isRunning || scrutinyNode.isRunning || userTestingNode.isRunning)
      const valEntryActive = !isPlanning && (phase === 'validating' || anyValidatorRunning || Boolean(mission?.lastValidation) || col3Node.health === 'done')
      pushEdge({
        id: `e-${col3Node.id}-${hostGateNode.id}`,
        from: col3Node.id,
        to: hostGateNode.id,
        path: topoCubicHorizontalPath(col3Node.x + col3Node.w, col3Node.cy, hostGateNode.x - 3, hostGateNode.cy),
        kind: 'validate_entry',
        active: valEntryActive,
        pulsing: !isPlanning && (hostGateNode.isRunning || scrutinyNode.isRunning || userTestingNode.isRunning),
        tone: hostGateNode.health !== 'idle' ? healthToTone(hostGateNode.health) : (valEntryActive ? 'active' : 'idle'),
      })

      // Col 4: Host Gate -> Scrutiny
      const chainActive = !isPlanning && (hostGateNode.health === 'done' || scrutinyNode.health !== 'idle')
      pushEdge({
        id: 'e-val-host-gate-scrutiny',
        from: hostGateNode.id,
        to: scrutinyNode.id,
        path: topoVerticalPath(hostGateNode.cx, hostGateNode.y + hostGateNode.h, scrutinyNode.cx, scrutinyNode.y - 3),
        kind: 'validation_chain',
        active: chainActive,
        pulsing: Boolean(scrutinyNode.isRunning),
        tone: scrutinyNode.health !== 'idle'
          ? healthToTone(scrutinyNode.health)
          : (hostGateNode.health === 'error' ? 'error' : (chainActive ? 'done' : 'idle')),
      })

      // Col 4: Scrutiny -> User Testing (sequential `both` handoff arrow)
      const handoffActive = !isPlanning && !isSingleMode && (scrutinyNode.health === 'done' || userTestingNode.health !== 'idle')
      pushEdge({
        id: 'e-val-scrutiny-user-testing',
        from: scrutinyNode.id,
        to: userTestingNode.id,
        path: topoVerticalPath(scrutinyNode.cx, scrutinyNode.y + scrutinyNode.h, userTestingNode.cx, userTestingNode.y - 3),
        kind: 'validation_handoff',
        active: handoffActive,
        pulsing: Boolean(userTestingNode.isRunning),
        tone: userTestingNode.health !== 'idle'
          ? healthToTone(userTestingNode.health)
          : (handoffActive ? 'done' : 'idle'),
        labelKey: !isSingleMode ? 'cockpit.topology.handoffBoth' : null,
        labelFallback: !isSingleMode ? 'both' : null,
        labelX: scrutinyNode.cx + 26,
        labelY: scrutinyNode.y + scrutinyNode.h + Math.round(TOPO_VAL_GAP / 2) + 3,
      })

      // Feedback loop: Validators (or Plan Review in planning) -> Lead Architect
      const feedbackSource = isPlanning ? col3Node : userTestingNode
      const lastVerdict = mission?.lastValidation?.verdict ?? null
      const feedbackActive = isPlanning
        ? Boolean(mission?.pendingReview || mission?.approved || advisoryView?.verdict)
        : Boolean(lastVerdict || anyValidatorRunning || phase === 'completed')
      const feedbackTone = isPlanning
        ? healthToTone(col3Node.health)
        : (lastVerdict ? healthToTone(deriveVerdictHealth(lastVerdict)) : (anyValidatorRunning ? 'active' : 'idle'))
      pushEdge({
        id: `e-${feedbackSource.id}-lead-feedback`,
        from: feedbackSource.id,
        to: leadNode.id,
        path: topoReturnBusPath(
          feedbackSource.cx,
          feedbackSource.y + feedbackSource.h,
          leadNode.cx,
          leadNode.y + leadNode.h + 3,
          feedbackChannelY,
        ),
        kind: 'feedback',
        active: feedbackActive,
        pulsing: isPlanning
          ? Boolean(col2Nodes.some(n => n.kind === 'advisor' && n.isRunning))
          : Boolean(anyValidatorRunning),
        tone: feedbackTone,
        labelKey: isPlanning ? 'cockpit.topology.planningFeedback' : 'cockpit.topology.feedbackLoop',
        labelFallback: isPlanning ? 'review → lead' : 'verdict → lead',
        labelX: Math.round((leadNode.cx + feedbackSource.cx) / 2),
        labelY: feedbackChannelY - 6,
      })

      const stalledFromNodes = nodes.filter(n => n.health === 'stalled').length
      const stalledCount = Math.max(missionStalledCount(liveActivity), stalledFromNodes)
      const activeCount = activeJobs.length > 0
        ? activeJobs.length
        : col2Nodes.filter(n => n.isRunning).length + (scrutinyNode.isRunning ? 1 : 0) + (userTestingNode.isRunning ? 1 : 0)

      const totalTaskCount = tasks.length
      const shownTaskCount = col2Nodes.filter(n => n.taskId).length
      const hiddenTaskCount = isPlanning ? 0 : Math.max(0, totalTaskCount - shownTaskCount)

      return {
        phase,
        width: totalWidth,
        height,
        nodes,
        edges,
        recentEvents,
        activeCount,
        stalledCount,
        totalTaskCount,
        shownTaskCount,
        hiddenTaskCount,
        compact,
        col2SubCols,
        poolFrame,
        columnX: {
          col1: TOPO_COL1_X,
          col2: TOPO_COL2_X,
          col3: col3X,
          col4: col4X,
        },
      }
    }

    function topoEventToneStyle(ev) {
      const status = String(ev?.status || '').toLowerCase()
      const kind = String(ev?.kind || '').toLowerCase()
      if (status === 'error' || status === 'failed' || status === 'stalled' || kind === 'stall' || kind === 'guard_denial') {
        return { ...S.pill, ...S.pillError }
      }
      if (status === 'warn' || status === 'warning' || status === 'retry' || status === 'conflict' || kind === 'wrapup' || kind === 'escalation') {
        return { ...S.pill, ...S.pillWarn }
      }
      if (status === 'pass' || status === 'ok' || status === 'done' || status === 'completed' || kind === 'worker_complete' || kind === 'integration') {
        return { ...S.pill, ...S.pillSuccess }
      }
      return { ...S.pill, ...S.pillActive }
    }

    function MissionTopologyGraph({
      mission,
      liveActivity,
      hoveredTaskId,
      selectedTaskId,
      onSelectTask,
      onHoverTask,
      onOpenSubagent,
      onRescue,
      pending = false,
      defaultExpanded = false,
      t,
    }) {
      const idPrefix = usePanelId('mp-topo', mission?.id)
      const [compactMode, setCompactMode] = React.useState(false)
      const hasLiveJobs = isMissionRunning(mission)
        || (Array.isArray(liveActivity?.activeJobs) && liveActivity.activeJobs.length > 0)
      useLiveTick(hasLiveJobs)

      const nowMs = Date.now()
      const model = buildMissionTopologyModel(mission, liveActivity, nowMs, { compact: compactMode })
      const isPlanning = model.phase === 'planning'
      const totalTasksCount = model.totalTaskCount ?? (Array.isArray(mission?.tasks) ? mission.tasks.length : 0)
      const shownCol2Count = model.shownTaskCount ?? model.nodes.filter(n => n.column === 2 && n.taskId).length
      const canToggleAllFlows = !isPlanning && totalTasksCount > TOPO_MAX_EXEC_NODES

      const col2Header = isPlanning
        ? topoT(t, 'cockpit.topology.colPlanningAgents', null, 'Planning Agents')
        : (totalTasksCount > 0 && (totalTasksCount > shownCol2Count || totalTasksCount > TOPO_MAX_EXEC_NODES)
          ? topoT(t, 'cockpit.topology.colWorkersCount', { shown: shownCol2Count, total: totalTasksCount }, 'Workers & Tasks ({shown}/{total})')
          : topoT(t, 'cockpit.topology.colWorkers', null, 'Workers & Tasks'))

      const colX = model.columnX || { col1: TOPO_COL1_X, col2: TOPO_COL2_X, col3: TOPO_COL2_X + TOPO_COL2_W + TOPO_COL_GAP_23, col4: TOPO_COL2_X + TOPO_COL2_W + TOPO_COL_GAP_23 + TOPO_COL3_W + TOPO_COL_GAP_34 }
      const columnHeaders = [
        { x: colX.col1 + 2, text: topoT(t, 'cockpit.topology.colLead', null, 'Lead Architect') },
        { x: colX.col2 + 2, text: col2Header },
        {
          x: colX.col3 + 2,
          text: isPlanning
            ? topoT(t, 'cockpit.topology.colPlanReview', null, 'Plan Review')
            : topoT(t, 'cockpit.topology.colIntegration', null, 'Integration Hub'),
        },
        { x: colX.col4 + 2, text: topoT(t, 'cockpit.topology.colValidation', null, 'Validation Pipeline') },
      ]

      const renderSvgPill = (x, y, maxW, text, tone, extraProps = null) => {
        if (!text) return null
        const clipped = clipTopoText(text, Math.max(4, Math.floor((maxW - 10) / 5.8)))
        const pillW = Math.min(maxW, Math.max(30, Math.round(clipped.length * 5.8 + 12)))
        const colors = topoToneColors(tone)
        return {
          width: pillW,
          element: h('g', { ...(extraProps || {}) },
            h('rect', {
              x,
              y,
              width: pillW,
              height: 16,
              rx: 8,
              fill: colors.pillBg,
              fillOpacity: colors.pillBgOpacity,
              stroke: tone === 'error' ? colors.stroke : 'none',
              strokeOpacity: tone === 'error' ? 0.55 : 0,
              strokeWidth: tone === 'error' ? 0.9 : 0,
            }),
            h('text', {
              x: x + 6,
              y: y + 11.2,
              fontSize: 9.5,
              fontWeight: 600,
              fill: colors.pillText,
            }, clipped)),
        }
      }

      const renderStatusIndicator = (node, colors) => {
        const cx = node.x + node.w - 15
        const cy = node.y + 16
        if (typeof node.wrapUpProgress === 'number' && Number.isFinite(node.wrapUpProgress)) {
          const ringColor = node.wrapUpProgress >= 0.8
            ? 'var(--dsw-alias-state-error-primary)'
            : 'var(--dsw-alias-state-warn-label)'
          const dashOffset = Math.round(TOPO_WRAPUP_RING_C * Math.min(1, Math.max(0, node.wrapUpProgress)) * 100) / 100
          const remText = node.wrapUpRemainingMs !== null ? formatWireDuration(node.wrapUpRemainingMs) : null
          return h('g', {
            'data-mission-topo-wrapup-ring': node.id,
            'aria-label': remText ? topoT(t, 'cockpit.topology.wrapUpLeft', { time: remText }, 'Wrap-up · {time}') : undefined,
          },
            h('circle', {
              cx,
              cy,
              r: TOPO_WRAPUP_RING_R,
              fill: 'var(--dsw-alias-bg-layer-1)',
              stroke: 'var(--dsw-alias-border-l2)',
              strokeWidth: 2.2,
            }),
            h('circle', {
              cx,
              cy,
              r: TOPO_WRAPUP_RING_R,
              fill: 'none',
              stroke: ringColor,
              strokeWidth: 2.4,
              strokeLinecap: 'round',
              strokeDasharray: `${TOPO_WRAPUP_RING_C.toFixed(2)}`,
              strokeDashoffset: `${dashOffset}`,
              transform: `rotate(-90 ${cx} ${cy})`,
            }),
            h('circle', {
              cx,
              cy,
              r: 2.5,
              fill: ringColor,
            }))
        }
        return h('g', { 'aria-hidden': 'true' },
          (node.health === 'active' || node.health === 'stalled')
            ? h('circle', {
              cx,
              cy,
              r: 7.5,
              fill: colors.dot,
              fillOpacity: 0.2,
            })
            : null,
          h('circle', {
            cx,
            cy,
            r: 4,
            fill: colors.dot,
          }))
      }

      const handleNodeActivate = node => {
        if (!node) return
        if (node.taskId && typeof onSelectTask === 'function') {
          onSelectTask(node.taskId)
          return
        }
        if (node.childId && typeof onOpenSubagent === 'function') {
          onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
        }
      }

      const resolveNodeTitle = node => {
        if (!node) return ''
        if (node.titleKey && (node.column !== 2 || !node.workerName)) {
          return topoT(t, node.titleKey, null, node.titleFallback || node.title)
        }
        return node.title || ''
      }

      const renderNode = node => {
        const tone = healthToTone(node.health)
        const colors = topoToneColors(tone)
        const isSelected = Boolean(node.taskId && selectedTaskId && node.taskId === selectedTaskId)
        const isHovered = Boolean(node.taskId && hoveredTaskId && node.taskId === hoveredTaskId)
        const isInteractive = Boolean(
          (node.taskId && typeof onSelectTask === 'function')
          || (node.childId && typeof onOpenSubagent === 'function'),
        )
        const haloClass = node.health === 'active'
          ? 'mp-topo-halo-active'
          : (node.health === 'wrapup' || node.health === 'warn'
            ? 'mp-topo-halo-warn'
            : (node.health === 'stalled' || node.health === 'error' ? 'mp-topo-halo-error' : null))

        const resolvedTitle = resolveNodeTitle(node)

        const tooltipParts = [
          resolvedTitle,
          node.subtitle || null,
          node.personaText || null,
          node.routeModel || null,
          node.currentTool ? `${node.currentTool}${node.currentToolTarget ? ` · ${node.currentToolTarget}` : ''}` : null,
          node.idleText ? topoT(t, 'cockpit.topology.idleAge', { time: node.idleText }, 'idle {time}') : null,
          node.wrapUpRemainingMs !== null && node.wrapUpProgress !== null
            ? topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(node.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}')
            : null,
        ].filter(Boolean)

        const nodeClasses = [
          'mp-topo-node',
          isInteractive ? 'mp-topo-node-clickable' : null,
          isSelected ? 'mp-topo-node-selected' : null,
          isHovered ? 'mp-topo-node-hovered' : null,
        ].filter(Boolean).join(' ')

        const cardStroke = isSelected || isHovered
          ? 'var(--dsw-alias-state-business-primary)'
          : colors.stroke

        const contentChildren = []

        if (node.kind === 'lead') {
          const phaseLabel = mission ? missionPhaseText(mission, t) : topoT(t, 'cockpit.topology.leadStandby', null, 'Standby')
          const phasePill = renderSvgPill(node.x + 12, node.y + 34, node.w - 24, phaseLabel, tone)
          let alertPill = null
          if (node.blocked) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadBlocked', null, 'Blocked'), 'error')
          } else if (node.paused) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadPaused', null, 'Paused'), 'warn')
          } else if (node.awaitingClarification) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadClarification', null, 'Awaiting clarification'), 'warn')
          } else if (node.pendingReapproval) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, topoT(t, 'cockpit.topology.leadReapproval', null, 'Re-approval needed'), 'warn')
          } else if (node.totalTasks > 0) {
            alertPill = renderSvgPill(node.x + 12, node.y + 56, node.w - 24, `${node.doneTasks}/${node.totalTasks} tasks`, node.doneTasks === node.totalTasks ? 'done' : 'idle')
          }
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 12,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 19)),
            phasePill?.element || null,
            alertPill?.element || null,
            node.subtitle
              ? h('text', {
                key: 'sub',
                x: node.x + 12,
                y: node.y + 92,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(node.subtitle, 24))
              : null,
            h('text', {
              key: 'meta',
              x: node.x + 12,
              y: node.y + 109,
              fontSize: 9.5,
              fill: 'var(--dsw-alias-label-tertiary)',
            }, clipTopoText(
              node.routeModel || topoT(t, 'cockpit.topology.activeCount', { count: model.activeCount }, '{count} active'),
              25,
            )),
          )
        } else if (node.kind === 'integration') {
          const intCountPill = renderSvgPill(
            node.x + 12,
            node.y + 72,
            node.w - 24,
            node.integratedCount > 0
              ? topoT(t, 'cockpit.topology.integrationCount', { count: node.integratedCount }, '{count} integrated')
              : topoT(t, 'cockpit.topology.integrationPending', null, 'Awaiting commits'),
            node.integratedCount > 0 ? 'done' : 'idle',
          )
          const issuePill = node.outOfScopeCount > 0
            ? renderSvgPill(
              node.x + 12,
              node.y + 94,
              node.w - 24,
              topoT(t, 'cockpit.topology.integrationOutOfScope', { count: node.outOfScopeCount }, '{count} out-of-scope'),
              'error',
            )
            : (node.conflictCount > 0
              ? renderSvgPill(
                node.x + 12,
                node.y + 94,
                node.w - 24,
                topoT(t, 'cockpit.topology.integrationConflicts', { count: node.conflictCount }, '{count} conflicts'),
                'warn',
              )
              : null)
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 17)),
            h('text', {
              key: 'branch',
              x: node.x + 12,
              y: node.y + 41,
              fontSize: 9.5,
              fontFamily: 'monospace',
              fill: 'var(--dsw-alias-label-secondary)',
            }, clipTopoText(node.subtitle || 'integration', 20)),
            h('text', {
              key: 'sha',
              x: node.x + 12,
              y: node.y + 57,
              fontSize: 9.5,
              fontFamily: 'monospace',
              fill: 'var(--dsw-alias-label-tertiary)',
            }, node.headSha ? `HEAD ${node.headSha}` : 'HEAD —'),
            intCountPill?.element || null,
            issuePill?.element || null,
          )
        } else if (node.kind === 'plan_review') {
          const statusLabel = node.hasPendingReview
            ? topoT(t, 'cockpit.topology.planReviewPending', null, 'Awaiting approval')
            : (node.approved
              ? topoT(t, 'cockpit.topology.planReviewApproved', { version: node.planVersion || 1 }, 'Approved · v{version}')
              : topoT(t, 'cockpit.topology.planReviewDrafting', { count: node.taskCount }, 'Drafting · {count} tasks'))
          const statusPill = renderSvgPill(node.x + 12, node.y + 50, node.w - 24, statusLabel, tone)
          const hashPill = node.subtitle
            ? renderSvgPill(node.x + 12, node.y + 74, node.w - 24, node.subtitle, 'idle')
            : null
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 12,
              y: node.y + 21,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 17)),
            statusPill?.element || null,
            hashPill?.element || null,
          )
        } else if (node.column === 4) {
          let pillText = node.currentTool || node.badge
          let pillTone = node.currentTool ? 'active' : tone
          if (!node.currentTool) {
            if (node.badge === 'RUNNING') pillText = topoT(t, 'cockpit.topology.statusRunning', null, 'Running')
            else if (node.badge === 'SINGLE') {
              pillText = topoT(t, 'cockpit.topology.statusSingle', null, 'Single mode')
              pillTone = 'idle'
            } else if (node.badge === 'SKIPPED') {
              pillText = topoT(t, 'cockpit.topology.statusSkipped', null, 'Skipped')
              pillTone = 'idle'
            } else if (!pillText) {
              if (node.singleMode) pillText = topoT(t, 'cockpit.topology.statusSingle', null, 'Single mode')
              else if (node.skipped) pillText = topoT(t, 'cockpit.topology.statusSkipped', null, 'Skipped')
              else pillText = topoT(t, 'cockpit.topology.statusIdle', null, 'Standby')
              pillTone = 'idle'
            }
          }
          const primaryPill = renderSvgPill(
            node.x + 11,
            node.y + 49,
            node.budgetText ? node.w - 60 : node.w - 22,
            pillText,
            pillTone,
            node.currentTool ? { 'data-mission-topo-tool': node.id } : null,
          )
          const budgetPill = node.budgetText
            ? renderSvgPill(node.x + node.w - 44, node.y + 49, 36, node.budgetText, 'idle')
            : null
          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 11,
              y: node.y + 20,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, 16)),
            node.subtitle
              ? h('text', {
                key: 'sub',
                x: node.x + 11,
                y: node.y + 37,
                fontSize: 9.5,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(node.subtitle, 20))
              : null,
            primaryPill?.element || null,
            budgetPill?.element || null,
          )
        } else {
          // Column 2: Active & Recent Agents / Workers / Scouts / Advisor
          const showMiniChat = Boolean(node.taskId && node.childId && typeof onOpenSubagent === 'function')
          const isCompactCard = node.w < 224
          const titleMax = isCompactCard
            ? (showMiniChat ? 17 : 21)
            : (showMiniChat ? 21 : 25)
          const subMax = Math.max(20, Math.floor((node.w - 22) / 6.2))
          const subtitleText = node.subtitleKey && !node.subtitle
            ? topoT(t, node.subtitleKey, null, node.subtitleFallback || '')
            : (node.subtitle || node.personaText || node.routeModel || '')

          let leftPill = null
          let rightPill = null
          let cursorX = node.x + 11
          const maxPillRowW = node.w - 22

          if (node.currentTool) {
            leftPill = renderSvgPill(cursorX, node.y + 41, Math.min(118, maxPillRowW), node.currentTool, 'active', {
              'data-mission-topo-tool': node.id,
            })
            if (leftPill) cursorX += leftPill.width + 6
          }

          let secondaryText = null
          let secondaryTone = tone
          if (node.health === 'stalled') {
            secondaryText = node.idleText
              ? `${topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled')} · ${node.idleText}`
              : topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled')
            secondaryTone = 'error'
          } else if (node.health === 'wrapup' && node.wrapUpRemainingMs !== null) {
            secondaryText = topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(node.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}')
            secondaryTone = 'warn'
          } else if (node.health === 'warn' && node.idleText) {
            secondaryText = `${topoT(t, 'cockpit.topology.statusSlow', null, 'Slow')} · ${node.idleText}`
            secondaryTone = 'warn'
          } else if (node.badge) {
            secondaryText = node.badge
            secondaryTone = node.badge === 'CONFLICT' || node.badge === 'BLOCKED'
              ? 'warn'
              : (node.badge === 'OUT OF SCOPE' || node.badge === 'FAILED' ? 'error' : tone)
          } else if (node.personaText && !leftPill) {
            secondaryText = node.personaText
            secondaryTone = 'active'
          } else if (node.routeModel && !leftPill) {
            secondaryText = node.routeModel
            secondaryTone = 'idle'
          } else if (!leftPill) {
            secondaryText = node.isRunning
              ? topoT(t, 'cockpit.topology.statusRunning', null, 'Running')
              : (node.health === 'done'
                ? topoT(t, 'cockpit.topology.legendDone', null, 'Done')
                : topoT(t, 'cockpit.topology.statusIdle', null, 'Standby'))
          }

          const remW = (node.x + node.w - 11) - cursorX
          if (secondaryText && remW >= 34) {
            rightPill = renderSvgPill(cursorX, node.y + 41, remW, secondaryText, secondaryTone)
          }

          contentChildren.push(
            h('text', {
              key: 'title',
              x: node.x + 11,
              y: node.y + 18,
              fontSize: 11.5,
              fontWeight: 700,
              fill: 'var(--dsw-alias-label-primary)',
            }, clipTopoText(resolvedTitle, titleMax)),
            subtitleText
              ? h('text', {
                key: 'sub',
                x: node.x + 11,
                y: node.y + 33,
                fontSize: 9.8,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipTopoText(subtitleText, subMax))
              : null,
            leftPill?.element || null,
            rightPill?.element || null,
            showMiniChat
              ? h('g', {
                key: 'mini-chat',
                className: 'mp-topo-node-clickable',
                role: 'button',
                tabIndex: 0,
                'aria-label': topoT(t, 'cockpit.topology.actionChat', null, 'Chat'),
                'data-mission-topo-chat': node.childId,
                onClick: event => {
                  event?.stopPropagation?.()
                  onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
                },
                onKeyDown: event => {
                  if (event?.key === 'Enter' || event?.key === ' ') {
                    event.preventDefault?.()
                    event.stopPropagation?.()
                    onOpenSubagent(node.childId, node.subagentMode || 'one-shot')
                  }
                },
              },
                h('rect', {
                  x: node.x + node.w - 46,
                  y: node.y + 7,
                  width: 18,
                  height: 16,
                  rx: 4,
                  fill: 'var(--dsw-alias-bg-layer-3)',
                  stroke: 'var(--dsw-alias-border-l2)',
                  strokeWidth: 0.8,
                }),
                h('text', {
                  x: node.x + node.w - 37,
                  y: node.y + 18.5,
                  textAnchor: 'middle',
                  fontSize: 9.5,
                  fill: 'var(--dsw-alias-label-primary)',
                }, '💬'))
              : null,
          )
        }

        return h('g', {
          key: node.id,
          className: nodeClasses,
          'data-mission-topo-node': node.id,
          'data-mission-topo-kind': node.kind,
          'data-mission-topo-health': node.health,
          'data-highlighted': (isSelected || isHovered) ? 'true' : undefined,
          role: isInteractive ? 'button' : undefined,
          tabIndex: isInteractive ? 0 : undefined,
          'aria-label': tooltipParts.join(' · '),
          onMouseEnter: node.taskId && typeof onHoverTask === 'function' ? () => onHoverTask(node.taskId) : undefined,
          onMouseLeave: node.taskId && typeof onHoverTask === 'function' ? () => onHoverTask(null) : undefined,
          onClick: isInteractive ? () => handleNodeActivate(node) : undefined,
          onKeyDown: isInteractive
            ? event => {
              if (event?.key === 'Enter' || event?.key === ' ') {
                event.preventDefault?.()
                handleNodeActivate(node)
              }
            }
            : undefined,
        },
          h('title', null, tooltipParts.join(' · ')),
          haloClass
            ? h('rect', {
              className: haloClass,
              x: node.x - 3,
              y: node.y - 3,
              width: node.w + 6,
              height: node.h + 6,
              rx: 12,
              fill: 'none',
              stroke: colors.stroke,
              strokeWidth: 1.8,
              strokeOpacity: 0.45,
            })
            : null,
          h('rect', {
            x: node.x,
            y: node.y,
            width: node.w,
            height: node.h,
            rx: 10,
            fill: 'var(--dsw-alias-bg-layer-2)',
            stroke: cardStroke,
            strokeWidth: isSelected ? 2 : (isHovered ? 1.8 : 1.25),
          }),
          tone !== 'idle'
            ? h('rect', {
              x: node.x,
              y: node.y,
              width: node.w,
              height: node.h,
              rx: 10,
              fill: colors.fill,
              fillOpacity: colors.fillOpacity * 0.35,
              pointerEvents: 'none',
            })
            : null,
          h('rect', {
            x: node.x + 2.5,
            y: node.y + 6,
            width: 3.5,
            height: node.h - 12,
            rx: 1.8,
            fill: colors.dot,
          }),
          renderStatusIndicator(node, colors),
          ...contentChildren)
      }

      const feedAgents = model.nodes.filter(n => (
        n.column !== 1
        && n.column !== 3
        && n.kind !== 'host_gate'
        && (n.isRunning || n.health === 'stalled' || n.health === 'warn' || n.health === 'wrapup')
      ))
      const latestEvents = model.recentEvents.slice(-5).reverse()
      const showFeed = feedAgents.length > 0 || latestEvents.length > 0

      return h('section', {
        className: 'mp-topo-shell',
        'data-mission-topology': '',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          padding: '12px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-topo-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, topoT(t, 'cockpit.topology.heading', null, 'Live Agent Topology')),
            h('span', {
              style: model.activeCount > 0 ? { ...S.pill, ...S.pillActive } : S.pill,
              'data-mission-topo-active-count': String(model.activeCount),
            }, topoT(t, 'cockpit.topology.activeCount', { count: model.activeCount }, '{count} active')),
            model.stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                'data-mission-topo-stalled-count': String(model.stalledCount),
              }, topoT(t, 'cockpit.topology.stalledCount', { count: model.stalledCount }, '{count} stalled'))
              : null),
          h('div', { style: { ...S.row, gap: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-business-primary)' } }),
              topoT(t, 'cockpit.topology.legendActive', null, 'Active')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-warn-label)' } }),
              topoT(t, 'cockpit.topology.legendWrapup', null, 'Wrap-up')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-error-primary)' } }),
              topoT(t, 'cockpit.topology.legendWarn', null, 'Warn / Stall')),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary)' } }),
              topoT(t, 'cockpit.topology.legendDone', null, 'Done')))),
        h(FlowViewport, {
          contentWidth: model.width,
          contentHeight: model.height,
          ariaLabel: topoT(t, 'cockpit.topology.svgAria', null, 'Mission live agent orchestration topology'),
          dataAttr: 'topology',
          defaultExpanded,
          extraControls: canToggleAllFlows
            ? h('button', {
              type: 'button',
              className: 'mp-control mp-flow-zoom-btn',
              style: {
                border: '1px solid var(--dsw-alias-border-l2)',
                background: !compactMode ? 'var(--dsw-alias-state-business-tertiary)' : 'var(--dsw-alias-bg-layer-2)',
                color: !compactMode ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-secondary)',
                height: '26px',
                padding: '0 8px',
              },
              'aria-pressed': !compactMode,
              'data-mission-topo-show-all': compactMode ? 'compact' : 'all',
              title: topoT(t, 'cockpit.topology.toggleAllFlowsTitle', null, 'Toggle between all task flows and compact priority view'),
              onClick: () => setCompactMode(cur => !cur),
            }, compactMode
              ? topoT(t, 'cockpit.topology.showAllFlows', { shown: shownCol2Count, total: totalTasksCount }, 'Show all ({shown}/{total})')
              : topoT(t, 'cockpit.topology.allFlowsActive', { total: totalTasksCount }, 'All flows ({total})'))
            : null,
          t,
          renderContent: ({ scaledWidth, scaledHeight }) => h('svg', {
          className: 'mp-topo-svg mp-flow-svg-frame',
          width: scaledWidth,
          height: scaledHeight,
          viewBox: `0 0 ${model.width} ${model.height}`,
          preserveAspectRatio: 'xMidYMid meet',
          role: 'img',
          'aria-label': topoT(t, 'cockpit.topology.svgAria', null, 'Mission live agent orchestration topology'),
          'data-mission-topology-svg': '',
          'data-mission-topo-pool-cols': String(model.col2SubCols || 1),
        },
          h('defs', null,
            h('pattern', {
              id: `${idPrefix}-grid`,
              width: 20,
              height: 20,
              patternUnits: 'userSpaceOnUse',
            },
              h('circle', {
                cx: 2,
                cy: 2,
                r: 1,
                fill: 'var(--dsw-alias-border-l2)',
                fillOpacity: 0.45,
              })),
            h('filter', {
              id: `${idPrefix}-glow`,
              x: '-20%',
              y: '-20%',
              width: '140%',
              height: '140%',
            },
              h('feGaussianBlur', { stdDeviation: '2.2', result: 'blur' }),
              h('feMerge', null,
                h('feMergeNode', { in: 'blur' }),
                h('feMergeNode', { in: 'SourceGraphic' }))),
            ...['idle', 'active', 'done', 'warn', 'error'].map(toneKey => {
              const c = topoToneColors(toneKey)
              return h('marker', {
                key: `mk-${toneKey}`,
                id: `${idPrefix}-arrow-${toneKey}`,
                viewBox: '0 0 8 7',
                refX: 7,
                refY: 3.5,
                markerWidth: 7,
                markerHeight: 6,
                orient: 'auto',
              },
                h('path', {
                  d: 'M 0 0.6 L 7.4 3.5 L 0 6.4 Z',
                  fill: toneKey === 'idle' ? 'var(--dsw-alias-border-l3)' : c.stroke,
                }))
            })),
          h('rect', {
            x: 0,
            y: 0,
            width: model.width,
            height: model.height,
            fill: `url(#${idPrefix}-grid)`,
          }),
          ...columnHeaders.map((col, idx) => h('text', {
            key: `col-hdr-${idx}`,
            x: col.x,
            y: 22,
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: '0.04em',
            fill: 'var(--dsw-alias-label-tertiary)',
          }, String(col.text || '').toUpperCase())),
          model.poolFrame
            ? h('g', { 'data-mission-topo-pool-frame': String(model.poolFrame.count) },
              h('title', null, topoT(t, 'cockpit.topology.workerPoolFrame', { count: model.poolFrame.count }, 'Worker Pool · {count} flows')),
              h('rect', {
                x: model.poolFrame.x,
                y: model.poolFrame.y,
                width: model.poolFrame.w,
                height: model.poolFrame.h,
                rx: 12,
                fill: 'var(--dsw-alias-bg-layer-2)',
                fillOpacity: 0.45,
                stroke: 'var(--dsw-alias-border-l2)',
                strokeWidth: 1.25,
                strokeDasharray: '5 4',
              }))
            : null,
          h('g', { 'data-mission-topo-edges': '' },
            ...model.edges.map(edge => {
              const c = topoToneColors(edge.tone)
              const matchesFocus = id => Boolean(
                id && (edge.taskId === id || (Array.isArray(edge.taskIds) && edge.taskIds.includes(id))),
              )
              const isTaskHighlight = matchesFocus(hoveredTaskId) || matchesFocus(selectedTaskId)
              const baseStroke = isTaskHighlight
                ? 'var(--dsw-alias-state-business-primary)'
                : (edge.tone === 'idle' ? 'var(--dsw-alias-border-l3)' : c.stroke)
              const baseMarker = `url(#${idPrefix}-arrow-${isTaskHighlight ? 'active' : edge.tone})`
              const labelText = edge.labelKey
                ? topoT(t, edge.labelKey, null, edge.labelFallback || '')
                : null
              return h('g', {
                key: edge.id,
                'data-mission-topo-edge': edge.id,
                'data-pulsing': edge.pulsing ? 'true' : undefined,
              },
                h('path', {
                  d: edge.path,
                  fill: 'none',
                  stroke: baseStroke,
                  strokeWidth: isTaskHighlight ? 2.2 : (edge.active ? 1.7 : 1.25),
                  strokeOpacity: isTaskHighlight ? 0.95 : (edge.active ? 0.68 : 0.42),
                  strokeDasharray: (edge.kind === 'validation_handoff' && !edge.active) ? '4 4' : undefined,
                  markerEnd: baseMarker,
                }),
                edge.pulsing
                  ? h('path', {
                    className: 'mp-topo-edge-flow',
                    d: edge.path,
                    fill: 'none',
                    stroke: baseStroke,
                    strokeWidth: 2.4,
                    strokeDasharray: '6 8',
                    strokeLinecap: 'round',
                    filter: `url(#${idPrefix}-glow)`,
                  })
                  : null,
                labelText && Number.isFinite(edge.labelX) && Number.isFinite(edge.labelY)
                  ? h('text', {
                    x: edge.labelX,
                    y: edge.labelY,
                    textAnchor: 'middle',
                    fontSize: 9,
                    fontWeight: 600,
                    fill: edge.active ? baseStroke : 'var(--dsw-alias-label-tertiary)',
                  }, labelText)
                  : null)
            })),
          h('g', { 'data-mission-topo-nodes': '' },
            ...model.nodes.map(renderNode))),
        }),
        showFeed
          ? h('div', {
            className: 'mp-topo-feed',
            'data-mission-topo-feed': '',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-layer-2)',
              minWidth: 0,
            },
          },
            feedAgents.length > 0
              ? h('div', {
                className: 'mp-topo-feed-agents',
                style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 },
              },
                h('span', { style: { ...S.label, fontWeight: 600 } },
                  topoT(t, 'cockpit.topology.feedAgentsHeading', null, 'Live & Stalled Agents')),
                ...feedAgents.map(agent => {
                  const tone = healthToTone(agent.health)
                  const colors = topoToneColors(tone)
                  const targetId = agent.rescueTarget || agent.runId || agent.taskId || agent.childId || agent.id
                  const rescueStyle = agent.health === 'stalled'
                    ? { ...S.buttonCompact, ...S.pillError }
                    : (agent.health === 'warn' || agent.health === 'wrapup'
                      ? { ...S.buttonCompact, ...S.pillWarn }
                      : S.buttonCompact)
                  return h('div', {
                    key: `feed-agent-${agent.id}`,
                    className: 'mp-topo-feed-agent',
                    'data-mission-topo-feed-agent': agent.id,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      padding: '4px 8px',
                      borderRadius: '6px',
                      border: '1px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-layer-1)',
                    },
                  },
                    h('div', { style: { ...S.row, gap: '6px', minWidth: 0 } },
                      h('span', { style: { ...S.dot, background: colors.dot }, 'aria-hidden': 'true' }),
                      h('strong', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-primary)' } }, resolveNodeTitle(agent)),
                      agent.currentTool
                        ? h('span', { style: { ...S.pill, ...S.pillActive, fontFamily: 'monospace' } }, agent.currentTool)
                        : null,
                      agent.health === 'stalled'
                        ? h('span', { style: stallStateStyle('stalled') }, topoT(t, 'cockpit.topology.statusStalled', null, 'Stalled'))
                        : (agent.health === 'wrapup' && agent.wrapUpRemainingMs !== null
                          ? h('span', { style: { ...S.pill, ...S.pillWarn } },
                            topoT(t, 'cockpit.topology.wrapUpLeft', { time: formatWireDuration(agent.wrapUpRemainingMs) || '0s' }, 'Wrap-up · {time}'))
                          : (agent.health === 'warn'
                            ? h('span', { style: stallStateStyle('warning') }, topoT(t, 'cockpit.topology.statusSlow', null, 'Slow'))
                            : null)),
                      agent.idleText
                        ? h('span', { style: S.pill }, topoT(t, 'cockpit.topology.idleAge', { time: agent.idleText }, 'idle {time}'))
                        : null,
                      agent.startedAt
                        ? h(ElapsedTime, { startedAt: agent.startedAt, active: agent.isRunning, style: S.pill })
                        : null),
                    h('div', { style: { ...S.row, gap: '5px' } },
                      agent.taskId && typeof onSelectTask === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          'data-mission-topo-feed-inspect': agent.taskId,
                          onClick: () => onSelectTask(agent.taskId),
                        }, topoT(t, 'cockpit.topology.actionInspect', null, 'Inspect'))
                        : null,
                      agent.childId && typeof onOpenSubagent === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: { ...S.buttonCompact, ...S.dockBtnAccent },
                          'data-mission-topo-feed-chat': agent.childId,
                          onClick: () => onOpenSubagent(agent.childId, agent.subagentMode || 'one-shot'),
                        }, topoT(t, 'cockpit.topology.actionChat', null, 'Chat'))
                        : null,
                      typeof onRescue === 'function' && targetId
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: rescueStyle,
                          disabled: Boolean(pending),
                          'data-mission-topo-rescue': targetId,
                          'aria-label': topoT(t, 'cockpit.topology.actionRescueAria', { target: targetId }, 'Rescue {target}'),
                          onClick: () => onRescue(targetId),
                        }, topoT(t, 'cockpit.topology.actionRescue', null, 'Rescue'))
                        : null))
                }))
              : null,
            latestEvents.length > 0
              ? h('div', {
                className: 'mp-topo-feed-events',
                style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
              },
                h('span', { style: { ...S.label, fontWeight: 600 } },
                  topoT(t, 'cockpit.topology.feedEventsHeading', null, 'Live Pulse Feed')),
                ...latestEvents.map((ev, idx) => {
                  const ageMs = ev.at > 0 ? Math.max(0, nowMs - ev.at) : null
                  const ageText = ageMs === null
                    ? null
                    : (ageMs < 2_000
                      ? topoT(t, 'cockpit.topology.eventJustNow', null, 'just now')
                      : topoT(t, 'cockpit.topology.eventAgo', { time: formatWireDuration(ageMs) || '1s' }, '{time} ago'))
                  const kindLabel = topoT(t, `cockpit.topology.eventKind.${ev.kind}`, null, ev.kind.replace(/_/g, ' '))
                  return h('div', {
                    key: ev.id || `ev-${idx}`,
                    className: 'mp-topo-feed-event',
                    'data-mission-topo-event': ev.id || String(idx),
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      fontSize: '11px',
                      color: 'var(--dsw-alias-label-secondary)',
                    },
                  },
                    h('div', { style: { ...S.row, gap: '6px', minWidth: 0 } },
                      h('span', { style: topoEventToneStyle(ev) }, kindLabel),
                      ev.from && ev.to
                        ? h('span', { style: { fontFamily: 'monospace', fontSize: '10.5px', color: 'var(--dsw-alias-label-primary)' } }, `${ev.from} → ${ev.to}`)
                        : null,
                      ev.label
                        ? h('span', { style: { overflowWrap: 'anywhere' } }, clipTopoText(ev.label, 96))
                        : null,
                      ev.taskId && typeof onSelectTask === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.chipBtn,
                          onClick: () => onSelectTask(ev.taskId),
                        }, ev.taskId)
                        : null,
                      ev.childId && !ev.taskId && typeof onOpenSubagent === 'function'
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.chipBtn,
                          onClick: () => onOpenSubagent(ev.childId, 'one-shot'),
                        }, topoT(t, 'cockpit.topology.actionChat', null, 'Chat'))
                        : null),
                    ageText
                      ? h('span', { style: { fontSize: '10.5px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' } }, ageText)
                      : null)
                }))
              : null)
          : null)
    }
