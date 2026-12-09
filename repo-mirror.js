// One-way, best-effort, non-blocking `<repo>/.mission/` artifact mirror (0.4.2).
//
// Invariants:
// - `$DSH_HOME/storages/mission-pilot` ALWAYS remains the single Source of Truth.
// - NEVER writes during `planning` (starts only on approval for `'on-approve'`,
//   only on seal for `'on-seal'`, disabled for `'off'`).
// - NEVER edits tracked `.gitignore`; adds `.mission/` idempotently to
//   `<git-common-dir>/info/exclude` resolved via `git rev-parse --git-common-dir`.
// - Prunes oldest mission dirs beyond `repoMirrorMaxKeep` (1..50, default 10)
//   exclusively inside `<repo>/.mission/`.
// - Failures (read-only repo, missing git, permissions) are logged and recorded
//   in `plan.repoMirror.error` without ever throwing or blocking Mission.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  ARTIFACT_FILES,
  MAX_ARTIFACT_BYTES,
  renderPlanMarkdown,
  renderTasksJson,
  renderValidationContractMarkdown,
} from './artifacts.js'
import {
  DEFAULT_REPO_MIRROR_MAX_KEEP,
  DEFAULT_REPO_MIRROR_MODE,
  MAX_REPO_MIRROR_MAX_KEEP,
  MIN_REPO_MIRROR_MAX_KEEP,
  REPO_MIRROR_MODES,
} from './models.js'
import { buildGitEnv } from './worktree.js'
import { clipText } from './util.js'

const execFileAsync = promisify(execFile)

export const REPO_MIRROR_DIR_NAME = '.mission'
export const REPO_MIRROR_LATEST_FILE = 'LATEST.md'
export const REPO_MIRROR_SUMMARY_FILE = 'summary.md'

const SAFE_MISSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const PLAN_VERSION_FILE_RE = /^plan-v\d{1,4}\.md$/u
const REPORT_FILE_RE = /^[a-zA-Z0-9._-]{1,180}\.md$/u
const EXCLUDE_ENTRY_RE = /^\s*\.mission\/?\s*$/mu
const MAX_MIRROR_REPORTS = 80
const MAX_MIRROR_FILE_BYTES = MAX_ARTIFACT_BYTES * 2

function normalizeMode(raw) {
  return REPO_MIRROR_MODES.includes(raw) ? raw : DEFAULT_REPO_MIRROR_MODE
}

function clampMaxKeep(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_REPO_MIRROR_MAX_KEEP
  return Math.max(MIN_REPO_MIRROR_MAX_KEEP, Math.min(MAX_REPO_MIRROR_MAX_KEEP, Math.floor(n)))
}

export function safeMirrorMissionId(missionId) {
  const raw = String(missionId ?? '').trim()
  if (SAFE_MISSION_ID_RE.test(raw) && raw !== '.' && raw !== '..') return raw
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/gu, '_').replace(/^[._-]+/u, '').slice(0, 64)
  return cleaned || 'mission'
}

function atomicWriteMirrorFile(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true })
  const temp = `${targetPath}.${randomBytes(5).toString('hex')}.tmp`
  try {
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' })
    renameSync(temp, targetPath)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* ignore temp cleanup */ }
    throw error
  }
}

function assertNotSymlink(path) {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink "${path}".`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

/**
 * Resolve `<git-common-dir>` for `repoRoot` using `git rev-parse --git-common-dir`
 * and idempotently append `# dsh-mission-pilot\n.mission/` to `info/exclude`.
 * NEVER touches tracked `.gitignore`.
 */
export async function ensureGitInfoExclude(repoRoot, { logger = null } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return { ok: false, reason: 'no-repo-root' }
  const cwd = resolve(repoRoot)
  let gitCommonDir = null
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd, env: buildGitEnv(), timeout: 5_000 },
    )
    const trimmed = String(stdout ?? '').trim()
    if (trimmed) gitCommonDir = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed)
  } catch {
    // Fallback for older git builds without `--path-format=absolute`.
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-parse', '--git-common-dir'],
        { cwd, env: buildGitEnv(), timeout: 5_000 },
      )
      const trimmed = String(stdout ?? '').trim()
      if (trimmed) gitCommonDir = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed)
    } catch {
      return { ok: false, reason: 'not-git-repo' }
    }
  }
  if (!gitCommonDir) return { ok: false, reason: 'not-git-repo' }

  const infoDir = join(gitCommonDir, 'info')
  const excludePath = join(infoDir, 'exclude')
  try {
    assertNotSymlink(infoDir)
    assertNotSymlink(excludePath)
    mkdirSync(infoDir, { recursive: true })
    let existing = ''
    if (existsSync(excludePath)) {
      existing = readFileSync(excludePath, 'utf8')
      if (EXCLUDE_ENTRY_RE.test(existing)) {
        return { ok: true, excludePath, added: false }
      }
    }
    const prefix = existing.length === 0 ? '' : (existing.endsWith('\n') ? '\n' : '\n\n')
    const next = `${existing}${prefix}# dsh-mission-pilot\n.mission/\n`
    atomicWriteMirrorFile(excludePath, next)
    return { ok: true, excludePath, added: true }
  } catch (error) {
    logger?.warn?.(`Mission repo-mirror: không cập nhật được ${excludePath}: ${error?.message || String(error)}`)
    return { ok: false, reason: error?.message || String(error) }
  }
}

/**
 * Render `summary.md` written into `<repo>/.mission/<missionId>/summary.md` on seal.
 */
export function renderMissionSummaryMarkdown(plan, { now = Date.now } = {}) {
  const title = String(plan?.title || plan?.objective || 'Mission')
  const verdict = plan?.sealedWithWarning
    ? 'PASSED_WITH_WARNING'
    : (plan?.lastValidation?.verdict ?? 'COMPLETED')
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const completedCount = tasks.filter(t => t?.status === 'completed').length
  const lines = [
    `# Mission Summary: ${title}`,
    '',
    `- **Mission ID:** \`${plan?.id ?? '—'}\``,
    `- **Phase:** \`${plan?.phase ?? 'completed'}\``,
    `- **Verdict:** \`${verdict}\``,
    `- **Tasks:** ${completedCount}/${tasks.length} completed`,
    `- **Approved at:** ${plan?.approvedAt ?? '—'}`,
    `- **Completed at:** ${typeof plan?.completedAt === 'number' ? new Date(plan.completedAt).toISOString() : new Date(now()).toISOString()}`,
  ]
  if (plan?.integration?.branch) {
    lines.push(`- **Integration:** \`${plan.integration.branch}\` @ \`${String(plan.integration.headSha ?? '').slice(0, 12) || '—'}\``)
  }
  lines.push('', '## Objective', '', String(plan?.objective ?? ''), '')
  if (plan?.finalSummary) {
    lines.push('## Final summary', '', String(plan.finalSummary).trim(), '')
  }
  if (tasks.length > 0) {
    lines.push('## Tasks', '', '| ID | Status | Mode | Persona | Subject |', '|---|---|---|---|---|')
    for (const task of tasks) {
      const persona = task?.personaSlug ? `\`${task.personaSlug}\`` : '—'
      const subj = String(task?.subject ?? '').replace(/\r?\n/gu, ' ').replaceAll('|', '\\|')
      lines.push(`| \`${task?.id ?? '?'}\` | ${task?.status ?? 'pending'} | ${task?.mode ?? 'readonly'} | ${persona} | ${subj} |`)
    }
    lines.push('')
  }
  if (Array.isArray(plan?.capabilityGrants) && plan.capabilityGrants.length > 0) {
    lines.push('## Capability grants', '')
    for (const grant of plan.capabilityGrants) {
      const parts = [
        ...(Array.isArray(grant.addedToolGroups) && grant.addedToolGroups.length ? [`groups=${grant.addedToolGroups.join(',')}`] : []),
        ...(Array.isArray(grant.addedTools) && grant.addedTools.length ? [`tools=${grant.addedTools.join(',')}`] : []),
        ...(Array.isArray(grant.addedSkills) && grant.addedSkills.length ? [`skills=${grant.addedSkills.join(',')}`] : []),
        ...(grant.personaSlug ? [`persona=${grant.personaSlug}`] : []),
      ]
      lines.push(`- [${grant.at}] **${grant.grantedBy}** → \`${grant.target}\` (${parts.join('; ') || 'update'}): ${grant.reason}`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trim()}\n`
}

/**
 * Render `<repo>/.mission/LATEST.md` pointing to the latest mirrored Mission.
 */
export function renderLatestPointerMarkdown(plan, { safeId, syncedAtIso } = {}) {
  const id = safeId || safeMirrorMissionId(plan?.id)
  const title = String(plan?.title || plan?.objective || 'Mission')
  const lines = [
    '# Latest DSH Mission Mirror',
    '',
    '> One-way mirror generated by `dsh-mission-pilot`. Canonical Source of Truth lives in `$DSH_HOME/storages/mission-pilot`.',
    '',
    `- **Mission ID:** \`${plan?.id ?? id}\``,
    `- **Title:** ${title}`,
    `- **Phase:** \`${plan?.phase ?? 'executing'}\``,
    `- **Last synced:** ${syncedAtIso ?? new Date().toISOString()}`,
    '',
    '## Files',
    `- [plan.md](./${id}/plan.md)`,
    `- [tasks.json](./${id}/tasks.json)`,
    `- [validation-contract.md](./${id}/validation-contract.md)`,
    `- [knowledge.md](./${id}/knowledge.md)`,
    ...(plan?.phase === 'completed' ? [`- [summary.md](./${id}/summary.md)`] : []),
    '',
  ]
  return `${lines.join('\n').trim()}\n`
}

/**
 * Prune oldest mission subdirectories inside `<repo>/.mission/` beyond `maxKeep`.
 * Never deletes `keepId` and never touches anything outside `<repo>/.mission/`.
 */
export function pruneRepoMirrorDirs(mirrorRoot, { maxKeep = DEFAULT_REPO_MIRROR_MAX_KEEP, keepId = null } = {}) {
  const limit = clampMaxKeep(maxKeep)
  const pruned = []
  if (!existsSync(mirrorRoot)) return pruned
  const resolvedRoot = resolve(mirrorRoot)
  let entries
  try {
    entries = readdirSync(resolvedRoot, { withFileTypes: true })
  } catch {
    return pruned
  }
  const dirs = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const full = resolve(resolvedRoot, entry.name)
    if (!full.startsWith(resolvedRoot + sep)) continue
    let mtimeMs = 0
    try {
      mtimeMs = statSync(full).mtimeMs
    } catch { /* keep 0 */ }
    dirs.push({ name: entry.name, full, mtimeMs })
  }
  if (dirs.length <= limit) return pruned

  dirs.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  let excess = dirs.length - limit
  for (const dir of dirs) {
    if (excess <= 0) break
    if (keepId && dir.name === keepId) continue
    try {
      rmSync(dir.full, { recursive: true, force: true })
      pruned.push(dir.name)
      excess--
    } catch { /* best-effort */ }
  }
  return pruned
}

function readSafeFileIfPresent(filePath) {
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_MIRROR_FILE_BYTES) return null
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

/**
 * Perform a one-way, best-effort sync of Mission artifacts to
 * `<repoRoot>/.mission/<missionId>/`.
 *
 * NEVER writes during `planning`. NEVER throws.
 */
export async function syncRepoMirror({
  repoRoot,
  plan,
  artifactsDir = null,
  mode = DEFAULT_REPO_MIRROR_MODE,
  maxKeep = DEFAULT_REPO_MIRROR_MAX_KEEP,
  now = Date.now,
  logger = null,
} = {}) {
  const effectiveMode = normalizeMode(mode)
  const effectiveMaxKeep = clampMaxKeep(maxKeep)
  const prev = plan?.repoMirror && typeof plan.repoMirror === 'object' ? plan.repoMirror : null

  if (effectiveMode === 'off') {
    return {
      synced: false,
      skipped: 'off',
      state: { mode: 'off', dir: null, lastSyncedAt: null, error: null },
      pruned: [],
    }
  }

  if (!plan || !plan.id) {
    return {
      synced: false,
      skipped: 'no-plan',
      state: { mode: effectiveMode, dir: prev?.dir ?? null, lastSyncedAt: prev?.lastSyncedAt ?? null, error: null },
      pruned: [],
    }
  }

  // Hard invariant: NEVER write during planning or before approval.
  if (plan.phase === 'planning' || !plan.approved) {
    return {
      synced: false,
      skipped: 'planning',
      state: { mode: effectiveMode, dir: null, lastSyncedAt: null, error: null },
      pruned: [],
    }
  }

  if (effectiveMode === 'on-seal' && plan.phase !== 'completed') {
    return {
      synced: false,
      skipped: 'awaiting-seal',
      state: { mode: effectiveMode, dir: null, lastSyncedAt: null, error: null },
      pruned: [],
    }
  }

  if (typeof repoRoot !== 'string' || !repoRoot.trim() || !isAbsolute(repoRoot)) {
    return {
      synced: false,
      skipped: 'no-repo-root',
      state: { mode: effectiveMode, dir: prev?.dir ?? null, lastSyncedAt: prev?.lastSyncedAt ?? null, error: null },
      pruned: [],
    }
  }

  const resolvedRepo = resolve(repoRoot)
  const safeId = safeMirrorMissionId(plan.id)
  const mirrorRoot = resolve(resolvedRepo, REPO_MIRROR_DIR_NAME)
  const missionDir = resolve(mirrorRoot, safeId)
  const relativeDir = `${REPO_MIRROR_DIR_NAME}/${safeId}`

  try {
    if (!missionDir.startsWith(mirrorRoot + sep)) {
      throw new Error('Mirror destination escaped .mission root.')
    }
    assertNotSymlink(mirrorRoot)
    assertNotSymlink(missionDir)

    await ensureGitInfoExclude(resolvedRepo, { logger })

    mkdirSync(missionDir, { recursive: true })

    // 1. Core artifacts: prefer canonical files from `$DSH_HOME` artifactsDir, fall back to pure renderers.
    const planMd = (artifactsDir && readSafeFileIfPresent(join(artifactsDir, ARTIFACT_FILES.plan)))
      ?? renderPlanMarkdown(plan)
    atomicWriteMirrorFile(join(missionDir, ARTIFACT_FILES.plan), planMd)

    const tasksJson = (artifactsDir && readSafeFileIfPresent(join(artifactsDir, ARTIFACT_FILES.tasks)))
      ?? renderTasksJson(plan)
    atomicWriteMirrorFile(join(missionDir, ARTIFACT_FILES.tasks), tasksJson)

    const contractMd = (artifactsDir && readSafeFileIfPresent(join(artifactsDir, ARTIFACT_FILES.contract)))
      ?? renderValidationContractMarkdown(plan)
    atomicWriteMirrorFile(join(missionDir, ARTIFACT_FILES.contract), contractMd)

    const knowledgeMd = artifactsDir
      ? readSafeFileIfPresent(join(artifactsDir, ARTIFACT_FILES.knowledge))
      : null
    if (knowledgeMd !== null) {
      atomicWriteMirrorFile(join(missionDir, ARTIFACT_FILES.knowledge), knowledgeMd)
    }

    // 2. Versioned plan snapshots (`plan-v<N>.md`).
    if (artifactsDir && existsSync(artifactsDir)) {
      try {
        for (const entry of readdirSync(artifactsDir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue
          if (!PLAN_VERSION_FILE_RE.test(entry.name)) continue
          const content = readSafeFileIfPresent(join(artifactsDir, entry.name))
          if (content !== null) {
            atomicWriteMirrorFile(join(missionDir, entry.name), content)
          }
        }
      } catch { /* best-effort */ }
    }

    // 3. Reports (`reports/*.md`).
    const srcReportsDir = artifactsDir ? join(artifactsDir, ARTIFACT_FILES.reports) : null
    if (srcReportsDir && existsSync(srcReportsDir)) {
      try {
        const destReportsDir = join(missionDir, ARTIFACT_FILES.reports)
        assertNotSymlink(destReportsDir)
        let copied = 0
        for (const entry of readdirSync(srcReportsDir, { withFileTypes: true })) {
          if (copied >= MAX_MIRROR_REPORTS) break
          if (!entry.isFile() || entry.isSymbolicLink()) continue
          if (!REPORT_FILE_RE.test(entry.name)) continue
          const content = readSafeFileIfPresent(join(srcReportsDir, entry.name))
          if (content !== null) {
            atomicWriteMirrorFile(join(destReportsDir, entry.name), content)
            copied++
          }
        }
      } catch { /* best-effort */ }
    }

    // 4. Seal summary (`summary.md`).
    if (plan.phase === 'completed') {
      atomicWriteMirrorFile(join(missionDir, REPO_MIRROR_SUMMARY_FILE), renderMissionSummaryMarkdown(plan, { now }))
    }

    // 5. Latest pointer (`LATEST.md`).
    const syncedAtIso = new Date(now()).toISOString()
    atomicWriteMirrorFile(
      join(mirrorRoot, REPO_MIRROR_LATEST_FILE),
      renderLatestPointerMarkdown(plan, { safeId, syncedAtIso }),
    )

    // 6. Prune oldest excess mission dirs inside `.mission/`.
    const pruned = pruneRepoMirrorDirs(mirrorRoot, { maxKeep: effectiveMaxKeep, keepId: safeId })

    return {
      synced: true,
      mirrorDir: missionDir,
      relativeDir,
      state: {
        mode: effectiveMode,
        dir: relativeDir,
        lastSyncedAt: syncedAtIso,
        error: null,
      },
      pruned,
    }
  } catch (error) {
    const message = clipText(error?.message || String(error), 300)
    logger?.warn?.(`Mission repo-mirror thất bại (${relativeDir}): ${message}`)
    return {
      synced: false,
      error: message,
      state: {
        mode: effectiveMode,
        dir: prev?.dir ?? null,
        lastSyncedAt: prev?.lastSyncedAt ?? null,
        error: message,
      },
      pruned: [],
    }
  }
}
