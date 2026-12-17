    // 63-mission-dag-gantt.js — Task Dependency DAG + Critical Path & Live Gantt Timeline
    // Pure React h(...) + inline <svg> components (zero external libraries).

    const DAG_NODE_W = 192
    const DAG_NODE_H = 64
    const DAG_COL_GAP = 56
    const DAG_ROW_GAP = 16
    const DAG_LANE_LABEL_W = 118
    const DAG_PAD_X = 16
    const DAG_PAD_Y = 16
    const DAG_LANE_PAD_Y = 14
    const DAG_LANE_GAP = 12
    const DEFAULT_TIMELINE_WRAP_UP_LEAD_MS = 240_000
    const MIN_WRAP_UP_DEADLINE_MS = 300_000
    const GANTT_ROW_HEIGHT = 28
    const GANTT_ROW_PAD = 6

    const PLANNING_JOB_ROLES = Object.freeze(new Set([
      'research',
      'planning_critic',
      'planning_advisor',
      'plan_advisor',
      'advise',
    ]))

    function dagGanttT(t, key, fallback, params) {
      if (typeof t === 'function') {
        const res = t(key, params)
        if (res && res !== key) return res
      }
      return interpolate(fallback, params)
    }

    function clipDagText(value, maxChars) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim()
      if (!text) return ''
      if (text.length <= maxChars) return text
      return `${text.slice(0, Math.max(1, maxChars - 1))}…`
    }

    function roundPct2(value) {
      if (!Number.isFinite(value)) return 0
      return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100
    }

    function parseTimelineTs(value) {
      if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 ? value : null
      }
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return null
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed)
          return Number.isFinite(num) && num > 0 ? num : null
        }
        const parsed = Date.parse(trimmed)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null
      }
      return null
    }

    function taskMeasuredDurationMs(task) {
      if (!task || typeof task !== 'object') return 0
      const direct = Number(task.durationMs)
      if (Number.isFinite(direct) && direct > 0) return direct
      const start = parseTimelineTs(task.startedAt)
      const end = parseTimelineTs(task.finishedAt)
      if (start !== null && end !== null && end > start) return end - start
      if (Array.isArray(task.runHistory) && task.runHistory.length > 0) {
        let total = 0
        for (const run of task.runHistory) {
          const rs = parseTimelineTs(run?.startedAt)
          const re = parseTimelineTs(run?.finishedAt)
          if (rs !== null && re !== null && re > rs) total += (re - rs)
        }
        if (total > 0) return total
      }
      return 0
    }

    function taskHasWarmRetry(task) {
      if (!task || typeof task !== 'object') return false
      if (task.reusedWorktree === true) return true
      return Array.isArray(task.runHistory) && task.runHistory.some(run => run?.reusedWorktree === true)
    }

    function taskRetryCount(task) {
      if (!task || typeof task !== 'object') return 0
      const attempts = Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 0
      const histLen = Array.isArray(task.runHistory) ? task.runHistory.length : 0
      return Math.max(attempts, histLen)
    }

    function dagTaskStatusColor(task) {
      if (!task || typeof task !== 'object') return 'var(--dsw-alias-label-tertiary)'
      if (task.status === 'in_progress') return 'var(--dsw-alias-state-business-primary)'
      if (task.status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (task.status === 'failed' || task.status === 'stalled' || task.integrationStatus === 'failed' || task.integrationStatus === 'out_of_scope') {
        return 'var(--dsw-alias-state-error-primary)'
      }
      if (task.status === 'blocked' || task.integrationStatus === 'conflict' || isProblemTask(task)) {
        return 'var(--dsw-alias-state-warn-label)'
      }
      return 'var(--dsw-alias-label-tertiary)'
    }

    function dagMilestoneStatusColor(status) {
      if (status === 'validated') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'active') return 'var(--dsw-alias-state-business-primary)'
      return 'var(--dsw-alias-label-tertiary)'
    }

    function dagTaskSortRank(node) {
      if (node.critical) return 0
      const task = node.task
      if (task.status === 'in_progress') return 1
      if (isProblemTask(task)) return 2
      if (task.status === 'pending' || !task.status) return 3
      if (task.status === 'completed') return 4
      return 5
    }

    /**
     * Pure cycle-safe Task Dependency DAG + Critical Path layout analyzer.
     * Groups nodes into horizontal Milestone swimlanes with smooth cubic Bezier edges.
     */
    function computeTaskDagLayout(tasks, milestones) {
      const rawTasks = Array.isArray(tasks) ? tasks : []
      const rawMilestones = Array.isArray(milestones) ? milestones : []
      const validTasks = []
      const taskById = new Map()
      const taskOrder = new Map()

      for (const task of rawTasks) {
        if (!task || typeof task !== 'object') continue
        const id = typeof task.id === 'string' ? task.id.trim() : ''
        if (!id || taskById.has(id)) continue
        taskById.set(id, task)
        taskOrder.set(id, validTasks.length)
        validTasks.push(task)
      }

      if (validTasks.length === 0) {
        return {
          lanes: [],
          nodes: [],
          edges: [],
          criticalTaskIds: [],
          criticalTaskSet: new Set(),
          criticalPathLength: 0,
          criticalWeightMs: 0,
          width: 640,
          height: 140,
        }
      }

      // Collect directed dependency edges (blockedBy) and supersedes lineage edges.
      const rawEdges = []
      const edgeSeen = new Set()
      const allParents = new Map()
      const depChildren = new Map()
      const depParents = new Map()
      for (const task of validTasks) {
        allParents.set(task.id, [])
        depChildren.set(task.id, [])
        depParents.set(task.id, [])
      }

      const addEdge = (from, to, kind) => {
        if (!from || !to || from === to) return
        if (!taskById.has(from) || !taskById.has(to)) return
        const key = `${kind}:${from}->${to}`
        if (edgeSeen.has(key)) return
        edgeSeen.add(key)
        rawEdges.push({ id: key, from, to, kind })
        allParents.get(to).push(from)
        if (kind === 'dependency') {
          depChildren.get(from).push(to)
          depParents.get(to).push(from)
        }
      }

      for (const task of validTasks) {
        if (Array.isArray(task.blockedBy)) {
          for (const rawDep of task.blockedBy) {
            const depId = typeof rawDep === 'string' ? rawDep.trim() : ''
            if (depId) addEdge(depId, task.id, 'dependency')
          }
        }
        const supBy = typeof task.supersededBy === 'string' ? task.supersededBy.trim() : ''
        if (supBy) addEdge(task.id, supBy, 'supersedes')
        if (Array.isArray(task.supersedesTaskIds)) {
          for (const rawOld of task.supersedesTaskIds) {
            const oldId = typeof rawOld === 'string' ? rawOld.trim() : ''
            if (oldId) addEdge(oldId, task.id, 'supersedes')
          }
        }
      }

      // 1. Cycle-safe topological depth computation with explicit visited/visiting guards.
      const depthMemo = new Map()
      const depthVisiting = new Set()

      function computeDepth(id) {
        if (depthMemo.has(id)) return depthMemo.get(id)
        if (depthVisiting.has(id)) return 0
        depthVisiting.add(id)
        let maxParent = -1
        for (const parentId of allParents.get(id) || []) {
          if (depthVisiting.has(parentId)) continue
          const d = computeDepth(parentId)
          if (d > maxParent) maxParent = d
        }
        depthVisiting.delete(id)
        const depth = maxParent + 1
        depthMemo.set(id, depth)
        return depth
      }

      for (const task of validTasks) {
        computeDepth(task.id)
      }

      // 2. Break any dependency back-edges via 3-color DFS so longest-path DP is strictly acyclic.
      const dfsColor = new Map() // 0/undefined: unvisited, 1: visiting, 2: visited
      const cyclicEdgeKeys = new Set()
      const acyclicDepChildren = new Map()
      for (const task of validTasks) acyclicDepChildren.set(task.id, [])

      function visitDeps(id) {
        dfsColor.set(id, 1)
        for (const nextId of depChildren.get(id) || []) {
          const state = dfsColor.get(nextId) || 0
          if (state === 1) {
            cyclicEdgeKeys.add(`dependency:${id}->${nextId}`)
          } else {
            acyclicDepChildren.get(id).push(nextId)
            if (state === 0) visitDeps(nextId)
          }
        }
        dfsColor.set(id, 2)
      }

      for (const task of validTasks) {
        if (!dfsColor.has(task.id)) visitDeps(task.id)
      }

      // 3. Longest dependency chain (weighted by duration when started, else task count).
      const durationById = new Map()
      let hasAnyDuration = false
      for (const task of validTasks) {
        const dur = taskMeasuredDurationMs(task)
        durationById.set(task.id, dur)
        if (dur > 0) hasAnyDuration = true
      }

      const nodeWeight = id => {
        if (!hasAnyDuration) return 1
        const dur = durationById.get(id) || 0
        return dur > 0 ? dur : 1
      }

      const cpMemo = new Map()
      const cpVisiting = new Set()

      function longestChainFrom(id) {
        if (cpMemo.has(id)) return cpMemo.get(id)
        if (cpVisiting.has(id)) return { weight: 0, count: 0, path: [] }
        cpVisiting.add(id)
        let bestChild = null
        for (const nextId of acyclicDepChildren.get(id) || []) {
          if (cpVisiting.has(nextId)) continue
          const candidate = longestChainFrom(nextId)
          if (
            !bestChild
            || candidate.weight > bestChild.weight
            || (candidate.weight === bestChild.weight && candidate.count > bestChild.count)
          ) {
            bestChild = candidate
          }
        }
        cpVisiting.delete(id)
        const ownWeight = nodeWeight(id)
        const result = bestChild
          ? { weight: ownWeight + bestChild.weight, count: 1 + bestChild.count, path: [id, ...bestChild.path] }
          : { weight: ownWeight, count: 1, path: [id] }
        cpMemo.set(id, result)
        return result
      }

      let bestChain = { weight: 0, count: 0, path: [] }
      for (const task of validTasks) {
        const candidate = longestChainFrom(task.id)
        if (
          candidate.weight > bestChain.weight
          || (candidate.weight === bestChain.weight && candidate.count > bestChain.count)
        ) {
          bestChain = candidate
        }
      }

      const criticalTaskIds = bestChain.path
      const criticalTaskSet = new Set(criticalTaskIds)
      const criticalPathLength = criticalTaskIds.length
      const criticalWeightMs = criticalTaskIds.reduce((sum, id) => sum + (durationById.get(id) || 0), 0)
      const criticalEdgeKeys = new Set()
      for (let i = 0; i < criticalTaskIds.length - 1; i++) {
        criticalEdgeKeys.add(`${criticalTaskIds[i]}->${criticalTaskIds[i + 1]}`)
      }

      // 4. Organize horizontal Milestone swimlanes.
      const laneDefs = []
      const laneDefById = new Map()
      const sortedMilestones = [...rawMilestones]
        .filter(ms => ms && typeof ms === 'object' && typeof ms.id === 'string' && ms.id.trim())
        .sort((a, b) => {
          const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : Number.MAX_SAFE_INTEGER
          const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : Number.MAX_SAFE_INTEGER
          return ao - bo
        })

      for (const ms of sortedMilestones) {
        const id = ms.id.trim()
        if (laneDefById.has(id)) continue
        const def = {
          id,
          title: typeof ms.title === 'string' && ms.title.trim() ? ms.title.trim() : id,
          status: typeof ms.status === 'string' && ms.status ? ms.status : 'active',
          tasks: [],
        }
        laneDefById.set(id, def)
        laneDefs.push(def)
      }

      for (const task of validTasks) {
        const msId = typeof task.milestoneId === 'string' && task.milestoneId.trim() ? task.milestoneId.trim() : 'M1'
        let def = laneDefById.get(msId)
        if (!def) {
          def = { id: msId, title: msId, status: 'active', tasks: [] }
          laneDefById.set(msId, def)
          laneDefs.push(def)
        }
        def.tasks.push(task)
      }

      // Compute max column across the entire DAG so every lane spans the same clean width.
      let maxCol = 0
      for (const task of validTasks) {
        const col = depthMemo.get(task.id) ?? 0
        if (col > maxCol) maxCol = col
      }

      const contentRight = DAG_PAD_X + DAG_LANE_LABEL_W + (maxCol + 1) * DAG_NODE_W + maxCol * DAG_COL_GAP
      const width = Math.max(640, contentRight + DAG_PAD_X)
      const laneWidth = width - DAG_PAD_X * 2

      const lanes = []
      const nodes = []
      const nodeById = new Map()
      let cursorY = DAG_PAD_Y

      for (const def of laneDefs) {
        const colsMap = new Map()
        for (const task of def.tasks) {
          const col = depthMemo.get(task.id) ?? 0
          if (!colsMap.has(col)) colsMap.set(col, [])
          colsMap.get(col).push({
            id: task.id,
            task,
            milestoneId: def.id,
            col,
            critical: criticalTaskSet.has(task.id),
            isFix: task.origin === 'fix',
            isSuperseded: Boolean(task.supersededBy),
            hasWarmRetry: taskHasWarmRetry(task),
            retryCount: taskRetryCount(task),
            blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.filter(Boolean) : [],
            supersededBy: task.supersededBy || null,
            durationMs: durationById.get(task.id) || 0,
          })
        }

        let laneRowCount = 1
        for (const colItems of colsMap.values()) {
          colItems.sort((a, b) => {
            const rankDiff = dagTaskSortRank(a) - dagTaskSortRank(b)
            if (rankDiff !== 0) return rankDiff
            return (taskOrder.get(a.id) ?? 0) - (taskOrder.get(b.id) ?? 0)
          })
          if (colItems.length > laneRowCount) laneRowCount = colItems.length
        }

        const laneHeight = DAG_LANE_PAD_Y * 2 + laneRowCount * DAG_NODE_H + Math.max(0, laneRowCount - 1) * DAG_ROW_GAP
        let done = 0
        let running = 0
        let problems = 0
        for (const task of def.tasks) {
          if (task.status === 'completed') done += 1
          else if (task.status === 'in_progress') running += 1
          else if (isProblemTask(task)) problems += 1
        }

        lanes.push({
          id: def.id,
          title: def.title,
          status: def.status,
          x: DAG_PAD_X,
          y: cursorY,
          width: laneWidth,
          height: laneHeight,
          total: def.tasks.length,
          done,
          running,
          problems,
          rowCount: laneRowCount,
        })

        const sortedCols = [...colsMap.keys()].sort((a, b) => a - b)
        for (const col of sortedCols) {
          const colItems = colsMap.get(col)
          for (let row = 0; row < colItems.length; row++) {
            const item = colItems[row]
            const x = DAG_PAD_X + DAG_LANE_LABEL_W + col * (DAG_NODE_W + DAG_COL_GAP)
            const y = cursorY + DAG_LANE_PAD_Y + row * (DAG_NODE_H + DAG_ROW_GAP)
            const placed = {
              ...item,
              row,
              x,
              y,
              w: DAG_NODE_W,
              h: DAG_NODE_H,
            }
            nodes.push(placed)
            nodeById.set(placed.id, placed)
          }
        }

        cursorY += laneHeight + DAG_LANE_GAP
      }

      const height = Math.max(140, cursorY - DAG_LANE_GAP + DAG_PAD_Y)

      // 5. Build smooth cubic Bezier edges.
      const edges = []
      for (const rawEdge of rawEdges) {
        const src = nodeById.get(rawEdge.from)
        const dst = nodeById.get(rawEdge.to)
        if (!src || !dst) continue
        const isCritical = rawEdge.kind === 'dependency' && criticalEdgeKeys.has(`${rawEdge.from}->${rawEdge.to}`)
        const isCyclic = cyclicEdgeKeys.has(rawEdge.id)
        let x1
        let y1
        let x2
        let y2
        let path

        if (dst.x >= src.x + src.w - 8) {
          x1 = src.x + src.w
          y1 = src.y + src.h / 2
          x2 = dst.x
          y2 = dst.y + dst.h / 2
          const dx = Math.max(28, Math.min(110, (x2 - x1) * 0.5))
          path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
        } else {
          x1 = src.x + src.w / 2
          y1 = src.y + src.h
          x2 = dst.x + dst.w / 2
          y2 = dst.y + dst.h
          const archY = Math.max(y1, y2) + 26
          path = `M ${x1} ${y1} C ${x1} ${archY}, ${x2} ${archY}, ${x2} ${y2}`
        }

        edges.push({
          id: rawEdge.id,
          from: rawEdge.from,
          to: rawEdge.to,
          kind: rawEdge.kind,
          critical: isCritical,
          cyclic: isCyclic,
          x1,
          y1,
          x2,
          y2,
          path,
        })
      }

      return {
        lanes,
        nodes,
        edges,
        criticalTaskIds,
        criticalTaskSet,
        criticalPathLength,
        criticalWeightMs,
        width,
        height,
      }
    }

    /**
     * Interactive Task Dependency DAG + Critical Path SVG visualization.
     */
    function MissionDagGraph({ tasks, milestones, selectedTaskId, hoveredTaskId, onSelectTask, onHoverTask, t }) {
      const markerPrefix = usePanelId('mp-dag')
      const layout = React.useMemo(
        () => computeTaskDagLayout(tasks, milestones),
        [tasks, milestones],
      )

      const title = dagGanttT(t, 'cockpit.dag.title', 'Task Dependency DAG & Critical Path')

      if (layout.nodes.length === 0) {
        return h('section', {
          className: 'mp-dag-card',
          'data-mission-dag': 'empty',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            minWidth: 0,
          },
        },
          h('p', { style: S.title }, title),
          h('p', { style: S.note }, dagGanttT(
            t,
            'cockpit.dag.empty',
            'No mission tasks yet. Once the plan defines tasks and milestones, their dependency DAG and critical path appear here.',
          )))
      }

      const activeFocusId = hoveredTaskId || selectedTaskId || null
      const connectedNodeIds = new Set()
      if (activeFocusId) {
        connectedNodeIds.add(activeFocusId)
        for (const edge of layout.edges) {
          if (edge.from === activeFocusId) connectedNodeIds.add(edge.to)
          if (edge.to === activeFocusId) connectedNodeIds.add(edge.from)
        }
      }

      const criticalDurText = layout.criticalWeightMs > 0 ? formatWireDuration(layout.criticalWeightMs) : null
      const criticalBadgeText = criticalDurText
        ? dagGanttT(t, 'cockpit.dag.criticalSummaryWithTime', 'Critical path: {count} task(s) · {duration}', {
          count: layout.criticalPathLength,
          duration: criticalDurText,
        })
        : dagGanttT(t, 'cockpit.dag.criticalSummary', 'Critical path: {count} task(s)', {
          count: layout.criticalPathLength,
        })

      const arrowDefaultId = `${markerPrefix}-arrow`
      const arrowCriticalId = `${markerPrefix}-arrow-critical`
      const arrowSupersedesId = `${markerPrefix}-arrow-supersedes`

      const nonCriticalEdges = layout.edges.filter(edge => !edge.critical)
      const criticalEdges = layout.edges.filter(edge => edge.critical)
      const orderedEdges = [...nonCriticalEdges, ...criticalEdges]

      const renderLegendSwatch = (kind, label) => {
        let swatch
        if (kind === 'critical') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '3px',
              borderRadius: '2px',
              background: 'var(--dsw-alias-state-warn-label)',
            },
          })
        } else if (kind === 'waiting') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '2px',
              background: 'var(--dsw-alias-border-l3)',
            },
          })
        } else if (kind === 'superseded') {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-block',
              width: '16px',
              height: '0px',
              borderTop: '2px dashed var(--dsw-alias-label-tertiary)',
            },
          })
        } else {
          swatch = h('span', {
            'aria-hidden': 'true',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '10px',
              lineHeight: '12px',
              padding: '0 4px',
              borderRadius: '999px',
              background: 'var(--dsw-alias-state-business-tertiary)',
              color: 'var(--dsw-alias-state-business-primary)',
              fontWeight: 600,
            },
          }, '↻')
        }
        return h('span', {
          key: kind,
          className: 'mp-dag-legend-item',
          style: { display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' },
        }, swatch, h('span', null, label))
      }

      return h('section', {
        className: 'mp-dag-card',
        'data-mission-dag': 'ready',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          padding: '12px 14px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-dag-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
            minWidth: 0,
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, title),
            h('span', { style: S.pill }, dagGanttT(t, 'cockpit.dag.taskCount', '{count} task(s)', { count: layout.nodes.length })),
            layout.criticalPathLength > 0
              ? h('span', {
                style: { ...S.pill, ...S.pillWarn },
                'data-mission-dag-critical-count': String(layout.criticalPathLength),
              }, criticalBadgeText)
              : null),
          h('div', {
            className: 'mp-dag-legend',
            'data-mission-dag-legend': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              fontSize: '11px',
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
            renderLegendSwatch('critical', dagGanttT(t, 'cockpit.dag.legend.critical', 'Critical Path')),
            renderLegendSwatch('waiting', dagGanttT(t, 'cockpit.dag.legend.waiting', 'Waiting / blockedBy')),
            renderLegendSwatch('superseded', dagGanttT(t, 'cockpit.dag.legend.superseded', 'Superseded / Fix')),
            renderLegendSwatch('warm', dagGanttT(t, 'cockpit.dag.legend.warmRetry', 'Warm Retry')))),
        h('div', {
          className: 'mp-dag-scroll',
          style: {
            width: '100%',
            overflowX: 'auto',
            overflowY: 'hidden',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-2)',
            minWidth: 0,
          },
        },
          h('svg', {
            className: 'mp-dag-svg',
            'data-mission-dag-svg': '',
            viewBox: `0 0 ${layout.width} ${layout.height}`,
            width: layout.width,
            height: layout.height,
            role: 'img',
            'aria-label': dagGanttT(t, 'cockpit.dag.svgAria', 'Mission task dependency graph grouped by milestone'),
            style: { display: 'block', minWidth: `${layout.width}px`, height: `${layout.height}px` },
          },
            h('defs', null,
              h('marker', {
                id: arrowDefaultId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6',
                markerHeight: '6',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-border-l3)' })),
              h('marker', {
                id: arrowCriticalId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6.5',
                markerHeight: '6.5',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-state-warn-label)' })),
              h('marker', {
                id: arrowSupersedesId,
                viewBox: '0 0 10 10',
                refX: '8.5',
                refY: '5',
                markerWidth: '6',
                markerHeight: '6',
                orient: 'auto-start-reverse',
              },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'var(--dsw-alias-label-tertiary)' }))),
            // Horizontal Milestone swimlane backgrounds
            ...layout.lanes.map((lane, idx) => h('g', {
              key: `lane-${lane.id}`,
              className: 'mp-dag-lane',
              'data-mission-dag-lane': lane.id,
            },
              h('rect', {
                x: lane.x,
                y: lane.y,
                width: lane.width,
                height: lane.height,
                rx: 8,
                ry: 8,
                fill: idx % 2 === 0 ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-bg-layer-2)',
                stroke: 'var(--dsw-alias-border-l1)',
                strokeWidth: 1,
              }),
              h('line', {
                x1: lane.x + DAG_LANE_LABEL_W - 10,
                y1: lane.y + 8,
                x2: lane.x + DAG_LANE_LABEL_W - 10,
                y2: lane.y + lane.height - 8,
                stroke: 'var(--dsw-alias-border-l1)',
                strokeWidth: 1,
                strokeDasharray: '3 3',
              }),
              h('circle', {
                cx: lane.x + 16,
                cy: lane.y + 22,
                r: 4,
                fill: dagMilestoneStatusColor(lane.status),
              }),
              h('text', {
                x: lane.x + 26,
                y: lane.y + 26,
                fontSize: 12,
                fontWeight: 700,
                fill: 'var(--dsw-alias-label-primary)',
              }, clipDagText(lane.id, 10)),
              h('text', {
                x: lane.x + 12,
                y: lane.y + 44,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-secondary)',
              }, clipDagText(lane.title !== lane.id ? lane.title : '', 14)),
              h('text', {
                x: lane.x + 12,
                y: lane.y + 60,
                fontSize: 10,
                fill: 'var(--dsw-alias-label-tertiary)',
              }, `${lane.done}/${lane.total}`))),
            // Smooth cubic Bezier edges
            ...orderedEdges.map(edge => {
              const isConnected = activeFocusId ? (edge.from === activeFocusId || edge.to === activeFocusId) : false
              const isDimmed = Boolean(activeFocusId && !isConnected && !edge.critical)
              const stroke = edge.critical
                ? 'var(--dsw-alias-state-warn-label)'
                : isConnected
                  ? 'var(--dsw-alias-state-business-primary)'
                  : edge.kind === 'supersedes'
                    ? 'var(--dsw-alias-label-tertiary)'
                    : 'var(--dsw-alias-border-l3)'
              const markerEnd = edge.critical
                ? `url(#${arrowCriticalId})`
                : edge.kind === 'supersedes'
                  ? `url(#${arrowSupersedesId})`
                  : `url(#${arrowDefaultId})`
              const edgeClass = [
                'mp-dag-edge',
                edge.critical ? 'mp-dag-edge-critical' : '',
                edge.kind === 'supersedes' ? 'mp-dag-edge-supersedes' : '',
                isDimmed ? 'mp-dag-edge-dim' : '',
              ].filter(Boolean).join(' ')
              return h('path', {
                key: `edge-${edge.id}`,
                className: edgeClass,
                'data-mission-dag-edge': edge.id,
                'data-edge-kind': edge.kind,
                'data-critical': edge.critical ? 'true' : undefined,
                d: edge.path,
                fill: 'none',
                stroke,
                strokeWidth: edge.critical ? 2.25 : (isConnected ? 1.8 : 1.35),
                strokeDasharray: edge.kind === 'supersedes' ? '5 4' : undefined,
                strokeOpacity: isDimmed ? 0.25 : (edge.critical ? 0.95 : 0.85),
                markerEnd,
              })
            }),
            // Clickable task nodes
            ...layout.nodes.map(node => {
              const task = node.task
              const isSelected = selectedTaskId === node.id
              const isHovered = hoveredTaskId === node.id
              const isDimmed = Boolean(hoveredTaskId && !connectedNodeIds.has(node.id))
              const statusColor = dagTaskStatusColor(task)
              const statusText = taskStatusLabel(task.status, t)
              const durationText = node.durationMs > 0 ? formatWireDuration(node.durationMs) : null
              const modeBadge = node.isFix
                ? dagGanttT(t, 'cockpit.dag.badge.fix', 'FIX')
                : task.mode === 'readonly'
                  ? dagGanttT(t, 'cockpit.dag.badge.readonly', 'RO')
                  : task.mode === 'worktree'
                    ? dagGanttT(t, 'cockpit.dag.badge.worktree', 'WT')
                    : ''

              const fill = isSelected
                ? 'var(--dsw-alias-state-business-tertiary)'
                : isHovered
                  ? 'var(--dsw-alias-interactive-bg-hover)'
                  : 'var(--dsw-alias-bg-layer-2)'
              const stroke = isSelected
                ? 'var(--dsw-alias-state-business-primary)'
                : node.critical
                  ? 'var(--dsw-alias-state-warn-label)'
                  : isProblemTask(task)
                    ? 'var(--dsw-alias-state-error-primary)'
                    : task.status === 'in_progress'
                      ? 'var(--dsw-alias-state-business-primary)'
                      : 'var(--dsw-alias-border-l2)'
              const strokeWidth = isSelected ? 2 : (node.critical ? 1.8 : 1)

              const ariaLabel = node.critical
                ? dagGanttT(t, 'cockpit.dag.nodeAriaCritical', 'Task {id}: {subject} ({status}, on critical path)', {
                  id: node.id,
                  subject: task.subject || node.id,
                  status: statusText,
                })
                : dagGanttT(t, 'cockpit.dag.nodeAria', 'Task {id}: {subject} ({status})', {
                  id: node.id,
                  subject: task.subject || node.id,
                  status: statusText,
                })

              const tooltipParts = [
                `${node.id} · ${task.subject || ''}`,
                `${statusText}${durationText ? ` · ${durationText}` : ''}`,
                node.critical ? dagGanttT(t, 'cockpit.dag.legend.critical', 'Critical Path') : null,
                node.hasWarmRetry ? dagGanttT(t, 'cockpit.dag.badge.warmRetry', 'Warm Retry') : null,
                node.isSuperseded ? `${dagGanttT(t, 'cockpit.dag.badge.superseded', 'Superseded')} → ${node.supersededBy}` : null,
              ].filter(Boolean)

              const nodeClass = [
                'mp-dag-node',
                'mp-control',
                node.critical ? 'mp-dag-node-critical' : '',
                isSelected ? 'mp-dag-node-selected' : '',
                node.isSuperseded ? 'mp-dag-node-superseded' : '',
              ].filter(Boolean).join(' ')

              const metaParts = [
                statusText,
                durationText,
                node.blockedBy.length > 0 ? `←${node.blockedBy.length}` : null,
              ].filter(Boolean).join(' · ')

              // Right-aligned markers: compact non-overlapping layout from right edge
              let rightCursor = node.x + node.w - 8
              const modeBadgeEl = modeBadge
                ? (() => {
                  const rx = rightCursor - 22
                  rightCursor = rx - 4
                  return h('g', null,
                    h('rect', {
                      x: rx,
                      y: node.y + 9,
                      width: 22,
                      height: 14,
                      rx: 4,
                      fill: node.isFix ? 'var(--dsw-alias-state-warn-tertiary)' : 'var(--dsw-alias-bg-layer-3)',
                    }),
                    h('text', {
                      x: rx + 11,
                      y: node.y + 19,
                      textAnchor: 'middle',
                      fontSize: 8.5,
                      fontWeight: 600,
                      fill: node.isFix ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-secondary)',
                    }, clipDagText(modeBadge, 4)))
                })()
                : null
              const criticalStarEl = node.critical
                ? (() => {
                  const tx = rightCursor
                  rightCursor -= 13
                  return h('text', {
                    x: tx,
                    y: node.y + 20,
                    textAnchor: 'end',
                    fontSize: 11,
                    fontWeight: 700,
                    fill: 'var(--dsw-alias-state-warn-label)',
                  }, '★')
                })()
                : null
              const retryMarkerEl = node.hasWarmRetry
                ? h('text', {
                  x: rightCursor,
                  y: node.y + 20,
                  textAnchor: 'end',
                  fontSize: 10,
                  fontWeight: 700,
                  fill: 'var(--dsw-alias-state-business-primary)',
                }, node.retryCount > 1 ? `↻${node.retryCount}` : '↻')
                : (node.retryCount > 1
                  ? h('text', {
                    x: rightCursor,
                    y: node.y + 20,
                    textAnchor: 'end',
                    fontSize: 10,
                    fill: 'var(--dsw-alias-state-warn-label)',
                  }, `×${node.retryCount}`)
                  : null)

              return h('g', {
                key: `node-${node.id}`,
                className: nodeClass,
                role: 'button',
                tabIndex: 0,
                'aria-label': ariaLabel,
                'aria-pressed': isSelected,
                'data-mission-dag-node': node.id,
                'data-critical': node.critical ? 'true' : undefined,
                'data-status': task.status || 'pending',
                'data-selected': isSelected ? 'true' : undefined,
                'data-superseded': node.isSuperseded ? 'true' : undefined,
                'data-warm-retry': node.hasWarmRetry ? 'true' : undefined,
                opacity: isDimmed ? 0.45 : (node.isSuperseded ? 0.72 : 1),
                style: { cursor: 'pointer' },
                onClick: () => { if (typeof onSelectTask === 'function') onSelectTask(node.id) },
                onKeyDown: event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    if (typeof onSelectTask === 'function') onSelectTask(node.id)
                  }
                },
                onMouseEnter: () => { if (typeof onHoverTask === 'function') onHoverTask(node.id) },
                onMouseLeave: () => { if (typeof onHoverTask === 'function') onHoverTask(null) },
                onFocus: () => { if (typeof onHoverTask === 'function') onHoverTask(node.id) },
                onBlur: () => { if (typeof onHoverTask === 'function') onHoverTask(null) },
              },
                h('title', null, tooltipParts.join('\n')),
                h('rect', {
                  className: 'mp-dag-node-rect',
                  x: node.x,
                  y: node.y,
                  width: node.w,
                  height: node.h,
                  rx: 8,
                  ry: 8,
                  fill,
                  stroke,
                  strokeWidth,
                  strokeDasharray: node.isSuperseded ? '4 3' : undefined,
                }),
                // Left status stripe
                h('rect', {
                  x: node.x + 1,
                  y: node.y + 8,
                  width: 3,
                  height: node.h - 16,
                  rx: 1.5,
                  fill: statusColor,
                }),
                // Top row: status dot + task id + markers
                h('circle', {
                  cx: node.x + 14,
                  cy: node.y + 16,
                  r: 3.5,
                  fill: statusColor,
                }),
                h('text', {
                  x: node.x + 23,
                  y: node.y + 20,
                  fontSize: 11,
                  fontWeight: 700,
                  fontFamily: 'monospace',
                  fill: 'var(--dsw-alias-label-primary)',
                }, clipDagText(node.id, 12)),
                // Right-aligned markers: critical star, warm retry, mode/fix badge
                retryMarkerEl,
                criticalStarEl,
                modeBadgeEl,
                // Middle row: truncated subject
                h('text', {
                  x: node.x + 12,
                  y: node.y + 38,
                  fontSize: 11,
                  fontWeight: 500,
                  fill: 'var(--dsw-alias-label-primary)',
                }, clipDagText(task.subject || node.id, 25)),
                // Bottom row: status · duration · deps
                h('text', {
                  x: node.x + 12,
                  y: node.y + 54,
                  fontSize: 9.5,
                  fill: 'var(--dsw-alias-label-secondary)',
                }, clipDagText(metaParts, 28)))
            }))))
    }

    function timelinePlanningLabel(job) {
      if (job?.role === 'research') {
        if (job.researchRole === 'codebase_scout') return 'Codebase Scout'
        if (job.researchRole === 'web_researcher') return 'Web Researcher'
        if (job.researchRole === 'capability_curator') return 'Capability Curator'
        return 'Research'
      }
      if (job?.role === 'planning_advisor' || job?.role === 'plan_advisor' || job?.role === 'advise') {
        return 'Plan Advisor'
      }
      if (job?.role === 'planning_critic') {
        return job.kind === 'advisor' ? 'Plan Advisor' : 'Plan Critic'
      }
      return job?.name ? `@${job.name}` : 'Planning'
    }

    function timelineValidationLabel(subKind, milestoneId, round) {
      let base = 'Validator'
      if (subKind === 'host_gate' || subKind === 'hostGate') base = 'Host Gate'
      else if (subKind === 'scrutiny') base = 'Scrutiny'
      else if (subKind === 'user_testing' || subKind === 'userTesting') base = 'User Testing'
      else if (subKind === 'both') base = 'Dual Validation'
      const suffix = [
        milestoneId ? String(milestoneId) : null,
        Number.isInteger(round) && round > 0 ? `R${round}` : null,
      ].filter(Boolean).join(' ')
      return suffix ? `${base} ${suffix}` : base
    }

    function packSubRows(segments) {
      const sorted = [...segments].sort((a, b) => (a.startedAt - b.startedAt) || (a.finishedAt - b.finishedAt))
      const rowEnds = []
      for (const seg of sorted) {
        let placedRow = -1
        for (let i = 0; i < rowEnds.length; i++) {
          if (rowEnds[i] <= seg.startedAt) {
            placedRow = i
            rowEnds[i] = seg.finishedAt
            break
          }
        }
        if (placedRow < 0) {
          placedRow = rowEnds.length
          rowEnds.push(seg.finishedAt)
        }
        seg.row = placedRow
      }
      return { segments: sorted, rowCount: Math.max(1, rowEnds.length) }
    }

    function computeTimelineTicks(minTs, maxTs, totalDurationMs, nowMs, hasActive, nowPct) {
      const candidates = [
        10_000,
        15_000,
        30_000,
        60_000,
        120_000,
        300_000,
        600_000,
        900_000,
        1_800_000,
        3_600_000,
        7_200_000,
      ]
      let step = candidates[candidates.length - 1]
      for (const c of candidates) {
        if (totalDurationMs / c <= 6) {
          step = c
          break
        }
      }
      if (totalDurationMs / step > 6) {
        step = Math.ceil(totalDurationMs / 5 / 60_000) * 60_000
      }

      const pctOf = ts => roundPct2(((ts - minTs) / totalDurationMs) * 100)
      const ticks = [{
        ts: minTs,
        offsetMs: 0,
        pct: 0,
        label: '0s',
        isNow: false,
      }]

      for (let offset = step; offset < totalDurationMs * 0.92; offset += step) {
        const ts = minTs + offset
        const pct = pctOf(ts)
        if (hasActive && nowPct !== null && Math.abs(pct - nowPct) < 7) continue
        ticks.push({
          ts,
          offsetMs: offset,
          pct,
          label: formatWireDuration(offset) || `${Math.round(offset / 1000)}s`,
          isNow: false,
        })
      }

      if (hasActive && nowPct !== null) {
        if (nowPct >= 93) {
          ticks.push({
            ts: nowMs,
            offsetMs: Math.max(0, nowMs - minTs),
            pct: nowPct,
            label: 'Now',
            isNow: true,
          })
        } else {
          ticks.push({
            ts: nowMs,
            offsetMs: Math.max(0, nowMs - minTs),
            pct: nowPct,
            label: 'Now',
            isNow: true,
          })
          ticks.push({
            ts: maxTs,
            offsetMs: totalDurationMs,
            pct: 100,
            label: formatWireDuration(totalDurationMs) || 'End',
            isNow: false,
          })
        }
      } else {
        ticks.push({
          ts: maxTs,
          offsetMs: totalDurationMs,
          pct: 100,
          label: formatWireDuration(totalDurationMs) || 'End',
          isNow: false,
        })
      }

      ticks.sort((a, b) => a.pct - b.pct)
      return ticks
    }

    /**
     * Pure timeline builder synthesizing horizontal swimlanes for Planning, Worker 1..N, and Validation.
     */
    function buildMissionTimelineLanes(mission, liveActivity, nowMs = Date.now()) {
      const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now()
      const rawLead = Number(mission?.workerSoftWrapUpLeadMs)
      const wrapUpLeadMs = Number.isFinite(rawLead) && rawLead > 0
        ? rawLead
        : DEFAULT_TIMELINE_WRAP_UP_LEAD_MS

      const activeJobs = mergeActiveJobs(mission, liveActivity)
      const recentJobs = Array.isArray(mission?.recentJobs) ? mission.recentJobs : []
      const tasks = Array.isArray(mission?.tasks) ? mission.tasks : []
      const validationHistory = Array.isArray(mission?.validationHistory) ? mission.validationHistory : []

      // 1. Planning lane segments (research / planning_critic / planning_advisor)
      const planningSegments = []
      const planningActiveKeys = new Set()

      for (let i = 0; i < activeJobs.length; i++) {
        const job = activeJobs[i]
        if (!job || !PLANNING_JOB_ROLES.has(job.role)) continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (job.runId) planningActiveKeys.add(`r:${job.runId}`)
        if (job.childId) planningActiveKeys.add(`c:${job.childId}`)
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        planningSegments.push({
          id: `plan-active-${job.runId || job.childId || i}`,
          laneKind: 'planning',
          subKind: job.researchRole || job.role,
          label: timelinePlanningLabel(job),
          status: job.stallState === 'stalled' ? 'stalled' : (job.state || 'running'),
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: false,
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || !PLANNING_JOB_ROLES.has(job.role)) continue
        if ((job.runId && planningActiveKeys.has(`r:${job.runId}`)) || (job.childId && planningActiveKeys.has(`c:${job.childId}`))) {
          continue
        }
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        planningSegments.push({
          id: `plan-recent-${job.runId || job.childId || i}`,
          laneKind: 'planning',
          subKind: job.researchRole || job.role,
          label: timelinePlanningLabel(job),
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 2. Worker segments from tasks[].runHistory, tasks[], activeJobs, and recentJobs
      const workerSegments = []
      const activeWorkerJobs = activeJobs.filter(job => job && !PLANNING_JOB_ROLES.has(job.role) && job.role !== 'validator')
      const activeWorkerByTaskId = new Map()
      const activeWorkerByChildId = new Map()
      const consumedActiveWorkerJobs = new Set()
      const coveredWorkerKeys = new Set()

      for (const job of activeWorkerJobs) {
        if (job.taskId && !activeWorkerByTaskId.has(job.taskId)) activeWorkerByTaskId.set(job.taskId, job)
        if (job.childId && !activeWorkerByChildId.has(job.childId)) activeWorkerByChildId.set(job.childId, job)
      }

      for (const task of tasks) {
        if (!task || typeof task !== 'object' || !task.id) continue
        const activeJob = activeWorkerByTaskId.get(task.id)
          || (task.childId ? activeWorkerByChildId.get(task.childId) : null)
          || null
        const history = Array.isArray(task.runHistory) ? task.runHistory : []
        const recordedRunSpans = []

        for (let idx = 0; idx < history.length; idx++) {
          const run = history[idx]
          if (!run || typeof run !== 'object') continue
          const rs = parseTimelineTs(run.startedAt)
          if (rs === null) continue
          const rawRe = parseTimelineTs(run.finishedAt)
          const re = rawRe !== null && rawRe >= rs ? rawRe : rs + 1000
          const attempt = Number.isInteger(run.attempt) && run.attempt > 0 ? run.attempt : idx + 1
          recordedRunSpans.push({ start: rs, end: re, childId: run.childId || null })
          if (run.childId) coveredWorkerKeys.add(`c:${run.childId}`)
          coveredWorkerKeys.add(`t:${task.id}:${Math.round(rs / 1000)}`)

          workerSegments.push({
            id: `worker-${task.id}-a${attempt}-${idx}`,
            laneKind: 'worker',
            subKind: task.mode || 'worker',
            label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
            shortLabel: task.id,
            status: run.status || 'failed',
            verdict: null,
            active: false,
            startedAt: rs,
            finishedAt: re,
            durationMs: Math.max(0, re - rs),
            deadlineMs: 0,
            taskId: task.id,
            milestoneId: task.milestoneId || 'M1',
            childId: run.childId || null,
            runId: null,
            route: run.route || task.route || null,
            retryAttempt: attempt > 1 ? attempt : 0,
            reusedWorktree: Boolean(run.reusedWorktree),
            stallState: 'healthy',
            currentTool: null,
          })
        }

        const isRunningTask = task.status === 'in_progress' || Boolean(activeJob)
        if (isRunningTask) {
          if (activeJob) consumedActiveWorkerJobs.add(activeJob)
          const startFromJob = parseTimelineTs(activeJob?.startedAt)
          const startFromTask = parseTimelineTs(task.startedAt)
          const taskDur = Number.isFinite(Number(task.durationMs)) && Number(task.durationMs) > 0
            ? Number(task.durationMs)
            : null
          const startedAt = startFromJob ?? startFromTask ?? (taskDur !== null ? Math.max(1, safeNow - taskDur) : null)
          if (startedAt !== null) {
            const deadlineMs = Number.isFinite(Number(activeJob?.deadlineMs)) && Number(activeJob.deadlineMs) > 0
              ? Number(activeJob.deadlineMs)
              : 0
            const attemptNum = Math.max(
              Number.isInteger(task.attempts) ? task.attempts : 0,
              history.length + 1,
              1,
            )
            const retryAttempt = Math.max(
              Number.isInteger(activeJob?.retryAttempt) && activeJob.retryAttempt > 0 ? activeJob.retryAttempt : 0,
              attemptNum > 1 ? attemptNum : 0,
            )
            const reusedWorktree = Boolean(activeJob?.reusedWorktree ?? task.reusedWorktree)
            const childId = activeJob?.childId || task.childId || null
            if (childId) coveredWorkerKeys.add(`c:${childId}`)
            if (activeJob?.runId) coveredWorkerKeys.add(`r:${activeJob.runId}`)
            coveredWorkerKeys.add(`t:${task.id}:${Math.round(startedAt / 1000)}`)

            workerSegments.push({
              id: `worker-${task.id}-live`,
              laneKind: 'worker',
              subKind: task.mode || activeJob?.mode || 'worker',
              label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
              shortLabel: task.id,
              status: activeJob?.stallState === 'stalled' ? 'stalled' : 'in_progress',
              verdict: null,
              active: true,
              startedAt,
              finishedAt: Math.max(startedAt, safeNow),
              durationMs: Math.max(0, safeNow - startedAt),
              deadlineMs,
              taskId: task.id,
              milestoneId: task.milestoneId || 'M1',
              childId,
              runId: activeJob?.runId || null,
              route: activeJob?.route || task.route || null,
              retryAttempt,
              reusedWorktree,
              stallState: activeJob?.stallState || 'healthy',
              currentTool: activeJob?.currentTool || null,
            })
          }
        } else {
          // Settled task — add its primary run if not already represented in runHistory
          const rawStart = parseTimelineTs(task.startedAt)
          const rawEnd = parseTimelineTs(task.finishedAt)
          const dur = Number.isFinite(Number(task.durationMs)) && Number(task.durationMs) >= 0
            ? Number(task.durationMs)
            : null
          let startedAt = rawStart
          let finishedAt = rawEnd
          if (startedAt !== null && (finishedAt === null || finishedAt < startedAt)) {
            finishedAt = dur !== null ? startedAt + dur : startedAt + 1000
          } else if (startedAt === null && finishedAt !== null && dur !== null) {
            startedAt = Math.max(1, finishedAt - dur)
          }

          if (startedAt !== null && finishedAt !== null) {
            const alreadyRecorded = recordedRunSpans.some(span =>
              (task.childId && span.childId && span.childId === task.childId)
              || Math.abs(span.start - startedAt) <= 1000)
            if (!alreadyRecorded) {
              const attemptNum = Number.isInteger(task.attempts) && task.attempts > 0 ? task.attempts : 1
              if (task.childId) coveredWorkerKeys.add(`c:${task.childId}`)
              coveredWorkerKeys.add(`t:${task.id}:${Math.round(startedAt / 1000)}`)
              workerSegments.push({
                id: `worker-${task.id}-final`,
                laneKind: 'worker',
                subKind: task.mode || 'worker',
                label: `${task.id}${task.subject ? ` · ${clipDagText(task.subject, 20)}` : ''}`,
                shortLabel: task.id,
                status: isProblemTask(task) ? (task.status || 'failed') : (task.status || 'completed'),
                verdict: null,
                active: false,
                startedAt,
                finishedAt,
                durationMs: Math.max(0, finishedAt - startedAt),
                deadlineMs: 0,
                taskId: task.id,
                milestoneId: task.milestoneId || 'M1',
                childId: task.childId || null,
                runId: null,
                route: task.route || null,
                retryAttempt: attemptNum > 1 ? attemptNum : 0,
                reusedWorktree: Boolean(task.reusedWorktree),
                stallState: 'healthy',
                currentTool: null,
              })
            }
          }
        }
      }

      // Any unconsumed active worker jobs (e.g., task not yet in projection)
      for (let i = 0; i < activeWorkerJobs.length; i++) {
        const job = activeWorkerJobs[i]
        if (consumedActiveWorkerJobs.has(job)) continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        if (job.childId) coveredWorkerKeys.add(`c:${job.childId}`)
        if (job.runId) coveredWorkerKeys.add(`r:${job.runId}`)
        workerSegments.push({
          id: `worker-job-${job.runId || job.childId || i}`,
          laneKind: 'worker',
          subKind: job.mode || 'worker',
          label: job.taskId || (job.name ? `@${job.name}` : 'Worker'),
          shortLabel: job.taskId || job.name || 'Worker',
          status: job.stallState === 'stalled' ? 'stalled' : 'in_progress',
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: job.taskId || null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: Boolean(job.reusedWorktree),
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      // Any recent settled worker jobs not already covered by tasks[]
      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || PLANNING_JOB_ROLES.has(job.role) || job.role === 'validator') continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (
          (job.runId && coveredWorkerKeys.has(`r:${job.runId}`))
          || (job.childId && coveredWorkerKeys.has(`c:${job.childId}`))
          || (job.taskId && coveredWorkerKeys.has(`t:${job.taskId}:${Math.round(startedAt / 1000)}`))
        ) {
          continue
        }
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        workerSegments.push({
          id: `worker-recent-${job.runId || job.childId || i}`,
          laneKind: 'worker',
          subKind: job.mode || 'worker',
          label: job.taskId || (job.name ? `@${job.name}` : 'Worker'),
          shortLabel: job.taskId || job.name || 'Worker',
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: job.taskId || null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: Boolean(job.reusedWorktree),
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 3. Validation lane segments (validationHistory, lastValidation.hostGate, active/recent validator jobs)
      const validationSegments = []
      const validationCoveredKeys = new Set()

      for (let i = 0; i < validationHistory.length; i++) {
        const entry = validationHistory[i]
        if (!entry || typeof entry !== 'object') continue
        const dur = Number.isFinite(Number(entry.durationMs)) && Number(entry.durationMs) >= 0
          ? Number(entry.durationMs)
          : null
        const rawEnd = parseTimelineTs(entry.finishedAt) ?? parseTimelineTs(entry.at)
        const rawStart = parseTimelineTs(entry.startedAt)
        let startedAt = rawStart
        let finishedAt = rawEnd
        if (startedAt !== null && (finishedAt === null || finishedAt < startedAt)) {
          finishedAt = dur !== null ? startedAt + dur : startedAt + 5000
        } else if (startedAt === null && finishedAt !== null) {
          startedAt = dur !== null ? Math.max(1, finishedAt - dur) : Math.max(1, finishedAt - 5000)
        }
        if (startedAt === null || finishedAt === null) continue
        const subKind = entry.validatorKind || entry.kind || 'validator'
        const childId = entry.childId || entry.childIds?.scrutiny || entry.childIds?.userTesting || null
        if (childId) validationCoveredKeys.add(`c:${childId}`)
        validationCoveredKeys.add(`v:${subKind}:${Math.round(finishedAt / 1000)}`)

        const verdict = entry.verdict || null
        const status = verdict === 'PASS' || verdict === 'PASS_WITH_NOTES'
          ? 'completed'
          : verdict === 'RETRY'
            ? 'warn'
            : verdict === 'ERROR'
              ? 'failed'
              : 'completed'

        validationSegments.push({
          id: `val-hist-${subKind}-${entry.round ?? i}-${entry.attempt ?? 0}-${i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, entry.milestoneId, entry.round),
          status,
          verdict,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: entry.milestoneId || null,
          round: Number.isInteger(entry.round) && entry.round > 0 ? entry.round : null,
          childId,
          runId: null,
          route: entry.route || null,
          retryAttempt: Number.isInteger(entry.attempt) && entry.attempt > 1 ? entry.attempt : 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      const hostGate = mission?.lastValidation?.hostGate && typeof mission.lastValidation.hostGate === 'object'
        ? mission.lastValidation.hostGate
        : null
      if (hostGate) {
        const hgEnd = parseTimelineTs(hostGate.ranAt)
        if (hgEnd !== null && !validationCoveredKeys.has(`v:host_gate:${Math.round(hgEnd / 1000)}`)) {
          const hgDur = Number.isFinite(Number(hostGate.durationMs)) && Number(hostGate.durationMs) >= 0
            ? Number(hostGate.durationMs)
            : 2000
          const hgStart = Math.max(1, hgEnd - hgDur)
          const hgPass = hostGate.passed === true || hostGate.status === 'pass'
          const hgFail = hostGate.passed === false || hostGate.status === 'fail' || hostGate.status === 'error'
          validationSegments.push({
            id: `val-host-gate-${hostGate.runId || hgEnd}`,
            laneKind: 'validation',
            subKind: 'host_gate',
            label: timelineValidationLabel('host_gate', mission?.lastValidation?.milestoneId, mission?.lastValidation?.round),
            status: hgPass ? 'completed' : (hgFail ? 'failed' : 'pending'),
            verdict: hgPass ? 'PASS' : (hgFail ? 'ERROR' : null),
            active: false,
            startedAt: hgStart,
            finishedAt: hgEnd,
            durationMs: Math.max(0, hgEnd - hgStart),
            deadlineMs: 0,
            taskId: null,
            milestoneId: mission?.lastValidation?.milestoneId || null,
            round: Number.isInteger(mission?.lastValidation?.round) && mission.lastValidation.round > 0 ? mission.lastValidation.round : null,
            childId: null,
            runId: hostGate.runId || null,
            route: null,
            retryAttempt: 0,
            reusedWorktree: false,
            stallState: 'healthy',
            currentTool: null,
          })
        }
      }

      for (let i = 0; i < activeJobs.length; i++) {
        const job = activeJobs[i]
        if (!job || job.role !== 'validator') continue
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        if (job.childId) validationCoveredKeys.add(`c:${job.childId}`)
        if (job.runId) validationCoveredKeys.add(`r:${job.runId}`)
        const deadlineMs = Number.isFinite(Number(job.deadlineMs)) && Number(job.deadlineMs) > 0
          ? Number(job.deadlineMs)
          : 0
        const subKind = job.validatorKind || 'validator'
        validationSegments.push({
          id: `val-active-${job.runId || job.childId || i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, job.milestoneId, null),
          status: job.stallState === 'stalled' ? 'stalled' : 'in_progress',
          verdict: null,
          active: true,
          startedAt,
          finishedAt: Math.max(startedAt, safeNow),
          durationMs: Math.max(0, safeNow - startedAt),
          deadlineMs,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: Number.isInteger(job.retryAttempt) && job.retryAttempt > 0 ? job.retryAttempt : 0,
          reusedWorktree: false,
          stallState: job.stallState || 'healthy',
          currentTool: job.currentTool || null,
        })
      }

      for (let i = 0; i < recentJobs.length; i++) {
        const job = recentJobs[i]
        if (!job || job.role !== 'validator') continue
        if ((job.runId && validationCoveredKeys.has(`r:${job.runId}`)) || (job.childId && validationCoveredKeys.has(`c:${job.childId}`))) {
          continue
        }
        const startedAt = parseTimelineTs(job.startedAt)
        if (startedAt === null) continue
        const rawEnd = parseTimelineTs(job.finishedAt)
        const finishedAt = rawEnd !== null && rawEnd >= startedAt ? rawEnd : startedAt + 1000
        const subKind = job.validatorKind || 'validator'
        validationSegments.push({
          id: `val-recent-${job.runId || job.childId || i}`,
          laneKind: 'validation',
          subKind,
          label: timelineValidationLabel(subKind, job.milestoneId, null),
          status: job.error ? 'failed' : (job.state || 'completed'),
          verdict: null,
          active: false,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          deadlineMs: 0,
          taskId: null,
          milestoneId: job.milestoneId || null,
          childId: job.childId || null,
          runId: job.runId || null,
          route: job.route || null,
          retryAttempt: 0,
          reusedWorktree: false,
          stallState: 'healthy',
          currentTool: null,
        })
      }

      // 4. Assemble swimlanes: Planning -> Worker 1..N (interval packed) -> Validation
      const lanes = []

      if (planningSegments.length > 0) {
        const packed = packSubRows(planningSegments)
        lanes.push({
          id: 'planning',
          kind: 'planning',
          index: 0,
          label: 'Planning',
          rowCount: packed.rowCount,
          segments: packed.segments,
        })
      }

      if (workerSegments.length > 0) {
        const sortedWorkers = [...workerSegments].sort((a, b) =>
          (a.startedAt - b.startedAt)
          || (a.finishedAt - b.finishedAt)
          || String(a.taskId || '').localeCompare(String(b.taskId || '')))
        const workerSlots = []
        const slotEnds = []

        for (const seg of sortedWorkers) {
          let chosen = -1
          for (let i = 0; i < slotEnds.length; i++) {
            if (slotEnds[i] <= seg.startedAt) {
              chosen = i
              slotEnds[i] = seg.finishedAt
              break
            }
          }
          if (chosen < 0) {
            chosen = workerSlots.length
            workerSlots.push([])
            slotEnds.push(seg.finishedAt)
          }
          seg.row = 0
          workerSlots[chosen].push(seg)
        }

        for (let i = 0; i < workerSlots.length; i++) {
          lanes.push({
            id: `worker-${i + 1}`,
            kind: 'worker',
            index: i + 1,
            label: `Worker ${i + 1}`,
            rowCount: 1,
            segments: workerSlots[i],
          })
        }
      }

      if (validationSegments.length > 0) {
        const packed = packSubRows(validationSegments)
        lanes.push({
          id: 'validation',
          kind: 'validation',
          index: 0,
          label: 'Validation',
          rowCount: packed.rowCount,
          segments: packed.segments,
        })
      }

      if (lanes.length === 0) {
        return {
          minTs: null,
          maxTs: null,
          totalDurationMs: 0,
          nowPct: null,
          wrapUpLeadMs,
          lanes: [],
          ticks: [],
        }
      }

      // 5. Compute deadlineAt, softWrapUpAt, global [minTs, maxTs], and normalized percentages.
      let minTs = Number.POSITIVE_INFINITY
      let maxTs = Number.NEGATIVE_INFINITY
      let hasActive = false

      for (const lane of lanes) {
        for (const seg of lane.segments) {
          if (seg.startedAt < minTs) minTs = seg.startedAt
          if (seg.finishedAt > maxTs) maxTs = seg.finishedAt
          if (seg.active) {
            hasActive = true
            if (safeNow > maxTs) maxTs = safeNow
          }
          if (seg.active && seg.deadlineMs > 0) {
            seg.deadlineAt = seg.startedAt + seg.deadlineMs
            if (seg.laneKind === 'worker' && seg.deadlineMs >= MIN_WRAP_UP_DEADLINE_MS) {
              seg.softWrapUpAt = Math.max(seg.startedAt, seg.deadlineAt - wrapUpLeadMs)
              seg.wrapUpLeadMs = wrapUpLeadMs
            } else {
              seg.softWrapUpAt = null
              seg.wrapUpLeadMs = 0
            }
            seg.inWrapUpWindow = Boolean(seg.softWrapUpAt !== null && safeNow >= seg.softWrapUpAt && safeNow < seg.deadlineAt)
            seg.pastDeadline = Boolean(safeNow >= seg.deadlineAt)
            if (seg.deadlineAt > maxTs) maxTs = seg.deadlineAt
          } else {
            seg.deadlineAt = null
            seg.softWrapUpAt = null
            seg.wrapUpLeadMs = 0
            seg.inWrapUpWindow = false
            seg.pastDeadline = false
          }
        }
      }

      const totalDurationMs = Math.max(1000, maxTs - minTs)
      maxTs = minTs + totalDurationMs
      const pctOf = ts => roundPct2(((ts - minTs) / totalDurationMs) * 100)

      for (const lane of lanes) {
        for (const seg of lane.segments) {
          seg.startPct = pctOf(seg.startedAt)
          const endPct = pctOf(seg.finishedAt)
          seg.widthPct = roundPct2(Math.max(0.8, Math.min(100 - seg.startPct, endPct - seg.startPct)))
          seg.wrapUpPct = seg.softWrapUpAt !== null ? pctOf(seg.softWrapUpAt) : null
          seg.deadlinePct = seg.deadlineAt !== null ? pctOf(seg.deadlineAt) : null
        }
      }

      const nowPct = hasActive && safeNow >= minTs && safeNow <= maxTs ? pctOf(safeNow) : null
      const ticks = computeTimelineTicks(minTs, maxTs, totalDurationMs, safeNow, hasActive, nowPct)

      return {
        minTs,
        maxTs,
        totalDurationMs,
        nowPct,
        wrapUpLeadMs,
        lanes,
        ticks,
      }
    }

    function ganttBarTone(seg) {
      if (seg.status === 'failed' || seg.status === 'stalled' || seg.status === 'error' || seg.status === 'timeout' || seg.verdict === 'ERROR' || seg.pastDeadline) {
        return {
          className: 'mp-gantt-bar-error',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-state-error-primary)',
          borderColor: 'var(--dsw-alias-state-error-primary)',
        }
      }
      if (seg.status === 'warn' || seg.status === 'blocked' || seg.status === 'retrying' || seg.verdict === 'RETRY' || seg.inWrapUpWindow || seg.stallState === 'warning') {
        return {
          className: 'mp-gantt-bar-warn',
          background: 'var(--dsw-alias-state-warn-tertiary)',
          color: 'var(--dsw-alias-state-warn-label)',
          borderColor: 'var(--dsw-alias-state-warn-label)',
        }
      }
      if (seg.active) {
        return {
          className: 'mp-gantt-bar-running',
          background: 'var(--dsw-alias-state-business-primary)',
          color: 'var(--dsw-alias-label-primary-foreground)',
          borderColor: 'var(--dsw-alias-state-business-primary)',
        }
      }
      if (seg.laneKind === 'planning') {
        return {
          className: 'mp-gantt-bar-planning',
          background: 'var(--dsw-alias-state-business-tertiary)',
          color: 'var(--dsw-alias-state-business-primary)',
          borderColor: 'var(--dsw-alias-state-business-primary)',
        }
      }
      return {
        className: 'mp-gantt-bar-done',
        background: 'var(--dsw-alias-state-success-tertiary)',
        color: 'var(--dsw-alias-state-success-primary)',
        borderColor: 'var(--dsw-alias-state-success-primary)',
      }
    }

    function localizedGanttLaneLabel(lane, t) {
      if (lane.kind === 'planning') return dagGanttT(t, 'cockpit.gantt.lane.planning', 'Planning')
      if (lane.kind === 'validation') return dagGanttT(t, 'cockpit.gantt.lane.validation', 'Validation')
      return dagGanttT(t, 'cockpit.gantt.lane.worker', 'Worker {index}', { index: lane.index })
    }

    function localizedGanttSegmentLabel(seg, t) {
      if (seg.laneKind === 'worker') return seg.shortLabel || seg.label
      if (seg.laneKind === 'validation') {
        let base = dagGanttT(t, 'cockpit.gantt.validator', 'Validator')
        if (seg.subKind === 'host_gate' || seg.subKind === 'hostGate') {
          base = dagGanttT(t, 'cockpit.gantt.hostGate', 'Host Gate')
        } else if (seg.subKind === 'scrutiny') {
          base = dagGanttT(t, 'cockpit.gantt.scrutiny', 'Scrutiny')
        } else if (seg.subKind === 'user_testing' || seg.subKind === 'userTesting') {
          base = dagGanttT(t, 'cockpit.gantt.userTesting', 'User Testing')
        }
        const suffix = [
          seg.milestoneId ? String(seg.milestoneId) : null,
          Number.isInteger(seg.round) && seg.round > 0 ? `R${seg.round}` : null,
        ].filter(Boolean).join(' ')
        return suffix ? `${base} ${suffix}` : base
      }
      if (seg.subKind === 'planning_advisor' || seg.subKind === 'plan_advisor' || seg.subKind === 'planning_critic' || seg.subKind === 'advise') {
        return dagGanttT(t, 'cockpit.gantt.advisor', 'Advisor')
      }
      return seg.label || dagGanttT(t, 'cockpit.gantt.scout', 'Scout')
    }

    /**
     * Live Swimlane Gantt Timeline for Planning, Workers, and Validation with Wrap-up & Deadline markers.
     */
    function MissionGanttTimeline({ mission, liveActivity, onSelectTask, onOpenSubagent, t, nowMs: propNowMs }) {
      const mergedLive = mergeActiveJobs(mission, liveActivity)
      const hasLiveRun = mergedLive.length > 0 || isMissionRunning(mission)
      useLiveTick(hasLiveRun && propNowMs === undefined)

      const nowMs = typeof propNowMs === 'number' && Number.isFinite(propNowMs) && propNowMs > 0
        ? propNowMs
        : Date.now()
      const timeline = buildMissionTimelineLanes(mission, liveActivity, nowMs)
      const title = dagGanttT(t, 'cockpit.gantt.title', 'Execution & Validation Timeline')

      if (timeline.lanes.length === 0) {
        return h('section', {
          className: 'mp-gantt-card',
          'data-mission-gantt': 'empty',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            minWidth: 0,
          },
        },
          h('p', { style: S.title }, title),
          h('p', { style: S.note }, dagGanttT(
            t,
            'cockpit.gantt.empty',
            'No timestamped agent runs yet. Live planning scouts, workers, and validators will populate this timeline as they run.',
          )))
      }

      let activeCount = 0
      for (const lane of timeline.lanes) {
        for (const seg of lane.segments) {
          if (seg.active) activeCount += 1
        }
      }

      const leadText = formatWireDuration(timeline.wrapUpLeadMs) || '240s'
      const spanText = formatWireDuration(timeline.totalDurationMs) || '0s'

      return h('section', {
        className: 'mp-gantt-card',
        'data-mission-gantt': 'ready',
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          padding: '12px 14px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          minWidth: 0,
        },
      },
        h('div', {
          className: 'mp-gantt-header',
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexWrap: 'wrap',
            minWidth: 0,
          },
        },
          h('div', { style: S.row },
            h('p', { style: S.title }, title),
            h('span', { style: S.pill }, dagGanttT(t, 'cockpit.gantt.span', 'Span: {duration}', { duration: spanText })),
            activeCount > 0
              ? h('span', { style: { ...S.pill, ...S.pillActive } }, dagGanttT(t, 'cockpit.gantt.activeCount', '{count} live', { count: activeCount }))
              : null),
          h('div', {
            className: 'mp-gantt-legend',
            'data-mission-gantt-legend': '',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              fontSize: '11px',
              color: 'var(--dsw-alias-label-secondary)',
            },
          },
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '10px', height: '8px', borderRadius: '2px', background: 'var(--dsw-alias-state-business-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.running', 'Running')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '10px', height: '8px', borderRadius: '2px', background: 'var(--dsw-alias-state-success-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.done', 'Done / Pass')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '2px', height: '10px', background: 'var(--dsw-alias-state-warn-label)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.wrapUp', 'Wrap-up (T-{lead})', { lead: leadText })),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { display: 'inline-block', width: '2px', height: '10px', background: 'var(--dsw-alias-state-error-primary)' } }),
              dagGanttT(t, 'cockpit.gantt.legend.deadline', 'Deadline')),
            h('span', { className: 'mp-gantt-legend-item', style: { display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' } },
              h('span', { 'aria-hidden': 'true', style: { fontWeight: 700, color: 'var(--dsw-alias-state-business-primary)' } }, '♨'),
              dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry')))),
        h('div', {
          className: 'mp-gantt-scroll',
          style: { width: '100%', overflowX: 'auto', minWidth: 0 },
        },
          h('div', {
            className: 'mp-gantt-board',
            style: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: '520px' },
          },
            // Time-axis header ticks
            h('div', {
              className: 'mp-gantt-axis',
              'data-mission-gantt-axis': '',
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                paddingBottom: '4px',
                borderBottom: '1px solid var(--dsw-alias-border-l1)',
              },
            },
              h('div', { style: { flex: '0 0 112px', fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' } }),
              h('div', {
                className: 'mp-gantt-axis-track',
                style: { position: 'relative', flex: '1 1 auto', height: '18px', minWidth: 0 },
              },
                ...timeline.ticks.map((tick, idx) => {
                  const transform = tick.pct <= 2
                    ? 'translateX(0)'
                    : tick.pct >= 98
                      ? 'translateX(-100%)'
                      : 'translateX(-50%)'
                  const label = tick.isNow
                    ? dagGanttT(t, 'cockpit.gantt.now', 'Now')
                    : tick.label
                  return h('span', {
                    key: `tick-${idx}-${tick.pct}`,
                    className: tick.isNow ? 'mp-gantt-tick mp-gantt-tick-now' : 'mp-gantt-tick',
                    'data-mission-gantt-tick': label,
                    style: {
                      position: 'absolute',
                      top: 0,
                      left: `${tick.pct}%`,
                      marginLeft: tick.isNow && tick.pct < 5 ? '22px' : undefined,
                      transform,
                      fontSize: '10px',
                      lineHeight: '16px',
                      fontWeight: tick.isNow ? 600 : 400,
                      color: tick.isNow ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-tertiary)',
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                    },
                  }, label)
                }))),
            // Swimlane rows
            ...timeline.lanes.map(lane => {
              const trackHeight = GANTT_ROW_PAD * 2 + lane.rowCount * GANTT_ROW_HEIGHT
              const laneLabel = localizedGanttLaneLabel(lane, t)
              return h('div', {
                key: lane.id,
                className: 'mp-gantt-lane',
                'data-mission-gantt-lane': lane.id,
                style: { display: 'flex', alignItems: 'stretch', gap: '8px', minHeight: `${trackHeight}px` },
              },
                h('div', {
                  className: 'mp-gantt-lane-label',
                  style: {
                    flex: '0 0 112px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '4px',
                    padding: '4px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    fontSize: '11px',
                    fontWeight: 600,
                    color: 'var(--dsw-alias-label-secondary)',
                    boxSizing: 'border-box',
                  },
                },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, laneLabel),
                  h('span', { style: { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' } }, String(lane.segments.length))),
                h('div', {
                  className: 'mp-gantt-track',
                  style: {
                    position: 'relative',
                    flex: '1 1 auto',
                    minWidth: 0,
                    height: `${trackHeight}px`,
                    borderRadius: '6px',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    overflow: 'hidden',
                  },
                },
                  // Subtle vertical tick gridlines
                  ...timeline.ticks
                    .filter(tick => tick.pct > 0 && tick.pct < 100 && !tick.isNow)
                    .map((tick, idx) => h('span', {
                      key: `grid-${idx}`,
                      className: 'mp-gantt-gridline',
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${tick.pct}%`,
                        width: '1px',
                        background: 'var(--dsw-alias-border-l1)',
                        opacity: 0.55,
                        pointerEvents: 'none',
                      },
                    })),
                  // Live "Now" vertical cursor
                  timeline.nowPct !== null
                    ? h('span', {
                      className: 'mp-gantt-now-line',
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        top: 0,
                        bottom: 0,
                        left: `${timeline.nowPct}%`,
                        width: '1.5px',
                        background: 'var(--dsw-alias-state-business-primary)',
                        opacity: 0.7,
                        pointerEvents: 'none',
                        zIndex: 2,
                      },
                    })
                    : null,
                  // Segment runways, bars, wrap-up & deadline markers
                  ...lane.segments.flatMap(seg => {
                    const rowTop = GANTT_ROW_PAD + (seg.row || 0) * GANTT_ROW_HEIGHT + 3
                    const tone = ganttBarTone(seg)
                    const barLabel = localizedGanttSegmentLabel(seg, t)
                    const durText = formatWireDuration(seg.durationMs)
                    const routeText = formatRouteLabel(seg.route)
                    const canClickTask = Boolean(seg.taskId && typeof onSelectTask === 'function')
                    const canClickSubagent = Boolean(seg.childId && typeof onOpenSubagent === 'function')
                    const interactive = canClickTask || canClickSubagent

                    const segWrapLead = formatWireDuration(seg.wrapUpLeadMs) || leadText
                    const segDeadlineText = seg.deadlineMs > 0 ? formatWireDuration(seg.deadlineMs) : null
                    const tooltipLines = [
                      `${seg.label}${seg.verdict ? ` · ${seg.verdict}` : ''}`,
                      [durText, routeText].filter(Boolean).join(' · ') || null,
                      seg.retryAttempt > 0 ? dagGanttT(t, 'cockpit.gantt.retryBadge', '↻×{count}', { count: seg.retryAttempt }) : null,
                      seg.reusedWorktree ? dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry') : null,
                      seg.wrapUpPct !== null ? dagGanttT(t, 'cockpit.gantt.marker.wrapUp', 'Soft wrap-up marker (T-{lead})', { lead: segWrapLead }) : null,
                      seg.deadlinePct !== null && segDeadlineText
                        ? dagGanttT(t, 'cockpit.gantt.marker.deadline', 'Hard deadline ({duration})', { duration: segDeadlineText })
                        : null,
                    ].filter(Boolean)

                    const elements = []

                    if (seg.active && seg.deadlinePct !== null && seg.deadlinePct > seg.startPct) {
                      const runwayWidth = roundPct2(Math.max(seg.widthPct, seg.deadlinePct - seg.startPct))
                      elements.push(h('span', {
                        key: `${seg.id}-runway`,
                        className: 'mp-gantt-runway',
                        'aria-hidden': 'true',
                        style: {
                          position: 'absolute',
                          top: `${rowTop}px`,
                          left: `${seg.startPct}%`,
                          width: `${runwayWidth}%`,
                          height: '22px',
                          borderRadius: '5px',
                          background: 'var(--dsw-alias-bg-layer-3)',
                          opacity: 0.55,
                          border: '1px dashed var(--dsw-alias-border-l2)',
                          boxSizing: 'border-box',
                          pointerEvents: 'none',
                        },
                      }))
                    }

                    elements.push(h('button', {
                      key: seg.id,
                      type: 'button',
                      className: ['mp-gantt-bar', 'mp-control', tone.className, seg.active ? 'mp-gantt-bar-live' : ''].filter(Boolean).join(' '),
                      'data-mission-gantt-bar': seg.id,
                      'data-mission-gantt-active': seg.active ? 'true' : undefined,
                      'data-mission-gantt-task': seg.taskId || undefined,
                      'data-mission-gantt-child': seg.childId || undefined,
                      disabled: !interactive,
                      title: tooltipLines.join('\n'),
                      'aria-label': dagGanttT(t, 'cockpit.gantt.inspectBar', 'Inspect {label}', { label: seg.label }),
                      style: {
                        position: 'absolute',
                        top: `${rowTop}px`,
                        left: `${seg.startPct}%`,
                        width: `${seg.widthPct}%`,
                        height: '22px',
                        padding: '0 6px',
                        borderRadius: '5px',
                        border: `1px solid ${tone.borderColor}`,
                        background: tone.background,
                        color: tone.color,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontSize: '10px',
                        lineHeight: '1',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        cursor: interactive ? 'pointer' : 'default',
                        boxSizing: 'border-box',
                        zIndex: 3,
                      },
                      onClick: () => {
                        if (canClickTask) onSelectTask(seg.taskId)
                        else if (canClickSubagent) onOpenSubagent(seg.childId, 'one-shot')
                      },
                    },
                      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, barLabel),
                      durText
                        ? h('span', { style: { opacity: 0.85, fontWeight: 500, flexShrink: 0 } }, durText)
                        : null,
                      seg.retryAttempt > 0
                        ? h('span', {
                          className: 'mp-gantt-badge',
                          'data-mission-gantt-retry': String(seg.retryAttempt),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            padding: '0 4px',
                            borderRadius: '999px',
                            fontSize: '9px',
                            lineHeight: '14px',
                            background: 'var(--dsw-alias-bg-layer-1)',
                            color: 'var(--dsw-alias-label-primary)',
                            flexShrink: 0,
                          },
                        }, dagGanttT(t, 'cockpit.gantt.retryBadge', '↻×{count}', { count: seg.retryAttempt }))
                        : null,
                      seg.reusedWorktree
                        ? h('span', {
                          className: 'mp-gantt-badge',
                          'data-mission-gantt-warm-retry': 'true',
                          title: dagGanttT(t, 'cockpit.gantt.legend.warmRetry', 'Warm Retry'),
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            padding: '0 3px',
                            borderRadius: '999px',
                            fontSize: '9px',
                            lineHeight: '14px',
                            background: 'var(--dsw-alias-state-business-tertiary)',
                            color: 'var(--dsw-alias-state-business-primary)',
                            flexShrink: 0,
                          },
                        }, '♨')
                        : null))

                    if (seg.active && seg.wrapUpPct !== null) {
                      const wrapLeft = seg.wrapUpPct >= 99.5 ? 'calc(100% - 2px)' : `${seg.wrapUpPct}%`
                      elements.push(h('span', {
                        key: `${seg.id}-wrapup`,
                        className: 'mp-gantt-marker-wrapup',
                        'data-mission-gantt-wrapup': seg.id,
                        title: dagGanttT(t, 'cockpit.gantt.marker.wrapUp', 'Soft wrap-up marker (T-{lead})', { lead: segWrapLead }),
                        style: {
                          position: 'absolute',
                          top: `${rowTop - 2}px`,
                          left: wrapLeft,
                          width: '2px',
                          height: '26px',
                          background: 'var(--dsw-alias-state-warn-label)',
                          zIndex: 4,
                        },
                      }))
                    }

                    if (seg.active && seg.deadlinePct !== null) {
                      const deadlineLeft = seg.deadlinePct >= 99.5 ? 'calc(100% - 2px)' : `${seg.deadlinePct}%`
                      elements.push(h('span', {
                        key: `${seg.id}-deadline`,
                        className: 'mp-gantt-marker-deadline',
                        'data-mission-gantt-deadline': seg.id,
                        title: dagGanttT(t, 'cockpit.gantt.marker.deadline', 'Hard deadline ({duration})', { duration: segDeadlineText || '' }),
                        style: {
                          position: 'absolute',
                          top: `${rowTop - 2}px`,
                          left: deadlineLeft,
                          width: '2px',
                          height: '26px',
                          background: 'var(--dsw-alias-state-error-primary)',
                          zIndex: 4,
                        },
                      }))
                    }

                    return elements
                  })))
            }))))
    }
