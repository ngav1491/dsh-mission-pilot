    function MissionArtifactTab({ ctx, sessionId, useResource, useTabInfo, t: propT }) {
      const t = useMissionT(ctx, propT)
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const address = info?.tab?.navigation?.address ?? ''
      const parsed = parseMissionArtifactAddress(address)
      // Call the hook unconditionally: navigating between a valid and invalid
      // address must not change React's hook order.
      const resource = typeof useResource === 'function' ? useResource(address || '') : null
      const foreign = Boolean(parsed && sessionId && parsed.sessionId !== sessionId)
      const canReload = typeof info?.tab?.actions?.reload === 'function'
      const updatedTime = formatArtifactTimestamp(resource?.value?.updatedAt, activeLocaleOf(ctx))
      return h('div', { style: S.boardWrap, 'data-mission-artifact': foreign ? 'foreign' : (parsed?.kind ?? 'invalid') },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('p', { style: S.title }, formatArtifactTabTitleText(parsed, t)),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: !canReload || resource?.status === 'loading',
            title: canReload ? t('artifact.refresh') : t('artifact.refreshUnavailable'),
            onClick: () => { info?.tab?.actions?.reload?.() },
          }, t('artifact.refresh'))),
        parsed
          ? h('div', { style: S.row },
            h('span', { style: S.note }, `${parsed.kind}${parsed.name ? ` · ${parsed.name}` : ''}`),
            updatedTime
              ? h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.updatedAt', { time: updatedTime }))
              : null)
          : h('p', { style: S.error, role: 'alert' }, t('artifact.errorInvalid')),
        foreign
          ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
          : !resource ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
            : resource.status === 'loading'
              ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('artifact.loading'))
              : resource.status === 'none'
                ? h('p', { style: S.error, role: 'alert' }, t('artifact.unavailable'))
                : resource.status === 'failed'
                  ? h('p', { style: S.error, role: 'alert' }, t('artifact.failed', { message: resource.failure?.error?.message || '' }))
                  : !resource.value?.text
                    ? h('p', { style: S.note }, t('artifact.empty'))
                    : h('pre', {
                      role: 'region',
                      'aria-live': 'polite',
                      style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
                    }, formatArtifactText(parsed?.kind, resource.value.text)))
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
