    function MissionBoardTab({ ctx, sessionId, onOpenArtifact, useProjection, useTabInfo, missionFace, sessions, onRunCommand, t: propT }) {
      const t = useMissionT(ctx, propT)
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      const [pending, setPending] = React.useState(false)
      const [actionError, setActionError] = React.useState(null)
      const [taskFilter, setTaskFilter] = React.useState('all')
      const [sectionsOpen, setSectionsOpen] = React.useState(() => ({
        milestones: false,
        contract: false,
        artifacts: false,
        tasks: true,
        validation: true,
        validationHistory: false,
        integration: false,
      }))
      const rescue = useRescueConfirm(mission)
      useLiveTick(isMissionRunning(mission))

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

      const renderQuickActions = () => h('div', { style: S.row },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.buttonCompact,
          disabled: pending,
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
          onClick: () => {
            rescue.clear()
            void run('/mission history')
          },
        }, t('board.quickHistory')))

      if (!mission) {
        return h('div', { style: S.boardWrap, 'data-mission-board': 'empty', 'aria-busy': pending },
          h('p', { style: S.title }, t('board.title')),
          h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.empty')),
          h('p', { style: S.note }, t('board.startGuide')),
          renderQuickActions(),
          actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null)
      }

      const { done, total, tasks } = missionTaskStats(mission)
      const runningWorkers = Number(mission.runningWorkers ?? 0)
      const maxWorkers = Number(mission.maxWorkers ?? DEFAULTS.maxWorkers)
      const runningValidators = Number(mission.runningValidators ?? 0)
      const val = validationMeta(mission, t)
      const keptCount = Number(mission.keptWorktreesCount ?? 0)
      const nowMs = Date.now()
      const milestones = Array.isArray(mission.milestones) ? mission.milestones : []
      const assertions = Array.isArray(mission.validationContract) ? mission.validationContract : []
      const validationHistory = Array.isArray(mission.validationHistory) ? mission.validationHistory : []
      const filteredTasks = filterMissionTasks(tasks, taskFilter)
      const blockers = Array.isArray(mission.lastValidation?.blockers)
        ? mission.lastValidation.blockers.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const notes = Array.isArray(mission.lastValidation?.notes)
        ? mission.lastValidation.notes.map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      const integrationBranch = typeof mission.integration?.branch === 'string' && mission.integration.branch.trim()
        ? mission.integration.branch.trim()
        : null
      const conflictIds = Array.isArray(mission.integration?.conflictTaskIds)
        ? mission.integration.conflictTaskIds.map(id => String(id ?? '').trim()).filter(Boolean)
        : []
      const outOfScopeIds = tasks
        .filter(task => task?.integrationStatus === 'out_of_scope' && task?.id)
        .map(task => String(task.id))

      return h('div', { style: S.boardWrap, 'data-mission-board': 'active', 'aria-busy': pending },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
          h('p', { style: { ...S.title, minWidth: 0, overflowWrap: 'anywhere' } }, mission.title || t('board.title')),
          h('span', { style: phasePillStyle(mission), role: 'status', 'aria-live': 'polite' }, missionPhaseText(mission, t))),
        mission.objective
          ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('board.objective')}: ${mission.objective}`)
          : null,
        h('div', { style: S.row },
          h('span', { style: S.pill }, t('dock.tasks', { done, total })),
          h('span', { style: S.pill }, t('dock.workers', { running: runningWorkers, max: maxWorkers })),
          runningValidators > 0
            ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('dock.validators', { running: runningValidators }))
            : null,
          h('span', { style: S.pill, title: val.tooltip }, val.validationLabel),
          val.hasAttemptMismatch
            ? h('span', {
              style: { ...S.pill, ...val.attemptsTone },
              'data-mission-validation-attempts': '',
              title: val.tooltip,
            }, val.attemptsLabel)
            : null),
        mission.stoppingUnconfirmed
          ? h('p', { style: S.warnNotice, role: 'alert' }, t('board.stoppingWarning'))
          : null,
        keptCount > 0
          ? h('p', { style: S.warnNotice, role: 'status', 'aria-live': 'polite' }, t('board.keptWorktrees', { count: keptCount }))
          : null,
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: pending,
            onClick: () => {
              rescue.clear()
              void run(mission.paused ? '/mission resume' : '/mission pause')
            },
          }, mission.paused ? t('dock.resume') : t('dock.pause')),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.buttonCompact,
            disabled: pending,
            'aria-pressed': rescue.armed || undefined,
            onClick: () => { rescue.trigger(() => { void run('/mission rescue') }) },
          }, rescue.armed ? t('dock.rescueConfirm') : t('dock.rescue')),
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
        actionError ? h('p', { style: S.error, role: 'alert' }, actionError) : null,
        h(BoardSection, {
          id: 'milestones',
          sessionId,
          title: t('board.milestonesHeading', { count: milestones.length }),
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
                return h('li', { key: milestone.id, style: S.taskCard },
                  h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: '12px' }, title: milestone.title || '' },
                      t('board.milestoneTitle', { id: milestone.id, title: milestone.title || '' })),
                    h('span', { style: milestoneStatusStyle(milestone.status) },
                      t(milestone.status === 'validated' ? 'board.milestoneValidated' : milestone.status === 'failed' ? 'board.milestoneFailed' : milestone.status === 'active' ? 'board.milestoneActive' : 'board.milestonePending'))),
                  h('div', { style: S.row },
                    h('span', { style: S.pill }, t('board.milestoneTasks', { done: Number(milestone.completed ?? 0), total: Number(milestone.total ?? 0) })),
                    typeof msMaxAttempts === 'number' && Number.isInteger(msMaxAttempts) && msMaxAttempts >= 1
                      ? h('span', { style: S.pill }, t('board.milestoneBudget', { attempts: msAttempts, max: msMaxAttempts }))
                      : null,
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
              ...assertions.map(assertion => h('li', { key: assertion.id, style: S.taskCard },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12px' } }, `${assertion.id} — ${assertion.description || ''}`),
                  h('span', { style: assertionStatusStyle(assertion.status) }, String(assertion.status || 'pending').toUpperCase())),
                h('div', { style: S.row },
                  h('span', { style: S.pill }, `${assertion.milestoneId || 'M1'}`),
                  h('span', { style: S.pill }, String(assertion.verifier || 'both')),
                  assertion.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null),
                assertion.evidence
                  ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${assertion.evidence}`)
                  : null)))),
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
              disabled: !sessionId || typeof onOpenArtifact !== 'function',
              title: label,
              'aria-label': label,
              onClick: () => {
                rescue.clear()
                onOpenArtifact?.(kind, undefined, tabInfo)
              },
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
                  ['all', t('board.filterAll')],
                  ['running', t('board.filterRunning')],
                  ['problems', t('board.filterProblems')],
                ].map(([key, label]) => h('button', {
                  key,
                  type: 'button',
                  className: 'mp-control',
                  'aria-pressed': taskFilter === key,
                  style: taskFilter === key ? { ...S.buttonCompact, ...S.dockBtnAccent } : S.buttonCompact,
                  onClick: () => {
                    rescue.clear()
                    setTaskFilter(key)
                  },
                }, label))),
              filteredTasks.length === 0
                ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('board.noFilteredTasks'))
                : h('ul', { style: S.taskList },
                  ...filteredTasks.map(task => {
                    const integration = taskIntegrationBadge(task, t)
                    const commit = shortCommit(task.integratedHead || task.gitSummary?.head)
                    const duration = formatWireDuration(resolveTaskDurationMs(task, nowMs))
                    const secondary = taskSecondaryText(task, t)
                    return h('li', { key: task.id, style: S.taskCard },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
                        h('span', { style: taskStatusStyle(task.status) }, String(task.status || 'pending'))),
                      secondary
                        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, secondary)
                        : null,
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, String(task.mode || 'readonly')),
                        task.route?.model
                          ? h('span', {
                            style: S.pill,
                            title: `${task.route.provider || '?'}/${task.route.model}${task.route.reasoningEffort ? `@${task.route.reasoningEffort}` : ''}`,
                          }, String(task.route.model))
                          : null,
                        task.workerName ? h('span', { style: S.pill }, `@${task.workerName}`) : null,
                        task.branch ? h('span', { style: S.pill }, task.branch) : null,
                        integration ? h('span', { style: integration.style, title: integration.title || '' }, integration.label) : null,
                        commit ? h('span', { style: S.pill, title: task.integratedHead || task.gitSummary?.head || '' }, t('board.commit', { sha: commit })) : null,
                        duration ? h('span', { style: S.pill }, duration) : null,
                        task.usage?.totalTokens !== undefined
                          ? h('span', { style: S.pill }, `${task.usage.totalTokens} tok`)
                          : null,
                        task.reportName
                          ? h('button', {
                            type: 'button',
                            className: 'mp-control',
                            style: S.buttonCompact,
                            disabled: typeof onOpenArtifact !== 'function',
                            title: task.reportName,
                            onClick: () => {
                              rescue.clear()
                              onOpenArtifact?.('report', task.reportName, tabInfo)
                            },
                          }, t('board.taskReport'))
                          : null))
                  })))),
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
                    disabled: typeof onOpenArtifact !== 'function',
                    title: mission.lastValidation.reportName,
                    onClick: () => {
                      rescue.clear()
                      onOpenArtifact?.('report', mission.lastValidation.reportName, tabInfo)
                    },
                  }, t('board.openVerdictReport'))
                  : null),
              mission.scrutinyValidation || mission.userTestingValidation
                ? h('div', { style: S.row },
                  h('span', { style: verdictPillStyle(mission.scrutinyValidation?.verdict) },
                    `${t('board.validator.scrutiny')}: ${mission.scrutinyValidation?.verdict || t('board.validator.pending')}`),
                  h('span', { style: verdictPillStyle(mission.userTestingValidation?.verdict) },
                    `${t('board.validator.userTesting')}: ${mission.userTestingValidation?.verdict || (mission.userTestingValidation?.skipped ? t('board.validator.skipped') : t('board.validator.pending'))}`))
                : null,
              mission.lastValidation.summary
                ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, mission.lastValidation.summary)
                : null,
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
                : null)
            : h('p', { style: S.note }, t('board.noValidation'))),
        h(BoardSection, {
          id: 'validationHistory',
          sessionId,
          title: t('board.validationHistoryHeading', { count: validationHistory.length }),
          open: sectionsOpen.validationHistory,
          onToggle: () => toggleSection('validationHistory'),
        },
          validationHistory.length === 0
            ? h('p', { style: S.note }, t('board.noValidationHistory'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              ...validationHistory.slice(-8).reverse().map((item, index) => {
                const duration = formatWireDuration(item.durationMs)
                const sha = shortCommit(item.headSha)
                return h('div', { key: `${item.kind}-${item.round}-${item.attempt}-${index}`, style: S.row },
                  h('span', { style: verdictPillStyle(item.verdict) }, String(item.verdict || '—')),
                  h('span', { style: S.pill }, String(item.kind || 'validator')),
                  h('span', { style: S.pill }, t('board.validationMeta', { round: item.round ?? '—', attempt: item.attempt ?? '—' })),
                  item.route ? h('span', { style: S.pill, title: String(item.route) }, String(item.route)) : null,
                  sha ? h('span', { style: S.pill }, sha) : null,
                  duration ? h('span', { style: S.pill }, duration) : null,
                  item.reportName
                    ? h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.buttonCompact,
                      disabled: typeof onOpenArtifact !== 'function',
                      title: item.reportName,
                      onClick: () => {
                        rescue.clear()
                        onOpenArtifact?.('report', item.reportName, tabInfo)
                      },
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
          : null)
    }

    function MissionBoardTabTitle({ ctx, sessionId, useProjection, missionFace, sessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return h('span', null, t('board.title'))
      const { done, total } = missionTaskStats(mission)
      return h('span', null, t('board.tabTitle', { done, total }))
    }
