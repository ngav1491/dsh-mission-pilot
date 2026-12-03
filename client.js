window.__ModuleLoader__.load({
  id: '@local/dsh-mission-pilot',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ENTRY = 'local-dsh-mission-pilot'
    const ROW_KEY = '@local/dsh-mission-pilot#local-dsh-mission-pilot'
    const ROLES = [
      ['lead', 'Lead', 'Để trống để giữ nguyên model hiện tại của phiên chat. Nếu chọn, khi gõ /mission <mục tiêu> hệ thống sẽ tự chuyển phiên sang model này.'],
      ['worker', 'Worker', 'Model dùng cho dàn worker chạy song song. Để trống sẽ kế thừa model của Lead.'],
      ['validator', 'Validator', 'Model dùng cho validator kiểm định độc lập. Để trống sẽ kế thừa model của Lead.'],
    ]

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '760px', color: 'var(--dsw-alias-label-primary)' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '14px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      title: { fontSize: '13px', fontWeight: 600, margin: 0 },
      grid: { display: 'grid', gridTemplateColumns: '120px minmax(0, 1fr)', gap: '8px', alignItems: 'center' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      select: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px' },
      actions: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      button: { padding: '6px 14px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      buttonPrimary: { background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-on-accent)', borderColor: 'transparent' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', margin: 0 },
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px', margin: 0 },
      warn: { color: 'var(--dsw-alias-state-warning-primary)', fontSize: '12px', margin: 0 },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
    }

    function readRoute(value, role) {
      const source = value && typeof value === 'object' ? value[role] : undefined
      const field = key => {
        const raw = source && typeof source === 'object' ? source[key] : undefined
        return typeof raw === 'string' ? raw : ''
      }
      return { provider: field('provider'), model: field('model'), reasoningEffort: field('reasoningEffort') }
    }

    function toDraft(value) {
      const draft = {}
      for (const [role] of ROLES) draft[role] = readRoute(value, role)
      const max = value && Number.isSafeInteger(value.maxWorkers) ? value.maxWorkers : 2
      draft.maxWorkers = String(max)
      return draft
    }

    function sameDraft(left, right) {
      return Boolean(left && right) && JSON.stringify(left) === JSON.stringify(right)
    }

    function groupOf(groups, provider) {
      return groups.find(group => group.id === provider)
    }

    function modelOf(group, model) {
      return group?.models.find(entry => entry.id === model)
    }

    function effortLabel(reasoning, id) {
      const effort = reasoning?.efforts?.find(entry => entry.id === id)
      return effort ? effort.name : id
    }

    /** Build one atomic settings mutation from the staged values. */
    function operations(draft) {
      const ops = []
      for (const [role] of ROLES) {
        const route = draft[role]
        const provider = route.provider.trim()
        const model = route.model.trim()
        const effort = route.reasoningEffort.trim()
        if (!provider && !model && !effort) {
          ops.push({ op: 'unset', path: [role] })
          continue
        }
        if (!provider || !model) throw new Error(`Vai trò ${role}: hãy chọn cả provider và model, hoặc để trống toàn bộ.`)
        ops.push({ op: 'set', path: [role, 'provider'], value: provider })
        ops.push({ op: 'set', path: [role, 'model'], value: model })
        ops.push(effort
          ? { op: 'set', path: [role, 'reasoningEffort'], value: effort }
          : { op: 'unset', path: [role, 'reasoningEffort'] })
      }
      const max = Number(draft.maxWorkers)
      if (!Number.isSafeInteger(max) || max < 1 || max > 8) throw new Error('maxWorkers phải là số nguyên từ 1 đến 8.')
      ops.push({ op: 'set', path: ['maxWorkers'], value: max })
      return ops
    }

    function useCatalog(ctx) {
      const [catalog, setCatalog] = React.useState({ status: 'loading', groups: [], failures: [] })
      const load = React.useCallback(async () => {
        setCatalog(current => ({ ...current, status: 'loading' }))
        try {
          const response = await ctx.remote.session.modelCatalog()
          if (response?.ok) {
            setCatalog({
              status: 'ready',
              groups: response.value.groups ?? [],
              failures: response.value.failures ?? [],
            })
          } else {
            setCatalog({ status: 'error', groups: [], failures: [] })
          }
        } catch {
          setCatalog({ status: 'error', groups: [], failures: [] })
        }
      }, [ctx])
      React.useEffect(() => { load() }, [load])
      React.useEffect(() => {
        const disposers = []
        for (const event of ['llm/adapters-updated', 'settings/document-updated', 'connection/reset']) {
          if (typeof ctx.remote?.$on === 'function') disposers.push(ctx.remote.$on(event, load))
        }
        return () => disposers.forEach(dispose => { try { dispose?.() } catch { /* late unload */ } })
      }, [ctx, load])
      return { ...catalog, reload: load }
    }

    function Choice({ label, hint, value, disabled, onChange, children }) {
      return h('label', { style: S.grid },
        h('span', { style: S.label }, label),
        h('select', { style: S.select, value, disabled, onChange: event => onChange(event.target.value) }, children),
        h('span'),
        hint ? h('span', { style: { ...S.note, gridColumn: '2' } }, hint) : null)
    }

    function RoleSection({ role, title, hint, draft, catalog, disabled, onProvider, onModel, onEffort }) {
      const route = draft[role]
      const group = groupOf(catalog.groups, route.provider)
      const model = modelOf(group, route.model)
      const reasoning = model?.reasoning
      const efforts = reasoning?.efforts ?? []
      const providers = [...catalog.groups]
      const storedProviderMissing = route.provider !== '' && !group
      const storedModelMissing = route.model !== '' && !model

      return h('section', { style: S.section, key: role },
        h('p', { style: S.title }, title),
        h('p', { style: S.note }, hint),
        h(Choice, {
          label: 'Provider', hint: 'Danh sách lấy từ các adapter đang hoạt động trong DSH.',
          value: route.provider, disabled,
          onChange: value => onProvider(role, value),
        },
          h('option', { value: '' }, role === 'lead' ? '— Kế thừa model của phiên —' : '— Kế thừa model của Lead —'),
          ...providers.map(provider => h('option', { key: provider.id, value: provider.id }, provider.name || provider.id)),
          ...storedProviderMissing ? [h('option', { key: `missing-${route.provider}`, value: route.provider }, `${route.provider} (không còn trong danh sách)`)] : []),
        h(Choice, {
          label: 'Model', hint: 'Model thuộc provider đã chọn.',
          value: route.model, disabled: disabled || !route.provider,
          onChange: value => onModel(role, value),
        },
          h('option', { value: '' }, '— Chọn model —'),
          ...(group?.models ?? []).map(entry => h('option', { key: entry.id, value: entry.id }, `${entry.name || entry.id} (${entry.id})`)),
          ...storedModelMissing ? [h('option', { key: `missing-${route.model}`, value: route.model }, `${route.model} (không còn trong danh sách)`)] : []),
        h(Choice, {
          label: 'Reasoning', hint: efforts.length ? 'Mức suy luận model này hỗ trợ.' : 'Model này không khai báo mức suy luận; để mặc định.',
          value: route.reasoningEffort, disabled: disabled || !model || efforts.length === 0,
          onChange: value => onEffort(role, value),
        },
          h('option', { value: '' }, reasoning?.defaultEffort ? `Mặc định (${effortLabel(reasoning, reasoning.defaultEffort)})` : 'Mặc định của model'),
          ...efforts.map(effort => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
          ...(route.reasoningEffort && !efforts.some(effort => effort.id === route.reasoningEffort))
            ? [h('option', { key: `missing-${route.reasoningEffort}`, value: route.reasoningEffort }, `${route.reasoningEffort} (không còn hỗ trợ)`)]
            : []))
    }

    function MissionForm({ ctx }) {
      const form = React.useMemo(() => ctx.configForms.get(ENTRY), [ctx])
      const subscribe = React.useCallback(callback => form.subscribe(callback), [form])
      const snapshot = React.useSyncExternalStore(subscribe, () => form.getSnapshot())
      const catalog = useCatalog(ctx)
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      React.useEffect(() => {
        if (snapshot.status === 'ready') setDraft(current => current ?? toDraft(snapshot.value))
      }, [snapshot.status, snapshot.value])

      if (snapshot.status === 'loading') return h('p', { style: S.note }, 'Đang đọc cấu hình Mission…')
      if (snapshot.status === 'unavailable') {
        return h('p', { style: S.note }, 'Cấu hình Mission chưa được Host cung cấp. Kiểm tra plugin Mission đang bật trong hồ sơ này.')
      }
      if (!draft) return h('p', { style: S.note }, 'Chưa có cấu hình để hiển thị.')

      const readonly = !snapshot.writable || busy
      const dirty = !sameDraft(draft, toDraft(snapshot.value))
      const edit = (role, patch) => {
        setNotice(null)
        setDraft(current => ({ ...current, [role]: { ...current[role], ...patch } }))
      }
      const onProvider = (role, provider) => edit(role, { provider, model: '', reasoningEffort: '' })
      const onModel = (role, model) => {
        const group = groupOf(catalog.groups, draft[role].provider)
        const entry = modelOf(group, model)
        const supported = entry?.reasoning?.efforts?.some(effort => effort.id === draft[role].reasoningEffort)
        edit(role, { model, reasoningEffort: supported ? draft[role].reasoningEffort : '' })
      }
      const onEffort = (role, reasoningEffort) => edit(role, { reasoningEffort })

      const save = async () => {
        setNotice(null)
        let ops
        try { ops = operations(draft) } catch (error) { setNotice({ kind: 'error', text: error.message }); return }
        setBusy(true)
        try {
          const accepted = await form.mutate(ops, snapshot.revision)
          const next = form.getSnapshot()
          if (accepted) {
            setNotice({ kind: 'ok', text: 'Đã lưu cấu hình Mission. Trạng thái Mission đang mở vẫn được giữ nguyên qua reload.' })
          } else {
            setNotice({ kind: 'error', text: 'Host từ chối hoặc cấu hình đã bị thay đổi ở nơi khác. Đang hiển thị giá trị Host chấp nhận.' })
          }
          setDraft(toDraft(next.value))
        } catch (error) {
          setNotice({ kind: 'error', text: String(error && error.message ? error.message : error) })
        } finally {
          setBusy(false)
        }
      }

      return h('div', { style: S.wrap },
        h('p', { style: S.note }, 'Cấu hình model cho 3 vai trò của Mission trên WebUI. Nếu chọn Lead khác phiên hiện tại, Mission sẽ tự chuyển phiên sang model đó khi bắt đầu. Để trống Worker hoặc Validator sẽ kế thừa từ Lead.'),
        h('div', { style: S.row },
          h('span', { style: catalog.status === 'error' ? S.error : S.note },
            catalog.status === 'loading' ? 'Đang tải danh sách model từ DSH…'
              : catalog.status === 'error' ? 'Không tải được danh sách model.'
                : catalog.failures.length ? `Đã tải danh sách; ${catalog.failures.length} provider lỗi.`
                  : `Danh sách model đang có: ${catalog.groups.length} provider.`),
          h('button', { style: S.button, disabled: catalog.status === 'loading', onClick: catalog.reload }, 'Tải lại')),
        ...ROLES.map(([role, title, hint]) => h(RoleSection, {
          key: role, role, title, hint, draft, catalog, disabled: readonly,
          onProvider, onModel, onEffort,
        })),
        h('section', { style: S.section, key: 'maxWorkers' },
          h('p', { style: S.title }, 'Giới hạn worker'),
          h(Choice, {
            label: 'maxWorkers', hint: 'Số worker chạy đồng thời tối đa. Validator luôn chạy riêng.',
            value: draft.maxWorkers, disabled: readonly,
            onChange: value => { setNotice(null); setDraft(current => ({ ...current, maxWorkers: value })) },
          }, ...[1, 2, 3, 4, 5, 6, 7, 8].map(count => h('option', { key: count, value: String(count) }, String(count))))),
        h('div', { style: S.actions },
          h('button', {
            style: { ...S.button, ...(dirty && !readonly ? S.buttonPrimary : {}) },
            disabled: readonly || !dirty,
            onClick: save,
          }, busy ? 'Đang lưu…' : 'Lưu cấu hình'),
          h('button', {
            style: S.button, disabled: readonly || !dirty,
            onClick: () => { setNotice(null); setDraft(toDraft(snapshot.value)) },
          }, 'Hoàn tác'),
          h('span', { style: S.note }, dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ')),
        notice ? h('p', { style: notice.kind === 'ok' ? S.ok : S.error }, notice.text) : null,
        h('p', { style: S.note }, 'Sau khi lưu, gõ /mission để xem trạng thái, hoặc /mission <mục tiêu> trên khung chat WebUI để bắt đầu.'))
    }

    const Summary = () => h('span', null, 'Cấu hình model cho Mission')

    return {
      inject: ['slots', 'configForms', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
        }, ({ view }) => view === 'summary' ? h(Summary) : h(MissionForm, { ctx })))
      },
    }
  },
})
