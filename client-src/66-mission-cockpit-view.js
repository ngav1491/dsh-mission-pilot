    const COCKPIT_SUBVIEWS = Object.freeze(['overview', 'topology', 'timeline', 'quality', 'kanban'])

    function openMissionCockpit(ctx, viewLabel) {
      const conv = readService(ctx, 'conversation')
      if (typeof conv?.selectView === 'function') {
        try {
          conv.selectView(COCKPIT_VIEW_ID)
          return true
        } catch { /* fall through to tab strip lookup */ }
      }
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        try {
          const candidates = new Set([
            typeof viewLabel === 'string' ? viewLabel.trim().toLowerCase() : '',
            String(DICT_EN['cockpit.viewTab'] || '').trim().toLowerCase(),
            String(DICT_VI['cockpit.viewTab'] || '').trim().toLowerCase(),
            COCKPIT_VIEW_ID.toLowerCase(),
          ].filter(Boolean))
          const tabs = document.querySelectorAll('[data-conversation-tabs] button[role="tab"]')
          for (const btn of tabs) {
            const label = String(btn?.textContent ?? '').trim().toLowerCase()
            const aria = String(btn?.getAttribute?.('aria-label') ?? '').trim().toLowerCase()
            if ((label && candidates.has(label)) || (aria && candidates.has(aria))) {
              btn.click?.()
              return true
            }
          }
        } catch { /* ignore */ }
      }
      return false
    }

    function normalizeCockpitSubview(raw) {
      const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      return COCKPIT_SUBVIEWS.includes(value) ? value : 'overview'
    }

    function MissionControlView({
      ctx,
      sessionId: propSessionId,
      useProjection,
      missionFace,
      sessions,
      liveActivity: propLiveActivity,
      embeddedInBoard = false,
      openView,
      viewRequest,
      completeViewRequest,
      onRunCommand,
      onOpenArtifact,
      onOpenSubagent,
      onOpenBoard,
      onOpenModels,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const resolvedSessions = sessions ?? readService(ctx, 'sessions')
      const [activeSubView, setActiveSubView] = React.useState('overview')
      const [selectedTaskId, setSelectedTaskId] = React.useState(null)
      const [hoveredTaskId, setHoveredTaskId] = React.useState(null)
      const [milestoneFilter, setMilestoneFilter] = React.useState('all')
      const [searchQuery, setSearchQuery] = React.useState('')
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [headerCollapsed, setHeaderCollapsed] = React.useState(false)
      const [objectiveExpanded, setObjectiveExpanded] = React.useState(false)
      const rescue = useRescueConfirm(mission)
      const missionId = mission?.id ?? null
      const lastResetKeyRef = React.useRef(`${sessionId ?? ''}:${missionId ?? ''}`)

      // Reset transient cockpit selection when switching session or mission.
      React.useEffect(() => {
        const resetKey = `${sessionId ?? ''}:${missionId ?? ''}`
        if (lastResetKeyRef.current === resetKey) return
        lastResetKeyRef.current = resetKey
        setActionError(null)
        setSelectedTaskId(null)
        setHoveredTaskId(null)
        setMilestoneFilter('all')
        setSearchQuery('')
        setActiveSubView('overview')
        setHeaderCollapsed(false)
        setObjectiveExpanded(false)
      }, [missionId, sessionId])

      // Honor one-shot DSH conversation.view focus requests (both legacy string
      // focus on 0.2.2 and object `{ kind, ... }` ConversationFocus on DSH >= 0.3.0).
      React.useEffect(() => {
        if (!viewRequest || viewRequest.view !== COCKPIT_VIEW_ID) return
        const rawFocus = viewRequest.focus
        let focus = ''
        if (typeof rawFocus === 'string') {
          focus = rawFocus.trim()
        } else if (rawFocus && typeof rawFocus === 'object') {
          if (typeof rawFocus.taskId === 'string' && rawFocus.taskId.trim()) {
            focus = `task:${rawFocus.taskId.trim()}`
          } else if (typeof rawFocus.subview === 'string' && rawFocus.subview.trim()) {
            focus = rawFocus.subview.trim()
          }
        }
        if (focus.startsWith('task:')) {
          const id = focus.slice(5).trim()
          if (id) setSelectedTaskId(id)
        } else if (COCKPIT_SUBVIEWS.includes(focus)) {
          setActiveSubView(focus)
        }
        if (typeof completeViewRequest === 'function') {
          completeViewRequest()
        }
      }, [viewRequest, completeViewRequest])

      const runningActive = isMissionRunning(mission)
      const polledLiveActivity = useLiveActivity(sessionId, !propLiveActivity && shouldPollLiveActivity(mission))
      const liveActivity = propLiveActivity ?? polledLiveActivity
      const mergedActiveJobs = mergeActiveJobs(mission, liveActivity)
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const milestones = Array.isArray(mission?.milestones) ? mission.milestones : []
      const selectedTaskObj = selectedTaskId
        ? tasks.find(item => item?.id === selectedTaskId) ?? null
        : null

      const trackedChildIds = React.useMemo(() => {
        const ids = []
        for (const job of mergedActiveJobs) {
          if (job?.childId) ids.push(job.childId)
        }
        if (selectedTaskObj?.childId) ids.push(selectedTaskObj.childId)
        for (const task of tasks) {
          if (task?.childId && !ids.includes(task.childId)) ids.push(task.childId)
        }
        return ids
      }, [
        mergedActiveJobs.map(j => j?.childId || '').join(','),
        selectedTaskObj?.childId,
        tasks.map(item => item?.childId || '').join(','),
      ])

      const tokenTotalFor = useChildSessionUsage(resolvedSessions, trackedChildIds, liveActivity?.timestamp ?? 0)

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

      const handleOpenArtifact = (kind, name) => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenArtifact === 'function'
          ? onOpenArtifact(kind, name, null)
          : openMissionArtifact(ctx, sessionId, kind, name, null)
        if (ok === false) {
          setActionError(t('board.artifactOpenFailed'))
        }
        return ok
      }

      const handleOpenSubagent = (childId, mode = 'one-shot') => {
        rescue.clear()
        setActionError(null)
        const ok = typeof onOpenSubagent === 'function'
          ? onOpenSubagent(childId, null, mode)
          : openSubagentChat(ctx, sessionId, childId, null, mode)
        if (ok === false) {
          setActionError(t('board.subagentOpenFailed'))
        }
        return ok
      }

      const handleOpenSidebarBoard = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenBoard === 'function') {
          onOpenBoard()
          return
        }
        requestMissionBoardView(sessionId, 'board')
        if (!openMissionBoard(ctx, sessionId)) {
          const sidebarRight = readService(ctx, 'sidebarRight')
          if (typeof sidebarRight?.openTab === 'function') {
            try { sidebarRight.openTab(BOARD_TAB_KIND) } catch { /* ignore */ }
          }
        }
      }

      const handleOpenSidebarModels = () => {
        rescue.clear()
        setActionError(null)
        if (typeof onOpenModels === 'function') {
          onOpenModels()
          return
        }
        requestMissionBoardView(sessionId, 'models')
        if (!openMissionBoard(ctx, sessionId)) {
          const sidebarRight = readService(ctx, 'sidebarRight')
          if (typeof sidebarRight?.openTab === 'function') {
            try { sidebarRight.openTab(BOARD_TAB_KIND) } catch { /* ignore */ }
          }
        }
      }

      const handleBackToChat = () => {
        rescue.clear()
        if (typeof openView === 'function') {
          openView('chat')
        }
      }

      const handleSelectTask = taskId => {
        rescue.clear()
        if (!taskId) {
          setSelectedTaskId(null)
          return
        }
        setSelectedTaskId(cur => (cur === taskId ? null : taskId))
      }

      // Bounded scrollport padding keeps bottom cards clear of DSH's sticky composer card (Rule R8).
      const cockpitScrollStyle = embeddedInBoard
        ? { paddingBottom: '20px' }
        : { paddingBottom: 'calc(var(--dsh-composer-height, 152px) + 28px)' }
      const composerOverlayProp = embeddedInBoard ? {} : { 'data-conversation-composer-overlay': '' }

      if (!mission) {
        return h('div', {
          className: 'mp-cockpit-root',
          ...composerOverlayProp,
          'data-mission-cockpit': 'empty',
          'aria-busy': pending,
        },
          h('div', { className: 'mp-cockpit-header' },
            h('div', { className: 'mp-cockpit-header-top' },
              h('div', { className: 'mp-cockpit-title-block' },
                h('h2', { className: 'mp-cockpit-title' }, t('cockpit.title')),
                h('span', { style: S.pill }, t('cockpit.emptyBadge'))),
              h('div', { className: 'mp-cockpit-actions' },
                !embeddedInBoard && typeof openView === 'function'
                  ? h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-cockpit-back-chat': '',
                    onClick: handleBackToChat,
                  }, t('cockpit.backToChat'))
                  : null,
                h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-cockpit-open-board': '',
                  onClick: handleOpenSidebarBoard,
                }, t('cockpit.openSidebarBoard'))))),
          h('div', { className: 'mp-cockpit-body-row' },
            h('div', {
              className: 'mp-cockpit-scroll',
              style: cockpitScrollStyle,
              'data-mission-cockpit-scroll': '',
            },
              h('div', { className: 'mp-cockpit-empty-card' },
                h('h3', { className: 'mp-cockpit-empty-title' }, t('cockpit.emptyTitle')),
                h('p', { style: S.note }, t('cockpit.emptyDesc')),
                h('p', { style: S.note },
                  t('cockpit.emptyHintPrefix'),
                  ' ',
                  h('code', { style: S.codeChip }, '/mission <objective>'),
                  ' ',
                  t('cockpit.emptyHintOr'),
                  ' ',
                  h('code', { style: S.codeChip }, '/mission --deep <objective>')),
                h('div', { style: { ...S.row, marginTop: '8px', justifyContent: 'center' } },
                  typeof openView === 'function'
                    ? h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: { ...S.button, ...S.buttonPrimary },
                      'data-mission-cockpit-empty-chat': '',
                      onClick: handleBackToChat,
                    }, t('cockpit.backToChat'))
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.button,
                    'data-mission-cockpit-open-models': '',
                    onClick: handleOpenSidebarModels,
                  }, t('cockpit.openModelsDoctor')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.button,
                    'data-mission-cockpit-empty-board': '',
                    onClick: handleOpenSidebarBoard,
                  }, t('cockpit.openSidebarBoard')))))))
      }

      const isCompleted = mission.phase === 'completed'
      const phaseSteps = computeMissionPhaseSteps(mission)
      const taskProgress = computeTaskProgressSegments(tasks)
      const blockedText = blockedReasonText(mission)
      const stalledCount = missionStalledCount(liveActivity)
      const val = validationMeta(mission, t)
      const selectedTaskLiveJob = selectedTaskObj
        ? mergedActiveJobs.find(j => j.taskId === selectedTaskObj.id || (selectedTaskObj.childId && j.childId === selectedTaskObj.childId)) ?? null
        : null

      const filteredKanbanTasks = filterMissionTasks(tasks, 'all', {
        milestoneId: milestoneFilter,
        query: searchQuery,
      })

      const KANBAN_COLS = [
        { key: 'pending', dotColor: 'var(--dsw-alias-label-tertiary)' },
        { key: 'running', dotColor: 'var(--dsw-alias-state-business-primary)' },
        { key: 'problems', dotColor: 'var(--dsw-alias-state-error-primary)' },
        { key: 'done', dotColor: 'var(--dsw-alias-state-success-primary)' },
      ]

      const renderCockpitKanban = () => {
        const cols = partitionKanbanTasks(filteredKanbanTasks)
        return h('section', {
          className: 'mp-cockpit-panel',
          'data-mission-cockpit-kanban': '',
        },
          h('div', { className: 'mp-cockpit-panel-head' },
            h('div', { style: S.row },
              h('h3', { className: 'mp-cockpit-panel-title' }, t('cockpit.subview.kanban')),
              h('span', { style: S.pill }, `${filteredKanbanTasks.length}/${tasks.length}`)),
            h('div', { style: { ...S.row, flex: '0 1 auto' } },
              milestones.length > 1
                ? h('select', {
                  className: 'mp-control',
                  style: { ...S.select, width: 'auto', padding: '3px 8px', fontSize: '11px' },
                  'aria-label': t('board.filterMilestoneAll'),
                  value: milestoneFilter,
                  onChange: event => setMilestoneFilter(event.target.value),
                },
                  h('option', { value: 'all' }, t('board.filterMilestoneAll')),
                  ...milestones.map(ms => h('option', { key: ms.id, value: ms.id }, `${ms.id} — ${ms.title || ''}`)))
                : null,
              h('input', {
                type: 'search',
                className: 'mp-control',
                style: S.searchInput,
                'aria-label': t('board.searchPlaceholder'),
                placeholder: t('board.searchPlaceholder'),
                value: searchQuery,
                onChange: event => setSearchQuery(event.target.value),
              }))),
          filteredKanbanTasks.length === 0
            ? h('p', { style: S.note }, t('board.noFilteredTasks'))
            : h('div', { className: 'mp-kanban-board', 'data-mission-task-kanban': '' },
              ...KANBAN_COLS.map(col => {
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
                    : h('ul', { className: 'mp-kanban-col-list' },
                      ...items.map(task => {
                        const persona = formatPersonaBadge(task)
                        const integration = taskIntegrationBadge(task, t)
                        const isSelected = selectedTaskId === task.id
                        const isHighlighted = hoveredTaskId === task.id
                        return h('li', {
                          key: `ck-kb-${task.id}`,
                          role: 'button',
                          tabIndex: 0,
                          className: 'mp-control mp-interactive-card',
                          'data-mission-kanban-card': task.id,
                          'data-mission-task-card': task.id,
                          'data-selected': isSelected ? 'true' : undefined,
                          'data-highlighted': isHighlighted ? 'true' : undefined,
                          'aria-expanded': isSelected,
                          style: S.kanbanCard,
                          onClick: () => handleSelectTask(task.id),
                          onMouseEnter: () => setHoveredTaskId(task.id),
                          onMouseLeave: () => setHoveredTaskId(cur => (cur === task.id ? null : cur)),
                          onKeyDown: event => {
                            if (event?.key === 'Enter' || event?.key === ' ') {
                              event.preventDefault?.()
                              handleSelectTask(task.id)
                            }
                          },
                        },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '4px', minWidth: 0 } },
                            h('strong', { style: { fontSize: '11px', lineHeight: '15px', overflowWrap: 'anywhere' } }, `${task.id} — ${task.subject || ''}`),
                            col.key === 'problems'
                              ? h('span', { style: { ...taskStatusStyle(task.status), flexShrink: 0 } },
                                task.status === 'blocked' && task.blockInfo?.reasonCode
                                  ? blockReasonLabel(task.blockInfo.reasonCode, t)
                                  : taskStatusLabel(task.status, t))
                              : null),
                          h('div', { style: { ...S.row, gap: '4px' } },
                            task.milestoneId ? h('span', { style: S.pill }, String(task.milestoneId)) : null,
                            h('span', { style: S.pill }, String(task.mode || 'readonly')),
                            persona ? h('span', { style: { ...S.pill, ...S.pillActive }, title: persona.title }, persona.text) : null,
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
                                    handleOpenArtifact('report', task.reportName)
                                  },
                                }, t('board.taskReport'))
                                : null)
                            : null)
                      })))
              })))
      }

      const renderTopologySection = (defaultExpanded = false) => (typeof MissionTopologyGraph === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'topology' },
          h(MissionTopologyGraph, {
            key: `topo-${defaultExpanded ? 'expanded' : 'standard'}`,
            mission,
            liveActivity,
            hoveredTaskId,
            selectedTaskId,
            onSelectTask: handleSelectTask,
            onHoverTask: setHoveredTaskId,
            onOpenSubagent: handleOpenSubagent,
            onRescue: handleRescue,
            pending,
            defaultExpanded,
            t,
          }))
        : null)

      const renderHudSection = () => (typeof MissionExecutiveHud === 'function'
        ? h('div', { className: 'mp-cockpit-hud-wrap', 'data-mission-cockpit-section': 'hud' },
          h(MissionExecutiveHud, {
            mission,
            liveActivity,
            tokenTotalFor,
            t,
          }))
        : null)

      const renderQualitySection = () => (typeof MissionQualityPanel === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'quality' },
          h(MissionQualityPanel, {
            mission,
            onSelectTask: handleSelectTask,
            t,
          }))
        : null)

      const renderDagSection = () => (typeof MissionDagGraph === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'dag' },
          h(MissionDagGraph, {
            tasks,
            milestones,
            selectedTaskId,
            hoveredTaskId,
            onSelectTask: handleSelectTask,
            onHoverTask: setHoveredTaskId,
            t,
          }))
        : null)

      const renderGanttSection = () => (typeof MissionGanttTimeline === 'function'
        ? h('div', { className: 'mp-cockpit-section', 'data-mission-cockpit-section': 'gantt' },
          h(MissionGanttTimeline, {
            mission,
            liveActivity,
            onSelectTask: handleSelectTask,
            onOpenSubagent: handleOpenSubagent,
            t,
          }))
        : null)

      const renderSubViewContent = () => {
        if (activeSubView === 'topology') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderTopologySection(true),
            typeof ActiveAgentsStrip === 'function'
              ? h('section', { className: 'mp-cockpit-panel', 'data-mission-cockpit-section': 'active-agents' },
                h('div', { className: 'mp-cockpit-panel-head' },
                  h('h3', { className: 'mp-cockpit-panel-title' }, t('agents.heading', { count: mergedActiveJobs.length }))),
                h(ActiveAgentsStrip, {
                  sessionId,
                  mission,
                  liveActivity,
                  tokenTotalFor,
                  tabInfo: null,
                  open: true,
                  onToggle: () => {},
                  hoveredTaskId,
                  selectedTaskId,
                  onHoverTask: setHoveredTaskId,
                  onSelectTask: handleSelectTask,
                  onFilterMilestone: id => {
                    setMilestoneFilter(id)
                    setActiveSubView('kanban')
                  },
                  onOpenArtifact: handleOpenArtifact,
                  onOpenSubagent: handleOpenSubagent,
                  onRescue: handleRescue,
                  pending,
                  t,
                }))
              : null)
        }
        if (activeSubView === 'timeline') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderDagSection(),
            renderGanttSection())
        }
        if (activeSubView === 'quality') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderQualitySection())
        }
        if (activeSubView === 'kanban') {
          return h('div', { className: 'mp-cockpit-stack' },
            renderCockpitKanban())
        }
        // Default: 'overview'
        return h('div', { className: 'mp-cockpit-stack' },
          renderHudSection(),
          renderTopologySection(),
          renderQualitySection(),
          h('div', { className: 'mp-cockpit-grid' },
            renderDagSection(),
            renderGanttSection()))
      }

      const objectiveStr = typeof mission.objective === 'string' ? mission.objective.trim() : ''
      const objectiveIsLong = Boolean(objectiveStr && (objectiveStr.length > 100 || objectiveStr.includes('\n')))

      const renderSubviewTabs = () => h('div', {
        style: S.segmented,
        role: 'tablist',
        'aria-label': t('cockpit.subviewAria'),
        'data-mission-cockpit-subtabs': '',
      },
        ...COCKPIT_SUBVIEWS.map(subId => h('button', {
          key: subId,
          type: 'button',
          role: 'tab',
          className: 'mp-control',
          'aria-selected': activeSubView === subId,
          'data-mission-cockpit-tab': subId,
          style: activeSubView === subId ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
          onClick: () => setActiveSubView(subId),
        }, t(`cockpit.subview.${subId}`))))

      return h('div', {
        className: 'mp-cockpit-root',
        ...composerOverlayProp,
        'data-mission-cockpit': 'active',
        'data-mission-cockpit-subview': activeSubView,
        'data-mission-cockpit-header-collapsed': headerCollapsed ? 'true' : 'false',
        'aria-busy': pending,
      },
        h('div', {
          className: 'mp-cockpit-header',
          'data-collapsed': headerCollapsed ? 'true' : 'false',
        },
          h('div', { className: 'mp-cockpit-header-top' },
            h('div', { className: 'mp-cockpit-title-block' },
              h('h2', {
                className: 'mp-cockpit-title',
                title: mission.title || t('cockpit.title'),
              }, mission.title || t('cockpit.title')),
              h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
              stalledCount > 0
                ? h('span', { style: { ...S.pill, ...S.pillError }, 'data-mission-cockpit-stalled': String(stalledCount) },
                  t('dock.stalledCount', { count: stalledCount }))
                : null,
              taskProgress.total > 0
                ? h('span', { style: S.pill }, t('board.progressSummary', { done: taskProgress.done, total: taskProgress.total, pct: taskProgress.pct }))
                : null),
            headerCollapsed ? renderSubviewTabs() : null,
            h('div', { className: 'mp-cockpit-actions' },
              !isCompleted
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  disabled: pending,
                  'data-mission-cockpit-pause-resume': mission.paused ? 'resume' : 'pause',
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
                  style: rescue.armed
                    ? { ...S.buttonCompact, borderColor: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)' }
                    : S.buttonCompact,
                  disabled: pending,
                  'aria-pressed': rescue.armed ? true : undefined,
                  'data-mission-cockpit-rescue': rescue.armed ? 'armed' : 'idle',
                  onClick: () => handleRescue(),
                }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue'))
                : null,
              !embeddedInBoard && typeof openView === 'function'
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.buttonCompact,
                  'data-mission-cockpit-back-chat': '',
                  onClick: handleBackToChat,
                }, t('cockpit.backToChat'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                'data-mission-cockpit-open-board': '',
                onClick: handleOpenSidebarBoard,
              }, t('cockpit.openSidebarBoard')),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: headerCollapsed
                  ? { ...S.buttonCompact, background: 'var(--dsw-alias-state-business-tertiary)', color: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)' }
                  : S.buttonCompact,
                title: headerCollapsed ? t('cockpit.headerExpand') : t('cockpit.headerCollapse'),
                'aria-label': headerCollapsed ? t('cockpit.headerExpand') : t('cockpit.headerCollapse'),
                'aria-expanded': !headerCollapsed,
                'aria-pressed': headerCollapsed,
                'data-mission-cockpit-toggle-header': headerCollapsed ? 'collapsed' : 'expanded',
                onClick: () => setHeaderCollapsed(cur => !cur),
              }, headerCollapsed ? t('cockpit.headerExpandShort') : t('cockpit.headerCollapseShort')))),
          !headerCollapsed && objectiveStr
            ? h('div', {
              className: 'mp-objective-box',
              'data-mission-cockpit-objective': objectiveExpanded ? 'expanded' : 'clamped',
            },
              h('p', {
                className: 'mp-objective-text',
                'data-clamped': (objectiveIsLong && !objectiveExpanded) ? 'true' : 'false',
                'data-expanded': (objectiveIsLong && objectiveExpanded) ? 'true' : 'false',
                title: objectiveIsLong && !objectiveExpanded ? objectiveStr : undefined,
              }, `${t('board.objective')}: ${objectiveStr}`),
              objectiveIsLong
                ? h('button', {
                  type: 'button',
                  className: 'mp-control mp-objective-toggle',
                  'aria-expanded': objectiveExpanded,
                  'aria-label': t('cockpit.objectiveToggleAria'),
                  'data-mission-cockpit-toggle-objective': objectiveExpanded ? 'expanded' : 'collapsed',
                  onClick: () => setObjectiveExpanded(cur => !cur),
                }, objectiveExpanded ? `${t('cockpit.objectiveShowLess')} ▴` : `${t('cockpit.objectiveShowMore')} ▾`)
                : null)
            : null,
          !headerCollapsed
            ? h('div', { className: 'mp-cockpit-header-bottom' },
              h('div', {
                className: 'mp-stepper',
                'data-mission-cockpit-stepper': '',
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
                    key: `ck-step-${step.id}`,
                    role: 'listitem',
                    style: stepStyle,
                    'data-mission-phase-step': step.id,
                    'data-mission-phase-state': step.state,
                    'aria-current': (step.state === 'active' || step.state === 'paused' || step.state === 'blocked') ? 'step' : undefined,
                  }, stepLabel)
                  return idx > 0
                    ? [h('span', { key: `ck-sep-${step.id}`, style: S.stepConnector, 'aria-hidden': 'true' }, '›'), node]
                    : [node]
                })),
              renderSubviewTabs())
            : null,
          blockedText
            ? h('p', { style: S.error, role: 'alert' }, t('dock.blocked', { reason: blockedText }))
            : null,
          actionError
            ? h('p', { style: S.error, role: 'alert' }, actionError)
            : null),
        h('div', { className: 'mp-cockpit-body-row' },
          h('div', {
            className: 'mp-cockpit-scroll',
            style: cockpitScrollStyle,
            'data-mission-cockpit-scroll': '',
          }, renderSubViewContent()),
          selectedTaskObj
            ? h(TaskDetailDrawer, {
              sessionId,
              mission,
              task: selectedTaskObj,
              liveJob: selectedTaskLiveJob,
              tokenTotalFor,
              tabInfo: null,
              onClose: () => setSelectedTaskId(null),
              onSelectTask: id => setSelectedTaskId(id),
              onFilterMilestone: id => {
                setMilestoneFilter(id)
                setActiveSubView('kanban')
              },
              onOpenArtifact: handleOpenArtifact,
              onOpenSubagent: handleOpenSubagent,
              onRescue: handleRescue,
              pending,
              t,
            })
            : null))
    }
