    return {
      inject: ['slots', 'configForms', 'remote', 'remote.commands', 'remote.session', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'commandUi', 'locale', 'resources'],
      apply(ctx) {
        const disposers = []
        disposers.push(injectStyles())

        const sessionsOf = () => readService(ctx, 'sessions')
        const resolveSessionIdOf = sessionId => (
          typeof sessionId === 'string' && sessionId.trim()
            ? sessionId.trim()
            : (readCurrentUiSessionId(ctx) || undefined)
        )
        const missionFaceOf = sessionId => {
          const sid = resolveSessionIdOf(sessionId)
          const sessions = sessionsOf()
          if (!sid || typeof sessions?.binding !== 'function') return null
          return sessions.binding(sid)?.session?.projections?.faceOf?.('mission') ?? null
        }

        // Optional i18n dictionary registration (`en` + `vi`).
        withOptionalService(ctx, disposers, 'locale', locale => {
          if (typeof locale?.register !== 'function') return null
          try {
            return locale.register(NS, { en: DICT_EN, vi: DICT_VI })
          } catch {
            return null
          }
        })

        // 1. Plugin row configuration slot (core settings form).
        addSlot(ctx, disposers, 'plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NS,
        }, props => props?.view === 'summary'
          ? h(Summary, { ctx, t: props?.t })
          : h(MissionForm, { ctx, form: props?.form, t: props?.t })))

        // 2. Conversation input dock (`order: 15`).
        addSlot(ctx, disposers, 'conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'mission-pilot',
          order: 15,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
            onRunCommand: line => executeMissionCommand(ctx, sessionId, line),
            onOpenBoard: () => {
              requestMissionBoardView(sessionId, 'board')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenPlan: () => {
              requestMissionBoardView(sessionId, 'plan')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenModels: () => {
              requestMissionBoardView(sessionId, 'models')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission models')
              }
              return { ok: true }
            },
            onOpenCockpit: () => {
              if (openMissionCockpit(ctx, translateFor(ctx, 'cockpit.viewTab'))) {
                return { ok: true }
              }
              requestMissionBoardView(sessionId, 'cockpit')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
          }),
        }, props => h(MissionDock, { ...props, ctx })))

        // 3. Right-sidebar Mission Board tab definition + body + title + header action.
        withOptionalService(ctx, disposers, 'sidebarRightTabs', sidebarRightTabs => {
          if (typeof sidebarRightTabs?.register !== 'function') return null
          try {
            return sidebarRightTabs.register({
              id: BOARD_TAB_ID,
              kind: BOARD_TAB_KIND,
              priority: 'extension',
              title: () => translateFor(ctx, 'board.title'),
              guide: [{
                id: 'board',
                order: 28,
                title: () => translateFor(ctx, 'board.guide.title'),
                description: () => translateFor(ctx, 'board.guide.description'),
              }],
            })
          } catch {
            return null
          }
        })

        // 3b. Read-only mission artifact resources + deep-link tab type.
        withOptionalService(ctx, disposers, 'resources', resources => {
          if (typeof resources?.register !== 'function') return null
          try {
            return resources.register({
              protocol: ARTIFACT_PROTOCOL,
              async *open(address, { signal } = {}) {
                const parsed = parseMissionArtifactAddress(address)
                if (!parsed) {
                  yield { ok: false, error: { message: translateFor(ctx, 'artifact.errorInvalid') } }
                  return
                }
                const res = await fetchMissionArtifact(parsed, { signal })
                if (!res.ok) {
                  yield { ok: false, error: { message: res.error?.message || '' } }
                  return
                }
                yield { ok: true, value: { ...res.value, address, kind: parsed.kind, sessionId: parsed.sessionId } }
              },
            })
          } catch {
            return null
          }
        })

        withOptionalService(ctx, disposers, 'sidebarRightTabs', sidebarRightTabs => {
          if (typeof sidebarRightTabs?.register !== 'function') return null
          try {
            return sidebarRightTabs.register({
              id: ARTIFACT_TAB_ID,
              kind: ARTIFACT_TAB_KIND,
              priority: 'extension',
              multiple: true,
              patterns: [`dsh-resource://${ARTIFACT_PROTOCOL}/**`],
              canOpen: address => {
                const parsed = parseMissionArtifactAddress(address)
                if (!parsed) return false
                const current = readService(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
                return current === undefined || current === parsed.sessionId
              },
              title: address => {
                const parsed = parseMissionArtifactAddress(address)
                return formatArtifactTabTitleText(parsed, (key, params) => translateFor(ctx, key, params))
              },
            })
          } catch {
            return null
          }
        })

        addSlot(ctx, disposers, 'sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: ARTIFACT_TAB_ID,
          locale: NS,
        }, props => h(MissionArtifactTab, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: ARTIFACT_TAB_ID,
          locale: NS,
        }, props => h(MissionArtifactTabTitle, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: BOARD_TAB_ID,
          locale: NS,
          inject: sessionId => {
            const sidOf = () => resolveSessionIdOf(sessionId)
            return {
              missionFace: missionFaceOf(sessionId),
              sessions: sessionsOf(),
              onRunCommand: line => executeMissionCommand(ctx, sidOf(), line),
              onOpenArtifact: (kind, name, tabInfo) => openMissionArtifact(ctx, sidOf(), kind, name, tabInfo),
              onOpenSubagent: (childId, tabInfo, mode) => openSubagentChat(ctx, sidOf(), childId, tabInfo, mode),
            }
          },
        }, props => h(MissionBoardTab, { ...props, ctx })))

        addSlot(ctx, disposers, 'sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: BOARD_TAB_ID,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
          }),
        }, props => h(MissionBoardTabTitle, { ...props, ctx })))

        addSlot(ctx, disposers, 'conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'mission-board',
          order: 25,
          locale: NS,
          inject: sessionId => ({
            missionFace: missionFaceOf(sessionId),
            sessions: sessionsOf(),
            onOpenBoard: () => {
              requestMissionBoardView(sessionId, 'board')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenPlan: () => {
              requestMissionBoardView(sessionId, 'plan')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
            onOpenModels: () => {
              requestMissionBoardView(sessionId, 'models')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission models')
              }
              return { ok: true }
            },
            onOpenCockpit: () => {
              if (openMissionCockpit(ctx, translateFor(ctx, 'cockpit.viewTab'))) {
                return { ok: true }
              }
              requestMissionBoardView(sessionId, 'cockpit')
              if (!openMissionBoard(ctx, sessionId)) {
                return executeMissionCommand(ctx, sessionId, '/mission board')
              }
              return { ok: true }
            },
          }),
        }, props => h(MissionHeaderAction, { ...props, ctx })))

        // 4. Left-sidebar session row leading indicator badge.
        addSlot(ctx, disposers, 'sidebar.session.row.leading', () => ctx.slots.register({
          name: 'sidebar.session.row.leading',
          id: 'mission-indicator',
          order: 15,
          locale: NS,
          inject: () => ({ sessions: sessionsOf() }),
        }, props => h(MissionSessionBadge, { ...props, ctx })))

        // 5. Render Plan Advisor / Critic / Validator `structured_output` outside "Completed in" fold.
        addSlot(ctx, disposers, 'conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'mission-structured-output',
          order: 20,
          locale: NS,
          inject: () => ({ sessions: sessionsOf() }),
        }, props => h(MissionStructuredOutputTail, { ...props, ctx })))

        // 6. Full-width Mission Control visual cockpit (`conversation.view`, order: 20).
        addSlot(ctx, disposers, 'conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: COCKPIT_VIEW_ID,
          order: 20,
          locale: NS,
          label: () => translateFor(ctx, 'cockpit.viewTab'),
          inject: sessionId => {
            const sidOf = () => resolveSessionIdOf(sessionId)
            return {
              missionFace: missionFaceOf(sessionId),
              sessions: sessionsOf(),
              onRunCommand: line => executeMissionCommand(ctx, sidOf(), line),
              onOpenArtifact: (kind, name, tabInfo) => openMissionArtifact(ctx, sidOf(), kind, name, tabInfo),
              onOpenSubagent: (childId, tabInfo, mode) => openSubagentChat(ctx, sidOf(), childId, tabInfo, mode),
              onOpenBoard: () => {
                requestMissionBoardView(sidOf(), 'board')
                if (!openMissionBoard(ctx, sidOf())) {
                  return executeMissionCommand(ctx, sidOf(), '/mission board')
                }
                return { ok: true }
              },
              onOpenModels: () => {
                requestMissionBoardView(sidOf(), 'models')
                if (!openMissionBoard(ctx, sidOf())) {
                  return executeMissionCommand(ctx, sidOf(), '/mission models')
                }
                return { ok: true }
              },
            }
          },
        }, props => h(MissionControlView, { ...props, ctx })))

        let disposed = false
        const disposeAll = () => {
          if (disposed) return
          disposed = true
          for (const dispose of [...disposers].reverse()) {
            try { dispose?.() } catch { /* late unload */ }
          }
          disposers.length = 0
        }

        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => disposeAll, 'mission-pilot: client disposers')
        }
        return disposeAll
      },
      __internals: {
        ENTRY,
        ROW_KEY,
        NS,
        BOARD_TAB_ID,
        BOARD_TAB_KIND,
        COCKPIT_VIEW_ID,
        COCKPIT_SUBVIEWS,
        ARTIFACT_TAB_ID,
        ARTIFACT_TAB_KIND,
        ARTIFACT_PROTOCOL,
        ARTIFACT_ROUTE,
        LIVE_ACTIVITY_ROUTE,
        WORKSPACE_CONFIG_ROUTE,
        ROUTE_POLICY_ROUTE,
        resolveMissionApiUrl,
        sanitizeWorkspaceId,
        useActiveSessionId,
        useActiveWorkspaceId,
        extractWorkspaceIdFromStores,
        missionArtifactAddress,
        parseMissionArtifactAddress,
        buildArtifactFetchBody,
        extractApiError,
        fetchMissionArtifact,
        openMissionArtifact,
        subagentChatAddress,
        openSubagentChat,
        formatArtifactText,
        formatArtifactTabTitleText,
        MissionArtifactTab,
        MissionArtifactTabTitle,
        FinalizedPlanView,
        buildClientPlanMarkdownFallback,
        ActiveAgentsStrip,
        agentStateStyle,
        agentStateDotColor,
        agentStateText,
        TaskDetailDrawer,
        fetchWorkspaceConfig,
        useWorkspaceConfig,
        EnvironmentAlertBanner,
        EnvironmentDoctorCard,
        MissionModelsPanel,
        useLiveActivity,
        shouldPollLiveActivity,
        useChildSessionUsage,
        mergeActiveJobs,
        ElapsedTime,
        formatCompactTokens,
        sumTokenUsage,
        blockedReasonText,
        formatPersonaBadge,
        formatRepoMirrorDir,
        requestMissionBoardView,
        consumeMissionBoardView,
        isReactComponent,
        taskStatusStyle,
        taskStatusLabel,
        blockReasonLabel,
        stallStateStyle,
        stallStateLabel,
        stallReasonLabel,
        resolveIdleMs,
        formatIdleAge,
        warmRetryBadgeInfo,
        sameModelWarningBadge,
        advisorVerdictStyle,
        criticVerdictStyle,
        advisoryStanceStyle,
        advisoryLensLabel,
        findingSeverityStyle,
        ledgerStatusStyle,
        taskSalvageInfo,
        resolveAdvisoryView,
        missionBlockedTasksCount,
        missionStalledCount,
        isAwaitingClarification,
        isProblemTask,
        filterMissionTasks,
        partitionKanbanTasks,
        computeTaskProgressSegments,
        computeMissionPhaseSteps,
        taskSecondaryText,
        resolveTaskDurationMs,
        validationMeta,
        DEFAULTS,
        MIN_WORKER_SOFT_WRAP_UP_LEAD_MS,
        MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
        TOOL_ISOLATION_MODES,
        CAPABILITY_CURATOR_MODES,
        REPO_MIRROR_MODES,
        FS_INSPECT_FALLBACK_MODES,
        PLANNING_DEPTH_MODES,
        ADVISOR_MODES,
        PLAN_CRITIC_MODES,
        ADVISOR_LENS_OPTIONS,
        ADVISOR_LENS_ALIASES,
        ADVISORY_OUTPUT_LENS_IDS,
        MAX_GATE_COMMANDS,
        MAX_GATE_COMMAND_CHARS,
        PROJECT_OVERRIDE_KEYS,
        GLOBAL_ADVANCED_INT_FIELDS,
        ROLES,
        MIN_ADVISOR_ROUNDS,
        MAX_ADVISOR_ROUNDS,
        MIN_PLAN_CRITIC_ROUNDS,
        MAX_PLAN_CRITIC_ROUNDS,
        MAX_PLANNING_MCP_GROUPS,
        S,
        FOCUS_CSS,
        DICT_EN,
        DICT_VI,
        toDraft,
        sameDraft,
        effectiveRoute,
        parsePlanningMcpGroupsDraft,
        parseAdvisorLensesDraft,
        parseGateCommandsDraft,
        operations,
        buildWorkspaceOverrides,
        validateDraftEfforts,
        computePoolAllocation,
        poolPreview,
        normalizePoolDraft,
        useCatalog,
        useRoutePolicy,
        PolicyBanner,
        TextareaField,
        RoleSection,
        MissionConfigFields,
        MissionForm,
        AdvisoryBlocksView,
        PlanningDiagnosticsPanel,
        FinalizedPlanView,
        TaskDetailDrawer,
        Summary,
        MissionDock,
        MissionBoardTab,
        MissionBoardTabTitle,
        FLOW_ZOOM_MIN,
        FLOW_ZOOM_MAX,
        clampFlowZoom,
        computeFlowFitScale,
        FlowViewport,
        buildMissionTopologyModel,
        MissionTopologyGraph,
        computeTaskDagLayout,
        MissionDagGraph,
        buildMissionTimelineLanes,
        MissionGanttTimeline,
        buildAssertionMatrixModel,
        buildBlockerConvergenceSeries,
        buildExecutiveKpiModel,
        MissionExecutiveHud,
        MissionQualityPanel,
        MissionControlView,
        openMissionCockpit,
        normalizeCockpitSubview,
        MissionHeaderAction,
        MissionSessionBadge,
        MissionStructuredOutputTail,
        extractStructuredOutputFromToolBlocks,
        extractTurnStructuredOutput,
        classifyMissionStructuredOutput,
        openMissionBoard,
        executeMissionCommand,
        resolveRemoteCommands,
        buildCommandOptions,
        createLocalTranslator,
        translateFor,
      },
    }
