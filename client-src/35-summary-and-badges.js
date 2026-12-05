    function Summary({ ctx, t: propT }) {
      const t = useMissionT(ctx, propT)
      return h('span', null, t('summary'))
    }

    function missionPhaseText(mission, t) {
      if (!mission) return ''
      if (mission.stoppingUnconfirmed) return t('phase.stopping')
      if (mission.paused) return t('phase.paused')
      const key = `phase.${mission.phase}`
      return DICT_EN[key] ? t(key) : String(mission.phase || '')
    }

    function missionTaskStats(mission) {
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      let done = 0
      for (const task of tasks) {
        if (task?.status === 'completed') done += 1
      }
      return { done, total: tasks.length, tasks }
    }

    function phasePillStyle(mission) {
      if (!mission) return S.pill
      if (mission.stoppingUnconfirmed || mission.paused) return { ...S.pill, ...S.pillWarn }
      if (mission.phase === 'completed') return { ...S.pill, ...S.pillSuccess }
      return { ...S.pill, ...S.pillActive }
    }

    function verdictPillStyle(verdict) {
      if (verdict === 'PASS' || verdict === 'PASS_WITH_NOTES') return { ...S.pill, ...S.pillSuccess }
      if (verdict === 'RETRY') return { ...S.pill, ...S.pillWarn }
      if (verdict === 'ERROR') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function formatWireDuration(value) {
      const ms = Number(value)
      if (!Number.isFinite(ms) || ms < 0) return null
      const totalSeconds = Math.round(ms / 1000)
      if (totalSeconds < 60) return `${totalSeconds}s`
      const minutes = Math.floor(totalSeconds / 60)
      const seconds = totalSeconds % 60
      if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`
      const hours = Math.floor(minutes / 60)
      return `${hours}h ${minutes % 60}m`
    }

    function shortCommit(value) {
      const sha = String(value || '').trim()
      return sha ? sha.slice(0, 8) : null
    }

    function taskIntegrationBadge(task, t) {
      const status = task?.integrationStatus
      if (status === 'integrated') return { label: t('board.integrated'), style: { ...S.pill, ...S.pillSuccess } }
      if (status === 'conflict') {
        const count = Array.isArray(task?.conflictFiles) ? task.conflictFiles.length : 0
        return { label: t('board.conflictFiles', { count }), style: { ...S.pill, ...S.pillWarn }, title: (task.conflictFiles || []).join(', ') }
      }
      if (status === 'out_of_scope') {
        const count = Array.isArray(task?.scopeViolation?.violatingPaths) ? task.scopeViolation.violatingPaths.length : 0
        return { label: t('board.outOfScopeFiles', { count }), style: { ...S.pill, ...S.pillError }, title: (task?.scopeViolation?.violatingPaths || []).join(', ') }
      }
      return null
    }

    const setTimer = typeof setTimeout === 'function'
      ? setTimeout
      : (typeof window?.setTimeout === 'function' ? window.setTimeout.bind(window) : null)
    const clearTimer = typeof clearTimeout === 'function'
      ? clearTimeout
      : (typeof window?.clearTimeout === 'function' ? window.clearTimeout.bind(window) : null)
    const setTickInterval = typeof setInterval === 'function'
      ? setInterval
      : (typeof window?.setInterval === 'function' ? window.setInterval.bind(window) : null)
    const clearTickInterval = typeof clearInterval === 'function'
      ? clearInterval
      : (typeof window?.clearInterval === 'function' ? window.clearInterval.bind(window) : null)

    function isMissionRunning(mission) {
      if (!mission || mission.phase === 'completed') return false
      return Number(mission.runningWorkers ?? 0) > 0 || Number(mission.runningValidators ?? 0) > 0
    }

    function useLiveTick(active) {
      const [tick, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!active || !setTickInterval) return undefined
        const handle = setTickInterval(() => {
          setTick(count => count + 1)
        }, 1000)
        return () => {
          if (clearTickInterval) clearTickInterval(handle)
        }
      }, [active])
      return tick
    }

    function resolveTaskDurationMs(task, nowMs = Date.now()) {
      if (!task || typeof task !== 'object') return null
      const finishedTask = task.status === 'completed' || task.status === 'failed'
      if (!finishedTask && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt)) {
        if (task.finishedAt === null
          || task.finishedAt === undefined
          || (task.status === 'in_progress' && task.startedAt > 0 && task.finishedAt === 0)) {
          return Math.max(0, nowMs - task.startedAt)
        }
      }
      return task.durationMs
    }

    function taskStatusStyle(status) {
      if (status === 'in_progress') return { ...S.pill, ...S.pillActive }
      if (status === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function isProblemTask(task) {
      if (!task || typeof task !== 'object') return false
      return task.status === 'failed'
        || task.integrationStatus === 'failed'
        || task.integrationStatus === 'conflict'
        || task.integrationStatus === 'out_of_scope'
    }

    function filterMissionTasks(tasks, filter) {
      const list = Array.isArray(tasks) ? tasks : []
      if (filter === 'running') return list.filter(task => task?.status === 'in_progress')
      if (filter === 'problems') return list.filter(isProblemTask)
      return list
    }

    function taskSecondaryText(task, t) {
      if (!task || typeof task !== 'object') return null
      const parts = []
      if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
        const ids = task.blockedBy.map(id => String(id ?? '').trim()).filter(Boolean)
        if (ids.length > 0) parts.push(t('board.taskWaiting', { ids: ids.join(', ') }))
      }
      if (task.origin === 'fix') {
        const assertions = Array.isArray(task.fixForAssertions)
          ? task.fixForAssertions.map(id => String(id ?? '').trim()).filter(Boolean)
          : []
        parts.push(assertions.length > 0
          ? t('board.taskOriginFixFor', { assertions: assertions.join(', ') })
          : t('board.taskOriginFix'))
      }
      return parts.length > 0 ? parts.join(' · ') : null
    }

    function milestoneStatusStyle(status) {
      if (status === 'validated') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed') return { ...S.pill, ...S.pillError }
      if (status === 'active') return { ...S.pill, ...S.pillActive }
      return S.pill
    }

    function assertionStatusStyle(status) {
      if (status === 'pass') return { ...S.pill, ...S.pillSuccess }
      if (status === 'fail' || status === 'blocked') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function statusDotColor(mission) {
      if (!mission) return 'var(--dsw-alias-state-idle-primary)'
      if (mission.stoppingUnconfirmed || mission.paused) return 'var(--dsw-alias-state-warn-primary)'
      if (mission.phase === 'completed') return 'var(--dsw-alias-state-done-primary)'
      return 'var(--dsw-alias-state-business-primary)'
    }

    function resolveRemoteCommands(ctx) {
      const direct = readService(ctx, 'remote.commands')
      if (typeof direct?.execute === 'function') return direct
      try {
        const commands = ctx?.remote?.commands
        if (typeof commands?.execute === 'function') return commands
      } catch {
        // Cordis throws `cannot get property "remote.commands" without inject` on un-injected proxies.
      }
      const remote = readService(ctx, 'remote')
      if (typeof remote?.commands?.execute === 'function') return remote.commands
      return undefined
    }

    async function executeMissionCommand(ctx, sessionId, line) {
      if (typeof sessionId !== 'string' || !sessionId) {
        return { ok: false, message: 'session unavailable' }
      }
      const commands = resolveRemoteCommands(ctx)
      if (typeof commands?.execute !== 'function') {
        return { ok: false, message: 'remote.commands.execute unavailable' }
      }
      try {
        const result = await commands.execute(sessionId, line, [])
        if (result && result.ok === false) {
          return { ok: false, message: result.error?.message || result.error?.code || 'command failed' }
        }
        return { ok: true, value: result?.value }
      } catch (error) {
        return { ok: false, message: error?.message || String(error) }
      }
    }

    function missionArtifactAddress(sessionId, kind, name = '') {
      if (!sessionId || !ARTIFACT_KINDS.includes(kind)) return null
      const tail = kind === 'report'
        ? `/${encodeURIComponent(name)}`
        : ''
      return `dsh-resource://${ARTIFACT_PROTOCOL}/${encodeURIComponent(sessionId)}/${kind}${tail}`
    }

    function parseMissionArtifactAddress(address) {
      const prefix = `dsh-resource://${ARTIFACT_PROTOCOL}/`
      if (typeof address !== 'string' || !address.startsWith(prefix)) return null
      const parts = address.slice(prefix.length).split('/')
      if (parts.length < 2 || parts.length > 3 || parts.some(part => !part)) return null
      const [rawSession, kind, rawName] = parts
      if (!ARTIFACT_KINDS.includes(kind)) return null
      if (kind !== 'report' && rawName !== undefined) return null
      try {
        const sessionId = decodeURIComponent(rawSession)
        const name = rawName !== undefined ? decodeURIComponent(rawName) : null
        if (!sessionId) return null
        if (kind === 'report') {
          if (!name || name.includes('..') || !/^(?:candidate|validator|worker)-[A-Za-z0-9._-]{1,160}\.md$/.test(name)) {
            return null
          }
        }
        return { sessionId, kind, name }
      } catch {
        return null
      }
    }

    function openMissionArtifact(ctx, sessionId, kind, name, tabInfo) {
      const address = missionArtifactAddress(sessionId, kind, name)
      if (!address) return false
      try {
        const actions = typeof tabInfo?.tab?.actions?.openResource === 'function'
          ? tabInfo.tab.actions
          : null
        if (actions) {
          actions.openResource(address, { preferNewPane: true })
          return true
        }
        const sidebarRight = readService(ctx, 'sidebarRight')
        if (typeof sidebarRight?.openResource === 'function') {
          sidebarRight.openResource(address, { preferNewPane: true })
          return true
        }
      } catch {
        return false
      }
      return false
    }

    function openMissionBoard(ctx, sessionId) {
      const sidebarRight = readService(ctx, 'sidebarRight')
      if (!sidebarRight) return false
      if (sidebarRight.mounted !== undefined) {
        const mountedId = typeof sidebarRight.mounted?.getSnapshot === 'function'
          ? sidebarRight.mounted.getSnapshot()
          : sidebarRight.mounted
        if (!mountedId || (sessionId && mountedId !== sessionId)) {
          return false
        }
      }
      try {
        if (typeof sidebarRight.commandTarget === 'function' && typeof sidebarRight.openTabFromTarget === 'function') {
          const target = sidebarRight.commandTarget(null)
          if (target) {
            sidebarRight.openTabFromTarget(BOARD_TAB_KIND, target)
            return true
          }
        }
        if (typeof sidebarRight.openTab === 'function') {
          sidebarRight.openTab(BOARD_TAB_KIND)
          return true
        }
      } catch {
        return false
      }
      return false
    }

    function nonNegInt(value, fallback = 0) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
    }

    function posInt(value, fallback = 1) {
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback
    }

    function useRescueConfirm(mission) {
      const [confirmUntil, setConfirmUntil] = React.useState(0)
      const timerRef = React.useRef(null)
      const runningWorkers = Number(mission?.runningWorkers ?? 0)
      const runningValidators = Number(mission?.runningValidators ?? 0)
      const stoppingCount = typeof mission?.stoppingUnconfirmed === 'boolean'
        ? (mission.stoppingUnconfirmed ? 1 : 0)
        : Number(mission?.stoppingUnconfirmed ?? 0)
      const needsConfirm = Boolean(mission) && stoppingCount === 0 && (runningWorkers > 0 || runningValidators > 0)

      const clear = React.useCallback(() => {
        if (timerRef.current !== null) {
          if (clearTimer) clearTimer(timerRef.current)
          timerRef.current = null
        }
        setConfirmUntil(0)
      }, [])

      React.useEffect(() => clear, [clear, mission?.id])

      const armed = needsConfirm && confirmUntil > Date.now()

      const trigger = runRescue => {
        if (!needsConfirm || confirmUntil > Date.now()) {
          clear()
          runRescue()
          return
        }
        if (timerRef.current !== null && clearTimer) clearTimer(timerRef.current)
        setConfirmUntil(Date.now() + 5_000)
        if (setTimer) {
          timerRef.current = setTimer(() => {
            timerRef.current = null
            setConfirmUntil(0)
          }, 5_000)
        }
      }

      return { needsConfirm, armed, clear, trigger }
    }

    function validationMeta(mission, t) {
      const vb = mission?.validationBudget && typeof mission.validationBudget === 'object'
        ? mission.validationBudget
        : null
      const roundsUsed = nonNegInt(mission?.roundsUsed, nonNegInt(vb?.rounds, 0))
      const attemptsRun = nonNegInt(mission?.attemptsRun, nonNegInt(vb?.used, 0))
      const maxValidationRounds = posInt(vb?.maxRounds, posInt(mission?.maxValidationRounds, DEFAULTS.maxValidationRounds))
      const budgetScope = vb?.scope === 'mission' ? 'mission' : 'milestone'
      const scopeLabel = budgetScope === 'mission' ? t('dock.budgetScopeMission') : t('dock.budgetScopeMilestone')
      const failedAttempts = Math.max(0, attemptsRun - roundsUsed)
      const hasAttemptMismatch = attemptsRun > roundsUsed

      const hasActiveBucket = budgetScope === 'milestone' && vb !== null && (
        typeof vb.activeUsed === 'number'
        || typeof vb.activeMax === 'number'
        || typeof vb.activeRounds === 'number'
        || typeof vb.activeAttempts === 'number'
        || typeof vb.activeExhausted === 'boolean'
      )

      const activeRounds = hasActiveBucket ? nonNegInt(vb.activeRounds, 0) : roundsUsed
      const activeAttempts = hasActiveBucket ? nonNegInt(vb.activeAttempts, 0) : attemptsRun
      const activeUsed = hasActiveBucket
        ? nonNegInt(vb.activeUsed, Math.max(activeAttempts, activeRounds))
        : roundsUsed
      const activeMax = hasActiveBucket
        ? posInt(vb.activeMax, maxValidationRounds)
        : maxValidationRounds
      const activeExhausted = hasActiveBucket
        ? (vb.activeExhausted === true || activeUsed >= activeMax)
        : (attemptsRun >= maxValidationRounds || roundsUsed >= maxValidationRounds)

      const displayUsed = budgetScope === 'milestone' ? activeUsed : roundsUsed
      const displayMax = budgetScope === 'milestone' ? activeMax : maxValidationRounds
      const validationLabel = `${t('dock.validation', { used: displayUsed, max: displayMax })} · ${scopeLabel}`

      const targetLabel = vb?.activeCumulative
        ? t('dock.budgetTargetFinal')
        : (typeof vb?.activeMilestoneId === 'string' && vb.activeMilestoneId
          ? vb.activeMilestoneId
          : t('dock.budgetScopeMilestone'))

      const tooltip = budgetScope === 'milestone' && hasActiveBucket
        ? t('dock.validationMilestoneTooltip', {
          activeUsed,
          activeMax,
          target: targetLabel,
          used: roundsUsed,
          attempts: attemptsRun,
          failed: failedAttempts,
        })
        : (hasAttemptMismatch
          ? t('dock.validationTooltip', {
            used: roundsUsed,
            max: maxValidationRounds,
            attempts: attemptsRun,
            failed: failedAttempts,
          })
          : undefined)

      const attemptsTone = budgetScope === 'milestone'
        ? (activeExhausted ? S.pillError : S.pillWarn)
        : (attemptsRun >= maxValidationRounds ? S.pillError : S.pillWarn)

      return {
        roundsUsed,
        attemptsRun,
        maxValidationRounds,
        budgetScope,
        scopeLabel,
        activeUsed,
        activeMax,
        activeExhausted,
        validationLabel,
        failedAttempts,
        hasAttemptMismatch,
        tooltip,
        attemptsLabel: hasAttemptMismatch
          ? t('dock.validationAttempts', { attempts: attemptsRun, failed: failedAttempts, max: maxValidationRounds })
          : null,
        attemptsTone,
      }
    }
