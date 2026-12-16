    const EMPTY_TOOL_NODES = Object.freeze([])
    const NOOP_TOOL_SOURCE = Object.freeze({
      subscribe: () => () => {},
      getSnapshot: () => EMPTY_TOOL_NODES,
    })

    const VALIDATOR_VERDICT_SET = new Set(['PASS', 'PASS_WITH_NOTES', 'RETRY'])
    const ADVISOR_VERDICT_SET = new Set(['APPROVE', 'APPROVE_WITH_NOTES', 'REVISE'])

    function extractStructuredOutputFromToolBlocks(toolNodes) {
      if (!Array.isArray(toolNodes) || toolNodes.length === 0) return null
      let lastRaw = null
      const visitBlock = block => {
        if (!block || typeof block !== 'object') return
        const toolName = block.name || block.call?.name || ''
        if (
          block.kind === 'tool-result'
          && block.isError === false
          && toolName === 'structured_output'
          && typeof block.call?.argsRaw === 'string'
        ) {
          lastRaw = block.call.argsRaw
        }
        if (Array.isArray(block.subCalls)) {
          for (const child of block.subCalls) visitBlock(child)
        }
      }
      for (const entry of toolNodes) {
        if (!entry || typeof entry !== 'object') continue
        visitBlock(entry.root && typeof entry.root === 'object' ? entry.root : entry)
      }
      return lastRaw
    }

    function extractTurnStructuredOutput(snapshot, turnProp) {
      const turnNo = typeof turnProp === 'number' ? turnProp : turnProp?.turn
      if (!snapshot || !Number.isInteger(turnNo)) return null
      const keys = typeof snapshot.locations?.getTurn === 'function'
        ? snapshot.locations.getTurn(turnNo)
        : null
      if (!Array.isArray(keys) || keys.length === 0 || typeof snapshot.nodes?.get !== 'function') return null
      const toolPayloads = []
      for (const key of keys) {
        const node = snapshot.nodes.get(key)
        if (!node || node.kind !== 'tool-call' || !node.data) continue
        toolPayloads.push(node.data)
      }
      return extractStructuredOutputFromToolBlocks(toolPayloads)
    }

    function parseMissionSubagentRoleFromLabel(subagentLabel) {
      if (typeof subagentLabel !== 'string') return null
      const label = subagentLabel.trim()
      if (!label.startsWith('Mission · ')) return null
      const lower = label.toLowerCase()
      if (lower.startsWith('mission · validator')) {
        if (lower.includes('user_testing')) return { role: 'validator', validatorKind: 'user_testing' }
        if (lower.includes('scrutiny')) return { role: 'validator', validatorKind: 'scrutiny' }
        return { role: 'validator', validatorKind: null }
      }
      if (/^mission\s*·\s*(?:planning_critic|planning_advisor|plan_advisor|plan_critic|advise)\b/u.test(lower)) {
        const isLegacyCritic = lower.includes('plan_critic') || lower.includes('planning_critic')
        return { role: isLegacyCritic ? 'critic' : 'advisor', validatorKind: null }
      }
      return null
    }

    function classifyMissionStructuredOutput(rawJson, subagentLabel) {
      if (typeof rawJson !== 'string' || !rawJson.trim()) return null
      const labelInfo = parseMissionSubagentRoleFromLabel(subagentLabel)
      if (!labelInfo) return null
      let parsed
      try {
        parsed = JSON.parse(rawJson)
      } catch {
        return null
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      if (typeof parsed.summary !== 'string') return null

      if (labelInfo.role === 'validator') {
        if (!VALIDATOR_VERDICT_SET.has(parsed.verdict)) return null
        const hasValidatorFields = Array.isArray(parsed.assertion_results)
          || Array.isArray(parsed.blockers)
          || Array.isArray(parsed.findings)
        if (!hasValidatorFields) return null
        return {
          kind: 'validator',
          validatorKind: labelInfo.validatorKind,
          data: parsed,
          rawJson,
        }
      }

      if (!ADVISOR_VERDICT_SET.has(parsed.verdict)) return null
      const hasAdvisorFields = Array.isArray(parsed.critical_findings)
        || Array.isArray(parsed.verified_paths)
        || Array.isArray(parsed.recommendations)
        || Array.isArray(parsed.gaps_to_add)
        || Array.isArray(parsed.risks)
        || typeof parsed.stance === 'string'
      if (!hasAdvisorFields) return null
      const isRichAdvisor = Array.isArray(parsed.gaps_to_add)
        || Array.isArray(parsed.recommendations)
        || Array.isArray(parsed.risks)
        || Array.isArray(parsed.strengths)
        || typeof parsed.stance === 'string'
      return {
        kind: isRichAdvisor ? 'advisor' : 'critic',
        validatorKind: null,
        data: parsed,
        rawJson,
      }
    }

    function parseFileLineTarget(raw) {
      const text = String(raw ?? '').trim()
      if (!text) return null
      const lineMatch = /^(.+?):(\d+)(?:-\d+)?$/u.exec(text)
      if (lineMatch) {
        return { path: lineMatch[1], line: Number(lineMatch[2]), display: text }
      }
      return { path: text, line: null, display: text }
    }

    function openTailFileTarget(openFile, rawTarget) {
      if (typeof openFile !== 'function') return
      const target = parseFileLineTarget(rawTarget)
      if (!target || !target.path) return
      try {
        if (Number.isInteger(target.line) && target.line > 0) {
          openFile(target.path, { line: target.line })
        } else {
          openFile(target.path)
        }
      } catch {
        try { openFile(target.path) } catch { /* ignore */ }
      }
    }

    function readSubagentLabel({ useProjection, useSessions, sessions, sessionId }) {
      const fromHook = typeof useProjection === 'function' ? useProjection('subagent')?.label : null
      const fromSessionsHook = typeof useSessions === 'function'
        ? useSessions(s => s?.byId?.[sessionId]?.projectionValues?.subagent?.label ?? null)
        : null
      if (typeof fromHook === 'string' && fromHook.trim()) return fromHook.trim()
      if (typeof fromSessionsHook === 'string' && fromSessionsHook.trim()) return fromSessionsHook.trim()
      if (sessionId && typeof sessions?.binding === 'function') {
        try {
          const snap = sessions.binding(sessionId)?.session?.projections?.faceOf?.('subagent')?.getSnapshot?.()
          if (typeof snap?.label === 'string' && snap.label.trim()) return snap.label.trim()
        } catch { /* ignore */ }
      }
      return null
    }

    function MissionStructuredOutputTail({
      ctx,
      turn,
      sessionId,
      openFile,
      useChat,
      useProjection,
      useSessions,
      sessions,
      t: propT,
    }) {
      const t = useMissionT(ctx, propT)
      const [showRaw, setShowRaw] = React.useState(false)
      const [showExtra, setShowExtra] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      const mountedRef = React.useRef(true)
      const copyTimerRef = React.useRef(null)

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
        }
      }, [])

      const turnNo = typeof turn === 'number' ? turn : turn?.turn
      const nodeStore = typeof useChat === 'function' ? useChat(s => s?.nodes) : null
      const source = React.useMemo(
        () => (nodeStore && typeof nodeStore.turnDataSource === 'function' && Number.isInteger(turnNo)
          ? nodeStore.turnDataSource(turnNo, 'tool-call')
          : NOOP_TOOL_SOURCE),
        [nodeStore, turnNo],
      )
      const toolNodes = React.useSyncExternalStore(
        React.useCallback(cb => source.subscribe(cb), [source]),
        React.useCallback(() => source.getSnapshot(), [source]),
        React.useCallback(() => source.getSnapshot(), [source]),
      )
      const fallbackRaw = typeof useChat === 'function'
        ? useChat(s => (!s?.nodes?.turnDataSource ? extractTurnStructuredOutput(s, turnNo) : null))
        : null
      const subagentLabel = readSubagentLabel({ useProjection, useSessions, sessions, sessionId })

      const rawFromSource = React.useMemo(
        () => extractStructuredOutputFromToolBlocks(toolNodes),
        [toolNodes],
      )
      const rawJson = rawFromSource ?? fallbackRaw
      const parsed = React.useMemo(
        () => classifyMissionStructuredOutput(rawJson, subagentLabel),
        [rawJson, subagentLabel],
      )

      if (!parsed) return null

      const data = parsed.data
      const isValidator = parsed.kind === 'validator'
      const roleLabel = isValidator
        ? (parsed.validatorKind === 'user_testing'
          ? t('turnTail.role.validatorUserTesting')
          : parsed.validatorKind === 'scrutiny'
            ? t('turnTail.role.validatorScrutiny')
            : t('turnTail.role.validator'))
        : (parsed.kind === 'advisor' ? t('turnTail.role.advisor') : t('turnTail.role.critic'))

      const prettyJson = (() => {
        try { return JSON.stringify(data, null, 2) } catch { return parsed.rawJson }
      })()

      const handleCopy = () => {
        void copyToClipboard(prettyJson).then(ok => {
          if (!mountedRef.current || !ok) return
          setCopied(true)
          if (copyTimerRef.current !== null && clearTimer) clearTimer(copyTimerRef.current)
          if (setTimer) {
            copyTimerRef.current = setTimer(() => {
              copyTimerRef.current = null
              if (mountedRef.current) setCopied(false)
            }, 2000)
          }
        })
      }

      const renderSectionList = (heading, items, renderItem, attrName) => {
        if (!Array.isArray(items) || items.length === 0) return null
        return h('div', {
          style: S.tailSection,
          ...(attrName ? { [attrName]: String(items.length) } : {}),
        },
          h('span', { style: S.tailHeading }, heading),
          h('ul', { style: S.tailList },
            ...items.map((item, idx) => renderItem(item, idx))))
      }

      const renderValidatorBody = () => {
        const blockers = Array.isArray(data.blockers) ? data.blockers.filter(Boolean) : []
        const findings = Array.isArray(data.findings) ? data.findings.filter(f => f && typeof f === 'object') : []
        const assertions = Array.isArray(data.assertion_results)
          ? data.assertion_results.filter(a => a && typeof a === 'object')
          : []
        const notes = Array.isArray(data.notes) ? data.notes.filter(Boolean) : []
        const checks = Array.isArray(data.adversarial_checks) ? data.adversarial_checks.filter(Boolean) : []
        const knowledge = Array.isArray(data.knowledge_notes) ? data.knowledge_notes.filter(Boolean) : []
        const hasExtras = checks.length > 0 || knowledge.length > 0

        return [
          data.summary
            ? h('div', { key: 'summary', 'data-mission-turn-tail-summary': '' },
              renderMarkdownBlock({ text: String(data.summary), t }))
            : null,
          renderSectionList(
            t('turnTail.blockersHeading', { count: blockers.length }),
            blockers,
            (item, idx) => h('li', { key: `blk-${idx}`, style: { ...S.note, color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' } }, String(item)),
            'data-mission-turn-tail-blockers',
          ),
          renderSectionList(
            t('turnTail.findingsHeading', { count: findings.length }),
            findings,
            (f, idx) => {
              const sev = String(f.severity || 'P2_EDGE_NOTE')
              const fileLine = typeof f.file_line === 'string' ? f.file_line.trim() : ''
              return h('li', { key: `f-${idx}`, style: S.tailItem },
                h('div', { style: S.row },
                  h('span', { style: findingSeverityStyle(sev) }, sev),
                  f.assertion_id ? h('span', { style: S.codeChip }, String(f.assertion_id)) : null,
                  fileLine
                    ? (typeof openFile === 'function'
                      ? h('button', {
                        type: 'button',
                        className: 'mp-control',
                        style: S.chipBtn,
                        onClick: () => openTailFileTarget(openFile, fileLine),
                      }, fileLine)
                      : h('span', { style: S.codeChip }, fileLine))
                    : null),
                f.message ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(f.message)) : null)
            },
            'data-mission-turn-tail-findings',
          ),
          renderSectionList(
            t('turnTail.assertionsHeading', { count: assertions.length }),
            assertions,
            (a, idx) => h('li', { key: `a-${idx}`, style: S.tailItem },
              h('div', { style: S.row },
                h('span', { style: S.codeChip }, String(a.id || '')),
                h('span', { style: assertionStatusStyle(a.status) }, String(a.status || 'pending').toUpperCase())),
              a.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(a.evidence)) : null),
            'data-mission-turn-tail-assertions',
          ),
          renderSectionList(
            t('turnTail.notesHeading', { count: notes.length }),
            notes,
            (item, idx) => h('li', { key: `n-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
            'data-mission-turn-tail-notes',
          ),
          hasExtras
            ? h('div', { key: 'extras', style: S.tailSection },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, alignSelf: 'flex-start' },
                'aria-expanded': showExtra,
                'data-mission-turn-tail-extra-toggle': '',
                onClick: () => setShowExtra(v => !v),
              }, showExtra
                ? t('turnTail.hideExtras')
                : t('turnTail.showExtras', { count: checks.length + knowledge.length })),
              showExtra
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                  renderSectionList(
                    t('turnTail.adversarialHeading', { count: checks.length }),
                    checks,
                    (item, idx) => h('li', { key: `adv-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
                  ),
                  renderSectionList(
                    t('turnTail.knowledgeHeading', { count: knowledge.length }),
                    knowledge,
                    (item, idx) => h('li', { key: `kn-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
                  ))
                : null)
            : null,
        ]
      }

      const renderAdvisorBody = () => {
        const strengths = Array.isArray(data.strengths) ? data.strengths.filter(Boolean) : []
        const criticalFindings = Array.isArray(data.critical_findings) ? data.critical_findings.filter(f => f && typeof f === 'object') : []
        const gaps = Array.isArray(data.gaps_to_add) ? data.gaps_to_add.filter(Boolean) : []
        const risks = Array.isArray(data.risks) ? data.risks.filter(Boolean) : []
        const tradeoffs = Array.isArray(data.adjustments_and_tradeoffs) ? data.adjustments_and_tradeoffs.filter(Boolean) : []
        const recs = Array.isArray(data.recommendations) ? data.recommendations.filter(Boolean) : []
        const resources = Array.isArray(data.recommended_resources) ? data.recommended_resources.filter(Boolean) : []
        const challengeQs = Array.isArray(data.challenge_questions) ? data.challenge_questions.filter(Boolean) : []
        const warnings = Array.isArray(data.warnings) ? data.warnings.filter(Boolean) : []
        const openQs = Array.isArray(data.open_questions) ? data.open_questions.filter(Boolean) : []
        const verifiedPaths = Array.isArray(data.verified_paths) ? data.verified_paths.filter(Boolean) : []

        return [
          data.summary
            ? h('div', { key: 'summary', 'data-mission-turn-tail-summary': '' },
              renderMarkdownBlock({ text: String(data.summary), t }))
            : null,
          renderSectionList(
            t('advisory.strengthsHeading', { count: strengths.length }),
            strengths,
            (item, idx) => h('li', { key: `str-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('advisory.criticalFindingsHeading', { count: criticalFindings.length }),
            criticalFindings,
            (item, idx) => h('li', { key: `cf-${idx}`, style: S.tailItem },
              h('div', { style: S.row },
                h('span', { style: { ...S.pill, ...S.pillError } }, String(item.area || 'general')),
                item.lens ? h('span', { style: { ...S.pill, ...S.pillActive } }, advisoryLensLabel(item.lens, t)) : null),
              item.message ? h('span', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, String(item.message)) : null,
              item.evidence ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, String(item.evidence)) : null),
            'data-mission-turn-tail-critical',
          ),
          renderSectionList(
            t('advisory.gapsHeading', { count: gaps.length }),
            gaps,
            (item, idx) => h('li', { key: `gap-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.risksHeading', { count: risks.length }),
            risks,
            (item, idx) => h('li', { key: `risk-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.tradeoffsHeading', { count: tradeoffs.length }),
            tradeoffs,
            (item, idx) => h('li', { key: `tr-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.recommendationsHeading', { count: recs.length }),
            recs,
            (item, idx) => h('li', { key: `rec-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.resourcesHeading', { count: resources.length }),
            resources,
            (item, idx) => h('li', { key: `res-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, formatAdvisoryItemText(item, t)),
          ),
          renderSectionList(
            t('advisory.challengeQuestionsHeading', { count: challengeQs.length }),
            challengeQs,
            (item, idx) => h('li', { key: `cq-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('turnTail.warningsHeading', { count: warnings.length }),
            warnings,
            (item, idx) => h('li', { key: `warn-${idx}`, style: { ...S.note, color: 'var(--dsw-alias-state-warn-label)', overflowWrap: 'anywhere' } }, String(item)),
          ),
          renderSectionList(
            t('advisory.openQuestionsHeading', { count: openQs.length }),
            openQs,
            (item, idx) => h('li', { key: `oq-${idx}`, style: { ...S.note, overflowWrap: 'anywhere' } }, String(item)),
          ),
          verifiedPaths.length > 0
            ? h('div', { key: 'paths', style: S.tailSection },
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.buttonCompact, alignSelf: 'flex-start' },
                'aria-expanded': showExtra,
                'data-mission-turn-tail-extra-toggle': '',
                onClick: () => setShowExtra(v => !v),
              }, showExtra
                ? t('turnTail.hideVerifiedPaths')
                : t('turnTail.showVerifiedPaths', { count: verifiedPaths.length })),
              showExtra
                ? h('div', { style: S.row },
                  ...verifiedPaths.map((p, idx) => (typeof openFile === 'function'
                    ? h('button', {
                      key: `vp-${idx}`,
                      type: 'button',
                      className: 'mp-control',
                      style: S.chipBtn,
                      onClick: () => openTailFileTarget(openFile, p),
                    }, String(p))
                    : h('span', { key: `vp-${idx}`, style: S.codeChip }, String(p)))))
                : null)
            : null,
        ]
      }

      const lenses = Array.isArray(data.lenses_applied) ? data.lenses_applied.filter(Boolean) : []
      const confidenceKey = data.confidence ? `advisory.confidence.${String(data.confidence).toLowerCase()}` : null
      const confidenceText = confidenceKey && Object.prototype.hasOwnProperty.call(DICT_EN, confidenceKey)
        ? t(confidenceKey)
        : (data.confidence ? String(data.confidence) : null)

      return h('section', {
        className: 'mp-tail-card',
        style: S.tailCard,
        'data-mission-turn-tail': parsed.kind,
        'data-mission-turn-tail-verdict': String(data.verdict || ''),
      },
        h('div', { style: S.tailHeader },
          h('div', { style: S.row },
            h('span', { style: { ...S.pill, ...S.pillActive } }, roleLabel),
            h('span', {
              style: isValidator ? verdictPillStyle(data.verdict) : advisorVerdictStyle(data.verdict),
            }, String(data.verdict || '')),
            !isValidator && data.stance
              ? h('span', { style: advisoryStanceStyle(String(data.stance).toUpperCase()) },
                t('advisory.stance', { stance: String(data.stance) }))
              : null,
            !isValidator && confidenceText
              ? h('span', { style: S.pill }, t('advisory.confidence', { level: confidenceText }))
              : null,
            ...lenses.map((lens, idx) => h('span', {
              key: `tail-lens-${idx}`,
              style: S.pill,
            }, advisoryLensLabel(lens, t)))),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'data-mission-turn-tail-copy': '',
              onClick: handleCopy,
            }, copied ? t('turnTail.copied') : t('turnTail.copy')),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              'aria-expanded': showRaw,
              'data-mission-turn-tail-raw-toggle': '',
              onClick: () => setShowRaw(v => !v),
            }, showRaw ? t('turnTail.hideRawJson') : t('turnTail.showRawJson')))),
        ...(isValidator ? renderValidatorBody() : renderAdvisorBody()),
        showRaw
          ? h('pre', {
            role: 'region',
            style: S.tailPre,
            'data-mission-turn-tail-raw': '',
          }, prettyJson)
          : null)
    }
