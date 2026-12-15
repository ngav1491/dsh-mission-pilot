    function MissionArtifactTab({ ctx, sessionId, useResource, useTabInfo, t: propT }) {
      const t = useMissionT(ctx, propT)
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const address = info?.tab?.navigation?.address ?? ''
      const parsed = parseMissionArtifactAddress(address)
      // Call the hook unconditionally: navigating between a valid and invalid
      // address must not change React's hook order.
      const baseResource = typeof useResource === 'function' ? useResource(address || '') : null
      const foreign = Boolean(parsed && sessionId && parsed.sessionId !== sessionId)
      const [override, setOverride] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [rawMode, setRawMode] = React.useState(false)
      const [copyStatus, setCopyStatus] = React.useState(null)
      const mountedRef = React.useRef(true)
      const abortRef = React.useRef(null)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          try { abortRef.current?.abort?.() } catch { /* ignore */ }
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      React.useEffect(() => {
        setOverride(null)
        setRefreshing(false)
        setCopyStatus(null)
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        abortRef.current = null
      }, [address])

      const canFetchRefresh = Boolean(parsed && !foreign && typeof fetch === 'function')
      const canHostReload = typeof info?.tab?.actions?.reload === 'function'
      const canRefresh = Boolean(parsed && !foreign && (canFetchRefresh || canHostReload))

      const doRefresh = React.useCallback(async () => {
        if (!parsed || foreign) return
        if (typeof info?.tab?.actions?.reload === 'function') {
          try { info.tab.actions.reload() } catch { /* ignore */ }
        }
        if (typeof fetch !== 'function') return
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        setRefreshing(true)
        const res = await fetchMissionArtifact(parsed, { signal: controller?.signal })
        if (!mountedRef.current || controller?.signal?.aborted) return
        setRefreshing(false)
        if (res.ok) {
          setOverride({
            address,
            status: 'live',
            value: { ...res.value, address, kind: parsed.kind, sessionId: parsed.sessionId },
            failure: null,
          })
        } else {
          setOverride({
            address,
            status: 'failed',
            value: null,
            failure: { error: { message: res.error?.message || '' } },
          })
        }
      }, [address, foreign, info, parsed?.sessionId, parsed?.kind, parsed?.name])

      React.useEffect(() => {
        const bind = info?.tab?.actions?.bindCommands
        if (typeof bind !== 'function' || !canRefresh) return undefined
        const release = bind({ refresh: () => { void doRefresh() } })
        return () => { try { release?.() } catch { /* ignore */ } }
      }, [info, canRefresh, doRefresh])

      const resource = override && override.address === address ? override : baseResource
      const isMarkdown = Boolean(parsed && parsed.kind !== 'tasks' && !(parsed.kind === 'report' && typeof parsed.name === 'string' && parsed.name.endsWith('.log')))
      const formattedText = resource?.value?.text ? formatArtifactText(parsed?.kind, resource.value.text) : ''
      const updatedTime = formatArtifactTimestamp(resource?.value?.updatedAt, activeLocaleOf(ctx))

      const handleCopy = async () => {
        if (!formattedText) return
        const ok = await copyToClipboard(formattedText)
        if (!mountedRef.current) return
        setCopyStatus(ok ? 'ok' : 'fail')
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopyStatus(null)
          }, 2000)
        }
      }

      return h('div', { style: S.boardShell, 'data-mission-artifact': foreign ? 'foreign' : (parsed?.kind ?? 'invalid') },
        h('div', { style: S.boardHeader },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
            h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, formatArtifactTabTitleText(parsed, t)),
            h('div', { style: S.row },
              isMarkdown && formattedText
                ? h('div', { style: S.segmented, role: 'group', 'aria-label': t('artifact.viewRendered') },
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    'aria-pressed': !rawMode,
                    style: !rawMode ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setRawMode(false),
                  }, t('artifact.viewRendered')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    'aria-pressed': rawMode,
                    style: rawMode ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setRawMode(true),
                  }, t('artifact.viewRaw')))
                : null,
              formattedText
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-artifact-copy': '',
                  onClick: () => { void handleCopy() },
                }, copyStatus === 'ok' ? t('artifact.copied') : copyStatus === 'fail' ? t('artifact.copyFailed') : t('artifact.copy'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: !canRefresh || refreshing || resource?.status === 'loading',
                title: canRefresh ? t('artifact.refresh') : t('artifact.refreshUnavailable'),
                onClick: () => { void doRefresh() },
              }, refreshing ? t('artifact.refreshing') : t('artifact.refresh')))),
          parsed
            ? h('div', { style: S.row },
              h('span', { style: S.note }, `${parsed.kind}${parsed.name ? ` · ${parsed.name}` : ''}`),
              updatedTime
                ? h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.updatedAt', { time: updatedTime }))
                : null)
            : h('p', { style: S.error, role: 'alert' }, t('artifact.errorInvalid'))),
        h('div', { style: S.boardScroll, 'data-mission-artifact-scroll': '' },
          h('div', { style: S.boardInner },
            foreign
              ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
              : !resource ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                : resource.status === 'loading'
                  ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.loading'))
                  : resource.status === 'none'
                    ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                    : resource.status === 'failed'
                      ? h('p', { style: S.error, role: 'alert' }, t('artifact.failed', { message: resource.failure?.error?.message || '' }))
                      : !formattedText
                        ? h('p', { style: S.note }, t('artifact.empty'))
                        : isMarkdown
                          ? renderMarkdownBlock({ text: formattedText, raw: rawMode, t })
                          : h('pre', {
                            role: 'region',
                            'aria-live': 'polite',
                            style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
                          }, formattedText))))
    }

    function MissionArtifactTabTitle({ ctx, useTabInfo, tab, address: propAddress, t: propT }) {
      const t = useMissionT(ctx, propT)
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const address = info?.tab?.navigation?.address ?? tab?.navigation?.address ?? propAddress ?? ''
      const parsed = parseMissionArtifactAddress(address)
      return h('span', null, formatArtifactTabTitleText(parsed, t))
    }

    function BoardSection({ id, sessionId, title, badge, open, onToggle, children }) {
      const panelId = usePanelId(`mp-board-section-${id}`, sessionId)
      const isOpen = Boolean(open)
      return h('section', { style: S.section, 'data-mission-board-section': id },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.disclosure,
          'data-mission-board-toggle': id,
          'aria-expanded': isOpen,
          'aria-controls': isOpen ? panelId : undefined,
          onClick: onToggle,
        },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
            h('span', null, title),
            badge || null),
          h('span', { 'aria-hidden': true }, isOpen ? '▾' : '▸')),
        isOpen
          ? h('div', { id: panelId, style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, children)
          : null)
    }
