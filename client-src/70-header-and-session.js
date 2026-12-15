    function MissionHeaderAction({ ctx, sessionId, useProjection, missionFace, sessions, onOpenBoard, onOpenModels, t: propT }) {
      const t = useMissionT(ctx, propT)
      const mission = useMissionProjection({ useProjection, missionFace, sessions, sessionId })
      if (!mission) return null
      const { done, total } = missionTaskStats(mission)
      const phase = missionPhaseText(mission, t)
      const handleClick = () => {
        if (typeof onOpenBoard === 'function') {
          requestMissionBoardView(sessionId, 'board')
          onOpenBoard()
          return
        }
        requestMissionBoardView(sessionId, 'board')
        if (!openMissionBoard(ctx, sessionId)) {
          void executeMissionCommand(ctx, sessionId, '/mission board')
        }
      }
      const handleModelsClick = () => {
        if (typeof onOpenModels === 'function') {
          onOpenModels()
          return
        }
        requestMissionBoardView(sessionId, 'models')
        if (!openMissionBoard(ctx, sessionId)) {
          void executeMissionCommand(ctx, sessionId, '/mission models')
        }
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.headerBtn,
          'data-mission-header-action': '',
          'aria-label': t('board.headerAria', { phase }),
          title: mission.title || mission.objective || phase,
          onClick: handleClick,
        },
          h('span', { style: { ...S.dot, background: statusDotColor(mission) }, 'aria-hidden': true }),
          h('span', null, t('board.headerLabel', { done, total }))),
        h('button', {
          type: 'button',
          className: 'mp-control',
          style: S.headerBtn,
          'data-mission-header-models': '',
          'aria-label': t('dock.modelsAria'),
          title: t('dock.modelsAria'),
          onClick: handleModelsClick,
        }, '⚙'))
    }

    function extractSummaryMission(sessionsSnapshot, sessionId) {
      if (!sessionsSnapshot || !sessionId) return undefined
      const fromEntry = sessionsSnapshot.byId?.[sessionId]?.projectionValues?.mission
      if (fromEntry !== undefined) return fromEntry
      return sessionsSnapshot.projectionsBySession?.[sessionId]?.values?.mission
    }

    function MissionSessionBadge({ ctx, sessionId, sessions, missionFace, useSessions, t: propT }) {
      const t = useMissionT(ctx, propT)
      const fromBinding = useMissionProjection({ useProjection: null, missionFace, sessions, sessionId })
      const fromUseSessions = typeof useSessions === 'function'
        ? useSessions(state => extractSummaryMission(state, sessionId))
        : undefined
      const listStore = sessions?.list
        && typeof sessions.list.subscribe === 'function'
        && typeof sessions.list.getSnapshot === 'function'
        ? sessions.list
        : NOOP_STORE
      const listSnapshot = React.useSyncExternalStore(
        React.useCallback(cb => listStore.subscribe(cb), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
        React.useCallback(() => listStore.getSnapshot(), [listStore]),
      )
      const fromList = extractSummaryMission(listSnapshot, sessionId)
      const mission = fromBinding !== undefined
        ? fromBinding
        : fromUseSessions !== undefined
          ? fromUseSessions
          : fromList
      if (!mission || mission.phase === 'completed') return null
      const phase = missionPhaseText(mission, t)
      const label = mission.paused ? t('badge.paused', { phase }) : t('badge.active', { phase })
      return h('span', {
        style: S.sessionMark,
        'data-mission-session-badge': mission.paused ? 'paused' : 'active',
        title: label,
        onClick: event => { event?.stopPropagation?.() },
      },
        h('span', { style: { ...S.dot, background: statusDotColor(mission) }, 'aria-hidden': true }),
        h('span', { className: 'mp-sr-only' }, label))
    }

    function buildCommandOptions(ctx) {
      const t = (key, params) => translateFor(ctx, key, params)
      const inspectGroup = { name: 'inspect', label: t('cmd.group.inspect') }
      const controlGroup = { name: 'control', label: t('cmd.group.control') }
      const dangerGroup = { name: 'danger', label: t('cmd.group.danger') }
      return [
        { id: 'status', label: t('cmd.status.label'), detail: t('cmd.status.detail'), group: inspectGroup },
        { id: 'models', label: t('cmd.models.label'), detail: t('cmd.models.detail'), group: inspectGroup },
        { id: 'doctor', label: t('cmd.doctor.label'), detail: t('cmd.doctor.detail'), group: inspectGroup },
        { id: 'board', label: t('cmd.board.label'), detail: t('cmd.board.detail'), group: inspectGroup },
        { id: 'history', label: t('cmd.history.label'), detail: t('cmd.history.detail'), group: inspectGroup },
        { id: 'worktrees', label: t('cmd.worktrees.label'), detail: t('cmd.worktrees.detail'), group: inspectGroup },
        { id: 'advise', label: t('cmd.advise.label'), detail: t('cmd.advise.detail'), group: inspectGroup },
        { id: 'pause', label: t('cmd.pause.label'), detail: t('cmd.pause.detail'), group: controlGroup },
        { id: 'resume', label: t('cmd.resume.label'), detail: t('cmd.resume.detail'), group: controlGroup },
        { id: 'rescue', label: t('cmd.rescue.label'), detail: t('cmd.rescue.detail'), group: controlGroup },
        {
          id: 'clear',
          label: t('cmd.clear.label'),
          detail: t('cmd.clear.detail'),
          group: dangerGroup,
          confirmation: {
            title: t('cmd.clear.confirmTitle'),
            description: t('cmd.clear.confirmDesc'),
            acknowledgeLabel: t('cmd.clear.ack'),
            cancelLabel: t('cmd.clear.cancel'),
            confirmLabel: t('cmd.clear.confirm'),
          },
        },
      ]
    }

    function addSlot(ctx, disposers, slotName, registerFn) {
      if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function') return
      let innerDispose = null
      const outerDispose = ctx.slots.inject(slotName, () => {
        innerDispose = registerFn()
        return innerDispose
      })
      disposers.push(() => {
        if (typeof outerDispose === 'function') {
          try { outerDispose() } catch { /* late unload */ }
          return
        }
        if (typeof innerDispose === 'function') {
          try { innerDispose() } catch { /* late unload */ }
        }
      })
    }

    function withOptionalService(ctx, disposers, serviceName, setup) {
      const registerCleanup = cleanup => {
        if (typeof cleanup === 'function') disposers.push(cleanup)
      }
      if (typeof ctx?.inject === 'function') {
        const fork = ctx.inject([serviceName], scope => {
          const svc = scope?.[serviceName] ?? scope?.get?.(serviceName)
          if (!svc) return
          const cleanup = setup(svc, scope)
          if (typeof cleanup === 'function') {
            if (typeof scope.effect === 'function') scope.effect(() => cleanup)
            else registerCleanup(cleanup)
          }
        })
        if (typeof fork?.dispose === 'function') {
          disposers.push(() => { try { fork.dispose() } catch { /* late unload */ } })
        }
        return
      }
      const svc = ctx?.[serviceName] ?? ctx?.get?.(serviceName)
      if (svc) registerCleanup(setup(svc, ctx))
    }
