    function MissionBoardTab({ ctx, sessionId: propSessionId, onOpenArtifact, onOpenSubagent, onOpenCockpit, useProjection, useTabInfo, missionFace, sessions, onRunCommand, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const workspaceId = useActiveWorkspaceId(ctx, sessionId)
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const resolvedSessions = sessions ?? readService(ctx, 'sessions')
      const viewIntent = React.useSyncExternalStore(subscribeBoardViewIntent, getBoardViewIntent, getBoardViewIntent)
      const workspaceState = useWorkspaceConfig(sessionId, workspaceId)
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [activeView, setActiveView] = React.useState(() => {
        const hit = consumeMissionBoardView(sessionId)
        return hit?.view === 'plan' || hit?.view === 'models' || hit?.view === 'cockpit' ? hit.view : 'board'
      })
      const [taskFilter, setTaskFilter] = React.useState('all')
      const [taskViewMode, setTaskViewMode] = React.useState('list')
      const [milestoneFilter, setMilestoneFilter] = React.useState('all')
      const [groupByMilestone, setGroupByMilestone] = React.useState(null)
      const [searchQuery, setSearchQuery] = React.useState('')
      const [selectedTaskId, setSelectedTaskId] = React.useState(null)
      const [hoveredTaskId, setHoveredTaskId] = React.useState(null)
      const [hoveredAssertionId, setHoveredAssertionId] = React.useState(null)
      const [showAllHistory, setShowAllHistory] = React.useState(false)
      const [objectiveExpanded, setObjectiveExpanded] = React.useState(false)
      const [dismissedEnvKey, setDismissedEnvKey] = React.useState(null)
      const [sectionsOpen, setSectionsOpen] = React.useState(() => ({
        agents: true,
        capabilityGrants: true,
        milestones: false,
        contract: false,
        artifacts: false,
        tasks: true,
        validation: true,
        validationHistory: false,
        integration: false,
      }))
      const rescue = useRescueConfirm(mission)
      const missionId = mission?.id ?? null
      const lastResetKeyRef = React.useRef(`${sessionId ?? ''}:${missionId ?? ''}`)

      // Reset transient board state when switching missions or sessions.
      React.useEffect(() => {
        const resetKey = `${sessionId ?? ''}:${missionId ?? ''}`
        if (lastResetKeyRef.current === resetKey) return
        lastResetKeyRef.current = resetKey
        setActionError(null)
        setTaskFilter('all')
        setTaskViewMode('list')
        setMilestoneFilter('all')
        setGroupByMilestone(null)
        setSearchQuery('')
        setSelectedTaskId(null)
        setHoveredTaskId(null)
        setHoveredAssertionId(null)
        setShowAllHistory(false)
        setObjectiveExpanded(false)
        setDismissedEnvKey(null)
        const hit = consumeMissionBoardView(sessionId)
        setActiveView(hit?.view === 'plan' || hit?.view === 'models' || hit?.view === 'cockpit' ? hit.view : 'board')
      }, [missionId, sessionId])

      // Honor cross-surface navigation intents (e.g. clicking Plan, Cockpit, or Models on MissionDock) and consume once.
      React.useEffect(() => {
        if (!sessionId || viewIntent.sessionId !== sessionId || !viewIntent.view) return
        const hit = consumeMissionBoardView(sessionId)
        if (!hit) return
        if (hit.view === 'plan') {
          setSelectedTaskId(null)
          setActiveView('plan')
        } else if (hit.view === 'models') {
          setSelectedTaskId(null)
          setActiveView('models')
        } else if (hit.view === 'cockpit') {
          setSelectedTaskId(null)
          setActiveView('cockpit')
        } else if (hit.view === 'board') {
          setActiveView('board')
        }
      }, [viewIntent, sessionId])

      const runningActive = isMissionRunning(mission)
      const liveActivity = useLiveActivity(sessionId, shouldPollLiveActivity(mission))
      const mergedActiveJobs = mergeActiveJobs(mission, liveActivity)
      const selectedTaskObj = Array.isArray(mission?.tasks) && selectedTaskId
        ? mission.tasks.find(item => item?.id === selectedTaskId) ?? null
        : null

      const trackedChildIds = React.useMemo(() => {
        const ids = []
        for (const job of mergedActiveJobs) {
          if (job?.childId) ids.push(job.childId)
        }
        if (selectedTaskObj?.childId) ids.push(selectedTaskObj.childId)
        return ids
      }, [mergedActiveJobs.map(j => j?.childId || '').join(','), selectedTaskObj?.childId])

      const tokenTotalFor = useChildSessionUsage(resolvedSessions, trackedChildIds, liveActivity?.timestamp ?? 0)

      const toggleSection = key => {
        rescue.clear()
        setSectionsOpen(current => ({ ...current, [key]: !current[key] }))
      }

      const run = async line => {
        if (pending) return
        setPending(true)
        setActionError(null)
        try {
          const res = onRunCommand
            ? await onRunCommand(line)
            : await executeMissionCommand(ctx, sessionId, line)
          if (res && res.ok === false) setActionError(res.message || 'Command failed')
        } catch (error) {
          setActionError(error?.message || String(error))
        } finally {
          setPending(false)
        }
      }

      const handleRescue = targetId => {
        const id = typeof targetId === 'string' ? targetId.trim() : ''
        if (id) {
          rescue.clear()
          void run(`/mission rescue ${id}`)
          return
        }
        rescue.trigger(() => { void run('/mission rescue') })
      }

      const handleOpenArtifact = (kind, name, info = tabInfo) => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenArtifact === 'function'
          ? onOpenArtifact(kind, name, info)
          : openMissionArtifact(ctx, sessionId, kind, name, info)
        if (ok === false) {
          setActionError(t('board.artifactOpenFailed'))
        }
        return ok
      }

      const handleOpenSubagent = (childId, mode = 'one-shot') => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenSubagent === 'function'
          ? onOpenSubagent(childId, tabInfo, mode)
          : openSubagentChat(ctx, sessionId, childId, tabInfo, mode)
        if (ok === false) {
          setActionError(t('board.subagentOpenFailed'))
        }
        return ok
      }

      const sidebarRight = readService(ctx, 'sidebarRight')
      const isFloatingPane = Boolean(tabInfo?.panel?.isFloating)
      const canFloatPane = !isFloatingPane && Boolean(tabInfo?.tab?.id) && typeof sidebarRight?.float === 'function'
      const canDockPane = isFloatingPane && Boolean(tabInfo?.panel?.id) && typeof sidebarRight?.dock === 'function'

      const handleToggleFloat = () => {
        rescue.clear()
        setActionError(null)
        try {
          if (canDockPane) {
            sidebarRight.dock(tabInfo.panel.id)
          } else if (canFloatPane) {
            sidebarRight.float(tabInfo.tab.id)
          }
        } catch (error) {
          setActionError(error?.message || String(error))
        }
      }

      const handleOpenCockpit = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenCockpit === 'function') {
          const handled = onOpenCockpit()
          if (handled !== false) return
        }
        if (activeView === 'cockpit') {
          setActiveView('board')
          return
        }
        if (openMissionCockpit(ctx, t('cockpit.viewTab'))) {
          return
        }
        // Fallback when the center conversation.view tab strip is hidden (blank session)
        // or folded into DSH's ViewsMoreMenu on narrower web viewports: render Cockpit inline.
        setSelectedTaskId(null)
        setActiveView('cockpit')
      }

      const renderWindowControls = () => [
        h('button', {
          key: 'mp-open-cockpit',
          type: 'button',
          className: 'mp-control',
          style: activeView === 'cockpit' ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
          'aria-pressed': activeView === 'cockpit',
          title: t('board.openCockpitAria'),
          'aria-label': t('board.openCockpitAria'),
          'data-mission-open-cockpit': '',
          onClick: handleOpenCockpit,
        }, t('board.openCockpit')),
        (canFloatPane || canDockPane)
          ? h('button', {
            key: 'mp-float-dock',
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            title: isFloatingPane ? t('board.dockPanel') : t('board.floatPanel'),
            'aria-label': isFloatingPane ? t('board.dockPanel') : t('board.floatPanel'),
            'data-mission-board-float-toggle': isFloatingPane ? 'dock' : 'float',
            ...(isFloatingPane ? { 'data-mission-board-dock': '' } : { 'data-mission-board-float': '' }),
            onClick: handleToggleFloat,
          }, isFloatingPane ? t('board.dockBtn') : t('board.floatBtn'))
          : null,
      ]

      const wsSessionData = workspaceState.data && (!workspaceState.data.sessionId || workspaceState.data.sessionId === sessionId)
        ? workspaceState.data
        : null
      const environment = wsSessionData?.environment && typeof wsSessionData.environment === 'object'
        ? wsSessionData.environment
        : null
      const envAlertKey = environment
        ? `${sessionId ?? ''}:${environment.checkedAt ?? ''}:${environment.overall ?? ''}`
        : null
      const showEnvAlert = Boolean(
        environment
        && (environment.overall === 'error' || environment.overall === 'warn')
        && dismissedEnvKey !== envAlertKey,
      )

      const renderEnvAlertBanner = () => (showEnvAlert
        ? h(EnvironmentAlertBanner, {
          environment,
          onOpenModels: () => {
            setSelectedTaskId(null)
            setActiveView('models')
          },
          onDismiss: () => setDismissedEnvKey(envAlertKey),
          t,
        })
        : null)

      const renderQuickActions = () => h('div', { style: S.row },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          'data-mission-quick-action': 'models',
          onClick: () => {
            rescue.clear()
            void run('/mission models')
          },
        }, t('board.quickModels')),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          'data-mission-quick-action': 'worktrees',
          onClick: () => {
            rescue.clear()
            void run('/mission worktrees')
          },
        }, t('board.quickWorktrees')),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
          'data-mission-quick-action': 'history',
          onClick: () => {
            rescue.clear()
            void run('/mission history')
          },
        }, t('board.quickHistory')))

      if (!mission) {
        const emptyView = activeView === 'models'
          ? 'models'
          : (activeView === 'cockpit' ? 'cockpit' : 'board')
        return h('div', { style: S.boardShell, 'data-mission-board': 'empty', 'data-mission-board-view': emptyView, 'aria-busy': pending },
          h('div', { style: S.boardHeader },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
              h('p', { style: S.title }, t('board.title')),
              h('div', { style: S.row },
                h('div', { style: S.segmented, role: 'tablist', 'aria-label': t('board.title') },
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': emptyView === 'board',
                    'data-mission-board-view-tab': 'board',
                    style: emptyView === 'board' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setActiveView('board'),
                  }, t('board.viewBoard')),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': emptyView === 'models',
                    'data-mission-board-view-tab': 'models',
                    style: emptyView === 'models' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => setActiveView('models'),
                  }, t('board.viewModels'))),
                ...renderWindowControls()))),
          emptyView === 'cockpit'
            ? h('div', { className: 'mp-board-body', style: S.boardBodyRow },
              h(MissionControlView, {
                ctx,
                sessionId,
                useProjection,
                missionFace,
                sessions: resolvedSessions,
                liveActivity,
                embeddedInBoard: true,
                onRunCommand,
                onOpenArtifact: handleOpenArtifact,
                onOpenSubagent: handleOpenSubagent,
                onOpenBoard: () => setActiveView('board'),
                onOpenModels: () => setActiveView('models'),
                t,
              }))
            : h('div', { style: S.boardScroll, 'data-mission-board-scroll': '' },
              emptyView === 'models'
                ? h(MissionModelsPanel, { ctx, sessionId, mission: null, workspaceState, t })
                : h('div', { style: S.boardInner },
                  renderEnvAlertBanner(),
                  h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.empty')),
                  h('p', { style: S.note }, t('board.startGuide')),
                  renderQuickActions(),
                  actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null)))
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const runningResearch = Number(mission.runningResearch ?? 0)
      const runningCritics = Number(mission.runningCritics ?? 0)
      const val = validationMeta(mission, t)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const stalledCount = missionStalledCount(liveActivity)
      const blockedTasksCount = missionBlockedTasksCount(mission)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
      const boardPlanningStats = mission.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const boardAdvisory = resolveAdvisoryView(mission)
      const boardAdvisoryRuns = Number.isInteger(boardPlanningStats?.advisoryRuns)
        ? boardPlanningStats.advisoryRuns
        : Number(boardPlanningStats?.criticRuns ?? 0)
      const boardAdvisoryLoops = Number.isInteger(boardPlanningStats?.advisoryLoopsUsed)
        ? boardPlanningStats.advisoryLoopsUsed
        : 0
      const boardClarificationStatus = typeof mission.clarifications?.status === 'string' && mission.clarifications.status.trim()
        ? mission.clarifications.status.trim()
        : (typeof boardPlanningStats?.lastClarifications?.status === 'string' && boardPlanningStats.lastClarifications.status.trim()
          ? boardPlanningStats.lastClarifications.status.trim()
          : null)
      const showBoardPlanningSummary = Boolean(mission.phase === 'planning')
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const validationHistory = Array.isArray(mission.validationHistory) ? mission.validationHistory : []
      const capabilityGrants = Array.isArray(mission.capabilityGrants)
        ? mission.capabilityGrants.filter(g => g && typeof g === 'object')
        : []
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object' ? mission.repoMirror : null
      const repoMirrorShortDir = formatRepoMirrorDir(repoMirror?.dir)
      const repoMirrorSyncedAt = formatDateTime(repoMirror?.lastSyncedAt, activeLocaleOf(ctx))
      const isCompleted = mission.phase === 'completed'
      const hasApprovedPlan = Boolean(mission.approved || Number(mission.planVersion ?? 0) > 0)
      const effectiveView = activeView === 'models'
        ? 'models'
        : activeView === 'cockpit'
          ? 'cockpit'
          : (activeView === 'plan' && hasApprovedPlan ? 'plan' : 'board')
      const blockedText = blockedReasonText(mission)

      const counts = {
        all: tasks.length,
        running: tasks.filter(task => task?.status === 'in_progress').length,
        pending: tasks.filter(task => !task?.status || task.status === 'pending' || task.status === 'blocked').length,
        done: tasks.filter(task => task?.status === 'completed').length,
        problems: tasks.filter(isProblemTask).length,
      }
      const filteredTasks = filterMissionTasks(tasks, taskFilter, {
        milestoneId: milestoneFilter,
        query: searchQuery,
      })
      const shouldGroupByMilestone = groupByMilestone !== null
        ? groupByMilestone
        : (milestones.length > 1 && milestoneFilter === 'all')
      const phaseSteps = computeMissionPhaseSteps(mission)
      const taskProgress = computeTaskProgressSegments(tasks)

      const blockers = Array.isArray(mission.lastValidation?.blockers)
        ? mission.lastValidation.blockers.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const notes = Array.isArray(mission.lastValidation?.notes)
        ? mission.lastValidation.notes.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const lastAssertionResults = Array.isArray(mission.lastValidation?.assertionResults)
        ? mission.lastValidation.assertionResults
        : []
      const adversarialChecks = Array.isArray(mission.lastValidation?.adversarialChecks)
        ? mission.lastValidation.adversarialChecks.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const sameModelWarn = sameModelWarningBadge(mission.lastValidation?.sameModelAsWorker, t)
      const hostGate = mission.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      const validationFindings = Array.isArray(mission.lastValidation?.findings)
        ? mission.lastValidation.findings.filter(item => item && typeof item === 'object')
        : []
      const ledgerInfo = (() => {
        const raw = mission.lastValidation?.blockerLedger ?? mission.blockerLedger
        if (!raw) return null
        if (Array.isArray(raw)) {
          const entries = raw.filter(item => item && typeof item === 'object')
          if (entries.length === 0) return null
          const resolved = entries.filter(item => item.status === 'resolved').length
          return {
            round: null,
            entries,
            resolved,
            unresolved: entries.length - resolved,
            scopeDriftWarning: false,
            scopeDriftReasons: [],
          }
        }
        if (typeof raw !== 'object') return null
        const entries = Array.isArray(raw.entries) ? raw.entries.filter(item => item && typeof item === 'object') : []
        const counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : null
        const resolved = Number.isSafeInteger(counts?.resolved)
          ? counts.resolved
          : entries.filter(item => item.status === 'resolved').length
        const unresolved = Number.isSafeInteger(raw.unresolvedCount)
          ? raw.unresolvedCount
          : (counts
            ? (Number(counts.open ?? 0) + Number(counts.persistent ?? 0) + Number(counts.newly_introduced ?? 0))
            : entries.filter(item => item.status !== 'resolved').length)
        if (entries.length === 0 && resolved === 0 && unresolved === 0 && !raw.scopeDriftWarning) return null
        return {
          round: Number.isSafeInteger(raw.round) ? raw.round : null,
          entries,
          resolved,
          unresolved,
          scopeDriftWarning: Boolean(raw.scopeDriftWarning),
          scopeDriftReasons: Array.isArray(raw.scopeDriftReasons) ? raw.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean) : [],
        }
      })()
      const scopeDriftWarning = Boolean(mission.lastValidation?.scopeDriftWarning || ledgerInfo?.scopeDriftWarning)
      const scopeDriftReasons = (() => {
        const direct = Array.isArray(mission.lastValidation?.scopeDriftReasons)
          ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
          : []
        if (direct.length > 0) return direct
        return ledgerInfo?.scopeDriftReasons ?? []
      })()
      const renderBlockerLedger = keyPrefix => (ledgerInfo
        ? h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-validation-blocker-ledger': String(ledgerInfo.entries.length),
        },
          h('div', { style: S.row },
            h('span', { style: { ...S.label, fontWeight: 600 } },
              t('board.validationBlockerLedger', { count: ledgerInfo.entries.length })),
            h('span', { style: S.pill },
              t('board.ledgerCounts', { resolved: ledgerInfo.resolved, unresolved: ledgerInfo.unresolved }))),
          ...ledgerInfo.entries.map((entry, idx) => {
            const st = String(entry.status || 'open')
            const stText = Object.prototype.hasOwnProperty.call(DICT_EN, `board.ledgerStatus.${st}`)
              ? t(`board.ledgerStatus.${st}`)
              : st
            return h('div', {
              key: `${keyPrefix}-${entry.id || idx}`,
              style: { display: 'flex', alignItems: 'flex-start', gap: '6px', flexWrap: 'wrap' },
            },
              h('span', { style: ledgerStatusStyle(st), 'data-mission-ledger-status': st }, stText),
              entry.severity ? h('span', { style: findingSeverityStyle(String(entry.severity)) }, String(entry.severity)) : null,
              entry.assertionId ? h('span', { style: S.pill }, String(entry.assertionId)) : null,
              h('span', { style: { ...S.note, overflowWrap: 'anywhere' } },
                String(entry.message || entry.fingerprint || entry.id || '')))
          }))
        : null)
      const integrationBranch = typeof mission.integration?.branch === 'string' && mission.integration.branch.trim()
        ? mission.integration.branch.trim()
        : null
      const conflictIds = Array.isArray(mission.integration?.conflictTaskIds)
        ? mission.integration.conflictTaskIds.map(id => String(id ?? '').trim()).filter(Boolean)
        : []
      const outOfScopeIds = tasks
        .filter(task => task?.integrationStatus === 'out_of_scope' && task?.id)
        .map(task => String(task.id))

      const hoveredAssertionTaskIds = hoveredAssertionId
        ? new Set(tasks
          .filter(task => (Array.isArray(task?.assertionIds) && task.assertionIds.includes(hoveredAssertionId))
            || (Array.isArray(task?.fixForAssertions) && task.fixForAssertions.includes(hoveredAssertionId)))
          .map(task => task.id))
        : null

      const selectedTaskLiveJob = selectedTaskObj
        ? mergedActiveJobs.find(j => j.taskId === selectedTaskObj.id || (selectedTaskObj.childId && j.childId === selectedTaskObj.childId)) ?? null
        : null

      const visibleHistory = showAllHistory ? [...validationHistory].reverse() : validationHistory.slice(-8).reverse()
      const hasActiveFilters = taskFilter !== 'all' || milestoneFilter !== 'all' || Boolean(searchQuery.trim())

      const renderTaskCard = task => {
        const integration = taskIntegrationBadge(task, t)
        const salvageInfo = taskSalvageInfo(task, t)
        const commit = shortCommit(task.integratedHead || task.gitSummary?.head)
        const secondary = taskSecondaryText(task, t)
        const tokenText = formatCompactTokens(sumTokenUsage(task.usage))
        const persona = formatPersonaBadge(task)
        const isSelected = selectedTaskId === task.id
        const isHighlighted = hoveredTaskId === task.id || Boolean(hoveredAssertionTaskIds?.has(task.id))
        const openDetail = () => {
          rescue.clear()
          setSelectedTaskId(cur => (cur === task.id ? null : task.id))
        }

        return h('li', {
          key: task.id,
          role: 'button',
          tabIndex: 0,
          className: 'mp-control mp-interactive-card',
          'data-mission-task-card': task.id,
          'data-selected': isSelected ? 'true' : undefined,
          'data-highlighted': isHighlighted ? 'true' : undefined,
          'aria-expanded': isSelected,
          style: S.taskCardInteractive,
          onClick: openDetail,
          onMouseEnter: () => setHoveredTaskId(task.id),
          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
          onKeyDown: event => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              openDetail()
            }
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              task.status === 'blocked' && task.blockInfo?.reasonCode
                ? h('span', {
                  style: { ...S.pill, ...S.pillWarn },
                  'data-mission-task-block-reason': String(task.blockInfo.reasonCode),
                }, blockReasonLabel(task.blockInfo.reasonCode, t))
                : null,
              h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)))),
          secondary
            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, secondary)
            : null,
          h('div', { style: S.row },
            !shouldGroupByMilestone && task.milestoneId
              ? h('span', { style: S.pill }, String(task.milestoneId))
              : null,
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            persona
              ? h('span', {
                style: { ...S.pill, ...S.pillActive },
                title: persona.title,
                'data-mission-persona-badge': persona.slug || persona.label,
              }, persona.text)
              : null,
            task.route?.model
              ? h('span', {
                style: S.pill,
                title: `${task.route.provider || '?'}/${task.route.model}${task.route.reasoningEffort ? `@${task.route.reasoningEffort}` : ''}`,
              }, String(task.route.model))
              : null,
            task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
            task.branch ? h('span', { style: S.pill }, task.branch) : null,
            integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
            salvageInfo
              ? h('span', {
                style: salvageInfo.isCleanSalvage ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                'data-mission-task-salvageable': salvageInfo.isCleanSalvage ? 'clean' : 'partial',
                title: salvageInfo.changedFiles.length > 0 ? salvageInfo.changedFiles.join(', ') : salvageInfo.label,
              }, salvageInfo.label)
              : null,
            commit ? h('span', { style: S.pill, title: task.integratedHead || task.gitSummary?.head || '' }, t('board.commit', { sha: commit })) : null,
            h(ElapsedTime, { task, active: runningActive, style: S.pill }),
            tokenText ? h('span', { style: S.pill }, tokenText) : null,
            task.reportName
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                title: task.reportName,
                onClick: event => {
                  event?.stopPropagation?.()
                  handleOpenArtifact('report', task.reportName, tabInfo)
                },
              }, t('board.taskReport'))
              : null))
      }

      const renderTaskList = () => {
        if (filteredTasks.length === 0) {
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.noFilteredTasks')),
            hasActiveFilters
              ? h('div', { style: S.row },
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  onClick: () => {
                    setTaskFilter('all')
                    setMilestoneFilter('all')
                    setSearchQuery('')
                  },
                }, t('board.clearFilters')))
              : null)
        }
        if (!shouldGroupByMilestone) {
          return h('ul', { style: S.taskList }, ...filteredTasks.map(renderTaskCard))
        }
        const groups = milestones.map(ms => ({
          id: ms.id,
          label: t('board.milestoneTitle', { id: ms.id, title: ms.title || '' }),
          tasks: filteredTasks.filter(task => (task?.milestoneId || 'M1') === ms.id),
        }))
        const known = new Set(milestones.map(ms => ms.id))
        const extras = filteredTasks.filter(task => !known.has(task?.milestoneId || 'M1'))
        if (extras.length > 0) groups.push({ id: '_other', label: 'Other', tasks: extras })
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          ...groups.filter(g => g.tasks.length > 0).map(group => h('div', {
            key: `ms-grp-${group.id}`,
            'data-mission-milestone-group': group.id,
            style: { display: 'flex', flexDirection: 'column', gap: '6px' },
          },
            h('p', { style: { ...S.label, fontWeight: 600, margin: 0 } }, `${group.label} (${group.tasks.length})`),
            h('ul', { style: S.taskList }, ...group.tasks.map(renderTaskCard)))))
      }

      const KANBAN_COLUMNS = [
        { key: 'pending', dotColor: 'var(--dsw-alias-label-tertiary)' },
        { key: 'running', dotColor: 'var(--dsw-alias-state-business-primary)' },
        { key: 'problems', dotColor: 'var(--dsw-alias-state-error-primary)' },
        { key: 'done', dotColor: 'var(--dsw-alias-state-success-primary)' },
      ]

      const renderKanbanCard = (task, colKey) => {
        const persona = formatPersonaBadge(task)
        const integration = taskIntegrationBadge(task, t)
        const isSelected = selectedTaskId === task.id
        const isHighlighted = hoveredTaskId === task.id || Boolean(hoveredAssertionTaskIds?.has(task.id))
        const openDetail = () => {
          rescue.clear()
          setSelectedTaskId(cur => (cur === task.id ? null : task.id))
        }
        return h('li', {
          key: `kb-${task.id}`,
          role: 'button',
          tabIndex: 0,
          className: 'mp-control mp-interactive-card',
          'data-mission-kanban-card': task.id,
          'data-mission-task-card': task.id,
          'data-selected': isSelected ? 'true' : undefined,
          'data-highlighted': isHighlighted ? 'true' : undefined,
          'aria-expanded': isSelected,
          style: S.kanbanCard,
          onClick: openDetail,
          onMouseEnter: () => setHoveredTaskId(task.id),
          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
          onKeyDown: event => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              openDetail()
            }
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '4px', minWidth: 0 } },
            h('strong', { style: { fontSize: '11px', lineHeight: '15px', overflowWrap: 'anywhere' } }, `${task.id} — ${task.subject || ''}`),
            colKey === 'problems'
              ? h('span', { style: { ...taskStatusStyle(task.status), flexShrink: 0 } },
                task.status === 'blocked' && task.blockInfo?.reasonCode
                  ? blockReasonLabel(task.blockInfo.reasonCode, t)
                  : taskStatusLabel(task.status, t))
              : null),
          h('div', { style: { ...S.row, gap: '4px' } },
            task.milestoneId ? h('span', { style: S.pill }, String(task.milestoneId)) : null,
            h('span', { style: S.pill }, String(task.mode || 'readonly')),
            persona
              ? h('span', {
                style: { ...S.pill, ...S.pillActive },
                title: persona.title,
                'data-mission-persona-badge': persona.slug || persona.label,
              }, persona.text)
              : null,
            integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
            task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
            h(ElapsedTime, { task, active: runningActive, style: S.pill })),
          (task.childId || task.reportName)
            ? h('div', { style: { ...S.row, gap: '4px' } },
              task.childId
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-kanban-chat': task.id,
                  onClick: event => {
                    event?.stopPropagation?.()
                    handleOpenSubagent(task.childId, 'one-shot')
                  },
                }, t('board.kanbanChat'))
                : null,
              task.reportName
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                  title: task.reportName,
                  onClick: event => {
                    event?.stopPropagation?.()
                    handleOpenArtifact('report', task.reportName, tabInfo)
                  },
                }, t('board.taskReport'))
                : null)
            : null)
      }

      const renderTaskKanban = () => {
        if (filteredTasks.length === 0) {
          return renderTaskList()
        }
        const cols = partitionKanbanTasks(filteredTasks)
        return h('div', { className: 'mp-kanban-board', 'data-mission-task-kanban': '' },
          ...KANBAN_COLUMNS.map(col => {
            const items = cols[col.key] || []
            return h('div', {
              key: col.key,
              className: 'mp-kanban-col',
              'data-mission-kanban-col': col.key,
            },
              h('div', { style: S.kanbanColHeader },
                h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 } },
                  h('span', { style: { ...S.dot, background: col.dotColor } }),
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t(`board.kanbanCol.${col.key}`))),
                h('span', { style: S.pill }, String(items.length))),
              items.length === 0
                ? h('p', { style: S.kanbanEmpty }, t('board.kanbanEmptyCol'))
                : h('ul', { className: 'mp-kanban-col-list' }, ...items.map(task => renderKanbanCard(task, col.key))))
          }))
      }

      const planTabLabel = Number.isInteger(mission.planVersion) && mission.planVersion > 0
        ? t('board.viewPlanVersion', { version: mission.planVersion })
        : t('board.viewPlan')

      return h('div', { style: S.boardShell, 'data-mission-board': 'active', 'data-mission-board-view': effectiveView, 'aria-busy': pending },
        h('div', { style: S.boardHeader },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
            h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, mission.title || t('board.title')),
            h('div', { style: S.row },
              h('div', { style: S.segmented, role: 'tablist', 'aria-label': t('board.title') },
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: 'mp-control',
                  'aria-selected': effectiveView === 'board',
                  'data-mission-board-view-tab': 'board',
                  style: effectiveView === 'board' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => setActiveView('board'),
                }, t('board.viewBoard')),
                hasApprovedPlan
                  ? h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'mp-control',
                    'aria-selected': effectiveView === 'plan',
                    'data-mission-board-view-tab': 'plan',
                    style: effectiveView === 'plan' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                    onClick: () => {
                      setSelectedTaskId(null)
                      setActiveView('plan')
                    },
                  }, planTabLabel)
                  : null,
                h('button', {
                  type: 'button',
                  role: 'tab',
                  className: 'mp-control',
                  'aria-selected': effectiveView === 'models',
                  'data-mission-board-view-tab': 'models',
                  style: effectiveView === 'models' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
                  onClick: () => {
                    setSelectedTaskId(null)
                    setActiveView('models')
                  },
                }, t('board.viewModels'))),
              ...renderWindowControls(),
              hasApprovedPlan
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: !sessionId && typeof onOpenArtifact !== 'function',
                  title: t('board.openPlanSplit'),
                  'aria-label': t('board.openPlanSplit'),
                  'data-mission-open-plan-split': '',
                  onClick: () => {
                    const versions = Array.isArray(mission.planVersions) ? mission.planVersions : []
                    const latestVersion = [...versions].sort((a, b) => Number(b?.version ?? 0) - Number(a?.version ?? 0))[0]
                    if (latestVersion?.artifactName) {
                      handleOpenArtifact('plan_version', latestVersion.artifactName, tabInfo)
                    } else {
                      handleOpenArtifact('plan', undefined, tabInfo)
                    }
                  },
                }, '↗')
                : null,
              h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)))),
          ...(effectiveView === 'cockpit' ? [] : [
          mission.objective
            ? (() => {
              const objStr = String(mission.objective).trim()
              const objLong = objStr.length > 90 || objStr.includes('\n')
              return h('div', {
                className: 'mp-objective-box',
                'data-mission-board-objective': objectiveExpanded ? 'expanded' : 'clamped',
              },
                h('p', {
                  className: 'mp-objective-text',
                  'data-clamped': (objLong && !objectiveExpanded) ? 'true' : 'false',
                  'data-expanded': (objLong && objectiveExpanded) ? 'true' : 'false',
                  title: objLong && !objectiveExpanded ? objStr : undefined,
                }, `${t('board.objective')}: ${objStr}`),
                objLong
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control mp-objective-toggle',
                    'aria-expanded': objectiveExpanded,
                    'aria-label': t('cockpit.objectiveToggleAria'),
                    'data-mission-board-toggle-objective': objectiveExpanded ? 'expanded' : 'collapsed',
                    onClick: () => setObjectiveExpanded(cur => !cur),
                  }, objectiveExpanded ? `${t('cockpit.objectiveShowLess')} ▴` : `${t('cockpit.objectiveShowMore')} ▾`)
                  : null)
            })()
            : null,
          h('div', {
            className: 'mp-stepper',
            'data-mission-phase-stepper': '',
            role: 'list',
            'aria-label': t('board.stepperAria'),
          },
            ...phaseSteps.flatMap((step, idx) => {
              const stepStyle = step.state === 'done'
                ? { ...S.stepPill, ...S.stepPillDone }
                : step.state === 'active'
                  ? { ...S.stepPill, ...S.stepPillActive }
                  : step.state === 'paused'
                    ? { ...S.stepPill, ...S.stepPillWarn }
                    : step.state === 'blocked'
                      ? { ...S.stepPill, ...S.stepPillError }
                      : S.stepPill
              const stepLabel = step.state === 'done' ? `✓ ${t(`phase.${step.id}`)}` : t(`phase.${step.id}`)
              const node = h('span', {
                key: `step-${step.id}`,
                role: 'listitem',
                style: stepStyle,
                'data-mission-phase-step': step.id,
                'data-mission-phase-state': step.state,
                'aria-current': (step.state === 'active' || step.state === 'paused' || step.state === 'blocked') ? 'step' : undefined,
              }, stepLabel)
              return idx > 0
                ? [h('span', { key: `sep-${step.id}`, style: S.stepConnector, 'aria-hidden': 'true' }, '›'), node]
                : [node]
            })),
          taskProgress.total > 0
            ? h('div', {
              style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
              'data-mission-board-progress': '',
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, t('board.progressSummary', { done: taskProgress.done, total: taskProgress.total, pct: taskProgress.pct })),
                (taskProgress.running > 0 || taskProgress.problems > 0)
                  ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                    taskProgress.running > 0
                      ? h('span', { style: { color: 'var(--dsw-alias-state-business-primary)', fontWeight: 500 } },
                        `${t('board.kanbanCol.running')}: ${taskProgress.running}`)
                      : null,
                    taskProgress.problems > 0
                      ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 500 } },
                        `${t('board.kanbanCol.problems')}: ${taskProgress.problems}`)
                      : null)
                  : null),
              h('div', {
                className: 'mp-progress-track',
                role: 'progressbar',
                'aria-valuenow': taskProgress.pct,
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-label': t('board.progressAria', { pct: taskProgress.pct }),
              },
                taskProgress.donePct > 0
                  ? h('div', { 'data-mission-progress-seg': 'done', style: { ...S.progressSegDone, width: `${taskProgress.donePct}%` } })
                  : null,
                taskProgress.runningPct > 0
                  ? h('div', { 'data-mission-progress-seg': 'running', style: { ...S.progressSegRunning, width: `${taskProgress.runningPct}%` } })
                  : null,
                taskProgress.problemsPct > 0
                  ? h('div', { 'data-mission-progress-seg': 'problems', style: { ...S.progressSegProblem, width: `${taskProgress.problemsPct}%` } })
                  : null))
            : null,
          milestones.length > 0
            ? h('div', {
              className: 'mp-milestone-strip',
              'data-mission-milestone-strip': '',
              'aria-label': t('board.milestoneStripAria'),
            },
              ...milestones.map(ms => {
                const isSelected = milestoneFilter === ms.id
                const msDone = Number(ms.completed ?? 0)
                const msTotal = Number(ms.total ?? 0)
                const msDotColor = ms.status === 'validated'
                  ? 'var(--dsw-alias-state-success-primary)'
                  : ms.status === 'failed'
                    ? 'var(--dsw-alias-state-error-primary)'
                    : ms.status === 'active'
                      ? 'var(--dsw-alias-state-business-primary)'
                      : 'var(--dsw-alias-label-tertiary)'
                return h('button', {
                  key: `ms-chip-${ms.id}`,
                  type: 'button',
                  className: 'mp-control',
                  'data-mission-milestone-chip': ms.id,
                  'aria-pressed': isSelected,
                  title: t('board.milestoneChipTooltip', { id: ms.id, title: ms.title || '', done: msDone, total: msTotal }),
                  style: isSelected ? { ...S.milestoneChip, ...S.milestoneChipActive } : S.milestoneChip,
                  onClick: () => {
                    rescue.clear()
                    setMilestoneFilter(cur => (cur === ms.id ? 'all' : ms.id))
                  },
                },
                  h('span', { style: { ...S.dot, background: msDotColor } }),
                  h('span', null, `${ms.id} (${msDone}/${msTotal})`))
              }))
            : null,
          h('div', { style: S.row },
            h('span', { style: S.pill }, t('dock.tasks', { done, total })),
            blockedTasksCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                'data-mission-board-blocked-tasks': String(blockedTasksCount),
              }, t('dock.blockedTasks', { count: blockedTasksCount }))
              : null,
            h('span', { style: S.pill }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
            runningValidators > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('dock.validators', { running: runningValidators }))
              : null,
            runningResearch > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-board-research': String(runningResearch) }, t('dock.research', { running: runningResearch }))
              : null,
            runningCritics > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-board-critics': String(runningCritics) }, t('dock.critics', { running: runningCritics }))
              : null,
            stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                role: 'alert',
                'data-mission-board-stalled': String(stalledCount),
              }, t('dock.stalledCount', { count: stalledCount }))
              : null,
            awaitingClarification
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                role: 'status',
                'data-mission-board-clarification': '',
              }, t('dock.awaitingClarification'))
              : null,
            h('span', { style: S.pill, 'data-mission-board-budget-mode': val.dualLabel ? 'dual' : 'legacy', title: val.tooltip }, val.validationLabel),
            val.hasAttemptMismatch
              ? h('span', {
                style: { ...S.pill, ...val.attemptsTone },
                'data-mission-validation-attempts': '',
                title: val.tooltip,
              }, val.attemptsLabel)
              : null,
            repoMirror && (repoMirrorShortDir || repoMirror.error)
              ? (repoMirror.error
                ? h('span', {
                  style: { ...S.pill, ...S.pillError },
                  'data-mission-repo-mirror': 'error',
                  title: t('board.repoMirrorErrorTooltip', { mode: repoMirror.mode || 'on-approve', error: repoMirror.error }),
                }, repoMirrorShortDir ? `${repoMirrorShortDir} · ${t('board.repoMirrorError')}` : t('board.repoMirrorError'))
                : h('span', {
                  style: S.pill,
                  'data-mission-repo-mirror': 'active',
                  title: `${t('board.repoMirrorTooltip', { mode: repoMirror.mode || 'on-approve', dir: repoMirror.dir })}${repoMirrorSyncedAt ? ` · ${repoMirrorSyncedAt}` : ''}`,
                }, repoMirrorShortDir))
              : null),
          showBoardPlanningSummary
            ? h('div', { style: S.row, 'data-mission-board-planning-summary': '' },
              mission.deepPlanning
                ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.planningModeDeep'))
                : h('span', { style: S.pill }, t('planView.planningModeAuto')),
              awaitingClarification
                ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('planView.interviewAwaiting'))
                : null,
              Number(boardPlanningStats?.clarificationsAsked ?? 0) > 0
                ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.interviewAsked', { count: boardPlanningStats.clarificationsAsked }))
                : (!awaitingClarification && !boardClarificationStatus
                  ? h('span', { style: S.pill }, t('planView.interviewReady'))
                  : null),
              boardClarificationStatus
                ? h('span', { style: boardClarificationStatus === 'clarified' ? { ...S.pill, ...S.pillSuccess } : S.pill },
                  Object.prototype.hasOwnProperty.call(DICT_EN, `planView.interviewStatus.${boardClarificationStatus}`)
                    ? t(`planView.interviewStatus.${boardClarificationStatus}`)
                    : boardClarificationStatus)
                : null,
              boardAdvisoryRuns > 0
                ? h('span', {
                  style: S.pill,
                  'data-mission-advisor-runs': String(boardAdvisoryRuns),
                  'data-mission-critic-runs': String(boardAdvisoryRuns),
                }, t('planView.advisorRuns', { count: boardAdvisoryRuns }))
                : null,
              boardAdvisoryLoops > 0
                ? h('span', {
                  style: S.pill,
                  'data-mission-advisor-loops': String(boardAdvisoryLoops),
                }, t('planView.advisorLoops', { count: boardAdvisoryLoops }))
                : null,
              boardAdvisory?.verdict
                ? h('span', {
                  style: advisorVerdictStyle(boardAdvisory.verdict),
                  'data-mission-advisory-verdict': String(boardAdvisory.verdict),
                }, t('planView.advisorBadge', { verdict: String(boardAdvisory.verdict) }))
                : (boardAdvisoryRuns === 0
                  ? h('span', { style: S.pill }, t('planView.advisorStandby'))
                  : null),
              boardAdvisory && boardAdvisory.criticalFindings.length > 0
                ? h('span', { style: { ...S.pill, ...S.pillError } }, t('planView.advisorFindings', { count: boardAdvisory.criticalFindings.length }))
                : null,
              boardAdvisory && boardAdvisory.warnings.length > 0
                ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('planView.advisorWarnings', { count: boardAdvisory.warnings.length }))
                : null)
            : null,
          showBoardPlanningSummary
            ? h(PlanningDiagnosticsPanel, {
              ctx,
              sessionId,
              mission,
              onOpenArtifact: spec => handleOpenArtifact(spec.kind, spec.name, tabInfo),
              t,
            })
            : null,
          awaitingClarification
            ? h('p', { style: S.warnNotice, role: 'status', 'data-mission-board-clarification-banner': '' }, t('board.awaitingClarificationBanner'))
            : null,
          mission.stoppingUnconfirmed
            ? h('p', { style: S.warnNotice, role: 'alert' }, t('board.stoppingWarning'))
            : null,
          blockedText
            ? h('p', { style: S.warnNotice, role: 'alert', 'data-mission-board-blocked': '' }, t('board.blockedBanner', { reason: blockedText }))
            : null,
          mission.pendingReapproval
            ? h('p', { style: S.warnNotice, role: 'alert', 'data-mission-board-reapproval': '' }, t('board.pendingReapprovalBanner'))
            : null,
          keptCount > 0
            ? h('p', { style: S.warnNotice, role: 'status', 'aria-live': 'polite' }, t('board.keptWorktrees', { count: keptCount }))
            : null,
          h('div', { style: S.row },
            !isCompleted
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: pending,
                onClick: () => {
                  rescue.clear()
                  void run(mission.paused ? '/mission resume' : '/mission pause')
                },
              }, mission.paused ? t('dock.resume') : t('dock.pause'))
              : null,
            !isCompleted
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: pending,
                'aria-pressed': rescue.armed || undefined,
                onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
              }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue'))
              : null,
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: pending,
              onClick: () => {
                rescue.clear()
                void run('/mission status')
              },
            }, t('board.status'))),
          ]),
          actionError ? h('p', { style: S.error, role: 'alert', 'data-mission-board-error': '' }, actionError) : null),
        h('div', { className: 'mp-board-body', style: S.boardBodyRow },
          effectiveView === 'cockpit'
            ? h(MissionControlView, {
              ctx,
              sessionId,
              useProjection,
              missionFace,
              sessions: resolvedSessions,
              liveActivity,
              embeddedInBoard: true,
              onRunCommand,
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onOpenBoard: () => setActiveView('board'),
              onOpenModels: () => setActiveView('models'),
              t,
            })
            : h('div', { style: S.boardScroll, 'data-mission-board-scroll': '' },
              effectiveView === 'models'
                ? h(MissionModelsPanel, { ctx, sessionId, mission, workspaceState, t })
                : effectiveView === 'plan'
                  ? h(FinalizedPlanView, {
                    ctx,
                    sessionId,
                    mission,
                    tabInfo,
                    onOpenArtifact: handleOpenArtifact,
                    onInspectTask: id => {
                      setActiveView('board')
                      setSelectedTaskId(id)
                    },
                    t,
                  })
                  : h('div', { style: S.boardInner },
                  renderEnvAlertBanner(),
                  isCompleted && mission.finalSummary
                  ? h('section', { style: S.section, 'data-mission-final-summary': '' },
                    h('p', { style: S.title }, t('board.finalSummaryHeading')),
                    renderMarkdownBlock({ text: mission.finalSummary, raw: false, t, preStyle: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'inherit', lineHeight: '1.6' } }))
                  : null,
                h(ActiveAgentsStrip, {
                  sessionId,
                  mission,
                  liveActivity,
                  tokenTotalFor,
                  tabInfo,
                  open: sectionsOpen.agents,
                  onToggle: () => toggleSection('agents'),
                  hoveredTaskId,
                  selectedTaskId,
                  onHoverTask: setHoveredTaskId,
                  onSelectTask: id => setSelectedTaskId(id),
                  onFilterMilestone: id => {
                    setMilestoneFilter(cur => (cur === id ? 'all' : id))
                    setSectionsOpen(cur => ({ ...cur, tasks: true }))
                  },
                  onOpenArtifact: handleOpenArtifact,
                  onOpenSubagent: handleOpenSubagent,
                  onRescue: handleRescue,
                  pending,
                  t,
                }),
                capabilityGrants.length > 0
                  ? h(BoardSection, {
                    id: 'capabilityGrants',
                    sessionId,
                    title: t('board.grantsHeading', { count: capabilityGrants.length }),
                    badge: h('span', { style: { ...S.pill, ...S.pillWarn } }, String(capabilityGrants.length)),
                    open: sectionsOpen.capabilityGrants,
                    onToggle: () => toggleSection('capabilityGrants'),
                  },
                    h('ul', { style: S.taskList, 'data-mission-capability-grants': '' },
                      ...[...capabilityGrants].reverse().map((grant, gIdx) => {
                        const addedGroups = Array.isArray(grant.addedToolGroups) ? grant.addedToolGroups.filter(Boolean) : []
                        const addedTools = Array.isArray(grant.addedTools) ? grant.addedTools.filter(Boolean) : []
                        const addedSkills = Array.isArray(grant.addedSkills) ? grant.addedSkills.filter(Boolean) : []
                        const grantTime = formatDateTime(grant.at, activeLocaleOf(ctx))
                        const isUser = grant.grantedBy === 'user'
                        return h('li', {
                          key: grant.id || `grant-${gIdx}`,
                          'data-mission-capability-grant': grant.id || String(gIdx),
                          style: S.taskCard,
                        },
                          h('div', { style: S.row },
                            h('span', {
                              style: isUser ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                            }, isUser ? t('board.grantByUser') : t('board.grantByLead')),
                            grant.target
                              ? h('span', { style: S.pill }, t('board.grantTarget', { target: grant.target }))
                              : null,
                            grantTime ? h('span', { style: S.note }, grantTime) : null),
                          (addedGroups.length > 0 || addedTools.length > 0 || addedSkills.length > 0 || grant.personaSlug)
                            ? h('div', { style: S.row },
                              addedGroups.length > 0
                                ? [
                                    h('span', { key: 'gl', style: S.label }, `${t('board.grantGroups')}:`),
                                    ...addedGroups.map((g, i) => h('code', { key: `gg-${i}`, style: S.codeChip }, String(g))),
                                  ]
                                : null,
                              addedTools.length > 0
                                ? [
                                    h('span', { key: 'tl', style: S.label }, `${t('board.grantTools')}:`),
                                    ...addedTools.map((tool, i) => h('code', { key: `gt-${i}`, style: S.codeChip }, String(tool))),
                                  ]
                                : null,
                              addedSkills.length > 0
                                ? [
                                    h('span', { key: 'sl', style: S.label }, `${t('board.grantSkills')}:`),
                                    ...addedSkills.map((skill, i) => h('span', { key: `gs-${i}`, style: { ...S.pill, ...S.pillActive } }, String(skill))),
                                  ]
                                : null,
                              grant.personaSlug
                                ? [
                                    h('span', { key: 'pl', style: S.label }, `${t('board.grantPersona')}:`),
                                    h('span', { key: 'pv', style: { ...S.pill, ...S.pillActive } }, `🧩 ${grant.personaSlug}`),
                                  ]
                                : null)
                            : null,
                          grant.reason
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(grant.reason))
                            : null)
                      })))
                  : null,
                h(BoardSection, {
                  id: 'milestones',
                  sessionId,
                  title: t('board.milestonesHeading', { count: milestones.length }),
                  badge: milestoneFilter !== 'all'
                    ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('board.milestoneFiltered', { id: milestoneFilter }))
                    : null,
                  open: sectionsOpen.milestones,
                  onToggle: () => toggleSection('milestones'),
                },
                  milestones.length === 0
                    ? h('p', { style: S.note }, t('board.noMilestones'))
                    : h('ul', { style: S.taskList },
                      ...milestones.map(milestone => {
                        const msAttempts = typeof milestone.attempts === 'number'
                          && Number.isInteger(milestone.attempts)
                          && milestone.attempts >= 0
                          ? milestone.attempts
                          : 0
                        const fallbackBudgetMax = typeof mission.validationBudget?.maxRounds === 'number'
                          && Number.isInteger(mission.validationBudget.maxRounds)
                          && mission.validationBudget.maxRounds >= 1
                          ? mission.validationBudget.maxRounds
                          : (typeof mission.maxValidationRounds === 'number'
                            && Number.isInteger(mission.maxValidationRounds)
                            && mission.maxValidationRounds >= 1
                            ? mission.maxValidationRounds
                            : null)
                        const msMaxAttempts = typeof milestone.maxAttempts === 'number'
                          && Number.isInteger(milestone.maxAttempts)
                          && milestone.maxAttempts >= 1
                          ? milestone.maxAttempts
                          : fallbackBudgetMax
                        const isFiltered = milestoneFilter === milestone.id
                        const toggleMsFilter = () => {
                          setMilestoneFilter(cur => (cur === milestone.id ? 'all' : milestone.id))
                        }
                        const msDone = Number(milestone.completed ?? 0)
                        const msTotal = Number(milestone.total ?? 0)
                        const msPct = msTotal > 0 ? Math.min(100, Math.round((msDone / msTotal) * 100)) : 0
                        const msScrutiny = milestone.scrutinyBudget && typeof milestone.scrutinyBudget === 'object' ? milestone.scrutinyBudget : null
                        const msUserTesting = milestone.userTestingBudget && typeof milestone.userTestingBudget === 'object' ? milestone.userTestingBudget : null
                        const msDualBudgetText = msScrutiny && msUserTesting && mission.validationMode !== 'single'
                          ? t('board.milestoneBudgetDual', {
                            sUsed: Math.max(Number(msScrutiny.attempts ?? 0), Number(msScrutiny.rounds ?? 0)),
                            sMax: Number(msScrutiny.max ?? msMaxAttempts ?? 3),
                            utUsed: Math.max(Number(msUserTesting.attempts ?? 0), Number(msUserTesting.rounds ?? 0)),
                            utMax: Number(msUserTesting.max ?? msMaxAttempts ?? 3),
                          })
                          : null
                        return h('li', {
                          key: milestone.id,
                          role: 'button',
                          tabIndex: 0,
                          className: 'mp-control mp-interactive-card',
                          'data-mission-milestone-card': milestone.id,
                          'data-selected': isFiltered ? 'true' : undefined,
                          style: S.taskCardInteractive,
                          onClick: toggleMsFilter,
                          onKeyDown: event => {
                            if (event?.key === 'Enter' || event?.key === ' ') {
                              event.preventDefault?.()
                              toggleMsFilter()
                            }
                          },
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                            h('strong', { style: { fontSize: '12px' }, title: milestone.title || '' },
                              t('board.milestoneTitle', { id: milestone.id, title: milestone.title || '' })),
                            h('span', { style: milestoneStatusStyle(milestone.status) },
                              t(milestone.status === 'validated' ? 'board.milestoneValidated' : milestone.status === 'failed' ? 'board.milestoneFailed' : milestone.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending'))),
                          milestone.description
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, milestone.description)
                            : null,
                          msTotal > 0
                            ? h('div', {
                              className: 'mp-progress-track mp-progress-track-thin',
                              'data-mission-milestone-progress': milestone.id,
                            },
                              msPct > 0
                                ? h('div', { style: { ...S.progressSegDone, width: `${msPct}%` } })
                                : null)
                            : null,
                          h('div', { style: S.row },
                            h('span', { style: S.pill }, t('board.milestoneTasks', { done: msDone, total: msTotal })),
                            msDualBudgetText
                              ? h('span', { style: S.pill, 'data-mission-milestone-budget': 'dual' }, msDualBudgetText)
                              : (typeof msMaxAttempts === 'number' && Number.isInteger(msMaxAttempts) && msMaxAttempts >= 1
                                ? h('span', { style: S.pill }, t('board.milestoneBudget', { attempts: msAttempts, max: msMaxAttempts }))
                                : null),
                            milestone.budgetExhausted
                              ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('board.milestoneBudgetExhausted'))
                              : null,
                            h('span', { style: verdictPillStyle(milestone.scrutiny?.verdict) },
                              `${t('board.validator.scrutiny')}: ${milestone.scrutiny?.verdict || t('board.validator.pending')}`),
                            h('span', { style: verdictPillStyle(milestone.userTesting?.verdict) },
                              `${t('board.validator.userTesting')}: ${milestone.userTesting?.verdict || (milestone.userTesting?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`)))
                      }))),
                h(BoardSection, {
                  id: 'contract',
                  sessionId,
                  title: t('board.assertionsHeading', { count: assertions.length }),
                  open: sectionsOpen.contract,
                  onToggle: () => toggleSection('contract'),
                },
                  assertions.length === 0
                    ? h('p', { style: S.note }, t('board.noAssertions'))
                    : h('ul', { style: S.taskList },
                      ...assertions.map(assertion => {
                        const highlighted = Boolean(
                          hoveredAssertionId === assertion.id
                          || (hoveredTaskId && tasks.some(tk => tk.id === hoveredTaskId && ((tk.assertionIds || []).includes(assertion.id) || (tk.fixForAssertions || []).includes(assertion.id)))),
                        )
                        return h('li', {
                          key: assertion.id,
                          className: 'mp-interactive-card',
                          'data-mission-assertion-card': assertion.id,
                          'data-highlighted': highlighted ? 'true' : undefined,
                          style: S.taskCard,
                          onMouseEnter: () => setHoveredAssertionId(assertion.id),
                          onMouseLeave: () => setHoveredAssertionId(cur => (cur === assertion.id ? null : cur)),
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                            h('strong', { style: { fontSize: '12px' } }, `${assertion.id} — ${assertion.description || ''}`),
                            h('span', { style: assertionStatusStyle(assertion.status) }, String(assertion.status || 'pending').toUpperCase())),
                          h('div', { style: S.row },
                            h('span', { style: S.pill }, `${assertion.milestoneId || 'M1'}`),
                            h('span', { style: S.pill }, String(assertion.verifier || 'both')),
                            assertion.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                            assertion.synthesized === true
                              ? h('span', {
                                style: { ...S.pill, ...S.pillWarn },
                                'data-mission-assertion-synthesized': assertion.id,
                              }, t('planView.assertionSynthesized'))
                              : null),
                          assertion.verifyHint
                            ? h('p', { style: S.note }, `${t('board.assertionVerifyHint')}: ${assertion.verifyHint}`)
                            : null,
                          assertion.evidence
                            ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${assertion.evidence}`)
                            : null)
                      }))),
                h(BoardSection, {
                  id: 'artifacts',
                  sessionId,
                  title: t('board.artifactsHeading'),
                  open: sectionsOpen.artifacts,
                  onToggle: () => toggleSection('artifacts'),
                },
                  h('div', { style: S.row },
                    ...[
                      ['plan', t('board.artifactPlan')],
                      ['contract', t('board.artifactContract')],
                      ['tasks', t('board.artifactTasks')],
                      ['knowledge', t('board.artifactKnowledge')],
                    ].map(([kind, label]) => h('button', {
                      key: kind,
                      type: 'button',
                      className: 'mp-control',
                      style: S.buttonCompact,
                      disabled: !sessionId && typeof onOpenArtifact !== 'function',
                      title: label,
                      'aria-label': label,
                      onClick: () => { handleOpenArtifact(kind, undefined, tabInfo) },
                    }, label)))),
                h(BoardSection, {
                  id: 'tasks',
                  sessionId,
                  title: t('board.tasksHeading', { count: tasks.length }),
                  open: sectionsOpen.tasks,
                  onToggle: () => toggleSection('tasks'),
                },
                  tasks.length === 0
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                      h('p', { style: S.note }, t('board.noTasks')),
                      renderQuickActions())
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                      h('div', { style: S.row },
                        ...[
                          ['all', t('board.filterAll'), counts.all],
                          ['running', t('board.filterRunning'), counts.running],
                          ['pending', t('board.filterPending'), counts.pending],
                          ['done', t('board.filterDone'), counts.done],
                          ['problems', t('board.filterProblems'), counts.problems],
                        ].map(([key, label, count]) => h('button', {
                          key,
                          type: 'button',
                          className: 'mp-control',
                          'data-mission-task-filter': key,
                          'aria-pressed': taskFilter === key,
                          style: taskFilter === key ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                          onClick: () => {
                            rescue.clear()
                            setTaskFilter(key)
                          },
                        }, `${label} (${count})`)),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          'data-mission-task-view-toggle': 'kanban',
                          'aria-pressed': taskViewMode === 'kanban',
                          'aria-label': t('board.viewKanbanAria'),
                          style: taskViewMode === 'kanban'
                            ? { ...S.buttonCompact, ...S.dockBtnAccent, marginLeft: 'auto' }
                            : { ...S.buttonCompact, marginLeft: 'auto' },
                          onClick: () => {
                            rescue.clear()
                            setTaskViewMode(cur => (cur === 'kanban' ? 'list' : 'kanban'))
                          },
                        }, t('board.viewKanban'))),
                      h('div', { style: S.row },
                        h('input', {
                          type: 'search',
                          className: 'mp-control',
                          'data-mission-task-search': '',
                          'aria-label': t('board.searchPlaceholder'),
                          placeholder: t('board.searchPlaceholder'),
                          style: S.searchInput,
                          value: searchQuery,
                          onChange: event => setSearchQuery(event?.target?.value ?? ''),
                        }),
                        milestones.length > 0 && taskViewMode === 'list'
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-group-milestone': '',
                            'aria-pressed': shouldGroupByMilestone,
                            style: shouldGroupByMilestone ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setGroupByMilestone(!shouldGroupByMilestone),
                          }, t('board.groupByMilestone'))
                          : null),
                      milestones.length > 1
                        ? h('div', { style: S.row },
                          h('button', {
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-milestone-filter': 'all',
                            'aria-pressed': milestoneFilter === 'all',
                            style: milestoneFilter === 'all' ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setMilestoneFilter('all'),
                          }, t('board.filterMilestoneAll')),
                          ...milestones.map(ms => h('button', {
                            key: `msf-${ms.id}`,
                            type: 'button',
                            className: 'mp-control',
                            'data-mission-milestone-filter': ms.id,
                            'aria-pressed': milestoneFilter === ms.id,
                            style: milestoneFilter === ms.id ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                            onClick: () => setMilestoneFilter(cur => (cur === ms.id ? 'all' : ms.id)),
                          }, ms.id)))
                        : null,
                      taskViewMode === 'kanban' ? renderTaskKanban() : renderTaskList())),
                h(BoardSection, {
                  id: 'validation',
                  sessionId,
                  title: t('board.validationHeading'),
                  open: sectionsOpen.validation,
                  onToggle: () => toggleSection('validation'),
                },
                  mission.lastValidation
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                      h('div', { style: S.row },
                        h('span', { style: verdictPillStyle(mission.lastValidation.verdict) },
                          String(mission.lastValidation.verdict || '')),
                        mission.lastValidation.validatorName
                          ? h('span', { style: S.note }, `@${mission.lastValidation.validatorName}`)
                          : null,
                        mission.lastValidation.milestoneId
                          ? h('span', { style: S.pill }, String(mission.lastValidation.milestoneId))
                          : null,
                        mission.lastValidation.reportName
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                            title: mission.lastValidation.reportName,
                            onClick: () => { handleOpenArtifact('report', mission.lastValidation.reportName, tabInfo) },
                          }, t('board.openVerdictReport'))
                          : null,
                        mission.lastValidation.childId
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childId, 'one-shot') },
                          }, t('agents.inspectChat'))
                          : null,
                        mission.lastValidation.childIds?.scrutiny
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childIds.scrutiny, 'one-shot') },
                          }, `${t('board.validator.scrutiny')} · ${t('agents.inspectChat')}`)
                          : null,
                        mission.lastValidation.childIds?.userTesting
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            onClick: () => { handleOpenSubagent(mission.lastValidation.childIds.userTesting, 'one-shot') },
                          }, `${t('board.validator.userTesting')} · ${t('agents.inspectChat')}`)
                          : null),
                      mission.scrutinyValidation || mission.userTestingValidation
                        ? (() => {
                          const sv = mission.scrutinyValidation && typeof mission.scrutinyValidation === 'object'
                            ? mission.scrutinyValidation
                            : null
                          const ut = mission.userTestingValidation && typeof mission.userTestingValidation === 'object'
                            ? mission.userTestingValidation
                            : null
                          const sChildId = sv?.childId || mission.lastValidation.childIds?.scrutiny || null
                          const utChildId = ut?.childId || mission.lastValidation.childIds?.userTesting || null
                          const sDur = formatWireDuration(sv?.durationMs)
                          const utDur = formatWireDuration(ut?.durationMs)
                          return h('div', { className: 'mp-dual-val-grid', 'data-mission-dual-validator-strip': '' },
                            h('div', { style: S.dualValCard, 'data-mission-dual-val-card': 'scrutiny' },
                              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                                h('span', { style: verdictPillStyle(sv?.verdict) },
                                  `${t('board.validator.scrutiny')}: ${sv?.verdict || t('board.validator.pending')}`),
                                sChildId
                                  ? h('button', {
                                    type: 'button',
                                    className: 'mp-control',
                                    style: S.buttonCompact,
                                    'data-mission-dual-val-chat': 'scrutiny',
                                    onClick: () => { handleOpenSubagent(sChildId, 'one-shot') },
                                  }, t('agents.inspectChat'))
                                  : null),
                              sv?.summary || sDur || sv?.validatorName
                                ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                                  [sv?.validatorName ? `@${sv.validatorName}` : null, sDur, sv?.summary || null].filter(Boolean).join(' · '))
                                : h('p', { style: S.note }, t('board.dualValPending'))),
                            h('div', { style: S.dualValCard, 'data-mission-dual-val-card': 'user_testing' },
                              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                                h('span', { style: verdictPillStyle(ut?.verdict) },
                                  `${t('board.validator.userTesting')}: ${ut?.verdict || (ut?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`),
                                utChildId
                                  ? h('button', {
                                    type: 'button',
                                    className: 'mp-control',
                                    style: S.buttonCompact,
                                    'data-mission-dual-val-chat': 'user_testing',
                                    onClick: () => { handleOpenSubagent(utChildId, 'one-shot') },
                                  }, t('agents.inspectChat'))
                                  : null),
                              ut?.skipped
                                ? h('p', { style: S.note }, t('board.dualValSkipped'))
                                : (ut?.summary || utDur || ut?.validatorName
                                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                                    [ut?.validatorName ? `@${ut.validatorName}` : null, utDur, ut?.summary || null].filter(Boolean).join(' · '))
                                  : h('p', { style: S.note }, t('board.dualValPending')))))
                        })()
                        : null,
                      sameModelWarn
                        ? h('p', {
                          style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px' },
                          role: 'alert',
                          title: sameModelWarn.title,
                          'data-mission-validation-same-model': 'true',
                        }, `⚠ ${sameModelWarn.label}`)
                        : null,
                      mission.lastValidation.summary
                        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, mission.lastValidation.summary)
                        : null,
                      hostGate
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)' },
                          'data-mission-validation-host-gate': String(hostGate.status || ''),
                        },
                          h('div', { style: S.row },
                            h('span', { style: { ...S.label, fontWeight: 600 } }, t('board.hostGateHeading')),
                            hostGate.status
                              ? h('span', {
                                style: hostGate.status === 'pass'
                                  ? { ...S.pill, ...S.pillSuccess }
                                  : (hostGate.status === 'fail' || hostGate.status === 'error'
                                    ? { ...S.pill, ...S.pillError }
                                    : S.pill),
                              }, Object.prototype.hasOwnProperty.call(DICT_EN, `board.hostGateStatus.${hostGate.status}`)
                                ? t(`board.hostGateStatus.${hostGate.status}`)
                                : String(hostGate.status).toUpperCase())
                              : null,
                            hostGate.source ? h('span', { style: S.pill }, String(hostGate.source)) : null,
                            Number.isFinite(hostGate.durationMs)
                              ? h('span', { style: S.pill }, formatWireDuration(hostGate.durationMs))
                              : null,
                            hostGate.reportName
                              ? h('button', {
                                type: 'button',
                                className: 'mp-control',
                                style: S.buttonCompact,
                                disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                                'data-mission-host-gate-log': hostGate.reportName,
                                onClick: () => { handleOpenArtifact('report', hostGate.reportName, tabInfo) },
                              }, t('board.hostGateOpenLog'))
                              : null),
                          hostGate.summary
                            ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(hostGate.summary))
                            : null,
                          Array.isArray(hostGate.failedCommands) && hostGate.failedCommands.length > 0
                            ? h('div', { style: S.row },
                              h('span', { style: S.error }, `${t('board.hostGateFailedCommands')}:`),
                              ...hostGate.failedCommands.map((cmd, idx) => h('code', {
                                key: `hg-fail-${idx}`,
                                style: { ...S.codeChip, borderColor: 'var(--dsw-alias-state-error-primary)' },
                              }, String(cmd))))
                            : null,
                          Array.isArray(hostGate.commands) && hostGate.commands.length > 0
                            ? h('div', { style: S.row },
                              h('span', { style: S.note }, `${t('board.hostGateCommands')}:`),
                              ...hostGate.commands.map((cmd, idx) => {
                                const cmdLabel = typeof cmd === 'string'
                                  ? cmd
                                  : `${cmd?.command || ''}${Number.isInteger(cmd?.exitCode) ? ` (exit ${cmd.exitCode})` : ''}`
                                return cmdLabel
                                  ? h('code', { key: `hg-cmd-${idx}`, style: S.codeChip }, cmdLabel)
                                  : null
                              }))
                            : null)
                        : null,
                      scopeDriftWarning
                        ? h('div', {
                          role: 'alert',
                          style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' },
                          'data-mission-validation-scope-drift': 'true',
                        },
                          h('span', null, `⚠ ${t('board.validationScopeDrift')}`),
                          ...scopeDriftReasons.map((reason, idx) => h('span', {
                            key: `sdr-${idx}`,
                            style: { ...S.note, overflowWrap: 'anywhere' },
                          }, `• ${reason}`)))
                        : null,
                      validationFindings.length > 0
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                          'data-mission-validation-findings': String(validationFindings.length),
                        },
                          h('span', { style: { ...S.label, fontWeight: 600 } }, t('board.validationFindings', { count: validationFindings.length })),
                          ...validationFindings.map((finding, idx) => {
                            const sev = String(finding.severity || 'P2_EDGE_NOTE')
                            const sevText = Object.prototype.hasOwnProperty.call(DICT_EN, `board.findingSeverity.${sev}`)
                              ? t(`board.findingSeverity.${sev}`)
                              : sev
                            const fileLoc = finding.fileLine
                              || (finding.file ? (finding.line ? `${finding.file}:${finding.line}` : String(finding.file)) : '')
                            const msg = finding.message || finding.summary || finding.detail || ''
                            return h('div', {
                              key: `vf-${finding.id || idx}`,
                              style: { display: 'flex', alignItems: 'flex-start', gap: '6px', flexWrap: 'wrap' },
                            },
                              h('span', { style: findingSeverityStyle(sev), 'data-mission-finding-severity': sev }, sevText),
                              finding.assertionId ? h('span', { style: S.pill }, String(finding.assertionId)) : null,
                              fileLoc ? h('code', { style: S.codeChip }, String(fileLoc)) : null,
                              msg ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(msg)) : null)
                          }))
                        : null,
                      renderBlockerLedger('bl'),
                      blockers.length > 0
                        ? h('ul', {
                          style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                          'aria-label': t('board.validationBlockers'),
                        },
                          ...blockers.map((item, idx) => h('li', {
                            key: `blocker-${idx}`,
                            style: { ...S.error, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                          }, `• ${item}`)))
                        : null,
                      notes.length > 0
                        ? h('ul', {
                          style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                          'aria-label': t('board.validationNotes'),
                        },
                          ...notes.map((item, idx) => h('li', {
                            key: `note-${idx}`,
                            style: { ...S.note, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                          }, `• ${item}`)))
                        : null,
                      lastAssertionResults.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' }, 'aria-label': t('board.validationAssertionResults') },
                          ...lastAssertionResults.map((ar, idx) => h('div', { key: `lar-${ar.id || idx}`, style: S.row },
                            h('span', { style: assertionStatusStyle(ar.status) }, `${ar.id || '?'} · ${String(ar.status || 'pending').toUpperCase()}`),
                            ar.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, ar.evidence) : null)))
                        : null,
                      adversarialChecks.length > 0
                        ? h('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: '3px' },
                          'data-mission-validation-adversarial-checks': String(adversarialChecks.length),
                        },
                          h('span', { style: { ...S.label, fontWeight: 600 } }, `${t('board.validationAdversarialChecks')} (${adversarialChecks.length})`),
                          h('ul', {
                            style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '3px' },
                            'aria-label': t('board.validationAdversarialChecks'),
                          },
                            ...adversarialChecks.map((item, idx) => h('li', {
                              key: `adv-${idx}`,
                              style: { ...S.note, overflowWrap: 'anywhere', wordBreak: 'break-word' },
                            }, `• ${item}`))))
                        : null)
                    : (renderBlockerLedger('bl-top') || h('p', { style: S.note }, t('board.noValidation')))),
                h(BoardSection, {
                  id: 'validationHistory',
                  sessionId,
                  title: t('board.validationHistoryHeading', { count: validationHistory.length }),
                  open: sectionsOpen.validationHistory,
                  onToggle: () => toggleSection('validationHistory'),
                },
                  validationHistory.length === 0
                    ? h('p', { style: S.note }, t('board.noValidationHistory'))
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                      validationHistory.length > 8
                        ? h('div', { style: S.row },
                          h('span', { style: S.note }, t('board.validationHistoryShowing', { shown: visibleHistory.length, total: validationHistory.length })),
                          h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            'data-mission-history-expand': '',
                            onClick: () => setShowAllHistory(v => !v),
                          }, showAllHistory ? t('board.validationHistoryShowLess') : t('board.validationHistoryShowAll', { total: validationHistory.length })))
                        : null,
                      ...visibleHistory.map((item, index) => {
                        const duration = formatWireDuration(item.durationMs)
                        const sha = shortCommit(item.headSha)
                        const routeLabel = formatRouteLabel(item.route)
                        return h('div', { key: `${item.kind}-${item.round}-${item.attempt}-${index}`, style: S.row, title: item.summary || '' },
                          h('span', { style: verdictPillStyle(item.verdict) }, String(item.verdict || '—')),
                          h('span', { style: S.pill }, String(item.kind || 'validator')),
                          item.milestoneId ? h('span', { style: S.pill }, String(item.milestoneId)) : null,
                          h('span', { style: S.pill }, t('board.validationMeta', { round: item.round ?? '—', attempt: item.attempt ?? '—' })),
                          routeLabel ? h('span', { style: S.pill, title: routeLabel }, routeLabel) : null,
                          sha ? h('span', { style: S.pill }, sha) : null,
                          duration ? h('span', { style: S.pill }, duration) : null,
                          item.childId
                            ? h('button', {
                              type: 'button',
                              className: 'mp-control',
                              style: S.buttonCompact,
                              onClick: () => { handleOpenSubagent(item.childId, 'one-shot') },
                            }, t('agents.inspectChat'))
                            : null,
                          item.reportName
                            ? h('button', {
                              type: 'button',
                              className: 'mp-control',
                              style: S.buttonCompact,
                              disabled: typeof onOpenArtifact !== 'function' && !sessionId,
                              title: item.reportName,
                              onClick: () => { handleOpenArtifact('report', item.reportName, tabInfo) },
                            }, t('board.taskReport'))
                            : null)
                      }))),
                integrationBranch
                  ? h(BoardSection, {
                    id: 'integration',
                    sessionId,
                    title: t('board.integrationHeading'),
                    badge: h('code', { style: { ...S.pill, fontFamily: 'monospace' } }, integrationBranch),
                    open: sectionsOpen.integration,
                    onToggle: () => toggleSection('integration'),
                  },
                    h('div', { style: S.row },
                      h('span', { style: S.label }, `${t('board.integrationBranch')}:`),
                      h('code', { style: { fontFamily: 'monospace', fontSize: '12px', overflowWrap: 'anywhere' } }, integrationBranch)),
                    h('p', { style: { ...S.note, fontFamily: 'monospace' } },
                      t('board.integrationCommits', {
                        base: shortCommit(mission.integration?.baseHead) || '—',
                        head: shortCommit(mission.integration?.headSha) || '—',
                      })),
                    h('div', { style: S.row },
                      h('span', { style: conflictIds.length > 0 ? { ...S.pill, ...S.pillWarn } : S.pill },
                        conflictIds.length > 0
                          ? t('board.integrationConflictsList', { count: conflictIds.length, ids: conflictIds.join(', ') })
                          : t('board.integrationConflicts', { count: 0 })),
                      h('span', { style: outOfScopeIds.length > 0 ? { ...S.pill, ...S.pillError } : S.pill },
                        outOfScopeIds.length > 0
                          ? t('board.integrationOutOfScopeList', { count: outOfScopeIds.length, ids: outOfScopeIds.join(', ') })
                          : t('board.integrationOutOfScope', { count: 0 }))),
                    h('p', { style: S.note }, t('board.integrationLeadUnchanged')))
                  : null)),
          effectiveView === 'board' && selectedTaskObj
            ? h(TaskDetailDrawer, {
              sessionId,
              mission,
              task: selectedTaskObj,
              liveJob: selectedTaskLiveJob,
              tokenTotalFor,
              tabInfo,
              onClose: () => setSelectedTaskId(null),
              onSelectTask: id => setSelectedTaskId(id),
              onFilterMilestone: id => setMilestoneFilter(id),
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onRescue: handleRescue,
              pending,
              t,
            })
            : null))
    }

    function MissionBoardTabTitle({ ctx, sessionId: propSessionId, useProjection, missionFace, sessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return h('span', null, t('board.title'))
      const { done, total } = missionTaskStats(mission)
      return h('span', null, t('board.tabTitle', { done, total }))
    }
