    function formatRouteLabel(route) {
      if (!route) return null
      if (typeof route === 'string') return route.trim() || null
      if (typeof route === 'object') {
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        if (!provider && !model) return null
        const base = provider && model ? `${provider}/${model}` : (model || provider)
        const effort = route.reasoningEffort ? `@${route.reasoningEffort}` : ''
        const priority = Number.isInteger(route.priority) ? ` (#${route.priority})` : ''
        return `${base}${effort}${priority}`
      }
      return null
    }

    function formatDateTime(value, localeId) {
      if (value === null || value === undefined || value === '') return null
      try {
        const d = new Date(value)
        if (Number.isNaN(d.getTime())) return String(value)
        return d.toLocaleString(normalizeLocaleId(localeId) === 'vi' ? 'vi-VN' : 'en-US')
      } catch {
        return String(value)
      }
    }

    function useLiveActivity(sessionId, active) {
      const [activity, setActivity] = React.useState(null)

      React.useEffect(() => {
        if (!active || !sessionId || typeof fetch !== 'function') {
          setActivity(null)
          return undefined
        }
        let disposed = false
        let controller = null

        const poll = async () => {
          if (disposed) return
          try { controller?.abort?.() } catch { /* ignore */ }
          controller = typeof AbortController === 'function' ? new AbortController() : null
          try {
            const response = await fetch(LIVE_ACTIVITY_ROUTE, {
              method: 'POST',
              ...(controller ? { signal: controller.signal } : {}),
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId }),
            })
            if (disposed || controller?.signal?.aborted) return
            if (!response.ok) return
            const result = await response.json()
            if (disposed || controller?.signal?.aborted) return
            if (result && result.ok) {
              setActivity(result)
            }
          } catch {
            // Graceful degradation on 404/network/abort.
          }
        }

        void poll()
        const handle = setTickInterval ? setTickInterval(() => { void poll() }, 2000) : null
        return () => {
          disposed = true
          if (handle !== null && clearTickInterval) clearTickInterval(handle)
          try { controller?.abort?.() } catch { /* ignore */ }
        }
      }, [sessionId, active])

      return activity
    }

    function useChildSessionUsage(sessions, childIds, refreshTick = 0) {
      const listStore = sessions?.list
        && typeof sessions.list.subscribe === 'function'
        && typeof sessions.list.getSnapshot === 'function'
        ? sessions.list
        : NOOP_STORE
      const snapshot = React.useSyncExternalStore(
        React.useCallback(cb => listStore.subscribe(cb), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
      )
      const lastRefreshRef = React.useRef(new Map())
      const idsKey = Array.isArray(childIds) ? childIds.filter(Boolean).sort().join(',') : ''

      React.useEffect(() => {
        if (!idsKey || typeof sessions?.refreshProjections !== 'function') return
        const nowMs = Date.now()
        for (const id of idsKey.split(',')) {
          if (!id) continue
          const prev = lastRefreshRef.current.get(id) ?? 0
          if (nowMs - prev < 4000) continue
          lastRefreshRef.current.set(id, nowMs)
          try {
            const maybe = sessions.refreshProjections(id)
            if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {})
          } catch { /* ignore */ }
        }
      }, [sessions, idsKey, refreshTick])

      return React.useCallback(childId => {
        if (!childId || !snapshot) return null
        const full = snapshot.projectionsBySession?.[childId]?.values?.tokenUsage
        const summary = snapshot.byId?.[childId]?.projectionValues?.tokenUsage
        return sumTokenUsage(full) ?? sumTokenUsage(summary)
      }, [snapshot])
    }

    function mergeActiveJobs(mission, liveActivity) {
      const base = Array.isArray(mission?.activeJobs) ? mission.activeJobs : []
      const live = Array.isArray(liveActivity?.activeJobs) ? liveActivity.activeJobs : []
      const merged = []
      const byKey = new Map()
      const keyOf = job => job?.runId || job?.childId || job?.name || null

      for (const job of base) {
        if (!job || typeof job !== 'object') continue
        const entry = { ...job }
        const k = keyOf(entry)
        if (k) byKey.set(k, entry)
        if (entry.childId) byKey.set(`c:${entry.childId}`, entry)
        if (entry.name) byKey.set(`n:${entry.name}`, entry)
        merged.push(entry)
      }

      for (const item of live) {
        if (!item || typeof item !== 'object') continue
        const existing = (item.runId && byKey.get(item.runId))
          || (item.childId && byKey.get(`c:${item.childId}`))
          || (item.name && byKey.get(`n:${item.name}`))
          || null
        if (existing) {
          Object.assign(existing, {
            ...item,
            route: item.route ?? existing.route,
            branch: item.branch ?? existing.branch,
            mode: item.mode ?? existing.mode,
            survivedHmr: existing.survivedHmr ?? item.survivedHmr,
          })
        } else {
          merged.push({ ...item })
        }
      }
      return merged
    }

    function agentRoleLabel(job, t) {
      if (job?.role === 'validator') {
        if (job.validatorKind === 'scrutiny') return t('agents.role.scrutiny')
        if (job.validatorKind === 'user_testing' || job.validatorKind === 'userTesting') return t('agents.role.userTesting')
        return t('agents.role.validator')
      }
      return t('agents.role.worker')
    }

    function agentStateStyle(state) {
      if (state === 'running') return { ...S.pill, ...S.pillActive }
      if (state === 'stopping-unconfirmed' || state === 'stopping') return { ...S.pill, ...S.pillWarn }
      if (state === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (state === 'failed' || state === 'timeout' || state === 'error') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function agentStateDotColor(state) {
      if (state === 'running') return 'var(--dsw-alias-state-business-primary)'
      if (state === 'stopping-unconfirmed' || state === 'stopping') return 'var(--dsw-alias-state-warn-primary)'
      if (state === 'completed') return 'var(--dsw-alias-state-done-primary)'
      if (state === 'failed' || state === 'timeout' || state === 'error') return 'var(--dsw-alias-state-error-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    function agentStateText(state, t) {
      if (state === 'running') return t('agents.state.running')
      if (state === 'stopping-unconfirmed' || state === 'stopping') return t('agents.state.stopping')
      if (state === 'completed') return t('agents.state.completed')
      if (state === 'failed' || state === 'error') return t('agents.state.failed')
      if (state === 'timeout') return t('agents.state.timeout')
      if (state === 'stopped') return t('agents.state.stopped')
      return String(state || 'running')
    }

    function buildClientPlanMarkdownFallback(mission) {
      const lines = [
        `# ${mission.title || mission.objective || 'Mission Plan'}`,
        '',
        mission.planVersion ? `- **Plan version:** v${mission.planVersion}` : null,
        mission.planHash ? `- **Plan hash:** \`${mission.planHash}\`` : null,
        mission.approvedAt ? `- **Approved at:** ${mission.approvedAt}` : null,
        '',
        '## Objective',
        '',
        String(mission.objective || ''),
      ].filter(line => line !== null)
      if (mission.summary) {
        lines.push('', '## Survey & strategy', '', String(mission.summary))
      }
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      if (milestones.length > 0) {
        lines.push('', '## Milestones', '')
        for (const ms of milestones) {
          lines.push(`- **${ms.id} — ${ms.title || ''}** (${ms.status || 'pending'}, ${ms.completed ?? 0}/${ms.total ?? 0})${ms.description ? `: ${ms.description}` : ''}`)
        }
      }
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      if (tasks.length > 0) {
        lines.push('', '## Tasks', '')
        for (const task of tasks) {
          lines.push(`### ${task.id} — ${task.subject || ''}`, '')
          lines.push(`- Mode: \`${task.mode || 'readonly'}\` · Milestone: \`${task.milestoneId || 'M1'}\` · Status: \`${task.status || 'pending'}\``)
          if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
            lines.push(`- Depends on: ${task.blockedBy.map(id => `\`${id}\``).join(', ')}`)
          }
          if (Array.isArray(task.writeScopes) && task.writeScopes.length > 0) {
            lines.push(`- Write scopes: ${task.writeScopes.map(p => `\`${p}\``).join(', ')}`)
          }
          if (task.description) lines.push('', String(task.description))
          lines.push('')
        }
      }
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      if (assertions.length > 0) {
        lines.push('## Validation Contract', '')
        for (const a of assertions) {
          lines.push(`- **${a.id}** (\`${a.milestoneId || 'M1'}\`, ${a.verifier || 'both'}, ${a.status || 'pending'}): ${a.description || ''}`)
        }
      }
      return `${lines.join('\n').trim()}\n`
    }

    function FinalizedPlanView({ ctx, sessionId, mission, tabInfo, onOpenArtifact, onInspectTask, t }) {
      const currentVersion = Number.isInteger(mission?.planVersion) && mission.planVersion > 0 ? mission.planVersion : 1
      const rawVersions = Array.isArray(mission?.planVersions) && mission.planVersions.length > 0
        ? [...mission.planVersions].sort((a, b) => Number(b?.version ?? 0) - Number(a?.version ?? 0))
        : (mission?.approved || Number(mission?.planVersion ?? 0) > 0
          ? [{ version: currentVersion, planHash: mission.planHash ?? null, approvedAt: mission.approvedAt ?? null, artifactName: null }]
          : [])

      const [selectedVersion, setSelectedVersion] = React.useState(currentVersion)
      const [viewMode, setViewMode] = React.useState('structured')
      const [markdownState, setMarkdownState] = React.useState({ key: null, status: 'idle', text: '', error: null })
      const [copyFeedback, setCopyFeedback] = React.useState(null)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      React.useEffect(() => {
        setSelectedVersion(currentVersion)
        setViewMode('structured')
        setMarkdownState({ key: null, status: 'idle', text: '', error: null })
      }, [mission?.id, currentVersion])

      const selectedEntry = rawVersions.find(v => Number(v?.version) === Number(selectedVersion)) ?? rawVersions[0] ?? null
      const isHistorical = Boolean(selectedEntry && Number(selectedEntry.version) !== currentVersion && selectedEntry.artifactName)
      const effectiveMode = isHistorical ? 'markdown' : viewMode
      const fetchKey = selectedEntry
        ? `${sessionId || ''}:${selectedEntry.version}:${selectedEntry.artifactName || 'plan'}`
        : null

      React.useEffect(() => {
        if (effectiveMode !== 'markdown' || !sessionId || !fetchKey) return undefined
        if (markdownState.key === fetchKey && (markdownState.status === 'ready' || markdownState.status === 'loading')) {
          return undefined
        }
        let cancelled = false
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        setMarkdownState({ key: fetchKey, status: 'loading', text: '', error: null })
        const loadMarkdown = async () => {
          const signal = controller?.signal
          if (selectedEntry?.artifactName) {
            const versionRes = await fetchMissionArtifact(
              { sessionId, kind: 'plan_version', name: selectedEntry.artifactName },
              { signal },
            )
            if (cancelled || !mountedRef.current) return
            if (versionRes.ok && versionRes.value?.text) {
              setMarkdownState({ key: fetchKey, status: 'ready', text: String(versionRes.value.text), error: null })
              return
            }
            if (isHistorical) {
              setMarkdownState({ key: fetchKey, status: 'error', text: '', error: versionRes.error?.message || 'unavailable' })
              return
            }
          }
          const planRes = await fetchMissionArtifact({ sessionId, kind: 'plan', name: null }, { signal })
          if (cancelled || !mountedRef.current) return
          if (planRes.ok && planRes.value?.text) {
            setMarkdownState({ key: fetchKey, status: 'ready', text: String(planRes.value.text), error: null })
          } else {
            setMarkdownState({ key: fetchKey, status: 'ready', text: buildClientPlanMarkdownFallback(mission), error: null })
          }
        }
        void loadMarkdown()
        return () => {
          cancelled = true
          try { controller?.abort?.() } catch { /* ignore */ }
        }
      }, [effectiveMode, sessionId, fetchKey, isHistorical, selectedEntry?.artifactName])

      if (!mission?.approved && !(Number(mission?.planVersion ?? 0) > 0)) {
        return h('div', { style: S.boardInner, 'data-mission-plan-view': 'empty' },
          h('p', { style: S.note }, t('planView.noPlanYet')))
      }

      const activeHash = selectedEntry?.planHash ?? mission.planHash ?? null
      const activeApprovedAt = formatDateTime(selectedEntry?.approvedAt ?? mission.approvedAt, activeLocaleOf(ctx))
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const routing = mission.approvedRoutingSnapshot && typeof mission.approvedRoutingSnapshot === 'object'
        ? mission.approvedRoutingSnapshot
        : null

      const flashCopy = (kind, ok) => {
        if (!mountedRef.current || !ok) return
        setCopyFeedback(kind)
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopyFeedback(null)
          }, 2000)
        }
      }

      const handleCopyMarkdown = async () => {
        const textToCopy = markdownState.key === fetchKey && markdownState.text
          ? markdownState.text
          : buildClientPlanMarkdownFallback(mission)
        const ok = await copyToClipboard(textToCopy)
        flashCopy('md', ok)
      }

      const handleCopyHash = async () => {
        if (!activeHash) return
        const ok = await copyToClipboard(String(activeHash))
        flashCopy('hash', ok)
      }

      const groupedTasks = (() => {
        if (milestones.length === 0) return [{ milestone: null, tasks }]
        const groups = milestones.map(ms => ({
          milestone: ms,
          tasks: tasks.filter(task => (task?.milestoneId || 'M1') === ms.id),
        }))
        const known = new Set(milestones.map(ms => ms.id))
        const extras = tasks.filter(task => !known.has(task?.milestoneId || 'M1'))
        if (extras.length > 0) groups.push({ milestone: null, tasks: extras })
        return groups.filter(g => g.tasks.length > 0 || g.milestone)
      })()

      return h('div', { style: S.boardInner, 'data-mission-plan-view': effectiveMode },
        h('section', { style: S.section, 'data-mission-plan-lock-header': '' },
          h('div', { style: S.row },
            h('span', {
              style: mission.pendingReapproval
                ? { ...S.pill, ...S.pillWarn }
                : mission.approved
                  ? { ...S.pill, ...S.pillSuccess }
                  : S.pill,
            }, mission.pendingReapproval
              ? t('planView.reapprovalRequired')
              : mission.approved
                ? t('planView.locked')
                : t('planView.draft')),
            h('span', { style: S.pill }, `v${selectedEntry?.version ?? currentVersion}`),
            activeHash
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                title: `${t('planView.copyHash')}: ${activeHash}`,
                onClick: () => { void handleCopyHash() },
              }, copyFeedback === 'hash' ? t('planView.copied') : t('planView.planHash', { hash: shortCommit(activeHash) }))
              : null,
            mission.validationMode
              ? h('span', { style: S.pill }, t('planView.validationMode', { mode: mission.validationMode }))
              : null,
            activeApprovedAt
              ? h('span', { style: S.note }, t('planView.approvedAt', { time: activeApprovedAt }))
              : null),
          h('div', { style: S.row },
            rawVersions.length > 1
              ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, t('planView.version')),
                h('select', {
                  className: 'mp-control',
                  'data-mission-plan-version-select': '',
                  style: { ...S.select, width: 'auto', padding: '2px 6px', fontSize: '11px' },
                  value: String(selectedVersion),
                  onChange: event => {
                    const next = Number(event.target.value)
                    if (Number.isInteger(next)) setSelectedVersion(next)
                  },
                }, ...rawVersions.map(v => h('option', { key: v.version, value: String(v.version) },
                  Number(v.version) === currentVersion
                    ? t('planView.versionLatest', { version: v.version })
                    : t('planView.versionOption', { version: v.version })))))
              : null,
            !isHistorical
              ? h('div', { style: S.segmented, role: 'group', 'aria-label': t('board.viewPlan') },
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': effectiveMode === 'structured',
                  style: effectiveMode === 'structured' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setViewMode('structured'),
                }, t('planView.viewStructured')),
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': effectiveMode === 'markdown',
                  style: effectiveMode === 'markdown' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setViewMode('markdown'),
                }, t('planView.viewMarkdown')))
              : null,
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-plan-copy': '',
              onClick: () => { void handleCopyMarkdown() },
            }, copyFeedback === 'md' ? t('planView.copied') : t('planView.copyMarkdown')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: !sessionId || typeof onOpenArtifact !== 'function',
              title: t('board.openPlanSplit'),
              onClick: () => {
                if (selectedEntry?.artifactName) {
                  onOpenArtifact?.('plan_version', selectedEntry.artifactName, tabInfo)
                } else {
                  onOpenArtifact?.('plan', undefined, tabInfo)
                }
              },
            }, t('board.openPlanSplit')))),
        effectiveMode === 'markdown'
          ? h('section', { style: S.section, 'data-mission-plan-markdown': '' },
            markdownState.status === 'loading'
              ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('planView.loadingVersion'))
              : markdownState.status === 'error'
                ? h('p', { style: S.error, role: 'alert' }, t('planView.versionLoadError', { message: markdownState.error || '' }))
                : renderMarkdownBlock({ text: markdownState.text || buildClientPlanMarkdownFallback(mission), raw: false, t }))
          : h('div', { style: S.boardInner },
            h('section', { style: S.section },
              h('p', { style: S.title }, t('planView.objectiveHeading')),
              h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, mission.objective || mission.title || ''),
              h('p', { style: { ...S.title, marginTop: '6px' } }, t('planView.strategyHeading')),
              mission.summary
                ? renderMarkdownBlock({ text: mission.summary, raw: false, t })
                : h('p', { style: S.note }, t('planView.noStrategy'))),
            routing
              ? h('section', { style: S.section, 'data-mission-plan-routing': '' },
                h('p', { style: S.title }, t('planView.routingHeading')),
                h('div', { style: S.row },
                  routing.lead ? h('span', { style: S.pill }, `${t('planView.routingLead')}: ${formatRouteLabel(routing.lead)}`) : null,
                  Array.isArray(routing.workerPool) && routing.workerPool.length > 0
                    ? h('span', { style: S.pill }, `${t('planView.routingWorkerPool')}: ${routing.workerPool.map(formatRouteLabel).filter(Boolean).join(', ')}`)
                    : (routing.worker ? h('span', { style: S.pill }, `${t('planView.routingWorker')}: ${formatRouteLabel(routing.worker)}`) : null),
                  routing.validator ? h('span', { style: S.pill }, `${t('planView.routingValidator')}: ${formatRouteLabel(routing.validator)}`) : null,
                  routing.maxValidationRounds ? h('span', { style: S.pill }, t('planView.routingBudget', { max: routing.maxValidationRounds })) : null))
              : null,
            milestones.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('planView.milestonesHeading', { count: milestones.length })),
                h('ul', { style: S.taskList },
                  ...milestones.map(ms => h('li', { key: ms.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, t('board.milestoneTitle', { id: ms.id, title: ms.title || '' })),
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, t('board.milestoneTasks', { done: Number(ms.completed ?? 0), total: Number(ms.total ?? 0) })),
                        h('span', { style: milestoneStatusStyle(ms.status) },
                          t(ms.status === 'validated' ? 'board.milestoneValidated' : ms.status === 'failed' ? 'board.milestoneFailed' : ms.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending')))),
                    ms.description ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, ms.description) : null))))
              : null,
            h('section', { style: S.section },
              h('p', { style: S.title }, t('planView.tasksHeading', { count: tasks.length })),
              ...groupedTasks.map((group, idx) => h('div', { key: group.milestone?.id || `group-${idx}`, style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                group.milestone
                  ? h('p', { style: { ...S.label, fontWeight: 600, margin: '4px 0 0' } }, t('board.milestoneTitle', { id: group.milestone.id, title: group.milestone.title || '' }))
                  : null,
                h('ul', { style: S.taskList },
                  ...group.tasks.map(task => h('li', { key: task.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
                      h('div', { style: S.row },
                        h('span', { style: taskStatusStyle(task.status) }, String(task.status || 'pending')),
                        typeof onInspectTask === 'function'
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            'data-mission-plan-inspect-task': task.id,
                            onClick: () => onInspectTask(task.id),
                          }, t('planView.inspectOnBoard'))
                          : null)),
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, String(task.mode || 'readonly')),
                      Array.isArray(task.blockedBy) && task.blockedBy.length > 0
                        ? h('span', { style: S.pill }, `${t('planView.dependsOn')}: ${task.blockedBy.join(', ')}`)
                        : null,
                      Array.isArray(task.assertionIds) && task.assertionIds.length > 0
                        ? h('span', { style: S.pill }, `${t('planView.assertions')}: ${task.assertionIds.join(', ')}`)
                        : null),
                    Array.isArray(task.writeScopes) && task.writeScopes.length > 0
                      ? h('div', { style: S.row },
                        h('span', { style: S.label }, `${t('planView.writeScopes')}:`),
                        ...task.writeScopes.map((scope, sIdx) => h('code', { key: `${task.id}-ws-${sIdx}`, style: S.codeChip }, scope)))
                      : null,
                    task.description
                      ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, task.description)
                      : null)))))),
            assertions.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('planView.assertionsHeading', { count: assertions.length })),
                h('ul', { style: S.taskList },
                  ...assertions.map(a => h('li', { key: a.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, `${a.id} — ${a.description || ''}`),
                      h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, String(a.milestoneId || 'M1')),
                      h('span', { style: S.pill }, String(a.verifier || 'both')),
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null),
                    a.verifyHint ? h('p', { style: S.note }, `${t('planView.verifyHint')}: ${a.verifyHint}`) : null,
                    a.evidence ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${a.evidence}`) : null))))
              : null))
    }

    function ActiveAgentsStrip({
      sessionId,
      mission,
      liveActivity,
      tokenTotalFor,
      tabInfo,
      open,
      onToggle,
      hoveredTaskId,
      selectedTaskId,
      onHoverTask,
      onSelectTask,
      onFilterMilestone,
      onOpenArtifact,
      onOpenSubagent,
      onRescue,
      pending,
      t,
    }) {
      const [showRecent, setShowRecent] = React.useState(false)
      const [expandedToolsFor, setExpandedToolsFor] = React.useState(null)
      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const denials = Array.isArray(liveActivity?.recentGuardDenials) ? liveActivity.recentGuardDenials : []

      if (activeJobs.length === 0 && recentJobs.length === 0 && Number(mission?.runningWorkers ?? 0) === 0 && Number(mission?.runningValidators ?? 0) === 0) {
        return null
      }

      const heading = activeJobs.length > 0
        ? t('agents.heading', { count: activeJobs.length })
        : t('agents.headingIdle', { count: recentJobs.length })

      const renderJobCard = (job, isActiveJob, idx) => {
        const key = job.runId || job.childId || `${job.name || 'agent'}-${idx}`
        const highlighted = Boolean(job.taskId && (job.taskId === hoveredTaskId || job.taskId === selectedTaskId))
        const isRunning = isActiveJob && (job.state === 'running' || !job.state)
        const isStopping = job.state === 'stopping-unconfirmed' || job.state === 'stopping'
        const routeText = formatRouteLabel(job.route)
        const liveTokens = job.childId && typeof tokenTotalFor === 'function' ? formatCompactTokens(tokenTotalFor(job.childId)) : null
        const toolName = job.currentTool?.name ? String(job.currentTool.name) : null
        const toolTarget = job.currentTool?.target ? String(job.currentTool.target) : null
        const recentTools = Array.isArray(job.recentTools) ? job.recentTools : []
        const toolsOpen = expandedToolsFor === key

        return h('li', {
          key,
          className: 'mp-interactive-card',
          'data-mission-agent-card': key,
          'data-highlighted': highlighted ? 'true' : undefined,
          style: S.taskCard,
          onMouseEnter: () => { if (job.taskId) onHoverTask?.(job.taskId) },
          onMouseLeave: () => { if (job.taskId) onHoverTask?.(null) },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
              h('span', { style: { ...S.dot, background: agentStateDotColor(job.state || (isActiveJob ? 'running' : 'completed')) }, 'aria-hidden': true }),
              h('span', { style: { ...S.pill, ...(job.role === 'validator' ? S.pillWarn : S.pillActive) } }, agentRoleLabel(job, t)),
              h('strong', { style: { fontSize: '12px' } }, job.name ? `@${job.name}` : (job.childId || key)),
              job.survivedHmr ? h('span', { style: S.pill }, t('agents.survivedHmr')) : null),
            h('span', { style: agentStateStyle(job.state || (isActiveJob ? 'running' : 'completed')) }, agentStateText(job.state || (isActiveJob ? 'running' : 'completed'), t))),
          h('div', { style: S.row },
            job.taskId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                'data-mission-agent-target-task': job.taskId,
                onClick: () => onSelectTask?.(job.taskId),
              }, t('agents.targetTask', { id: job.taskId }))
              : null,
            job.milestoneId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                onClick: () => onFilterMilestone?.(job.milestoneId),
              }, t('agents.targetMilestone', { id: job.milestoneId }))
              : null,
            routeText ? h('span', { style: S.pill, title: routeText }, routeText) : null,
            h(ElapsedTime, {
              startedAt: job.startedAt,
              finishedAt: job.finishedAt,
              durationMs: job.durationMs,
              active: isRunning,
              style: S.pill,
            }),
            liveTokens ? h('span', { style: S.pill, 'data-mission-agent-tokens': '' }, liveTokens) : null,
            typeof job.toolCallsCount === 'number'
              ? h('span', { style: S.pill }, t('agents.toolStats', { calls: job.toolCallsCount, errors: Number(job.toolErrorsCount ?? 0) }))
              : null,
            Number(job.guardDenialsCount ?? 0) > 0
              ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('agents.guardDenials', { count: job.guardDenialsCount }))
              : null),
          isRunning
            ? h('p', { style: { ...S.note, fontFamily: toolName ? 'monospace' : undefined, overflowWrap: 'anywhere' }, 'data-mission-agent-activity': '' },
              toolName ? `${t('agents.currentTool', { name: toolName })}${toolTarget ? ` · ${toolTarget}` : ''}` : t('agents.idle'))
            : null,
          job.error
            ? h('p', { style: { ...S.error, overflowWrap: 'anywhere' }, role: 'alert' }, String(job.error))
            : null,
          h('div', { style: S.row },
            job.childId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, ...S.dockBtnAccent },
                'data-mission-agent-chat': job.childId,
                onClick: () => onOpenSubagent?.(job.childId, job.subagentMode || 'one-shot'),
              }, t('agents.inspectChat'))
              : null,
            job.reportName
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: typeof onOpenArtifact !== 'function',
                title: job.reportName,
                onClick: () => onOpenArtifact?.('report', job.reportName, tabInfo),
              }, t('agents.openReport'))
              : null,
            recentTools.length > 0
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'aria-expanded': toolsOpen,
                onClick: () => setExpandedToolsFor(cur => (cur === key ? null : key)),
              }, `${t('agents.recentTools')} (${recentTools.length})`)
              : null,
            isStopping && typeof onRescue === 'function'
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, ...S.pillWarn },
                disabled: pending,
                onClick: onRescue,
              }, t('agents.rescueStuck'))
              : null),
          toolsOpen && recentTools.length > 0
            ? h('ul', { style: { listStyle: 'none', margin: '4px 0 0', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-1)', display: 'flex', flexDirection: 'column', gap: '3px', fontFamily: 'monospace', fontSize: '11px' } },
              ...recentTools.slice(-6).reverse().map((tool, tIdx) => h('li', { key: `${key}-t-${tIdx}`, style: { display: 'flex', justifyContent: 'space-between', gap: '6px', color: tool.denied || tool.ok === false ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' } },
                h('span', { style: { overflowWrap: 'anywhere' } }, `${tool.name || '?'}${tool.target ? ` ${tool.target}` : ''}`),
                tool.durationMs !== undefined ? h('span', { style: { flexShrink: 0 } }, formatWireDuration(tool.durationMs) || `${tool.durationMs}ms`) : null)))
            : null)
      }

      return h(BoardSection, {
        id: 'agents',
        sessionId,
        title: heading,
        badge: activeJobs.length > 0
          ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('agents.runningCount', { count: activeJobs.length }))
          : null,
        open,
        onToggle,
      },
        activeJobs.length === 0
          ? h('p', { style: S.note }, t('agents.empty'))
          : h('ul', { style: S.taskList }, ...activeJobs.map((job, idx) => renderJobCard(job, true, idx))),
        denials.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', fontSize: '11px' } },
            h('strong', null, t('agents.recentGuardDenials', { count: denials.length })),
            ...denials.slice(-3).reverse().map((d, idx) => h('span', { key: `gd-${idx}`, style: { overflowWrap: 'anywhere' } },
              `${d.agent || d.role || 'agent'} · ${d.tool || '?'} (${d.code || 'denied'})`)))
          : null,
        recentJobs.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: S.row },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'data-mission-agents-recent-toggle': '',
                'aria-expanded': showRecent,
                onClick: () => setShowRecent(v => !v),
              }, showRecent ? t('agents.hideRecent') : t('agents.showRecent', { count: recentJobs.length }))),
            showRecent
              ? h('ul', { style: S.taskList }, ...recentJobs.map((job, idx) => renderJobCard(job, false, idx)))
              : null)
          : null)
    }

    function TaskDetailDrawer({
      sessionId,
      mission,
      task,
      liveJob,
      tokenTotalFor,
      tabInfo,
      onClose,
      onSelectTask,
      onFilterMilestone,
      onOpenArtifact,
      onOpenSubagent,
      t,
    }) {
      React.useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKeyDown = event => {
          if (event?.key === 'Escape') {
            event.preventDefault?.()
            onClose?.()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown) }
      }, [onClose])

      if (!task) return null

      const allTasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const taskById = new Map(allTasks.map(item => [item.id, item]))
      const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy.filter(Boolean) : []
      const blocks = allTasks
        .filter(other => other.id !== task.id && Array.isArray(other.blockedBy) && other.blockedBy.includes(task.id))
        .map(other => other.id)
      const writeScopes = Array.isArray(task.writeScopes) ? task.writeScopes.filter(Boolean) : []
      const conflictFiles = Array.isArray(task.conflictFiles) ? task.conflictFiles.filter(Boolean) : []
      const violatingPaths = Array.isArray(task.scopeViolation?.violatingPaths) ? task.scopeViolation.violatingPaths.filter(Boolean) : []
      const runHistory = Array.isArray(task.runHistory) ? task.runHistory : []

      const linkedAssertionIds = new Set([
        ...(Array.isArray(task.assertionIds) ? task.assertionIds : []),
        ...(Array.isArray(task.fixForAssertions) ? task.fixForAssertions : []),
      ])
      const assertions = (Array.isArray(mission?.validationContract) ? mission.validationContract : [])
        .filter(a => linkedAssertionIds.has(a.id))

      const childId = task.childId || liveJob?.childId || null
      const routeText = formatRouteLabel(task.route || liveJob?.route)
      const tokenCount = sumTokenUsage(task.usage) ?? (childId && typeof tokenTotalFor === 'function' ? tokenTotalFor(childId) : null)
      const tokenText = formatCompactTokens(tokenCount)
      const commitSha = shortCommit(task.integratedHead || task.gitSummary?.head)
      const baseSha = shortCommit(task.gitSummary?.baseHead)
      const integration = taskIntegrationBadge(task, t)

      const milestoneValidationReport = (() => {
        const hist = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []
        const match = [...hist].reverse().find(hItem => hItem?.reportName && (!task.milestoneId || !hItem.milestoneId || hItem.milestoneId === task.milestoneId))
        return match?.reportName ?? mission?.lastValidation?.reportName ?? null
      })()

      const hasDiagnostics = Boolean(
        integration
        || task.branch
        || commitSha
        || conflictFiles.length > 0
        || violatingPaths.length > 0
        || task.lastError
        || task.lastSummary,
      )

      return h('aside', {
        className: 'mp-drawer',
        role: 'region',
        'aria-label': t('drawer.aria', { id: task.id }),
        'data-mission-task-drawer': task.id,
      },
        h('div', { style: S.drawerHeader },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-drawer-close': '',
              'aria-label': t('drawer.close'),
              onClick: onClose,
            }, `← ${t('drawer.back')}`),
            h('strong', { style: { fontSize: '12px', fontFamily: 'monospace' } }, task.id),
            h('span', { style: taskStatusStyle(task.status) }, String(task.status || 'pending')),
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            task.milestoneId
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.chipBtn,
                onClick: () => {
                  onFilterMilestone?.(task.milestoneId)
                  onClose?.()
                },
              }, task.milestoneId)
              : null,
            task.origin === 'fix' ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('board.taskOriginFix')) : null,
            Number(task.attempts ?? 0) > 0 ? h('span', { style: S.pill }, t('drawer.attempt', { count: task.attempts })) : null),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.dockToggle,
            'aria-label': t('drawer.close'),
            title: t('drawer.close'),
            onClick: onClose,
          }, '×')),
        h('div', { style: S.drawerScroll, 'data-mission-drawer-scroll': '' },
          h('div', { style: S.boardInner },
            h('p', { style: { ...S.title, fontSize: '14px', overflowWrap: 'anywhere' } }, task.subject || task.id),
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.assignedWorker')),
              h('div', { style: S.row },
                h('span', { style: S.pill }, task.workerName ? `@${task.workerName}` : t('drawer.unassigned')),
                routeText ? h('span', { style: S.pill, title: routeText }, routeText) : null,
                h(ElapsedTime, { task, active: isMissionRunning(mission), style: S.pill }),
                tokenText ? h('span', { style: S.pill }, tokenText) : null),
              liveJob?.currentTool?.name
                ? h('p', { style: { ...S.note, fontFamily: 'monospace' } },
                  `${t('agents.currentTool', { name: liveJob.currentTool.name })}${liveJob.currentTool.target ? ` · ${liveJob.currentTool.target}` : ''}`)
                : null,
              h('div', { style: S.row },
                childId
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: { ...S.buttonCompact, ...S.dockBtnAccent },
                    'data-mission-drawer-chat': childId,
                    onClick: () => onOpenSubagent?.(childId, liveJob?.subagentMode || 'one-shot'),
                  }, t('drawer.inspectWorkerChat'))
                  : null,
                task.reportName
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    disabled: typeof onOpenArtifact !== 'function',
                    title: task.reportName,
                    onClick: () => onOpenArtifact?.('report', task.reportName, tabInfo),
                  }, t('drawer.openWorkerReport'))
                  : null,
                milestoneValidationReport
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    disabled: typeof onOpenArtifact !== 'function',
                    title: milestoneValidationReport,
                    onClick: () => onOpenArtifact?.('report', milestoneValidationReport, tabInfo),
                  }, t('drawer.openValidatorReport'))
                  : null)),
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.descriptionHeading')),
              task.description
                ? renderMarkdownBlock({ text: task.description, raw: false, t, preStyle: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'inherit', lineHeight: '1.6' } })
                : h('p', { style: S.note }, t('drawer.noDescription'))),
            (blockedBy.length > 0 || blocks.length > 0)
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.dependenciesHeading')),
                blockedBy.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blockedBy')}:`),
                    ...blockedBy.map(depId => {
                      const dep = taskById.get(depId)
                      return h('button', {
                        key: `dep-${depId}`,
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-drawer-jump-task': depId,
                        onClick: () => { if (dep) onSelectTask?.(depId) },
                      },
                        h('span', { style: { ...S.dot, background: agentStateDotColor(dep?.status || 'pending') }, 'aria-hidden': true }),
                        depId)
                    }))
                  : null,
                blocks.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blocks')}:`),
                    ...blocks.map(childTaskId => {
                      const dep = taskById.get(childTaskId)
                      return h('button', {
                        key: `blk-${childTaskId}`,
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-drawer-jump-task': childTaskId,
                        onClick: () => { if (dep) onSelectTask?.(childTaskId) },
                      },
                        h('span', { style: { ...S.dot, background: agentStateDotColor(dep?.status || 'pending') }, 'aria-hidden': true }),
                        childTaskId)
                    }))
                  : null)
              : null,
            writeScopes.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.writeScopesHeading')),
                h('div', { style: S.row },
                  ...writeScopes.map((scope, idx) => h('code', { key: `ws-${idx}`, style: S.codeChip }, scope))))
              : null,
            hasDiagnostics
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.diagnosticsHeading')),
                h('div', { style: S.row },
                  integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
                  task.branch ? h('code', { style: S.codeChip }, `${t('drawer.gitBranch')}: ${task.branch}`) : null,
                  commitSha ? h('code', { style: S.codeChip }, baseSha ? `${baseSha} → ${commitSha}` : `${t('drawer.gitCommit')}: ${commitSha}`) : null,
                  typeof task.gitSummary?.commits === 'number' && task.gitSummary.commits > 0
                    ? h('span', { style: S.pill }, t('drawer.commitsCount', { count: task.gitSummary.commits }))
                    : null,
                  typeof task.gitSummary?.dirtyFiles === 'number' && task.gitSummary.dirtyFiles > 0
                    ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('drawer.dirtyFilesCount', { count: task.gitSummary.dirtyFiles }))
                    : null),
                task.lastError
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.lastError')),
                    h('p', { style: { ...S.error, overflowWrap: 'anywhere' }, role: 'alert' }, String(task.lastError)))
                  : null,
                task.lastSummary
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.lastSummary')),
                    h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(task.lastSummary)))
                  : null,
                conflictFiles.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('span', { style: S.label }, t('drawer.conflictFiles')),
                    h('div', { style: S.row }, ...conflictFiles.map((file, idx) => h('code', { key: `cf-${idx}`, style: S.codeChip }, file))))
                  : null,
                violatingPaths.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('span', { style: S.label }, t('drawer.scopeViolations')),
                    h('div', { style: S.row }, ...violatingPaths.map((file, idx) => h('code', { key: `vp-${idx}`, style: { ...S.codeChip, borderColor: 'var(--dsw-alias-state-error-primary)' } }, file))))
                  : null)
              : null,
            h('section', { style: S.section },
              h('p', { style: S.title }, t('drawer.assertionsHeading', { count: assertions.length })),
              assertions.length === 0
                ? h('p', { style: S.note }, t('drawer.noAssertions'))
                : h('ul', { style: S.taskList },
                  ...assertions.map(a => h('li', { key: a.id, style: S.taskCard },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' } }, `${a.id} — ${a.description || ''}`),
                      h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, String(a.verifier || 'both')),
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null),
                    a.verifyHint ? h('p', { style: S.note }, `${t('board.assertionVerifyHint')}: ${a.verifyHint}`) : null,
                    a.evidence ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${a.evidence}`) : null)))),
            runHistory.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.runHistoryHeading', { count: runHistory.length })),
                h('ul', { style: S.taskList },
                  ...runHistory.slice().reverse().map((run, idx) => h('li', { key: `rh-${run.attempt ?? idx}-${idx}`, style: S.taskCard },
                    h('div', { style: S.row },
                      h('span', { style: S.pill }, t('drawer.attempt', { count: run.attempt ?? idx + 1 })),
                      run.workerName ? h('span', { style: S.pill }, `@${run.workerName}`) : null,
                      h('span', { style: taskStatusStyle(run.status) }, String(run.status || 'completed')),
                      run.route ? h('span', { style: S.pill }, formatRouteLabel(run.route)) : null,
                      h(ElapsedTime, { startedAt: run.startedAt, finishedAt: run.finishedAt, active: false, style: S.pill }),
                      run.childId
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          onClick: () => onOpenSubagent?.(run.childId, 'one-shot'),
                        }, t('agents.inspectChat'))
                        : null,
                      run.reportName
                        ? h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          disabled: typeof onOpenArtifact !== 'function',
                          title: run.reportName,
                          onClick: () => onOpenArtifact?.('report', run.reportName, tabInfo),
                        }, t('board.taskReport'))
                        : null)))))
              : null)))
    }
