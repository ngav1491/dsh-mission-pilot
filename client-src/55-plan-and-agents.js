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

    // Shared ref-counted live-activity polling channels per sessionId so MissionDock and
    // MissionBoardTab never duplicate HTTP polls or intervals when both are mounted.
    const liveActivityChannels = new Map()

    function useLiveActivity(sessionId, active) {
      const [activity, setActivity] = React.useState(null)

      React.useEffect(() => {
        if (!active || !sessionId || typeof fetch !== 'function') {
          setActivity(null)
          return undefined
        }
        let channel = liveActivityChannels.get(sessionId)
        if (!channel) {
          channel = {
            sessionId,
            listeners: new Set(),
            data: null,
            timer: null,
            controller: null,
            disposed: false,
          }
          liveActivityChannels.set(sessionId, channel)
          const poll = async () => {
            if (channel.disposed) return
            try { channel.controller?.abort?.() } catch { /* ignore */ }
            const controller = typeof AbortController === 'function' ? new AbortController() : null
            channel.controller = controller
            try {
              const response = await fetch(resolveMissionApiUrl(LIVE_ACTIVITY_ROUTE), {
                method: 'POST',
                credentials: 'same-origin',
                ...(controller ? { signal: controller.signal } : {}),
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId }),
              })
              if (channel.disposed || controller?.signal?.aborted) return
              if (!response.ok) return
              const result = await response.json()
              if (channel.disposed || controller?.signal?.aborted) return
              if (result && result.ok) {
                channel.data = result
                for (const notify of [...channel.listeners]) notify(result)
              }
            } catch {
              // Graceful degradation on 404/network/abort.
            }
          }
          void poll()
          channel.timer = setTickInterval ? setTickInterval(() => { void poll() }, 2000) : null
        }

        const listener = next => { setActivity(next) }
        channel.listeners.add(listener)
        if (channel.data) setActivity(channel.data)

        return () => {
          channel.listeners.delete(listener)
          if (channel.listeners.size === 0) {
            channel.disposed = true
            if (channel.timer !== null && clearTickInterval) clearTickInterval(channel.timer)
            channel.timer = null
            try { channel.controller?.abort?.() } catch { /* ignore */ }
            channel.controller = null
            if (liveActivityChannels.get(sessionId) === channel) {
              liveActivityChannels.delete(sessionId)
            }
          }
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
            personaSlug: item.personaSlug ?? existing.personaSlug,
            personaName: item.personaName ?? existing.personaName,
            personaEmoji: item.personaEmoji ?? existing.personaEmoji,
            survivedHmr: existing.survivedHmr ?? item.survivedHmr,
            reusedWorktree: item.reusedWorktree ?? existing.reusedWorktree,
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
      if (job?.role === 'planning_advisor' || job?.role === 'plan_advisor' || job?.role === 'advise') {
        return t('agents.role.planningAdvisor')
      }
      if (job?.role === 'planning_critic') {
        return job.kind === 'advisor' ? t('agents.role.planningAdvisor') : t('agents.role.planningCritic')
      }
      if (job?.role === 'research') {
        if (job.researchRole === 'codebase_scout') return t('agents.role.codebaseScout')
        if (job.researchRole === 'capability_curator') return t('agents.role.capabilityCurator')
        if (job.researchRole === 'web_researcher') return t('agents.role.webResearcher')
        return t('agents.role.research')
      }
      return t('agents.role.worker')
    }

    function agentStateStyle(state) {
      if (state === 'running') return { ...S.pill, ...S.pillActive }
      if (state === 'retrying' || state === 'blocked' || state === 'stopping-unconfirmed' || state === 'stopping') return { ...S.pill, ...S.pillWarn }
      if (state === 'completed') return { ...S.pill, ...S.pillSuccess }
      if (state === 'failed' || state === 'timeout' || state === 'stalled' || state === 'error') return { ...S.pill, ...S.pillError }
      return S.pill
    }

    function agentStateDotColor(state) {
      if (state === 'running') return 'var(--dsw-alias-state-business-primary)'
      if (state === 'retrying' || state === 'blocked' || state === 'stopping-unconfirmed' || state === 'stopping') return 'var(--dsw-alias-state-warn-primary)'
      if (state === 'completed') return 'var(--dsw-alias-state-done-primary)'
      if (state === 'failed' || state === 'timeout' || state === 'stalled' || state === 'error') return 'var(--dsw-alias-state-error-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    function agentStateText(state, t) {
      if (state === 'running') return t('agents.state.running')
      if (state === 'retrying') return t('agents.state.retrying')
      if (state === 'blocked') return t('task.status.blocked')
      if (state === 'stopping-unconfirmed' || state === 'stopping') return t('agents.state.stopping')
      if (state === 'completed') return t('agents.state.completed')
      if (state === 'failed' || state === 'error') return t('agents.state.failed')
      if (state === 'timeout') return t('agents.state.timeout')
      if (state === 'stalled') return t('agents.stall.stalled')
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
      const caps = mission.capabilities && typeof mission.capabilities === 'object' ? mission.capabilities : null
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object' ? mission.repoMirror : null
      if (caps || repoMirror?.dir || repoMirror?.error) {
        lines.push('', '## Capabilities & Isolation', '')
        if (caps?.mode) lines.push(`- Mode: \`${caps.mode}\``)
        if (Array.isArray(caps?.toolGroups) && caps.toolGroups.length > 0) {
          lines.push(`- Tool groups: ${caps.toolGroups.map(g => `\`${g}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.extraTools) && caps.extraTools.length > 0) {
          lines.push(`- Extra tools: ${caps.extraTools.map(tool => `\`${tool}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.skills) && caps.skills.length > 0) {
          lines.push(`- Skills: ${caps.skills.map(s => `\`${s}\``).join(', ')}`)
        }
        if (Array.isArray(caps?.hiddenGroups) && caps.hiddenGroups.length > 0) {
          lines.push(`- Hidden groups: ${caps.hiddenGroups.map(g => `\`${g.id}\`${typeof g.toolCount === 'number' ? ` (${g.toolCount})` : ''}`).join(', ')}`)
        }
        const activeTok = typeof caps?.estimatedActiveTokens === 'number' && Number.isFinite(caps.estimatedActiveTokens) && caps.estimatedActiveTokens > 0
          ? formatCompactTokens(caps.estimatedActiveTokens)
          : null
        const savedTok = typeof caps?.estimatedSavedTokens === 'number' && Number.isFinite(caps.estimatedSavedTokens) && caps.estimatedSavedTokens > 0
          ? formatCompactTokens(caps.estimatedSavedTokens)
          : null
        if (activeTok || savedTok) {
          const tokParts = [activeTok ? `active ~${activeTok}` : null, savedTok ? `saved ~${savedTok}` : null].filter(Boolean)
          lines.push(`- Estimated tokens: ${tokParts.join(', ')}`)
        }
        if (caps?.reason) lines.push(`- Rationale: ${caps.reason}`)
        if (repoMirror?.error) {
          lines.push(`- Repo mirror (${repoMirror.mode || 'on-approve'}): error — ${repoMirror.error}`)
        } else if (repoMirror?.dir) {
          lines.push(`- Repo mirror (${repoMirror.mode || 'on-approve'}): \`${formatRepoMirrorDir(repoMirror.dir)}\``)
        }
      }
      const designOptions = Array.isArray(mission.designOptions) ? mission.designOptions.filter(o => o && typeof o === 'object') : []
      if (designOptions.length > 0) {
        lines.push('', '## Design Options & Trade-offs', '')
        for (const opt of designOptions) {
          lines.push(`### ${opt.title || 'Option'}${opt.chosen ? ' (chosen)' : ''}`, '')
          if (opt.summary) lines.push(String(opt.summary), '')
          if (Array.isArray(opt.pros) && opt.pros.length > 0) {
            for (const pro of opt.pros) lines.push(`- Pro: ${pro}`)
          }
          if (Array.isArray(opt.cons) && opt.cons.length > 0) {
            for (const con of opt.cons) lines.push(`- Con: ${con}`)
          }
          lines.push('')
        }
      }
      const risks = Array.isArray(mission.risks) ? mission.risks.filter(r => r && typeof r === 'object') : []
      if (risks.length > 0) {
        lines.push('', '## Risks & Mitigations', '')
        for (const item of risks) {
          lines.push(`- **${item.risk || ''}**${item.mitigation ? ` — ${item.mitigation}` : ''}`)
        }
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
          const persona = formatPersonaBadge(task)
          if (persona) {
            lines.push(`- Persona: ${persona.text}${persona.slug && persona.slug !== persona.label ? ` (\`${persona.slug}\`)` : ''}`)
          }
          if (Array.isArray(task.skills) && task.skills.length > 0) {
            lines.push(`- Skills: ${task.skills.map(s => `\`${s}\``).join(', ')}`)
          }
          if (Array.isArray(task.toolGroups) && task.toolGroups.length > 0) {
            lines.push(`- Tool groups: ${task.toolGroups.map(g => `\`${g}\``).join(', ')}`)
          }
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
          const synthTag = a.synthesized === true ? ', synthesized' : ''
          lines.push(`- **${a.id}** (\`${a.milestoneId || 'M1'}\`, ${a.verifier || 'both'}, ${a.status || 'pending'}${synthTag}): ${a.description || ''}`)
        }
      }
      return `${lines.join('\n').trim()}\n`
    }

    function formatAdvisoryItemText(item, t) {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return ''
      const badgeParts = [item.severity, item.priority, item.category, item.kind, item.impact]
        .filter(v => typeof v === 'string' && v.trim())
        .map(v => v.trim())
      const badgePrefix = badgeParts.length > 0 ? `[${badgeParts.join('/')}] ` : ''
      const primary = item.title
        || item.target
        || item.area
        || item.risk
        || item.name
        || item.tool
        || item.action
        || item.recommendation
        || item.summary
        || item.detail
        || item.description
      const missingText = item.missingItem ?? item.missing_item ?? ''
      const body = (missingText && missingText !== primary ? missingText : '')
        || (item.description && item.description !== primary ? item.description : '')
        || (item.detail && item.detail !== primary ? item.detail : '')
        || (item.summary && item.summary !== primary ? item.summary : '')
        || (item.action && item.action !== primary ? item.action : '')
      const parts = []
      if (primary && body) parts.push(`${badgePrefix}${primary}: ${body}`)
      else if (primary) parts.push(`${badgePrefix}${String(primary)}`)
      else if (body) parts.push(`${badgePrefix}${String(body)}`)
      const addition = item.suggestedAddition ?? item.suggested_addition ?? ''
      if (addition && addition !== primary && addition !== body) {
        parts.push(`${t('advisory.additionLabel')}: ${addition}`)
      }
      const curPlan = item.currentPlan ?? item.current_plan ?? item.current ?? ''
      if (curPlan) parts.push(`${t('advisory.currentPlanLabel')}: ${curPlan}`)
      const altPlan = item.proposedAlternative ?? item.proposed_alternative ?? item.alternative ?? ''
      if (altPlan) parts.push(`${t('advisory.alternativeLabel')}: ${altPlan}`)
      if (item.pros && (!Array.isArray(item.pros) || item.pros.length > 0)) {
        parts.push(`${t('advisory.prosLabel')}: ${Array.isArray(item.pros) ? item.pros.join('; ') : item.pros}`)
      }
      if (item.cons && (!Array.isArray(item.cons) || item.cons.length > 0)) {
        parts.push(`${t('advisory.consLabel')}: ${Array.isArray(item.cons) ? item.cons.join('; ') : item.cons}`)
      }
      if (item.mitigation) parts.push(`${t('advisory.mitigationLabel')}: ${item.mitigation}`)
      if (item.recommendation && item.recommendation !== primary && item.recommendation !== altPlan) {
        parts.push(`${t('advisory.recommendationLabel')}: ${item.recommendation}`)
      }
      if (item.reason && item.reason !== primary) parts.push(String(item.reason))
      if (item.rationale) parts.push(String(item.rationale))
      if (item.purpose) parts.push(String(item.purpose))
      if (item.note) parts.push(String(item.note))
      if (item.url) parts.push(String(item.url))
      return parts.filter(Boolean).join(' · ')
    }

    function AdvisoryBlocksView({ advisory, sessionId, ctx, onOpenArtifact, t }) {
      if (!advisory || typeof advisory !== 'object') return null
      const blocks = [
        { key: 'strengths', attr: 'data-mission-advisory-strengths', heading: t('advisory.strengthsHeading', { count: advisory.strengths.length }), items: advisory.strengths },
        { key: 'criticalFindings', attr: 'data-mission-advisory-critical', heading: t('advisory.criticalFindingsHeading', { count: advisory.criticalFindings.length }), items: advisory.criticalFindings },
        { key: 'gaps', attr: 'data-mission-advisory-gaps', heading: t('advisory.gapsHeading', { count: advisory.gaps.length }), items: advisory.gaps },
        { key: 'risks', attr: 'data-mission-advisory-risks', heading: t('advisory.risksHeading', { count: advisory.risks.length }), items: advisory.risks },
        { key: 'challengeQuestions', attr: 'data-mission-advisory-questions', heading: t('advisory.challengeQuestionsHeading', { count: advisory.challengeQuestions.length }), items: advisory.challengeQuestions },
        { key: 'openQuestions', attr: 'data-mission-advisory-open-questions', heading: t('advisory.openQuestionsHeading', { count: advisory.openQuestions.length }), items: advisory.openQuestions },
        { key: 'tradeoffs', attr: 'data-mission-advisory-tradeoffs', heading: t('advisory.tradeoffsHeading', { count: advisory.tradeoffs.length }), items: advisory.tradeoffs },
        { key: 'recommendations', attr: 'data-mission-advisory-recommendations', heading: t('advisory.recommendationsHeading', { count: advisory.recommendations.length }), items: advisory.recommendations },
        { key: 'recommendedResources', attr: 'data-mission-advisory-resources', heading: t('advisory.resourcesHeading', { count: advisory.recommendedResources.length }), items: advisory.recommendedResources },
      ].filter(block => Array.isArray(block.items) && block.items.length > 0)

      const hasMeta = Boolean(advisory.verdict || advisory.stance || advisory.confidence || advisory.lensesApplied.length > 0 || advisory.summary || advisory.reportName)
      if (!hasMeta && blocks.length === 0) return null

      const confidenceKey = advisory.confidence ? `advisory.confidence.${String(advisory.confidence).toLowerCase()}` : null
      const confidenceText = confidenceKey && Object.prototype.hasOwnProperty.call(DICT_EN, confidenceKey)
        ? t(confidenceKey)
        : (advisory.confidence ? String(advisory.confidence) : null)

      const openReport = () => {
        if (!advisory.reportName) return
        if (typeof onOpenArtifact === 'function') {
          onOpenArtifact({ sessionId, kind: 'report', name: advisory.reportName })
        } else if (ctx && sessionId) {
          void openMissionArtifact(ctx, { sessionId, kind: 'report', name: advisory.reportName })
        }
      }

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' },
        'data-mission-advisory-blocks': '',
      },
      hasMeta
        ? h('div', { style: S.row },
          advisory.stance
            ? h('span', {
              style: advisoryStanceStyle(String(advisory.stance).toUpperCase()),
              'data-mission-advisory-stance': String(advisory.stance),
            }, t('advisory.stance', { stance: String(advisory.stance) }))
            : null,
          confidenceText
            ? h('span', {
              style: S.pill,
              'data-mission-advisory-confidence': String(advisory.confidence),
            }, t('advisory.confidence', { level: confidenceText }))
            : null,
          ...advisory.lensesApplied.map((lens, idx) => h('span', {
            key: `adv-lens-${idx}`,
            style: { ...S.pill, ...S.pillActive },
            'data-mission-advisory-lens': String(lens),
          }, advisoryLensLabel(lens, t))),
          advisory.reportName
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-advisory-report': advisory.reportName,
              onClick: openReport,
            }, t('advisory.openReport'))
            : null)
        : null,
      advisory.summary
        ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' }, 'data-mission-advisory-summary': '' }, String(advisory.summary))
        : null,
      ...blocks.map(block => h('div', {
        key: block.key,
        style: { display: 'flex', flexDirection: 'column', gap: '2px' },
        [block.attr]: String(block.items.length),
      },
        h('span', { style: { ...S.label, fontWeight: 600 } }, block.heading),
        ...block.items.map((item, idx) => {
          const text = formatAdvisoryItemText(item, t)
          return text
            ? h('span', { key: `${block.key}-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `• ${text}`)
            : null
        }))))
    }

    function PlanningDiagnosticsPanel({
      ctx,
      sessionId,
      mission,
      copyFeedback: propCopyFeedback = null,
      flashCopy: propFlashCopy = null,
      onOpenArtifact = null,
      onRunCommand = null,
      showAdvisoryDetails = true,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const [localCopyFeedback, setLocalCopyFeedback] = React.useState(null)
      const [adviseLens, setAdviseLens] = React.useState('auto')
      const [adviseBusy, setAdviseBusy] = React.useState(false)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      const triggerCopyNotice = (kind, ok) => {
        if (!mountedRef.current || !ok) return
        setLocalCopyFeedback(kind)
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setLocalCopyFeedback(null)
          }, 2000)
        }
      }

      const activeCopyFeedback = propFlashCopy ? propCopyFeedback : localCopyFeedback
      const notifyCopy = (kind, ok) => {
        if (propFlashCopy) propFlashCopy(kind, ok)
        else triggerCopyNotice(kind, ok)
      }

      const pState = typeof mission?.planningState === 'string' && mission.planningState ? mission.planningState : null
      const blockedReason = typeof mission?.planningBlockedReason === 'string' && mission.planningBlockedReason
        ? mission.planningBlockedReason : null
      const diagnostics = mission?.planningDiagnostics && typeof mission.planningDiagnostics === 'object'
        ? mission.planningDiagnostics : null
      const stats = mission?.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const budgetMs = Number.isInteger(stats?.planningBudgetMs) && stats.planningBudgetMs > 0 ? stats.planningBudgetMs : null
      const elapsedMs = Number.isInteger(diagnostics?.elapsedMs) && diagnostics.elapsedMs >= 0
        ? diagnostics.elapsedMs
        : (Number.isInteger(stats?.researchElapsedMs) ? stats.researchElapsedMs : null)
      const running = Boolean(
        mission?.inFlightAdvisor
        || mission?.inFlightCritic
        || mission?.pendingReview?.inFlightAdvisor
        || mission?.pendingReview?.inFlightCritic,
      )
      const advisoryView = resolveAdvisoryView(mission)
      const qualityWarnings = Array.isArray(diagnostics?.qualityWarnings)
        ? diagnostics.qualityWarnings.filter(Boolean)
        : (Array.isArray(stats?.qualityWarnings) ? stats.qualityWarnings.filter(Boolean) : [])
      const canTriggerAdvise = Boolean(mission?.pendingReview && !running)
      const showBanner = Boolean(pState === 'stalled' || pState === 'resumable' || blockedReason)
      const hasBudgetChip = budgetMs !== null && elapsedMs !== null
      const hasAdvisoryChip = Boolean(advisoryView?.verdict)
      const hasBottomRow = running || hasBudgetChip || hasAdvisoryChip || canTriggerAdvise
      const hasStandaloneGate = !showBanner && Boolean(diagnostics?.gate)
      const hasQualityWarnings = qualityWarnings.length > 0
      const hasAdvisoryBlocks = showAdvisoryDetails && Boolean(advisoryView)
      if (!showBanner && !hasBottomRow && !hasStandaloneGate && !hasQualityWarnings && !hasAdvisoryBlocks) return null

      const reasonKey = blockedReason ? `planning.blockedReason.${blockedReason}` : null
      const reasonText = reasonKey && Object.prototype.hasOwnProperty.call(DICT_EN, reasonKey)
        ? t(reasonKey)
        : (blockedReason ? t('planning.blockedReason.unknown', { reason: blockedReason }) : null)
      const dispatchCommand = cmd => {
        if (typeof onRunCommand === 'function') return Promise.resolve(onRunCommand(cmd))
        return executeMissionCommand(ctx, sessionId, cmd)
      }
      const handleResumeCopy = () => {
        const prompt = `${t('planning.resumePrompt', { title: mission?.title || mission?.objective || '' })} ${t('planning.resumeHint')}`.trim()
        void copyToClipboard(prompt).then(ok => { if (ok) notifyCopy('resume', true) })
      }
      const handleCancelAdvisor = () => {
        const cancelCmd = mission?.inFlightAdvisor === undefined && mission?.inFlightCritic
          ? '/mission critic cancel'
          : '/mission advise cancel'
        void dispatchCommand(cancelCmd)
          .then(res => { if (!res || res.ok !== false) notifyCopy('advisor-cancel', true) })
          .catch(() => {})
      }
      const handleTriggerAdvise = () => {
        if (adviseBusy) return
        setAdviseBusy(true)
        const cmd = adviseLens === 'auto' ? '/mission advise' : `/mission advise ${adviseLens}`
        void dispatchCommand(cmd)
          .then(res => { if (!res || res.ok !== false) notifyCopy('advise-run', true) })
          .catch(() => {})
          .finally(() => { if (mountedRef.current) setAdviseBusy(false) })
      }

      return h('section', {
        style: S.section,
        'data-mission-planning-diagnostics': '',
        'data-mission-planning-state-banner': pState || '',
      },
      showBanner
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, role: 'alert' },
          h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-planning-blocked': blockedReason || pState || '' },
            t('planning.blockedTitle')),
          reasonText ? h('p', { style: S.note, 'data-mission-planning-blocked-reason': blockedReason || '' }, reasonText) : null,
          diagnostics?.gate
            ? h('p', { style: S.note, 'data-mission-planning-gate': String(diagnostics.gate) },
              t('planning.diagnosticsGate', { gate: String(diagnostics.gate) })
              + (diagnostics.detail ? ` — ${diagnostics.detail}` : ''))
            : null,
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-planning-resume': '',
              onClick: handleResumeCopy,
            }, activeCopyFeedback === 'resume' ? t('planning.resumeCopied') : t('planning.resumeAction'))))
        : null,
      hasStandaloneGate
        ? h('p', { style: S.note, 'data-mission-planning-gate': String(diagnostics.gate) },
          t('planning.diagnosticsGate', { gate: String(diagnostics.gate) })
          + (diagnostics.detail ? ` — ${diagnostics.detail}` : ''))
        : null,
      hasQualityWarnings
        ? h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '2px' },
          'data-mission-planning-quality-warnings': String(qualityWarnings.length),
        },
          h('span', { style: { ...S.pill, ...S.pillWarn, alignSelf: 'flex-start' } },
            t('planning.qualityWarningsHeading', { count: qualityWarnings.length })),
          ...qualityWarnings.map((warning, idx) => h('span', {
            key: `qw-${idx}`,
            style: { ...S.note, overflowWrap: 'anywhere' },
          }, `• ${String(warning)}`)))
        : null,
      hasBottomRow
        ? h('div', { style: S.row },
          running
            ? h('span', {
              style: S.pill,
              'data-mission-advisor-running-banner': '',
              'data-mission-critic-running-banner': '',
            }, t('planning.advisorRunning'))
            : null,
          running
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-advisor-cancel': '',
              'data-mission-critic-cancel': '',
              onClick: handleCancelAdvisor,
            }, activeCopyFeedback === 'advisor-cancel' ? t('planning.cancelAdvisorDone') : t('planning.cancelAdvisor'))
            : null,
          canTriggerAdvise
            ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              h('select', {
                className: 'mp-control',
                style: { ...S.select, width: 'auto', fontSize: '11px', padding: '2px 6px' },
                value: adviseLens,
                disabled: adviseBusy,
                'aria-label': t('planning.adviseLensLabel'),
                'data-mission-advise-lens': '',
                onChange: event => setAdviseLens(event.target.value),
              },
                h('option', { value: 'auto' }, `${t('planning.adviseLensLabel')}: ${t('planning.adviseLensAuto')}`),
                ...ADVISORY_OUTPUT_LENS_IDS.map(lens => h('option', { key: lens, value: lens }, advisoryLensLabel(lens, t)))),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.buttonCompact,
                disabled: adviseBusy,
                'data-mission-advise-trigger': '',
                onClick: handleTriggerAdvise,
              }, activeCopyFeedback === 'advise-run' ? t('planning.runAdviseDone') : t('planning.runAdvise')))
            : null,
          hasAdvisoryChip
            ? h('span', {
              style: advisorVerdictStyle(String(advisoryView.verdict)),
              'data-mission-advisory-verdict': String(advisoryView.verdict),
              'data-mission-advisory-critic': String(advisoryView.verdict),
            }, t('planning.advisoryVerdict', { verdict: String(advisoryView.verdict) }))
            : null,
          hasBudgetChip
            ? h('span', { style: S.pill, 'data-mission-planning-budget': '' },
              t('planning.budget', { elapsed: formatWireDuration(elapsedMs), budget: formatWireDuration(budgetMs) }))
            : null)
        : null,
      showAdvisoryDetails && advisoryView
        ? h(AdvisoryBlocksView, { advisory: advisoryView, sessionId, ctx, onOpenArtifact, t })
        : null)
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

      const renderPlanningDiagnostics = (showAdvisoryDetails = true) => h(PlanningDiagnosticsPanel, {
        ctx,
        sessionId,
        mission,
        copyFeedback,
        flashCopy,
        onOpenArtifact,
        showAdvisoryDetails,
        t,
      })

      if (!mission?.approved && !(Number(mission?.planVersion ?? 0) > 0)) {
        return h('div', { style: S.boardInner, 'data-mission-plan-view': 'empty' },
          renderPlanningDiagnostics(true),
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
      const capabilities = mission.capabilities && typeof mission.capabilities === 'object'
        ? mission.capabilities
        : null
      const repoMirror = mission.repoMirror && typeof mission.repoMirror === 'object'
        ? mission.repoMirror
        : null
      const designOptions = Array.isArray(mission.designOptions)
        ? mission.designOptions.filter(opt => opt && typeof opt === 'object')
        : []
      const risks = Array.isArray(mission.risks)
        ? mission.risks.filter(item => item && typeof item === 'object')
        : []
      const planningStats = mission.planningStats && typeof mission.planningStats === 'object' ? mission.planningStats : null
      const clarifications = mission.clarifications && typeof mission.clarifications === 'object' ? mission.clarifications : null
      const advisoryView = resolveAdvisoryView(mission)
      const clarificationsAsked = Number.isInteger(planningStats?.clarificationsAsked) && planningStats.clarificationsAsked > 0
        ? planningStats.clarificationsAsked
        : 0
      const clarificationStatus = typeof clarifications?.status === 'string' && clarifications.status.trim()
        ? clarifications.status.trim()
        : (typeof planningStats?.lastClarifications?.status === 'string' && planningStats.lastClarifications.status.trim()
          ? planningStats.lastClarifications.status.trim()
          : null)
      const clarificationDecisions = Array.isArray(clarifications?.decisions) && clarifications.decisions.length > 0
        ? clarifications.decisions.filter(Boolean)
        : (Array.isArray(planningStats?.lastClarifications?.decisions) ? planningStats.lastClarifications.decisions.filter(Boolean) : [])
      const clarificationAssumptions = Array.isArray(clarifications?.assumptions) && clarifications.assumptions.length > 0
        ? clarifications.assumptions.filter(Boolean)
        : (Array.isArray(planningStats?.lastClarifications?.assumptions) ? planningStats.lastClarifications.assumptions.filter(Boolean) : [])
      const advisoryRuns = Number.isInteger(planningStats?.advisoryRuns) && planningStats.advisoryRuns > 0
        ? planningStats.advisoryRuns
        : (Number.isInteger(planningStats?.criticRuns) && planningStats.criticRuns > 0 ? planningStats.criticRuns : 0)
      const advisoryLoopsUsed = Number.isInteger(planningStats?.advisoryLoopsUsed) && planningStats.advisoryLoopsUsed > 0
        ? planningStats.advisoryLoopsUsed
        : 0
      const advisoryFindingsCount = advisoryView ? advisoryView.criticalFindings.length : 0
      const advisoryWarningsCount = advisoryView ? advisoryView.warnings.length : 0
      const planningState = typeof mission.planningState === 'string' && mission.planningState ? mission.planningState : null
      const advisorRunning = Boolean(
        mission.inFlightAdvisor
        || mission.inFlightCritic
        || mission.pendingReview?.inFlightAdvisor
        || mission.pendingReview?.inFlightCritic,
      )
      const showPlanningGovernance = Boolean(
        planningState
        || advisoryView
        || advisorRunning
        || mission.deepPlanning
        || clarificationsAsked > 0
        || clarificationStatus
        || planningStats?.interviewDismissed
        || advisoryRuns > 0
        || advisoryLoopsUsed > 0
        || clarificationDecisions.length > 0
        || clarificationAssumptions.length > 0,
      )
      const clarificationStatusLabel = clarificationStatus
        ? (Object.prototype.hasOwnProperty.call(DICT_EN, `planView.interviewStatus.${clarificationStatus}`)
          ? t(`planView.interviewStatus.${clarificationStatus}`)
          : clarificationStatus)
        : null
      const clarificationStatusStyle = clarificationStatus === 'clarified'
        ? { ...S.pill, ...S.pillSuccess }
        : clarificationStatus === 'skipped_by_user'
          ? { ...S.pill, ...S.pillWarn }
          : S.pill
      const capToolGroups = Array.isArray(capabilities?.toolGroups) ? capabilities.toolGroups.filter(Boolean) : []
      const capExtraTools = Array.isArray(capabilities?.extraTools) ? capabilities.extraTools.filter(Boolean) : []
      const capSkills = Array.isArray(capabilities?.skills) ? capabilities.skills.filter(Boolean) : []
      const capHiddenGroups = Array.isArray(capabilities?.hiddenGroups)
        ? capabilities.hiddenGroups.filter(g => g && typeof g === 'object' && g.id)
        : []
      const capActiveTokensText = typeof capabilities?.estimatedActiveTokens === 'number'
        && Number.isFinite(capabilities.estimatedActiveTokens)
        && capabilities.estimatedActiveTokens > 0
        ? formatCompactTokens(capabilities.estimatedActiveTokens)
        : null
      const capSavedTokensText = typeof capabilities?.estimatedSavedTokens === 'number'
        && Number.isFinite(capabilities.estimatedSavedTokens)
        && capabilities.estimatedSavedTokens > 0
        ? formatCompactTokens(capabilities.estimatedSavedTokens)
        : null
      const repoMirrorShortDir = formatRepoMirrorDir(repoMirror?.dir)
      const showCapabilitiesCard = Boolean(capabilities || repoMirrorShortDir || repoMirror?.error)
      const capModePillStyle = capabilities?.mode === 'strict'
        ? { ...S.pill, ...S.pillActive }
        : capabilities?.mode === 'workers-only'
          ? { ...S.pill, ...S.pillWarn }
          : S.pill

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
            mission.deepPlanning
              ? h('span', { style: { ...S.pill, ...S.pillActive }, 'data-mission-plan-deep': '' }, t('planView.deepPlanningBadge'))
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
            renderPlanningDiagnostics(false),
            showPlanningGovernance
              ? h('section', { style: S.section, 'data-mission-plan-governance': '' },
                h('p', { style: S.title }, t('planView.planningGovernanceHeading')),
                h('div', { style: S.row },
                  mission.deepPlanning
                    ? h('span', { style: { ...S.pill, ...S.pillActive } }, t('planView.deepPlanningBadge'))
                    : null,
                  planningState
                    ? h('span', {
                      style: planningState === 'stalled' ? { ...S.pill, ...S.pillWarn } : { ...S.pill, ...S.pillActive },
                      'data-mission-planning-state': String(planningState),
                    }, Object.prototype.hasOwnProperty.call(DICT_EN, `planning.state.${planningState}`)
                      ? t(`planning.state.${planningState}`)
                      : String(planningState))
                    : null,
                  advisorRunning
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-running': '',
                      'data-mission-critic-running': '',
                    }, t('planning.advisorRunning'))
                    : null,
                  clarificationsAsked > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillActive },
                      'data-mission-interview-asked': String(clarificationsAsked),
                    }, t('planView.interviewAsked', { count: clarificationsAsked }))
                    : null,
                  clarificationStatusLabel
                    ? h('span', {
                      style: clarificationStatusStyle,
                      'data-mission-clarification-status': clarificationStatus,
                    }, clarificationStatusLabel)
                    : null,
                  planningStats?.interviewDismissed
                    ? h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-interview-dismissed': '' }, t('planView.interviewDismissed'))
                    : null,
                  advisoryRuns > 0
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-runs': String(advisoryRuns),
                      'data-mission-critic-runs': String(advisoryRuns),
                    }, t('planView.advisorRuns', { count: advisoryRuns }))
                    : null,
                  advisoryLoopsUsed > 0
                    ? h('span', {
                      style: S.pill,
                      'data-mission-advisor-loops': String(advisoryLoopsUsed),
                    }, t('planView.advisorLoops', { count: advisoryLoopsUsed }))
                    : null,
                  advisoryView?.verdict
                    ? h('span', {
                      style: advisorVerdictStyle(advisoryView.verdict),
                      'data-mission-advisory-verdict': String(advisoryView.verdict),
                      'data-mission-critic-verdict': String(advisoryView.verdict),
                    }, t('planView.advisorBadge', { verdict: String(advisoryView.verdict) }))
                    : null,
                  advisoryFindingsCount > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillError },
                      'data-mission-advisor-findings': String(advisoryFindingsCount),
                      'data-mission-critic-findings': String(advisoryFindingsCount),
                    }, t('planView.advisorFindings', { count: advisoryFindingsCount }))
                    : null,
                  advisoryWarningsCount > 0
                    ? h('span', {
                      style: { ...S.pill, ...S.pillWarn },
                      'data-mission-advisor-warnings': String(advisoryWarningsCount),
                      'data-mission-critic-warnings': String(advisoryWarningsCount),
                    }, t('planView.advisorWarnings', { count: advisoryWarningsCount }))
                    : null),
                advisoryView
                  ? h(AdvisoryBlocksView, { advisory: advisoryView, sessionId, ctx, onOpenArtifact, t })
                  : null,
                clarificationDecisions.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('planView.interviewDecisions')),
                    ...clarificationDecisions.map((item, idx) => h('span', {
                      key: `clar-dec-${idx}`,
                      style: { ...S.note, overflowWrap: 'anywhere' },
                    }, `• ${item}`)))
                  : null,
                clarificationAssumptions.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('planView.interviewAssumptions')),
                    ...clarificationAssumptions.map((item, idx) => h('span', {
                      key: `clar-asm-${idx}`,
                      style: { ...S.note, overflowWrap: 'anywhere' },
                    }, `• ${item}`)))
                  : null)
              : null,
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
            showCapabilitiesCard
              ? h('section', { style: S.section, 'data-mission-plan-capabilities': '' },
                h('p', { style: S.title }, t('planView.capabilitiesHeading')),
                h('div', { style: S.row },
                  capabilities?.mode
                    ? h('span', { style: capModePillStyle, 'data-mission-cap-mode': capabilities.mode }, t('planView.capabilitiesMode', { mode: capabilities.mode }))
                    : null,
                  capActiveTokensText
                    ? h('span', { style: S.pill, 'data-mission-cap-active-tokens': '' }, t('planView.capabilitiesActiveTokens', { tokens: capActiveTokensText }))
                    : null,
                  capSavedTokensText
                    ? h('span', { style: { ...S.pill, ...S.pillSuccess }, 'data-mission-cap-saved-tokens': '' }, t('planView.capabilitiesSavedTokens', { tokens: capSavedTokensText }))
                    : null,
                  repoMirror?.error
                    ? h('span', {
                      style: { ...S.pill, ...S.pillError },
                      'data-mission-plan-repo-mirror': 'error',
                      title: t('board.repoMirrorErrorTooltip', { mode: repoMirror.mode || 'on-approve', error: repoMirror.error }),
                    }, t('planView.repoMirrorError', { error: repoMirror.error }))
                    : repoMirrorShortDir
                      ? h('span', {
                        style: { ...S.pill, ...S.pillSuccess },
                        'data-mission-plan-repo-mirror': 'active',
                        title: t('board.repoMirrorTooltip', { mode: repoMirror.mode || 'on-approve', dir: repoMirror.dir }),
                      }, t('planView.repoMirrorChip', { dir: repoMirrorShortDir }))
                      : repoMirror?.mode
                        ? h('span', { style: S.pill, 'data-mission-plan-repo-mirror': repoMirror.mode }, t('planView.repoMirrorModeOnly', { mode: repoMirror.mode }))
                        : null),
                capToolGroups.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesToolGroups')}:`),
                    ...capToolGroups.map((group, gIdx) => h('code', { key: `cap-tg-${gIdx}`, style: S.codeChip }, String(group))))
                  : null,
                capExtraTools.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesExtraTools')}:`),
                    ...capExtraTools.map((tool, tIdx) => h('code', { key: `cap-et-${tIdx}`, style: S.codeChip }, String(tool))))
                  : null,
                capSkills.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesSkills')}:`),
                    ...capSkills.map((skill, sIdx) => h('span', { key: `cap-sk-${sIdx}`, style: { ...S.pill, ...S.pillActive } }, String(skill))))
                  : null,
                capHiddenGroups.length > 0
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('planView.capabilitiesHiddenGroups')}:`),
                    ...capHiddenGroups.map((group, hIdx) => {
                      const estTok = typeof group.estimatedTokens === 'number' && Number.isFinite(group.estimatedTokens) && group.estimatedTokens > 0
                        ? formatCompactTokens(group.estimatedTokens)
                        : null
                      const chipText = typeof group.toolCount === 'number' ? `${group.id} (${group.toolCount})` : String(group.id)
                      return h('span', {
                        key: `cap-hg-${hIdx}`,
                        style: S.pill,
                        title: estTok ? `${chipText} · ~${estTok}` : chipText,
                      }, chipText)
                    }))
                  : null,
                capabilities?.reason
                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('planView.capabilitiesReason')}: ${capabilities.reason}`)
                  : null)
              : null,
            designOptions.length > 0
              ? h('section', { style: S.section, 'data-mission-plan-design-options': '' },
                h('p', { style: S.title }, t('planView.designOptionsHeading', { count: designOptions.length })),
                h('ul', { style: S.taskList },
                  ...designOptions.map((opt, optIdx) => {
                    const pros = Array.isArray(opt.pros) ? opt.pros.filter(Boolean) : []
                    const cons = Array.isArray(opt.cons) ? opt.cons.filter(Boolean) : []
                    const chosen = opt.chosen === true
                    return h('li', {
                      key: `opt-${optIdx}`,
                      'data-mission-design-option': String(optIdx),
                      'data-chosen': chosen ? 'true' : undefined,
                      style: chosen
                        ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-business-primary)' }
                        : S.taskCard,
                    },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, String(opt.title || '')),
                        chosen ? h('span', { style: { ...S.pill, ...S.pillSuccess } }, t('planView.optionChosen')) : null),
                      opt.summary
                        ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(opt.summary))
                        : null,
                      pros.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-success-primary)' } }, t('planView.optionPros')),
                          ...pros.map((pro, pIdx) => h('span', { key: `pro-${pIdx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `+ ${pro}`)))
                        : null,
                      cons.length > 0
                        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-warn-label)' } }, t('planView.optionCons')),
                          ...cons.map((con, cIdx) => h('span', { key: `con-${cIdx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, `− ${con}`)))
                        : null)
                  })))
              : null,
            risks.length > 0
              ? h('section', { style: S.section, 'data-mission-plan-risks': '' },
                h('p', { style: S.title }, t('planView.risksHeading', { count: risks.length })),
                h('ul', { style: S.taskList },
                  ...risks.map((item, rIdx) => h('li', { key: `risk-${rIdx}`, style: S.taskCard },
                    h('strong', { style: { fontSize: '12px', overflowWrap: 'anywhere' } }, String(item.risk || '')),
                    item.mitigation
                      ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, `${t('planView.riskMitigation')}: ${item.mitigation}`)
                      : null))))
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
                  ...group.tasks.map(task => {
                    const persona = formatPersonaBadge(task)
                    const taskSkills = Array.isArray(task.skills) ? task.skills.filter(Boolean) : []
                    const taskToolGroups = Array.isArray(task.toolGroups) ? task.toolGroups.filter(Boolean) : []
                    return h('li', { key: task.id, style: S.taskCard },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                        h('strong', { style: { fontSize: '12px' } }, `${task.id} — ${task.subject || ''}`),
                        h('div', { style: S.row },
                          h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)),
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
                        persona
                          ? h('span', {
                            style: { ...S.pill, ...S.pillActive },
                            title: persona.title,
                            'data-mission-persona-badge': persona.slug || persona.label,
                          }, persona.text)
                          : null,
                        Array.isArray(task.blockedBy) && task.blockedBy.length > 0
                          ? h('span', { style: S.pill }, `${t('planView.dependsOn')}: ${task.blockedBy.join(', ')}`)
                          : null,
                        Array.isArray(task.assertionIds) && task.assertionIds.length > 0
                          ? h('span', { style: S.pill }, `${t('planView.assertions')}: ${task.assertionIds.join(', ')}`)
                          : null),
                      taskSkills.length > 0
                        ? h('div', { style: S.row, 'data-mission-task-skills': task.id },
                          h('span', { style: S.label }, `${t('planView.taskSkills')}:`),
                          ...taskSkills.map((skill, sIdx) => h('code', { key: `${task.id}-sk-${sIdx}`, style: S.codeChip }, String(skill))))
                        : null,
                      taskToolGroups.length > 0
                        ? h('div', { style: S.row, 'data-mission-task-tool-groups': task.id },
                          h('span', { style: S.label }, `${t('planView.taskToolGroups')}:`),
                          ...taskToolGroups.map((tg, gIdx) => h('code', { key: `${task.id}-tg-${gIdx}`, style: S.codeChip }, String(tg))))
                        : null,
                      Array.isArray(task.writeScopes) && task.writeScopes.length > 0
                        ? h('div', { style: S.row },
                          h('span', { style: S.label }, `${t('planView.writeScopes')}:`),
                          ...task.writeScopes.map((scope, sIdx) => h('code', { key: `${task.id}-ws-${sIdx}`, style: S.codeChip }, scope)))
                        : null,
                      task.description
                        ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, task.description)
                        : null)
                  }))))),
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
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                      a.synthesized === true
                        ? h('span', {
                          style: { ...S.pill, ...S.pillWarn },
                          'data-mission-assertion-synthesized': a.id,
                        }, t('planView.assertionSynthesized'))
                        : null),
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
      const stalledCount = missionStalledCount(liveActivity)
      const taskById = new Map((Array.isArray(mission?.tasks) ? mission.tasks : []).map(item => [item.id, item]))

      if (activeJobs.length === 0 && recentJobs.length === 0 && Number(mission?.runningWorkers ?? 0) === 0 && Number(mission?.runningValidators ?? 0) === 0 && Number(mission?.runningResearch ?? 0) === 0 && Number(mission?.runningCritics ?? 0) === 0) {
        return null
      }

      const heading = activeJobs.length > 0
        ? t('agents.heading', { count: activeJobs.length })
        : t('agents.headingIdle', { count: recentJobs.length })

      const renderJobCard = (job, isActiveJob, idx) => {
        const key = job.runId || job.childId || `${job.name || 'agent'}-${idx}`
        const highlighted = Boolean(job.taskId && (job.taskId === hoveredTaskId || job.taskId === selectedTaskId))
        const isRunning = isActiveJob && (job.state === 'running' || !job.state)
        const isRetrying = isActiveJob && job.state === 'retrying'
        const isStopping = job.state === 'stopping-unconfirmed' || job.state === 'stopping'
        const retryAttempt = Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0
        const maxRetryAttempts = Number.isInteger(job.maxRetryAttempts) && job.maxRetryAttempts > 0 ? job.maxRetryAttempts : retryAttempt
        const lastTransientError = typeof job.lastTransientError === 'string' && job.lastTransientError.trim() ? job.lastTransientError.trim() : null
        const routeText = formatRouteLabel(job.route)
        const liveTokens = job.childId && typeof tokenTotalFor === 'function' ? formatCompactTokens(tokenTotalFor(job.childId)) : null
        const toolName = job.currentTool?.name ? String(job.currentTool.name) : null
        const toolTarget = job.currentTool?.target ? String(job.currentTool.target) : null
        const recentTools = Array.isArray(job.recentTools) ? job.recentTools : []
        const toolsOpen = expandedToolsFor === key
        const taskObj = job.taskId ? taskById.get(job.taskId) : null
        const jobPersona = formatPersonaBadge(job, taskObj?.personaEmoji ?? null)
        const matchingRun = taskObj && Array.isArray(taskObj.runHistory) && job.childId
          ? taskObj.runHistory.find(entry => entry?.childId === job.childId) ?? null
          : null
        const isWarmRetry = job.reusedWorktree === true || matchingRun?.reusedWorktree === true
        const stallState = isActiveJob && (job.stallState === 'warning' || job.stallState === 'stalled') ? job.stallState : null
        const stallReasonText = stallState && job.stallReason ? stallReasonLabel(job.stallReason, t) : null
        const idleMsVal = isActiveJob ? resolveIdleMs(job) : null
        const idleDuration = idleMsVal !== null ? formatWireDuration(idleMsVal) : null
        const showIdleAge = Boolean(idleDuration && (stallState || (idleMsVal !== null && idleMsVal >= 1_000)))
        const repeatErrors = isActiveJob && Number.isInteger(job.repeatErrorStreak) && job.repeatErrorStreak > 0
          ? job.repeatErrorStreak
          : 0
        const rescueTarget = job.runId || job.taskId || job.childId || null
        const showRescueBtn = Boolean((isStopping || stallState === 'warning' || stallState === 'stalled') && typeof onRescue === 'function')
        const cardStyle = stallState === 'stalled'
          ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-error-primary)' }
          : stallState === 'warning'
            ? { ...S.taskCard, borderColor: 'var(--dsw-alias-state-warn-primary)' }
            : S.taskCard

        return h('li', {
          key,
          className: 'mp-interactive-card',
          'data-mission-agent-card': key,
          'data-highlighted': highlighted ? 'true' : undefined,
          'data-stall-state': stallState || undefined,
          style: cardStyle,
          onMouseEnter: () => { if (job.taskId) onHoverTask?.(job.taskId) },
          onMouseLeave: () => { if (job.taskId) onHoverTask?.(null) },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' } },
              h('span', { style: { ...S.dot, background: agentStateDotColor(job.state || (isActiveJob ? 'running' : 'completed')) }, 'aria-hidden': true }),
              h('span', { style: { ...S.pill, ...(job.role === 'validator' ? S.pillWarn : S.pillActive) } }, agentRoleLabel(job, t)),
              h('strong', { style: { fontSize: '12px' } }, job.name ? `@${job.name}` : (job.childId || key)),
              jobPersona
                ? h('span', {
                  style: { ...S.pill, ...S.pillActive },
                  title: jobPersona.title,
                  'data-mission-persona-badge': jobPersona.slug || jobPersona.label,
                }, jobPersona.text)
                : null,
              isWarmRetry
                ? h('span', {
                  style: { ...S.pill, ...S.pillActive },
                  'data-mission-agent-warm-retry': '',
                }, t('agents.warmRetry'))
                : null,
              job.survivedHmr ? h('span', { style: S.pill }, t('agents.survivedHmr')) : null),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              stallState
                ? h('span', {
                  style: stallStateStyle(stallState),
                  'data-mission-agent-stall': stallState,
                  title: stallReasonText || undefined,
                }, stallStateLabel(stallState, t))
                : null,
              h('span', { style: agentStateStyle(job.state || (isActiveJob ? 'running' : 'completed')) }, agentStateText(job.state || (isActiveJob ? 'running' : 'completed'), t)))),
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
              active: isRunning || isRetrying,
              style: S.pill,
            }),
            showIdleAge
              ? h('span', {
                style: stallState ? stallStateStyle(stallState) : S.pill,
                'data-mission-agent-idle': '',
              }, t('agents.idleDuration', { duration: idleDuration }))
              : null,
            liveTokens ? h('span', { style: S.pill, 'data-mission-agent-tokens': '' }, liveTokens) : null,
            typeof job.toolCallsCount === 'number'
              ? h('span', { style: S.pill }, t('agents.toolStats', { calls: job.toolCallsCount, errors: Number(job.toolErrorsCount ?? 0) }))
              : null,
            repeatErrors >= 2
              ? h('span', {
                style: { ...S.pill, ...S.pillError },
                'data-mission-agent-repeat-errors': String(repeatErrors),
              }, t('agents.repeatErrors', { count: repeatErrors }))
              : null,
            retryAttempt > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                title: lastTransientError || undefined,
                'data-mission-agent-retry': `${retryAttempt}/${maxRetryAttempts}`,
              }, t('agents.retryBadge', { attempt: retryAttempt, max: maxRetryAttempts }))
              : null,
            Number(job.guardDenialsCount ?? 0) > 0
              ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('agents.guardDenials', { count: job.guardDenialsCount }))
              : null),
          stallState && stallReasonText
            ? h('p', {
              style: stallState === 'stalled'
                ? { ...S.error, overflowWrap: 'anywhere' }
                : { ...S.warnNotice, padding: '4px 8px', fontSize: '11px', overflowWrap: 'anywhere' },
              role: stallState === 'stalled' ? 'alert' : 'status',
              'data-mission-agent-stall-reason': job.stallReason || '',
            }, `${stallStateLabel(stallState, t)}: ${stallReasonText}${idleDuration ? ` (${t('agents.idleDuration', { duration: idleDuration })})` : ''}`)
            : null,
          isRetrying && lastTransientError
            ? h('p', {
              style: { ...S.note, overflowWrap: 'anywhere' },
              'data-mission-agent-retry-note': '',
            }, t('agents.retryNotice', { attempt: retryAttempt || 1, max: maxRetryAttempts || 1, reason: lastTransientError }))
            : null,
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
            showRescueBtn
              ? h('button', {
                type: 'button',
                className: 'mp-control',
                style: stallState === 'stalled' ? { ...S.buttonCompact, ...S.pillError } : { ...S.buttonCompact, ...S.pillWarn },
                disabled: pending,
                'data-mission-agent-rescue': rescueTarget || '',
                'aria-label': rescueTarget ? t('agents.rescueAgentAria', { target: rescueTarget }) : t('agents.rescueStuck'),
                onClick: () => onRescue(rescueTarget || undefined),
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
          ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
            h('span', { style: { ...S.pill, ...S.pillActive } }, t('agents.runningCount', { count: activeJobs.length })),
            stalledCount > 0
              ? h('span', { style: { ...S.pill, ...S.pillError }, 'data-mission-agents-stalled-count': String(stalledCount) }, t('dock.stalledCount', { count: stalledCount }))
              : null)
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
      onRescue,
      pending = false,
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
      const taskSkills = Array.isArray(task.skills) ? task.skills.filter(Boolean) : []
      const taskToolGroups = Array.isArray(task.toolGroups) ? task.toolGroups.filter(Boolean) : []
      const taskPersona = formatPersonaBadge(task) || formatPersonaBadge(liveJob, task.personaEmoji)
      const conflictFiles = Array.isArray(task.conflictFiles) ? task.conflictFiles.filter(Boolean) : []
      const violatingPaths = Array.isArray(task.scopeViolation?.violatingPaths) ? task.scopeViolation.violatingPaths.filter(Boolean) : []
      const runHistory = Array.isArray(task.runHistory) ? task.runHistory : []
      const blockInfo = task.blockInfo && typeof task.blockInfo === 'object' ? task.blockInfo : null
      const blockRequestedScopes = Array.isArray(blockInfo?.requestedWriteScopes) ? blockInfo.requestedWriteScopes.filter(Boolean) : []
      const blockRequestedGroups = Array.isArray(blockInfo?.requestedToolGroups) ? blockInfo.requestedToolGroups.filter(Boolean) : []
      const blockRequestedSkills = Array.isArray(blockInfo?.requestedSkills) ? blockInfo.requestedSkills.filter(Boolean) : []
      const scopeExpansions = Array.isArray(task.scopeExpansions) ? task.scopeExpansions.filter(item => item && typeof item === 'object') : []
      const liveStallState = liveJob && (liveJob.stallState === 'warning' || liveJob.stallState === 'stalled') ? liveJob.stallState : null
      const liveStallReasonText = liveStallState && liveJob?.stallReason ? stallReasonLabel(liveJob.stallReason, t) : null
      const liveIdleAge = liveJob ? formatIdleAge(liveJob) : null
      const drawerRescueTarget = liveJob?.runId || task.id || liveJob?.childId || null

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
      const salvageInfo = taskSalvageInfo(task, t)

      const milestoneValidationReport = (() => {
        const hist = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []
        const match = [...hist].reverse().find(hItem => hItem?.reportName && (!task.milestoneId || !hItem.milestoneId || hItem.milestoneId === task.milestoneId))
        return match?.reportName ?? mission?.lastValidation?.reportName ?? null
      })()

      const hasDiagnostics = Boolean(
        integration
        || salvageInfo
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
            h('span', { style: taskStatusStyle(task.status) }, taskStatusLabel(task.status, t)),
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
                taskPersona
                  ? h('span', {
                    style: { ...S.pill, ...S.pillActive },
                    title: taskPersona.title,
                    'data-mission-persona-badge': taskPersona.slug || taskPersona.label,
                  }, taskPersona.text)
                  : null,
                routeText ? h('span', { style: S.pill, title: routeText }, routeText) : null,
                h(ElapsedTime, { task, active: isMissionRunning(mission), style: S.pill }),
                tokenText ? h('span', { style: S.pill }, tokenText) : null),
              liveJob?.currentTool?.name
                ? h('p', { style: { ...S.note, fontFamily: 'monospace' } },
                  `${t('agents.currentTool', { name: liveJob.currentTool.name })}${liveJob.currentTool.target ? ` · ${liveJob.currentTool.target}` : ''}`)
                : null,
              liveStallState
                ? h('div', {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${liveStallState === 'stalled' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-warn-primary)'}`,
                    background: liveStallState === 'stalled' ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-state-warn-tertiary)',
                  },
                  role: liveStallState === 'stalled' ? 'alert' : 'status',
                  'data-mission-drawer-stall': liveStallState,
                },
                  h('div', { style: S.row },
                    h('strong', { style: { fontSize: '11px' } }, t('drawer.stallAlertHeading')),
                    h('span', { style: stallStateStyle(liveStallState) }, stallStateLabel(liveStallState, t)),
                    liveIdleAge ? h('span', { style: S.pill }, t('agents.idleDuration', { duration: liveIdleAge })) : null),
                  liveStallReasonText
                    ? h('p', { style: { ...(liveStallState === 'stalled' ? S.error : S.note), overflowWrap: 'anywhere' } }, liveStallReasonText)
                    : null,
                  typeof onRescue === 'function' && drawerRescueTarget
                    ? h('div', { style: S.row },
                      h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: liveStallState === 'stalled' ? { ...S.buttonCompact, ...S.pillError } : { ...S.buttonCompact, ...S.pillWarn },
                        disabled: pending,
                        'data-mission-drawer-rescue': drawerRescueTarget,
                        'aria-label': t('agents.rescueAgentAria', { target: drawerRescueTarget }),
                        onClick: () => onRescue(drawerRescueTarget),
                      }, t('agents.rescueStuck')))
                    : null)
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
            blockInfo
              ? h('section', {
                style: { ...S.section, borderColor: 'var(--dsw-alias-state-warn-primary)' },
                'data-mission-drawer-block-info': blockInfo.reasonCode || 'blocked',
              },
                h('p', { style: S.title }, t('drawer.blockInfoHeading')),
                h('div', { style: S.row },
                  h('span', { style: { ...S.pill, ...S.pillWarn }, 'data-mission-block-reason-code': blockInfo.reasonCode || '' },
                    blockReasonLabel(blockInfo.reasonCode || 'external_blocker', t)),
                  blockInfo.reasonCode
                    ? h('code', { style: S.codeChip }, String(blockInfo.reasonCode))
                    : null,
                  blockInfo.at ? h('span', { style: S.note }, String(blockInfo.at)) : null),
                blockInfo.summary
                  ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(blockInfo.summary))
                  : null,
                blockInfo.blockingDep
                  ? h('div', { style: S.row },
                    h('span', { style: S.label }, `${t('drawer.blockBlockingDep')}:`),
                    taskById.has(blockInfo.blockingDep)
                      ? h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        'data-mission-block-jump-dep': blockInfo.blockingDep,
                        onClick: () => onSelectTask?.(blockInfo.blockingDep),
                      }, blockInfo.blockingDep)
                      : h('code', { style: S.codeChip }, String(blockInfo.blockingDep)))
                  : null,
                blockRequestedScopes.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-scopes': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedScopes')}:`),
                    ...blockRequestedScopes.map((scope, idx) => h('code', { key: `brs-${idx}`, style: S.codeChip }, scope)))
                  : null,
                blockRequestedGroups.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-groups': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedGroups')}:`),
                    ...blockRequestedGroups.map((group, idx) => h('code', { key: `brg-${idx}`, style: S.codeChip }, group)))
                  : null,
                blockRequestedSkills.length > 0
                  ? h('div', { style: S.row, 'data-mission-block-requested-skills': '' },
                    h('span', { style: S.label }, `${t('drawer.blockRequestedSkills')}:`),
                    ...blockRequestedSkills.map((skill, idx) => h('span', { key: `brsk-${idx}`, style: { ...S.pill, ...S.pillActive } }, skill)))
                  : null,
                blockInfo.partialProgress
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', { style: S.label }, t('drawer.blockPartialProgress')),
                    h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(blockInfo.partialProgress)))
                  : null)
              : null,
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
            (taskSkills.length > 0 || taskToolGroups.length > 0)
              ? h('section', { style: S.section, 'data-mission-drawer-capabilities': '' },
                h('p', { style: S.title }, t('drawer.capabilitiesHeading')),
                taskSkills.length > 0
                  ? h('div', { style: S.row, 'data-mission-drawer-skills': '' },
                    h('span', { style: S.label }, `${t('drawer.taskSkills')}:`),
                    ...taskSkills.map((skill, idx) => h('span', { key: `dsk-${idx}`, style: { ...S.pill, ...S.pillActive } }, String(skill))))
                  : null,
                taskToolGroups.length > 0
                  ? h('div', { style: S.row, 'data-mission-drawer-tool-groups': '' },
                    h('span', { style: S.label }, `${t('drawer.taskToolGroups')}:`),
                    ...taskToolGroups.map((tg, idx) => h('code', { key: `dtg-${idx}`, style: S.codeChip }, String(tg))))
                  : null)
              : null,
            (writeScopes.length > 0 || scopeExpansions.length > 0)
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.writeScopesHeading')),
                writeScopes.length > 0
                  ? h('div', { style: S.row },
                    ...writeScopes.map((scope, idx) => h('code', { key: `ws-${idx}`, style: S.codeChip }, scope)))
                  : null,
                scopeExpansions.length > 0
                  ? h('div', {
                    style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: writeScopes.length > 0 ? '4px' : 0 },
                    'data-mission-drawer-scope-expansions': String(scopeExpansions.length),
                  },
                    h('span', { style: { ...S.label, fontWeight: 600 } }, t('drawer.scopeExpansionsHeading', { count: scopeExpansions.length })),
                    ...scopeExpansions.map((exp, idx) => {
                      const added = Array.isArray(exp.addedScopes) ? exp.addedScopes.filter(Boolean) : []
                      return h('div', { key: `se-${idx}`, style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)' } },
                        added.length > 0
                          ? h('div', { style: S.row },
                            ...added.map((sc, sIdx) => h('code', { key: `se-${idx}-${sIdx}`, style: S.codeChip }, `+ ${sc}`)))
                          : null,
                        (exp.reason || exp.at)
                          ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } },
                            [exp.reason ? String(exp.reason) : null, exp.at ? String(exp.at) : null].filter(Boolean).join(' · '))
                          : null)
                    }))
                  : null)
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
                  : null,
                salvageInfo
                  ? h('div', {
                    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                    'data-mission-drawer-salvageable': salvageInfo.isCleanSalvage ? 'clean' : 'partial',
                  },
                    h('span', { style: S.label }, t('drawer.salvageableHeading')),
                    h('div', { style: S.row },
                      h('span', {
                        style: salvageInfo.isCleanSalvage ? { ...S.pill, ...S.pillSuccess } : { ...S.pill, ...S.pillWarn },
                      }, salvageInfo.isCleanSalvage ? t('drawer.salvageableReady') : t('drawer.salvageablePartial')),
                      salvageInfo.headSha
                        ? h('code', { style: S.codeChip }, `${t('drawer.gitCommit')}: ${shortCommit(salvageInfo.headSha)}`)
                        : null,
                      !salvageInfo.clean && salvageInfo.dirtyCount > 0
                        ? h('span', { style: { ...S.pill, ...S.pillWarn } }, t('drawer.salvageableDirty', { count: salvageInfo.dirtyCount }))
                        : null,
                      !salvageInfo.inScope
                        ? h('span', { style: { ...S.pill, ...S.pillError } }, t('drawer.salvageableOutOfScope'))
                        : null),
                    salvageInfo.changedFiles.length > 0
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                        h('span', { style: S.note }, t('drawer.salvageableChangedFiles')),
                        h('div', { style: S.row }, ...salvageInfo.changedFiles.map((file, idx) => h('code', { key: `sf-${idx}`, style: S.codeChip }, String(file)))))
                      : null)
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
                      a.required !== false ? h('span', { style: S.pill }, t('board.assertionRequired')) : null,
                      a.synthesized === true
                        ? h('span', {
                          style: { ...S.pill, ...S.pillWarn },
                          'data-mission-assertion-synthesized': a.id,
                        }, t('planView.assertionSynthesized'))
                        : null),
                    a.verifyHint ? h('p', { style: S.note }, `${t('board.assertionVerifyHint')}: ${a.verifyHint}`) : null,
                    a.evidence ? h('p', { style: S.note }, `${t('board.assertionEvidence')}: ${a.evidence}`) : null)))),
            runHistory.length > 0
              ? h('section', { style: S.section },
                h('p', { style: S.title }, t('drawer.runHistoryHeading', { count: runHistory.length })),
                h('ul', { style: S.taskList },
                  ...runHistory.slice().reverse().map((run, idx) => {
                    const retryBadge = warmRetryBadgeInfo(run.reusedWorktree, t)
                    return h('li', { key: `rh-${run.attempt ?? idx}-${idx}`, style: S.taskCard },
                      h('div', { style: S.row },
                        h('span', { style: S.pill }, t('drawer.attempt', { count: run.attempt ?? idx + 1 })),
                        run.workerName ? h('span', { style: S.pill }, `@${run.workerName}`) : null,
                        h('span', { style: taskStatusStyle(run.status) }, taskStatusLabel(run.status, t)),
                        retryBadge
                          ? h('span', {
                            style: retryBadge.style,
                            'data-mission-run-retry-mode': retryBadge.kind,
                          }, retryBadge.label)
                          : null,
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
                          : null))
                  })))
              : null)))
    }
