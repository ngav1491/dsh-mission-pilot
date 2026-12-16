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
      if (value === null || value === undefined || value === '') return null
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
      const activeJobsCount = Array.isArray(mission.activeJobs) ? mission.activeJobs.length : 0
      return Number(mission.runningWorkers ?? 0) > 0
        || Number(mission.runningValidators ?? 0) > 0
        || Number(mission.runningResearch ?? 0) > 0
        || Number(mission.runningCritics ?? 0) > 0
        || activeJobsCount > 0
    }

    function shouldPollLiveActivity(mission) {
      if (!mission || mission.phase === 'completed' || mission.paused) return false
      if (isMissionRunning(mission)) return true
      return mission.phase === 'planning' || mission.phase === 'validating'
    }

    // Shared 1Hz clock ref-counted across all mounted <ElapsedTime /> leaf nodes,
    // so live timers never trigger full-tree re-renders of MissionBoardTab or MissionDock.
    const liveClockListeners = new Set()
    let liveClockTick = 0
    let liveClockHandle = null

    function subscribeLiveClock(listener) {
      liveClockListeners.add(listener)
      if (liveClockHandle === null && setTickInterval) {
        liveClockHandle = setTickInterval(() => {
          liveClockTick += 1
          for (const cb of [...liveClockListeners]) cb()
        }, 1000)
      }
      return () => {
        liveClockListeners.delete(listener)
        if (liveClockListeners.size === 0 && liveClockHandle !== null) {
          if (clearTickInterval) clearTickInterval(liveClockHandle)
          liveClockHandle = null
        }
      }
    }

    function getLiveClockTick() {
      return liveClockTick
    }

    function useLiveTick(active) {
      const subscribe = React.useCallback(
        cb => (active ? subscribeLiveClock(cb) : () => {}),
        [active],
      )
      return React.useSyncExternalStore(subscribe, getLiveClockTick, getLiveClockTick)
    }

    function resolveTaskDurationMs(task, nowMs = Date.now()) {
      if (!task || typeof task !== 'object') return null
      if (task.status === 'in_progress' && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt)) {
        if (task.finishedAt === null
          || task.finishedAt === undefined
          || (task.startedAt > 0 && task.finishedAt === 0)) {
          return Math.max(0, nowMs - task.startedAt)
        }
      }
      return task.durationMs ?? null
    }

    function ElapsedTime({ task, startedAt, finishedAt, durationMs, active, style, title }) {
      const taskRunning = Boolean(task && task.status === 'in_progress' && typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && (task.finishedAt === null || task.finishedAt === undefined || (task.startedAt > 0 && task.finishedAt === 0)))
      const isRunning = task ? (active !== false && taskRunning) : Boolean(active)
      useLiveTick(isRunning)
      const nowMs = Date.now()
      let ms = null
      if (task) {
        ms = resolveTaskDurationMs(task, nowMs)
      } else if (isRunning && typeof startedAt === 'number' && Number.isFinite(startedAt)) {
        ms = Math.max(0, nowMs - startedAt)
      } else if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
        ms = durationMs
      } else if (typeof startedAt === 'number' && Number.isFinite(startedAt) && typeof finishedAt === 'number' && Number.isFinite(finishedAt)) {
        ms = Math.max(0, finishedAt - startedAt)
      }
      const label = formatWireDuration(ms)
      if (!label) return null
      return h('span', { style: style || S.pill, title, 'data-mission-elapsed': isRunning ? 'live' : 'final' }, label)
    }

    function sumTokenUsage(usage) {
      if (!usage || typeof usage !== 'object') return null
      if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
        return usage.totalTokens
      }
      const parts = [usage.uncachedInputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
      if (parts.some(value => typeof value === 'number' && Number.isFinite(value))) {
        return parts.reduce((sum, value) => sum + (typeof value === 'number' && Number.isFinite(value) ? value : 0), 0)
      }
      return null
    }

    function formatCompactTokens(value) {
      if (value === null || value === undefined || value === '') return null
      const num = Number(value)
      if (!Number.isFinite(num) || num < 0) return null
      const scale = n => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
      if (num < 1_000) return `${Math.round(num)} tok`
      if (num < 1_000_000) return `${scale(num / 1_000)}K tok`
      return `${scale(num / 1_000_000)}M tok`
    }

    function blockedReasonText(mission) {
      const raw = mission?.blockedReason
      if (!raw) return null
      if (typeof raw === 'string') return raw.trim() || null
      if (typeof raw === 'object') {
        const msg = String(raw.message ?? '').trim()
        const code = String(raw.code ?? '').trim()
        if (msg && code) return `${msg} (${code})`
        return msg || code || null
      }
      return null
    }

    function markdownLabels(t) {
      return {
        code: {
          copyLabel: t('markdown.copy'),
          copiedLabel: t('markdown.copied'),
          toolbarLabels: {
            codeLabel: t('markdown.codeTitle'),
            wrapLabel: t('markdown.wrap'),
            unwrapLabel: t('markdown.unwrap'),
          },
        },
        footnotes: t('markdown.footnotes'),
      }
    }

    function isReactComponent(comp) {
      if (typeof comp === 'function') return true
      return typeof comp === 'object' && comp !== null && ('$$typeof' in comp || typeof comp.type === 'function')
    }

    function renderMarkdownBlock({ text, raw = false, t, preStyle, 'data-markdown-view': dataAttr } = {}) {
      const content = String(text ?? '')
      if (!raw && isReactComponent(uiPrimitives?.MarkdownText)) {
        return h('div', { className: 'mp-markdown', 'data-markdown-view': dataAttr || 'rendered' },
          h(uiPrimitives.MarkdownText, { text: content, labels: markdownLabels(t) }))
      }
      return h('pre', {
        role: 'region',
        'data-markdown-view': dataAttr || 'raw',
        style: preStyle || { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', fontFamily: 'monospace' },
      }, content)
    }

    async function copyToClipboard(text) {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator?.clipboard?.writeText === 'function') {
          await navigator.clipboard.writeText(String(text ?? ''))
          return true
        }
      } catch { /* fall through */ }
      return false
    }

    // Cross-surface navigation intent so MissionDock's Plan / Models buttons can open
    // MissionBoardTab directly onto the target view ('board' | 'plan' | 'models')
    // without relying on DSH tab params.
    let boardViewIntent = { sessionId: null, view: null, seq: 0 }
    const boardViewListeners = new Set()

    function requestMissionBoardView(sessionId, view) {
      boardViewIntent = { sessionId: sessionId || null, view: view || null, seq: boardViewIntent.seq + 1 }
      for (const listener of [...boardViewListeners]) listener()
    }

    function consumeMissionBoardView(sessionId) {
      if (!sessionId || boardViewIntent.sessionId !== sessionId || !boardViewIntent.view) return null
      const hit = { sessionId: boardViewIntent.sessionId, view: boardViewIntent.view, seq: boardViewIntent.seq }
      boardViewIntent = { sessionId: null, view: null, seq: boardViewIntent.seq }
      return hit
    }

    function subscribeBoardViewIntent(listener) {
      boardViewListeners.add(listener)
      return () => { boardViewListeners.delete(listener) }
    }

    function getBoardViewIntent() {
      return boardViewIntent
    }

    function taskStatusStyle(status) {
      if (status === 'in_progress') return { ...S.pill, ...S.pillActive }
      if (status === 'blocked') return { ...S.pill, ...S.pillWarn }
      if (status === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (status === 'failed' || status === 'stalled') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function taskStatusLabel(status, t) {
      if (status === 'blocked') return typeof t === 'function' ? t('task.status.blocked') : 'blocked'
      if (status === 'stalled') return typeof t === 'function' ? t('agents.stall.stalled') : 'Stalled'
      return String(status || 'pending')
    }

    function blockReasonLabel(reasonCode, t) {
      const code = String(reasonCode ?? '').trim()
      if (!code) return ''
      const key = `task.blockReason.${code}`
      if (typeof t === 'function' && Object.prototype.hasOwnProperty.call(DICT_EN, key)) {
        return t(key)
      }
      return code
    }

    function stallStateStyle(stallState) {
      if (stallState === 'stalled') return { ...S.pill, ...S.pillError }
      if (stallState === 'warning') return { ...S.pill, ...S.pillWarn }
      return S.pill
    }

    function stallStateLabel(stallState, t) {
      if (stallState === 'stalled') return typeof t === 'function' ? t('agents.stall.stalled') : 'Stalled'
      if (stallState === 'warning') return typeof t === 'function' ? t('agents.stall.warning') : 'Slow · warning'
      return null
    }

    function stallReasonLabel(stallReason, t) {
      const code = String(stallReason ?? '').trim()
      if (!code) return ''
      const key = `agents.stallReason.${code}`
      if (typeof t === 'function' && Object.prototype.hasOwnProperty.call(DICT_EN, key)) {
        return t(key)
      }
      return code
    }

    function resolveIdleMs(job, nowMs = Date.now()) {
      if (!job || typeof job !== 'object') return null
      if (typeof job.idleMs === 'number' && Number.isFinite(job.idleMs) && job.idleMs >= 0) {
        return job.idleMs
      }
      const streamTs = typeof job.lastStreamAt === 'number' && Number.isFinite(job.lastStreamAt) ? job.lastStreamAt : 0
      const actTs = typeof job.lastActivityAt === 'number' && Number.isFinite(job.lastActivityAt) ? job.lastActivityAt : 0
      const lastPulse = Math.max(streamTs, actTs)
      if (lastPulse > 0) {
        return Math.max(0, nowMs - lastPulse)
      }
      return null
    }

    function formatIdleAge(job, nowMs = Date.now()) {
      const ms = resolveIdleMs(job, nowMs)
      if (ms === null) return null
      return formatWireDuration(ms)
    }

    function warmRetryBadgeInfo(reusedWorktree, t) {
      if (reusedWorktree === true) {
        return {
          kind: 'warm',
          label: typeof t === 'function' ? t('drawer.warmRetry') : 'Warm Retry',
          style: { ...S.pill, ...S.pillActive },
        }
      }
      if (reusedWorktree === false) {
        return {
          kind: 'clean',
          label: typeof t === 'function' ? t('drawer.cleanReset') : 'Clean Reset',
          style: S.pill,
        }
      }
      return null
    }

    function sameModelWarningBadge(sameModelAsWorker, t) {
      if (sameModelAsWorker !== true) return null
      return {
        label: typeof t === 'function' ? t('board.validationSameModelWarn') : 'Same model as Worker — independence warning',
        title: typeof t === 'function' ? t('board.validationSameModelTooltip') : '',
        style: { ...S.pill, ...S.pillWarn },
      }
    }

    function advisorVerdictStyle(verdict) {
      if (verdict === 'APPROVE' || verdict === 'APPROVE_WITH_NOTES') return { ...S.pill, ...S.pillSuccess }
      if (verdict === 'REVISE') return { ...S.pill, ...S.pillWarn }
      if (verdict === 'ERROR') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function criticVerdictStyle(verdict) {
      return advisorVerdictStyle(verdict)
    }

    function advisoryStanceStyle(stance) {
      if (stance === 'ENDORSE') return { ...S.pill, ...S.pillSuccess }
      if (stance === 'SUGGEST_IMPROVEMENTS') return { ...S.pill, ...S.pillWarn }
      if (stance === 'CAUTION') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function advisoryLensLabel(lens, t) {
      const key = typeof lens === 'string' ? lens.trim().toLowerCase() : ''
      if (ADVISORY_OUTPUT_LENS_IDS.includes(key)) {
        return typeof t === 'function' ? t(`advisory.lens.${key}`) : key
      }
      return String(lens ?? '')
    }

    function findingSeverityStyle(severity) {
      if (severity === 'P0_CONTRACT' || severity === 'blocker' || severity === 'error') {
        return { ...S.pill, ...S.pillError }
      }
      if (severity === 'P1_REGRESSION' || severity === 'warning' || severity === 'warn') {
        return { ...S.pill, ...S.pillWarn }
      }
      return S.pill
    }

    function ledgerStatusStyle(status) {
      if (status === 'resolved') return { ...S.pill, ...S.pillSuccess }
      if (status === 'persistent' || status === 'newly_introduced') return { ...S.pill, ...S.pillWarn }
      if (status === 'open') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function taskSalvageInfo(task, t) {
      const raw = task?.salvageable
      if (!raw) return null
      if (raw === true) {
        return {
          salvageable: true,
          clean: true,
          inScope: true,
          dirtyCount: 0,
          commits: 1,
          hasCommits: true,
          violatingPaths: [],
          changedFiles: [],
          headSha: null,
          label: typeof t === 'function' ? t('board.taskSalvageable', { commits: 1 }) : 'Salvageable · 1 commit(s)',
        }
      }
      if (typeof raw !== 'object') return null
      const commitCount = Array.isArray(raw.commits)
        ? raw.commits.length
        : (Number.isSafeInteger(raw.commits) && raw.commits >= 0
          ? raw.commits
          : (raw.hasCommits ? 1 : 0))
      const hasCommits = Boolean(raw.hasCommits || commitCount > 0 || raw.headSha)
      if (!raw.salvageable && !hasCommits) return null
      const isCleanSalvage = Boolean(raw.salvageable && (raw.clean !== false) && (raw.inScope !== false))
      const labelKey = isCleanSalvage ? 'board.taskSalvageable' : 'board.taskPartialCommits'
      return {
        salvageable: Boolean(raw.salvageable),
        isCleanSalvage,
        clean: raw.clean !== false,
        inScope: raw.inScope !== false,
        dirtyCount: Number.isSafeInteger(raw.dirtyCount) ? raw.dirtyCount : 0,
        commits: commitCount,
        hasCommits,
        violatingPaths: Array.isArray(raw.violatingPaths) ? raw.violatingPaths : [],
        changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles : [],
        headSha: typeof raw.headSha === 'string' && raw.headSha ? raw.headSha : null,
        label: typeof t === 'function' ? t(labelKey, { commits: commitCount }) : `${isCleanSalvage ? 'Salvageable' : 'Partial'} · ${commitCount} commit(s)`,
      }
    }

    function resolveAdvisoryView(mission) {
      if (!mission || typeof mission !== 'object') return null
      const prAdv = mission.pendingReview?.advisory && typeof mission.pendingReview.advisory === 'object'
        ? mission.pendingReview.advisory
        : null
      const prCrit = mission.pendingReview?.advisoryCritic && typeof mission.pendingReview.advisoryCritic === 'object'
        ? mission.pendingReview.advisoryCritic
        : null
      const statsAdv = mission.planningStats?.lastAdvisory && typeof mission.planningStats.lastAdvisory === 'object'
        ? mission.planningStats.lastAdvisory
        : null
      const statsCrit = mission.planningStats?.lastCritic && typeof mission.planningStats.lastCritic === 'object'
        ? mission.planningStats.lastCritic
        : null
      const topAdv = mission.advisory && typeof mission.advisory === 'object'
        ? mission.advisory
        : null
      const primary = prAdv ?? statsAdv ?? topAdv ?? prCrit ?? statsCrit
      if (!primary) return null
      const detailed = statsAdv ?? topAdv ?? prAdv ?? statsCrit ?? prCrit
      const pickArr = (...lists) => {
        for (const list of lists) {
          if (Array.isArray(list) && list.length > 0) return list
        }
        return []
      }
      return {
        verdict: primary.verdict ?? detailed?.verdict ?? null,
        summary: typeof primary.summary === 'string' && primary.summary ? primary.summary : (detailed?.summary ?? ''),
        confidence: primary.confidence ?? detailed?.confidence ?? null,
        stance: primary.stance ?? detailed?.stance ?? null,
        lensesApplied: pickArr(primary.lensesApplied, detailed?.lensesApplied),
        strengths: pickArr(primary.strengths, detailed?.strengths),
        criticalFindings: pickArr(primary.criticalFindings, detailed?.criticalFindings, primary.topFindings, detailed?.topFindings),
        gaps: pickArr(primary.gaps, detailed?.gaps, primary.gapsToAdd, detailed?.gapsToAdd, primary.topGaps, detailed?.topGaps),
        risks: pickArr(primary.risks, detailed?.risks, primary.topRisks, detailed?.topRisks),
        challengeQuestions: pickArr(primary.challengeQuestions, detailed?.challengeQuestions),
        openQuestions: pickArr(primary.openQuestions, detailed?.openQuestions),
        warnings: pickArr(primary.warnings, detailed?.warnings),
        tradeoffs: pickArr(primary.tradeoffs, detailed?.tradeoffs, primary.adjustmentsAndTradeoffs, detailed?.adjustmentsAndTradeoffs, primary.topTradeoffs, detailed?.topTradeoffs),
        recommendations: pickArr(primary.recommendations, detailed?.recommendations),
        recommendedResources: pickArr(primary.recommendedResources, detailed?.recommendedResources),
        verifiedPaths: pickArr(primary.verifiedPaths, detailed?.verifiedPaths),
        reportName: primary.reportName ?? detailed?.reportName ?? null,
        mode: primary.mode ?? detailed?.mode ?? null,
        round: Number.isSafeInteger(primary.round) ? primary.round : (Number.isSafeInteger(detailed?.round) ? detailed.round : null),
        status: primary.status ?? detailed?.status ?? null,
      }
    }

    function missionBlockedTasksCount(mission) {
      if (!mission || typeof mission !== 'object') return 0
      if (Number.isInteger(mission.blockedTasksCount) && mission.blockedTasksCount >= 0) {
        return mission.blockedTasksCount
      }
      const tasks = Array.isArray(mission.tasks) ? mission.tasks : []
      return tasks.filter(task => task?.status === 'blocked' && !task?.supersededBy).length
    }

    function missionStalledCount(liveActivity) {
      if (!liveActivity || typeof liveActivity !== 'object') return 0
      if (Number.isInteger(liveActivity.stalledCount) && liveActivity.stalledCount >= 0) {
        return liveActivity.stalledCount
      }
      const jobs = Array.isArray(liveActivity.activeJobs) ? liveActivity.activeJobs : []
      return jobs.filter(job => job?.stallState === 'stalled').length
    }

    function isAwaitingClarification(mission, liveActivity = null) {
      return Boolean(
        mission
        && mission.phase === 'planning'
        && !mission.approved
        && (liveActivity?.pendingAskInFlight === true || mission.planningStats?.pendingAskInFlight === true),
      )
    }

    function isProblemTask(task) {
      if (!task || typeof task !== 'object') return false
      return task.status === 'failed'
        || task.status === 'blocked'
        || task.integrationStatus === 'failed'
        || task.integrationStatus === 'conflict'
        || task.integrationStatus === 'out_of_scope'
    }

    function formatPersonaBadge(entity, fallbackEmoji = null) {
      if (!entity || typeof entity !== 'object') return null
      const label = String(entity.personaName || entity.personaSlug || '').trim()
      if (!label) return null
      const emoji = String(entity.personaEmoji || fallbackEmoji || '').trim() || '🧩'
      const slug = String(entity.personaSlug || '').trim() || null
      return {
        emoji,
        label,
        slug,
        text: `${emoji} ${label}`,
        title: slug && slug !== label ? `${label} (${slug})` : label,
      }
    }

    function formatRepoMirrorDir(rawDir) {
      const text = String(rawDir ?? '').trim()
      if (!text) return null
      const normalized = text.replace(/\\/g, '/')
      const idx = normalized.lastIndexOf('/.mission/')
      if (idx >= 0) return normalized.slice(idx + 1)
      if (normalized.endsWith('/.mission')) return '.mission'
      return normalized
    }

    function filterMissionTasks(tasks, filter, opts = null) {
      let list = Array.isArray(tasks) ? tasks : []
      if (filter === 'running') list = list.filter(task => task?.status === 'in_progress')
      else if (filter === 'pending') list = list.filter(task => !task?.status || task.status === 'pending' || task.status === 'blocked')
      else if (filter === 'done') list = list.filter(task => task?.status === 'completed')
      else if (filter === 'problems') list = list.filter(isProblemTask)
      if (opts && typeof opts === 'object') {
        if (opts.milestoneId && opts.milestoneId !== 'all') {
          list = list.filter(task => (task?.milestoneId || 'M1') === opts.milestoneId)
        }
        const query = String(opts.query ?? '').trim().toLowerCase()
        if (query) {
          list = list.filter(task => {
            const haystack = [
              task?.id,
              task?.subject,
              task?.workerName,
              task?.milestoneId,
              task?.personaSlug,
              task?.personaName,
              task?.route?.model,
              task?.route?.provider,
            ].filter(Boolean).join(' ').toLowerCase()
            return haystack.includes(query)
          })
        }
      }
      return list
    }

    function partitionKanbanTasks(tasks) {
      const list = Array.isArray(tasks) ? tasks : []
      const columns = { pending: [], running: [], problems: [], done: [] }
      for (const task of list) {
        if (!task || typeof task !== 'object') continue
        if (isProblemTask(task)) columns.problems.push(task)
        else if (task.status === 'in_progress') columns.running.push(task)
        else if (task.status === 'completed') columns.done.push(task)
        else columns.pending.push(task)
      }
      return columns
    }

    function computeTaskProgressSegments(tasks) {
      const cols = partitionKanbanTasks(tasks)
      const done = cols.done.length
      const running = cols.running.length
      const problems = cols.problems.length
      const pending = cols.pending.length
      const total = done + running + problems + pending
      if (total <= 0) {
        return { total: 0, done: 0, running: 0, problems: 0, pending: 0, pct: 0, donePct: 0, runningPct: 0, problemsPct: 0 }
      }
      const round2 = value => Math.round(value * 100) / 100
      const pct = Math.round((done / total) * 100)
      const donePct = Math.min(100, round2((done / total) * 100))
      const runningPct = Math.max(0, Math.min(round2(100 - donePct), round2((running / total) * 100)))
      const problemsPct = Math.max(0, Math.min(round2(100 - donePct - runningPct), round2((problems / total) * 100)))
      return { total, done, running, problems, pending, pct, donePct, runningPct, problemsPct }
    }

    function computeMissionPhaseSteps(mission) {
      const stageIds = ['planning', 'executing', 'validating', 'completed']
      const rawPhase = typeof mission?.phase === 'string' ? mission.phase : 'planning'
      const currentIdx = stageIds.indexOf(rawPhase) >= 0 ? stageIds.indexOf(rawPhase) : 0
      const hasBlocked = Boolean(mission?.blockedReason || mission?.stoppingUnconfirmed)
      const isPaused = Boolean(mission?.paused)
      return stageIds.map((id, idx) => {
        if (idx < currentIdx) return { id, state: 'done' }
        if (idx === currentIdx) {
          if (hasBlocked) return { id, state: 'blocked' }
          if (isPaused) return { id, state: 'paused' }
          return { id, state: id === 'completed' ? 'done' : 'active' }
        }
        return { id, state: 'pending' }
      })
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
      const needsName = kind === 'report' || kind === 'plan_version'
      if (needsName && !name) return null
      const tail = needsName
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
      const needsName = kind === 'report' || kind === 'plan_version'
      if (!needsName && rawName !== undefined) return null
      try {
        const sessionId = decodeURIComponent(rawSession)
        const name = rawName !== undefined ? decodeURIComponent(rawName) : null
        if (!sessionId) return null
        if (kind === 'report') {
          if (!name || name.includes('..') || !/^(?:(?:candidate|validator|worker|critic|research)-[A-Za-z0-9._-]{1,160}\.md|host-gate-[A-Za-z0-9._-]{1,160}\.(?:log|md))$/.test(name)) {
            return null
          }
        }
        if (kind === 'plan_version') {
          if (!name || name.includes('..') || !PLAN_VERSION_NAME_RE.test(name)) {
            return null
          }
        }
        return { sessionId, kind, name }
      } catch {
        return null
      }
    }

    function buildArtifactFetchBody(parsed) {
      if (!parsed || typeof parsed !== 'object') return null
      const body = { sessionId: parsed.sessionId, kind: parsed.kind }
      if (typeof parsed.name === 'string' && parsed.name) {
        body.name = parsed.name
      }
      return body
    }

    function extractApiError(result, status) {
      if (typeof result?.error === 'string' && result.error.trim()) return result.error.trim()
      if (typeof result?.error?.message === 'string' && result.error.message.trim()) return result.error.message.trim()
      if (typeof result?.message === 'string' && result.message.trim()) return result.message.trim()
      return String(status ?? 'error')
    }

    async function fetchMissionArtifact(parsed, { signal } = {}) {
      const body = buildArtifactFetchBody(parsed)
      if (!body || typeof fetch !== 'function') {
        return { ok: false, error: { message: 'artifact unavailable' } }
      }
      try {
        const response = await fetch(resolveMissionApiUrl(ARTIFACT_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const result = await response.json()
        if (!response.ok || !result?.ok) {
          return { ok: false, error: { message: extractApiError(result, response.status) } }
        }
        return { ok: true, value: result.value }
      } catch (error) {
        return { ok: false, error: { message: error?.message || String(error) } }
      }
    }

    function subagentChatAddress(sessionId, childId, mode = 'one-shot') {
      if (typeof sessionId !== 'string' || !sessionId || typeof childId !== 'string' || !childId) return null
      const safeMode = SUBAGENT_CHAT_MODES.includes(mode) ? mode : 'one-shot'
      return `${SUBAGENT_CHAT_PREFIX}${encodeURIComponent(childId)}?parent=${encodeURIComponent(sessionId)}&mode=${encodeURIComponent(safeMode)}`
    }

    function openSubagentChat(ctx, sessionId, childId, tabInfo, mode = 'one-shot') {
      const address = subagentChatAddress(sessionId, childId, mode)
      if (!address) return false
      try {
        const actions = typeof tabInfo?.tab?.actions?.openResource === 'function'
          ? tabInfo.tab.actions
          : null
        if (actions) {
          actions.openResource(address, { kind: 'subagentchat', preferNewPane: true })
          return true
        }
        const sidebarRight = readService(ctx, 'sidebarRight')
        if (typeof sidebarRight?.openResource === 'function') {
          sidebarRight.openResource(address, { kind: 'subagentchat', preferNewPane: true })
          return true
        }
      } catch {
        return false
      }
      return false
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
      const runningResearch = Number(mission?.runningResearch ?? 0)
      const runningCritics = Number(mission?.runningCritics ?? 0)
      const stoppingCount = typeof mission?.stoppingUnconfirmed === 'boolean'
        ? (mission.stoppingUnconfirmed ? 1 : 0)
        : Number(mission?.stoppingUnconfirmed ?? 0)
      const needsConfirm = Boolean(mission) && stoppingCount === 0
        && (runningWorkers > 0 || runningValidators > 0 || runningResearch > 0 || runningCritics > 0)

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

      const normalizeKindBucket = raw => {
        if (!raw || typeof raw !== 'object') return null
        const kMax = posInt(raw.max, activeMax)
        const kAttempts = nonNegInt(raw.attempts, 0)
        const kRounds = nonNegInt(raw.rounds, 0)
        const kRemaining = typeof raw.remaining === 'number' && Number.isFinite(raw.remaining)
          ? Math.max(0, Math.trunc(raw.remaining))
          : Math.max(0, kMax - Math.max(kAttempts, kRounds))
        return {
          attempts: kAttempts,
          rounds: kRounds,
          max: kMax,
          remaining: kRemaining,
          exhausted: raw.exhausted === true || kAttempts >= kMax || kRounds >= kMax,
        }
      }
      const isDualMode = mission?.validationMode !== 'single'
      const rawKinds = vb?.activeKinds && typeof vb.activeKinds === 'object' ? vb.activeKinds : null
      const scrutinyBudget = isDualMode ? normalizeKindBucket(rawKinds?.scrutiny) : null
      const userTestingBudget = isDualMode ? normalizeKindBucket(rawKinds?.user_testing) : null
      const dualLabel = scrutinyBudget && userTestingBudget
        ? t('dock.validationDual', {
          sUsed: Math.max(scrutinyBudget.attempts, scrutinyBudget.rounds),
          sMax: scrutinyBudget.max,
          utUsed: Math.max(userTestingBudget.attempts, userTestingBudget.rounds),
          utMax: userTestingBudget.max,
        })
        : null

      const validationLabel = dualLabel
        ? `${dualLabel} · ${scopeLabel}`
        : `${t('dock.validation', { used: displayUsed, max: displayMax })} · ${scopeLabel}`

      const targetLabel = vb?.activeCumulative
        ? t('dock.budgetTargetFinal')
        : (typeof vb?.activeMilestoneId === 'string' && vb.activeMilestoneId
          ? vb.activeMilestoneId
          : t('dock.budgetScopeMilestone'))

      const tooltip = dualLabel
        ? t('dock.validationDualTooltip', {
          target: targetLabel,
          sUsed: Math.max(scrutinyBudget.attempts, scrutinyBudget.rounds),
          sMax: scrutinyBudget.max,
          utUsed: Math.max(userTestingBudget.attempts, userTestingBudget.rounds),
          utMax: userTestingBudget.max,
          used: roundsUsed,
          attempts: attemptsRun,
          failed: failedAttempts,
        })
        : (budgetScope === 'milestone' && hasActiveBucket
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
            : undefined))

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
        dualLabel,
        scrutinyBudget,
        userTestingBudget,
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
