    const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

    /**
     * Validate a DSH WorkspaceId (UUID / opaque identifier).
     * Rejects filesystem paths (POSIX/Windows slashes, drive colons, dots, whitespace)
     * so the client NEVER sends a host path over the wire.
     */
    function sanitizeWorkspaceId(raw) {
      if (typeof raw !== 'string') return null
      const trimmed = raw.trim()
      if (!trimmed || !WORKSPACE_ID_RE.test(trimmed)) return null
      return trimmed
    }

    function readCurrentUiSessionId(ctx) {
      const uiSession = readService(ctx, 'uiSession')
      const raw = uiSession?.adapter?.current?.getSnapshot?.()?.key
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null
    }

    function useActiveSessionId(ctx, propSessionId) {
      const normalizedProp = typeof propSessionId === 'string' && propSessionId.trim()
        ? propSessionId.trim()
        : null
      const currentStore = readService(ctx, 'uiSession')?.adapter?.current
      const subscribe = React.useCallback(listener => {
        if (typeof currentStore?.subscribe === 'function') {
          try {
            const unsub = currentStore.subscribe(listener)
            if (typeof unsub === 'function') return unsub
          } catch { /* ignore */ }
        }
        return () => {}
      }, [currentStore])
      const getSnapshot = React.useCallback(() => {
        if (normalizedProp) return normalizedProp
        const raw = typeof currentStore?.getSnapshot === 'function'
          ? currentStore.getSnapshot()?.key
          : undefined
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null
      }, [normalizedProp, currentStore])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    function extractWorkspaceIdFromStores(ctx, sessionId) {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      if (!ctx || !sid) return null

      const workspacesSvc = readService(ctx, 'workspaces')
      const uiWorkspaceSvc = readService(ctx, 'uiWorkspace')
      const sessionsSvc = readService(ctx, 'sessions')

      const readSnapshotSafe = store => {
        if (typeof store?.getSnapshot !== 'function') return null
        try { return store.getSnapshot() } catch { return null }
      }

      const wsItems = [
        readSnapshotSafe(workspacesSvc?.list)?.items,
        readSnapshotSafe(uiWorkspaceSvc?.workspaces?.list)?.items,
        readSnapshotSafe(uiWorkspaceSvc?.list)?.items,
      ].find(arr => Array.isArray(arr) && arr.length > 0) || null

      // 1. Authoritative DSH WorkspaceView membership (`workspaces.list.getSnapshot().items`).
      if (wsItems) {
        for (const item of wsItems) {
          if (item && Array.isArray(item.sessionIds) && item.sessionIds.includes(sid)) {
            const valid = sanitizeWorkspaceId(item.workspaceId ?? item.id)
            if (valid) return valid
          }
        }
      }

      // 2. Session entry direct workspaceId or matching `cwd` against known WorkspaceView.path
      //    (strictly returning the workspace UUID, NEVER the path itself).
      const sessionsSnap = readSnapshotSafe(sessionsSvc?.list)
      const sessionEntry = sessionsSnap?.byId?.[sid]
      if (sessionEntry && typeof sessionEntry === 'object') {
        const direct = sanitizeWorkspaceId(sessionEntry.workspaceId ?? sessionEntry.header?.workspaceId)
        if (direct) return direct
        if (wsItems && typeof sessionEntry.cwd === 'string' && sessionEntry.cwd.trim()) {
          for (const item of wsItems) {
            if (item && typeof item.path === 'string' && item.path === sessionEntry.cwd) {
              const matched = sanitizeWorkspaceId(item.workspaceId ?? item.id)
              if (matched) return matched
            }
          }
        }
      }

      // 3. Active session binding if it exposes a workspaceId.
      if (typeof sessionsSvc?.binding === 'function') {
        try {
          const binding = sessionsSvc.binding(sid)
          const fromBinding = sanitizeWorkspaceId(binding?.workspaceId ?? binding?.session?.workspaceId)
          if (fromBinding) return fromBinding
        } catch { /* ignore */ }
      }

      // 4. Optional `uiWorkspace` selection / helper lookup (only when scoped to this session).
      if (uiWorkspaceSvc) {
        if (typeof uiWorkspaceSvc.workspaceIdForSession === 'function') {
          try {
            const found = sanitizeWorkspaceId(uiWorkspaceSvc.workspaceIdForSession(sid))
            if (found) return found
          } catch { /* ignore */ }
        }
        for (const store of [uiWorkspaceSvc.selection, uiWorkspaceSvc.current, uiWorkspaceSvc]) {
          const snap = readSnapshotSafe(store)
          if (!snap || typeof snap !== 'object') continue
          if (snap.sessionId && snap.sessionId !== sid) continue
          const found = sanitizeWorkspaceId(snap.workspaceId)
          if (found) return found
        }
      }

      return null
    }

    function useActiveWorkspaceId(ctx, sessionId) {
      const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      const workspacesSvc = readService(ctx, 'workspaces')
      const sessionsSvc = readService(ctx, 'sessions')
      const uiWorkspaceSvc = readService(ctx, 'uiWorkspace')

      const subscribe = React.useCallback(listener => {
        const unsubs = []
        const add = store => {
          if (typeof store?.subscribe === 'function') {
            try {
              const unsub = store.subscribe(listener)
              if (typeof unsub === 'function') unsubs.push(unsub)
            } catch { /* ignore */ }
          }
        }
        add(workspacesSvc?.list)
        add(sessionsSvc?.list)
        add(uiWorkspaceSvc?.selection)
        add(uiWorkspaceSvc?.current)
        add(uiWorkspaceSvc?.list)
        add(uiWorkspaceSvc?.workspaces?.list)
        return () => {
          for (const unsub of unsubs) {
            try { unsub() } catch { /* ignore */ }
          }
        }
      }, [workspacesSvc, sessionsSvc, uiWorkspaceSvc])

      const getSnapshot = React.useCallback(() => {
        if (!sid) return null
        return extractWorkspaceIdFromStores(ctx, sid)
      }, [ctx, sid])

      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    async function fetchWorkspaceConfig(payload, { signal } = {}) {
      if (!payload || typeof payload !== 'object' || !payload.sessionId || typeof fetch !== 'function') {
        return {
          ok: false,
          unavailable: true,
          error: { code: 'mission-workspace-config/client-unavailable', message: 'workspace config unavailable' },
        }
      }
      const sanitizedWorkspaceId = sanitizeWorkspaceId(payload.workspaceId)
      const wirePayload = { ...payload }
      if (sanitizedWorkspaceId) {
        wirePayload.workspaceId = sanitizedWorkspaceId
      } else {
        delete wirePayload.workspaceId
      }
      try {
        const response = await fetch(resolveMissionApiUrl(WORKSPACE_CONFIG_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(wirePayload),
        })
        let result = null
        try {
          result = await response.json()
        } catch {
          result = null
        }
        const isRouteMissingStatus = response.status === 404 || response.status === 405 || response.status === 501
        if (!result || typeof result !== 'object') {
          return {
            ok: false,
            unavailable: isRouteMissingStatus,
            status: response.status,
            error: { code: null, message: String(response.status || 'invalid response') },
          }
        }
        const errorCode = typeof result?.error?.code === 'string' && result.error.code.trim()
          ? result.error.code.trim()
          : null
        const isMissionWorkspaceError = Boolean(errorCode && errorCode.startsWith('mission-workspace-config/'))
        if (!response.ok || !result.ok) {
          return {
            ok: false,
            unavailable: isRouteMissingStatus && !isMissionWorkspaceError,
            status: response.status,
            error: {
              code: errorCode,
              message: extractApiError(result, response.status),
            },
          }
        }
        const data = (result.value && typeof result.value === 'object'
          && !('effectiveConfig' in result)
          && !('globalConfig' in result)
          && !('environment' in result))
          ? result.value
          : result
        const hasContractFields = Boolean(data && typeof data === 'object' && (
          'effectiveConfig' in data
          || 'globalConfig' in data
          || 'environment' in data
          || typeof data.workspaceRoot === 'string'
        ))
        if (!hasContractFields) {
          return {
            ok: false,
            unavailable: true,
            status: response.status,
            error: { code: null, message: 'workspace config unavailable' },
          }
        }
        return { ok: true, data }
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') {
          return { ok: false, aborted: true, error: { code: null, message: 'aborted' } }
        }
        return { ok: false, unavailable: true, error: { code: null, message: error?.message || String(error) } }
      }
    }

    function useWorkspaceConfig(sessionId, workspaceIdOrOpts = null) {
      const normalizedWorkspaceId = sanitizeWorkspaceId(
        typeof workspaceIdOrOpts === 'string' ? workspaceIdOrOpts : workspaceIdOrOpts?.workspaceId,
      )
      const [state, setState] = React.useState(() => ({
        status: sessionId && typeof fetch === 'function' ? 'loading' : 'unavailable',
        data: null,
        error: null,
        errorCode: null,
        doctorError: null,
        busyAction: null,
      }))
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)
      const activeSessionRef = React.useRef(sessionId)
      const activeWorkspaceRef = React.useRef(normalizedWorkspaceId)
      const lastFetchedWorkspaceRef = React.useRef(null)
      const controllersRef = React.useRef(new Set())
      activeSessionRef.current = sessionId
      activeWorkspaceRef.current = normalizedWorkspaceId

      const abortAll = React.useCallback(() => {
        for (const controller of [...controllersRef.current]) {
          try { controller?.abort?.() } catch { /* ignore */ }
        }
        controllersRef.current.clear()
      }, [])

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          abortAll()
        }
      }, [abortAll])

      const request = React.useCallback(async (action, extra = {}) => {
        const targetSession = sessionId
        if (!targetSession || typeof fetch !== 'function') {
          if (mountedRef.current && activeSessionRef.current === targetSession) {
            setState({ status: 'unavailable', data: null, error: null, errorCode: null, doctorError: null, busyAction: null })
          }
          return { ok: false, unavailable: true, error: { code: null, message: 'workspace config unavailable' } }
        }
        const targetWorkspace = sanitizeWorkspaceId(extra?.workspaceId) || activeWorkspaceRef.current
        if (action === 'get') lastFetchedWorkspaceRef.current = targetWorkspace
        const reqId = ++reqIdRef.current
        if (action === 'get') abortAll()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) controllersRef.current.add(controller)
        setState(current => {
          const sameSessionData = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
            ? current.data
            : null
          return {
            ...current,
            status: sameSessionData ? current.status : 'loading',
            data: sameSessionData,
            error: action === 'doctor' ? current.error : null,
            errorCode: action === 'doctor' ? current.errorCode : null,
            doctorError: action === 'doctor' ? null : current.doctorError,
            busyAction: action,
          }
        })
        const { workspaceId: _ignoredExtraWs, ...restExtra } = extra && typeof extra === 'object' ? extra : {}
        const payload = {
          action,
          sessionId: targetSession,
          ...(targetWorkspace ? { workspaceId: targetWorkspace } : {}),
          ...restExtra,
        }
        const res = await fetchWorkspaceConfig(payload, { signal: controller?.signal })
        if (controller) controllersRef.current.delete(controller)
        if (!mountedRef.current || res.aborted || activeSessionRef.current !== targetSession) return res
        if (reqIdRef.current !== reqId) return res
        if (res.ok) {
          setState(current => {
            const prevSame = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
              ? current.data
              : null
            const rawMerged = action === 'doctor' && prevSame && !res.data.effectiveConfig
              ? { ...prevSame, ...res.data }
              : res.data
            const merged = { ...rawMerged, sessionId: rawMerged.sessionId || targetSession }
            return {
              status: 'ready',
              data: merged,
              error: action === 'doctor' ? current.error : null,
              errorCode: action === 'doctor' ? current.errorCode : null,
              doctorError: action === 'doctor' ? null : current.doctorError,
              busyAction: null,
            }
          })
          return res
        }
        if (res.unavailable && action === 'get') {
          setState({
            status: 'unavailable',
            data: null,
            error: null,
            errorCode: res.error?.code || null,
            doctorError: null,
            busyAction: null,
          })
          return res
        }
        setState(current => {
          const prevSame = current.data && (!current.data.sessionId || current.data.sessionId === targetSession)
            ? current.data
            : null
          const errMsg = res.error?.message || 'error'
          const errCode = res.error?.code || null
          if (action === 'doctor') {
            return {
              ...current,
              status: prevSame ? 'ready' : (res.unavailable ? 'unavailable' : 'error'),
              data: prevSame,
              doctorError: errMsg,
              busyAction: null,
            }
          }
          return {
            ...current,
            status: prevSame ? 'ready' : (res.unavailable ? 'unavailable' : 'error'),
            data: prevSame,
            error: errMsg,
            errorCode: errCode,
            busyAction: null,
          }
        })
        return res
      }, [sessionId, abortAll])

      React.useEffect(() => {
        abortAll()
        reqIdRef.current += 1
        lastFetchedWorkspaceRef.current = null
        if (!sessionId || typeof fetch !== 'function') {
          setState({ status: 'unavailable', data: null, error: null, errorCode: null, doctorError: null, busyAction: null })
          return
        }
        setState({ status: 'loading', data: null, error: null, errorCode: null, doctorError: null, busyAction: 'get' })
        void request('get')
      }, [sessionId, request, abortAll])

      // If `workspaceId` resolves before or after an initial workspace-less probe settles to
      // error/unavailable (e.g. blank session whose workspace list finished hydrating while
      // the first GET was in-flight or after it failed), automatically re-probe once per workspaceId.
      React.useEffect(() => {
        if (!sessionId || !normalizedWorkspaceId) return
        if (lastFetchedWorkspaceRef.current === normalizedWorkspaceId) return
        if (state.status === 'error' || state.status === 'unavailable') {
          void request('get')
        }
      }, [sessionId, normalizedWorkspaceId, state.status, request])

      const refresh = React.useCallback(() => request('get'), [request])
      const saveOverrides = React.useCallback(overrides => request('set', { overrides }), [request])
      const resetOverrides = React.useCallback(() => request('reset'), [request])
      const runDoctor = React.useCallback((force = true) => request('doctor', { force: Boolean(force) }), [request])

      return {
        ...state,
        refresh,
        saveOverrides,
        resetOverrides,
        runDoctor,
      }
    }

    function doctorStatusIcon(status) {
      if (status === 'ok') return '✅'
      if (status === 'warn') return '⚠️'
      return '❌'
    }

    function doctorStatusPillStyle(status) {
      if (status === 'ok') return { ...S.pill, ...S.pillSuccess }
      if (status === 'warn') return { ...S.pill, ...S.pillWarn }
      return { ...S.pill, ...S.pillError }
    }

    function doctorGitStatePillStyle(gitState) {
      if (gitState === 'ready') return { ...S.pill, ...S.pillSuccess }
      if (gitState === 'no_git_binary') return { ...S.pill, ...S.pillError }
      return { ...S.pill, ...S.pillWarn }
    }

    function EnvironmentAlertBanner({ environment, onOpenModels, onDismiss, t }) {
      if (!environment || typeof environment !== 'object') return null
      if (environment.overall !== 'error' && environment.overall !== 'warn') return null
      const isError = environment.overall === 'error'
      const checks = Array.isArray(environment.checks) ? environment.checks : []
      const flagged = checks
        .filter(c => c && (c.status === 'error' || c.status === 'warn'))
        .map(c => c.label || c.id)
        .filter(Boolean)
      const headline = isError ? t('doctor.bannerError') : t('doctor.bannerWarn')

      return h('div', {
        style: isError ? S.envAlertError : S.envAlertWarn,
        role: 'alert',
        'data-mission-env-alert': environment.overall,
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 180px', minWidth: 0 } },
          h('span', { style: { fontWeight: 500, overflowWrap: 'anywhere' } }, `${doctorStatusIcon(environment.overall)} ${headline}`),
          flagged.length > 0
            ? h('span', { style: { fontSize: '11px', opacity: 0.9, overflowWrap: 'anywhere' } }, flagged.join(' · '))
            : null),
        h('div', { style: S.row },
          typeof onOpenModels === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-env-alert-open': '',
              onClick: onOpenModels,
            }, t('doctor.bannerAction'))
            : null,
          typeof onDismiss === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.dockToggle,
              'data-mission-env-alert-dismiss': '',
              'aria-label': t('doctor.bannerDismiss'),
              title: t('doctor.bannerDismiss'),
              onClick: onDismiss,
            }, '×')
            : null))
    }

    function EnvironmentDoctorCard({ environment, busy = false, error = null, onRecheck, localeId = 'en', t }) {
      const [copiedKey, setCopiedKey] = React.useState(null)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      if (!environment || typeof environment !== 'object') return null

      const overall = environment.overall === 'ok' || environment.overall === 'warn' || environment.overall === 'error'
        ? environment.overall
        : 'warn'
      const checks = Array.isArray(environment.checks) ? environment.checks.filter(c => c && typeof c === 'object') : []
      const platformText = environment.platform
        ? `${environment.platform}${environment.arch ? `/${environment.arch}` : ''}`
        : null
      const checkedAtText = formatDateTime(environment.checkedAt, localeId)
      const fsActive = typeof environment.fsFallbackActive === 'boolean'
        ? environment.fsFallbackActive
        : environment.needsFsFallback === true

      const handleCopyHint = async (key, hintText) => {
        if (!hintText) return
        const ok = await copyToClipboard(hintText)
        if (!mountedRef.current) return
        setCopiedKey({ key, status: ok ? 'ok' : 'fail' })
        if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        if (setTimer) {
          copyTimerRef.current = setTimer(() => {
            copyTimerRef.current = null
            if (mountedRef.current) setCopiedKey(null)
          }, 2000)
        }
      }

      return h('section', { style: S.section, 'data-mission-env-doctor': overall },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.row },
            h('p', { style: S.title }, t('doctor.title')),
            h('span', { style: doctorStatusPillStyle(overall), 'data-mission-doctor-overall': overall },
              `${doctorStatusIcon(overall)} ${t(`doctor.overall.${overall}`)}`)),
          typeof onRecheck === 'function'
            ? h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: busy,
              'data-mission-doctor-recheck': '',
              onClick: onRecheck,
            }, busy ? t('doctor.rechecking') : t('doctor.recheck'))
            : null),
        h('div', { style: S.row },
          platformText
            ? h('span', { style: S.pill, 'data-mission-doctor-platform': platformText }, platformText)
            : null,
          environment.gitState
            ? h('span', {
              style: doctorGitStatePillStyle(environment.gitState),
              'data-mission-doctor-git-state': environment.gitState,
            }, t('doctor.gitState', { state: environment.gitState }))
            : null,
          'shellTool' in environment
            ? h('span', {
              style: environment.shellTool ? S.pill : { ...S.pill, ...S.pillWarn },
              'data-mission-doctor-shell': environment.shellTool || 'none',
            }, t('doctor.shellTool', { tool: environment.shellTool || t('doctor.shellNone') }))
            : null,
          h('span', {
            style: fsActive ? { ...S.pill, ...S.pillActive } : S.pill,
            'data-mission-doctor-fs-fallback': fsActive ? 'active' : 'standby',
          }, fsActive ? t('doctor.fsFallbackActive') : t('doctor.fsFallbackStandby')),
          checkedAtText
            ? h('span', { style: S.note }, t('doctor.checkedAt', { time: checkedAtText }))
            : null),
        error ? h('p', { style: S.error, role: 'alert', 'data-mission-doctor-error': '' }, String(error)) : null,
        checks.length === 0
          ? h('p', { style: S.note }, t('doctor.noChecks'))
          : h('ul', { style: S.taskList, 'data-mission-doctor-checks': '' },
            ...checks.map((check, idx) => {
              const checkKey = check.id || String(idx)
              const checkStatus = check.status === 'ok' || check.status === 'warn' || check.status === 'error'
                ? check.status
                : 'warn'
              const hint = typeof check.installHint === 'string' && check.installHint.trim()
                ? check.installHint.trim()
                : null
              const copyState = copiedKey && copiedKey.key === checkKey ? copiedKey.status : null
              return h('li', {
                key: checkKey,
                style: S.taskCard,
                'data-mission-doctor-check': checkKey,
                'data-status': checkStatus,
              },
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('strong', { style: { fontSize: '12px' } }, `${doctorStatusIcon(checkStatus)} ${check.label || checkKey}`),
                  h('span', { style: doctorStatusPillStyle(checkStatus) }, checkStatus)),
                check.detail
                  ? h('p', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(check.detail))
                  : null,
                hint
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '2px' } },
                    h('code', { style: S.codeChip, 'data-mission-doctor-hint': checkKey }, hint),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.buttonCompact,
                      'data-mission-doctor-copy': checkKey,
                      'aria-label': `${t('artifact.copy')} ${check.label || checkKey}`,
                      onClick: () => { void handleCopyHint(checkKey, hint) },
                    }, copyState === 'ok' ? t('artifact.copied') : copyState === 'fail' ? t('artifact.copyFailed') : t('artifact.copy')))
                  : null)
            })))
    }

    function MissionModelsPanel({ ctx, sessionId: propSessionId, mission = null, form: propForm, workspaceState = null, t: propT }) {
      const t = useMissionT(ctx, propT)
      const sessionId = useActiveSessionId(ctx, propSessionId)
      const workspaceId = useActiveWorkspaceId(ctx, sessionId)
      const catalog = useCatalog(ctx)
      const policy = useRoutePolicy(ctx)
      const internalWs = useWorkspaceConfig(workspaceState ? null : sessionId, workspaceState ? null : workspaceId)
      const ws = workspaceState ?? internalWs
      const advancedPanelId = usePanelId('mp-ws-advanced-panel', sessionId)

      const [scope, setScope] = React.useState('project')
      const [draftState, setDraftState] = React.useState(() => ({ sessionId: null, draft: null, baseDraft: null }))
      const [notice, setNotice] = React.useState(null)
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [confirmWithoutCatalog, setConfirmWithoutCatalog] = React.useState(false)

      const draftStateRef = React.useRef(draftState)
      draftStateRef.current = draftState

      // Ignore any stale workspace payload belonging to a different sessionId.
      const sessionData = ws.data && (!ws.data.sessionId || ws.data.sessionId === sessionId)
        ? ws.data
        : null

      // Reset transient form state when switching sessions.
      React.useEffect(() => {
        draftStateRef.current = { sessionId: null, draft: null, baseDraft: null }
        setDraftState({ sessionId: null, draft: null, baseDraft: null })
        setNotice(null)
        setConfirmWithoutCatalog(false)
      }, [sessionId])

      // Hydrate project draft from current session's effectiveConfig when clean or first loaded.
      const effectiveConfigJson = sessionData?.effectiveConfig ? JSON.stringify(sessionData.effectiveConfig) : null
      React.useEffect(() => {
        if (!sessionData?.effectiveConfig) return
        const serverDraft = toDraft(sessionData.effectiveConfig)
        const cur = draftStateRef.current
        const sameSess = cur.sessionId === sessionId
        const isClean = !sameSess
          || cur.draft === null
          || cur.baseDraft === null
          || sameDraft(cur.draft, cur.baseDraft)
        if (isClean) {
          const next = { sessionId, draft: serverDraft, baseDraft: serverDraft }
          draftStateRef.current = next
          setDraftState(next)
          setConfirmWithoutCatalog(false)
        }
      }, [effectiveConfigJson, sessionId, Boolean(sessionData)])

      React.useEffect(() => {
        if (catalog.status === 'ready') setConfirmWithoutCatalog(false)
      }, [catalog.status])

      const draft = draftState.sessionId === sessionId ? draftState.draft : null
      const baseDraft = draftState.sessionId === sessionId ? draftState.baseDraft : null
      const projectUnavailable = ws.status === 'unavailable'
      const effectiveScope = projectUnavailable ? 'global' : scope
      const workspaceName = typeof sessionData?.workspaceName === 'string' && sessionData.workspaceName.trim()
        ? sessionData.workspaceName.trim()
        : null
      const projectTabLabel = workspaceName
        ? t('models.scopeProject', { name: workspaceName })
        : t('models.scopeProjectGeneric')
      const environment = sessionData?.environment && typeof sessionData.environment === 'object'
        ? sessionData.environment
        : null
      const envAlertFirst = Boolean(environment && (environment.overall === 'error' || environment.overall === 'warn'))
      const doctorBusy = ws.busyAction === 'doctor'
      const projectBusy = ws.busyAction === 'set' || ws.busyAction === 'reset'
      const localeId = activeLocaleOf(ctx)

      const globalDraft = React.useMemo(
        () => toDraft(sessionData?.globalConfig ?? {}),
        [sessionData?.globalConfig],
      )

      const dirty = Boolean(draft && baseDraft && !sameDraft(draft, baseDraft))
      const readonly = projectBusy

      const stageEdit = updater => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraftState(cur => {
          if (cur.sessionId !== sessionId || !cur.draft) return cur
          return { ...cur, draft: updater(cur.draft) }
        })
      }

      const handleSaveProject = async () => {
        if (!draft) return
        setNotice(null)
        if (catalog.status === 'loading') {
          setNotice({ kind: 'error', text: t('notice.catalogLoading') })
          return
        }
        if (catalog.status === 'error' && !confirmWithoutCatalog) {
          setConfirmWithoutCatalog(true)
          setNotice({ kind: 'warn', text: t('notice.catalogErrorConfirm') })
          return
        }
        if (catalog.status === 'ready') {
          const effortError = validateDraftEfforts(draft, catalog.groups, t)
          if (effortError) {
            setNotice({ kind: 'error', text: effortError })
            return
          }
        }
        let overrides
        try {
          overrides = buildWorkspaceOverrides(draft, globalDraft, t)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return
        }
        setConfirmWithoutCatalog(false)
        const targetSession = sessionId
        const res = await ws.saveOverrides(overrides)
        if (res.ok) {
          if (res.data?.sessionId && res.data.sessionId !== targetSession) return
          const nextDraft = res.data?.effectiveConfig ? toDraft(res.data.effectiveConfig) : draft
          const next = { sessionId: targetSession, draft: nextDraft, baseDraft: nextDraft }
          draftStateRef.current = next
          setDraftState(next)
          setNotice({ kind: 'ok', text: t('models.savedProject') })
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: res.error?.message || 'Failed to save project config' })
        }
      }

      const handleResetLocal = () => {
        if (!baseDraft) return
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraftState({ sessionId, draft: baseDraft, baseDraft })
      }

      const handleResetToGlobal = async () => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        const targetSession = sessionId
        const res = await ws.resetOverrides()
        if (res.ok) {
          if (res.data?.sessionId && res.data.sessionId !== targetSession) return
          const nextDraft = res.data?.effectiveConfig
            ? toDraft(res.data.effectiveConfig)
            : toDraft(sessionData?.globalConfig ?? {})
          const next = { sessionId: targetSession, draft: nextDraft, baseDraft: nextDraft }
          draftStateRef.current = next
          setDraftState(next)
          setNotice({ kind: 'ok', text: t('models.resetProjectDone') })
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: res.error?.message || 'Failed to reset project config' })
        }
      }

      const handleRecheckDoctor = () => {
        void ws.runDoctor(true)
      }

      const doctorCard = environment
        ? h(EnvironmentDoctorCard, {
          environment,
          busy: doctorBusy,
          error: ws.doctorError || null,
          onRecheck: handleRecheckDoctor,
          localeId,
          t,
        })
        : null

      const renderProjectNotice = () => {
        if (!notice) return null
        return h('p', {
          style: notice.kind === 'ok' ? S.ok : notice.kind === 'warn' ? S.warnNotice : S.error,
          role: notice.kind === 'ok' ? 'status' : 'alert',
          'aria-live': notice.kind === 'ok' ? 'polite' : undefined,
          'data-mission-models-notice': notice.kind,
        }, notice.text)
      }

      const saveDisabled = readonly || !dirty || catalog.status === 'loading'
      const saveLabel = projectBusy
        ? t('actions.saving')
        : (catalog.status === 'error' && confirmWithoutCatalog ? t('actions.saveAnyway') : t('models.saveProject'))
      const hasWorkspaceProfile = sessionData?.hasWorkspaceProfile === true
      const activeMission = Boolean(mission && mission.phase !== 'completed')
      const updatedTimeText = formatDateTime(sessionData?.updatedAt, localeId)

      const renderEffectiveRouteStrip = currentDraft => {
        const leadText = formatRouteSummary(currentDraft.lead) || t('role.inherit.session')
        const poolList = Array.isArray(currentDraft.workerPool) ? currentDraft.workerPool : []
        const previewWorkers = Math.min(8, Math.max(1, parseStrictInt(currentDraft.maxWorkers) || DEFAULTS.maxWorkers))
        const workerText = poolList.length > 0
          ? poolPreview(currentDraft, previewWorkers, t)
          : (formatRouteSummary(effectiveRoute(currentDraft, 'worker')) || t('role.inherit.session'))
        const validatorText = formatRouteSummary(effectiveRoute(currentDraft, 'validator')) || t('role.inherit.session')
        const planCriticText = formatRouteSummary(effectiveRoute(currentDraft, 'planCritic')) || t('role.inherit.session')
        return h('div', { style: S.row, 'data-mission-models-effective-strip': '' },
          h('span', { style: S.pill }, `${t('planView.routingLead')}: ${leadText}`),
          h('span', { style: S.pill }, `${poolList.length > 0 ? t('planView.routingWorkerPool') : t('planView.routingWorker')}: ${workerText}`),
          h('span', { style: S.pill }, `${t('planView.routingValidator')}: ${validatorText} (${currentDraft.validatorMode})`),
          h('span', { style: S.pill }, `${t('planView.routingPlanCritic')}: ${planCriticText}`))
      }

      const projectErrorText = ws.errorCode === 'mission-workspace-config/no-workspace'
        ? t('models.errorNoWorkspace')
        : ws.errorCode === 'mission-workspace-config/session'
          ? t('models.errorSessionInactive')
          : (ws.error || t('form.unavailable'))

      return h('div', { style: S.boardInner, 'data-mission-models-panel': effectiveScope, 'aria-busy': projectBusy || doctorBusy },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', {
            style: S.segmented,
            role: 'tablist',
            'aria-label': t('models.scopeAria'),
            'data-mission-models-scope-tabs': '',
          },
            h('button', {
              type: 'button',
              role: 'tab',
              className: 'mp-control',
              'aria-selected': effectiveScope === 'project',
              'data-mission-models-scope': 'project',
              style: effectiveScope === 'project' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
              onClick: () => {
                const shouldRefresh = scope !== 'project' || projectUnavailable || ws.status === 'error'
                setScope('project')
                if (shouldRefresh) void ws.refresh()
              },
            }, projectTabLabel),
            h('button', {
              type: 'button',
              role: 'tab',
              className: 'mp-control',
              'aria-selected': effectiveScope === 'global',
              'data-mission-models-scope': 'global',
              style: effectiveScope === 'global' ? { ...S.segBtn, ...S.segBtnActive } : S.segBtn,
              onClick: () => setScope('global'),
            }, t('models.scopeGlobal')))),
        projectUnavailable
          ? h('div', { style: S.row, role: 'status', 'aria-live': 'polite', 'data-mission-models-fallback': '' },
            h('span', { style: S.note }, t('models.projectUnavailableFallback')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-models-retry': '',
              onClick: () => {
                setScope('project')
                void ws.refresh()
              },
            }, t('actions.retry')))
          : null,
        envAlertFirst ? doctorCard : null,
        effectiveScope === 'global'
          ? h('div', { 'data-mission-models-global': '' },
            h(MissionForm, { ctx, form: propForm, t, embedded: true }))
          : (ws.status === 'loading' && !draft
            ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('models.loading'))
            : ws.status === 'error' && !draft
              ? h('div', { style: S.wrapCompact, 'data-mission-models-error': ws.errorCode || 'error' },
                h('p', { style: S.error, role: 'alert' }, projectErrorText),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-models-retry': '',
                    onClick: () => { void ws.refresh() },
                  }, t('actions.retry')),
                  h('button', {
                    type: 'button',
                    className: 'mp-control',
                    style: S.buttonCompact,
                    'data-mission-models-open-global': '',
                    onClick: () => setScope('global'),
                  }, t('models.switchGlobal'))))
              : !draft
                ? h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.empty'))
                : h('div', { style: S.wrapCompact, 'data-mission-models-project': '' },
                  h('section', { style: S.section, 'data-mission-models-project-header': '' },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: '12px' }, title: sessionData?.workspaceRoot || '' }, workspaceName || t('models.scopeProjectGeneric')),
                      h('span', {
                        style: hasWorkspaceProfile ? { ...S.pill, ...S.pillActive } : S.pill,
                        'data-mission-models-profile-status': hasWorkspaceProfile ? 'custom' : 'inheriting',
                      }, hasWorkspaceProfile ? t('models.statusCustom') : t('models.statusInheriting'))),
                    updatedTimeText
                      ? h('span', { style: S.note }, t('models.updatedAt', { time: updatedTimeText }))
                      : null,
                    renderEffectiveRouteStrip(draft),
                    activeMission
                      ? h('p', { style: S.note, 'data-mission-models-active-mission-note': '' }, t('models.activeMissionNote'))
                      : null),
                  dirty
                    ? h('div', { style: S.stickyBar, 'data-mission-models-unsaved-bar': '', role: 'region', 'aria-label': t('status.dirty') },
                      h('div', { style: S.actions },
                        h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('status.dirty')),
                        h('span', { style: { flex: '1 1 auto' } }),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: { ...S.buttonCompact, ...(!saveDisabled ? S.buttonPrimary : {}) },
                          disabled: saveDisabled,
                          onClick: () => { void handleSaveProject() },
                        }, saveLabel),
                        h('button', {
                          type: 'button',
                          className: 'mp-control',
                          style: S.buttonCompact,
                          disabled: readonly || !dirty,
                          onClick: handleResetLocal,
                        }, t('actions.reset'))),
                      renderProjectNotice())
                    : null,
                  h(MissionConfigFields, {
                    draft,
                    catalog,
                    policy,
                    readonly,
                    onStageEdit: stageEdit,
                    advancedOpen,
                    onToggleAdvanced: () => setAdvancedOpen(open => !open),
                    advancedPanelId,
                    idPrefix: 'mp-ws',
                    compact: true,
                    projectScope: true,
                    showPolicy: true,
                    t,
                  }),
                  h('div', { style: S.actions },
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      'data-mission-models-save': '',
                      style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
                      disabled: saveDisabled,
                      onClick: () => { void handleSaveProject() },
                    }, saveLabel),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      style: S.button,
                      disabled: readonly || !dirty,
                      onClick: handleResetLocal,
                    }, t('actions.reset')),
                    h('button', {
                      type: 'button',
                      className: 'mp-control',
                      'data-mission-models-reset-global': '',
                      style: S.button,
                      disabled: readonly || !hasWorkspaceProfile,
                      onClick: () => { void handleResetToGlobal() },
                    }, t('models.resetGlobal'))),
                  !dirty ? renderProjectNotice() : null)),
        !envAlertFirst ? doctorCard : null)
    }
