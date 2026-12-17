    function MissionDock({ ctx, sessionId, useProjection, missionFace, sessions, liveActivity: propLiveActivity, onRunCommand, onOpenBoard, onOpenPlan, onOpenModels, onOpenCockpit, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const pollLive = shouldPollLiveActivity(mission)
      const polledLiveActivity = useLiveActivity(sessionId, !propLiveActivity && pollLive)
      const liveActivity = propLiveActivity ?? polledLiveActivity
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [expanded, setExpanded] = React.useState(false)
      const [dismissedMissionId, setDismissedMissionId] = React.useState(null)
      const rescue = useRescueConfirm(mission)
      const detailsPanelId = usePanelId('mp-dock-details', sessionId)
      const missionId = mission?.id ?? null

      React.useEffect(() => {
        setActionError(null)
        setExpanded(false)
      }, [missionId, sessionId])

      if (!mission) return null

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

      const openBoardPane = fallbackCommand => {
        if (typeof onOpenBoard === 'function') {
          try {
            const maybe = onOpenBoard()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        if (!openMissionBoard(ctx, sessionId)) {
          void run(fallbackCommand)
        }
      }

      const openBoard = () => {
        rescue.clear()
        requestMissionBoardView(sessionId, 'board')
        openBoardPane('/mission board')
      }

      const openCockpit = () => {
        rescue.clear()
        if (typeof onOpenCockpit === 'function') {
          try {
            const maybe = onOpenCockpit()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        if (openMissionCockpit(ctx, t('cockpit.viewTab'))) return
        requestMissionBoardView(sessionId, 'cockpit')
        openBoardPane('/mission board')
      }

      const openPlan = () => {
        rescue.clear()
        if (typeof onOpenPlan === 'function') {
          try {
            const maybe = onOpenPlan()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        requestMissionBoardView(sessionId, 'plan')
        openBoardPane('/mission board')
      }

      const openModels = () => {
        rescue.clear()
        if (typeof onOpenModels === 'function') {
          try {
            const maybe = onOpenModels()
            if (maybe && typeof maybe.then === 'function') {
              void maybe.then(res => {
                if (res && res.ok === false) setActionError(res.message || 'Command failed')
              }).catch(error => {
                setActionError(error?.message || String(error))
              })
            } else if (maybe && maybe.ok === false) {
              setActionError(maybe.message || 'Command failed')
            }
          } catch (error) {
            setActionError(error?.message || String(error))
          }
          return
        }
        requestMissionBoardView(sessionId, 'models')
        openBoardPane('/mission models')
      }

      const titleText = mission.title || mission.objective || mission.id
      const hasApprovedPlan = Boolean(mission.approved || Number(mission.planVersion ?? 0) > 0)
      const blockedText = blockedReasonText(mission)

      if (mission.phase === 'completed') {
        const hasCompletedSummary = Boolean(mission.integration?.branch || mission.finalSummary)
        if (!hasCompletedSummary || dismissedMissionId === mission.id) return null
        return h('div', {
          style: S.dock,
          'data-mission-dock': 'completed',
          role: 'region',
          'aria-label': t('dock.aria'),
          'aria-busy': pending,
        },
          h('div', { style: S.dockHeader },
            h('div', { style: S.dockMain },
              h('span', { style: { ...phasePillStyle(mission), ...S.dockPill }, role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
              h('span', { style: S.dockTitle, title: mission.finalSummary || mission.objective || mission.title || '' }, titleText),
              mission.lastValidation?.verdict
                ? h('span', { style: { ...verdictPillStyle(mission.lastValidation.verdict), ...S.dockPill } },
                  mission.lastValidation.verdict)
                : null),
            h('div', { style: S.dockActions },
              hasApprovedPlan
                ? h('button', {
                  type: 'button',
                  className: 'mp-control',
                  style: S.dockBtn,
                  disabled: pending,
                  'data-mission-dock-plan': '',
                  onClick: openPlan,
                }, t('dock.plan'))
                : null,
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                'data-mission-dock-models': '',
                'aria-label': t('dock.modelsAria'),
                title: t('dock.modelsAria'),
                onClick: openModels,
              }, `⚙ ${t('dock.models')}`),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                onClick: openBoard,
              }, t('dock.board')),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockToggle,
                'aria-label': t('dock.dismiss'),
                title: t('dock.dismiss'),
                onClick: () => { setDismissedMissionId(mission.id) },
              }, '×'))),
          actionError ? h('p', { style: S.dockError, role: 'alert', 'data-mission-dock-error': '' }, actionError) : null)
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const runningResearch = Number(mission.runningResearch ?? 0)
      const runningCritics = Number(mission.runningCritics ?? 0)
      const val = validationMeta(mission, t)
      const progress = computeTaskProgressSegments(tasks)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const stalledCount = missionStalledCount(liveActivity)
      const blockedTasksCount = missionBlockedTasksCount(mission)
      const awaitingClarification = isAwaitingClarification(mission, liveActivity)
      const objectiveText = mission.objective && mission.objective !== titleText ? mission.objective : ''
      const previewTasks = tasks.length > 0
        ? [
            ...tasks.filter(task => task?.status !== 'completed'),
            ...tasks.filter(task => task?.status === 'completed'),
          ].slice(0, 5)
        : []
      const hasDetails = Boolean(
        titleText
        || objectiveText
        || mission.lastValidation?.summary
        || mission.stoppingUnconfirmed
        || blockedText
        || mission.pendingReapproval
        || keptCount > 0
        || previewTasks.length > 0,
      )
      const detailsOpen = expanded && hasDetails

      return h('div', {
        style: S.dock,
        'data-mission-dock': '',
        role: 'region',
        'aria-label': t('dock.aria'),
        'aria-busy': pending,
      },
        h('div', { style: S.dockHeader },
          h('div', { style: S.dockMain },
            h('span', { style: { ...phasePillStyle(mission), ...S.dockPill }, role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t)),
            awaitingClarification
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
                role: 'status',
                'data-mission-dock-clarification': '',
              }, t('dock.awaitingClarification'))
              : null,
            (mission.planningState === 'stalled' || mission.planningState === 'resumable')
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
                role: 'alert',
                'data-mission-dock-planning-state': String(mission.planningState),
                'data-mission-planning-blocked-reason': mission.planningBlockedReason || '',
              }, t(`dock.planningState.${mission.planningState}`))
              : null,
            (mission.inFlightAdvisor || mission.inFlightCritic)
              ? h('span', {
                style: { ...S.pill, ...S.dockPill },
                role: 'status',
                'data-mission-dock-advisor-running': '',
                'data-mission-dock-critic-running': '',
              }, t('planning.advisorRunning'))
              : null,
            h('span', { style: S.dockTitle, title: mission.objective || mission.title || '' }, titleText),
            mission.lastValidation?.verdict
              ? h('span', { style: { ...verdictPillStyle(mission.lastValidation.verdict), ...S.dockPill } },
                mission.lastValidation.verdict)
              : null,
            stalledCount > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillError, ...S.dockPill },
                role: 'alert',
                'data-mission-dock-stalled': String(stalledCount),
              }, t('dock.stalledCount', { count: stalledCount }))
              : null),
          h('div', { style: S.dockActions },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: mission.paused ? { ...S.dockBtn, ...S.dockBtnAccent } : S.dockBtn,
              disabled: pending,
              onClick: () => {
                rescue.clear()
                void run(mission.paused ? '/mission resume' : '/mission pause')
              },
            }, mission.paused ? t('dock.resume') : t('dock.pause')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'aria-pressed': rescue.armed,
              onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
            }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue')),
            hasApprovedPlan
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockBtn,
                disabled: pending,
                'data-mission-dock-plan': '',
                onClick: openPlan,
              }, t('dock.plan'))
              : null,
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'data-mission-dock-models': '',
              'aria-label': t('dock.modelsAria'),
              title: t('dock.modelsAria'),
              onClick: openModels,
            }, `⚙ ${t('dock.models')}`),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              'data-mission-dock-cockpit': '',
              'aria-label': t('board.openCockpitAria'),
              title: t('board.openCockpitAria'),
              onClick: openCockpit,
            }, t('board.openCockpit')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockBtn,
              disabled: pending,
              onClick: openBoard,
            }, t('dock.board')),
            hasDetails
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.dockToggle,
                'data-mission-dock-toggle': '',
                'aria-expanded': detailsOpen,
                'aria-controls': detailsOpen ? detailsPanelId : undefined,
                'aria-label': detailsOpen ? t('dock.collapse') : t('dock.expand'),
                title: detailsOpen ? t('dock.collapse') : t('dock.expand'),
                onClick: () => {
                  rescue.clear()
                  setExpanded(open => !open)
                },
              }, detailsOpen ? '▾' : '▸')
              : null)),
        h('div', { style: S.dockMeta },
          h('span', { style: { ...S.pill, ...S.dockPill } }, t('dock.tasks', { done, total })),
          blockedTasksCount > 0
            ? h('span', {
              style: { ...S.pill, ...S.pillWarn, ...S.dockPill },
              'data-mission-dock-blocked-tasks': String(blockedTasksCount),
            }, t('dock.blockedTasks', { count: blockedTasksCount }))
            : null,
          h('span', { style: { ...S.pill, ...S.dockPill } }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
          runningValidators > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill } }, t('dock.validators', { running: runningValidators }))
            : null,
          runningResearch > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill }, 'data-mission-dock-research': String(runningResearch) }, t('dock.research', { running: runningResearch }))
            : null,
          runningCritics > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive, ...S.dockPill }, 'data-mission-dock-critics': String(runningCritics) }, t('dock.critics', { running: runningCritics }))
            : null,
          h('span', {
            style: { ...S.pill, ...S.dockPill },
            'data-mission-dock-budget-mode': val.dualLabel ? 'dual' : 'legacy',
            title: val.tooltip,
          }, val.validationLabel),
          val.hasAttemptMismatch
            ? h('span', {
              style: { ...S.pill, ...val.attemptsTone, ...S.dockPill },
              'data-mission-validation-attempts': '',
              title: val.tooltip,
            }, val.attemptsLabel)
            : null,
          mission.pendingReapproval
            ? h('span', { style: { ...S.pill, ...S.pillWarn, ...S.dockPill }, 'data-mission-dock-reapproval': '' }, t('dock.pendingReapproval'))
            : null,
          keptCount > 0
            ? h('span', { style: { ...S.pill, ...S.pillWarn, ...S.dockPill } }, t('board.keptWorktrees', { count: keptCount }))
            : null),
        total > 0
          ? h('div', {
            className: 'mp-progress-track mp-progress-track-thin',
            style: { flexShrink: 0 },
            'data-mission-dock-progress': '',
            role: 'progressbar',
            'aria-valuenow': progress.pct,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-label': t('board.progressAria', { pct: progress.pct }),
            title: t('board.progressSummary', { done: progress.done, total: progress.total, pct: progress.pct }),
          },
            progress.donePct > 0
              ? h('div', { 'data-mission-progress-seg': 'done', style: { ...S.progressSegDone, width: `${progress.donePct}%` } })
              : null,
            progress.runningPct > 0
              ? h('div', { 'data-mission-progress-seg': 'running', style: { ...S.progressSegRunning, width: `${progress.runningPct}%` } })
              : null,
            progress.problemsPct > 0
              ? h('div', { 'data-mission-progress-seg': 'problems', style: { ...S.progressSegProblem, width: `${progress.problemsPct}%` } })
              : null)
          : null,
        blockedText
          ? h('p', { style: { ...S.warnNotice, padding: '4px 8px', fontSize: '11px', flexShrink: 0 }, role: 'alert', 'data-mission-dock-blocked': '' }, t('dock.blocked', { reason: blockedText }))
          : null,
        actionError ? h('p', { style: S.dockError, role: 'alert', 'data-mission-dock-error': '' }, actionError) : null,
        detailsOpen
          ? h('div', { id: detailsPanelId, style: S.dockDetails, 'data-mission-dock-details': '' },
            titleText
              ? h('p', { style: { ...S.dockDetailText, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, titleText)
              : null,
            objectiveText
              ? h('p', { style: S.dockDetailText }, `${t('dock.objective')}: ${objectiveText}`)
              : null,
            mission.lastValidation?.summary
              ? h('p', { style: S.dockDetailText }, `${t('dock.validationSummary')}: ${mission.lastValidation.summary}`)
              : null,
            mission.stoppingUnconfirmed
              ? h('p', { style: { ...S.warnNotice, padding: '4px 8px', fontSize: '11px' }, role: 'alert' }, t('board.stoppingWarning'))
              : null,
            previewTasks.length > 0
              ? h('ul', { style: S.dockTaskList },
                ...previewTasks.map(task => h('li', { key: task.id, style: S.dockTaskItem },
                  h('span', { style: S.dockTaskSubject, title: `${task.id} — ${task.subject || ''}` },
                    `${task.id} — ${task.subject || ''}`),
                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 } },
                    h(ElapsedTime, { task, active: isMissionRunning(mission), style: { ...S.pill, ...S.dockPill } }),
                    h('span', { style: { ...taskStatusStyle(task.status), ...S.dockPill } }, taskStatusLabel(task.status, t))))))
              : null)
          : null)
    }

    function formatArtifactTimestamp(value, localeId) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null
      try {
        return new Date(value).toLocaleTimeString(normalizeLocaleId(localeId) === 'vi' ? 'vi-VN' : 'en-US')
      } catch {
        return new Date(value).toLocaleTimeString()
      }
    }

    function formatArtifactText(kind, text) {
      const raw = String(text ?? '')
      if (kind !== 'tasks' || !raw) return raw
      try {
        return JSON.stringify(JSON.parse(raw), null, 2)
      } catch {
        return raw
      }
    }

    function formatArtifactTabTitleText(parsed, t) {
      if (!parsed) return t('artifact.tabTitle')
      if (parsed.kind === 'plan_version' && parsed.name) {
        return t('artifact.tabTitlePlanVersion', { name: parsed.name })
      }
      if (parsed.name) return t('artifact.tabTitleReport', { kind: parsed.kind, name: parsed.name })
      return t('artifact.tabTitleKind', { kind: parsed.kind })
    }
