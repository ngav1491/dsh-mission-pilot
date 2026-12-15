// Externalized Mission directory (P1-3): plan.md, validation-contract.md,
// tasks.json, knowledge.md and reports/.
//
// Workers and Validators read these files instead of receiving every detail
// inline, and the Lead/Scrutiny pair appends durable knowledge across waves.
// Writes are atomic, directories are 0o700 and files 0o600.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { sanitizeFileKey } from './state.js'
import { sortedMilestones, milestoneProgress, assertionSummary } from './contract.js'
import { atomicWriteSyncSafe, isPathInsideCrossPlatform, truncateOutputTail } from './platform.js'

export const MISSION_DIR_NAME = 'mission'
export const MAX_KNOWLEDGE_BYTES = 64 * 1024
export const MAX_RESEARCH_BYTES = 192 * 1024
export const MAX_ARTIFACT_BYTES = 256 * 1024
export const ARTIFACT_FILES = Object.freeze({
  plan: 'plan.md',
  contract: 'validation-contract.md',
  tasks: 'tasks.json',
  knowledge: 'knowledge.md',
  research: 'research.md',
  reports: 'reports',
})

const FIXED_ARTIFACT_KINDS = Object.freeze({
  plan: ARTIFACT_FILES.plan,
  contract: ARTIFACT_FILES.contract,
  tasks: ARTIFACT_FILES.tasks,
  knowledge: ARTIFACT_FILES.knowledge,
  research: ARTIFACT_FILES.research,
})

const PLAN_VERSION_NAME_RE = /^plan-v\d{1,4}\.md$/
const REPORT_NAME_RE = /^(?:(?:candidate|validator|worker|critic|research)-[A-Za-z0-9._-]{1,160}\.md|host-gate-[A-Za-z0-9._-]{1,160}\.(?:log|md))$/

/**
 * Resolve an allowlisted artifact address inside one session's mission directory.
 * Accepts `name === undefined || name === null` for single-file kinds (`plan`,
 * `contract`, `tasks`, `knowledge`), strict `plan-v<N>.md` for `plan_version`,
 * and strict `(candidate|validator|worker)-*.md` for `report`.
 */
export function resolveArtifactPath(stateDir, body) {
  if (typeof stateDir !== 'string' || !stateDir || !isPlainObject(body)) return null
  const { sessionId, kind, name } = body
  if (typeof sessionId !== 'string' || !sessionId) return null
  const base = resolve(missionArtifactDir(stateDir, sessionId) ?? '')
  if (!base || base === resolve('')) return null
  let rel
  if (typeof kind === 'string' && Object.hasOwn(FIXED_ARTIFACT_KINDS, kind) && (name === undefined || name === null)) {
    rel = FIXED_ARTIFACT_KINDS[kind]
  } else if (kind === 'plan_version' && typeof name === 'string' && PLAN_VERSION_NAME_RE.test(name)) {
    rel = name
  } else if (kind === 'report' && typeof name === 'string' && REPORT_NAME_RE.test(name) && !name.includes('..')) {
    rel = join(ARTIFACT_FILES.reports, name)
  } else {
    return null
  }
  const full = resolve(base, rel)
  if (!isPathInsideCrossPlatform(full, base, { allowEqual: false })) return null
  return { full, label: rel }
}

/**
 * Read an allowlisted Mission artifact with symlink refusal, realpath
 * containment, and `MAX_ARTIFACT_BYTES` cap.
 */
export function readArtifact(stateDir, body) {
  const located = resolveArtifactPath(stateDir, body)
  if (!located) return { ok: false, error: 'invalid artifact address' }
  try {
    const link = lstatSync(located.full)
    if (link.isSymbolicLink()) return { ok: false, error: 'artifact unavailable' }
    const realFile = realpathSync(located.full)
    const missionDir = missionArtifactDir(stateDir, body?.sessionId)
    const realBase = realpathSync(missionDir ?? resolve(located.full, '..'))
    if (!isPathInsideCrossPlatform(realFile, realBase, { allowEqual: true })) {
      return { ok: false, error: 'artifact unavailable' }
    }
    const stat = statSync(realFile)
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return { ok: false, error: 'artifact unavailable or too large' }
    const text = readFileSync(realFile, 'utf8')
    return {
      ok: true,
      value: {
        name: located.label,
        text,
        updatedAt: stat.mtimeMs,
        revision: createHash('sha256').update(text).digest('hex').slice(0, 16),
      },
    }
  } catch {
    return { ok: false, error: 'artifact unavailable' }
  }
}

const DIR_MODE = 0o700
const FILE_MODE = 0o600

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cell(value) {
  return String(value ?? '').replace(/\r?\n/gu, ' ').replaceAll('|', '\\|').trim()
}

function formatTime(value) {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  return '—'
}

/** Canonical mission artifact directory for one session. */
export function missionArtifactDir(stateDir, sessionId) {
  if (typeof stateDir !== 'string' || !stateDir.trim() || typeof sessionId !== 'string' || !sessionId) return null
  return join(stateDir, 'sessions', sanitizeFileKey(sessionId), MISSION_DIR_NAME)
}

/** Sanitize a task identifier for safe use inside `reports/worker-<id>-a<attempt>.md`. */
export function sanitizeReportTaskId(taskId) {
  const cleaned = String(taskId ?? 'task')
    .replace(/[^a-zA-Z0-9_-]/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 48)
  return cleaned || 'task'
}

export const DEFAULT_WORKER_REPORT_EXCERPT_CHARS = 2_500

/**
 * Safely read a bounded excerpt of a prior worker report stored inside
 * `artifactsDir` (`$DSH_HOME/.../mission/reports/worker-*.md`). Enforces strict
 * containment (`isPathInsideCrossPlatform`), symlink refusal, and `maxChars` cap.
 * Returns `null` if missing, invalid, symlinked, or outside `artifactsDir`.
 */
export function readWorkerReportExcerpt(artifactsDir, reportPathOrName, maxChars = DEFAULT_WORKER_REPORT_EXCERPT_CHARS) {
  if (typeof artifactsDir !== 'string' || !artifactsDir.trim()) return null
  if (typeof reportPathOrName !== 'string' || !reportPathOrName.trim()) return null
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_WORKER_REPORT_EXCERPT_CHARS
  try {
    const baseDir = resolve(artifactsDir.trim())
    const rawTarget = reportPathOrName.trim()
    let candidate
    if (isAbsolute(rawTarget)) {
      candidate = resolve(rawTarget)
    } else if (/^reports[\\/]/u.test(rawTarget)) {
      candidate = resolve(baseDir, rawTarget)
    } else {
      candidate = resolve(baseDir, ARTIFACT_FILES.reports, rawTarget)
    }
    if (!isPathInsideCrossPlatform(candidate, baseDir, { allowEqual: false })) return null
    const link = lstatSync(candidate)
    if (link.isSymbolicLink() || !link.isFile()) return null
    const realBase = realpathSync(baseDir)
    const realTarget = realpathSync(candidate)
    if (!isPathInsideCrossPlatform(realTarget, realBase, { allowEqual: false })) return null
    const stat = statSync(realTarget)
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return null
    const text = readFileSync(realTarget, 'utf8').trim()
    if (!text) return null
    if (text.length <= limit) return text
    const marker = '\n\n… (excerpt truncated) …\n\n'
    if (limit <= marker.length + 40) {
      return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
    }
    const available = limit - marker.length
    const headLen = Math.floor(available * 0.4)
    const tailLen = available - headLen
    return `${text.slice(0, headLen).trimEnd()}${marker}${text.slice(text.length - tailLen).trimStart()}`
  } catch {
    return null
  }
}

/**
 * Format a `# [BLOCKED — ESCALATED] Worker report` Markdown artifact capturing
 * structured escalation metadata, preserved `gitSummary` commits/dirty files,
 * and optional worker output excerpt (ADR-0006).
 */
export function formatBlockedWorkerReport({
  task = null,
  job = null,
  escalation = null,
  gitSummary = null,
  outputText = '',
  at = Date.now(),
} = {}) {
  const esc = isPlainObject(escalation) ? escalation : {}
  const taskId = task?.id ?? job?.taskId ?? 'unknown'
  const subject = task?.subject ?? ''
  const mode = task?.mode ?? job?.mode ?? 'worktree'
  const attempt = Number.isInteger(task?.attempts) && task.attempts >= 1 ? task.attempts : 1
  const reasonCode = String(esc.reasonCode ?? esc.reason_code ?? 'external_blocker')
  const summary = String(esc.summary ?? '').trim() || '(no escalation summary provided)'
  const reqScopes = Array.isArray(esc.requestedWriteScopes ?? esc.requested_write_scopes)
    ? (esc.requestedWriteScopes ?? esc.requested_write_scopes).filter(Boolean)
    : []
  const reqGroups = Array.isArray(esc.requestedToolGroups ?? esc.requested_tool_groups)
    ? (esc.requestedToolGroups ?? esc.requested_tool_groups).filter(Boolean)
    : []
  const reqSkills = Array.isArray(esc.requestedSkills ?? esc.requested_skills)
    ? (esc.requestedSkills ?? esc.requested_skills).filter(Boolean)
    : []
  const blockingDep = esc.blockingDep ?? esc.blocking_dep ?? null
  const partialProgress = String(esc.partialProgress ?? esc.partial_progress ?? '').trim()

  const lines = [
    `# [BLOCKED — ESCALATED] Worker report — \`${cell(taskId)}\``,
    '',
    `- **Task:** \`${cell(taskId)}\`${subject ? ` — ${cell(subject)}` : ''}`,
    `- **Mode:** \`${cell(mode)}\` · **Attempt:** #${attempt}`,
    `- **Worker:** ${job?.name ? `\`${cell(job.name)}\`` : '—'} · **Route:** \`${formatCompactRoute(job?.route)}\``,
    `- **Reason code:** \`${cell(reasonCode)}\``,
    `- **Escalated at:** ${formatTime(esc.at ?? at)}`,
    '',
    '## Blocker Summary',
    '',
    summary,
  ]

  if (reqScopes.length > 0) {
    lines.push('', '## Requested Write Scopes', '', ...reqScopes.map(s => `- \`${cell(s)}\``))
  }
  if (reqGroups.length > 0) {
    lines.push('', '## Requested Tool Groups', '', ...reqGroups.map(g => `- \`${cell(g)}\``))
  }
  if (reqSkills.length > 0) {
    lines.push('', '## Requested Skills', '', ...reqSkills.map(s => `- \`${cell(s)}\``))
  }
  if (blockingDep) {
    lines.push('', '## Blocking Dependency', '', `- \`${cell(blockingDep)}\``)
  }
  if (partialProgress) {
    lines.push('', '## Partial Progress', '', partialProgress)
  }

  const gs = isPlainObject(gitSummary) ? gitSummary : (isPlainObject(task?.gitSummary) ? task.gitSummary : null)
  if (gs) {
    const commits = Array.isArray(gs.commits) ? gs.commits : []
    const dirtyFiles = Array.isArray(gs.dirtyFiles) ? gs.dirtyFiles : []
    lines.push(
      '',
      '## Preserved Worktree State (gitSummary)',
      '',
      `- **Branch:** ${gs.branch ? `\`${cell(gs.branch)}\`` : '—'}`,
      `- **Base HEAD:** ${gs.baseHead ? `\`${cell(String(gs.baseHead).slice(0, 12))}\`` : '—'} · **Current HEAD:** ${gs.head ? `\`${cell(String(gs.head).slice(0, 12))}\`` : '—'}`,
      `- **Commits (${commits.length}):** ${commits.length > 0 ? commits.slice(0, 20).map(c => `\`${cell(typeof c === 'string' ? c : (c?.sha || c?.subject || ''))}\``).join(', ') : 'none'}`,
      `- **Dirty files (${dirtyFiles.length}):** ${dirtyFiles.length > 0 ? dirtyFiles.slice(0, 30).map(f => `\`${cell(typeof f === 'string' ? f : (f?.path || ''))}\``).join(', ') : 'none'}`,
    )
  }

  const cleanOut = typeof outputText === 'string' ? outputText.trim() : ''
  if (cleanOut) {
    lines.push('', '## Worker Notes', '', cleanOut.slice(0, 8_000))
  }

  const structuredPayload = {
    reasonCode,
    summary,
    ...(reqScopes.length > 0 ? { requestedWriteScopes: reqScopes } : {}),
    ...(reqGroups.length > 0 ? { requestedToolGroups: reqGroups } : {}),
    ...(reqSkills.length > 0 ? { requestedSkills: reqSkills } : {}),
    ...(blockingDep ? { blockingDep } : {}),
    ...(partialProgress ? { partialProgress } : {}),
    at: esc.at ?? formatTime(at),
  }
  lines.push('', '## Escalation Payload', '', '```json', JSON.stringify(structuredPayload, null, 2), '```')
  return `${lines.join('\n').trim()}\n`
}

/**
 * Persist a worker's full markdown report to
 * `<artifactsDir>/reports/worker-<sanitized-taskId>-a<attempt>.md`.
 * Best-effort: returns the written path, or `null` when `artifactsDir` is
 * unavailable, `content` is empty, or writing fails.
 */
export function writeWorkerReport(artifactsDir, { taskId, attempt = 1, content, logger = null } = {}) {
  if (typeof artifactsDir !== 'string' || !artifactsDir.trim()) return null
  if (typeof content !== 'string' || !content.trim()) return null
  try {
    const baseDir = resolve(artifactsDir)
    const baseReportsDir = resolve(baseDir, ARTIFACT_FILES.reports)
    const safeTask = sanitizeReportTaskId(taskId)
    const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1
    const target = resolve(baseReportsDir, `worker-${safeTask}-a${safeAttempt}.md`)
    if (!isPathInsideCrossPlatform(target, baseReportsDir, { allowEqual: false })) return null
    mkdirSync(baseDir, { recursive: true, mode: DIR_MODE })
    mkdirSync(baseReportsDir, { recursive: true, mode: DIR_MODE })
    atomicWriteSync(target, content)
    return target
  } catch (error) {
    try {
      logger?.warn?.(`Mission artifacts: không ghi được worker report (${taskId}): ${error?.message || String(error)}`)
    } catch { /* ignore logger */ }
    return null
  }
}

/**
 * Persist an individual Adversarial Plan Critic verdict report into
 * `reports/critic-r<round>-<id>.md` (0o600 atomic, path-contained) and return
 * its filename (`null` on failure).
 */
export function writeCriticReport(artifactsDir, {
  round = 1,
  runId = null,
  verdict = 'UNKNOWN',
  modelLabel = null,
  summary = '',
  verifiedPaths = [],
  criticalFindings = [],
  warnings = [],
  openQuestions = [],
  error = null,
  at = Date.now(),
  logger = null,
} = {}) {
  if (typeof artifactsDir !== 'string' || !artifactsDir.trim()) return null
  try {
    const baseDir = resolve(artifactsDir)
    const baseReportsDir = resolve(baseDir, ARTIFACT_FILES.reports)
    const safeRound = Number.isSafeInteger(round) && round >= 0 ? round : 1
    const rawSuffix = typeof runId === 'string' && runId.trim()
      ? sanitizeFileKey(runId.trim())
      : createHash('sha256').update(`${safeRound}:${String(at)}:${String(verdict)}`).digest('hex').slice(0, 8)
    const safeSuffix = String(rawSuffix).replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 32) || 'run'
    const name = `critic-r${safeRound}-${safeSuffix}.md`
    const target = resolve(baseReportsDir, name)
    if (!isPathInsideCrossPlatform(target, baseReportsDir, { allowEqual: false })) return null
    const lines = [
      `# Adversarial Plan Critic — round ${safeRound}`,
      '',
      `- **Verdict:** \`${String(verdict ?? 'UNKNOWN')}\``,
      `- **Model:** ${modelLabel || '—'}`,
      `- **At:** ${typeof at === 'string' ? at : formatTime(at)}`,
    ]
    if (error) lines.push(`- **Error:** ${String(error).replace(/\r?\n/gu, ' ')}`)
    lines.push('', '## Summary', '', String(summary ?? '').trim() || '_(empty)_')
    if (Array.isArray(criticalFindings) && criticalFindings.length > 0) {
      lines.push('', '## Critical Findings', '')
      for (const f of criticalFindings) {
        const area = f?.area ? `[${f.area}] ` : ''
        const ev = f?.evidence ? ` (evidence: ${String(f.evidence).replace(/\r?\n/gu, ' ')})` : ''
        lines.push(`- ${area}${String(f?.message ?? '').replace(/\r?\n/gu, ' ')}${ev}`)
      }
    }
    if (Array.isArray(warnings) && warnings.length > 0) {
      lines.push('', '## Warnings', '')
      for (const w of warnings) lines.push(`- ${String(w).replace(/\r?\n/gu, ' ')}`)
    }
    if (Array.isArray(openQuestions) && openQuestions.length > 0) {
      lines.push('', '## Open Questions', '')
      for (const q of openQuestions) lines.push(`- ${String(q).replace(/\r?\n/gu, ' ')}`)
    }
    if (Array.isArray(verifiedPaths) && verifiedPaths.length > 0) {
      lines.push('', '## Verified Paths', '')
      for (const p of verifiedPaths) lines.push(`- \`${String(p).replace(/`/gu, "'")}\``)
    }
    mkdirSync(baseDir, { recursive: true, mode: DIR_MODE })
    mkdirSync(baseReportsDir, { recursive: true, mode: DIR_MODE })
    atomicWriteSync(target, `${lines.join('\n').trim()}\n`)
    return name
  } catch (err) {
    try {
      logger?.warn?.(`Mission artifacts: không ghi được critic report: ${err?.message || String(err)}`)
    } catch { /* ignore */ }
    return null
  }
}

/**
 * Persist an individual Planning Research subagent report into
 * `reports/research-r<run>-<role>-<id>.md` and return its filename (`null` on failure).
 */
export function writeResearchReport(artifactsDir, {
  runNumber = 1,
  runId = null,
  role = 'research',
  focus = '',
  status = 'completed',
  model = '',
  fullText = '',
  error = null,
  at = Date.now(),
  logger = null,
} = {}) {
  if (typeof artifactsDir !== 'string' || !artifactsDir.trim()) return null
  try {
    const baseDir = resolve(artifactsDir)
    const baseReportsDir = resolve(baseDir, ARTIFACT_FILES.reports)
    const safeRun = Number.isSafeInteger(runNumber) && runNumber >= 1 ? runNumber : 1
    const safeRole = String(role ?? 'research').replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 40) || 'research'
    const rawSuffix = typeof runId === 'string' && runId.trim()
      ? sanitizeFileKey(runId.trim())
      : createHash('sha256').update(`${safeRun}:${safeRole}:${String(at)}`).digest('hex').slice(0, 8)
    const safeSuffix = String(rawSuffix).replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 24) || 'run'
    const name = `research-r${safeRun}-${safeRole}-${safeSuffix}.md`
    const target = resolve(baseReportsDir, name)
    if (!isPathInsideCrossPlatform(target, baseReportsDir, { allowEqual: false })) return null
    const lines = [
      `# Planning Research — ${safeRole} (run ${safeRun})`,
      '',
      `- **Status:** \`${String(status ?? 'completed')}\``,
      `- **Model:** ${model || '—'}`,
      `- **Focus:** ${String(focus ?? '').replace(/\r?\n/gu, ' ') || '—'}`,
      `- **At:** ${formatTime(at)}`,
    ]
    if (error) lines.push(`- **Error:** ${String(error).replace(/\r?\n/gu, ' ')}`)
    lines.push('', '## Findings', '', String(fullText ?? '').trim() || '_(empty)_')
    mkdirSync(baseDir, { recursive: true, mode: DIR_MODE })
    mkdirSync(baseReportsDir, { recursive: true, mode: DIR_MODE })
    atomicWriteSync(target, `${lines.join('\n').trim()}\n`)
    return name
  } catch (err) {
    try {
      logger?.warn?.(`Mission artifacts: không ghi được research report (${role}): ${err?.message || String(err)}`)
    } catch { /* ignore */ }
    return null
  }
}

const HOST_GATE_STATUSES = new Set(['pass', 'fail', 'skipped'])
const MAX_HOST_GATE_TRANSCRIPT_BYTES = 192 * 1024
const MAX_HOST_GATE_STREAM_EXCERPT_BYTES = 12 * 1024

function normalizeHostGateCommandSummary(entry, fallbackStatus = 'pass', failedSet = new Set()) {
  if (typeof entry === 'string') {
    const cmd = entry.trim()
    if (!cmd) return null
    const failed = failedSet.has(cmd) || fallbackStatus === 'fail'
    return {
      command: cmd.slice(0, 1_000),
      ok: !failed && fallbackStatus === 'pass',
      exitCode: !failed && fallbackStatus === 'pass' ? 0 : null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
    }
  }
  if (!isPlainObject(entry)) return null
  const cmd = typeof entry.command === 'string' ? entry.command.trim() : ''
  if (!cmd) return null
  const ok = typeof entry.ok === 'boolean'
    ? entry.ok
    : (!failedSet.has(cmd) && (entry.exitCode === 0 || fallbackStatus === 'pass'))
  return {
    command: cmd.slice(0, 1_000),
    ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label.trim().slice(0, 120) } : {}),
    ...(entry.required === false ? { required: false } : {}),
    ...(typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd.trim().slice(0, 200) } : {}),
    ok,
    exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
    timedOut: Boolean(entry.timedOut),
    aborted: Boolean(entry.aborted),
    durationMs: Number.isFinite(Number(entry.durationMs)) && Number(entry.durationMs) >= 0
      ? Math.round(Number(entry.durationMs))
      : 0,
    ...(entry.stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(entry.stderrTruncated ? { stderrTruncated: true } : {}),
    ...(typeof entry.error === 'string' && entry.error.trim() ? { error: entry.error.trim().slice(0, 600) } : {}),
  }
}

/**
 * Persist an immutable SHA-pinned Host Pre-Validation Gate transcript to
 * `reports/host-gate-<headSha>-<runId>.log` (0o600, path-contained) and return
 * the concise `hostGate` summary (`{ status, ranAt, durationMs, commands, failedCommands, ... }`).
 */
export function writeHostGateReport(artifactsDir, {
  runId = null,
  headSha = null,
  milestoneId = null,
  worktreePath = null,
  status = undefined,
  ranAt = Date.now(),
  durationMs = 0,
  commands = [],
  results = [],
  failedCommands = undefined,
  reason = null,
  writeWhenSkipped = false,
  logger = null,
} = {}) {
  const safeRanAt = Number.isFinite(Number(ranAt)) && Number(ranAt) >= 0
    ? Math.round(Number(ranAt))
    : Date.now()
  const safeDurationMs = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
    ? Math.round(Number(durationMs))
    : 0
  const cleanHeadSha = typeof headSha === 'string' && headSha.trim() ? headSha.trim().slice(0, 64) : null
  const explicitFailed = Array.isArray(failedCommands)
    ? failedCommands.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim().slice(0, 1_000))
    : []
  const failedSet = new Set(explicitFailed)

  const rawResults = Array.isArray(results) && results.length > 0 ? results : (Array.isArray(commands) ? commands : [])
  const rawStatus = typeof status === 'string' && HOST_GATE_STATUSES.has(status) ? status : null
  const fallbackStatus = rawStatus ?? (failedSet.size > 0 ? 'fail' : (rawResults.length === 0 ? 'skipped' : 'pass'))
  const summaryCommands = rawResults
    .map(item => normalizeHostGateCommandSummary(item, fallbackStatus, failedSet))
    .filter(Boolean)
    .slice(0, 32)
  const derivedFailed = summaryCommands.filter(c => !c.ok && c.required !== false).map(c => c.command)
  const finalFailed = explicitFailed.length > 0
    ? [...new Set(explicitFailed)]
    : [...new Set(derivedFailed)]
  const finalStatus = rawStatus ?? (finalFailed.length > 0 ? 'fail' : (summaryCommands.length === 0 ? 'skipped' : 'pass'))

  const headToken = cleanHeadSha
    ? (cleanHeadSha.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 12) || 'nohead')
    : 'nohead'
  const rawRunId = typeof runId === 'string' && runId.trim()
    ? runId.trim().replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^[._-]+|[._-]+$/gu, '').slice(0, 48)
    : createHash('sha256').update(`${headToken}:${safeRanAt}:${summaryCommands.map(c => c.command).join('|')}`).digest('hex').slice(0, 10)
  const safeRunId = rawRunId || 'gate'

  let reportName = null
  let reportPath = null
  const shouldWrite = typeof artifactsDir === 'string' && artifactsDir.trim()
    && (summaryCommands.length > 0 || finalStatus !== 'skipped' || writeWhenSkipped)

  if (shouldWrite) {
    try {
      const baseDir = resolve(artifactsDir)
      const baseReportsDir = resolve(baseDir, ARTIFACT_FILES.reports)
      const name = `host-gate-${headToken}-${safeRunId}.log`
      const target = resolve(baseReportsDir, name)
      if (isPathInsideCrossPlatform(target, baseReportsDir, { allowEqual: false })) {
        mkdirSync(baseDir, { recursive: true, mode: DIR_MODE })
        mkdirSync(baseReportsDir, { recursive: true, mode: DIR_MODE })
        const lines = [
          '# DSH Mission Host Pre-Validation Gate Transcript',
          `head_sha: ${cleanHeadSha ?? 'none'}`,
          `run_id: ${safeRunId}`,
          `milestone_id: ${milestoneId ?? 'cumulative'}`,
          `worktree: ${typeof worktreePath === 'string' && worktreePath.trim() ? worktreePath.trim() : 'none'}`,
          `status: ${finalStatus}`,
          `ran_at: ${formatTime(safeRanAt)}`,
          `duration_ms: ${safeDurationMs}`,
          `commands_total: ${summaryCommands.length}`,
          `failed_commands: ${finalFailed.length > 0 ? finalFailed.join(' | ') : 'none'}`,
        ]
        if (reason) lines.push(`reason: ${String(reason).replace(/\r?\n/gu, ' ')}`)

        const perStreamLimit = summaryCommands.length > 0
          ? Math.max(2048, Math.min(MAX_HOST_GATE_STREAM_EXCERPT_BYTES, Math.floor(MAX_HOST_GATE_TRANSCRIPT_BYTES / (summaryCommands.length * 2))))
          : MAX_HOST_GATE_STREAM_EXCERPT_BYTES
        const detailSources = Array.isArray(results) && results.length > 0 ? results : summaryCommands
        for (let i = 0; i < summaryCommands.length; i++) {
          const item = summaryCommands[i]
          const src = isPlainObject(detailSources[i]) ? detailSources[i] : item
          const cmdState = item.ok ? 'PASS' : (item.timedOut ? 'TIMEOUT' : (item.aborted ? 'ABORTED' : 'FAIL'))
          lines.push(
            '',
            '========================================================================',
            `[${i + 1}/${summaryCommands.length}] $ ${item.command}`,
            `status: ${cmdState} | exit_code: ${item.exitCode ?? 'null'} | timed_out: ${item.timedOut} | aborted: ${item.aborted} | duration_ms: ${item.durationMs}`,
          )
          if (item.error) lines.push(`error: ${item.error}`)
          const stdoutTail = truncateOutputTail(src?.stdout ?? '', perStreamLimit)
          const stderrTail = truncateOutputTail(src?.stderr ?? '', perStreamLimit)
          lines.push('--- stdout ---')
          lines.push(stdoutTail.text ? stdoutTail.text : '(empty)')
          lines.push('--- stderr ---')
          lines.push(stderrTail.text ? stderrTail.text : '(empty)')
        }

        const boundedBody = truncateOutputTail(`${lines.join('\n').trim()}\n`, MAX_HOST_GATE_TRANSCRIPT_BYTES).text
        try {
          writeFileSync(target, boundedBody, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' })
          try {
            chmodSync(target, FILE_MODE)
          } catch (chmodErr) {
            if (!(process.platform === 'win32' && ['EPERM', 'ENOSYS', 'EINVAL'].includes(chmodErr?.code))) {
              throw chmodErr
            }
          }
        } catch (writeErr) {
          if (writeErr?.code !== 'EEXIST') throw writeErr
          // Immutable SHA-pinned transcript already exists; keep untouched.
        }
        reportName = name
        reportPath = target
      }
    } catch (err) {
      try {
        logger?.warn?.(`Mission artifacts: không ghi được host gate report: ${err?.message || String(err)}`)
      } catch { /* ignore */ }
    }
  }

  return {
    status: finalStatus,
    ranAt: safeRanAt,
    durationMs: safeDurationMs,
    headSha: cleanHeadSha,
    runId: safeRunId,
    commands: summaryCommands,
    failedCommands: finalFailed,
    reportName,
    reportPath,
    ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 300) } : {}),
  }
}

function atomicWriteSync(filePath, content) {
  atomicWriteSyncSafe(filePath, content, { mode: FILE_MODE, dirMode: DIR_MODE })
}

function formatCompactRoute(route) {
  if (!route || typeof route !== 'object') return '—'
  if (typeof route === 'string') return route
  if (!route.provider || !route.model) return '—'
  const effort = route.reasoningEffort ? ` (${route.reasoningEffort})` : ''
  return `${route.provider}/${route.model}${effort}`
}

/**
 * Render an immutable approved plan snapshot (`plan-v<N>.md`), including
 * Objective, Survey/Strategy, Approved Routing Snapshot, Milestones,
 * Validation Contract assertions, and full Task details.
 */
export function renderPlanVersionMarkdown(plan, { version = null, routingSnapshot = null } = {}) {
  const ver = Number.isInteger(version) && version >= 1 ? version : (plan?.planVersion || 1)
  const title = String(plan?.title || plan?.objective || 'Mission')
  const routing = routingSnapshot ?? plan?.approvedRoutingSnapshot ?? null
  const lines = [
    `# Kế hoạch Mission (v${ver}): ${title}`,
    '',
    `- **Mission ID:** \`${plan?.id ?? '—'}\``,
    `- **Plan version:** v${ver}`,
    `- **Approved:** ${plan?.approved ? 'yes' : 'no'}`,
    `- **Approved at:** ${formatTime(plan?.approvedAt)}`,
    `- **Plan hash:** ${plan?.planHash ? `\`${plan.planHash}\`` : '—'}`,
    `- **Validation mode:** \`${plan?.validationMode ?? 'dual'}\``,
    '',
    '## Objective',
    '',
    String(plan?.objective ?? ''),
    '',
  ]
  if (plan?.summary) {
    lines.push('## Survey & strategy', '', String(plan.summary), '')
  }
  if (isPlainObject(plan?.clarifications) && plan.clarifications.status) {
    lines.push('## Clarifications & assumptions', '', `- **Status:** \`${cell(plan.clarifications.status)}\``)
    if (Array.isArray(plan.clarifications.decisions) && plan.clarifications.decisions.length > 0) {
      lines.push('- **Decisions:**')
      for (const d of plan.clarifications.decisions) lines.push(`  - ${d}`)
    }
    if (Array.isArray(plan.clarifications.assumptions) && plan.clarifications.assumptions.length > 0) {
      lines.push('- **Assumptions:**')
      for (const a of plan.clarifications.assumptions) lines.push(`  - ${a}`)
    }
    lines.push('')
  }
  if (Array.isArray(plan?.designOptions) && plan.designOptions.length > 0) {
    lines.push('## Design options & trade-offs', '')
    for (const opt of plan.designOptions) {
      lines.push(`### ${opt.chosen ? '✅ ' : ''}${opt.title}`, '', opt.summary || '')
      if (Array.isArray(opt.pros) && opt.pros.length > 0) lines.push(`- **Pros:** ${opt.pros.join('; ')}`)
      if (Array.isArray(opt.cons) && opt.cons.length > 0) lines.push(`- **Cons:** ${opt.cons.join('; ')}`)
      lines.push('')
    }
  }
  if (Array.isArray(plan?.risks) && plan.risks.length > 0) {
    lines.push('## Risks & mitigations', '')
    for (const item of plan.risks) {
      lines.push(`- **Risk:** ${item.risk} — **Mitigation:** ${item.mitigation}`)
    }
    lines.push('')
  }
  if (plan?.capabilities && typeof plan.capabilities === 'object') {
    const cap = plan.capabilities
    lines.push('## Capabilities & isolation', '')
    lines.push(`- **Mode:** \`${cap.mode ?? 'strict'}\``)
    if (Array.isArray(cap.toolGroups) && cap.toolGroups.length > 0) {
      lines.push(`- **Tool groups:** ${cap.toolGroups.map(g => `\`${cell(g)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.extraTools) && cap.extraTools.length > 0) {
      lines.push(`- **Extra tools:** ${cap.extraTools.map(t => `\`${cell(t)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.skills) && cap.skills.length > 0) {
      lines.push(`- **Approved skills:** ${cap.skills.map(s => `\`${cell(s)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.hiddenGroups) && cap.hiddenGroups.length > 0) {
      const hiddenText = cap.hiddenGroups.map(g => `\`${cell(g.id)}\` (${g.toolCount})`).join(', ')
      const savedText = Number.isInteger(cap.estimatedSavedTokens) && cap.estimatedSavedTokens > 0
        ? ` (~${cap.estimatedSavedTokens} tok saved)`
        : ''
      lines.push(`- **Hidden groups:** ${hiddenText}${savedText}`)
    }
    if (cap.reason) lines.push(`- **Reason:** ${cap.reason}`)
    lines.push('')
  }
  if (routing && typeof routing === 'object') {
    lines.push('## Approved routing snapshot', '')
    if (routing.lead) lines.push(`- **Lead:** \`${formatCompactRoute(routing.lead)}\``)
    if (Array.isArray(routing.workerPool) && routing.workerPool.length > 0) {
      lines.push('- **Worker Pool:**')
      for (const tier of routing.workerPool) {
        const prio = tier.priority != null ? `#${tier.priority} ` : ''
        const weight = tier.weight != null ? ` (weight ${tier.weight})` : ''
        lines.push(`  - ${prio}\`${formatCompactRoute(tier)}\`${weight}`)
      }
    }
    if (routing.validator) lines.push(`- **Validator:** \`${formatCompactRoute(routing.validator)}\``)
    if (Number.isInteger(routing.maxValidationRounds)) {
      lines.push(`- **Max validation rounds:** ${routing.maxValidationRounds}`)
    }
    lines.push('')
  }
  const milestones = sortedMilestones(plan)
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  if (milestones.length > 0) {
    lines.push('## Milestones', '', '| ID | Title | Order | Description |', '|---|---|---|---|')
    for (const milestone of milestones) {
      lines.push(`| \`${cell(milestone.id)}\` | ${cell(milestone.title)} | ${milestone.order ?? 0} | ${cell(milestone.description ?? '')} |`)
    }
    lines.push('')
  }
  const assertions = Array.isArray(plan?.validationContract) ? plan.validationContract : []
  if (assertions.length > 0) {
    lines.push('## Validation contract', '', '| ID | Milestone | Verifier | Required | Description | Verify hint |', '|---|---|---|---|---|---|')
    for (const assertion of assertions) {
      lines.push(
        `| \`${cell(assertion.id)}\` | \`${cell(assertion.milestoneId)}\` | ${cell(assertion.verifier ?? 'both')} | `
        + `${assertion.required !== false ? 'yes' : 'no'} | ${cell(assertion.description)} | ${cell(assertion.verifyHint ?? '')} |`,
      )
    }
    lines.push('')
  }
  lines.push('## Tasks', '', '| ID | Milestone | Subject | Mode | Origin | Depends on | Write scopes | Assertions |', '|---|---|---|---|---|---|---|---|')
  for (const task of tasks) {
    const deps = Array.isArray(task.blockedBy) && task.blockedBy.length ? task.blockedBy.map(dep => `\`${cell(dep)}\``).join(', ') : '—'
    const scopes = Array.isArray(task.writeScopes) && task.writeScopes.length ? task.writeScopes.map(scope => `\`${cell(scope)}\``).join(', ') : '—'
    const aIds = Array.isArray(task.assertionIds) && task.assertionIds.length ? task.assertionIds.map(id => `\`${cell(id)}\``).join(', ') : '—'
    lines.push(`| \`${cell(task.id)}\` | \`${cell(task.milestoneId ?? 'M1')}\` | ${cell(task.subject)} | ${cell(task.mode)} | ${cell(task.origin ?? 'plan')} | ${deps} | ${scopes} | ${aIds} |`)
  }
  lines.push('', '## Task details')
  for (const task of tasks) {
    lines.push('', `### \`${cell(task.id)}\` — ${cell(task.subject)}`, '', String(task.description ?? ''))
    const meta = []
    if (task.personaSlug) meta.push(`Persona: ${task.personaEmoji || '🧩'} ${task.personaName || task.personaSlug} (\`${cell(task.personaSlug)}\`)`)
    if (Array.isArray(task.skills) && task.skills.length > 0) meta.push(`Skills: ${task.skills.map(s => `\`${cell(s)}\``).join(', ')}`)
    if (Array.isArray(task.toolGroups) && task.toolGroups.length > 0) meta.push(`Tool groups: ${task.toolGroups.map(g => `\`${cell(g)}\``).join(', ')}`)
    if (meta.length > 0) lines.push('', `_${meta.join(' · ')}_`)
    if (Array.isArray(task.fixForAssertions) && task.fixForAssertions.length > 0) {
      lines.push('', `_Fix task for assertions: ${task.fixForAssertions.map(id => `\`${cell(id)}\``).join(', ')}_`)
    }
    if (Array.isArray(task.supersedesTaskIds) && task.supersedesTaskIds.length > 0) {
      lines.push('', `_Supersedes tasks: ${task.supersedesTaskIds.map(id => `\`${cell(id)}\``).join(', ')}_`)
    }
  }
  return `${lines.join('\n').trim()}\n`
}

export function renderPlanMarkdown(plan) {
  const title = String(plan?.title || plan?.objective || 'Mission')
  const lines = [
    `# Kế hoạch Mission: ${title}`,
    '',
    `- **Mission ID:** \`${plan?.id ?? '—'}\``,
    `- **Phase:** \`${plan?.phase ?? '—'}\``,
    `- **Approved:** ${plan?.approved ? 'yes' : 'no'}`,
    `- **Approved at:** ${formatTime(plan?.approvedAt)}`,
    `- **Plan version:** ${plan?.planVersion ?? 0}`,
    `- **Plan hash:** ${plan?.planHash ? `\`${plan.planHash}\`` : '—'}`,
    '',
    '## Objective',
    '',
    String(plan?.objective ?? ''),
    '',
  ]
  if (plan?.summary) lines.push('## Survey & strategy', '', String(plan.summary), '')
  if (isPlainObject(plan?.clarifications) && plan.clarifications.status) {
    lines.push('## Clarifications & assumptions', '', `- **Status:** \`${cell(plan.clarifications.status)}\``)
    if (Array.isArray(plan.clarifications.decisions) && plan.clarifications.decisions.length > 0) {
      lines.push('- **Decisions:**')
      for (const d of plan.clarifications.decisions) lines.push(`  - ${d}`)
    }
    if (Array.isArray(plan.clarifications.assumptions) && plan.clarifications.assumptions.length > 0) {
      lines.push('- **Assumptions:**')
      for (const a of plan.clarifications.assumptions) lines.push(`  - ${a}`)
    }
    lines.push('')
  }
  if (Array.isArray(plan?.designOptions) && plan.designOptions.length > 0) {
    lines.push('## Design options & trade-offs', '')
    for (const opt of plan.designOptions) {
      lines.push(`### ${opt.chosen ? '✅ ' : ''}${opt.title}`, '', opt.summary || '')
      if (Array.isArray(opt.pros) && opt.pros.length > 0) lines.push(`- **Pros:** ${opt.pros.join('; ')}`)
      if (Array.isArray(opt.cons) && opt.cons.length > 0) lines.push(`- **Cons:** ${opt.cons.join('; ')}`)
      lines.push('')
    }
  }
  if (Array.isArray(plan?.risks) && plan.risks.length > 0) {
    lines.push('## Risks & mitigations', '')
    for (const item of plan.risks) {
      lines.push(`- **Risk:** ${item.risk} — **Mitigation:** ${item.mitigation}`)
    }
    lines.push('')
  }
  if (plan?.capabilities && typeof plan.capabilities === 'object') {
    const cap = plan.capabilities
    lines.push('## Capabilities & isolation', '')
    lines.push(`- **Mode:** \`${cap.mode ?? 'strict'}\``)
    if (Array.isArray(cap.toolGroups) && cap.toolGroups.length > 0) {
      lines.push(`- **Tool groups:** ${cap.toolGroups.map(g => `\`${cell(g)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.extraTools) && cap.extraTools.length > 0) {
      lines.push(`- **Extra tools:** ${cap.extraTools.map(t => `\`${cell(t)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.skills) && cap.skills.length > 0) {
      lines.push(`- **Approved skills:** ${cap.skills.map(s => `\`${cell(s)}\``).join(', ')}`)
    }
    if (Array.isArray(cap.hiddenGroups) && cap.hiddenGroups.length > 0) {
      const hiddenText = cap.hiddenGroups.map(g => `\`${cell(g.id)}\` (${g.toolCount})`).join(', ')
      const savedText = Number.isInteger(cap.estimatedSavedTokens) && cap.estimatedSavedTokens > 0
        ? ` (~${cap.estimatedSavedTokens} tok saved)`
        : ''
      lines.push(`- **Hidden groups:** ${hiddenText}${savedText}`)
    }
    if (cap.reason) lines.push(`- **Reason:** ${cap.reason}`)
    lines.push('')
  }
  if (Array.isArray(plan?.capabilityGrants) && plan.capabilityGrants.length > 0) {
    lines.push('## Capability grants', '')
    for (const grant of plan.capabilityGrants) {
      const details = [
        ...(Array.isArray(grant.addedToolGroups) && grant.addedToolGroups.length ? [`groups=${grant.addedToolGroups.join(',')}`] : []),
        ...(Array.isArray(grant.addedTools) && grant.addedTools.length ? [`tools=${grant.addedTools.join(',')}`] : []),
        ...(Array.isArray(grant.addedSkills) && grant.addedSkills.length ? [`skills=${grant.addedSkills.join(',')}`] : []),
        ...(grant.personaSlug ? [`persona=${grant.personaSlug}`] : []),
      ].join('; ')
      lines.push(`- [${grant.at}] \`${grant.grantedBy}\` → \`${grant.target}\` (${details || 'update'}): ${grant.reason}`)
    }
    lines.push('')
  }
  const milestones = sortedMilestones(plan)
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  if (milestones.length > 0) {
    lines.push('## Milestones', '', '| ID | Title | Order | Status | Tasks done |', '|---|---|---|---|---|')
    const progress = milestoneProgress(plan)
    for (const milestone of milestones) {
      const entry = progress.find(item => item.id === milestone.id) ?? { completed: 0, total: 0 }
      lines.push(`| \`${cell(milestone.id)}\` | ${cell(milestone.title)} | ${milestone.order ?? 0} | ${cell(milestone.status)} | ${entry.completed}/${entry.total} |`)
    }
    lines.push('')
  }
  lines.push('## Tasks', '', '| ID | Milestone | Subject | Mode | Depends on | Write scopes | Assertions |', '|---|---|---|---|---|---|---|')
  for (const task of tasks) {
    const deps = Array.isArray(task.blockedBy) && task.blockedBy.length ? task.blockedBy.map(dep => `\`${cell(dep)}\``).join(', ') : '—'
    const scopes = Array.isArray(task.writeScopes) && task.writeScopes.length ? task.writeScopes.map(scope => `\`${cell(scope)}\``).join(', ') : '—'
    const assertions = Array.isArray(task.assertionIds) && task.assertionIds.length ? task.assertionIds.map(id => `\`${cell(id)}\``).join(', ') : '—'
    lines.push(`| \`${cell(task.id)}\` | \`${cell(task.milestoneId ?? 'M1')}\` | ${cell(task.subject)} | ${cell(task.mode)} | ${deps} | ${scopes} | ${assertions} |`)
  }
  lines.push('', '## Task details')
  for (const task of tasks) {
    lines.push('', `### \`${cell(task.id)}\` — ${cell(task.subject)}`, '', String(task.description ?? ''))
    const meta = []
    if (task.personaSlug) meta.push(`Persona: ${task.personaEmoji || '🧩'} ${task.personaName || task.personaSlug} (\`${cell(task.personaSlug)}\`)`)
    if (Array.isArray(task.skills) && task.skills.length > 0) meta.push(`Skills: ${task.skills.map(s => `\`${cell(s)}\``).join(', ')}`)
    if (Array.isArray(task.toolGroups) && task.toolGroups.length > 0) meta.push(`Tool groups: ${task.toolGroups.map(g => `\`${cell(g)}\``).join(', ')}`)
    if (meta.length > 0) lines.push('', `_${meta.join(' · ')}_`)
    if (Array.isArray(task.fixForAssertions) && task.fixForAssertions.length > 0) {
      lines.push('', `_Fix task for assertions: ${task.fixForAssertions.map(id => `\`${cell(id)}\``).join(', ')}_`)
    }
  }
  return `${lines.join('\n').trim()}\n`
}

export function renderValidationContractMarkdown(plan) {
  const assertions = Array.isArray(plan?.validationContract) ? plan.validationContract : []
  const summary = assertionSummary(plan)
  const lines = [
    '# Validation Contract',
    '',
    `- **Mission ID:** \`${plan?.id ?? '—'}\``,
    `- **Plan hash:** ${plan?.planHash ? `\`${plan.planHash}\`` : '—'}`,
    `- **Updated:** ${formatTime(Date.now())}`,
    '',
  ]
  if (assertions.length === 0) {
    lines.push('_Mission này không khai báo assertion nào; Validator chỉ xác nhận tiêu chí task._', '')
    return `${lines.join('\n').trim()}\n`
  }
  lines.push('| ID | Milestone | Verifier | Required | Status |', '|---|---|---|---|---|')
  for (const assertion of assertions) {
    const entry = summary.find(item => item.id === assertion.id) ?? {}
    lines.push(`| \`${cell(assertion.id)}\` | \`${cell(assertion.milestoneId)}\` | ${cell(assertion.verifier)} | ${assertion.required !== false ? 'yes' : 'no'} | ${cell(entry.status ?? 'pending')} |`)
  }
  lines.push('')
  for (const assertion of assertions) {
    const entry = summary.find(item => item.id === assertion.id) ?? {}
    lines.push(`## \`${cell(assertion.id)}\``, '', String(assertion.description ?? ''))
    if (assertion.verifyHint) lines.push('', `**Verify hint:** ${assertion.verifyHint}`)
    lines.push('', `- **Milestone:** \`${cell(assertion.milestoneId)}\``, `- **Verifier:** \`${cell(assertion.verifier)}\``)
    lines.push(`- **Status:** \`${cell(entry.status ?? 'pending')}\``)
    if (entry.evidence) lines.push('- **Latest evidence:**', '', `> ${String(entry.evidence).replace(/\r?\n/gu, '\n> ')}`)
    lines.push('')
  }
  return `${lines.join('\n').trim()}\n`
}

export function renderTasksJson(plan) {
  const payload = {
    version: 1,
    missionId: plan?.id ?? null,
    updatedAt: new Date().toISOString(),
    phase: plan?.phase ?? null,
    approved: Boolean(plan?.approved),
    planHash: plan?.planHash ?? null,
    validatedHeadSha: plan?.validatedHeadSha ?? null,
    milestones: sortedMilestones(plan).map(milestone => ({
      id: milestone.id,
      title: milestone.title,
      order: milestone.order ?? 0,
      status: milestone.status ?? 'pending',
    })),
    tasks: (Array.isArray(plan?.tasks) ? plan.tasks : []).map(task => ({
      id: task.id,
      subject: task.subject,
      status: task.status,
      mode: task.mode,
      milestoneId: task.milestoneId ?? 'M1',
      assertionIds: Array.isArray(task.assertionIds) ? task.assertionIds : [],
      origin: task.origin ?? 'plan',
      fixForAssertions: Array.isArray(task.fixForAssertions) ? task.fixForAssertions : [],
      blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy : [],
      writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes : [],
      personaSlug: task.personaSlug ?? null,
      personaName: task.personaName ?? null,
      personaEmoji: task.personaEmoji ?? null,
      skills: Array.isArray(task.skills) ? task.skills : [],
      toolGroups: Array.isArray(task.toolGroups) ? task.toolGroups : [],
      workerName: task.workerName ?? null,
      branch: task.branch ?? null,
      attempts: task.attempts ?? 0,
      commit: task.gitSummary?.head ?? null,
      integrationStatus: task.integrationStatus ?? null,
      integratedHead: task.integratedHead ?? null,
      conflictFiles: Array.isArray(task.conflictFiles) ? task.conflictFiles : [],
      changedFiles: Array.isArray(task.changedFiles) ? task.changedFiles : [],
      lastSummary: task.lastSummary ?? null,
      lastReportPath: task.lastReportPath ?? null,
      ...(task.blockInfo ? { blockInfo: task.blockInfo } : {}),
      ...(Array.isArray(task.scopeExpansions) && task.scopeExpansions.length > 0
        ? { scopeExpansions: task.scopeExpansions }
        : {}),
    })),
    integration: plan?.integration
      ? {
        branch: plan.integration.branch ?? null,
        headSha: plan.integration.headSha ?? null,
        worktreePath: plan.integration.worktreePath ?? null,
        baseHead: plan.integration.baseHead ?? null,
        conflicts: Object.keys(plan.integration.conflicts ?? {}),
      }
      : null,
    validation: {
      roundsUsed: plan?.roundsUsed ?? 0,
      attemptsRun: plan?.attemptsRun ?? 0,
      maxValidationRounds: plan?.maxValidationRounds ?? 3,
      budgetScope: plan?.validationBudget?.scope === 'mission' ? 'mission' : 'milestone',
      budget: isPlainObject(plan?.validationBudget?.buckets) ? plan.validationBudget.buckets : {},
      lastVerdict: plan?.lastValidation?.verdict ?? null,
      milestoneValidations: isPlainObject(plan?.milestoneValidations) ? plan.milestoneValidations : {},
      ...(isPlainObject(plan?.lastValidation?.hostGate ?? plan?.hostGate)
        ? { hostGate: plan?.lastValidation?.hostGate ?? plan?.hostGate }
        : {}),
      ...(isPlainObject(plan?.blockerLedger) ? { blockerLedger: plan.blockerLedger } : {}),
    },
    knowledgeFile: ARTIFACT_FILES.knowledge,
    ...(Array.isArray(plan?.designOptions) && plan.designOptions.length > 0 ? { designOptions: plan.designOptions } : {}),
    ...(Array.isArray(plan?.risks) && plan.risks.length > 0 ? { risks: plan.risks } : {}),
    ...(plan?.capabilities ? { capabilities: plan.capabilities } : {}),
    ...(Array.isArray(plan?.capabilityGrants) && plan.capabilityGrants.length > 0 ? { capabilityGrants: plan.capabilityGrants } : {}),
    ...(plan?.repoMirror ? { repoMirror: plan.repoMirror } : {}),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

function knowledgeHeader() {
  return [
    '# Mission Knowledge',
    '',
    'Shared architectural notes, pitfalls, conventions and verification tips. Newest entries appear last.',
    '',
  ].join('\n')
}

export function renderKnowledgeMarkdown(entries = []) {
  const sections = entries
    .map(entry => String(entry ?? '').trim())
    .filter(Boolean)
  return `${knowledgeHeader()}${sections.map(section => `${section}\n`).join('\n')}`.trimEnd() + '\n'
}

/**
 * Append notes to knowledge.md and trim the oldest sections until the file fits
 * the 64 KB cap. Never leaves a partially-written file.
 */
export function appendKnowledgeEntries(existing, notes, { source = 'lead', at = Date.now() } = {}) {
  const list = (Array.isArray(notes) ? notes : [notes])
    .map(note => String(note ?? '').trim())
    .filter(Boolean)
  if (list.length === 0) return existing
  const body = existing && existing.trim() ? existing.trimEnd() : knowledgeHeader().trimEnd()
  const stamp = new Date(at).toISOString()
  const section = [
    `## ${stamp} — ${source}`,
    '',
    ...list.map(note => `- ${note.replace(/\r?\n/gu, '\n  ')}`),
  ].join('\n')
  let sections = `${body}\n\n${section}\n`
  // Parse top-level sections, keep the header and drop oldest until under cap.
  const splitSections = text => {
    const parts = text.split(/\n(?=## )/u)
    return { header: parts.shift() ?? knowledgeHeader(), sections: parts }
  }
  let parsed = splitSections(sections)
  while (Buffer.byteLength(sections, 'utf8') > MAX_KNOWLEDGE_BYTES && parsed.sections.length > 1) {
    parsed.sections.shift()
    sections = `${parsed.header}\n\n${parsed.sections.join('\n').replace(/\s+$/u, '')}\n`
    parsed = splitSections(sections)
  }
  if (Buffer.byteLength(sections, 'utf8') > MAX_KNOWLEDGE_BYTES && parsed.sections.length === 1) {
    const single = parsed.sections[0]
    const slice = Buffer.from(single, 'utf8').subarray(0, MAX_KNOWLEDGE_BYTES - 256).toString('utf8')
    sections = `${parsed.header}\n\n${slice.trimEnd()}\n`
  }
  return sections
}

export function readKnowledgeFile(dir) {
  if (!dir) return ''
  try {
    return readFileSync(join(dir, ARTIFACT_FILES.knowledge), 'utf8')
  } catch {
    return ''
  }
}

function researchHeader(objective = '') {
  const objLine = typeof objective === 'string' && objective.trim()
    ? `> **Objective:** ${objective.trim().replace(/\r?\n/gu, ' ').slice(0, 400)}\n`
    : ''
  return [
    '# Mission Planning Research',
    '',
    'Full read-only discovery outputs from `mission_planning_research` (stored strictly under `$DSH_HOME`, never mirrored to `<repo>/.mission/` during `planning`). Newest runs appear last.',
    ...(objLine ? ['', objLine.trimEnd()] : []),
    '',
  ].join('\n')
}

const RESEARCH_SECTION_SPLIT_RE = /\n(?=## (?:Run #|\[user_clarifications\]|\[plan_critic\]))/u

function trimResearchSections(combined, objective = '') {
  const splitSections = text => {
    const parts = text.split(RESEARCH_SECTION_SPLIT_RE)
    return { header: parts.shift() ?? researchHeader(objective).trimEnd(), sections: parts }
  }
  let out = combined
  let parsed = splitSections(out)
  while (Buffer.byteLength(out, 'utf8') > MAX_RESEARCH_BYTES && parsed.sections.length > 1) {
    parsed.sections.shift()
    out = `${parsed.header}\n\n${parsed.sections.join('\n').replace(/\s+$/u, '')}\n`
    parsed = splitSections(out)
  }
  if (Buffer.byteLength(out, 'utf8') > MAX_RESEARCH_BYTES && parsed.sections.length === 1) {
    const single = parsed.sections[0]
    const slice = Buffer.from(single, 'utf8').subarray(0, MAX_RESEARCH_BYTES - 512).toString('utf8')
    out = `${parsed.header}\n\n${slice.trimEnd()}\n\n… _(truncated to fit ${MAX_RESEARCH_BYTES} byte artifact cap)_\n`
  }
  return out
}

/**
 * Append a completed `mission_planning_research` batch (or a structured
 * `user_clarifications` / `plan_critic` section) to `research.md`,
 * trimming oldest top-level sections if needed to stay safely below
 * `MAX_RESEARCH_BYTES` (well under `MAX_ARTIFACT_BYTES` so `readArtifact`
 * always succeeds). Strictly written under `$DSH_HOME` (never `<repo>/.mission/`).
 */
export function appendResearchEntries(
  existing,
  { runNumber = 1, objective = '', entries = [], kind = null, at = Date.now() } = {},
) {
  const list = Array.isArray(entries) ? entries.filter(item => item && typeof item === 'object') : []
  if (list.length === 0) return existing || researchHeader(objective)
  const body = existing && existing.trim() ? existing.trimEnd() : researchHeader(objective).trimEnd()
  const stamp = new Date(at).toISOString()
  const safeRun = Number.isInteger(runNumber) && runNumber >= 1 ? runNumber : 1
  const entryBlocks = list.map(entry => {
    const role = String(entry.role ?? 'research')
    const status = String(entry.status ?? 'unknown')
    const model = String(entry.model ?? '—')
    const focus = String(entry.focus ?? '').replace(/\r?\n/gu, ' ').trim()
    const content = typeof entry.fullText === 'string' && entry.fullText.trim()
      ? entry.fullText.trim()
      : (typeof entry.summary === 'string' && entry.summary.trim()
        ? entry.summary.trim()
        : (entry.error ? `Error: ${entry.error}` : '_(empty)_'))
    return [
      `### [${role}] (${status} · ${model}) — ${focus}`,
      '',
      content,
    ].join('\n')
  })
  const heading = kind === 'user_clarifications'
    ? `## [user_clarifications] — ${stamp}`
    : (kind === 'plan_critic'
      ? `## [plan_critic] — ${stamp}`
      : `## Run #${safeRun} — ${stamp}`)
  const section = [
    heading,
    '',
    ...entryBlocks,
  ].join('\n\n')
  return trimResearchSections(`${body}\n\n${section}\n`, objective)
}

/**
 * Append a structured `[user_clarifications]` section to `research.md`
 * (strictly under `$DSH_HOME`, never `<repo>/.mission/` — Rule R5).
 */
export function appendClarificationSection(
  existing,
  {
    objective = '',
    status = 'clarified',
    summary = '',
    answeredCount = 0,
    skippedCount = 0,
    cancelled = false,
    decisions = [],
    assumptions = [],
    at = Date.now(),
  } = {},
) {
  const body = existing && existing.trim() ? existing.trimEnd() : researchHeader(objective).trimEnd()
  const stamp = new Date(at).toISOString()
  const lines = [
    `## [user_clarifications] — ${stamp}`,
    '',
    `- **Status:** \`${cell(status || (cancelled ? 'cancelled' : 'clarified'))}\``,
    `- **Answered:** ${Number.isInteger(answeredCount) ? answeredCount : 0} · **Skipped:** ${Number.isInteger(skippedCount) ? skippedCount : 0}${cancelled ? ' · **Cancelled/Dismissed:** yes' : ''}`,
  ]
  if (typeof summary === 'string' && summary.trim()) {
    lines.push('', summary.trim())
  }
  if (Array.isArray(decisions) && decisions.length > 0) {
    lines.push('', '**Decisions:**', ...decisions.map(d => `- ${String(d).trim()}`))
  }
  if (Array.isArray(assumptions) && assumptions.length > 0) {
    lines.push('', '**Assumptions:**', ...assumptions.map(a => `- ${String(a).trim()}`))
  }
  return trimResearchSections(`${body}\n\n${lines.join('\n')}\n`, objective)
}

/**
 * Append a structured `[plan_critic]` section to `research.md`
 * (strictly under `$DSH_HOME`, never `<repo>/.mission/` — Rule R5).
 */
export function appendPlanCriticSection(
  existing,
  {
    objective = '',
    verdict = 'ERROR',
    summary = '',
    modelLabel = null,
    planHash = null,
    verifiedPaths = [],
    criticalFindings = [],
    warnings = [],
    openQuestions = [],
    error = null,
    at = Date.now(),
  } = {},
) {
  const body = existing && existing.trim() ? existing.trimEnd() : researchHeader(objective).trimEnd()
  const stamp = new Date(at).toISOString()
  const lines = [
    `## [plan_critic] — ${stamp}`,
    '',
    `- **Verdict:** \`${cell(verdict)}\`${modelLabel ? ` · **Model:** \`${cell(modelLabel)}\`` : ''}${planHash ? ` · **Plan hash:** \`${cell(planHash.slice(0, 12))}\`` : ''}`,
  ]
  if (typeof summary === 'string' && summary.trim()) {
    lines.push('', summary.trim())
  }
  if (typeof error === 'string' && error.trim()) {
    lines.push('', `**Error:** ${error.trim()}`)
  }
  if (Array.isArray(criticalFindings) && criticalFindings.length > 0) {
    lines.push('', '**Critical findings:**')
    for (const item of criticalFindings) {
      const area = item?.area ? `[${cell(item.area)}] ` : ''
      const evidence = item?.evidence ? ` _(evidence: ${item.evidence})_` : ''
      lines.push(`- ${area}${String(item?.message ?? '').trim()}${evidence}`)
    }
  }
  if (Array.isArray(warnings) && warnings.length > 0) {
    lines.push('', '**Warnings:**', ...warnings.map(w => `- ${String(w).trim()}`))
  }
  if (Array.isArray(openQuestions) && openQuestions.length > 0) {
    lines.push('', '**Open questions:**', ...openQuestions.map(q => `- ${String(q).trim()}`))
  }
  if (Array.isArray(verifiedPaths) && verifiedPaths.length > 0) {
    lines.push('', `**Verified paths (${verifiedPaths.length}):** ${verifiedPaths.slice(0, 40).map(p => `\`${cell(p)}\``).join(', ')}`)
  }
  return trimResearchSections(`${body}\n\n${lines.join('\n')}\n`, objective)
}

export function readResearchFile(dir) {
  if (!dir) return ''
  try {
    return readFileSync(join(dir, ARTIFACT_FILES.research), 'utf8')
  } catch {
    return ''
  }
}

/**
 * Create the artifact manager for one live session. All methods are best-effort:
 * artifact I/O must never break Mission orchestration.
 */
export function createMissionArtifacts({ stateDir, sessionId, now = Date.now, logger = null } = {}) {
  const dir = missionArtifactDir(stateDir, sessionId)
  const reportsDir = dir ? join(dir, ARTIFACT_FILES.reports) : null

  const warn = (message, error) => {
    try { logger?.warn?.(`Mission artifacts: ${message}${error ? `: ${error?.message || String(error)}` : ''}`) } catch { /* ignore logger */ }
  }

  const ensureDirs = () => {
    if (!dir) return false
    mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    mkdirSync(reportsDir, { recursive: true, mode: DIR_MODE })
    return true
  }

  const write = (name, content) => {
    if (!dir) return false
    try {
      atomicWriteSync(join(dir, name), content)
      return true
    } catch (error) {
      warn(`không ghi được ${name}`, error)
      return false
    }
  }

  return {
    dir,
    reportsDir,
    sessionId,
    exists: () => Boolean(dir && existsSync(dir)),
    ensure() {
      try {
        if (!ensureDirs()) return false
        const knowledgePath = join(dir, ARTIFACT_FILES.knowledge)
        if (!existsSync(knowledgePath)) atomicWriteSync(knowledgePath, knowledgeHeader())
        return true
      } catch (error) {
        warn('không tạo được thư mục mission', error)
        return false
      }
    },
    syncPlan(plan) {
      try {
        if (!ensureDirs()) return false
        write(ARTIFACT_FILES.plan, renderPlanMarkdown(plan))
        write(ARTIFACT_FILES.contract, renderValidationContractMarkdown(plan))
        write(ARTIFACT_FILES.tasks, renderTasksJson(plan))
        return true
      } catch (error) {
        warn('không đồng bộ plan/tasks', error)
        return false
      }
    },
    /**
     * Write an immutable versioned plan snapshot `plan-v<N>.md` (`wx`, never
     * clobbering an existing distinct locked version).
     */
    writePlanVersionSnapshot(plan, { version = null, routingSnapshot = null } = {}) {
      try {
        if (!ensureDirs()) return null
        const ver = Number.isInteger(version) && version >= 1 ? version : (Number.isInteger(plan?.planVersion) && plan.planVersion >= 1 ? plan.planVersion : 1)
        const artifactName = `plan-v${ver}.md`
        const target = join(dir, artifactName)
        const content = renderPlanVersionMarkdown(plan, { version: ver, routingSnapshot })
        try {
          writeFileSync(target, content, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' })
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error
          // Only rewrite if existing file has the exact same planHash marker;
          // otherwise preserve the immutable historical snapshot untouched.
          const existing = readFileSync(target, 'utf8')
          if (plan?.planHash && existing.includes(`\`${plan.planHash}\``)) {
            atomicWriteSync(target, content)
          }
        }
        return {
          version: ver,
          planHash: plan?.planHash ?? null,
          approvedAt: plan?.approvedAt ?? null,
          artifactName,
        }
      } catch (error) {
        warn('không ghi được bản chụp kế hoạch bất biến', error)
        return null
      }
    },
    syncValidation(plan) {
      try {
        if (!ensureDirs()) return false
        write(ARTIFACT_FILES.contract, renderValidationContractMarkdown(plan))
        write(ARTIFACT_FILES.tasks, renderTasksJson(plan))
        return true
      } catch (error) {
        warn('không đồng bộ validation contract', error)
        return false
      }
    },
    appendKnowledge(notes, meta = {}) {
      try {
        if (!ensureDirs()) return false
        const current = readKnowledgeFile(dir)
        const next = appendKnowledgeEntries(current || knowledgeHeader(), notes, { at: now(), ...meta })
        atomicWriteSync(join(dir, ARTIFACT_FILES.knowledge), next)
        return true
      } catch (error) {
        warn('không ghi được knowledge.md', error)
        return false
      }
    },
    appendResearch({ runNumber = 1, objective = '', entries = [], kind = null, at = now() } = {}) {
      try {
        if (!ensureDirs()) return null
        const current = readResearchFile(dir)
        const next = appendResearchEntries(current, { runNumber, objective, entries, kind, at })
        atomicWriteSync(join(dir, ARTIFACT_FILES.research), next)
        return ARTIFACT_FILES.research
      } catch (error) {
        warn('không ghi được research.md', error)
        return null
      }
    },
    appendClarifications(payload = {}) {
      try {
        if (!ensureDirs()) return null
        const current = readResearchFile(dir)
        const next = appendClarificationSection(current, { at: now(), ...payload })
        atomicWriteSync(join(dir, ARTIFACT_FILES.research), next)
        return ARTIFACT_FILES.research
      } catch (error) {
        warn('không ghi được user_clarifications vào research.md', error)
        return null
      }
    },
    appendPlanCritic(payload = {}) {
      try {
        if (!ensureDirs()) return null
        const current = readResearchFile(dir)
        const next = appendPlanCriticSection(current, { at: now(), ...payload })
        atomicWriteSync(join(dir, ARTIFACT_FILES.research), next)
        return ARTIFACT_FILES.research
      } catch (error) {
        warn('không ghi được plan_critic vào research.md', error)
        return null
      }
    },
    read(name) {
      if (!dir) return null
      try {
        return readFileSync(join(dir, name), 'utf8')
      } catch {
        return null
      }
    },
    /** Persist full worker output to `reports/worker-<sanitized-taskId>-a<attempt>.md`. */
    writeWorkerReport({ taskId, attempt = 1, content } = {}) {
      return writeWorkerReport(dir, { taskId, attempt, content, logger })
    },
    /** Persist Plan Critic output to `reports/critic-r<round>-<runId>.md`. */
    writeCriticReport(opts = {}) {
      return writeCriticReport(dir, { ...opts, logger })
    },
    /** Persist Planning Research agent output to `reports/research-r<run>-<role>-<runId>.md`. */
    writeResearchReport(opts = {}) {
      return writeResearchReport(dir, { ...opts, logger })
    },
    /** Persist Host Pre-Validation Gate transcript to `reports/host-gate-<headSha>-<runId>.log`. */
    writeHostGateReport(opts = {}) {
      return writeHostGateReport(dir, { ...opts, logger })
    },
    /** Read a bounded, containment-checked excerpt of a prior worker report. */
    readWorkerReportExcerpt(reportPathOrName, maxChars = DEFAULT_WORKER_REPORT_EXCERPT_CHARS) {
      return readWorkerReportExcerpt(dir, reportPathOrName, maxChars)
    },
    /**
     * Write the combined Validator verdict for one round as a readable Markdown
     * report (`reports/validator-r<round>-a<attempt>.md`), so the WebUI can open
     * the full verdict instead of only the bounded summary.
     */
    writeValidationReport({
      round = 0,
      attempt = 0,
      milestoneId = null,
      verdict = null,
      summary = '',
      blockers = [],
      notes = [],
      findings = [],
      hostGate = null,
      blockerLedger = null,
      scopeDriftWarning = false,
      scopeDriftReasons = [],
      transitions = [],
      assertionResults = [],
      adversarialChecks = [],
      sameModelAsWorker = false,
      kinds = [],
      headSha = null,
      planHash = null,
      route = null,
      candidateReportName = null,
      at = now(),
    } = {}) {
      try {
        if (!ensureDirs()) return null
        const safeRound = Number.isSafeInteger(round) && round >= 0 ? round : 0
        const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0
        const name = `validator-r${safeRound}-a${safeAttempt}.md`
        const lines = [
          `# Validator verdict — round ${safeRound}, attempt ${safeAttempt}`,
          '',
          `- **Milestone:** ${milestoneId ? `\`${milestoneId}\`` : '(cumulative final validation)'}`,
          `- **Verdict:** \`${String(verdict ?? 'UNKNOWN')}\``,
          `- **Validators:** ${Array.isArray(kinds) && kinds.length > 0 ? kinds.join(' + ') : '—'}`,
          `- **Route:** ${route ?? '—'}`,
          ...(sameModelAsWorker ? ['- **Same model as worker:** yes (strict falsification)'] : []),
          `- **Head:** ${headSha ? `\`${String(headSha).slice(0, 40)}\`` : '—'}`,
          `- **Plan hash:** ${planHash ? `\`${planHash}\`` : '—'}`,
          `- **At:** ${formatTime(at)}`,
        ]
        if (candidateReportName) lines.push(`- **Candidate report:** \`reports/${candidateReportName}\``)
        if (scopeDriftWarning) lines.push('- **Scope drift warning:** yes (`scope_drift_warning`)')
        lines.push('', '## Summary', '', String(summary ?? '').trim() || '_(empty)_')
        if (isPlainObject(hostGate) && hostGate.status && hostGate.status !== 'skipped') {
          lines.push('', '## Host Pre-Validation Gate', '')
          lines.push(`- **Status:** \`${cell(hostGate.status)}\` · **Duration:** ${hostGate.durationMs ?? 0}ms`)
          if (hostGate.reportName) lines.push(`- **Transcript:** \`reports/${cell(hostGate.reportName)}\``)
          if (Array.isArray(hostGate.failedCommands) && hostGate.failedCommands.length > 0) {
            lines.push(`- **Failed commands:** ${hostGate.failedCommands.map(c => `\`${cell(c)}\``).join(', ')}`)
          }
        }
        if (Array.isArray(blockers) && blockers.length > 0) {
          lines.push('', '## Blockers', '')
          for (const blocker of blockers) lines.push(`- ${String(blocker).replace(/\r?\n/gu, ' ')}`)
        }
        if (Array.isArray(notes) && notes.length > 0) {
          lines.push('', '## Notes', '')
          for (const note of notes) lines.push(`- ${String(note).replace(/\r?\n/gu, ' ')}`)
        }
        if (Array.isArray(findings) && findings.length > 0) {
          lines.push('', '## Findings (Severity)', '')
          for (const f of findings) {
            if (!isPlainObject(f)) continue
            const sev = f.severity ?? 'P2_EDGE_NOTE'
            const aid = f.assertionId || f.assertion_id
            const loc = f.fileLine || f.file_line
            const idPart = f.id ? `\`${cell(f.id)}\` ` : ''
            const aidPart = aid ? `(\`${cell(aid)}\`) ` : ''
            const locPart = loc ? `\`${cell(loc)}\`: ` : ''
            lines.push(`- ${idPart}[${cell(sev)}] ${aidPart}${locPart}${String(f.message ?? '').replace(/\r?\n/gu, ' ')}`)
          }
        }
        if (isPlainObject(blockerLedger) && Array.isArray(blockerLedger.entries) && blockerLedger.entries.length > 0) {
          lines.push('', '## Blocker Ledger', '')
          for (const entry of blockerLedger.entries) {
            lines.push(`- \`${cell(entry.id)}\` [${cell(entry.status)}] (${cell(entry.severity ?? 'BLOCKER')}): ${String(entry.message ?? '').replace(/\r?\n/gu, ' ')}`)
          }
          if (Array.isArray(scopeDriftReasons) && scopeDriftReasons.length > 0) {
            lines.push('', '### Scope Drift Warning', '')
            for (const r of scopeDriftReasons) lines.push(`- ${String(r).replace(/\r?\n/gu, ' ')}`)
          }
        }
        const cleanAdversarial = Array.isArray(adversarialChecks)
          ? adversarialChecks.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
          : []
        if (cleanAdversarial.length > 0) {
          lines.push('', '## Adversarial Checks', '')
          for (const check of cleanAdversarial) lines.push(`- ${check.replace(/\r?\n/gu, ' ')}`)
        }
        if (Array.isArray(assertionResults) && assertionResults.length > 0) {
          lines.push('', '## Assertion evidence', '', '| ID | Status | Evidence |', '|---|---|---|')
          for (const item of assertionResults) {
            lines.push(`| \`${cell(item?.id ?? '?')}\` | ${cell(item?.status ?? '')} | ${cell(item?.evidence ?? '')} |`)
          }
        }
        if (Array.isArray(transitions) && transitions.length > 0) {
          lines.push('', '## Transitions', '')
          for (const t of transitions) {
            lines.push(`- \`${cell(t?.stage ?? '?')}\` → \`${cell(t?.status ?? '?')}\`${t?.verdict ? ` (${cell(t.verdict)})` : ''}`)
          }
        }
        atomicWriteSync(join(reportsDir, name), `${lines.join('\n').trim()}\n`)
        return name
      } catch (error) {
        warn('không ghi được biên bản Validator', error)
        return null
      }
    },
    /** Mirror an immutable report snapshot into the mission reports/ directory. */
    mirrorReport({ kind = 'candidate', runId = null, sourcePath = null, content = null } = {}) {
      try {
        if (!ensureDirs()) return null
        const safeRun = String(runId ?? now()).replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 80)
        const target = join(reportsDir, `${String(kind).replace(/[^a-zA-Z0-9_-]/gu, '_')}-${safeRun}.md`)
        if (existsSync(target)) return target
        if (typeof content === 'string') {
          writeFileSync(target, content, { encoding: 'utf8', mode: FILE_MODE, flag: 'wx' })
        } else if (sourcePath && existsSync(sourcePath)) {
          copyFileSync(sourcePath, target)
          try {
            chmodSync(target, FILE_MODE)
          } catch (chmodErr) {
            if (!(process.platform === 'win32' && ['EPERM', 'ENOSYS', 'EINVAL'].includes(chmodErr?.code))) {
              throw chmodErr
            }
          }
        } else {
          return null
        }
        return target
      } catch (error) {
        warn('không sao chép được report', error)
        return null
      }
    },
    size(name) {
      if (!dir) return 0
      try { return statSync(join(dir, name)).size } catch { return 0 }
    },
    remove() {
      if (!dir) return false
      try {
        rmSync(dir, { recursive: true, force: true })
        return true
      } catch (error) {
        warn('không xoá được thư mục mission', error)
        return false
      }
    },
  }
}

/** Remove the mission artifact directory for a session (used by clear/TTL GC). */
export function removeMissionArtifacts(stateDir, sessionId) {
  const dir = missionArtifactDir(stateDir, sessionId)
  if (!dir) return false
  try {
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}
