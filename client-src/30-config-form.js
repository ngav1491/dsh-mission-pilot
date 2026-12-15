    function MissionConfigFields({
      draft,
      catalog,
      policy = null,
      readonly,
      onStageEdit,
      advancedOpen,
      onToggleAdvanced,
      advancedPanelId,
      idPrefix = 'mp',
      compact = false,
      projectScope = false,
      showPolicy = true,
      t,
    }) {
      const gridStyle = compact ? S.gridCompact : S.grid
      const editRole = (role, patch) => {
        onStageEdit(current => ({ ...current, [role]: { ...current[role], ...patch } }))
      }
      const onProvider = (role, provider) => editRole(role, { provider, model: '', reasoningEffort: '' })
      const onModel = (role, model) => {
        const group = groupOf(catalog.groups, draft[role].provider)
        const entry = modelOf(group, model)
        const supported = entry?.reasoning?.efforts?.some(effort => effort.id === draft[role].reasoningEffort)
        editRole(role, { model, reasoningEffort: supported ? draft[role].reasoningEffort : '' })
      }
      const onEffort = (role, reasoningEffort) => editRole(role, { reasoningEffort })

      const pool = Array.isArray(draft.workerPool) ? draft.workerPool : []
      const poolActive = pool.length > 0
      const updatePool = updater => onStageEdit(current => ({
        ...current,
        workerPool: updater(Array.isArray(current.workerPool) ? current.workerPool : []),
      }))
      const editPoolTier = (index, patch) => updatePool(list =>
        list.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)))
      const onPoolProvider = (index, provider) => editPoolTier(index, {
        provider,
        model: '',
        reasoningEffort: '',
      })
      const onPoolModel = (index, model) => {
        const group = groupOf(catalog.groups, draft.workerPool?.[index]?.provider)
        const entry = modelOf(group, model)
        const currentEffort = draft.workerPool?.[index]?.reasoningEffort ?? ''
        const supported = entry?.reasoning?.efforts?.some(effort => effort.id === currentEffort)
        editPoolTier(index, { model, reasoningEffort: supported ? currentEffort : '' })
      }
      const addPoolTier = () => updatePool(list => {
        if (list.length >= MAX_POOL_TIERS) return list
        const legacy = draft.worker ?? {}
        const seedFromLegacy = list.length === 0 && legacy.provider && legacy.model
        const provider = seedFromLegacy ? legacy.provider : (catalog.groups?.[0]?.id ?? '')
        const group = groupOf(catalog.groups, provider)
        const model = seedFromLegacy ? legacy.model : (group?.models?.[0]?.id ?? '')
        return [...list, {
          provider,
          model,
          reasoningEffort: seedFromLegacy ? (legacy.reasoningEffort ?? '') : '',
          weight: '1',
        }]
      })
      const movePoolTier = (index, delta) => updatePool(list => {
        const target = index + delta
        if (target < 0 || target >= list.length) return list
        const next = [...list]
        const [item] = next.splice(index, 1)
        next.splice(target, 0, item)
        return next
      })
      const removePoolTier = index => updatePool(list => list.filter((_, i) => i !== index))

      const previewWorkers = Math.min(
        8,
        Math.max(1, parseStrictInt(draft.maxWorkers) || DEFAULTS.maxWorkers),
      )

      const catalogMessage = catalog.status === 'loading'
        ? t('catalog.loading')
        : catalog.status === 'error'
          ? (catalog.groups.length > 0 ? t('catalog.errorWithCache') : t('catalog.error'))
          : catalog.failures.length > 0
            ? t('catalog.partial', { count: catalog.failures.length })
            : t('catalog.ready', { count: catalog.groups.length })

      const renderPoolTier = (tier, index) => {
        const group = groupOf(catalog.groups, tier.provider)
        const model = modelOf(group, tier.model)
        const efforts = model?.reasoning?.efforts ?? []
        const catalogReady = catalog.status === 'ready'
        const providerUnlisted = tier.provider !== '' && !group
        const modelUnlisted = tier.model !== '' && !model
        const effortUnlisted = tier.reasoningEffort !== '' && !efforts.some(effort => effort.id === tier.reasoningEffort)
        const providerMissing = catalogReady && providerUnlisted
        const modelMissing = catalogReady && modelUnlisted
        const effortMissing = catalogReady && effortUnlisted
        return h('div', { key: `pool-tier-${index}`, style: S.section },
          h('div', { style: S.row },
            h('strong', { style: { fontSize: '12px' } }, `#${index + 1}`),
            h('span', { style: S.note }, t('pool.tier.caption', {
              priority: index + 1,
              weight: String(tier.weight ?? '1'),
            })),
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly || index === 0,
              'aria-label': t('pool.moveUp', { priority: index + 1 }),
              onClick: () => movePoolTier(index, -1),
            }, '↑'),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly || index === pool.length - 1,
              'aria-label': t('pool.moveDown', { priority: index + 1 }),
              onClick: () => movePoolTier(index, 1),
            }, '↓'),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: S.buttonCompact,
              disabled: readonly,
              'aria-label': t('pool.remove', { priority: index + 1 }),
              onClick: () => removePoolTier(index),
            }, '×')),
          h(Choice, {
            id: `${idPrefix}-worker-pool-${index}-provider`,
            label: t('field.provider.label'),
            hint: t('pool.tier.providerHint'),
            value: tier.provider,
            disabled: readonly,
            gridStyle,
            onChange: value => onPoolProvider(index, value),
          },
            h('option', { value: '' }, '—'),
            ...(catalog.groups ?? []).map(provider =>
              h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
            ...(providerUnlisted
              ? [h('option', { key: `missing-${tier.provider}`, value: tier.provider },
                providerMissing ? t('field.provider.missing', { id: tier.provider }) : tier.provider)]
              : [])),
          h(Choice, {
            id: `${idPrefix}-worker-pool-${index}-model`,
            label: t('field.model.label'),
            hint: t('field.model.hint'),
            value: tier.model,
            disabled: readonly || !tier.provider,
            gridStyle,
            onChange: value => onPoolModel(index, value),
          },
            h('option', { value: '' }, t('field.model.placeholder')),
            ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
            ...(modelUnlisted
              ? [h('option', { key: `missing-${tier.model}`, value: tier.model },
                modelMissing ? t('field.model.missing', { id: tier.model }) : tier.model)]
              : [])),
          h(Choice, {
            id: `${idPrefix}-worker-pool-${index}-reasoning`,
            label: t('field.reasoning.label'),
            hint: effortMissing ? t('field.reasoning.hintReset', { effort: tier.reasoningEffort }) : t('pool.tier.reasoningHint'),
            value: tier.reasoningEffort,
            disabled: readonly || (efforts.length === 0 && tier.reasoningEffort === ''),
            gridStyle,
            onChange: value => editPoolTier(index, { reasoningEffort: value }),
          },
            h('option', { value: '' }, model?.reasoning?.defaultEffort
              ? t('field.reasoning.defaultNamed', { name: effortLabel(model.reasoning, model.reasoning.defaultEffort) })
              : t('field.reasoning.default')),
            ...efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            ...(effortUnlisted
              ? [h('option', { key: `missing-${tier.reasoningEffort}`, value: tier.reasoningEffort },
                effortMissing ? t('field.reasoning.missing', { id: tier.reasoningEffort }) : tier.reasoningEffort)]
              : [])),
          h(NumberField, {
            id: `${idPrefix}-worker-pool-${index}-weight`,
            label: t('pool.tier.weightLabel'),
            hint: t('pool.tier.weightHint', { max: MAX_POOL_WEIGHT }),
            value: tier.weight,
            min: 0,
            max: MAX_POOL_WEIGHT,
            step: 1,
            disabled: readonly,
            gridStyle,
            onChange: value => editPoolTier(index, { weight: value }),
          }))
      }

      const renderGlobalIntGroup = groupName => (
        projectScope
          ? null
          : GLOBAL_ADVANCED_INT_FIELDS.filter(spec => spec.group === groupName).map(spec => h(NumberField, {
            key: spec.key,
            id: `${idPrefix}-${spec.id}`,
            label: t(`advanced.${spec.key}.label`),
            hint: t(`advanced.${spec.key}.hint`),
            value: draft[spec.key],
            min: spec.min,
            max: spec.max,
            step: spec.step,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, [spec.key]: value })),
          }))
      )

      return h('div', { style: compact ? S.wrapCompact : { display: 'flex', flexDirection: 'column', gap: '18px' } },
        h('div', { style: S.row },
          h('span', {
            style: catalog.status === 'error' ? S.error : S.note,
            role: catalog.status === 'error' ? 'alert' : 'status',
            'aria-live': catalog.status === 'error' ? undefined : 'polite',
          }, catalogMessage),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: compact ? S.buttonCompact : S.button,
            disabled: catalog.status === 'loading',
            onClick: catalog.reload,
          }, t('catalog.reload'))),
        ...ROLES.map(role => h(RoleSection, {
          key: role,
          role,
          draft,
          catalog,
          disabled: readonly || (role === 'worker' && poolActive),
          onProvider,
          onModel,
          onEffort,
          idPrefix,
          gridStyle,
          note: role === 'worker' && poolActive
            ? t('pool.overridesWorker')
            : effectiveInheritedRouteText(role, draft, t),
          t,
        })),
        h('section', { style: S.section, key: 'validatorMode' },
          h('p', { style: S.title }, t('validatorMode.title')),
          h(Choice, {
            id: `${idPrefix}-validator-mode`,
            label: t('validatorMode.label'),
            hint: t('validatorMode.hint'),
            value: draft.validatorMode,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, validatorMode: value })),
          },
            h('option', { value: 'dual' }, t('validatorMode.dual')),
            h('option', { value: 'single' }, t('validatorMode.single'))),
          draft.validatorMode === 'dual'
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              h('p', { style: S.note }, t('validatorMode.overrides')),
              h(RoleSection, {
                role: 'scrutinyValidator',
                draft,
                catalog,
                disabled: readonly,
                onProvider,
                onModel,
                onEffort,
                idPrefix,
                gridStyle,
                note: effectiveInheritedRouteText('scrutinyValidator', draft, t),
                t,
              }),
              h(RoleSection, {
                role: 'userTestingValidator',
                draft,
                catalog,
                disabled: readonly,
                onProvider,
                onModel,
                onEffort,
                idPrefix,
                gridStyle,
                note: effectiveInheritedRouteText('userTestingValidator', draft, t),
                t,
              }))
            : null),
        h(RoleSection, {
          role: 'advisor',
          draft,
          catalog,
          disabled: readonly,
          onProvider,
          onModel,
          onEffort,
          idPrefix,
          gridStyle,
          note: effectiveInheritedRouteText('advisor', draft, t),
          t,
        }),
        h('section', { style: S.section, key: 'workerPool' },
          h('p', { style: S.title }, t('pool.title')),
          h('p', { style: S.note }, t('pool.hint')),
          h(Choice, {
            id: `${idPrefix}-worker-pool-mode`,
            label: t('pool.mode.label'),
            hint: t('pool.mode.hint'),
            value: draft.workerPoolMode,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, workerPoolMode: value })),
          },
            h('option', { value: 'weighted' }, t('pool.mode.weighted')),
            h('option', { value: 'priority' }, t('pool.mode.priority'))),
          pool.length === 0
            ? h('p', { style: S.note }, t('pool.empty'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              ...pool.map(renderPoolTier)),
          h('p', { style: S.note, 'aria-live': 'polite' }, t('pool.preview', {
            count: previewWorkers,
            allocation: poolPreview(draft, previewWorkers, t),
          })),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              className: 'mp-control',
              id: `${idPrefix}-worker-pool-add`,
              style: S.buttonCompact,
              disabled: readonly || pool.length >= MAX_POOL_TIERS,
              onClick: addPoolTier,
            }, t('pool.add')))),
        ...validatorCollisions(draft, t).map((message, index) => h('p', {
          key: `validator-collision-${index}`,
          style: S.warnNotice,
          role: 'status',
          'aria-live': 'polite',
          'data-mission-validator-collision': '',
        }, message)),
        h('section', { style: S.section, key: 'maxWorkers' },
          h('p', { style: S.title }, t('workers.title')),
          h(Choice, {
            id: `${idPrefix}-max-workers`,
            label: t('workers.label'),
            hint: t('workers.hint'),
            value: draft.maxWorkers,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, maxWorkers: value })),
          }, ...[1, 2, 3, 4, 5, 6, 7, 8].map(count => h('option', { key: count, value: String(count) }, String(count))))),
        h('section', { style: S.section, key: 'validationBudget' },
          h('p', { style: S.title }, t('budget.title')),
          h(NumberField, {
            id: `${idPrefix}-max-validation-rounds`,
            label: t('budget.maxRounds.label'),
            hint: t('budget.maxRounds.hint'),
            value: draft.maxValidationRounds,
            min: MIN_VALIDATION_ROUNDS,
            max: MAX_VALIDATION_ROUNDS,
            step: 1,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, maxValidationRounds: value })),
          }),
          h(Choice, {
            id: `${idPrefix}-validation-budget-scope`,
            label: t('budget.scope.label'),
            hint: t('budget.scope.hint'),
            value: draft.validationBudgetScope,
            disabled: readonly,
            gridStyle,
            onChange: value => onStageEdit(current => ({ ...current, validationBudgetScope: value })),
          },
            h('option', { value: 'milestone' }, t('budget.scope.milestone')),
            h('option', { value: 'mission' }, t('budget.scope.mission'))),
          h('p', { style: S.note, 'aria-live': 'polite' },
            draft.validationBudgetScope === 'mission'
              ? t('budget.scope.summaryMission', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })
              : t('budget.scope.summary', { max: String(parseStrictInt(draft.maxValidationRounds) || DEFAULTS.maxValidationRounds) })),
          showPolicy && policy
            ? [
                h('p', { key: 'policy-title', style: { ...S.title, marginTop: '6px' } }, t('policy.title')),
                h(PolicyBanner, { key: 'policy-banner', policy, t }),
              ]
            : null,
          h(CheckboxField, {
            id: `${idPrefix}-enforce-model-policy`,
            label: t('policy.enforce.label'),
            hint: `${t('policy.enforce.hint')} ${draft.enforceSessionModelPolicy ? t('policy.enforce.on') : t('policy.enforce.off')}`,
            checked: draft.enforceSessionModelPolicy,
            disabled: readonly,
            gridStyle,
            onChange: checked => onStageEdit(current => ({ ...current, enforceSessionModelPolicy: checked })),
          })),
        h('section', { style: S.section, key: 'advanced' },
          h('button', {
            type: 'button',
            id: `${idPrefix}-advanced-toggle`,
            className: 'mp-control',
            style: S.disclosure,
            'aria-expanded': advancedOpen,
            'aria-controls': advancedOpen ? advancedPanelId : undefined,
            onClick: onToggleAdvanced,
          },
            h('span', null, t('advanced.toggle')),
            h('span', { 'aria-hidden': true }, advancedOpen ? '▾' : '▸')),
          h('p', { style: S.note }, projectScope ? t('advanced.projectHint') : t('advanced.hint')),
          advancedOpen ? h('div', { id: advancedPanelId, style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '4px' } },
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '2px' } }, t('advanced.group.timeouts'))
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-worker-timeout-ms`,
                label: t('advanced.workerTimeoutMs.label'),
                hint: t('advanced.workerTimeoutMs.hint'),
                value: draft.workerTimeoutMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, workerTimeoutMs: value })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-validator-timeout-ms`,
                label: t('advanced.validatorTimeoutMs.label'),
                hint: t('advanced.validatorTimeoutMs.hint'),
                value: draft.validatorTimeoutMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, validatorTimeoutMs: value })),
              })
              : null,
            renderGlobalIntGroup('timeouts'),
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-review-timeout-ms`,
                label: t('advanced.reviewTimeoutMs.label'),
                hint: t('advanced.reviewTimeoutMs.hint'),
                value: draft.reviewTimeoutMs,
                min: 0,
                max: MAX_REVIEW_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, reviewTimeoutMs: value })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-dispose-grace-ms`,
                label: t('advanced.disposeGraceMs.label'),
                hint: t('advanced.disposeGraceMs.hint'),
                value: draft.disposeGraceMs,
                min: MIN_DISPOSE_GRACE_MS,
                max: MAX_DISPOSE_GRACE_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, disposeGraceMs: value })),
              })
              : null,
            !projectScope
              ? h(CheckboxField, {
                id: `${idPrefix}-auto-enable-teams`,
                label: t('advanced.autoEnableTeams.label'),
                hint: t('advanced.autoEnableTeams.hint'),
                checked: draft.autoEnableTeams,
                disabled: readonly,
                gridStyle,
                onChange: checked => onStageEdit(current => ({ ...current, autoEnableTeams: checked })),
              })
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-state-ttl-days`,
                label: t('advanced.stateTtlDays.label'),
                hint: t('advanced.stateTtlDays.hint'),
                value: draft.stateTtlDays,
                min: 0,
                max: MAX_STATE_TTL_DAYS,
                step: 1,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, stateTtlDays: value })),
              })
              : null,
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '6px' } }, t('advanced.group.watchdog'))
              : null,
            !projectScope
              ? h(NumberField, {
                id: `${idPrefix}-stall-auto-abort-ms`,
                label: t('advanced.stallAutoAbortMs.label'),
                hint: t('advanced.stallAutoAbortMs.hint'),
                value: draft.stallAutoAbortMs,
                min: 0,
                max: MAX_TIMEOUT_MS,
                step: 1000,
                disabled: readonly,
                gridStyle,
                onChange: value => onStageEdit(current => ({ ...current, stallAutoAbortMs: value })),
              })
              : null,
            renderGlobalIntGroup('watchdog'),
            !projectScope
              ? h('p', { style: { ...S.title, marginTop: '6px' } }, t('advanced.group.scaleAndLimits'))
              : null,
            renderGlobalIntGroup('scale'),
            h(NumberField, {
              id: `${idPrefix}-worker-soft-wrap-up-lead-ms`,
              label: t('advanced.workerSoftWrapUpLeadMs.label'),
              hint: t('advanced.workerSoftWrapUpLeadMs.hint'),
              value: draft.workerSoftWrapUpLeadMs,
              min: 0,
              max: MAX_WORKER_SOFT_WRAP_UP_LEAD_MS,
              step: 1000,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, workerSoftWrapUpLeadMs: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-tool-isolation`,
              label: t('advanced.toolIsolation.label'),
              hint: t('advanced.toolIsolation.hint'),
              value: draft.toolIsolation,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, toolIsolation: value })),
            },
              h('option', { value: 'strict' }, t('advanced.toolIsolation.strict')),
              h('option', { value: 'workers-only' }, t('advanced.toolIsolation.workersOnly')),
              h('option', { value: 'off' }, t('advanced.toolIsolation.off'))),
            h(CheckboxField, {
              id: `${idPrefix}-lead-auto-approve-sensitive`,
              label: t('advanced.leadAutoApproveSensitive.label'),
              hint: t('advanced.leadAutoApproveSensitive.hint'),
              checked: draft.leadAutoApproveSensitive,
              disabled: readonly,
              gridStyle,
              onChange: checked => onStageEdit(current => ({ ...current, leadAutoApproveSensitive: checked })),
            }),
            h(Choice, {
              id: `${idPrefix}-capability-curator`,
              label: t('advanced.capabilityCurator.label'),
              hint: t('advanced.capabilityCurator.hint'),
              value: draft.capabilityCurator,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, capabilityCurator: value })),
            },
              h('option', { value: 'auto' }, t('advanced.capabilityCurator.auto')),
              h('option', { value: 'always' }, t('advanced.capabilityCurator.always')),
              h('option', { value: 'inline' }, t('advanced.capabilityCurator.inline'))),
            h(Choice, {
              id: `${idPrefix}-repo-mirror-mode`,
              label: t('advanced.repoMirrorMode.label'),
              hint: t('advanced.repoMirrorMode.hint'),
              value: draft.repoMirrorMode,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, repoMirrorMode: value })),
            },
              h('option', { value: 'on-approve' }, t('advanced.repoMirrorMode.onApprove')),
              h('option', { value: 'on-seal' }, t('advanced.repoMirrorMode.onSeal')),
              h('option', { value: 'off' }, t('advanced.repoMirrorMode.off'))),
            h(NumberField, {
              id: `${idPrefix}-repo-mirror-max-keep`,
              label: t('advanced.repoMirrorMaxKeep.label'),
              hint: t('advanced.repoMirrorMaxKeep.hint'),
              value: draft.repoMirrorMaxKeep,
              min: MIN_REPO_MIRROR_MAX_KEEP,
              max: MAX_REPO_MIRROR_MAX_KEEP,
              step: 1,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, repoMirrorMaxKeep: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-fs-inspect-fallback`,
              label: t('advanced.fsInspectFallback.label'),
              hint: t('advanced.fsInspectFallback.hint'),
              value: draft.fsInspectFallback,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, fsInspectFallback: value })),
            },
              h('option', { value: 'auto' }, t('advanced.fsInspectFallback.auto')),
              h('option', { value: 'always' }, t('advanced.fsInspectFallback.always')),
              h('option', { value: 'off' }, t('advanced.fsInspectFallback.off'))),
            h(Choice, {
              id: `${idPrefix}-planning-depth`,
              label: t('advanced.planningDepth.label'),
              hint: t('advanced.planningDepth.hint'),
              value: draft.planningDepth,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, planningDepth: value })),
            },
              h('option', { value: 'auto' }, t('advanced.planningDepth.auto')),
              h('option', { value: 'deep' }, t('advanced.planningDepth.deep'))),
            h(Choice, {
              id: `${idPrefix}-advisor-mode`,
              label: t('advanced.advisorMode.label'),
              hint: t('advanced.advisorMode.hint'),
              value: draft.advisorMode,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, advisorMode: value })),
            },
              h('option', { value: 'blocking' }, t('advanced.advisorMode.blocking')),
              h('option', { value: 'advisory' }, t('advanced.advisorMode.advisory')),
              h('option', { value: 'on_demand' }, t('advanced.advisorMode.on_demand')),
              h('option', { value: 'off' }, t('advanced.advisorMode.off'))),
            h(NumberField, {
              id: `${idPrefix}-max-advisor-rounds`,
              label: t('advanced.maxAdvisorRounds.label'),
              hint: t('advanced.maxAdvisorRounds.hint'),
              value: draft.maxAdvisorRounds,
              min: MIN_ADVISOR_ROUNDS,
              max: MAX_ADVISOR_ROUNDS,
              step: 1,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, maxAdvisorRounds: value })),
            }),
            h(Choice, {
              id: `${idPrefix}-advisor-lenses`,
              label: t('advanced.advisorLenses.label'),
              hint: t('advanced.advisorLenses.hint'),
              value: Array.isArray(draft.advisorLenses) ? 'custom' : 'auto',
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({
                ...current,
                advisorLenses: value === 'custom'
                  ? (Array.isArray(current.advisorLenses) && current.advisorLenses.length > 0
                    ? current.advisorLenses
                    : ['architecture', 'security'])
                  : 'auto',
              })),
            },
              h('option', { value: 'auto' }, t('advanced.advisorLenses.auto')),
              h('option', { value: 'custom' }, t('advanced.advisorLenses.custom'))),
            Array.isArray(draft.advisorLenses)
              ? h('div', { style: gridStyle || S.grid },
                h('span', { style: S.label }, ''),
                h('div', {
                  role: 'group',
                  'aria-label': t('advanced.advisorLenses.label'),
                  style: { gridColumn: '2', display: 'flex', flexWrap: 'wrap', gap: '8px 14px' },
                },
                  ...ADVISOR_LENS_OPTIONS.map(lens => h('label', {
                    key: lens,
                    htmlFor: `${idPrefix}-advisor-lens-${lens}`,
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '12px',
                      color: 'var(--dsw-alias-label-secondary)',
                      cursor: readonly ? 'default' : 'pointer',
                    },
                  },
                    h('input', {
                      id: `${idPrefix}-advisor-lens-${lens}`,
                      type: 'checkbox',
                      className: 'mp-control',
                      checked: draft.advisorLenses.includes(lens),
                      disabled: readonly,
                      onChange: event => {
                        const checked = Boolean(event.target.checked)
                        onStageEdit(current => {
                          const prev = Array.isArray(current.advisorLenses) ? current.advisorLenses : []
                          const next = checked
                            ? [...prev.filter(item => item !== lens), lens]
                            : prev.filter(item => item !== lens)
                          return { ...current, advisorLenses: next }
                        })
                      },
                    }),
                    h('span', null, t(`advanced.advisorLenses.${lens}`))))))
              : null,
            h(TextField, {
              id: `${idPrefix}-planning-mcp-groups`,
              label: t('advanced.planningMcpGroups.label'),
              hint: t('advanced.planningMcpGroups.hint'),
              value: draft.planningMcpGroups,
              placeholder: 'mcp:my-docs, mcp:search',
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, planningMcpGroups: value })),
            }),
            h(TextareaField, {
              id: `${idPrefix}-gate-commands`,
              label: t('advanced.gateCommands.label'),
              hint: t('advanced.gateCommands.hint'),
              value: draft.gateCommands,
              placeholder: t('advanced.gateCommands.placeholder'),
              rows: 3,
              disabled: readonly,
              gridStyle,
              onChange: value => onStageEdit(current => ({ ...current, gateCommands: value })),
            })) : null))
    }

    function MissionForm({ ctx, form: propForm, t: propT, embedded = false }) {
      const t = useMissionT(ctx, propT)
      const form = React.useMemo(() => resolveFormHandle(propForm, ctx), [propForm, ctx])
      const subscribe = React.useCallback(
        callback => (typeof form?.subscribe === 'function' ? form.subscribe(callback) : () => {}),
        [form],
      )
      const getSnapshot = React.useCallback(() => {
        if (typeof form?.getSnapshot === 'function') return form.getSnapshot()
        if (form && 'state' in form && form.state) return form.state
        return { status: 'unavailable', value: undefined, revision: undefined, writable: false }
      }, [form])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const catalog = useCatalog(ctx)
      const policy = useRoutePolicy(ctx)
      const idPrefix = embedded ? 'mp-global' : 'mp'
      const advancedPanelId = usePanelId(`${idPrefix}-advanced-panel`)

      const [draft, setDraft] = React.useState(null)
      const [baseDraft, setBaseDraft] = React.useState(null)
      const [draftRevision, setDraftRevision] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [confirmWithoutCatalog, setConfirmWithoutCatalog] = React.useState(false)

      const draftRef = React.useRef(draft)
      const baseDraftRef = React.useRef(baseDraft)
      const pendingSyncRef = React.useRef(null)
      draftRef.current = draft
      baseDraftRef.current = baseDraft

      React.useEffect(() => {
        if (snapshot.status !== 'ready') return
        const serverDraft = toDraft(snapshot.value)
        if (pendingSyncRef.current === 'conflict') {
          pendingSyncRef.current = null
          setBaseDraft(serverDraft)
          setDraftRevision(snapshot.revision)
          setConfirmWithoutCatalog(false)
          return
        }
        const currentDraft = draftRef.current
        const currentBase = baseDraftRef.current
        const isClean = currentDraft === null || currentBase === null || sameDraft(currentDraft, currentBase)
        if (isClean) {
          pendingSyncRef.current = null
          setDraft(serverDraft)
          setBaseDraft(serverDraft)
          setDraftRevision(snapshot.revision)
          setConfirmWithoutCatalog(false)
        }
      }, [snapshot.status, snapshot.value, snapshot.revision])

      React.useEffect(() => {
        if (catalog.status === 'ready') setConfirmWithoutCatalog(false)
      }, [catalog.status])

      if (snapshot.status === 'loading') return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.loading'))
      if (snapshot.status === 'unavailable') {
        return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.unavailable'))
      }
      if (!draft) return h('p', { style: S.note, role: 'status', 'aria-live': 'polite' }, t('form.empty'))

      const readonly = !snapshot.writable || busy
      const dirty = !sameDraft(draft, baseDraft ?? toDraft(snapshot.value))
      const externalChanged = dirty && draftRevision !== undefined && snapshot.revision !== draftRevision

      const stageEdit = updater => {
        setNotice(null)
        setConfirmWithoutCatalog(false)
        if (!dirty) {
          const freshBase = toDraft(snapshot.value)
          setBaseDraft(freshBase)
          setDraftRevision(snapshot.revision)
        }
        setDraft(current => updater(current))
      }

      const save = async () => {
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
        let ops
        try {
          ops = operations(draft, baseDraft, t)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return
        }
        setBusy(true)
        setConfirmWithoutCatalog(false)
        try {
          const targetRevision = draftRevision !== undefined ? draftRevision : snapshot.revision
          const accepted = await form.mutate(ops, targetRevision)
          const next = typeof form.getSnapshot === 'function' ? form.getSnapshot() : form.state
          if (accepted) {
            setNotice({ kind: 'ok', text: t('notice.saved') })
            if (next && (typeof form.getSnapshot === 'function' || next !== snapshot)) {
              const nextDraft = toDraft(next.value)
              pendingSyncRef.current = null
              setDraft(nextDraft)
              setBaseDraft(nextDraft)
              setDraftRevision(next.revision)
            } else {
              pendingSyncRef.current = null
              setBaseDraft(draft)
            }
          } else {
            setNotice({ kind: 'conflict', text: t('notice.conflict') })
            if (next && (typeof form.getSnapshot === 'function' || next !== snapshot)) {
              const nextBase = toDraft(next.value)
              pendingSyncRef.current = null
              setBaseDraft(nextBase)
              setDraftRevision(next.revision)
            } else {
              pendingSyncRef.current = 'conflict'
            }
          }
        } catch (error) {
          setNotice({ kind: 'error', text: String(error && error.message ? error.message : error) })
        } finally {
          setBusy(false)
        }
      }

      const reset = () => {
        const fresh = toDraft(snapshot.value)
        pendingSyncRef.current = null
        setNotice(null)
        setConfirmWithoutCatalog(false)
        setDraft(fresh)
        setBaseDraft(fresh)
        setDraftRevision(snapshot.revision)
      }

      const saveDisabled = readonly || !dirty || catalog.status === 'loading'
      const saveLabel = busy
        ? t('actions.saving')
        : (catalog.status === 'error' && confirmWithoutCatalog ? t('actions.saveAnyway') : t('actions.save'))
      const statusText = externalChanged
        ? t('status.externalChanged')
        : dirty
          ? t('status.dirty')
          : t('status.synced')

      const renderNotice = () => {
        if (!notice) return null
        if (notice.kind === 'conflict') {
          return h('div', { style: S.conflictNotice, role: 'alert' },
            h('span', { style: S.error }, notice.text),
            h('button', {
              type: 'button',
              className: 'mp-control',
              style: { ...S.buttonCompact, ...(!saveDisabled ? S.buttonPrimary : {}) },
              disabled: saveDisabled,
              onClick: save,
            }, t('actions.applyAgain')))
        }
        return h('p', {
          style: notice.kind === 'ok' ? S.ok : notice.kind === 'warn' ? S.warnNotice : S.error,
          role: notice.kind === 'ok' ? 'status' : 'alert',
          'aria-live': notice.kind === 'ok' ? 'polite' : undefined,
        }, notice.text)
      }

      const showTopBar = dirty || notice?.kind === 'conflict'

      return h('div', { style: embedded ? S.wrapCompact : S.wrap, 'aria-busy': busy, 'data-mission-global-form': '' },
        h('p', { style: S.note }, t('form.intro')),
        !embedded
          ? h('p', { style: { ...S.note, padding: '8px 10px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)' }, 'data-mission-project-hint': '' }, t('form.projectHint'))
          : null,
        showTopBar
          ? h('div', { style: S.stickyBar, 'data-mission-unsaved-bar': '', role: 'region', 'aria-label': t('status.dirty') },
            h('div', { style: S.actions },
              h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, statusText),
              h('span', { style: { flex: '1 1 auto' } }),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
                disabled: saveDisabled,
                onClick: save,
              }, saveLabel),
              h('button', {
                type: 'button',
                className: 'mp-control',
                style: S.button,
                disabled: readonly || !dirty,
                onClick: reset,
              }, t('actions.reset'))),
            renderNotice())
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
          idPrefix,
          compact: embedded,
          showPolicy: true,
          t,
        }),
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: { ...S.button, ...(!saveDisabled ? S.buttonPrimary : {}) },
            disabled: saveDisabled,
            onClick: save,
          }, saveLabel),
          h('button', {
            type: 'button',
            className: 'mp-control',
            style: S.button,
            disabled: readonly || !dirty,
            onClick: reset,
          }, t('actions.reset')),
          h('span', { style: S.note, role: 'status', 'aria-live': 'polite' }, statusText)),
        !showTopBar ? renderNotice() : null,
        !embedded ? h('p', { style: S.note }, t('form.footer')) : null)
    }
