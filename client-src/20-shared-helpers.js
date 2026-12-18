    function readRoute(value, role) {
      const source = value && typeof value === 'object' ? value[role] : undefined
      const field = key => {
        const raw = source && typeof source === 'object' ? source[key] : undefined
        return typeof raw === 'string' ? raw : ''
      }
      return { provider: field('provider'), model: field('model'), reasoningEffort: field('reasoningEffort') }
    }

    function readInt(value, key, fallback) {
      const raw = value && typeof value === 'object' ? value[key] : undefined
      return Number.isSafeInteger(raw) ? raw : fallback
    }

    function readBool(value, key, fallback) {
      const raw = value && typeof value === 'object' ? value[key] : undefined
      return typeof raw === 'boolean' ? raw : fallback
    }

    function readPoolWeight(value) {
      return Number.isSafeInteger(value) && value >= 0 && value <= MAX_POOL_WEIGHT ? value : 1
    }

    function readPool(value) {
      const raw = value && typeof value === 'object' ? value.workerPool : undefined
      if (!Array.isArray(raw)) return []
      return raw.slice(0, MAX_POOL_TIERS).map(tier => {
        const route = tier && typeof tier === 'object' ? tier : {}
        const field = key => (typeof route[key] === 'string' ? route[key] : '')
        return {
          provider: field('provider'),
          model: field('model'),
          reasoningEffort: field('reasoningEffort'),
          weight: String(readPoolWeight(route.weight)),
        }
      })
    }

    function readPairRoute(value) {
      const canonical = readRoute(value, 'advisor')
      if (canonical.provider || canonical.model || canonical.reasoningEffort) return canonical
      return readRoute(value, 'planCritic')
    }

    function readPairInt(value, canonicalKey, legacyKey, fallback) {
      const rawCanonical = value && typeof value === 'object' ? value[canonicalKey] : undefined
      const hasCanonical = Number.isSafeInteger(rawCanonical)
      const rawLegacy = legacyKey && value && typeof value === 'object' ? value[legacyKey] : undefined
      const hasLegacy = Number.isSafeInteger(rawLegacy)
      if (hasLegacy && rawLegacy !== fallback && (!hasCanonical || rawCanonical === fallback)) {
        return rawLegacy
      }
      if (hasCanonical) return rawCanonical
      if (hasLegacy) return rawLegacy
      return fallback
    }

    function readPairEnum(value, canonicalKey, legacyKey, allowed, fallback) {
      const rawCanonical = value && typeof value === 'object' ? value[canonicalKey] : undefined
      const hasCanonical = typeof rawCanonical === 'string' && allowed.includes(rawCanonical)
      const rawLegacy = legacyKey && value && typeof value === 'object' ? value[legacyKey] : undefined
      const hasLegacy = typeof rawLegacy === 'string' && allowed.includes(rawLegacy)
      if (hasLegacy && rawLegacy !== fallback && (!hasCanonical || rawCanonical === fallback)) {
        return rawLegacy
      }
      if (hasCanonical) return rawCanonical
      if (hasLegacy) return rawLegacy
      return fallback
    }

    function normalizeAdvisorLensesValue(raw) {
      if (raw === undefined || raw === null) return DEFAULTS.advisorLenses
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto'
        const parts = trimmed.split(/[\s,]+/).map(s => ADVISOR_LENS_ALIASES[s.trim().toLowerCase()] ?? null).filter(Boolean)
        const dedup = [...new Set(parts)].filter(lens => ADVISOR_LENS_OPTIONS.includes(lens))
        return dedup.length > 0 ? dedup : DEFAULTS.advisorLenses
      }
      if (Array.isArray(raw)) {
        const dedup = []
        const seen = new Set()
        for (const item of raw) {
          const rawKey = String(item ?? '').trim().toLowerCase()
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || seen.has(lens) || !ADVISOR_LENS_OPTIONS.includes(lens)) continue
          seen.add(lens)
          dedup.push(lens)
        }
        return dedup.length > 0 ? dedup : DEFAULTS.advisorLenses
      }
      return DEFAULTS.advisorLenses
    }

    function formatGateCommandsValue(value) {
      const raw = value && typeof value === 'object' ? (value.gateCommands ?? value.gate_commands) : undefined
      if (Array.isArray(raw)) {
        return raw.map(item => String(item ?? '').trim()).filter(Boolean).join('\n')
      }
      return typeof raw === 'string' ? raw.trim() : ''
    }

    function toDraft(value) {
      const draft = {}
      for (const role of ROLES) draft[role] = readRoute(value, role)
      draft.advisor = readPairRoute(value)
      draft.scrutinyValidator = readRoute(value, 'scrutinyValidator')
      draft.userTestingValidator = readRoute(value, 'userTestingValidator')
      draft.validatorMode = value && value.validatorMode === 'single' ? 'single' : 'dual'
      draft.workerPool = readPool(value)
      draft.workerPoolMode = value && value.workerPoolMode === 'priority' ? 'priority' : 'weighted'
      draft.maxWorkers = String(readInt(value, 'maxWorkers', DEFAULTS.maxWorkers))
      draft.workerTimeoutMs = String(readInt(value, 'workerTimeoutMs', DEFAULTS.workerTimeoutMs))
      draft.workerSoftWrapUpLeadMs = String(readInt(value, 'workerSoftWrapUpLeadMs', DEFAULTS.workerSoftWrapUpLeadMs))
      draft.validatorTimeoutMs = String(readInt(value, 'validatorTimeoutMs', DEFAULTS.validatorTimeoutMs))
      draft.reviewTimeoutMs = String(readInt(value, 'reviewTimeoutMs', DEFAULTS.reviewTimeoutMs))
      draft.disposeGraceMs = String(readInt(value, 'disposeGraceMs', DEFAULTS.disposeGraceMs))
      draft.autoEnableTeams = readBool(value, 'autoEnableTeams', DEFAULTS.autoEnableTeams)
      draft.stateTtlDays = String(readInt(value, 'stateTtlDays', DEFAULTS.stateTtlDays))
      draft.maxValidationRounds = String(readInt(value, 'maxValidationRounds', DEFAULTS.maxValidationRounds))
      draft.validationBudgetScope = value && value.validationBudgetScope === 'mission' ? 'mission' : 'milestone'
      draft.enforceSessionModelPolicy = readBool(value, 'enforceSessionModelPolicy', DEFAULTS.enforceSessionModelPolicy)
      draft.toolIsolation = value && TOOL_ISOLATION_MODES.includes(value.toolIsolation)
        ? value.toolIsolation
        : DEFAULTS.toolIsolation
      draft.leadAutoApproveSensitive = readBool(value, 'leadAutoApproveSensitive', DEFAULTS.leadAutoApproveSensitive)
      draft.capabilityCurator = value && CAPABILITY_CURATOR_MODES.includes(value.capabilityCurator)
        ? value.capabilityCurator
        : DEFAULTS.capabilityCurator
      draft.repoMirrorMode = value && REPO_MIRROR_MODES.includes(value.repoMirrorMode)
        ? value.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      draft.repoMirrorMaxKeep = String(readInt(value, 'repoMirrorMaxKeep', DEFAULTS.repoMirrorMaxKeep))
      draft.fsInspectFallback = value && FS_INSPECT_FALLBACK_MODES.includes(value.fsInspectFallback)
        ? value.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      draft.planningDepth = value && PLANNING_DEPTH_MODES.includes(value.planningDepth)
        ? value.planningDepth
        : DEFAULTS.planningDepth
      draft.advisorMode = readPairEnum(value, 'advisorMode', 'planCriticMode', ADVISOR_MODES, DEFAULTS.advisorMode)
      draft.maxAdvisorRounds = String(readPairInt(value, 'maxAdvisorRounds', 'maxPlanCriticRounds', DEFAULTS.maxAdvisorRounds))
      draft.advisorLenses = normalizeAdvisorLensesValue(value?.advisorLenses)
      draft.planningMcpGroups = Array.isArray(value?.planningMcpGroups)
        ? value.planningMcpGroups.map(item => String(item ?? '').trim()).filter(Boolean).join(', ')
        : (typeof value?.planningMcpGroups === 'string' ? value.planningMcpGroups.trim() : '')
      draft.gateCommands = formatGateCommandsValue(value)
      draft.stallAutoAbortMs = String(readInt(value, 'stallAutoAbortMs', DEFAULTS.stallAutoAbortMs))
      for (const spec of GLOBAL_ADVANCED_INT_FIELDS) {
        draft[spec.key] = String(readPairInt(value, spec.key, spec.legacyKey, DEFAULTS[spec.key]))
      }
      return draft
    }

    const PLANNING_MCP_GROUP_RE = /^(?:mcp:[a-z0-9_-]+|[a-z0-9][a-z0-9:_-]{1,47})$/
    const DISALLOWED_PLANNING_MCP_GROUPS = new Set([
      'mcp:frida',
      'mcp:windows',
      'android',
      'agency',
      'undo',
      'restricted',
    ])

    function parsePlanningMcpGroupsDraft(raw, t = createLocalTranslator('en')) {
      const items = Array.isArray(raw)
        ? raw.map(item => String(item ?? ''))
        : String(raw ?? '').split(/[\s,]+/)
      const seen = new Set()
      const out = []
      for (const part of items) {
        const normalized = part.trim().toLowerCase()
        if (!normalized) continue
        if (!PLANNING_MCP_GROUP_RE.test(normalized) || DISALLOWED_PLANNING_MCP_GROUPS.has(normalized)) {
          throw new Error(t('error.planningMcpGroups'))
        }
        if (seen.has(normalized)) continue
        seen.add(normalized)
        out.push(normalized)
        if (out.length > MAX_PLANNING_MCP_GROUPS) {
          throw new Error(t('error.planningMcpGroups'))
        }
      }
      return out
    }

    function parseAdvisorLensesDraft(raw, t = createLocalTranslator('en')) {
      if (raw === undefined || raw === null) return DEFAULTS.advisorLenses
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed || trimmed.toLowerCase() === 'auto') return 'auto'
        const parts = trimmed.split(/[\s,]+/)
        const out = []
        const seen = new Set()
        for (const part of parts) {
          const rawKey = part.trim().toLowerCase()
          if (!rawKey) continue
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || !ADVISOR_LENS_OPTIONS.includes(lens)) {
            throw new Error(t('error.advisorLenses'))
          }
          if (seen.has(lens)) continue
          seen.add(lens)
          out.push(lens)
        }
        if (out.length === 0) throw new Error(t('error.advisorLenses'))
        return out
      }
      if (Array.isArray(raw)) {
        const out = []
        const seen = new Set()
        for (const item of raw) {
          const rawKey = String(item ?? '').trim().toLowerCase()
          if (!rawKey) continue
          const lens = ADVISOR_LENS_ALIASES[rawKey] ?? null
          if (!lens || !ADVISOR_LENS_OPTIONS.includes(lens)) {
            throw new Error(t('error.advisorLenses'))
          }
          if (seen.has(lens)) continue
          seen.add(lens)
          out.push(lens)
        }
        if (out.length === 0) throw new Error(t('error.advisorLenses'))
        return out
      }
      throw new Error(t('error.advisorLenses'))
    }

    function splitUnquotedCommas(line) {
      const parts = []
      let current = ''
      let quote = null
      let escaped = false
      for (let index = 0; index < line.length; index++) {
        const ch = line[index]
        if (escaped) {
          current += ch
          escaped = false
          continue
        }
        if (ch === '\\') {
          current += ch
          escaped = true
          continue
        }
        if (quote) {
          if (ch === quote) quote = null
          current += ch
          continue
        }
        if (ch === '\'' || ch === '"') {
          quote = ch
          current += ch
          continue
        }
        if (ch === ',') {
          parts.push(current)
          current = ''
          continue
        }
        current += ch
      }
      parts.push(current)
      return parts
    }

    function parseGateCommandsDraft(raw, t = createLocalTranslator('en')) {
      if (raw === undefined || raw === null) return []
      const candidates = []
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item !== 'string' || /[\r\n\0]/.test(item)) {
            throw new Error(t('error.gateCommands'))
          }
          const trimmed = item.trim()
          if (trimmed) candidates.push(trimmed)
        }
      } else if (typeof raw === 'string') {
        if (raw.includes('\0')) throw new Error(t('error.gateCommands'))
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trim()) continue
          for (const segment of splitUnquotedCommas(line)) {
            const trimmed = segment.trim()
            if (trimmed) candidates.push(trimmed)
          }
        }
      } else {
        throw new Error(t('error.gateCommands'))
      }
      const seen = new Set()
      const out = []
      for (const cmd of candidates) {
        if (cmd.length > MAX_GATE_COMMAND_CHARS || /[\r\n\0]/.test(cmd)) {
          throw new Error(t('error.gateCommands'))
        }
        if (seen.has(cmd)) continue
        seen.add(cmd)
        out.push(cmd)
        if (out.length > MAX_GATE_COMMANDS) {
          throw new Error(t('error.gateCommands'))
        }
      }
      return out
    }

    function sameRouteDraft(left, right) {
      return Boolean(left && right)
        && left.provider === right.provider
        && left.model === right.model
        && left.reasoningEffort === right.reasoningEffort
    }

    function sameDraft(left, right) {
      return Boolean(left && right) && JSON.stringify(left) === JSON.stringify(right)
    }

    function groupOf(groups, provider) {
      return Array.isArray(groups) ? groups.find(group => group.id === provider) : undefined
    }

    function modelOf(group, model) {
      return group?.models?.find(entry => entry.id === model)
    }

    function effortLabel(reasoning, id) {
      const effort = reasoning?.efforts?.find(entry => entry.id === id)
      return effort ? effort.name : id
    }

    function parseStrictInt(raw) {
      if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : NaN
      const text = String(raw ?? '').trim()
      if (!/^\d+$/.test(text)) return NaN
      const num = Number(text)
      return Number.isSafeInteger(num) ? num : NaN
    }

    /** Validate reasoningEffort values against live model catalog when catalog is ready. */
    function validateDraftEfforts(draft, groups, t = createLocalTranslator('en')) {
      const check = (label, route) => {
        const provider = String(route.provider ?? '').trim()
        const modelId = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if (!effort) return null
        const group = groupOf(groups, provider)
        const model = modelOf(group, modelId)
        const efforts = model?.reasoning?.efforts ?? []
        if (model && efforts.some(entry => entry.id === effort)) return null
        return { provider, model: modelId, effort, label }
      }
      for (const role of ROLES) {
        const route = draft?.[role]
        if (!route) continue
        const bad = check(role, route)
        if (bad) return t('error.unsupportedEffort', { role, effort: bad.effort, provider: bad.provider, model: bad.model })
      }
      for (const role of ['advisor', 'planCritic', 'scrutinyValidator', 'userTestingValidator']) {
        const route = draft?.[role]
        if (!route) continue
        const bad = check(role, route)
        if (bad) return t('error.unsupportedEffort', { role, effort: bad.effort, provider: bad.provider, model: bad.model })
      }
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      for (let index = 0; index < pool.length; index++) {
        const bad = check(`#${index + 1}`, pool[index] ?? {})
        if (bad) {
          return t('error.unsupportedPoolEffort', {
            priority: index + 1,
            effort: bad.effort,
            provider: bad.provider,
            model: bad.model,
          })
        }
      }
      return null
    }

    // Mirror of pool.js (browser-safe, no Node imports).
    function computePoolAllocation(tiers, totalSlots, mode) {
      const list = Array.isArray(tiers) ? tiers : []
      const counts = list.map(() => 0)
      const slots = Number.isSafeInteger(totalSlots) && totalSlots > 0 ? totalSlots : 0
      const enabled = list
        .map((tier, index) => ({ tier, index }))
        .filter(({ tier }) => tier && Number.isSafeInteger(tier.weight) && tier.weight > 0 && tier.degraded !== true)
      if (enabled.length === 0 || slots === 0) return counts
      const hamilton = (weights, remainingSlots) => {
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        const out = weights.map(() => 0)
        if (total <= 0 || remainingSlots <= 0) return out
        const exact = weights.map(weight => (remainingSlots * weight) / total)
        let assigned = 0
        for (let i = 0; i < exact.length; i++) {
          out[i] = Math.floor(exact[i])
          assigned += out[i]
        }
        let remainder = remainingSlots - assigned
        const order = exact
          .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
          .sort((left, right) => right.remainder - left.remainder || left.index - right.index)
        for (let i = 0; i < order.length && remainder > 0; i++) {
          out[order[i].index]++
          remainder--
        }
        return out
      }
      if (mode === 'priority') {
        let remaining = slots
        for (const { tier, index } of enabled) {
          const take = Math.min(tier.weight, remaining)
          counts[index] = take
          remaining -= take
          if (remaining <= 0) break
        }
        if (remaining > 0) {
          const extra = hamilton(enabled.map(({ tier }) => tier.weight), remaining)
          enabled.forEach(({ index }, offset) => { counts[index] += extra[offset] })
        }
        return counts
      }
      const allocated = hamilton(enabled.map(({ tier }) => tier.weight), slots)
      enabled.forEach(({ index }, offset) => { counts[index] = allocated[offset] })
      return counts
    }

    function poolTierLabel(tier) {
      return `${tier.provider || '?'}/${tier.model || '?'}${tier.reasoningEffort ? `@${tier.reasoningEffort}` : ''}`
    }

    function poolPreview(draft, slots, t) {
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      const tiers = pool.map(tier => ({
        ...tier,
        provider: String(tier.provider ?? '').trim(),
        model: String(tier.model ?? '').trim(),
        weight: parseStrictInt(tier.weight === undefined ? 1 : tier.weight),
      }))
      const counts = computePoolAllocation(tiers, slots, draft?.workerPoolMode)
      const parts = []
      tiers.forEach((tier, index) => {
        if (counts[index] <= 0) return
        parts.push(t('pool.previewItem', {
          priority: index + 1,
          model: poolTierLabel(tier),
          count: counts[index],
        }))
      })
      return parts.length ? parts.join(' · ') : t('pool.previewEmpty')
    }

    function normalizePoolDraft(draft, t = createLocalTranslator('en')) {
      const raw = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      if (raw.length > MAX_POOL_TIERS) throw new Error(t('error.poolTooMany', { max: MAX_POOL_TIERS }))
      return raw.map((tier, index) => {
        const provider = String(tier?.provider ?? '').trim()
        const model = String(tier?.model ?? '').trim()
        const reasoningEffort = String(tier?.reasoningEffort ?? '').trim()
        if (!provider || !model) {
          throw new Error(t('error.poolRouteIncomplete', { priority: index + 1 }))
        }
        const weight = parseStrictInt(tier?.weight === undefined ? 1 : tier.weight)
        if (!Number.isSafeInteger(weight) || weight < 0 || weight > MAX_POOL_WEIGHT) {
          throw new Error(t('error.poolWeight', { priority: index + 1, max: MAX_POOL_WEIGHT }))
        }
        return {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          weight,
        }
      })
    }

    /**
     * Build one atomic settings mutation from staged values.
     * When `baseDraft` is supplied, only changed roles/fields are emitted.
     */
    function operations(draft, baseDraft = null, t = createLocalTranslator('en')) {
      const ops = []
      for (const role of ROLES) {
        const route = draft[role] ?? { provider: '', model: '', reasoningEffort: '' }
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if ((provider || model || effort) && (!provider || !model)) {
          throw new Error(t('error.routeIncomplete', { role }))
        }
        if (baseDraft && sameRouteDraft(route, baseDraft[role])) continue
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          continue
        }
        ops.push({ op: 'set', path: [role, 'provider'], value: provider })
        ops.push({ op: 'set', path: [role, 'model'], value: model })
        ops.push(effort
          ? { op: 'set', path: [role, 'reasoningEffort'], value: effort }
          : { op: 'unset', path: [role, 'reasoningEffort'] })
      }

      for (const role of ['advisor', 'scrutinyValidator', 'userTestingValidator']) {
        const ownRoute = draft[role]
        const route = role === 'advisor'
          && (!ownRoute || (!ownRoute.provider && !ownRoute.model && !ownRoute.reasoningEffort))
          && draft.planCritic
          && (draft.planCritic.provider || draft.planCritic.model || draft.planCritic.reasoningEffort)
          ? draft.planCritic
          : (ownRoute ?? { provider: '', model: '', reasoningEffort: '' })
        const provider = String(route.provider ?? '').trim()
        const model = String(route.model ?? '').trim()
        const effort = String(route.reasoningEffort ?? '').trim()
        if ((provider || model || effort) && (!provider || !model)) {
          throw new Error(t('error.routeIncomplete', { role }))
        }
        const baseRoute = role === 'advisor'
          ? (baseDraft?.advisor ?? baseDraft?.planCritic)
          : baseDraft?.[role]
        if (baseDraft && sameRouteDraft(route, baseRoute)) continue
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          if (role === 'advisor' && baseDraft) {
            ops.push({ op: 'unset', path: ['planCritic'] })
          }
          continue
        }
        ops.push({ op: 'set', path: [role, 'provider'], value: provider })
        ops.push({ op: 'set', path: [role, 'model'], value: model })
        ops.push(effort
          ? { op: 'set', path: [role, 'reasoningEffort'], value: effort }
          : { op: 'unset', path: [role, 'reasoningEffort'] })
      }

      const validatorMode = draft.validatorMode === 'single' ? 'single' : 'dual'
      const baseValidatorMode = baseDraft?.validatorMode === 'single' ? 'single' : 'dual'
      if (!baseDraft || validatorMode !== baseValidatorMode) {
        ops.push({ op: 'set', path: ['validatorMode'], value: validatorMode })
      }

      const pool = normalizePoolDraft(draft, t)
      const basePool = baseDraft ? normalizePoolDraft(baseDraft, t) : null
      if (!baseDraft || JSON.stringify(pool) !== JSON.stringify(basePool)) {
        ops.push({ op: 'set', path: ['workerPool'], value: pool })
      }
      const poolMode = POOL_MODES.includes(draft.workerPoolMode) ? draft.workerPoolMode : 'weighted'
      const basePoolMode = POOL_MODES.includes(baseDraft?.workerPoolMode) ? baseDraft.workerPoolMode : 'weighted'
      if (!baseDraft || poolMode !== basePoolMode) {
        ops.push({ op: 'set', path: ['workerPoolMode'], value: poolMode })
      }

      const maxWorkers = parseStrictInt(draft.maxWorkers)
      if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 8) {
        throw new Error(t('error.maxWorkers'))
      }
      if (!baseDraft || String(draft.maxWorkers) !== String(baseDraft.maxWorkers)) {
        ops.push({ op: 'set', path: ['maxWorkers'], value: maxWorkers })
      }

      const workerTimeoutMs = draft.workerTimeoutMs === undefined
        ? DEFAULTS.workerTimeoutMs
        : parseStrictInt(draft.workerTimeoutMs)
      if (!Number.isSafeInteger(workerTimeoutMs)
        || (workerTimeoutMs !== 0 && (workerTimeoutMs < MIN_TIMEOUT_MS || workerTimeoutMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.workerTimeoutMs'))
      }
      if (baseDraft ? String(draft.workerTimeoutMs) !== String(baseDraft.workerTimeoutMs) : workerTimeoutMs !== DEFAULTS.workerTimeoutMs) {
        ops.push({ op: 'set', path: ['workerTimeoutMs'], value: workerTimeoutMs })
      }

      const workerSoftWrapUpLeadMs = draft.workerSoftWrapUpLeadMs === undefined
        ? DEFAULTS.workerSoftWrapUpLeadMs
        : parseStrictInt(draft.workerSoftWrapUpLeadMs)
      if (!Number.isSafeInteger(workerSoftWrapUpLeadMs)
        || (workerSoftWrapUpLeadMs !== 0
          && (workerSoftWrapUpLeadMs < MIN_WORKER_SOFT_WRAP_UP_LEAD_MS || workerSoftWrapUpLeadMs > MAX_WORKER_SOFT_WRAP_UP_LEAD_MS))) {
        throw new Error(t('error.workerSoftWrapUpLeadMs'))
      }
      if (baseDraft
        ? String(draft.workerSoftWrapUpLeadMs ?? DEFAULTS.workerSoftWrapUpLeadMs) !== String(baseDraft.workerSoftWrapUpLeadMs ?? DEFAULTS.workerSoftWrapUpLeadMs)
        : workerSoftWrapUpLeadMs !== DEFAULTS.workerSoftWrapUpLeadMs) {
        ops.push({ op: 'set', path: ['workerSoftWrapUpLeadMs'], value: workerSoftWrapUpLeadMs })
      }

      const validatorTimeoutMs = draft.validatorTimeoutMs === undefined
        ? DEFAULTS.validatorTimeoutMs
        : parseStrictInt(draft.validatorTimeoutMs)
      if (!Number.isSafeInteger(validatorTimeoutMs)
        || (validatorTimeoutMs !== 0 && (validatorTimeoutMs < MIN_TIMEOUT_MS || validatorTimeoutMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.validatorTimeoutMs'))
      }
      if (baseDraft ? String(draft.validatorTimeoutMs) !== String(baseDraft.validatorTimeoutMs) : validatorTimeoutMs !== DEFAULTS.validatorTimeoutMs) {
        ops.push({ op: 'set', path: ['validatorTimeoutMs'], value: validatorTimeoutMs })
      }

      const reviewTimeoutMs = draft.reviewTimeoutMs === undefined
        ? DEFAULTS.reviewTimeoutMs
        : parseStrictInt(draft.reviewTimeoutMs)
      if (!Number.isSafeInteger(reviewTimeoutMs)
        || (reviewTimeoutMs !== 0 && (reviewTimeoutMs < MIN_REVIEW_TIMEOUT_MS || reviewTimeoutMs > MAX_REVIEW_TIMEOUT_MS))) {
        throw new Error(t('error.reviewTimeoutMs'))
      }
      if (baseDraft ? String(draft.reviewTimeoutMs) !== String(baseDraft.reviewTimeoutMs) : reviewTimeoutMs !== DEFAULTS.reviewTimeoutMs) {
        ops.push({ op: 'set', path: ['reviewTimeoutMs'], value: reviewTimeoutMs })
      }

      const disposeGraceMs = draft.disposeGraceMs === undefined
        ? DEFAULTS.disposeGraceMs
        : parseStrictInt(draft.disposeGraceMs)
      if (!Number.isSafeInteger(disposeGraceMs)
        || disposeGraceMs < MIN_DISPOSE_GRACE_MS || disposeGraceMs > MAX_DISPOSE_GRACE_MS) {
        throw new Error(t('error.disposeGraceMs'))
      }
      if (baseDraft ? String(draft.disposeGraceMs) !== String(baseDraft.disposeGraceMs) : disposeGraceMs !== DEFAULTS.disposeGraceMs) {
        ops.push({ op: 'set', path: ['disposeGraceMs'], value: disposeGraceMs })
      }

      const autoEnableTeams = draft.autoEnableTeams === undefined ? DEFAULTS.autoEnableTeams : draft.autoEnableTeams
      if (typeof autoEnableTeams !== 'boolean') {
        throw new Error(t('error.autoEnableTeams'))
      }
      if (baseDraft ? autoEnableTeams !== baseDraft.autoEnableTeams : autoEnableTeams !== DEFAULTS.autoEnableTeams) {
        ops.push({ op: 'set', path: ['autoEnableTeams'], value: autoEnableTeams })
      }

      const stateTtlDays = draft.stateTtlDays === undefined
        ? DEFAULTS.stateTtlDays
        : parseStrictInt(draft.stateTtlDays)
      if (!Number.isSafeInteger(stateTtlDays) || stateTtlDays < 0 || stateTtlDays > MAX_STATE_TTL_DAYS) {
        throw new Error(t('error.stateTtlDays'))
      }
      if (baseDraft ? String(draft.stateTtlDays) !== String(baseDraft.stateTtlDays) : stateTtlDays !== DEFAULTS.stateTtlDays) {
        ops.push({ op: 'set', path: ['stateTtlDays'], value: stateTtlDays })
      }

      const maxValidationRounds = draft.maxValidationRounds === undefined
        ? DEFAULTS.maxValidationRounds
        : parseStrictInt(draft.maxValidationRounds)
      if (!Number.isSafeInteger(maxValidationRounds)
        || maxValidationRounds < MIN_VALIDATION_ROUNDS
        || maxValidationRounds > MAX_VALIDATION_ROUNDS) {
        throw new Error(t('error.maxValidationRounds'))
      }
      if (baseDraft
        ? String(draft.maxValidationRounds) !== String(baseDraft.maxValidationRounds)
        : maxValidationRounds !== DEFAULTS.maxValidationRounds) {
        ops.push({ op: 'set', path: ['maxValidationRounds'], value: maxValidationRounds })
      }

      const validationBudgetScope = BUDGET_SCOPES.includes(draft.validationBudgetScope)
        ? draft.validationBudgetScope
        : 'milestone'
      const baseBudgetScope = BUDGET_SCOPES.includes(baseDraft?.validationBudgetScope)
        ? baseDraft.validationBudgetScope
        : 'milestone'
      if (!baseDraft || validationBudgetScope !== baseBudgetScope) {
        ops.push({ op: 'set', path: ['validationBudgetScope'], value: validationBudgetScope })
      }

      const enforceSessionModelPolicy = draft.enforceSessionModelPolicy === undefined
        ? DEFAULTS.enforceSessionModelPolicy
        : draft.enforceSessionModelPolicy
      if (typeof enforceSessionModelPolicy !== 'boolean') {
        throw new Error(t('error.enforceSessionModelPolicy'))
      }
      if (baseDraft
        ? enforceSessionModelPolicy !== baseDraft.enforceSessionModelPolicy
        : enforceSessionModelPolicy !== DEFAULTS.enforceSessionModelPolicy) {
        ops.push({ op: 'set', path: ['enforceSessionModelPolicy'], value: enforceSessionModelPolicy })
      }

      const toolIsolation = TOOL_ISOLATION_MODES.includes(draft.toolIsolation)
        ? draft.toolIsolation
        : DEFAULTS.toolIsolation
      const baseToolIsolation = TOOL_ISOLATION_MODES.includes(baseDraft?.toolIsolation)
        ? baseDraft.toolIsolation
        : DEFAULTS.toolIsolation
      if (baseDraft ? toolIsolation !== baseToolIsolation : toolIsolation !== DEFAULTS.toolIsolation) {
        ops.push({ op: 'set', path: ['toolIsolation'], value: toolIsolation })
      }

      const leadAutoApproveSensitive = draft.leadAutoApproveSensitive === undefined
        ? DEFAULTS.leadAutoApproveSensitive
        : draft.leadAutoApproveSensitive
      if (typeof leadAutoApproveSensitive !== 'boolean') {
        throw new Error(t('error.leadAutoApproveSensitive'))
      }
      if (baseDraft
        ? leadAutoApproveSensitive !== baseDraft.leadAutoApproveSensitive
        : leadAutoApproveSensitive !== DEFAULTS.leadAutoApproveSensitive) {
        ops.push({ op: 'set', path: ['leadAutoApproveSensitive'], value: leadAutoApproveSensitive })
      }

      const capabilityCurator = CAPABILITY_CURATOR_MODES.includes(draft.capabilityCurator)
        ? draft.capabilityCurator
        : DEFAULTS.capabilityCurator
      const baseCapabilityCurator = CAPABILITY_CURATOR_MODES.includes(baseDraft?.capabilityCurator)
        ? baseDraft.capabilityCurator
        : DEFAULTS.capabilityCurator
      if (baseDraft ? capabilityCurator !== baseCapabilityCurator : capabilityCurator !== DEFAULTS.capabilityCurator) {
        ops.push({ op: 'set', path: ['capabilityCurator'], value: capabilityCurator })
      }

      const repoMirrorMode = REPO_MIRROR_MODES.includes(draft.repoMirrorMode)
        ? draft.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      const baseRepoMirrorMode = REPO_MIRROR_MODES.includes(baseDraft?.repoMirrorMode)
        ? baseDraft.repoMirrorMode
        : DEFAULTS.repoMirrorMode
      if (baseDraft ? repoMirrorMode !== baseRepoMirrorMode : repoMirrorMode !== DEFAULTS.repoMirrorMode) {
        ops.push({ op: 'set', path: ['repoMirrorMode'], value: repoMirrorMode })
      }

      const repoMirrorMaxKeep = draft.repoMirrorMaxKeep === undefined
        ? DEFAULTS.repoMirrorMaxKeep
        : parseStrictInt(draft.repoMirrorMaxKeep)
      if (!Number.isSafeInteger(repoMirrorMaxKeep)
        || repoMirrorMaxKeep < MIN_REPO_MIRROR_MAX_KEEP
        || repoMirrorMaxKeep > MAX_REPO_MIRROR_MAX_KEEP) {
        throw new Error(t('error.repoMirrorMaxKeep'))
      }
      if (baseDraft
        ? String(draft.repoMirrorMaxKeep) !== String(baseDraft.repoMirrorMaxKeep)
        : repoMirrorMaxKeep !== DEFAULTS.repoMirrorMaxKeep) {
        ops.push({ op: 'set', path: ['repoMirrorMaxKeep'], value: repoMirrorMaxKeep })
      }

      const fsInspectFallback = FS_INSPECT_FALLBACK_MODES.includes(draft.fsInspectFallback)
        ? draft.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      const baseFsInspectFallback = FS_INSPECT_FALLBACK_MODES.includes(baseDraft?.fsInspectFallback)
        ? baseDraft.fsInspectFallback
        : DEFAULTS.fsInspectFallback
      if (baseDraft
        ? fsInspectFallback !== baseFsInspectFallback
        : fsInspectFallback !== DEFAULTS.fsInspectFallback) {
        ops.push({ op: 'set', path: ['fsInspectFallback'], value: fsInspectFallback })
      }

      const planningDepth = PLANNING_DEPTH_MODES.includes(draft.planningDepth)
        ? draft.planningDepth
        : DEFAULTS.planningDepth
      const basePlanningDepth = PLANNING_DEPTH_MODES.includes(baseDraft?.planningDepth)
        ? baseDraft.planningDepth
        : DEFAULTS.planningDepth
      if (baseDraft
        ? planningDepth !== basePlanningDepth
        : planningDepth !== DEFAULTS.planningDepth) {
        ops.push({ op: 'set', path: ['planningDepth'], value: planningDepth })
      }

      const rawAdvisorMode = draft.advisorMode !== undefined ? draft.advisorMode : draft.planCriticMode
      const advisorMode = rawAdvisorMode ?? DEFAULTS.advisorMode
      if (!ADVISOR_MODES.includes(advisorMode)) {
        throw new Error(t('error.advisorMode'))
      }
      const baseRawAdvisorMode = baseDraft?.advisorMode !== undefined ? baseDraft.advisorMode : baseDraft?.planCriticMode
      const baseAdvisorMode = ADVISOR_MODES.includes(baseRawAdvisorMode) ? baseRawAdvisorMode : DEFAULTS.advisorMode
      if (baseDraft ? advisorMode !== baseAdvisorMode : advisorMode !== DEFAULTS.advisorMode) {
        ops.push({ op: 'set', path: ['advisorMode'], value: advisorMode })
        if (baseDraft && advisorMode === DEFAULTS.advisorMode) {
          ops.push({ op: 'unset', path: ['planCriticMode'] })
        }
      }

      const rawMaxAdvisorRounds = draft.maxAdvisorRounds !== undefined ? draft.maxAdvisorRounds : draft.maxPlanCriticRounds
      const maxAdvisorRounds = rawMaxAdvisorRounds === undefined
        ? DEFAULTS.maxAdvisorRounds
        : parseStrictInt(rawMaxAdvisorRounds)
      if (!Number.isSafeInteger(maxAdvisorRounds)
        || maxAdvisorRounds < MIN_ADVISOR_ROUNDS
        || maxAdvisorRounds > MAX_ADVISOR_ROUNDS) {
        throw new Error(t('error.maxAdvisorRounds'))
      }
      const rawBaseMaxAdvisorRounds = baseDraft?.maxAdvisorRounds !== undefined ? baseDraft.maxAdvisorRounds : baseDraft?.maxPlanCriticRounds
      if (baseDraft
        ? String(rawMaxAdvisorRounds ?? DEFAULTS.maxAdvisorRounds) !== String(rawBaseMaxAdvisorRounds ?? DEFAULTS.maxAdvisorRounds)
        : maxAdvisorRounds !== DEFAULTS.maxAdvisorRounds) {
        ops.push({ op: 'set', path: ['maxAdvisorRounds'], value: maxAdvisorRounds })
        if (baseDraft && maxAdvisorRounds === DEFAULTS.maxAdvisorRounds) {
          ops.push({ op: 'unset', path: ['maxPlanCriticRounds'] })
        }
      }

      const advisorLenses = parseAdvisorLensesDraft(draft.advisorLenses, t)
      let baseAdvisorLenses = DEFAULTS.advisorLenses
      if (baseDraft) {
        try {
          baseAdvisorLenses = parseAdvisorLensesDraft(baseDraft.advisorLenses, t)
        } catch {
          baseAdvisorLenses = null
        }
      }
      if (JSON.stringify(advisorLenses) !== JSON.stringify(baseAdvisorLenses)) {
        ops.push({ op: 'set', path: ['advisorLenses'], value: advisorLenses })
      }

      const planningMcpGroups = parsePlanningMcpGroupsDraft(draft.planningMcpGroups, t)
      let basePlanningMcpGroups = DEFAULTS.planningMcpGroups
      if (baseDraft) {
        try {
          basePlanningMcpGroups = parsePlanningMcpGroupsDraft(baseDraft.planningMcpGroups, t)
        } catch {
          basePlanningMcpGroups = null
        }
      }
      if (JSON.stringify(planningMcpGroups) !== JSON.stringify(basePlanningMcpGroups)) {
        ops.push({ op: 'set', path: ['planningMcpGroups'], value: planningMcpGroups })
      }

      const gateCommands = parseGateCommandsDraft(draft.gateCommands, t)
      let baseGateCommands = DEFAULTS.gateCommands
      if (baseDraft) {
        try {
          baseGateCommands = parseGateCommandsDraft(baseDraft.gateCommands, t)
        } catch {
          baseGateCommands = null
        }
      }
      if (JSON.stringify(gateCommands) !== JSON.stringify(baseGateCommands)) {
        ops.push({ op: 'set', path: ['gateCommands'], value: gateCommands })
      }

      const stallAutoAbortMs = draft.stallAutoAbortMs === undefined
        ? DEFAULTS.stallAutoAbortMs
        : parseStrictInt(draft.stallAutoAbortMs)
      if (!Number.isSafeInteger(stallAutoAbortMs)
        || (stallAutoAbortMs !== 0 && (stallAutoAbortMs < MIN_TIMEOUT_MS || stallAutoAbortMs > MAX_TIMEOUT_MS))) {
        throw new Error(t('error.stallAutoAbortMs'))
      }
      if (baseDraft
        ? String(draft.stallAutoAbortMs) !== String(baseDraft.stallAutoAbortMs)
        : stallAutoAbortMs !== DEFAULTS.stallAutoAbortMs) {
        ops.push({ op: 'set', path: ['stallAutoAbortMs'], value: stallAutoAbortMs })
      }

      for (const spec of GLOBAL_ADVANCED_INT_FIELDS) {
        const rawSpecVal = draft[spec.key] !== undefined
          ? draft[spec.key]
          : (spec.legacyKey ? draft[spec.legacyKey] : undefined)
        const val = rawSpecVal === undefined
          ? DEFAULTS[spec.key]
          : parseStrictInt(rawSpecVal)
        if (!Number.isSafeInteger(val) || val < spec.min || val > spec.max) {
          throw new Error(t(`error.${spec.key}`))
        }
        const rawBaseSpecVal = baseDraft
          ? (baseDraft[spec.key] !== undefined ? baseDraft[spec.key] : (spec.legacyKey ? baseDraft[spec.legacyKey] : undefined))
          : undefined
        if (baseDraft
          ? String(rawSpecVal ?? DEFAULTS[spec.key]) !== String(rawBaseSpecVal ?? DEFAULTS[spec.key])
          : val !== DEFAULTS[spec.key]) {
          ops.push({ op: 'set', path: [spec.key], value: val })
          if (baseDraft && spec.legacyKey && val === DEFAULTS[spec.key]) {
            ops.push({ op: 'unset', path: [spec.legacyKey] })
          }
        }
      }

      return ops
    }

    const PROJECT_OVERRIDE_SET = new Set(PROJECT_OVERRIDE_KEYS)

    /**
     * Build minimal per-project overrides object relative to Global Default draft.
     * Reuses `operations()` so route, pool, range, and boolean validation stay single-sourced,
     * while restricting output strictly to `PROJECT_OVERRIDE_KEYS` (29 allowed project fields).
     */
    function buildWorkspaceOverrides(draft, globalDraft = null, t = createLocalTranslator('en')) {
      const reference = globalDraft ?? toDraft({})
      const scopedDraft = { ...draft }
      for (const key of Object.keys(DEFAULTS)) {
        if (!PROJECT_OVERRIDE_SET.has(key)) scopedDraft[key] = reference[key]
      }
      const ops = operations(scopedDraft, reference, t)
      const overrides = {}
      const roleKeys = new Set([...ROLES, 'advisor', 'scrutinyValidator', 'userTestingValidator'])
      const touchedRoles = new Set()
      for (const op of ops) {
        if (!Array.isArray(op?.path) || op.path.length === 0) continue
        const key = op.path[0]
        if (!PROJECT_OVERRIDE_SET.has(key)) continue
        if (roleKeys.has(key)) {
          touchedRoles.add(key)
          continue
        }
        if (op.op === 'set' && op.path.length === 1) {
          overrides[key] = op.value
        }
      }
      // Backend `validateWorkspaceOverrides` -> `normalizeConfig` requires complete
      // `{ provider, model, reasoningEffort? }` (or `{}` to inherit Lead/session),
      // so emit the full route object whenever any field of a role changed.
      for (const key of touchedRoles) {
        const route = scopedDraft[key]
        const provider = typeof route?.provider === 'string' ? route.provider.trim() : ''
        const model = typeof route?.model === 'string' ? route.model.trim() : ''
        const reasoningEffort = typeof route?.reasoningEffort === 'string' ? route.reasoningEffort.trim() : ''
        overrides[key] = provider && model
          ? { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
          : {}
      }
      return overrides
    }

    function useCatalog(ctx) {
      const [catalog, setCatalog] = React.useState({ status: 'loading', groups: [], failures: [] })
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)

      React.useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      const load = React.useCallback(async () => {
        const reqId = ++reqIdRef.current
        setCatalog(current => ({ ...current, status: 'loading' }))
        try {
          const remoteModels = readService(ctx, 'remote.models')
          const remote = readService(ctx, 'remote')
          const remoteSession = readService(ctx, 'remote.session')
          const fetchCatalog = typeof remoteModels?.catalog === 'function'
            ? () => remoteModels.catalog()
            : (typeof remote?.models?.catalog === 'function'
              ? () => remote.models.catalog()
              : (typeof remoteSession?.modelCatalog === 'function'
                ? () => remoteSession.modelCatalog()
                : (typeof remote?.session?.modelCatalog === 'function'
                  ? () => remote.session.modelCatalog()
                  : null)))
          if (!fetchCatalog) throw new Error('model catalog remote unavailable')
          const response = await fetchCatalog()
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          if (response?.ok) {
            setCatalog({
              status: 'ready',
              groups: response.value?.groups ?? [],
              failures: response.value?.failures ?? [],
            })
          } else {
            setCatalog(current => ({
              status: 'error',
              groups: current.groups,
              failures: current.failures,
            }))
          }
        } catch {
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          setCatalog(current => ({
            status: 'error',
            groups: current.groups,
            failures: current.failures,
          }))
        }
      }, [ctx])

      React.useEffect(() => { void load() }, [load])

      React.useEffect(() => {
        const disposers = []
        if (typeof ctx.remote?.$on === 'function') {
          for (const event of ['llm/adapters-updated', 'llm/models-updated']) {
            disposers.push(ctx.remote.$on(event, load))
          }
        }
        if (typeof ctx.on === 'function') {
          disposers.push(ctx.on('connection/reset', load))
        }
        return () => disposers.forEach(dispose => { try { dispose?.() } catch { /* late unload */ } })
      }, [ctx, load])

      return { ...catalog, reload: load }
    }

    const ROUTE_POLICY_ROUTE = '/api/mission-pilot/route-policy'

    /**
     * Read the active session's recorded child-route allowlist alongside the
     * profile-level subagent model-selection setting. Only used to explain
     * configuration choices: the Host still owns preflight decisions.
     */
    function useRoutePolicy(ctx) {
      const empty = {
        status: 'unavailable',
        sessionId: null,
        sessionPolicyAvailable: false,
        sessionPolicy: null,
        sessionRoute: null,
        setting: null,
      }
      const [state, setState] = React.useState({ ...empty, status: 'loading' })
      const reqIdRef = React.useRef(0)
      const mountedRef = React.useRef(true)
      const abortRef = React.useRef(null)
      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          try { abortRef.current?.abort?.() } catch { /* ignore */ }
          abortRef.current = null
        }
      }, [])
      const load = React.useCallback(async () => {
        const reqId = ++reqIdRef.current
        try { abortRef.current?.abort?.() } catch { /* ignore */ }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        const rawKey = readService(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
        const activeSessionId = typeof rawKey === 'string' && rawKey ? rawKey : null
        try {
          if (typeof fetch !== 'function') {
            if (mountedRef.current && reqIdRef.current === reqId) setState(empty)
            return
          }
          const response = await fetch(resolveMissionApiUrl(ROUTE_POLICY_ROUTE), {
            method: 'POST',
            credentials: 'same-origin',
            ...(controller ? { signal: controller.signal } : {}),
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(activeSessionId ? { sessionId: activeSessionId } : {}),
          })
          const result = await response.json()
          if (!mountedRef.current || reqIdRef.current !== reqId) return
          if (!response.ok || !result?.ok) {
            setState(empty)
            return
          }
          const value = result.value ?? {}
          const resolvedSessionId = typeof value.sessionId === 'string' && value.sessionId
            ? value.sessionId
            : activeSessionId
          const sessionPolicy = Array.isArray(value.sessionPolicy) ? value.sessionPolicy : null
          const sessionRoute = value.sessionRoute && typeof value.sessionRoute === 'object'
            ? value.sessionRoute
            : null
          const sessionPolicyAvailable = typeof value.sessionPolicyAvailable === 'boolean'
            ? value.sessionPolicyAvailable
            : Boolean(sessionPolicy !== null || sessionRoute !== null)
          setState({
            status: 'ready',
            sessionId: resolvedSessionId,
            sessionPolicyAvailable,
            sessionPolicy,
            sessionRoute,
            setting: value.setting ?? null,
          })
        } catch {
          if (mountedRef.current && reqIdRef.current === reqId) setState(empty)
        }
      }, [ctx])
      React.useEffect(() => { void load() }, [load])
      React.useEffect(() => {
        const disposers = []
        if (typeof ctx?.on === 'function') {
          disposers.push(ctx.on('connection/reset', load))
        }
        const currentStore = readService(ctx, 'uiSession')?.adapter?.current
        if (typeof currentStore?.subscribe === 'function') {
          disposers.push(currentStore.subscribe(load))
        }
        return () => disposers.forEach(dispose => { try { dispose?.() } catch { /* late unload */ } })
      }, [ctx, load])
      return { ...state, reload: load }
    }

    function hasConfiguredRoute(route) {
      return Boolean(route && (route.provider || route.model))
    }

    /** Effective route of one role, following the documented inheritance chain. */
    function effectiveRoute(draft, role) {
      const own = role === 'advisor' || role === 'planCritic'
        ? (hasConfiguredRoute(draft?.advisor) ? draft.advisor : draft?.planCritic)
        : draft?.[role]
      if (hasConfiguredRoute(own)) return own
      if (role === 'lead') return null
      if (role === 'worker' || role === 'validator') {
        return hasConfiguredRoute(draft?.lead) ? draft.lead : null
      }
      if (role === 'advisor' || role === 'planCritic') {
        if (hasConfiguredRoute(draft?.scrutinyValidator)) return draft.scrutinyValidator
        if (hasConfiguredRoute(draft?.validator)) return draft.validator
        return hasConfiguredRoute(draft?.lead) ? draft.lead : null
      }
      if (hasConfiguredRoute(draft?.validator)) return draft.validator
      return hasConfiguredRoute(draft?.lead) ? draft.lead : null
    }

    /** Validator/Worker model collisions worth surfacing before saving. */
    function validatorCollisions(draft, t) {
      const workerRoutes = []
      const pool = Array.isArray(draft?.workerPool) ? draft.workerPool : []
      for (const tier of pool) {
        if (!tier?.provider || !tier?.model) continue
        if (parseStrictInt(tier.weight === undefined ? 1 : tier.weight) <= 0) continue
        workerRoutes.push({ provider: tier.provider, model: tier.model })
      }
      if (workerRoutes.length === 0) {
        const fallback = effectiveRoute(draft, 'worker')
        if (fallback?.provider && fallback?.model) workerRoutes.push(fallback)
      }
      // One warning per colliding *route*: dual mode inherits the primary
      // validator route for both overrides, and repeating the same message for
      // validator/scrutiny/user-testing is noise, not information.
      const collisions = new Map()
      for (const role of ['validator', 'scrutinyValidator', 'userTestingValidator']) {
        const route = effectiveRoute(draft, role)
        if (!route?.provider || !route?.model) continue
        if (role === 'scrutinyValidator' && draft?.validatorMode === 'single') continue
        if (role === 'userTestingValidator' && draft?.validatorMode === 'single') continue
        const hit = workerRoutes.find(worker => worker.provider === route.provider && worker.model === route.model)
        if (!hit) continue
        const key = `${hit.provider}/${hit.model}`
        const roles = collisions.get(key) ?? []
        roles.push(role)
        collisions.set(key, roles)
      }
      return [...collisions.entries()].map(([model, roles]) => t('warn.validatorCollision', {
        validator: roles.join(', '),
        model,
      }))
    }

    function PolicyBanner({ policy, t }) {
      if (policy.status === 'loading') return h('p', { style: S.note }, t('policy.loading'))
      const hasSession = Boolean(policy.sessionPolicyAvailable)
      const setting = policy.setting && typeof policy.setting === 'object' ? policy.setting : null
      if (policy.status !== 'ready' || (!hasSession && !setting)) {
        return h('p', { style: S.note }, t('policy.unavailable'))
      }
      const sessionRoutes = Array.isArray(policy.sessionPolicy) ? policy.sessionPolicy : null
      const parentRouteLabel = policy.sessionRoute?.provider && policy.sessionRoute?.model
        ? `${policy.sessionRoute.provider}/${policy.sessionRoute.model}`
        : null
      const profileRoutes = Array.isArray(setting?.allowedModels) ? setting.allowedModels : []

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-policy-session': '',
        },
          h('strong', { style: { fontSize: '12px' } }, t('policy.sessionHeading')),
          !hasSession
            ? h('p', { style: S.note }, policy.sessionId ? t('policy.sessionUnavailable') : t('policy.sessionNoActive'))
            : sessionRoutes && sessionRoutes.length > 0
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                h('p', { style: S.note }, t('policy.sessionAllowed')),
                h('div', { style: S.row }, ...sessionRoutes.map(route => h('span', {
                  key: `session-${route.provider}/${route.model}`,
                  style: S.pill,
                }, `${route.provider}/${route.model}`))))
              : h('p', { style: S.note }, parentRouteLabel
                ? t('policy.sessionParentOnlyRoute', { route: parentRouteLabel })
                : t('policy.sessionParentOnly'))),
        h('div', {
          style: { display: 'flex', flexDirection: 'column', gap: '4px' },
          'data-mission-policy-profile': '',
        },
          h('strong', { style: { fontSize: '12px' } }, t('policy.profileHeading')),
          !setting
            ? h('p', { style: S.note }, t('policy.profileUnavailable'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('p', { style: S.note }, setting.enabled ? t('policy.enabled') : t('policy.disabled')),
              h('p', { style: S.note }, t('policy.allowed')),
              profileRoutes.length > 0
                ? h('div', { style: S.row }, ...profileRoutes.map(route => h('span', {
                  key: `profile-${route.provider}/${route.model}`,
                  style: S.pill,
                }, `${route.provider}/${route.model}`)))
                : h('p', { style: S.note }, t('policy.none')))),
        h('p', { style: S.note }, t('policy.grantHint')))
    }

    function Choice({ id, label, hint, value, disabled, onChange, gridStyle, children }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('select', {
          id,
          className: 'mp-control',
          style: S.select,
          value,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }, children),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function NumberField({ id, label, hint, value, min, max, step, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('input', {
          id,
          type: 'number',
          inputMode: 'numeric',
          className: 'mp-control',
          style: S.input,
          value,
          min,
          max,
          step,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function TextField({ id, label, hint, value, placeholder, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('input', {
          id,
          type: 'text',
          className: 'mp-control',
          style: S.input,
          value,
          placeholder,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function TextareaField({ id, label, hint, value, placeholder, rows = 3, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('textarea', {
          id,
          className: 'mp-control',
          style: { ...S.input, minHeight: `${Math.max(2, rows) * 20}px`, resize: 'vertical', fontFamily: 'inherit' },
          rows,
          value,
          placeholder,
          disabled,
          'aria-describedby': hintId,
          onChange: event => onChange(event.target.value),
        }),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function CheckboxField({ id, label, hint, checked, disabled, onChange, gridStyle }) {
      const hintId = hint ? `${id}-hint` : undefined
      return h('div', { style: gridStyle || S.grid },
        h('label', { htmlFor: id, style: S.label }, label),
        h('div', { style: S.checkboxRow },
          h('input', {
            id,
            type: 'checkbox',
            className: 'mp-control',
            checked: Boolean(checked),
            disabled,
            'aria-describedby': hintId,
            onChange: event => onChange(Boolean(event.target.checked)),
          })),
        hint ? h('span', { id: hintId, style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function formatRouteSummary(route) {
      if (!route?.provider || !route?.model) return null
      return `${route.provider}/${route.model}${route.reasoningEffort ? `@${route.reasoningEffort}` : ''}`
    }

    function effectiveInheritedRouteText(role, draft, t) {
      if (role === 'lead') return null
      const current = role === 'advisor' || role === 'planCritic'
        ? (hasConfiguredRoute(draft?.advisor) ? draft.advisor : draft?.planCritic)
        : draft?.[role]
      if (current?.provider || current?.model || current?.reasoningEffort) return null
      let resolved = null
      if (role === 'worker' || role === 'validator') {
        resolved = formatRouteSummary(draft?.lead)
      } else if (role === 'advisor' || role === 'planCritic') {
        resolved = formatRouteSummary(draft?.scrutinyValidator)
          ?? formatRouteSummary(draft?.validator)
          ?? formatRouteSummary(draft?.lead)
      } else if (role === 'scrutinyValidator' || role === 'userTestingValidator') {
        resolved = formatRouteSummary(draft?.validator) ?? formatRouteSummary(draft?.lead)
      }
      const target = resolved ?? t('role.inherit.session')
      return t('role.inherit.effective', { route: target })
    }

    function resolveFormHandle(propForm, ctx) {
      const candidate = propForm ?? ctx?.configForms?.get?.(ENTRY)
      if (!candidate || typeof candidate !== 'object') return null
      return candidate
    }

    function RoleSection({ role, draft, catalog, disabled, onProvider, onModel, onEffort, note, idPrefix = 'mp', gridStyle, t }) {
      const route = draft?.[role] ?? { provider: '', model: '', reasoningEffort: '' }
      const group = groupOf(catalog.groups, route.provider)
      const model = modelOf(group, route.model)
      const reasoning = model?.reasoning
      const efforts = reasoning?.efforts ?? []
      const providers = [...(catalog.groups ?? [])]
      const catalogReady = catalog.status === 'ready'
      const storedProviderUnlisted = route.provider !== '' && !group
      const storedModelUnlisted = route.model !== '' && !model
      const storedEffortUnlisted = route.reasoningEffort !== '' && !efforts.some(effort => effort.id === route.reasoningEffort)
      const storedProviderMissing = catalogReady && storedProviderUnlisted
      const storedModelMissing = catalogReady && storedModelUnlisted
      const effortMissing = catalogReady && storedEffortUnlisted
      const reasoningDisabled = disabled || (efforts.length === 0 && route.reasoningEffort === '')
      const reasoningHint = effortMissing
        ? t('field.reasoning.hintReset', { effort: route.reasoningEffort })
        : efforts.length > 0
          ? t('field.reasoning.hintSupported')
          : t('field.reasoning.hintUnsupported')

      return h('section', { style: S.section, key: role },
        h('p', { style: S.title }, t(`role.${role}.title`)),
        h('p', { style: S.note }, t(`role.${role}.hint`)),
        note ? h('p', { style: S.note }, note) : null,
        h(Choice, {
          id: `${idPrefix}-${role}-provider`,
          label: t('field.provider.label'),
          hint: t('field.provider.hint'),
          value: route.provider,
          disabled,
          gridStyle,
          onChange: value => onProvider(role, value),
        },
          h('option', { value: '' }, role === 'lead'
            ? t('field.provider.inheritSession')
            : (role === 'advisor'
              ? t('field.provider.inheritAdvisor')
              : (role === 'planCritic'
                ? t('field.provider.inheritPlanCritic')
                : (role === 'scrutinyValidator' || role === 'userTestingValidator'
                  ? t('field.provider.inheritValidator')
                  : t('field.provider.inheritLead'))))),
          ...providers.map(provider => h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
          ...storedProviderUnlisted
            ? [h('option', { key: `missing-${route.provider}`, value: route.provider },
              storedProviderMissing ? t('field.provider.missing', { id: route.provider }) : route.provider)]
            : []),
        h(Choice, {
          id: `${idPrefix}-${role}-model`,
          label: t('field.model.label'),
          hint: t('field.model.hint'),
          value: route.model,
          disabled: disabled || !route.provider,
          gridStyle,
          onChange: value => onModel(role, value),
        },
          h('option', { value: '' }, t('field.model.placeholder')),
          ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
          ...storedModelUnlisted
            ? [h('option', { key: `missing-${route.model}`, value: route.model },
              storedModelMissing ? t('field.model.missing', { id: route.model }) : route.model)]
            : []),
        h(Choice, {
          id: `${idPrefix}-${role}-reasoning`,
          label: t('field.reasoning.label'),
          hint: reasoningHint,
          value: route.reasoningEffort,
          disabled: reasoningDisabled,
          gridStyle,
          onChange: value => onEffort(role, value),
        },
          h('option', { value: '' }, reasoning?.defaultEffort
            ? t('field.reasoning.defaultNamed', { name: effortLabel(reasoning, reasoning.defaultEffort) })
            : t('field.reasoning.default')),
          ...efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
          ...storedEffortUnlisted
            ? [h('option', { key: `missing-${route.reasoningEffort}`, value: route.reasoningEffort },
              effortMissing ? t('field.reasoning.missing', { id: route.reasoningEffort }) : route.reasoningEffort)]
            : []))
    }
