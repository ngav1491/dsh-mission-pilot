    const ANALYTICS_MODEL_PALETTE = Object.freeze([
      'var(--dsw-alias-state-business-primary)',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-warn-label)',
      'var(--dsw-alias-label-secondary)',
      'var(--dsw-alias-state-error-primary)',
    ])

    function analyticsText(t, key, fallback, params) {
      if (typeof t === 'function') {
        const translated = t(key, params)
        if (typeof translated === 'string' && translated && translated !== key) {
          return translated
        }
      }
      return interpolate(fallback, params)
    }

    function normalizeMatrixCellStatus(raw) {
      const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (value === 'pass' || value === 'passed') return 'pass'
      if (value === 'fail' || value === 'failed' || value === 'error') return 'fail'
      if (value === 'blocked') return 'blocked'
      if (value === 'skipped' || value === 'skip') return 'skipped'
      if (value === 'na' || value === 'n/a') return 'na'
      if (value === 'pending') return 'pending'
      return null
    }

    function isPassingVerdictText(verdict) {
      const value = typeof verdict === 'string' ? verdict.trim().toUpperCase() : ''
      return value === 'PASS' || value === 'PASS_WITH_NOTES'
    }

    function isTaskSupersededResolved(task, taskById) {
      if (!task || typeof task !== 'object') return false
      if (task.status === 'completed') return true
      const visited = new Set([task.id])
      let cursor = task
      while (cursor && typeof cursor.supersededBy === 'string' && cursor.supersededBy) {
        const nextId = cursor.supersededBy
        if (visited.has(nextId)) return false
        visited.add(nextId)
        const replacement = taskById.get(nextId)
        if (!replacement) return false
        if (replacement.status === 'completed') return true
        cursor = replacement
      }
      return false
    }

    function normalizeValidationFindingItem(item, source) {
      if (!item || typeof item !== 'object') return null
      const assertionId = typeof (item.assertionId ?? item.assertion_id) === 'string'
        ? String(item.assertionId ?? item.assertion_id).trim() || null
        : null
      const fileLine = typeof (item.fileLine ?? item.file_line) === 'string' && String(item.fileLine ?? item.file_line).trim()
        ? String(item.fileLine ?? item.file_line).trim()
        : (typeof item.file === 'string' && item.file.trim()
          ? (Number.isInteger(item.line) ? `${item.file.trim()}:${item.line}` : item.file.trim())
          : '')
      const severity = typeof item.severity === 'string' && item.severity.trim()
        ? item.severity.trim()
        : 'P2_EDGE_NOTE'
      const message = String(item.message ?? item.summary ?? item.detail ?? '').trim()
      if (!message && !fileLine && !assertionId) return null
      return {
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null,
        assertionId,
        severity,
        fileLine,
        message,
        source: source || null,
      }
    }

    function isBlockingFindingSeverity(severity) {
      const sev = String(severity || '').trim().toUpperCase()
      return sev === 'P0_CONTRACT' || sev === 'P1_REGRESSION' || sev === 'BLOCKER' || sev === 'ERROR'
    }

    function buildAssertionMatrixModel(mission) {
      const empty = { rows: [], summary: { total: 0, pass: 0, fail: 0, blocked: 0, pending: 0 } }
      if (!mission || typeof mission !== 'object') return empty
      const assertions = Array.isArray(mission.validationContract)
        ? mission.validationContract.filter(item => item && typeof item === 'object' && item.id)
        : []
      if (assertions.length === 0) return empty

      const tasks = Array.isArray(mission.tasks)
        ? mission.tasks.filter(item => item && typeof item === 'object')
        : []
      const taskById = new Map(tasks.map(item => [item.id, item]))
      const milestones = Array.isArray(mission.milestones)
        ? mission.milestones.filter(item => item && typeof item === 'object')
        : []
      const milestoneById = new Map(milestones.map(item => [item.id, item]))

      const lastVal = mission.lastValidation && typeof mission.lastValidation === 'object'
        ? mission.lastValidation
        : null
      const hostGate = lastVal?.hostGate && typeof lastVal.hostGate === 'object'
        ? lastVal.hostGate
        : null
      const scrutinyVal = mission.scrutinyValidation && typeof mission.scrutinyValidation === 'object'
        ? mission.scrutinyValidation
        : null
      const utVal = mission.userTestingValidation && typeof mission.userTestingValidation === 'object'
        ? mission.userTestingValidation
        : null
      const isSingleMode = mission.validationMode === 'single'

      const indexAssertionResults = list => {
        const map = new Map()
        if (!Array.isArray(list)) return map
        for (const entry of list) {
          if (!entry || typeof entry !== 'object' || !entry.id) continue
          map.set(String(entry.id), {
            status: normalizeMatrixCellStatus(entry.status),
            evidence: typeof entry.evidence === 'string' ? entry.evidence.trim() : '',
          })
        }
        return map
      }

      const lastArById = indexAssertionResults(lastVal?.assertionResults)
      const scrutinyArById = indexAssertionResults(scrutinyVal?.assertionResults)
      const utArById = indexAssertionResults(utVal?.assertionResults)

      const findingsByAssertion = new Map()
      const seenFindingKeys = new Set()
      const collectFindings = (list, source) => {
        if (!Array.isArray(list)) return
        for (const raw of list) {
          const norm = normalizeValidationFindingItem(raw, source)
          if (!norm || !norm.assertionId) continue
          const dedupKey = `${norm.assertionId}|${norm.severity}|${norm.fileLine}|${norm.message}`
          if (seenFindingKeys.has(dedupKey)) continue
          seenFindingKeys.add(dedupKey)
          const bucket = findingsByAssertion.get(norm.assertionId) || []
          bucket.push(norm)
          findingsByAssertion.set(norm.assertionId, bucket)
        }
      }
      collectFindings(lastVal?.findings, lastVal?.validatorKind || 'validation')
      collectFindings(scrutinyVal?.findings, 'scrutiny')
      collectFindings(utVal?.findings, 'user_testing')

      const scrutinyFindingsByAssertion = new Map()
      const utFindingsByAssertion = new Map()
      for (const raw of Array.isArray(scrutinyVal?.findings) ? scrutinyVal.findings : []) {
        const norm = normalizeValidationFindingItem(raw, 'scrutiny')
        if (norm?.assertionId) {
          const list = scrutinyFindingsByAssertion.get(norm.assertionId) || []
          list.push(norm)
          scrutinyFindingsByAssertion.set(norm.assertionId, list)
        }
      }
      for (const raw of Array.isArray(utVal?.findings) ? utVal.findings : []) {
        const norm = normalizeValidationFindingItem(raw, 'user_testing')
        if (norm?.assertionId) {
          const list = utFindingsByAssertion.get(norm.assertionId) || []
          list.push(norm)
          utFindingsByAssertion.set(norm.assertionId, list)
        }
      }

      const summary = { total: 0, pass: 0, fail: 0, blocked: 0, pending: 0 }
      const rows = assertions.map(assertion => {
        const id = String(assertion.id)
        const milestoneId = String(assertion.milestoneId || 'M1')
        const rawVerifier = String(assertion.verifier || 'both').trim().toLowerCase()
        const verifier = rawVerifier === 'scrutiny'
          ? 'scrutiny'
          : (rawVerifier === 'user_testing' || rawVerifier === 'usertesting' ? 'user_testing' : 'both')
        const milestone = milestoneById.get(milestoneId) || null
        const matchesLastValScope = Boolean(lastVal)
          && (!lastVal.milestoneId || String(lastVal.milestoneId) === milestoneId)

        const linkedTasks = tasks.filter(task =>
          (Array.isArray(task.assertionIds) && task.assertionIds.includes(id))
          || (Array.isArray(task.fixForAssertions) && task.fixForAssertions.includes(id)))
        const linkedTaskIds = linkedTasks.map(task => String(task.id)).filter(Boolean)

        let workerCell = 'na'
        if (linkedTasks.length > 0) {
          const activeLinked = linkedTasks.filter(task =>
            !(task.supersededBy && isTaskSupersededResolved(task, taskById)))
          if (activeLinked.length === 0) {
            workerCell = 'pass'
          } else if (activeLinked.some(task =>
            task.status === 'failed'
            || task.status === 'stalled'
            || task.integrationStatus === 'failed'
            || task.integrationStatus === 'out_of_scope')) {
            workerCell = 'fail'
          } else if (activeLinked.some(task =>
            task.status === 'blocked'
            || task.integrationStatus === 'conflict')) {
            workerCell = 'blocked'
          } else if (activeLinked.every(task => task.status === 'completed')) {
            workerCell = 'pass'
          } else {
            workerCell = 'pending'
          }
        }

        let hostGateCell = 'pending'
        if (hostGate && matchesLastValScope) {
          const hgStatus = normalizeMatrixCellStatus(hostGate.status)
          if (hgStatus === 'skipped') hostGateCell = 'skipped'
          else if (hgStatus === 'pass' || (hgStatus === null && hostGate.passed === true)) hostGateCell = 'pass'
          else if (hgStatus === 'fail' || hostGate.passed === false) hostGateCell = 'fail'
          else hostGateCell = 'pending'
        } else if (milestone?.status === 'validated') {
          hostGateCell = 'na'
        }

        const lastAr = lastArById.get(id) || null
        const scrutinyAr = scrutinyArById.get(id) || null
        const utAr = utArById.get(id) || null
        const msAssertion = Array.isArray(milestone?.assertionResults)
          ? milestone.assertionResults.find(item => item && String(item.id) === id) || null
          : null

        const baseOverall = normalizeMatrixCellStatus(assertion.status)
        const lastValKind = typeof lastVal?.validatorKind === 'string'
          ? lastVal.validatorKind.trim().toLowerCase()
          : ''

        let scrutinyCell = 'pending'
        if (scrutinyAr?.status) {
          scrutinyCell = scrutinyAr.status
        } else if (verifier === 'user_testing') {
          scrutinyCell = 'na'
        } else if (matchesLastValScope && scrutinyVal?.skipped === true) {
          scrutinyCell = 'skipped'
        } else if (matchesLastValScope && lastAr?.status && (lastValKind === 'scrutiny' || lastValKind === 'single' || (lastValKind === 'both' && !scrutinyVal))) {
          scrutinyCell = lastAr.status
        } else if (matchesLastValScope && (scrutinyFindingsByAssertion.get(id) || []).some(f => isBlockingFindingSeverity(f.severity))) {
          scrutinyCell = 'fail'
        } else if (milestone?.scrutiny?.skipped === true) {
          scrutinyCell = 'skipped'
        } else if (isPassingVerdictText(milestone?.scrutiny?.verdict) && (baseOverall === 'pass' || !matchesLastValScope)) {
          scrutinyCell = 'pass'
        } else if (milestone?.scrutiny?.verdict === 'ERROR') {
          scrutinyCell = 'blocked'
        } else if (matchesLastValScope && scrutinyVal && isPassingVerdictText(scrutinyVal.verdict) && scrutinyArById.size === 0) {
          scrutinyCell = 'pass'
        } else if (matchesLastValScope && scrutinyVal?.verdict === 'ERROR') {
          scrutinyCell = 'blocked'
        }

        let userTestingCell = 'pending'
        if (utAr?.status) {
          userTestingCell = utAr.status
        } else if (isSingleMode || verifier === 'scrutiny') {
          userTestingCell = 'na'
        } else if (matchesLastValScope && utVal?.skipped === true) {
          userTestingCell = 'skipped'
        } else if (matchesLastValScope && lastAr?.status && (lastValKind === 'user_testing' || lastValKind === 'usertesting' || (lastValKind === 'both' && !utVal))) {
          userTestingCell = lastAr.status
        } else if (matchesLastValScope && (utFindingsByAssertion.get(id) || []).some(f => isBlockingFindingSeverity(f.severity))) {
          userTestingCell = 'fail'
        } else if (milestone?.userTesting?.skipped === true) {
          userTestingCell = 'skipped'
        } else if (isPassingVerdictText(milestone?.userTesting?.verdict) && (baseOverall === 'pass' || !matchesLastValScope)) {
          userTestingCell = 'pass'
        } else if (milestone?.userTesting?.verdict === 'ERROR') {
          userTestingCell = 'blocked'
        } else if (matchesLastValScope && utVal && isPassingVerdictText(utVal.verdict) && utArById.size === 0) {
          userTestingCell = 'pass'
        } else if (matchesLastValScope && utVal?.verdict === 'ERROR') {
          userTestingCell = 'blocked'
        }

        let overallStatus = baseOverall && baseOverall !== 'pending' && baseOverall !== 'na' && baseOverall !== 'skipped'
          ? baseOverall
          : null
        if (!overallStatus && lastAr?.status && lastAr.status !== 'pending' && lastAr.status !== 'na' && lastAr.status !== 'skipped') {
          overallStatus = lastAr.status
        }
        if (!overallStatus) {
          const msStatus = normalizeMatrixCellStatus(msAssertion?.status)
          if (msStatus && msStatus !== 'pending' && msStatus !== 'na' && msStatus !== 'skipped') {
            overallStatus = msStatus
          }
        }
        if (!overallStatus) {
          if (scrutinyCell === 'fail' || userTestingCell === 'fail') {
            overallStatus = 'fail'
          } else if (verifier === 'scrutiny') {
            overallStatus = (scrutinyCell === 'pass' || scrutinyCell === 'blocked') ? scrutinyCell : 'pending'
          } else if (verifier === 'user_testing') {
            overallStatus = (userTestingCell === 'pass' || userTestingCell === 'blocked') ? userTestingCell : 'pending'
          } else if (isSingleMode) {
            overallStatus = (scrutinyCell === 'pass' || scrutinyCell === 'blocked') ? scrutinyCell : 'pending'
          } else if (userTestingCell === 'pass' && (scrutinyCell === 'pass' || scrutinyCell === 'blocked')) {
            overallStatus = 'pass'
          } else if (scrutinyCell === 'blocked' || userTestingCell === 'blocked') {
            overallStatus = 'blocked'
          } else {
            overallStatus = 'pending'
          }
        }

        const evidence = (typeof assertion.evidence === 'string' && assertion.evidence.trim())
          || lastAr?.evidence
          || utAr?.evidence
          || scrutinyAr?.evidence
          || (typeof msAssertion?.evidence === 'string' ? msAssertion.evidence.trim() : '')
          || ''

        const findings = findingsByAssertion.get(id) || []

        summary.total += 1
        if (overallStatus === 'pass') summary.pass += 1
        else if (overallStatus === 'fail') summary.fail += 1
        else if (overallStatus === 'blocked') summary.blocked += 1
        else summary.pending += 1

        return {
          id,
          description: String(assertion.description || ''),
          milestoneId,
          verifier,
          required: assertion.required !== false,
          synthesized: assertion.synthesized === true,
          verifyHint: typeof assertion.verifyHint === 'string' ? assertion.verifyHint.trim() : '',
          overallStatus,
          cells: {
            worker: workerCell,
            hostGate: hostGateCell,
            scrutiny: scrutinyCell,
            userTesting: userTestingCell,
          },
          evidence,
          findings,
          linkedTaskIds,
        }
      })

      return { rows, summary }
    }

    function parseLedgerRoundNumber(entry) {
      if (!entry || typeof entry !== 'object') return null
      const candidates = [entry.roundIntroduced, entry.firstSeenRound, entry.firstRound, entry.round]
      for (const value of candidates) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value
      }
      if (typeof entry.id === 'string') {
        const match = /^R(\d+)-/i.exec(entry.id.trim())
        if (match) {
          const parsed = Number(match[1])
          if (Number.isInteger(parsed) && parsed >= 1) return parsed
        }
      }
      return null
    }

    function extractBlockerLedgerSnapshot(mission) {
      const raw = mission?.lastValidation?.blockerLedger ?? mission?.blockerLedger ?? null
      if (!raw) return null
      if (Array.isArray(raw)) {
        const entries = raw.filter(item => item && typeof item === 'object')
        return {
          round: null,
          entries,
          counts: null,
          resolvedCount: null,
          unresolvedCount: null,
          scopeDriftWarning: Boolean(mission?.lastValidation?.scopeDriftWarning),
          scopeDriftReasons: Array.isArray(mission?.lastValidation?.scopeDriftReasons)
            ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
            : [],
        }
      }
      if (typeof raw !== 'object') return null
      const entries = Array.isArray(raw.entries)
        ? raw.entries.filter(item => item && typeof item === 'object')
        : (Array.isArray(raw.items) ? raw.items.filter(item => item && typeof item === 'object') : [])
      const reasons = Array.isArray(mission?.lastValidation?.scopeDriftReasons) && mission.lastValidation.scopeDriftReasons.length > 0
        ? mission.lastValidation.scopeDriftReasons
        : (Array.isArray(raw.scopeDriftReasons) ? raw.scopeDriftReasons : [])
      return {
        round: typeof raw.round === 'number' && Number.isInteger(raw.round) && raw.round >= 0 ? raw.round : null,
        entries,
        counts: raw.counts && typeof raw.counts === 'object' ? raw.counts : null,
        resolvedCount: typeof raw.resolvedCount === 'number' && Number.isInteger(raw.resolvedCount) && raw.resolvedCount >= 0 ? raw.resolvedCount : null,
        unresolvedCount: typeof raw.unresolvedCount === 'number' && Number.isInteger(raw.unresolvedCount) && raw.unresolvedCount >= 0 ? raw.unresolvedCount : null,
        scopeDriftWarning: Boolean(mission?.lastValidation?.scopeDriftWarning || raw.scopeDriftWarning),
        scopeDriftReasons: reasons.map(r => String(r ?? '').trim()).filter(Boolean),
      }
    }

    function shortValidatorKindTag(kind) {
      const k = String(kind || '').trim().toLowerCase()
      if (k === 'scrutiny') return 'S'
      if (k === 'user_testing' || k === 'usertesting') return 'UT'
      if (k === 'both') return 'S+UT'
      if (k === 'single') return 'V'
      return ''
    }

    function buildBlockerConvergenceSeries(mission) {
      const empty = { rounds: [], scopeDriftWarning: false, scopeDriftReasons: [], totalResolved: 0, totalOpen: 0 }
      if (!mission || typeof mission !== 'object') return empty

      const history = Array.isArray(mission.validationHistory)
        ? mission.validationHistory.filter(item => item && typeof item === 'object')
        : []
      const ledger = extractBlockerLedgerSnapshot(mission)
      const ledgerEntries = ledger?.entries || []
      const scopeDriftWarning = Boolean(mission.lastValidation?.scopeDriftWarning || ledger?.scopeDriftWarning)
      const scopeDriftReasons = ledger?.scopeDriftReasons?.length > 0
        ? ledger.scopeDriftReasons
        : (Array.isArray(mission.lastValidation?.scopeDriftReasons)
          ? mission.lastValidation.scopeDriftReasons.map(r => String(r ?? '').trim()).filter(Boolean)
          : [])

      const countFromLedgerAtRound = (roundNum, isLatestRound) => {
        if (ledgerEntries.length > 0) {
          if (isLatestRound && (ledger?.round === null || ledger.round === roundNum)) {
            let resolved = 0
            let open = 0
            let persistent = 0
            let newlyIntroduced = 0
            for (const entry of ledgerEntries) {
              const st = String(entry.status || 'open').trim().toLowerCase()
              if (st === 'resolved') resolved += 1
              else if (st === 'persistent') persistent += 1
              else if (st === 'newly_introduced' || st === 'newlyintroduced') newlyIntroduced += 1
              else open += 1
            }
            return {
              resolved,
              open,
              persistent,
              newlyIntroduced,
              blockersCount: open + persistent + newlyIntroduced,
            }
          }
          let resolved = 0
          let open = 0
          let persistent = 0
          let newlyIntroduced = 0
          for (const entry of ledgerEntries) {
            const introRound = parseLedgerRoundNumber(entry) ?? 1
            if (introRound > roundNum) continue
            const resolvedIn = typeof entry.resolvedInRound === 'number' && Number.isInteger(entry.resolvedInRound)
              ? entry.resolvedInRound
              : null
            if (entry.status === 'resolved' && resolvedIn !== null && resolvedIn <= roundNum) {
              resolved += 1
            } else if (resolvedIn !== null && resolvedIn <= roundNum) {
              resolved += 1
            } else if (roundNum === introRound) {
              if (introRound >= 2 || entry.status === 'newly_introduced') newlyIntroduced += 1
              else open += 1
            } else {
              persistent += 1
            }
          }
          return {
            resolved,
            open,
            persistent,
            newlyIntroduced,
            blockersCount: open + persistent + newlyIntroduced,
          }
        }
        if (isLatestRound && ledger?.counts) {
          const resolved = nonNegInt(ledger.counts.resolved, nonNegInt(ledger.resolvedCount, 0))
          const persistent = nonNegInt(ledger.counts.persistent, 0)
          const newlyIntroduced = nonNegInt(ledger.counts.newly_introduced ?? ledger.counts.newlyIntroduced, 0)
          const totalUnresolved = nonNegInt(ledger.counts.open, nonNegInt(ledger.unresolvedCount, persistent + newlyIntroduced))
          const open = Math.max(0, totalUnresolved - persistent - newlyIntroduced)
          return {
            resolved,
            open,
            persistent,
            newlyIntroduced,
            blockersCount: open + persistent + newlyIntroduced,
          }
        }
        return null
      }

      const distinctMilestones = new Set(history.map(h => h.milestoneId).filter(Boolean))
      const includeMilestonePrefix = distinctMilestones.size > 1
      const rounds = []

      if (history.length > 0) {
        const lastIndex = history.length - 1
        for (let idx = 0; idx < history.length; idx++) {
          const item = history[idx]
          const isLatest = idx === lastIndex
          const kind = String(item.validatorKind || item.kind || 'validator')
          const verdict = item.verdict ? String(item.verdict) : null
          const roundNum = typeof item.round === 'number' && Number.isInteger(item.round) && item.round >= 1
            ? item.round
            : (idx + 1)
          const attemptNum = typeof item.attempt === 'number' && Number.isInteger(item.attempt) && item.attempt >= 1
            ? item.attempt
            : null
          const kindTag = shortValidatorKindTag(kind)
          const baseTag = typeof item.round === 'number' && Number.isInteger(item.round) && item.round >= 1
            ? `R${item.round}`
            : (attemptNum !== null ? `A${attemptNum}` : `R${idx + 1}`)
          const msPrefix = includeMilestonePrefix && item.milestoneId ? `${item.milestoneId} ` : ''
          const label = `${msPrefix}${baseTag}${kindTag ? ` · ${kindTag}` : ''}`

          let stats = null
          if (item.blockerLedger && typeof item.blockerLedger === 'object') {
            const c = item.blockerLedger.counts
            if (c && typeof c === 'object') {
              const resolved = nonNegInt(c.resolved, 0)
              const persistent = nonNegInt(c.persistent, 0)
              const newlyIntroduced = nonNegInt(c.newly_introduced ?? c.newlyIntroduced, 0)
              const rawOpen = nonNegInt(c.open, persistent + newlyIntroduced)
              const open = Math.max(0, rawOpen - persistent - newlyIntroduced)
              stats = { resolved, open, persistent, newlyIntroduced, blockersCount: open + persistent + newlyIntroduced }
            }
          } else if (
            typeof item.resolved === 'number'
            || typeof item.open === 'number'
            || typeof item.persistent === 'number'
            || typeof item.newlyIntroduced === 'number'
          ) {
            const resolved = nonNegInt(item.resolved, 0)
            const open = nonNegInt(item.open, 0)
            const persistent = nonNegInt(item.persistent, 0)
            const newlyIntroduced = nonNegInt(item.newlyIntroduced, 0)
            const explicitBlockers = typeof item.blockersCount === 'number' && Number.isInteger(item.blockersCount) && item.blockersCount >= 0
              ? item.blockersCount
              : (open + persistent + newlyIntroduced)
            stats = { resolved, open, persistent, newlyIntroduced, blockersCount: explicitBlockers }
          } else {
            stats = countFromLedgerAtRound(roundNum, isLatest)
          }

          if (!stats) {
            const directBlockers = Array.isArray(item.blockers)
              ? item.blockers.filter(Boolean).length
              : (isLatest && Array.isArray(mission.lastValidation?.blockers)
                ? mission.lastValidation.blockers.filter(Boolean).length
                : (isLatest && Array.isArray(mission.lastValidation?.findings)
                  ? mission.lastValidation.findings.filter(f => isBlockingFindingSeverity(f?.severity)).length
                  : 0))
            stats = {
              resolved: 0,
              open: directBlockers,
              persistent: 0,
              newlyIntroduced: 0,
              blockersCount: directBlockers,
            }
          }

          rounds.push({
            label,
            kind,
            verdict,
            resolved: stats.resolved,
            open: stats.open,
            persistent: stats.persistent,
            newlyIntroduced: stats.newlyIntroduced,
            blockersCount: stats.blockersCount,
          })
        }
      } else if (ledger && (ledgerEntries.length > 0 || ledger.counts || ledger.resolvedCount !== null || ledger.unresolvedCount !== null)) {
        let maxRound = ledger.round && ledger.round >= 1 ? ledger.round : 1
        for (const entry of ledgerEntries) {
          const intro = parseLedgerRoundNumber(entry) ?? 1
          const lastSeen = typeof entry.lastSeenRound === 'number' && Number.isInteger(entry.lastSeenRound) ? entry.lastSeenRound : intro
          const resolvedIn = typeof entry.resolvedInRound === 'number' && Number.isInteger(entry.resolvedInRound) ? entry.resolvedInRound : 0
          maxRound = Math.max(maxRound, intro, lastSeen, resolvedIn)
        }
        for (let r = 1; r <= maxRound; r++) {
          const isLatest = r === maxRound
          const stats = countFromLedgerAtRound(r, isLatest) || {
            resolved: 0,
            open: 0,
            persistent: 0,
            newlyIntroduced: 0,
            blockersCount: 0,
          }
          const kind = isLatest ? String(mission.lastValidation?.validatorKind || 'validator') : 'validator'
          const verdict = isLatest
            ? (mission.lastValidation?.verdict ? String(mission.lastValidation.verdict) : null)
            : (stats.blockersCount > 0 ? 'RETRY' : 'PASS')
          rounds.push({
            label: `R${r}`,
            kind,
            verdict,
            resolved: stats.resolved,
            open: stats.open,
            persistent: stats.persistent,
            newlyIntroduced: stats.newlyIntroduced,
            blockersCount: stats.blockersCount,
          })
        }
      } else if (mission.lastValidation) {
        const directBlockers = Array.isArray(mission.lastValidation.blockers)
          ? mission.lastValidation.blockers.filter(Boolean).length
          : 0
        const kind = String(mission.lastValidation.validatorKind || 'validator')
        const kindTag = shortValidatorKindTag(kind)
        const roundNum = nonNegInt(mission.lastValidation.round, 1) || 1
        rounds.push({
          label: `R${roundNum}${kindTag ? ` · ${kindTag}` : ''}`,
          kind,
          verdict: mission.lastValidation.verdict ? String(mission.lastValidation.verdict) : null,
          resolved: 0,
          open: directBlockers,
          persistent: 0,
          newlyIntroduced: 0,
          blockersCount: directBlockers,
        })
      }

      let totalResolved = 0
      let totalOpen = 0
      if (ledgerEntries.length > 0) {
        for (const entry of ledgerEntries) {
          if (String(entry.status || '').trim().toLowerCase() === 'resolved') totalResolved += 1
          else totalOpen += 1
        }
      } else if (ledger && (ledger.counts || ledger.resolvedCount !== null || ledger.unresolvedCount !== null)) {
        totalResolved = nonNegInt(ledger.resolvedCount, nonNegInt(ledger.counts?.resolved, 0))
        totalOpen = nonNegInt(ledger.unresolvedCount, nonNegInt(ledger.counts?.open, 0))
      } else if (rounds.length > 0) {
        const latest = rounds[rounds.length - 1]
        totalResolved = latest.resolved
        totalOpen = latest.blockersCount
      }

      return {
        rounds,
        scopeDriftWarning,
        scopeDriftReasons,
        totalResolved,
        totalOpen,
      }
    }

    function classifyJobTokenBucket(job) {
      const role = String(job?.role || '').trim().toLowerCase()
      if (role === 'validator') return 'validators'
      if (role === 'research' || role === 'planning_critic' || role === 'planning_advisor' || role === 'plan_advisor' || role === 'advise') {
        return 'planning'
      }
      return 'workers'
    }

    function buildExecutiveKpiModel(mission, liveActivity, tokenTotalFor) {
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks.filter(item => item && typeof item === 'object') : []
      const taskProgress = computeTaskProgressSegments(tasks)
      const activeJobs = mergeActiveJobs(mission, liveActivity)

      const rawPool = liveActivity?.activationPool && typeof liveActivity.activationPool === 'object'
        ? liveActivity.activationPool
        : null
      const poolActive = rawPool ? nonNegInt(rawPool.active, activeJobs.length) : activeJobs.length
      const poolMax = rawPool ? posInt(rawPool.max, 6) : 6
      const activationPool = {
        active: poolActive,
        max: poolMax,
        utilizationPct: poolMax > 0 ? Math.min(100, Math.round((poolActive / poolMax) * 100)) : 0,
      }

      const activeJobsByTaskId = new Map()
      for (const job of activeJobs) {
        if (job?.taskId) activeJobsByTaskId.set(String(job.taskId), job)
      }

      const modelMap = new Map()
      const countedTaskIds = new Set()
      const recordModelRoute = (route, { running = false, failed = false, completed = false } = {}) => {
        const model = typeof route?.model === 'string' ? route.model.trim() : ''
        if (!model) return
        const provider = typeof route?.provider === 'string' && route.provider.trim() ? route.provider.trim() : null
        let entry = modelMap.get(model)
        if (!entry) {
          entry = { model, provider, count: 0, runningCount: 0, failedCount: 0, completedCount: 0 }
          modelMap.set(model, entry)
        }
        if (!entry.provider && provider) entry.provider = provider
        entry.count += 1
        if (running) entry.runningCount += 1
        if (failed) entry.failedCount += 1
        if (completed) entry.completedCount += 1
      }

      for (const task of tasks) {
        const liveJob = task.id ? activeJobsByTaskId.get(String(task.id)) : null
        const route = liveJob?.route || task.route || null
        if (route?.model) {
          const running = task.status === 'in_progress'
            || Boolean(liveJob && (liveJob.state === 'running' || liveJob.state === 'retrying'))
          recordModelRoute(route, {
            running,
            failed: isProblemTask(task),
            completed: task.status === 'completed',
          })
          if (task.id) countedTaskIds.add(String(task.id))
        }
      }
      for (const job of activeJobs) {
        if (job?.taskId && countedTaskIds.has(String(job.taskId))) continue
        if (job?.route?.model) {
          const st = String(job.state || 'running').toLowerCase()
          recordModelRoute(job.route, {
            running: st === 'running' || st === 'retrying',
            failed: st === 'failed' || st === 'stalled' || st === 'timeout' || st === 'error',
            completed: st === 'completed',
          })
        }
      }
      const totalModelAssignments = [...modelMap.values()].reduce((sum, item) => sum + item.count, 0)
      const poolModels = [...modelMap.values()]
        .sort((a, b) => (b.count - a.count) || (b.runningCount - a.runningCount) || a.model.localeCompare(b.model))
        .map(item => ({
          ...item,
          pct: totalModelAssignments > 0 ? Math.round((item.count / totalModelAssignments) * 100) : 0,
        }))

      const caps = mission?.capabilities && typeof mission.capabilities === 'object' ? mission.capabilities : null
      const activeGroups = Array.isArray(caps?.toolGroups)
        ? caps.toolGroups.map(g => String(g ?? '').trim()).filter(Boolean)
        : []
      const hiddenGroups = Array.isArray(caps?.hiddenGroups)
        ? caps.hiddenGroups.filter(g => g && typeof g === 'object')
        : []
      const hiddenGroupsCount = hiddenGroups.length
      const hiddenToolsCount = hiddenGroups.reduce((sum, group) => sum + nonNegInt(group.toolCount, 0), 0)
      const estimatedSavedTokens = typeof caps?.estimatedSavedTokens === 'number'
        && Number.isFinite(caps.estimatedSavedTokens)
        && caps.estimatedSavedTokens >= 0
        ? Math.round(caps.estimatedSavedTokens)
        : null
      const estimatedActiveTokens = typeof caps?.estimatedActiveTokens === 'number'
        && Number.isFinite(caps.estimatedActiveTokens)
        && caps.estimatedActiveTokens >= 0
        ? Math.round(caps.estimatedActiveTokens)
        : null
      const recentDenialsCount = Array.isArray(liveActivity?.recentGuardDenials)
        ? liveActivity.recentGuardDenials.length
        : 0
      const jobDenialsCount = activeJobs.reduce((sum, job) => sum + nonNegInt(job?.guardDenialsCount, 0), 0)
      const contextShield = {
        mode: typeof caps?.mode === 'string' && caps.mode.trim() ? caps.mode.trim() : null,
        activeGroups,
        activeGroupsCount: activeGroups.length,
        hiddenGroupsCount,
        hiddenToolsCount,
        estimatedSavedTokens,
        estimatedActiveTokens,
        guardDenialsCount: Math.max(recentDenialsCount, jobDenialsCount),
      }

      // Rule R4: strictly real Host-reported usage only; null when absent.
      const readChildTokens = childId => {
        if (!childId || typeof tokenTotalFor !== 'function') return null
        const value = tokenTotalFor(childId)
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
      }
      const seenChildIds = new Set()
      const buckets = { workers: 0, validators: 0, planning: 0 }
      const hasBucket = { workers: false, validators: false, planning: false }
      let reportedSources = 0

      for (const task of tasks) {
        const cid = typeof task.childId === 'string' && task.childId.trim() ? task.childId.trim() : null
        const taskUsageTokens = sumTokenUsage(task.usage)
        if (taskUsageTokens !== null) {
          buckets.workers += taskUsageTokens
          hasBucket.workers = true
          reportedSources += 1
          if (cid) seenChildIds.add(cid)
        } else if (cid && !seenChildIds.has(cid)) {
          const liveTokens = readChildTokens(cid)
          if (liveTokens !== null) {
            buckets.workers += liveTokens
            hasBucket.workers = true
            reportedSources += 1
            seenChildIds.add(cid)
          }
        }
      }

      for (const job of activeJobs) {
        const cid = typeof job?.childId === 'string' && job.childId.trim() ? job.childId.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          const bucket = classifyJobTokenBucket(job)
          buckets[bucket] += liveTokens
          hasBucket[bucket] = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const validatorChildIds = [
        mission?.lastValidation?.childId,
        mission?.lastValidation?.childIds?.scrutiny,
        mission?.lastValidation?.childIds?.userTesting,
        mission?.scrutinyValidation?.childId,
        mission?.userTestingValidation?.childId,
      ]
      for (const rawCid of validatorChildIds) {
        const cid = typeof rawCid === 'string' && rawCid.trim() ? rawCid.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          buckets.validators += liveTokens
          hasBucket.validators = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      for (const job of recentJobs) {
        const cid = typeof job?.childId === 'string' && job.childId.trim() ? job.childId.trim() : null
        if (!cid || seenChildIds.has(cid)) continue
        const liveTokens = readChildTokens(cid)
        if (liveTokens !== null) {
          const bucket = classifyJobTokenBucket(job)
          buckets[bucket] += liveTokens
          hasBucket[bucket] = true
          reportedSources += 1
          seenChildIds.add(cid)
        }
      }

      const hasAnyTokens = reportedSources > 0
      const roleTokens = {
        total: hasAnyTokens ? (buckets.workers + buckets.validators + buckets.planning) : null,
        workers: hasBucket.workers ? buckets.workers : null,
        validators: hasBucket.validators ? buckets.validators : null,
        planning: hasBucket.planning ? buckets.planning : null,
        reportedSources,
      }

      const milestones = Array.isArray(mission?.milestones)
        ? mission.milestones.filter(item => item && typeof item === 'object')
        : []
      const activeMilestone = milestones.find(m => m.status === 'active')
        || (mission?.validationBudget?.activeMilestoneId
          ? milestones.find(m => m.id === mission.validationBudget.activeMilestoneId)
          : null)
        || milestones.find(m => m.status !== 'validated')
        || milestones[milestones.length - 1]
        || null

      return {
        taskProgress,
        activationPool,
        poolModels,
        contextShield,
        roleTokens,
        activeMilestone: activeMilestone
          ? {
            id: String(activeMilestone.id || 'M1'),
            title: String(activeMilestone.title || ''),
            status: String(activeMilestone.status || 'pending'),
            completed: nonNegInt(activeMilestone.completed, 0),
            total: nonNegInt(activeMilestone.total, 0),
          }
          : null,
      }
    }

    function renderKpiRadialRing({
      ratio,
      centerText,
      strokeColor,
      size = 56,
      strokeWidth = 5.5,
      ariaLabel,
      dataAttr,
    }) {
      const safeRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
      const radius = (size - strokeWidth) / 2
      const circumference = 2 * Math.PI * radius
      const offset = circumference * (1 - safeRatio)
      const center = size / 2
      return h('svg', {
        className: 'mp-kpi-ring',
        width: size,
        height: size,
        viewBox: `0 0 ${size} ${size}`,
        role: 'img',
        'aria-label': ariaLabel || centerText,
        ...(dataAttr || {}),
        style: { flexShrink: 0, display: 'block' },
      },
        h('circle', {
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          stroke: 'var(--dsw-alias-bg-layer-3)',
          strokeWidth,
        }),
        safeRatio > 0
          ? h('circle', {
            cx: center,
            cy: center,
            r: radius,
            fill: 'none',
            stroke: strokeColor || 'var(--dsw-alias-state-business-primary)',
            strokeWidth,
            strokeLinecap: 'round',
            strokeDasharray: `${circumference.toFixed(2)}`,
            strokeDashoffset: `${offset.toFixed(2)}`,
            transform: `rotate(-90 ${center} ${center})`,
          })
          : null,
        h('text', {
          x: center,
          y: center + 4,
          textAnchor: 'middle',
          fill: 'var(--dsw-alias-label-primary)',
          fontSize: size >= 56 ? '12' : '11',
          fontWeight: '600',
          style: { fontVariantNumeric: 'tabular-nums' },
        }, centerText))
    }

    function budgetGaugeStroke(used, max, exhausted, verdict) {
      if (isPassingVerdictText(verdict)) return 'var(--dsw-alias-state-success-primary)'
      if (exhausted || (max > 0 && used >= max)) return 'var(--dsw-alias-state-error-primary)'
      if (max > 0 && used / max >= 0.67) return 'var(--dsw-alias-state-warn-label)'
      return 'var(--dsw-alias-state-business-primary)'
    }

    function MissionExecutiveHud({ mission, liveActivity, tokenTotalFor, t }) {
      if (!mission || typeof mission !== 'object') return null

      const kpi = buildExecutiveKpiModel(mission, liveActivity, tokenTotalFor)
      const val = validationMeta(mission, t)
      const { taskProgress, activationPool, poolModels, contextShield, roleTokens, activeMilestone } = kpi

      const completionStroke = taskProgress.total > 0 && taskProgress.done === taskProgress.total
        ? 'var(--dsw-alias-state-success-primary)'
        : (taskProgress.problems > 0
          ? 'var(--dsw-alias-state-warn-label)'
          : 'var(--dsw-alias-state-business-primary)')

      const hasDualGauges = Boolean(
        mission.validationMode !== 'single'
        && val.scrutinyBudget
        && val.userTestingBudget,
      )
      const sUsed = val.scrutinyBudget ? Math.max(val.scrutinyBudget.attempts, val.scrutinyBudget.rounds) : 0
      const sMax = val.scrutinyBudget ? val.scrutinyBudget.max : val.maxValidationRounds
      const utUsed = val.userTestingBudget ? Math.max(val.userTestingBudget.attempts, val.userTestingBudget.rounds) : 0
      const utMax = val.userTestingBudget ? val.userTestingBudget.max : val.maxValidationRounds
      const singleUsed = val.budgetScope === 'milestone' ? val.activeUsed : val.roundsUsed
      const singleMax = val.budgetScope === 'milestone' ? val.activeMax : val.maxValidationRounds

      const slotBarColor = activationPool.active >= activationPool.max
        ? 'var(--dsw-alias-state-error-primary)'
        : (activationPool.utilizationPct >= 75
          ? 'var(--dsw-alias-state-warn-label)'
          : 'var(--dsw-alias-state-business-primary)')

      const totalGroups = contextShield.activeGroupsCount + contextShield.hiddenGroupsCount
      const activeGroupPct = totalGroups > 0
        ? Math.round((contextShield.activeGroupsCount / totalGroups) * 100)
        : 0
      const savedTokensText = contextShield.estimatedSavedTokens !== null && contextShield.estimatedSavedTokens > 0
        ? formatCompactTokens(contextShield.estimatedSavedTokens)
        : null
      const realHostTokensText = roleTokens.total !== null
        ? formatCompactTokens(roleTokens.total)
        : null
      const roleTokensTooltip = roleTokens.total !== null
        ? [
          roleTokens.workers !== null ? `Workers: ${formatCompactTokens(roleTokens.workers)}` : null,
          roleTokens.validators !== null ? `Validators: ${formatCompactTokens(roleTokens.validators)}` : null,
          roleTokens.planning !== null ? `Planning: ${formatCompactTokens(roleTokens.planning)}` : null,
        ].filter(Boolean).join(' · ')
        : undefined

      const cardStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '10px 12px',
        borderRadius: '9px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        minWidth: 0,
      }
      const cardHeadingStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        fontSize: '11px',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
      }

      return h('section', {
        className: 'mp-kpi-grid',
        'data-mission-kpi-hud': '',
        'aria-label': analyticsText(t, 'cockpit.kpi.hudAria', 'Mission executive metrics'),
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))',
          gap: '10px',
          minWidth: 0,
        },
      },
        // Card 1: Completion & Throughput
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'completion', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.completionTitle', 'Completion & Throughput')),
            activeMilestone
              ? h('span', {
                style: S.pill,
                title: activeMilestone.title || activeMilestone.id,
                'data-mission-kpi-milestone': activeMilestone.id,
              }, analyticsText(t, 'cockpit.kpi.activeMilestone', 'Active: {id}', { id: activeMilestone.id }))
              : null),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 } },
            renderKpiRadialRing({
              ratio: taskProgress.total > 0 ? (taskProgress.done / taskProgress.total) : 0,
              centerText: `${taskProgress.pct}%`,
              strokeColor: completionStroke,
              size: 56,
              ariaLabel: analyticsText(t, 'cockpit.kpi.tasksDone', '{done}/{total} done', { done: taskProgress.done, total: taskProgress.total }),
              dataAttr: { 'data-mission-kpi-completion-ring': String(taskProgress.pct) },
            }),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0, flex: '1 1 auto' } },
              h('strong', {
                style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', fontVariantNumeric: 'tabular-nums' },
              }, taskProgress.total > 0
                ? analyticsText(t, 'cockpit.kpi.tasksDone', '{done}/{total} done', { done: taskProgress.done, total: taskProgress.total })
                : analyticsText(t, 'cockpit.kpi.noTasks', 'No tasks yet')),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                taskProgress.running > 0
                  ? h('span', { style: { ...S.pill, ...S.pillActive } },
                    analyticsText(t, 'cockpit.kpi.running', '{count} running', { count: taskProgress.running }))
                  : null,
                taskProgress.problems > 0
                  ? h('span', { style: { ...S.pill, ...S.pillError } },
                    analyticsText(t, 'cockpit.kpi.problems', '{count} issues', { count: taskProgress.problems }))
                  : null,
                taskProgress.pending > 0
                  ? h('span', { style: S.pill },
                    analyticsText(t, 'cockpit.kpi.pending', '{count} pending', { count: taskProgress.pending }))
                  : null)))),

        // Card 2: Dual Validation Budget Gauges
        h('div', {
          className: 'mp-kpi-card',
          'data-mission-kpi-card': 'validation',
          'data-mission-budget-gauges': hasDualGauges ? 'dual' : 'single',
          title: val.tooltip || undefined,
          style: cardStyle,
        },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.validationTitle', 'Validation Budget')),
            h('span', { style: S.pill }, val.scopeLabel)),
          hasDualGauges
            ? h('div', {
              className: 'mp-kpi-gauges',
              style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', alignItems: 'center' },
            },
              h('div', {
                'data-mission-budget-gauge': 'scrutiny',
                style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
              },
                renderKpiRadialRing({
                  ratio: sMax > 0 ? Math.min(1, sUsed / sMax) : 0,
                  centerText: `${sUsed}/${sMax}`,
                  strokeColor: budgetGaugeStroke(sUsed, sMax, val.scrutinyBudget.exhausted, mission.scrutinyValidation?.verdict),
                  size: 48,
                  strokeWidth: 5,
                  ariaLabel: `Scrutiny ${sUsed}/${sMax}`,
                }),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                    analyticsText(t, 'cockpit.kpi.scrutiny', 'Scrutiny')),
                  mission.scrutinyValidation?.verdict
                    ? h('span', { style: verdictPillStyle(mission.scrutinyValidation.verdict) }, String(mission.scrutinyValidation.verdict))
                    : (val.scrutinyBudget.exhausted
                      ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                      : null))),
              h('div', {
                'data-mission-budget-gauge': 'user_testing',
                style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
              },
                renderKpiRadialRing({
                  ratio: utMax > 0 ? Math.min(1, utUsed / utMax) : 0,
                  centerText: `${utUsed}/${utMax}`,
                  strokeColor: budgetGaugeStroke(utUsed, utMax, val.userTestingBudget.exhausted, mission.userTestingValidation?.verdict),
                  size: 48,
                  strokeWidth: 5,
                  ariaLabel: `User Testing ${utUsed}/${utMax}`,
                }),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                    analyticsText(t, 'cockpit.kpi.userTesting', 'User Testing')),
                  mission.userTestingValidation?.verdict
                    ? h('span', { style: verdictPillStyle(mission.userTestingValidation.verdict) }, String(mission.userTestingValidation.verdict))
                    : (mission.userTestingValidation?.skipped
                      ? h('span', { style: S.pill }, analyticsText(t, 'cockpit.quality.statusSkipped', 'Skipped'))
                      : (val.userTestingBudget.exhausted
                        ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                        : null)))))
            : h('div', {
              className: 'mp-kpi-gauges',
              'data-mission-budget-gauge': 'single',
              style: { display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 },
            },
              renderKpiRadialRing({
                ratio: singleMax > 0 ? Math.min(1, singleUsed / singleMax) : 0,
                centerText: `${singleUsed}/${singleMax}`,
                strokeColor: budgetGaugeStroke(singleUsed, singleMax, val.activeExhausted, mission.lastValidation?.verdict),
                size: 56,
                ariaLabel: `Validation ${singleUsed}/${singleMax}`,
              }),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
                h('span', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
                  analyticsText(t, 'cockpit.kpi.singleValidation', 'Validation')),
                mission.lastValidation?.verdict
                  ? h('span', { style: verdictPillStyle(mission.lastValidation.verdict) }, String(mission.lastValidation.verdict))
                  : null,
                val.activeExhausted
                  ? h('span', { style: { ...S.pill, ...S.pillError } }, analyticsText(t, 'cockpit.kpi.exhausted', 'Exhausted'))
                  : null))),

        // Card 3: Worker Pool & Host Quota
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'pool', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.poolTitle', 'Worker Pool & Host Quota')),
            h('span', {
              style: activationPool.active >= activationPool.max ? { ...S.pill, ...S.pillError } : S.pill,
              'data-mission-kpi-slots': `${activationPool.active}/${activationPool.max}`,
            }, analyticsText(t, 'cockpit.kpi.slotsUsed', '{active}/{max} slots', { active: activationPool.active, max: activationPool.max }))),
          h('div', {
            className: 'mp-kpi-bar',
            role: 'progressbar',
            'aria-valuenow': activationPool.active,
            'aria-valuemin': 0,
            'aria-valuemax': activationPool.max,
            'aria-label': analyticsText(t, 'cockpit.kpi.slotsAria', 'Host active subagent slots: {active} of {max}', {
              active: activationPool.active,
              max: activationPool.max,
            }),
            style: {
              width: '100%',
              height: '6px',
              borderRadius: '999px',
              overflow: 'hidden',
              background: 'var(--dsw-alias-bg-layer-3)',
            },
          },
            activationPool.utilizationPct > 0
              ? h('div', {
                style: {
                  width: `${activationPool.utilizationPct}%`,
                  height: '100%',
                  background: slotBarColor,
                  transition: 'width 160ms ease',
                },
              })
              : null),
          poolModels.length > 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 } },
              h('div', {
                className: 'mp-kpi-model-bar',
                'data-mission-kpi-models': String(poolModels.length),
                title: analyticsText(t, 'cockpit.kpi.modelsLabel', 'Model distribution'),
                style: {
                  display: 'flex',
                  width: '100%',
                  height: '6px',
                  borderRadius: '999px',
                  overflow: 'hidden',
                  background: 'var(--dsw-alias-bg-layer-3)',
                  gap: '1px',
                },
              },
                ...poolModels.map((entry, idx) => h('div', {
                  key: `mbar-${entry.model}`,
                  title: `${entry.provider ? `${entry.provider}/` : ''}${entry.model}: ${entry.count} (${entry.pct}%)`,
                  style: {
                    width: `${Math.max(entry.pct, 4)}%`,
                    height: '100%',
                    background: ANALYTICS_MODEL_PALETTE[idx % ANALYTICS_MODEL_PALETTE.length],
                  },
                }))),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                ...poolModels.slice(0, 4).map((entry, idx) => h('span', {
                  key: `mchip-${entry.model}`,
                  style: { ...S.pill, gap: '4px' },
                  title: `${entry.provider ? `${entry.provider}/` : ''}${entry.model} · total ${entry.count}, running ${entry.runningCount}, failed ${entry.failedCount}`,
                },
                  h('span', {
                    style: {
                      ...S.dot,
                      background: ANALYTICS_MODEL_PALETTE[idx % ANALYTICS_MODEL_PALETTE.length],
                    },
                  }),
                  h('span', null, `${entry.model} ×${entry.count}`)))))
            : h('p', { style: { ...S.note, fontSize: '11px' } },
              analyticsText(t, 'cockpit.kpi.noModels', 'No routed tasks yet'))),

        // Card 4: Context Shield & Security
        h('div', { className: 'mp-kpi-card', 'data-mission-kpi-card': 'shield', style: cardStyle },
          h('div', { style: cardHeadingStyle },
            h('span', null, analyticsText(t, 'cockpit.kpi.shieldTitle', 'Context Shield & Security')),
            h('span', { style: S.pill }, contextShield.mode || '—')),
          totalGroups > 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
              h('div', {
                className: 'mp-kpi-bar',
                style: {
                  display: 'flex',
                  width: '100%',
                  height: '6px',
                  borderRadius: '999px',
                  overflow: 'hidden',
                  background: 'var(--dsw-alias-bg-layer-3)',
                },
              },
                activeGroupPct > 0
                  ? h('div', {
                    style: {
                      width: `${activeGroupPct}%`,
                      height: '100%',
                      background: 'var(--dsw-alias-state-business-primary)',
                    },
                  })
                  : null,
                contextShield.hiddenGroupsCount > 0
                  ? h('div', {
                    style: {
                      width: `${100 - activeGroupPct}%`,
                      height: '100%',
                      background: 'var(--dsw-alias-state-success-primary)',
                      opacity: 0.75,
                    },
                  })
                  : null),
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                h('span', null, analyticsText(t, 'cockpit.kpi.groupsActive', '{active} active', { active: contextShield.activeGroupsCount })),
                h('span', null, analyticsText(t, 'cockpit.kpi.groupsHidden', '{hidden} hidden ({tools} tools)', {
                  hidden: contextShield.hiddenGroupsCount,
                  tools: contextShield.hiddenToolsCount,
                }))))
            : null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
            savedTokensText
              ? h('span', {
                style: { ...S.pill, ...S.pillSuccess },
                'data-mission-kpi-saved-tokens': String(contextShield.estimatedSavedTokens),
              }, analyticsText(t, 'cockpit.kpi.savedTokens', '~{tokens} saved', { tokens: savedTokensText }))
              : null,
            h('span', {
              style: S.pill,
              'data-mission-kpi-host-tokens': roleTokens.total !== null ? String(roleTokens.total) : 'unavailable',
              title: roleTokensTooltip,
            }, `${analyticsText(t, 'cockpit.kpi.hostTokensLabel', 'Host tokens')}: ${realHostTokensText || analyticsText(t, 'cockpit.kpi.hostTokensUnavailable', '— (unreported)')}`),
            h('span', {
              style: contextShield.guardDenialsCount > 0
                ? { ...S.pill, ...S.pillError }
                : { ...S.pill, ...S.pillSuccess },
              'data-mission-kpi-guard-denials': String(contextShield.guardDenialsCount),
            }, contextShield.guardDenialsCount > 0
              ? analyticsText(t, 'cockpit.kpi.guardDenials', '{count} guard denial(s)', { count: contextShield.guardDenialsCount })
              : analyticsText(t, 'cockpit.kpi.guardClean', '0 denials')))))
    }

    function matrixCellVisual(status, t) {
      if (status === 'pass') {
        return {
          glyph: '✓',
          label: analyticsText(t, 'cockpit.quality.statusPass', 'Pass'),
          style: {
            background: 'var(--dsw-alias-state-success-tertiary)',
            color: 'var(--dsw-alias-state-success-primary)',
            borderColor: 'transparent',
          },
        }
      }
      if (status === 'fail') {
        return {
          glyph: '✕',
          label: analyticsText(t, 'cockpit.quality.statusFail', 'Fail'),
          style: {
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-state-error-primary)',
            borderColor: 'var(--dsw-alias-state-error-primary)',
          },
        }
      }
      if (status === 'blocked') {
        return {
          glyph: '!',
          label: analyticsText(t, 'cockpit.quality.statusBlocked', 'Blocked'),
          style: {
            background: 'var(--dsw-alias-state-warn-tertiary)',
            color: 'var(--dsw-alias-state-warn-label)',
            borderColor: 'transparent',
          },
        }
      }
      if (status === 'skipped') {
        return {
          glyph: '–',
          label: analyticsText(t, 'cockpit.quality.statusSkipped', 'Skipped'),
          style: {
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-tertiary)',
            borderColor: 'var(--dsw-alias-border-l1)',
            borderStyle: 'dashed',
          },
        }
      }
      if (status === 'na') {
        return {
          glyph: '·',
          label: analyticsText(t, 'cockpit.quality.statusNa', 'N/A'),
          style: {
            background: 'transparent',
            color: 'var(--dsw-alias-label-tertiary)',
            borderColor: 'var(--dsw-alias-border-l1)',
          },
        }
      }
      return {
        glyph: '○',
        label: analyticsText(t, 'cockpit.quality.statusPending', 'Pending'),
        style: {
          background: 'var(--dsw-alias-bg-layer-2)',
          color: 'var(--dsw-alias-label-secondary)',
          borderColor: 'var(--dsw-alias-border-l1)',
        },
      }
    }

    function MissionQualityPanel({ mission, onSelectTask, t }) {
      const [expanded, setExpanded] = React.useState(null)

      if (!mission || typeof mission !== 'object') return null

      const matrix = buildAssertionMatrixModel(mission)
      const series = buildBlockerConvergenceSeries(mission)

      const toggleExpand = (rowId, colKey = null) => {
        setExpanded(cur => {
          if (cur && cur.rowId === rowId && (colKey === null || cur.colKey === colKey)) return null
          return { rowId, colKey }
        })
      }

      const matrixColumns = [
        { key: 'worker', label: analyticsText(t, 'cockpit.quality.colWorker', 'Worker') },
        { key: 'hostGate', label: analyticsText(t, 'cockpit.quality.colHostGate', 'Host Gate') },
        { key: 'scrutiny', label: analyticsText(t, 'cockpit.quality.colScrutiny', 'Scrutiny') },
        { key: 'userTesting', label: analyticsText(t, 'cockpit.quality.colUserTesting', 'User Test') },
      ]

      const renderBlockerChart = () => {
        if (series.rounds.length === 0) {
          return h('p', {
            style: S.note,
            'data-mission-blocker-empty': '',
          }, analyticsText(t, 'cockpit.quality.chartEmpty', 'No validation rounds recorded yet. Run validation to track blocker burn-down.'))
        }

        const count = series.rounds.length
        const padLeft = 30
        const padRight = 14
        const padTop = 20
        const padBottom = 34
        const slotWidth = Math.max(44, Math.min(72, Math.floor(380 / Math.max(1, count))))
        const plotWidth = Math.max(220, count * slotWidth)
        const svgWidth = padLeft + plotWidth + padRight
        const svgHeight = 180
        const plotHeight = svgHeight - padTop - padBottom

        const barTotals = series.rounds.map(r => r.resolved + r.open + r.persistent + r.newlyIntroduced)
        const maxVal = Math.max(1, ...barTotals)
        const midVal = maxVal > 1 ? Math.ceil(maxVal / 2) : null
        const yFor = val => padTop + plotHeight - (val / maxVal) * plotHeight
        const barWidth = Math.max(16, Math.min(34, Math.floor(slotWidth * 0.56)))

        const trendPoints = series.rounds.map((r, idx) => {
          const cx = padLeft + idx * slotWidth + slotWidth / 2
          const openTotal = r.open + r.persistent + r.newlyIntroduced
          return { x: cx, y: yFor(openTotal), value: openTotal }
        })

        return h('div', { className: 'mp-chart-scroll', style: { overflowX: 'auto', minWidth: 0 } },
          h('svg', {
            className: 'mp-chart-svg',
            'data-mission-blocker-svg': '',
            width: '100%',
            viewBox: `0 0 ${svgWidth} ${svgHeight}`,
            role: 'img',
            'aria-label': analyticsText(t, 'cockpit.quality.chartAria', 'Blocker convergence burn-down across {count} validation rounds', { count }),
            style: { display: 'block', minWidth: `${Math.min(svgWidth, 280)}px`, maxHeight: '210px' },
          },
            // Horizontal gridlines
            ...[0, ...(midVal !== null && midVal !== maxVal ? [midVal] : []), maxVal].map(tick => {
              const y = yFor(tick)
              return h('g', { key: `grid-${tick}` },
                h('line', {
                  x1: padLeft,
                  y1: y,
                  x2: svgWidth - padRight,
                  y2: y,
                  stroke: 'var(--dsw-alias-border-l1)',
                  strokeWidth: 1,
                  strokeDasharray: tick === 0 ? undefined : '3 3',
                }),
                h('text', {
                  x: padLeft - 6,
                  y: y + 3,
                  textAnchor: 'end',
                  fontSize: '10',
                  fill: 'var(--dsw-alias-label-tertiary)',
                  style: { fontVariantNumeric: 'tabular-nums' },
                }, String(tick)))
            }),
            // Stacked bars per round
            ...series.rounds.map((round, idx) => {
              const cx = padLeft + idx * slotWidth + slotWidth / 2
              const x = cx - barWidth / 2
              const openPersistent = round.open + round.persistent
              const newBlockers = round.newlyIntroduced
              const total = round.resolved + openPersistent + newBlockers
              const baselineY = padTop + plotHeight

              const segs = []
              let cursorY = baselineY
              if (round.resolved > 0) {
                const segH = (round.resolved / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'resolved', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-success-primary)' })
              }
              if (openPersistent > 0) {
                const segH = (openPersistent / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'open', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-warn-label)' })
              }
              if (newBlockers > 0) {
                const segH = (newBlockers / maxVal) * plotHeight
                cursorY -= segH
                segs.push({ key: 'new', y: cursorY, h: segH, fill: 'var(--dsw-alias-state-error-primary)' })
              }

              const verdictDotColor = isPassingVerdictText(round.verdict)
                ? 'var(--dsw-alias-state-success-primary)'
                : (round.verdict === 'ERROR'
                  ? 'var(--dsw-alias-state-error-primary)'
                  : (round.verdict === 'RETRY'
                    ? 'var(--dsw-alias-state-warn-label)'
                    : 'var(--dsw-alias-label-tertiary)'))

              const tooltip = `${round.label}${round.verdict ? ` (${round.verdict})` : ''} · `
                + `${analyticsText(t, 'cockpit.quality.legendResolved', 'Resolved')}: ${round.resolved}, `
                + `${analyticsText(t, 'cockpit.quality.legendOpenPersistent', 'Open / Persistent')}: ${openPersistent}, `
                + `${analyticsText(t, 'cockpit.quality.legendNewBlockers', 'New / Blockers')}: ${newBlockers}`

              return h('g', { key: `bar-${idx}`, 'data-mission-blocker-bar': String(idx) },
                h('title', null, tooltip),
                total > 0
                  ? segs.map(seg => h('rect', {
                    key: seg.key,
                    x,
                    y: seg.y,
                    width: barWidth,
                    height: Math.max(2, seg.h),
                    rx: 2,
                    fill: seg.fill,
                    fillOpacity: 0.88,
                  }))
                  : h('rect', {
                    x,
                    y: baselineY - 3,
                    width: barWidth,
                    height: 3,
                    rx: 1.5,
                    fill: verdictDotColor,
                    fillOpacity: 0.75,
                  }),
                h('circle', {
                  cx,
                  cy: Math.max(8, (total > 0 ? cursorY : baselineY - 3) - 7),
                  r: 3,
                  fill: verdictDotColor,
                }),
                h('text', {
                  x: cx,
                  y: svgHeight - 12,
                  textAnchor: 'middle',
                  fontSize: '10',
                  fill: 'var(--dsw-alias-label-secondary)',
                }, round.label.length > 10 ? `${round.label.slice(0, 9)}…` : round.label))
            }),
            // Burn-down trendline over unresolved blockers when >= 2 rounds
            trendPoints.length >= 2
              ? h('g', { 'data-mission-blocker-trend': '' },
                h('polyline', {
                  fill: 'none',
                  stroke: 'var(--dsw-alias-state-error-primary)',
                  strokeWidth: 1.5,
                  strokeDasharray: '4 2',
                  strokeOpacity: 0.75,
                  points: trendPoints.map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '),
                }),
                ...trendPoints.map((pt, idx) => h('circle', {
                  key: `tp-${idx}`,
                  cx: pt.x,
                  cy: pt.y,
                  r: 2.5,
                  fill: 'var(--dsw-alias-bg-layer-1)',
                  stroke: 'var(--dsw-alias-state-error-primary)',
                  strokeWidth: 1.5,
                })))
              : null))
      }

      return h('section', {
        className: 'mp-quality-grid',
        'aria-label': analyticsText(t, 'cockpit.quality.panelAria', 'Mission quality and validation analytics'),
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
          gap: '12px',
          minWidth: 0,
        },
      },
        // Left/Top: Contract Assertion x Verifier Heatmap Matrix
        h('div', {
          className: 'mp-matrix-panel',
          'data-mission-assertion-matrix': String(matrix.rows.length),
          style: {
            ...S.section,
            gap: '8px',
            minWidth: 0,
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('h3', { style: S.title }, analyticsText(t, 'cockpit.quality.matrixTitle', 'Assertion × Verifier Matrix')),
            matrix.summary.total > 0
              ? h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                matrix.summary.pass > 0
                  ? h('span', { style: { ...S.pill, ...S.pillSuccess } }, `✓ ${matrix.summary.pass}`)
                  : null,
                matrix.summary.fail > 0
                  ? h('span', { style: { ...S.pill, ...S.pillError } }, `✕ ${matrix.summary.fail}`)
                  : null,
                matrix.summary.blocked > 0
                  ? h('span', { style: { ...S.pill, ...S.pillWarn } }, `! ${matrix.summary.blocked}`)
                  : null,
                matrix.summary.pending > 0
                  ? h('span', { style: S.pill }, `○ ${matrix.summary.pending}`)
                  : null)
              : null),
          matrix.rows.length === 0
            ? h('p', { style: S.note, 'data-mission-matrix-empty': '' },
              analyticsText(t, 'cockpit.quality.matrixEmpty', 'No validation contract assertions defined yet.'))
            : h('div', { className: 'mp-matrix-table-wrap', style: { overflowX: 'auto', minWidth: 0 } },
              h('div', {
                className: 'mp-matrix-table',
                role: 'table',
                style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '340px' },
              },
                h('div', {
                  className: 'mp-matrix-header',
                  role: 'row',
                  style: {
                    display: 'grid',
                    gridTemplateColumns: 'minmax(140px, 1fr) repeat(4, 58px)',
                    gap: '4px',
                    alignItems: 'center',
                    padding: '4px 6px',
                    fontSize: '10px',
                    fontWeight: 600,
                    color: 'var(--dsw-alias-label-tertiary)',
                    borderBottom: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                  h('span', { role: 'columnheader' }, analyticsText(t, 'cockpit.quality.colAssertion', 'Assertion')),
                  ...matrixColumns.map(col => h('span', {
                    key: `hdr-${col.key}`,
                    role: 'columnheader',
                    style: { textAlign: 'center' },
                  }, col.label))),
                ...matrix.rows.map(row => {
                  const isExpanded = expanded?.rowId === row.id
                  const focusedCol = isExpanded ? expanded.colKey : null
                  return h('div', {
                    key: `mrow-${row.id}`,
                    className: 'mp-matrix-row-group',
                    'data-mission-matrix-row': row.id,
                    style: { display: 'flex', flexDirection: 'column', gap: '4px' },
                  },
                    h('div', {
                      className: 'mp-matrix-row',
                      role: 'row',
                      style: {
                        display: 'grid',
                        gridTemplateColumns: 'minmax(140px, 1fr) repeat(4, 58px)',
                        gap: '4px',
                        alignItems: 'center',
                        padding: '4px 6px',
                        borderRadius: '6px',
                        border: isExpanded
                          ? '1px solid var(--dsw-alias-state-business-primary)'
                          : '1px solid var(--dsw-alias-border-l1)',
                        background: isExpanded
                          ? 'var(--dsw-alias-bg-layer-2)'
                          : 'var(--dsw-alias-bg-layer-1)',
                      },
                    },
                      h('button', {
                        type: 'button',
                        className: 'mp-control mp-matrix-row-btn',
                        'aria-expanded': isExpanded,
                        'data-mission-matrix-toggle': row.id,
                        onClick: () => toggleExpand(row.id, null),
                        style: {
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'flex-start',
                          gap: '2px',
                          padding: '2px 4px',
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--dsw-alias-label-primary)',
                          cursor: 'pointer',
                          textAlign: 'left',
                          minWidth: 0,
                          width: '100%',
                        },
                      },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', maxWidth: '100%' } },
                          h('strong', { style: { fontSize: '11px', fontFamily: 'monospace' } }, row.id),
                          h('span', { style: { ...S.pill, fontSize: '10px', padding: '0 5px' } }, row.milestoneId),
                          row.synthesized
                            ? h('span', { style: { ...S.pill, ...S.pillWarn, fontSize: '10px', padding: '0 5px' } },
                              analyticsText(t, 'cockpit.quality.synthesizedTag', 'synthesized'))
                            : null),
                        row.description
                          ? h('span', {
                            style: {
                              fontSize: '11px',
                              color: 'var(--dsw-alias-label-secondary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              maxWidth: '100%',
                              display: 'block',
                            },
                            title: row.description,
                          }, row.description)
                          : null),
                      ...matrixColumns.map(col => {
                        const cellStatus = row.cells[col.key] || 'pending'
                        const vis = matrixCellVisual(cellStatus, t)
                        const isCellFocused = focusedCol === col.key
                        return h('button', {
                          key: `cell-${row.id}-${col.key}`,
                          type: 'button',
                          className: 'mp-control mp-matrix-cell',
                          'data-mission-matrix-cell': `${row.id}:${col.key}`,
                          'data-cell-status': cellStatus,
                          'aria-pressed': isCellFocused,
                          title: `${row.id} · ${col.label}: ${vis.label}`,
                          onClick: () => toggleExpand(row.id, col.key),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            height: '26px',
                            width: '100%',
                            padding: '0 4px',
                            borderRadius: '5px',
                            border: '1px solid var(--dsw-alias-border-l1)',
                            fontSize: '12px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            ...vis.style,
                            ...(isCellFocused
                              ? { boxShadow: '0 0 0 1px var(--dsw-alias-state-business-primary)' }
                              : {}),
                          },
                        }, vis.glyph)
                      })),
                    isExpanded
                      ? h('div', {
                        className: 'mp-matrix-detail',
                        'data-mission-matrix-detail': row.id,
                        style: {
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                          padding: '8px 10px',
                          borderRadius: '6px',
                          border: '1px solid var(--dsw-alias-border-l2)',
                          background: 'var(--dsw-alias-bg-layer-2)',
                          fontSize: '11px',
                        },
                      },
                        h('div', { style: S.row },
                          h('span', { style: assertionStatusStyle(row.overallStatus) }, String(row.overallStatus).toUpperCase()),
                          h('span', { style: S.pill }, `${row.milestoneId} · ${row.verifier}`),
                          focusedCol
                            ? h('span', { style: { ...S.pill, ...S.pillActive } },
                              `${matrixColumns.find(c => c.key === focusedCol)?.label || focusedCol}: ${matrixCellVisual(row.cells[focusedCol], t).label}`)
                            : null),
                        row.description
                          ? h('p', { style: { ...S.note, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere' } }, row.description)
                          : null,
                        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                          h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                            analyticsText(t, 'cockpit.quality.evidenceLabel', 'Evidence')),
                          h('p', { style: { ...S.note, overflowWrap: 'anywhere' } },
                            row.evidence || analyticsText(t, 'cockpit.quality.noEvidence', 'No verification evidence recorded yet.'))),
                        row.findings.length > 0
                          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                            h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                              analyticsText(t, 'cockpit.quality.findingsLabel', 'Findings ({count})', { count: row.findings.length })),
                            ...row.findings.map((finding, fIdx) => h('div', {
                              key: `mf-${row.id}-${finding.id || fIdx}`,
                              style: { display: 'flex', alignItems: 'flex-start', gap: '5px', flexWrap: 'wrap' },
                            },
                              h('span', { style: findingSeverityStyle(finding.severity) }, finding.severity),
                              finding.fileLine ? h('code', { style: S.codeChip }, finding.fileLine) : null,
                              finding.message ? h('span', { style: { ...S.note, overflowWrap: 'anywhere' } }, finding.message) : null)))
                          : null,
                        row.linkedTaskIds.length > 0
                          ? h('div', { style: S.row },
                            h('span', { style: { ...S.label, fontWeight: 600, fontSize: '11px' } },
                              `${analyticsText(t, 'cockpit.quality.linkedTasksLabel', 'Linked tasks')}:`),
                            ...row.linkedTaskIds.map(taskId => h('button', {
                              key: `jump-${row.id}-${taskId}`,
                              type: 'button',
                              className: 'mp-control',
                              style: S.chipBtn,
                              'data-mission-matrix-task-jump': taskId,
                              onClick: () => {
                                if (typeof onSelectTask === 'function') onSelectTask(taskId)
                              },
                            }, taskId)))
                          : null)
                      : null)
                })))),

        // Right/Bottom: Blocker Convergence Burn-down Chart
        h('div', {
          className: 'mp-chart-panel',
          'data-mission-blocker-chart': String(series.rounds.length),
          style: {
            ...S.section,
            gap: '8px',
            minWidth: 0,
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('h3', { style: S.title }, analyticsText(t, 'cockpit.quality.chartTitle', 'Blocker Convergence')),
            h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
              series.rounds.length > 0
                ? [
                  h('span', { key: 'res', style: { ...S.pill, ...S.pillSuccess } },
                    analyticsText(t, 'cockpit.quality.resolvedTotal', '{count} resolved', { count: series.totalResolved })),
                  h('span', { key: 'opn', style: series.totalOpen > 0 ? { ...S.pill, ...S.pillError } : S.pill },
                    analyticsText(t, 'cockpit.quality.openTotal', '{count} open', { count: series.totalOpen })),
                ]
                : null,
              series.scopeDriftWarning
                ? h('span', {
                  style: { ...S.pill, ...S.pillWarn },
                  role: 'alert',
                  'data-mission-scope-drift-badge': 'true',
                  title: series.scopeDriftReasons.join(' · ') || undefined,
                }, `⚠ ${analyticsText(t, 'cockpit.quality.scopeDriftBadge', 'Scope Drift')}`)
                : null)),
          series.rounds.length > 0
            ? h('div', {
              className: 'mp-chart-legend',
              style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
            },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-success-primary)' } }),
                analyticsText(t, 'cockpit.quality.legendResolved', 'Resolved')),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-warn-label)' } }),
                analyticsText(t, 'cockpit.quality.legendOpenPersistent', 'Open / Persistent')),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                h('span', { style: { ...S.dot, background: 'var(--dsw-alias-state-error-primary)' } }),
                analyticsText(t, 'cockpit.quality.legendNewBlockers', 'New / Blockers')))
            : null,
          renderBlockerChart(),
          series.scopeDriftWarning && series.scopeDriftReasons.length > 0
            ? h('div', {
              style: { ...S.warnNotice, padding: '6px 8px', fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' },
            },
              ...series.scopeDriftReasons.slice(0, 4).map((reason, idx) => h('span', {
                key: `drift-${idx}`,
                style: { overflowWrap: 'anywhere' },
              }, `• ${reason}`)))
            : null))
    }
