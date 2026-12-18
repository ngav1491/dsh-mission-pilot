// Host-owned role model routing and runtime settings for Mission Pilot.
// The running DSH installation owns the schema runtime; schema.js locates it
// via Host resolution / anchors.
import { schemastery as z } from './schema.js'
import { MAX_POOL_TIERS, MAX_POOL_WEIGHT, POOL_MODES, routeKey } from './pool.js'

export const ROLES = Object.freeze(['lead', 'worker', 'validator'])
const ROUTE_FIELDS = ['provider', 'model', 'reasoningEffort']
const POOL_TIER_FIELDS = [...ROUTE_FIELDS, 'weight']
/**
 * Canonical `Config` field list (57 settings). Exported so the host-adapter
 * volatile-unwrap parity test can assert EVERY field unwraps cleanly
 * through the single `readHostConfigSnapshot` path (ADR-0009).
 */
export const CONFIG_FIELDS = [
  ...ROLES,
  'workerPool',
  'workerPoolMode',
  'maxWorkers',
  'workerTimeoutMs',
  'workerSoftWrapUpLeadMs',
  'validatorTimeoutMs',
  'reviewTimeoutMs',
  'disposeGraceMs',
  'autoEnableTeams',
  'stateTtlDays',
  'validatorMode',
  'advisor',
  'planCritic',
  'scrutinyValidator',
  'userTestingValidator',
  'maxValidationRounds',
  'validationBudgetScope',
  'enforceSessionModelPolicy',
  'toolIsolation',
  'leadAutoApproveSensitive',
  'capabilityCurator',
  'repoMirrorMode',
  'repoMirrorMaxKeep',
  'fsInspectFallback',
  'planningDepth',
  'advisorMode',
  'planCriticMode',
  'maxAdvisorRounds',
  'maxPlanCriticRounds',
  'advisorLenses',
  'planningMcpGroups',
  'advisorTimeoutMs',
  'planCriticTimeoutMs',
  'planningResearchTimeoutMs',
  'activationWaitTimeoutMs',
  'stallAutoAbortMs',
  'stallThresholdIdleMs',
  'stallThresholdShellMs',
  'stallThresholdToolMs',
  'stallRepeatErrorStreak',
  'transientMaxRetries',
  'maxMissionTasks',
  'maxMilestones',
  'maxAssertions',
  'planQualityMinDescStandard',
  'planQualityMinDescDeep',
  'maxResearchAgents',
  'maxResearchSummaryChars',
  'maxPersonaChars',
  'maxSkillChars',
  'maxDispatchPromptChars',
  'maxWarmRetryContextChars',
  'missionGoalMaxRounds',
  'gateCommands',
]
const INSPECT_ALLOWED_FIELDS = [...CONFIG_FIELDS, 'gate_commands']

export const DEFAULT_WORKERS = 2
export const DEFAULT_WORKER_TIMEOUT_MS = 1_200_000
export const DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS = 240_000
export const MIN_WORKER_SOFT_WRAP_UP_LEAD_MS = 30_000
export const MAX_WORKER_SOFT_WRAP_UP_LEAD_MS = 600_000
export const DEFAULT_VALIDATOR_TIMEOUT_MS = 600_000
export const DEFAULT_REVIEW_TIMEOUT_MS = 1_800_000
export const DEFAULT_DISPOSE_GRACE_MS = 15_000
export const DEFAULT_AUTO_ENABLE_TEAMS = true
export const DEFAULT_STATE_TTL_DAYS = 14
export const DEFAULT_VALIDATOR_MODE = 'dual'
export const VALIDATOR_MODES = Object.freeze(['dual', 'single'])
export const DEFAULT_MAX_VALIDATION_ROUNDS = 3
export const MIN_VALIDATION_ROUNDS = 1
export const MAX_VALIDATION_ROUNDS = 12
export const DEFAULT_VALIDATION_BUDGET_SCOPE = 'milestone'
export const VALIDATION_BUDGET_SCOPES = Object.freeze(['milestone', 'mission'])
export const DEFAULT_ENFORCE_SESSION_MODEL_POLICY = false
export const DEFAULT_TOOL_ISOLATION = 'strict'
export const TOOL_ISOLATION_MODES = Object.freeze(['strict', 'workers-only', 'off'])
export const DEFAULT_LEAD_AUTO_APPROVE_SENSITIVE = false
export const DEFAULT_CAPABILITY_CURATOR = 'auto'
export const CAPABILITY_CURATOR_MODES = Object.freeze(['auto', 'always', 'inline'])
export const DEFAULT_REPO_MIRROR_MODE = 'on-approve'
export const REPO_MIRROR_MODES = Object.freeze(['on-approve', 'on-seal', 'off'])
export const DEFAULT_REPO_MIRROR_MAX_KEEP = 10
export const MIN_REPO_MIRROR_MAX_KEEP = 1
export const MAX_REPO_MIRROR_MAX_KEEP = 50
export const DEFAULT_FS_INSPECT_FALLBACK = 'auto'
export const FS_INSPECT_FALLBACK_MODES = Object.freeze(['auto', 'always', 'off'])
export const DEFAULT_PLANNING_DEPTH = 'auto'
export const PLANNING_DEPTH_MODES = Object.freeze(['auto', 'deep'])
export const DEFAULT_PLAN_CRITIC_MODE = 'blocking'
export const DEFAULT_ADVISOR_MODE = DEFAULT_PLAN_CRITIC_MODE
export const PLAN_CRITIC_MODES = Object.freeze(['blocking', 'advisory', 'on_demand', 'off'])
export const ADVISOR_MODES = PLAN_CRITIC_MODES
const PLAN_CRITIC_MODE_SET = new Set(PLAN_CRITIC_MODES)
// ADR-0012: blocking Advisor (formerly Plan Critic) is enabled by default
// (deep-mode plans pass through Advisor REVISE verification before opening PlanReviewPanel).
export const DEFAULT_MAX_PLAN_CRITIC_ROUNDS = 2
export const MIN_PLAN_CRITIC_ROUNDS = 0
export const MAX_PLAN_CRITIC_ROUNDS = 5
export const DEFAULT_MAX_ADVISOR_ROUNDS = DEFAULT_MAX_PLAN_CRITIC_ROUNDS
export const MIN_ADVISOR_ROUNDS = MIN_PLAN_CRITIC_ROUNDS
export const MAX_ADVISOR_ROUNDS = MAX_PLAN_CRITIC_ROUNDS
export const MAX_PLANNING_MCP_GROUPS = 16
export const DEFAULT_PLAN_CRITIC_TIMEOUT_MS = 240_000
export const DEFAULT_ADVISOR_TIMEOUT_MS = DEFAULT_PLAN_CRITIC_TIMEOUT_MS
export const ADVISOR_LENSES = Object.freeze([
  'technical',
  'delivery',
  'security',
  'domain',
])
export const ADVISOR_LENS_ALIASES = Object.freeze({
  technical: 'technical',
  delivery: 'delivery',
  security: 'security',
  domain: 'domain',
  architecture: 'technical',
  feasibility: 'technical',
  performance: 'technical',
  scope: 'delivery',
  testability: 'delivery',
})
const ADVISOR_LENS_SET = new Set(ADVISOR_LENSES)
export const DEFAULT_ADVISOR_LENSES = 'auto'
export const MAX_GATE_COMMANDS = 16
export const MAX_GATE_COMMAND_CHARS = 512
export const DEFAULT_GATE_COMMAND_TIMEOUT_MS = 120_000
export const MIN_GATE_COMMAND_TIMEOUT_MS = 1_000
export const MAX_GATE_COMMAND_TIMEOUT_MS = 600_000
export const DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS = 300_000
export const DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS = 120_000
export const MIN_ACTIVATION_WAIT_TIMEOUT_MS = 10_000
export const MAX_ACTIVATION_WAIT_TIMEOUT_MS = 600_000
export const DEFAULT_STALL_AUTO_ABORT_MS = 0
export const DEFAULT_STALL_THRESHOLD_IDLE_MS = 180_000
export const MIN_STALL_THRESHOLD_IDLE_MS = 30_000
export const MAX_STALL_THRESHOLD_MS = 3_600_000
export const DEFAULT_STALL_THRESHOLD_SHELL_MS = 360_000
export const MIN_STALL_THRESHOLD_SHELL_MS = 60_000
export const DEFAULT_STALL_THRESHOLD_TOOL_MS = 120_000
export const MIN_STALL_THRESHOLD_TOOL_MS = 30_000
export const DEFAULT_STALL_REPEAT_ERROR_STREAK = 5
export const MIN_STALL_REPEAT_ERROR_STREAK = 2
export const MAX_STALL_REPEAT_ERROR_STREAK = 20
export const DEFAULT_TRANSIENT_MAX_RETRIES = 2
export const MIN_TRANSIENT_MAX_RETRIES = 0
export const MAX_TRANSIENT_MAX_RETRIES = 5
export const DEFAULT_MAX_MISSION_TASKS = 16
export const MIN_MISSION_TASKS = 1
export const MAX_MISSION_TASKS_CEILING = 64
export const DEFAULT_MAX_MILESTONES = 32
export const MIN_MILESTONES = 1
export const MAX_MILESTONES_CEILING = 64
export const DEFAULT_MAX_ASSERTIONS = 256
export const MIN_ASSERTIONS = 1
export const MAX_ASSERTIONS_CEILING = 512
export const DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD = 80
export const DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP = 120
export const MIN_PLAN_QUALITY_DESC = 0
export const MAX_PLAN_QUALITY_DESC = 500
export const DEFAULT_MAX_RESEARCH_AGENTS = 3
export const MIN_RESEARCH_AGENTS = 1
export const MAX_RESEARCH_AGENTS_CEILING = 3
export const DEFAULT_MAX_RESEARCH_SUMMARY_CHARS = 6_000
export const DEFAULT_MAX_PERSONA_CHARS = 6_000
export const DEFAULT_MAX_SKILL_CHARS = 6_000
export const MIN_CAPABILITY_CHARS = 1_000
export const MAX_CAPABILITY_CHARS = 24_000
export const DEFAULT_MAX_DISPATCH_PROMPT_CHARS = 64_000
export const MIN_DISPATCH_PROMPT_CHARS = 16_000
export const MAX_DISPATCH_PROMPT_CHARS_CEILING = 200_000
export const DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS = 8_000
export const MIN_WARM_RETRY_CONTEXT_CHARS = 1_000
export const MAX_WARM_RETRY_CONTEXT_CHARS_CEILING = 32_000
export const DEFAULT_MISSION_GOAL_MAX_ROUNDS = 48
export const MIN_MISSION_GOAL_ROUNDS = 5
export const MAX_MISSION_GOAL_ROUNDS_CEILING = 200

const PLANNING_MCP_GROUP_RE = /^(?:mcp:[a-z0-9_-]+|[a-z0-9][a-z0-9:_-]{1,47})$/u
const DISALLOWED_PLANNING_MCP_GROUPS = new Set([
  'mcp:frida',
  'mcp:windows',
  'android',
  'agency',
  'undo',
  'restricted',
])

const MIN_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 7_200_000
const MIN_REVIEW_TIMEOUT_MS = 60_000
// A plan review is a human decision: allow up to 24 hours before the card is abandoned.
const MAX_REVIEW_TIMEOUT_MS = 86_400_000
const MIN_DISPOSE_GRACE_MS = 5_000
const MAX_DISPOSE_GRACE_MS = 120_000
const MAX_STATE_TTL_DAYS = 365

const EXACT_ID = /^(?!\s)(?!.*\s$)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u
const id = () => z.string().min(1).pattern(EXACT_ID)
const role = description => z.object({
  provider: id().description('Exact DSH provider ID.'),
  model: id().description('Exact model ID owned by that provider.'),
  reasoningEffort: id().description('Optional effort ID advertised by this exact model. Omit for the model default.'),
}).default({}).description(description).volatile()

const poolTier = z.object({
  provider: id().required().description('Exact DSH provider ID for this Worker pool tier.'),
  model: id().required().description('Exact model ID owned by that provider.'),
  reasoningEffort: id().description('Optional effort ID advertised by this exact model. Omit for the model default.'),
  weight: z.natural().min(0).max(MAX_POOL_WEIGHT).default(1)
    .description('Priority quota/weight (0–32). In weighted mode it is a relative share; in priority mode it is the tier quota. 0 pauses this tier.'),
}).description('One prioritized Worker model tier. Array order is priority order (#1 first).')

const legacyRole = description => z.object({
  provider: id().description('Exact DSH provider ID.'),
  model: id().description('Exact model ID owned by that provider.'),
  reasoningEffort: id().description('Optional effort ID advertised by this exact model. Omit for the model default.'),
}).description(description).volatile()

const advisorLens = z.union([
  z.const('technical'),
  z.const('delivery'),
  z.const('security'),
  z.const('domain'),
  // Backward-compatible 0.6.1-preview aliases normalized by `readAdvisorLenses`.
  z.const('architecture'),
  z.const('testability'),
  z.const('feasibility'),
  z.const('scope'),
  z.const('performance'),
])

const gateCommandEntry = z.object({
  command: z.string().min(1).description('Lệnh shell Host Pre-Validation Gate chạy trước Validator (ví dụ: "npm test").'),
  label: z.string().description('Nhãn hiển thị tuỳ chọn cho lệnh gate.'),
  timeoutMs: z.natural().min(MIN_GATE_COMMAND_TIMEOUT_MS).max(MAX_GATE_COMMAND_TIMEOUT_MS)
    .description('Thời gian chờ tối đa (ms) cho lệnh này (1.000–600.000 ms).'),
  cwd: z.string().description('Thư mục con tương đối để chạy lệnh gate.'),
  required: z.boolean().default(true).description('Nếu true (mặc định), lệnh fail sẽ làm Host Gate fail.'),
}).description('Cấu hình chi tiết một lệnh Host Pre-Validation Gate.')

const timeoutField = (defaultValue, description) => z.union([
  z.const(0),
  z.natural().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS),
]).default(defaultValue).description(description).volatile()

// An empty plugin configuration must mount so the user can edit it, and empty
// roles inherit seamlessly from the Lead session route. .volatile() exposes live
// fields to DSH Settings.
export const Config = z.object({
  lead: role('Lead: để trống để dùng model hiện tại của phiên, hoặc chọn model để tự động chuyển phiên Lead khi bắt đầu Mission.'),
  worker: role('Worker: model dự phòng cho các worker thực thi song song khi Worker Pool để trống (để trống sẽ kế thừa model của Lead).'),
  workerPool: z.array(poolTier).default([]).description(
    'Danh sách model Worker theo thứ tự ưu tiên (#1 trước). Mỗi bậc có provider/model/effort và weight (0–32; 0 = tạm dừng bậc đó). Để trống [] sẽ dùng đúng một route Worker/Lead như cũ.',
  ).volatile(),
  workerPoolMode: z.union([z.const('weighted'), z.const('priority')]).default('weighted').description(
    'Cách chia Worker: "weighted" = chia theo tỉ lệ weight (mặc định); "priority" = lấp đầy quota từng bậc theo thứ tự ưu tiên.',
  ).volatile(),
  validator: role('Validator: model cho validator kiểm định độc lập (để trống sẽ kế thừa model của Lead).'),
  validatorMode: z.union([z.const('dual'), z.const('single')]).default(DEFAULT_VALIDATOR_MODE).description(
    'Chế độ kiểm định: "dual" = Scrutiny (rá soát mã/diff) + User Testing (kiểm chứng hành vi), "single" = chỉ một Validator như trước. Mặc định "dual".',
  ).volatile(),
  scrutinyValidator: role('Scrutiny Validator (tuỳ chọn): model rà soát mã nguồn/diff. Để trống sẽ kế thừa model Validator chính.'),
  userTestingValidator: role('User Testing Validator (tuỳ chọn): model kiểm chứng hành vi black-box. Để trống sẽ kế thừa model Validator chính.'),
  advisor: role('Planning Advisor (tuỳ chọn): model phản biện độc lập kiểm chứng kế hoạch trước khi mở Thẻ Duyệt. Để trống sẽ kế thừa Scrutiny Validator → Validator → Worker Pool → Lead.'),
  planCritic: legacyRole('Plan Critic (khoá cũ, tương thích 0.6.0 cho advisor): nếu cấu hình và advisor đang trống sẽ dùng giá trị này.'),
  maxWorkers: z.natural().min(1).max(8).default(DEFAULT_WORKERS)
    .description('Trần số worker chạy đồng thời tối đa (1–8, mặc định 2). Lead tự quyết định số worker phù hợp từ 1 đến maxWorkers cho từng Mission.').volatile(),
  workerTimeoutMs: timeoutField(
    DEFAULT_WORKER_TIMEOUT_MS,
    'Thời gian chờ tối đa (ms) cho mỗi lượt Worker (60.000–7.200.000 ms, mặc định 1.200.000 ms = 20 phút; đặt 0 để tắt).',
  ),
  workerSoftWrapUpLeadMs: z.union([
    z.const(0),
    z.natural().min(MIN_WORKER_SOFT_WRAP_UP_LEAD_MS).max(MAX_WORKER_SOFT_WRAP_UP_LEAD_MS),
  ]).default(DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS).description(
    'Khoảng thời gian báo trước (ms) trước workerTimeoutMs để Worker tự chốt commit và kết thúc gọn (30.000–600.000 ms, mặc định 240.000 ms = T - 240s; đặt 0 để tắt pha báo trước cố định).',
  ).volatile(),
  validatorTimeoutMs: timeoutField(
    DEFAULT_VALIDATOR_TIMEOUT_MS,
    'Thời gian chờ tối đa (ms) cho mỗi lượt Validator (60.000–7.200.000 ms, mặc định 600.000 ms = 10 phút; đặt 0 để tắt).',
  ),
  reviewTimeoutMs: z.union([
    z.const(0),
    z.natural().min(MIN_REVIEW_TIMEOUT_MS).max(MAX_REVIEW_TIMEOUT_MS),
  ]).default(DEFAULT_REVIEW_TIMEOUT_MS).description(
    'Thời gian chờ tối đa (ms) cho Thẻ Duyệt Kế Hoạch trên WebUI (60.000–86.400.000 ms, mặc định 1.800.000 ms = 30 phút; đặt 0 để chờ không giới hạn).',
  ).volatile(),
  disposeGraceMs: z.natural().min(MIN_DISPOSE_GRACE_MS).max(MAX_DISPOSE_GRACE_MS).default(DEFAULT_DISPOSE_GRACE_MS)
    .description('Thời gian chờ tối đa (ms) để dừng các activation khi đóng/reload plugin (5.000–120.000 ms, mặc định 15.000 ms).').volatile(),
  autoEnableTeams: z.boolean().default(DEFAULT_AUTO_ENABLE_TEAMS)
    .description('Tự động bật Agent Teams trên phiên Lead khi bắt đầu hoặc cấp phát Worker/Validator (mặc định true).').volatile(),
  stateTtlDays: z.natural().min(0).max(MAX_STATE_TTL_DAYS).default(DEFAULT_STATE_TTL_DAYS)
    .description('Số ngày lưu giữ tệp trạng thái Mission đã hoàn thành trước khi tự động dọn dẹp (0–365 ngày, mặc định 14; đặt 0 để tắt).').volatile(),
  maxValidationRounds: z.natural().min(MIN_VALIDATION_ROUNDS).max(MAX_VALIDATION_ROUNDS)
    .default(DEFAULT_MAX_VALIDATION_ROUNDS)
    .description('Ngân sách số vòng kiểm định cho mỗi đơn vị ngân sách (1–12, mặc định 3). Trong chế độ dual, Scrutiny và User Testing mỗi loại có riêng trần này (mặc định 3 Scrutiny + 3 User Testing).')
    .volatile(),
  validationBudgetScope: z.union([z.const('milestone'), z.const('mission')])
    .default(DEFAULT_VALIDATION_BUDGET_SCOPE)
    .description('Phạm vi ngân sách kiểm định: "milestone" = mỗi milestone có ngân sách riêng (mặc định); "mission" = một ngân sách chung cho toàn Mission như trước.')
    .volatile(),
  enforceSessionModelPolicy: z.boolean().default(DEFAULT_ENFORCE_SESSION_MODEL_POLICY)
    .description('Khi bật, route nằm ngoài subagent/model-selection-policy của phiên bị coi là không khả dụng. Mặc định tắt vì DSH không áp chính sách này cho route do Host chỉ định (startActivation).')
    .volatile(),
  toolIsolation: z.union([z.const('strict'), z.const('workers-only'), z.const('off')])
    .default(DEFAULT_TOOL_ISOLATION)
    .description('Cô lập danh sách tool & system prompt theo vai trò: "strict" (mặc định, áp cho cả Lead và Worker/Validator), "workers-only" (chỉ áp cho subagent), "off" (tắt).')
    .volatile(),
  leadAutoApproveSensitive: z.boolean().default(DEFAULT_LEAD_AUTO_APPROVE_SENSITIVE)
    .description('Khi bật, Lead có thể tự cấp các nhóm tool nhạy cảm (mcp:frida, mcp:windows, android) qua mission_grant_capabilities mà không cần thẻ xác nhận người dùng. Mặc định tắt.')
    .volatile(),
  capabilityCurator: z.union([z.const('auto'), z.const('always'), z.const('inline')])
    .default(DEFAULT_CAPABILITY_CURATOR)
    .description('Chế độ tuyển chọn năng lực & persona khi lập kế hoạch: "auto" (mặc định), "always" (luôn chạy capability_curator), "inline" (Lead tự gọi mission_catalog_search trực tiếp).')
    .volatile(),
  repoMirrorMode: z.union([z.const('on-approve'), z.const('on-seal'), z.const('off')])
    .default(DEFAULT_REPO_MIRROR_MODE)
    .description('Đồng bộ một chiều tài liệu Mission sang <repo>/.mission/: "on-approve" (mặc định, ghi từ khi duyệt kế hoạch), "on-seal" (chỉ ghi khi đóng Mission), "off" (tắt).')
    .volatile(),
  repoMirrorMaxKeep: z.natural().min(MIN_REPO_MIRROR_MAX_KEEP).max(MAX_REPO_MIRROR_MAX_KEEP)
    .default(DEFAULT_REPO_MIRROR_MAX_KEEP)
    .description('Số thư mục Mission giữ lại tối đa trong <repo>/.mission/ (1–50, mặc định 10). Không ảnh hưởng dữ liệu gốc trong $DSH_HOME.')
    .volatile(),
  fsInspectFallback: z.union([z.const('auto'), z.const('always'), z.const('off')])
    .default(DEFAULT_FS_INSPECT_FALLBACK)
    .description('Công cụ đọc/tìm tệp dự phòng mission_fs_inspect (thuần Node.js, không cần shell/ripgrep): "auto" (mặc định, tự bật khi Environment Doctor phát hiện thiếu FS tool/ripgrep), "always" (luôn bật), "off" (tắt).')
    .volatile(),
  planningDepth: z.union([z.const('auto'), z.const('deep')])
    .default(DEFAULT_PLANNING_DEPTH)
    .description('Độ sâu lập kế hoạch của Lead: "auto" (mặc định, thích ứng theo quy mô) hoặc "deep" (luôn bật lập kế hoạch chuyên sâu như --deep: khảo sát song song, phương án thiết kế, rủi ro và kiểm định chất lượng kế hoạch nghiêm ngặt).')
    .volatile(),
  advisorMode: z.union([z.const('blocking'), z.const('advisory'), z.const('on_demand'), z.const('off')])
    .default(DEFAULT_ADVISOR_MODE)
    .description('Chế độ Planning Advisor cho deep planning: "blocking" (mặc định — Advisor phản biện và ép Lead sửa xong thành final plan trước khi mở Thẻ Duyệt, lỗi/timeout sẽ dừng và báo người dùng), "advisory" (mở thẻ ngay, Advisor chạy nền), "on_demand" (chỉ chạy khi gọi), "off" (tắt hoàn toàn).')
    .volatile(),
  planCriticMode: z.union([z.const('blocking'), z.const('advisory'), z.const('on_demand'), z.const('off')])
    .description('Khoá cũ (tương thích 0.6.0) của advisorMode.')
    .volatile(),
  maxAdvisorRounds: z.natural().min(MIN_ADVISOR_ROUNDS).max(MAX_ADVISOR_ROUNDS)
    .default(DEFAULT_MAX_ADVISOR_ROUNDS)
    .description('Số vòng phản biện tối đa khi Planning Advisor trả REVISE trong deep mode ở chế độ advisorMode="blocking" (0–5, mặc định 2; đặt 0 hoặc advisorMode="off" để tắt chặn Advisor).')
    .volatile(),
  maxPlanCriticRounds: z.natural().min(MIN_PLAN_CRITIC_ROUNDS).max(MAX_PLAN_CRITIC_ROUNDS)
    .description('Khoá cũ (tương thích 0.6.0) của maxAdvisorRounds.')
    .volatile(),
  advisorLenses: z.union([z.const('auto'), z.array(advisorLens)])
    .default(DEFAULT_ADVISOR_LENSES)
    .description('Bộ góc nhìn (lenses) cho Planning Advisor: "auto" (mặc định) hoặc mảng trong [technical, delivery, security, domain] (tự động ánh xạ alias architecture/testability/feasibility/scope/performance).')
    .volatile(),
  planningMcpGroups: z.array(z.string()).default([])
    .description('Tuỳ chọn: danh sách nhóm MCP chỉ đọc bổ sung (vd: mcp:my-docs) cho Leader khi lập kế hoạch và Web Researcher (chặn nhóm nhạy cảm/Hard-Denylist).')
    .volatile(),
  stallAutoAbortMs: timeoutField(
    DEFAULT_STALL_AUTO_ABORT_MS,
    'Thời gian chờ tối đa (ms) trước khi Zero-LLM Stall Watchdog tự động ngắt Worker/Validator đã bị đánh dấu stalled (60.000–7.200.000 ms; mặc định 0 = chỉ cảnh báo & hiện nút Rescue, không tự ngắt).',
  ),
  advisorTimeoutMs: z.natural().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS)
    .default(DEFAULT_ADVISOR_TIMEOUT_MS)
    .description('Thời gian chờ tối đa (ms) cho Planning Advisor (60.000–7.200.000 ms; mặc định 240.000 = 4 phút; ở chế độ blocking, quá hạn sẽ dừng planning và báo người dùng).')
    .volatile(),
  planCriticTimeoutMs: z.natural().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS)
    .description('Khoá cũ (tương thích 0.6.0) của advisorTimeoutMs.')
    .volatile(),
  planningResearchTimeoutMs: z.natural().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS)
    .default(DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS)
    .description('Thời gian chờ tối đa (ms) cho mỗi subagent khảo sát trong mission_planning_research (60.000–7.200.000 ms; mặc định 300.000 = 5 phút).')
    .volatile(),
  activationWaitTimeoutMs: z.natural().min(MIN_ACTIVATION_WAIT_TIMEOUT_MS).max(MAX_ACTIVATION_WAIT_TIMEOUT_MS)
    .default(DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS)
    .description('Thời gian chờ tối đa (ms) khi hàng đợi pool subagent đầy (backpressure, 10.000–600.000 ms; mặc định 120.000 = 2 phút).')
    .volatile(),
  stallThresholdIdleMs: z.natural().min(MIN_STALL_THRESHOLD_IDLE_MS).max(MAX_STALL_THRESHOLD_MS)
    .default(DEFAULT_STALL_THRESHOLD_IDLE_MS)
    .description('Ngưỡng idle (ms) không có stream trước khi Stall Watchdog gắn nhãn stalled (30.000–3.600.000; mặc định 180.000).')
    .volatile(),
  stallThresholdShellMs: z.natural().min(MIN_STALL_THRESHOLD_SHELL_MS).max(MAX_STALL_THRESHOLD_MS)
    .default(DEFAULT_STALL_THRESHOLD_SHELL_MS)
    .description('Ngưỡng chờ lệnh shell (ms) trước khi Stall Watchdog gắn nhãn stalled (60.000–3.600.000; mặc định 360.000).')
    .volatile(),
  stallThresholdToolMs: z.natural().min(MIN_STALL_THRESHOLD_TOOL_MS).max(MAX_STALL_THRESHOLD_MS)
    .default(DEFAULT_STALL_THRESHOLD_TOOL_MS)
    .description('Ngưỡng chờ lời gọi công cụ non-shell (ms) trước khi Stall Watchdog gắn nhãn stalled (30.000–3.600.000; mặc định 120.000).')
    .volatile(),
  stallRepeatErrorStreak: z.natural().min(MIN_STALL_REPEAT_ERROR_STREAK).max(MAX_STALL_REPEAT_ERROR_STREAK)
    .default(DEFAULT_STALL_REPEAT_ERROR_STREAK)
    .description('Số lần lặp lỗi công cụ liên tiếp tối đa trước khi gắn nhãn stalled (2–20; mặc định 5).')
    .volatile(),
  transientMaxRetries: z.natural().min(MIN_TRANSIENT_MAX_RETRIES).max(MAX_TRANSIENT_MAX_RETRIES)
    .default(DEFAULT_TRANSIENT_MAX_RETRIES)
    .description('Số lần tự thử lại tối đa khi gặp lỗi mạng/upstream tạm thời (0–5; mặc định 2).')
    .volatile(),
  maxMissionTasks: z.natural().min(MIN_MISSION_TASKS).max(MAX_MISSION_TASKS_CEILING)
    .default(DEFAULT_MAX_MISSION_TASKS)
    .description('Số task đề xuất tối đa trong một lần mission_propose_plan (1–64; mặc định 16).')
    .volatile(),
  maxMilestones: z.natural().min(MIN_MILESTONES).max(MAX_MILESTONES_CEILING)
    .default(DEFAULT_MAX_MILESTONES)
    .description('Số milestone tối đa trong một Mission (1–64; mặc định 32).')
    .volatile(),
  maxAssertions: z.natural().min(MIN_ASSERTIONS).max(MAX_ASSERTIONS_CEILING)
    .default(DEFAULT_MAX_ASSERTIONS)
    .description('Số assertion kiểm định tối đa trong Validation Contract (1–512; mặc định 256).')
    .volatile(),
  planQualityMinDescStandard: z.natural().min(MIN_PLAN_QUALITY_DESC).max(MAX_PLAN_QUALITY_DESC)
    .default(DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD)
    .description('Độ dài mô tả task worktree tối thiểu (ký tự) ở chế độ auto multi-worktree (0–500; mặc định 80; 0 để tắt kiểm tra).')
    .volatile(),
  planQualityMinDescDeep: z.natural().min(MIN_PLAN_QUALITY_DESC).max(MAX_PLAN_QUALITY_DESC)
    .default(DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP)
    .description('Độ dài mô tả task worktree tối thiểu (ký tự) ở chế độ deep planning (0–500; mặc định 120; 0 để tắt kiểm tra).')
    .volatile(),
  maxResearchAgents: z.natural().min(MIN_RESEARCH_AGENTS).max(MAX_RESEARCH_AGENTS_CEILING)
    .default(DEFAULT_MAX_RESEARCH_AGENTS)
    .description('Số subagent khảo sát tối đa trong một lần mission_planning_research (1–3; mặc định 3).')
    .volatile(),
  maxResearchSummaryChars: z.natural().min(MIN_CAPABILITY_CHARS).max(MAX_CAPABILITY_CHARS)
    .default(DEFAULT_MAX_RESEARCH_SUMMARY_CHARS)
    .description('Giới hạn tóm tắt inline (ký tự) cho mỗi báo cáo planning research (1.000–24.000; mặc định 6.000).')
    .volatile(),
  maxPersonaChars: z.natural().min(MIN_CAPABILITY_CHARS).max(MAX_CAPABILITY_CHARS)
    .default(DEFAULT_MAX_PERSONA_CHARS)
    .description('Giới hạn dung lượng (ký tự) khi chèn Agency persona vào prompt Worker (1.000–24.000; mặc định 6.000).')
    .volatile(),
  maxSkillChars: z.natural().min(MIN_CAPABILITY_CHARS).max(MAX_CAPABILITY_CHARS)
    .default(DEFAULT_MAX_SKILL_CHARS)
    .description('Giới hạn dung lượng (ký tự) cho mỗi Skill khi nạp vào prompt Worker (1.000–24.000; mặc định 6.000).')
    .volatile(),
  maxDispatchPromptChars: z.natural().min(MIN_DISPATCH_PROMPT_CHARS).max(MAX_DISPATCH_PROMPT_CHARS_CEILING)
    .default(DEFAULT_MAX_DISPATCH_PROMPT_CHARS)
    .description('Giới hạn tổng độ dài prompt subagent (ký tự) cho Worker/Validator/Critic (16.000–200.000; mặc định 64.000).')
    .volatile(),
  maxWarmRetryContextChars: z.natural().min(MIN_WARM_RETRY_CONTEXT_CHARS).max(MAX_WARM_RETRY_CONTEXT_CHARS_CEILING)
    .default(DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS)
    .description('Giới hạn ngữ cảnh Warm Retry (ký tự) khi khôi phục worktree cũ cho Worker chạy lại (1.000–32.000; mặc định 8.000).')
    .volatile(),
  missionGoalMaxRounds: z.natural().min(MIN_MISSION_GOAL_ROUNDS).max(MAX_MISSION_GOAL_ROUNDS_CEILING)
    .default(DEFAULT_MISSION_GOAL_MAX_ROUNDS)
    .description('Số lượt maxGoalRounds gán cho thanh Goal UI của Mission (5–200; mặc định 48).')
    .volatile(),
  gateCommands: z.union([z.array(z.string()), z.array(gateCommandEntry)])
    .default([])
    .description('Danh sách lệnh Host Pre-Validation Gate chạy trước Validator (để trống [] để tự phát hiện từ workspace, hoặc nhập chuỗi lệnh như "npm test").')
    .volatile(),
})

const ADVANCED_INT_SPECS = Object.freeze([
  ['planningResearchTimeoutMs', DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS],
  ['activationWaitTimeoutMs', DEFAULT_ACTIVATION_WAIT_TIMEOUT_MS, MIN_ACTIVATION_WAIT_TIMEOUT_MS, MAX_ACTIVATION_WAIT_TIMEOUT_MS],
  ['stallThresholdIdleMs', DEFAULT_STALL_THRESHOLD_IDLE_MS, MIN_STALL_THRESHOLD_IDLE_MS, MAX_STALL_THRESHOLD_MS],
  ['stallThresholdShellMs', DEFAULT_STALL_THRESHOLD_SHELL_MS, MIN_STALL_THRESHOLD_SHELL_MS, MAX_STALL_THRESHOLD_MS],
  ['stallThresholdToolMs', DEFAULT_STALL_THRESHOLD_TOOL_MS, MIN_STALL_THRESHOLD_TOOL_MS, MAX_STALL_THRESHOLD_MS],
  ['stallRepeatErrorStreak', DEFAULT_STALL_REPEAT_ERROR_STREAK, MIN_STALL_REPEAT_ERROR_STREAK, MAX_STALL_REPEAT_ERROR_STREAK],
  ['transientMaxRetries', DEFAULT_TRANSIENT_MAX_RETRIES, MIN_TRANSIENT_MAX_RETRIES, MAX_TRANSIENT_MAX_RETRIES],
  ['maxMissionTasks', DEFAULT_MAX_MISSION_TASKS, MIN_MISSION_TASKS, MAX_MISSION_TASKS_CEILING],
  ['maxMilestones', DEFAULT_MAX_MILESTONES, MIN_MILESTONES, MAX_MILESTONES_CEILING],
  ['maxAssertions', DEFAULT_MAX_ASSERTIONS, MIN_ASSERTIONS, MAX_ASSERTIONS_CEILING],
  ['planQualityMinDescStandard', DEFAULT_PLAN_QUALITY_MIN_DESC_STANDARD, MIN_PLAN_QUALITY_DESC, MAX_PLAN_QUALITY_DESC],
  ['planQualityMinDescDeep', DEFAULT_PLAN_QUALITY_MIN_DESC_DEEP, MIN_PLAN_QUALITY_DESC, MAX_PLAN_QUALITY_DESC],
  ['maxResearchAgents', DEFAULT_MAX_RESEARCH_AGENTS, MIN_RESEARCH_AGENTS, MAX_RESEARCH_AGENTS_CEILING],
  ['maxResearchSummaryChars', DEFAULT_MAX_RESEARCH_SUMMARY_CHARS, MIN_CAPABILITY_CHARS, MAX_CAPABILITY_CHARS],
  ['maxPersonaChars', DEFAULT_MAX_PERSONA_CHARS, MIN_CAPABILITY_CHARS, MAX_CAPABILITY_CHARS],
  ['maxSkillChars', DEFAULT_MAX_SKILL_CHARS, MIN_CAPABILITY_CHARS, MAX_CAPABILITY_CHARS],
  ['maxDispatchPromptChars', DEFAULT_MAX_DISPATCH_PROMPT_CHARS, MIN_DISPATCH_PROMPT_CHARS, MAX_DISPATCH_PROMPT_CHARS_CEILING],
  ['maxWarmRetryContextChars', DEFAULT_MAX_WARM_RETRY_CONTEXT_CHARS, MIN_WARM_RETRY_CONTEXT_CHARS, MAX_WARM_RETRY_CONTEXT_CHARS_CEILING],
  ['missionGoalMaxRounds', DEFAULT_MISSION_GOAL_MAX_ROUNDS, MIN_MISSION_GOAL_ROUNDS, MAX_MISSION_GOAL_ROUNDS_CEILING],
])

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new Error(`${label} must be an object`)
  return value
}

function fields(value, keys, label) {
  object(value, label)
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`${label} contains an unknown field`)
}

function identifier(value, label) {
  if (typeof value !== 'string' || !EXACT_ID.test(value)) {
    throw new Error(`${label} must be a nonempty exact ID without surrounding whitespace or control characters`)
  }
  return value
}

// Volatile unwrap lives in `host-adapter.js` (ADR-0009 single-owner seam);
// `models.js` readers delegate to it so there is exactly ONE unwrap path.
import { unwrapVolatileValue } from './host-adapter.js'
function unwrap(value) {
  return unwrapVolatileValue(value)
}

function readIntegerRange(raw, fallback, min, max, label) {
  const n = raw === undefined ? fallback : raw
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`)
  }
  return n
}

function readTimeoutMs(raw, fallback, label) {
  const n = raw === undefined ? fallback : raw
  if (!Number.isSafeInteger(n) || (n !== 0 && (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS))) {
    throw new Error(`${label} must be 0 or an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`)
  }
  return n
}

function readReviewTimeoutMs(raw) {
  const n = raw === undefined ? DEFAULT_REVIEW_TIMEOUT_MS : raw
  if (!Number.isSafeInteger(n) || (n !== 0 && (n < MIN_REVIEW_TIMEOUT_MS || n > MAX_REVIEW_TIMEOUT_MS))) {
    throw new Error(`reviewTimeoutMs must be 0 or an integer from ${MIN_REVIEW_TIMEOUT_MS} to ${MAX_REVIEW_TIMEOUT_MS}`)
  }
  return n
}

function readBoolean(raw, fallback, label) {
  const b = raw === undefined ? fallback : raw
  if (typeof b !== 'boolean') {
    throw new Error(`${label} must be a boolean`)
  }
  return b
}

function readRoute(value, label, partial = false) {
  fields(value, ROUTE_FIELDS, label)
  const route = {}
  for (const key of ROUTE_FIELDS) {
    if (Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null && value[key] !== '') {
      route[key] = identifier(value[key], `${label}.${key}`)
    }
  }
  if (!partial && (!route.provider || !route.model)) throw new Error(`${label} requires both provider and model`)
  return route
}

function readPoolWeight(raw, label) {
  const value = raw === undefined ? 1 : raw
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_POOL_WEIGHT) {
    throw new Error(`${label} must be an integer from 0 to ${MAX_POOL_WEIGHT}`)
  }
  return value
}

function readPoolTier(value, label) {
  fields(value, POOL_TIER_FIELDS, label)
  const route = {}
  for (const key of ROUTE_FIELDS) {
    if (Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null && value[key] !== '') {
      route[key] = identifier(value[key], `${label}.${key}`)
    }
  }
  if (!route.provider || !route.model) throw new Error(`${label} requires both provider and model`)
  return { ...route, weight: readPoolWeight(value.weight, `${label}.weight`) }
}

/** Validate and normalize the prioritized Worker Pool (array order = priority). */
export function readWorkerPool(raw, label = 'workerPool') {
  const value = unwrap(raw)
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of model tiers`)
  if (value.length > MAX_POOL_TIERS) {
    throw new Error(`${label} supports at most ${MAX_POOL_TIERS} tiers`)
  }
  return value.map((tier, index) => readPoolTier(tier, `${label}[${index}]`))
}

function readPoolMode(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null) return 'weighted'
  if (typeof value !== 'string' || !POOL_MODES.includes(value)) {
    throw new Error(`workerPoolMode must be one of: ${POOL_MODES.join(', ')}`)
  }
  return value
}

function readValidatorMode(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_VALIDATOR_MODE
  if (typeof value !== 'string' || !VALIDATOR_MODES.includes(value)) {
    throw new Error(`validatorMode must be one of: ${VALIDATOR_MODES.join(', ')}`)
  }
  return value
}

function readValidationBudgetScope(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_VALIDATION_BUDGET_SCOPE
  if (typeof value !== 'string' || !VALIDATION_BUDGET_SCOPES.includes(value)) {
    throw new Error(`validationBudgetScope must be one of: ${VALIDATION_BUDGET_SCOPES.join(', ')}`)
  }
  return value
}

function readToolIsolation(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_TOOL_ISOLATION
  if (typeof value !== 'string' || !TOOL_ISOLATION_MODES.includes(value)) {
    throw new Error(`toolIsolation must be one of: ${TOOL_ISOLATION_MODES.join(', ')}`)
  }
  return value
}

function readCapabilityCurator(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_CAPABILITY_CURATOR
  if (typeof value !== 'string' || !CAPABILITY_CURATOR_MODES.includes(value)) {
    throw new Error(`capabilityCurator must be one of: ${CAPABILITY_CURATOR_MODES.join(', ')}`)
  }
  return value
}

function readRepoMirrorMode(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_REPO_MIRROR_MODE
  if (typeof value !== 'string' || !REPO_MIRROR_MODES.includes(value)) {
    throw new Error(`repoMirrorMode must be one of: ${REPO_MIRROR_MODES.join(', ')}`)
  }
  return value
}

function readFsInspectFallback(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_FS_INSPECT_FALLBACK
  if (typeof value !== 'string' || !FS_INSPECT_FALLBACK_MODES.includes(value)) {
    throw new Error(`fsInspectFallback must be one of: ${FS_INSPECT_FALLBACK_MODES.join(', ')}`)
  }
  return value
}

function readPlanningDepth(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_PLANNING_DEPTH
  if (typeof value !== 'string' || !PLANNING_DEPTH_MODES.includes(value)) {
    throw new Error(`planningDepth must be one of: ${PLANNING_DEPTH_MODES.join(', ')}`)
  }
  return value
}

export function readWorkerSoftWrapUpLeadMs(raw, label = 'workerSoftWrapUpLeadMs') {
  const n = unwrap(raw) === undefined ? DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS : unwrap(raw)
  if (
    !Number.isSafeInteger(n)
    || (n !== 0 && (n < MIN_WORKER_SOFT_WRAP_UP_LEAD_MS || n > MAX_WORKER_SOFT_WRAP_UP_LEAD_MS))
  ) {
    throw new Error(
      `${label} must be 0 or an integer from ${MIN_WORKER_SOFT_WRAP_UP_LEAD_MS} to ${MAX_WORKER_SOFT_WRAP_UP_LEAD_MS}`,
    )
  }
  return n
}

export function sanitizeWorkerSoftWrapUpLeadMs(raw, fallback = DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS) {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return fallback
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  const rounded = Math.round(n)
  if (rounded === 0) return 0
  if (rounded < MIN_WORKER_SOFT_WRAP_UP_LEAD_MS) return MIN_WORKER_SOFT_WRAP_UP_LEAD_MS
  if (rounded > MAX_WORKER_SOFT_WRAP_UP_LEAD_MS) return MAX_WORKER_SOFT_WRAP_UP_LEAD_MS
  return rounded
}

/**
 * Compute Worker soft wrap-up delay (ms after turn start) from `workerTimeoutMs`
 * and `workerSoftWrapUpLeadMs`. Returns `null` when timeout is disabled (`<= 0`)
 * or when `workerSoftWrapUpLeadMs === 0` (explicitly disabled per ADR-0014 §1).
 * Applies `min(floor(timeoutMs * 0.8), timeoutMs - safeLeadMs)` when `timeoutMs >= 300_000`
 * and `safeLeadMs > 0`, falling back to `Math.floor(timeoutMs * 0.8)` otherwise.
 */
export function computeWorkerSoftWrapUpAtMs(timeoutMs, leadMs = DEFAULT_WORKER_SOFT_WRAP_UP_LEAD_MS) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null
  const safeLeadMs = sanitizeWorkerSoftWrapUpLeadMs(leadMs)
  if (safeLeadMs === 0) return null
  const pctAtMs = Math.floor(timeoutMs * 0.8)
  if (pctAtMs <= 0) return null
  if (timeoutMs >= 300_000 && safeLeadMs > 0) {
    const leadAtMs = timeoutMs - safeLeadMs
    if (leadAtMs > 0 && leadAtMs < timeoutMs) {
      return Math.min(pctAtMs, leadAtMs)
    }
  }
  return pctAtMs
}

export function readAdvisorMode(raw, label = 'advisorMode') {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '') return DEFAULT_ADVISOR_MODE
  if (typeof value !== 'string' || !PLAN_CRITIC_MODE_SET.has(value)) {
    throw new Error(`${label} must be one of: ${ADVISOR_MODES.join(', ')}`)
  }
  return value
}

export function readPlanCriticMode(raw) {
  return readAdvisorMode(raw, 'planCriticMode')
}

export function readAdvisorLenses(raw, label = 'advisorLenses') {
  const value = unwrap(raw)
  if (value === undefined || value === null || value === '' || value === DEFAULT_ADVISOR_LENSES) {
    return DEFAULT_ADVISOR_LENSES
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be "auto" or an array of lens names (${ADVISOR_LENSES.join(', ')})`)
  }
  const seen = new Set()
  const out = []
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'string') {
      throw new Error(`${label}[${i}] must be a lens string`)
    }
    const rawKey = item.trim().toLowerCase()
    if (!rawKey) continue
    const canonical = ADVISOR_LENS_ALIASES[rawKey] ?? null
    if (!canonical || !ADVISOR_LENS_SET.has(canonical)) {
      throw new Error(`${label}[${i}] ("${item}") must be one of: ${ADVISOR_LENSES.join(', ')}`)
    }
    if (seen.has(canonical)) continue
    seen.add(canonical)
    out.push(canonical)
  }
  return out
}

const GATE_COMMAND_FIELDS = ['command', 'cmd', 'label', 'name', 'timeoutMs', 'cwd', 'required']
const GATE_COMMAND_CONTROL_RE = /[\0\r\n]/u

function parseSingleGateCommand(item, label) {
  if (typeof item === 'string') {
    const command = item.trim()
    if (!command || GATE_COMMAND_CONTROL_RE.test(command) || command.length > MAX_GATE_COMMAND_CHARS) {
      throw new Error(`${label} must be a non-empty single-line shell command (<= ${MAX_GATE_COMMAND_CHARS} chars)`)
    }
    return { kind: 'string', command, cwd: null, entry: command }
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)
      || ![null, Object.prototype].includes(Object.getPrototypeOf(item))) {
    throw new Error(`${label} must be a non-empty command string or object`)
  }
  fields(item, GATE_COMMAND_FIELDS, label)
  const rawCommand = item.command !== undefined ? item.command : item.cmd
  if (typeof rawCommand !== 'string') {
    throw new Error(`${label}.command must be a non-empty string`)
  }
  const command = rawCommand.trim()
  if (!command || GATE_COMMAND_CONTROL_RE.test(command) || command.length > MAX_GATE_COMMAND_CHARS) {
    throw new Error(`${label}.command must be a non-empty single-line shell command (<= ${MAX_GATE_COMMAND_CHARS} chars)`)
  }
  const clean = { command }
  const rawLabel = item.label !== undefined ? item.label : item.name
  if (rawLabel !== undefined && rawLabel !== null && rawLabel !== '') {
    if (typeof rawLabel !== 'string' || GATE_COMMAND_CONTROL_RE.test(rawLabel) || rawLabel.trim().length > 120) {
      throw new Error(`${label}.label must be a single-line string (<= 120 chars)`)
    }
    clean.label = rawLabel.trim()
  }
  if (item.timeoutMs !== undefined) {
    clean.timeoutMs = readIntegerRange(
      item.timeoutMs,
      DEFAULT_GATE_COMMAND_TIMEOUT_MS,
      MIN_GATE_COMMAND_TIMEOUT_MS,
      MAX_GATE_COMMAND_TIMEOUT_MS,
      `${label}.timeoutMs`,
    )
  }
  let cwd = null
  if (item.cwd !== undefined && item.cwd !== null && item.cwd !== '') {
    if (typeof item.cwd !== 'string' || GATE_COMMAND_CONTROL_RE.test(item.cwd)) {
      throw new Error(`${label}.cwd must be a valid path string`)
    }
    cwd = item.cwd.trim()
    if (cwd) clean.cwd = cwd
  }
  if (item.required !== undefined) {
    if (typeof item.required !== 'boolean') {
      throw new Error(`${label}.required must be a boolean`)
    }
    clean.required = item.required
  }
  return { kind: 'object', command, cwd: cwd || null, entry: clean }
}

/** Validate `gateCommands` preserving string entries or structured objects cleanly. */
export function readGateCommands(raw, label = 'gateCommands') {
  const value = unwrap(raw)
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of command strings or command objects`)
  }
  if (value.length > MAX_GATE_COMMANDS) {
    throw new Error(`${label} supports at most ${MAX_GATE_COMMANDS} commands`)
  }
  const seen = new Set()
  const out = []
  for (let i = 0; i < value.length; i++) {
    const parsed = parseSingleGateCommand(value[i], `${label}[${i}]`)
    const dedupKey = `${parsed.command}\0${parsed.cwd ?? ''}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    out.push(parsed.entry)
  }
  return out
}

/**
 * Normalize `gateCommands` into uniform executable entries for the Wave 2
 * Host Pre-Validation Gate.
 */
export function normalizeGateCommands(raw, label = 'gateCommands') {
  return readGateCommands(raw, label).map(item => {
    if (typeof item === 'string') {
      return {
        command: item,
        label: item,
        timeoutMs: DEFAULT_GATE_COMMAND_TIMEOUT_MS,
        cwd: null,
        required: true,
      }
    }
    return {
      command: item.command,
      label: item.label || item.command,
      timeoutMs: item.timeoutMs ?? DEFAULT_GATE_COMMAND_TIMEOUT_MS,
      cwd: item.cwd ?? null,
      required: item.required ?? true,
    }
  })
}

/** Effective blocking rounds: only `blocking` mode uses maxAdvisorRounds / maxPlanCriticRounds
 * (default 2; explicit 0 disables blocking Advisor); advisory/on_demand ignore it. */
export function effectiveBlockingAdvisorRounds({
  advisorMode,
  maxAdvisorRounds,
  planCriticMode,
  maxPlanCriticRounds,
} = {}) {
  const mode = advisorMode ?? planCriticMode
  if (mode !== 'blocking') return 0
  const raw = Number.isInteger(maxAdvisorRounds)
    ? maxAdvisorRounds
    : (Number.isInteger(maxPlanCriticRounds) ? maxPlanCriticRounds : DEFAULT_MAX_ADVISOR_ROUNDS)
  return raw >= 0 ? raw : DEFAULT_MAX_ADVISOR_ROUNDS
}

export function effectiveBlockingCriticRounds({ planCriticMode, maxPlanCriticRounds } = {}) {
  return effectiveBlockingAdvisorRounds({ planCriticMode, maxPlanCriticRounds })
}

export function computePlanningBudgetMs(cfg, { deepPlanning = false } = {}) {
  const researchMs = Number.isSafeInteger(cfg?.planningResearchTimeoutMs) && cfg.planningResearchTimeoutMs > 0
    ? cfg.planningResearchTimeoutMs
    : DEFAULT_PLANNING_RESEARCH_TIMEOUT_MS
  if (!deepPlanning) return researchMs
  const rawMode = cfg?.advisorMode ?? cfg?.planCriticMode
  const mode = typeof rawMode === 'string' && PLAN_CRITIC_MODE_SET.has(rawMode)
    ? rawMode
    : DEFAULT_ADVISOR_MODE
  if (mode !== 'blocking') return researchMs
  const rawTimeout = cfg?.advisorTimeoutMs ?? cfg?.planCriticTimeoutMs
  const advisorMs = Number.isSafeInteger(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : DEFAULT_ADVISOR_TIMEOUT_MS
  const rounds = effectiveBlockingAdvisorRounds({
    advisorMode: mode,
    maxAdvisorRounds: cfg?.maxAdvisorRounds,
    maxPlanCriticRounds: cfg?.maxPlanCriticRounds,
  })
  return researchMs + advisorMs * rounds
}

export function readPlanningMcpGroups(raw) {
  const value = unwrap(raw)
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new Error('planningMcpGroups must be an array of group strings')
  }
  const seen = new Set()
  const out = []
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'string') {
      throw new Error(`planningMcpGroups[${i}] must be a non-empty group string`)
    }
    const normalized = item.trim().toLowerCase()
    if (!normalized) continue
    if (!PLANNING_MCP_GROUP_RE.test(normalized)) {
      throw new Error(`planningMcpGroups[${i}] ("${item}") has invalid group identifier`)
    }
    if (DISALLOWED_PLANNING_MCP_GROUPS.has(normalized)) {
      throw new Error(`planningMcpGroups[${i}] ("${normalized}") is blocked by Hard-Denylist or sensitive group policy`)
    }
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
    if (out.length > MAX_PLANNING_MCP_GROUPS) {
      throw new Error(`planningMcpGroups supports at most ${MAX_PLANNING_MCP_GROUPS} groups`)
    }
  }
  return out
}

function isFullConfigSnapshotShape(config) {
  return Object.keys(config).length >= CONFIG_FIELDS.length - 5
}

function resolveCanonicalOrLegacyPair(config, canonicalKey, legacyKey, defaultValue, readPairFn) {
  const rawCanonical = config[canonicalKey]
  const rawLegacy = config[legacyKey]
  const canonicalIsVolatile = typeof rawCanonical?.get === 'function'
  const canUnwrapped = unwrap(rawCanonical)
  const legUnwrapped = unwrap(rawLegacy)
  const hasCanonical = canUnwrapped !== undefined && canUnwrapped !== null && canUnwrapped !== ''
  const hasLegacy = legUnwrapped !== undefined && legUnwrapped !== null && legUnwrapped !== ''

  const legVal = hasLegacy ? readPairFn(legUnwrapped, legacyKey) : undefined
  const canVal = hasCanonical ? readPairFn(canUnwrapped, canonicalKey) : undefined

  if (!hasCanonical) return hasLegacy ? legVal : defaultValue
  if (!hasLegacy) return canVal

  // When loaded via Schemastery `Config(...)` or `readHostConfigSnapshot(...)`,
  // canonical fields receive Schemastery defaults even if the YAML only set legacy keys.
  // If canonical is still at default and legacy specifies a non-default override, honor legacy.
  if (!canonicalIsVolatile && !isFullConfigSnapshotShape(config)) {
    return canVal
  }
  if (canVal !== defaultValue) return canVal
  if (legVal !== defaultValue) return legVal
  return canVal
}

/** Snapshot the live form, including unfinished routes, for read-only display. */
export function inspectConfig(config = {}) {
  fields(config, INSPECT_ALLOWED_FIELDS, 'Mission configuration')
  const result = {}
  for (const name of ROLES) {
    const value = unwrap(config[name])
    result[name] = readRoute(value === undefined ? {} : value, name, true)
  }
  for (const name of ['scrutinyValidator', 'userTestingValidator']) {
    const value = unwrap(config[name])
    result[name] = readRoute(value === undefined || value === null ? {} : value, name, true)
  }
  const rawAdvisorRoute = unwrap(config.advisor)
  const rawCriticRoute = unwrap(config.planCritic)
  const advisorCandidate = readRoute(rawAdvisorRoute === undefined || rawAdvisorRoute === null ? {} : rawAdvisorRoute, 'advisor', true)
  const criticCandidate = readRoute(rawCriticRoute === undefined || rawCriticRoute === null ? {} : rawCriticRoute, 'planCritic', true)
  const effectiveAdvisorRoute = Object.keys(advisorCandidate).length > 0
    ? advisorCandidate
    : (Object.keys(criticCandidate).length > 0 ? criticCandidate : {})
  result.advisor = { ...effectiveAdvisorRoute }
  result.planCritic = { ...effectiveAdvisorRoute }

  const validatorMode = readValidatorMode(config.validatorMode)
  const workerPool = readWorkerPool(config.workerPool)
  const workerPoolMode = readPoolMode(config.workerPoolMode)
  const maxWorkers = readIntegerRange(unwrap(config.maxWorkers), DEFAULT_WORKERS, 1, 8, 'maxWorkers')
  const workerTimeoutMs = readTimeoutMs(unwrap(config.workerTimeoutMs), DEFAULT_WORKER_TIMEOUT_MS, 'workerTimeoutMs')
  const workerSoftWrapUpLeadMs = readWorkerSoftWrapUpLeadMs(config.workerSoftWrapUpLeadMs)
  const validatorTimeoutMs = readTimeoutMs(unwrap(config.validatorTimeoutMs), DEFAULT_VALIDATOR_TIMEOUT_MS, 'validatorTimeoutMs')
  const reviewTimeoutMs = readReviewTimeoutMs(unwrap(config.reviewTimeoutMs))
  const disposeGraceMs = readIntegerRange(
    unwrap(config.disposeGraceMs),
    DEFAULT_DISPOSE_GRACE_MS,
    MIN_DISPOSE_GRACE_MS,
    MAX_DISPOSE_GRACE_MS,
    'disposeGraceMs',
  )
  const autoEnableTeams = readBoolean(unwrap(config.autoEnableTeams), DEFAULT_AUTO_ENABLE_TEAMS, 'autoEnableTeams')
  const stateTtlDays = readIntegerRange(unwrap(config.stateTtlDays), DEFAULT_STATE_TTL_DAYS, 0, MAX_STATE_TTL_DAYS, 'stateTtlDays')
  const maxValidationRounds = readIntegerRange(
    unwrap(config.maxValidationRounds),
    DEFAULT_MAX_VALIDATION_ROUNDS,
    MIN_VALIDATION_ROUNDS,
    MAX_VALIDATION_ROUNDS,
    'maxValidationRounds',
  )
  const validationBudgetScope = readValidationBudgetScope(unwrap(config.validationBudgetScope))
  const enforceSessionModelPolicy = readBoolean(
    unwrap(config.enforceSessionModelPolicy),
    DEFAULT_ENFORCE_SESSION_MODEL_POLICY,
    'enforceSessionModelPolicy',
  )
  const toolIsolation = readToolIsolation(config.toolIsolation)
  const leadAutoApproveSensitive = readBoolean(
    unwrap(config.leadAutoApproveSensitive),
    DEFAULT_LEAD_AUTO_APPROVE_SENSITIVE,
    'leadAutoApproveSensitive',
  )
  const capabilityCurator = readCapabilityCurator(config.capabilityCurator)
  const repoMirrorMode = readRepoMirrorMode(config.repoMirrorMode)
  const repoMirrorMaxKeep = readIntegerRange(
    unwrap(config.repoMirrorMaxKeep),
    DEFAULT_REPO_MIRROR_MAX_KEEP,
    MIN_REPO_MIRROR_MAX_KEEP,
    MAX_REPO_MIRROR_MAX_KEEP,
    'repoMirrorMaxKeep',
  )
  const fsInspectFallback = readFsInspectFallback(config.fsInspectFallback)
  const planningDepth = readPlanningDepth(config.planningDepth)
  const advisorMode = resolveCanonicalOrLegacyPair(
    config,
    'advisorMode',
    'planCriticMode',
    DEFAULT_ADVISOR_MODE,
    readAdvisorMode,
  )
  const planCriticMode = advisorMode
  const maxAdvisorRounds = resolveCanonicalOrLegacyPair(
    config,
    'maxAdvisorRounds',
    'maxPlanCriticRounds',
    DEFAULT_MAX_ADVISOR_ROUNDS,
    (v, lbl) => readIntegerRange(v, DEFAULT_MAX_ADVISOR_ROUNDS, MIN_ADVISOR_ROUNDS, MAX_ADVISOR_ROUNDS, lbl),
  )
  const maxPlanCriticRounds = maxAdvisorRounds
  const advisorLenses = readAdvisorLenses(config.advisorLenses)
  const advisorTimeoutMs = resolveCanonicalOrLegacyPair(
    config,
    'advisorTimeoutMs',
    'planCriticTimeoutMs',
    DEFAULT_ADVISOR_TIMEOUT_MS,
    (v, lbl) => readIntegerRange(v, DEFAULT_ADVISOR_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, lbl),
  )
  const planCriticTimeoutMs = advisorTimeoutMs
  const planningMcpGroups = readPlanningMcpGroups(config.planningMcpGroups)
  const stallAutoAbortMs = readTimeoutMs(unwrap(config.stallAutoAbortMs), DEFAULT_STALL_AUTO_ABORT_MS, 'stallAutoAbortMs')
  const rawGateCamel = unwrap(config.gateCommands)
  const rawGateSnake = unwrap(config.gate_commands)
  const camelVolatile = typeof config.gateCommands?.get === 'function'
  const parsedGateSnake = rawGateSnake !== undefined ? readGateCommands(rawGateSnake, 'gate_commands') : undefined
  const parsedGateCamel = rawGateCamel !== undefined ? readGateCommands(rawGateCamel, 'gateCommands') : []
  const gateCommands = rawGateSnake === undefined
    ? parsedGateCamel
    : ((!camelVolatile && !isFullConfigSnapshotShape(config) && rawGateCamel !== undefined)
        ? parsedGateCamel
        : (parsedGateCamel.length > 0 ? parsedGateCamel : parsedGateSnake))
  const extraAdvancedInts = {}
  for (const [key, fallback, min, max] of ADVANCED_INT_SPECS) {
    extraAdvancedInts[key] = readIntegerRange(unwrap(config[key]), fallback, min, max, key)
  }
  return {
    ...result,
    workerPool,
    workerPoolMode,
    maxWorkers,
    workerTimeoutMs,
    workerSoftWrapUpLeadMs,
    validatorTimeoutMs,
    reviewTimeoutMs,
    disposeGraceMs,
    autoEnableTeams,
    stateTtlDays,
    validatorMode,
    maxValidationRounds,
    validationBudgetScope,
    enforceSessionModelPolicy,
    toolIsolation,
    leadAutoApproveSensitive,
    capabilityCurator,
    repoMirrorMode,
    repoMirrorMaxKeep,
    fsInspectFallback,
    planningDepth,
    advisorMode,
    planCriticMode,
    maxAdvisorRounds,
    maxPlanCriticRounds,
    advisorLenses,
    planningMcpGroups,
    stallAutoAbortMs,
    advisorTimeoutMs,
    planCriticTimeoutMs,
    gateCommands,
    ...extraAdvancedInts,
  }
}

/** Structural validation of Mission configuration; omitted roles inherit at runtime. */
export function normalizeConfig(config = {}) {
  const inspected = inspectConfig(config)
  const {
    lead,
    worker,
    validator,
    advisor,
    planCritic,
    scrutinyValidator,
    userTestingValidator,
    validatorMode,
    workerPool,
    workerPoolMode,
    maxWorkers,
    workerTimeoutMs,
    workerSoftWrapUpLeadMs,
    validatorTimeoutMs,
    reviewTimeoutMs,
    disposeGraceMs,
    autoEnableTeams,
    stateTtlDays,
    maxValidationRounds,
    validationBudgetScope,
    enforceSessionModelPolicy,
    toolIsolation,
    leadAutoApproveSensitive,
    capabilityCurator,
    repoMirrorMode,
    repoMirrorMaxKeep,
    fsInspectFallback,
    planningDepth,
    advisorMode,
    planCriticMode,
    maxAdvisorRounds,
    maxPlanCriticRounds,
    advisorLenses,
    planningMcpGroups,
    stallAutoAbortMs,
    advisorTimeoutMs,
    planCriticTimeoutMs,
    gateCommands,
  } = inspected
  const extraAdvancedInts = {}
  for (const [key] of ADVANCED_INT_SPECS) extraAdvancedInts[key] = inspected[key]
  const normalizedAdvisor = Object.keys(advisor).length ? readRoute(advisor, 'advisor') : undefined
  const normalizedPlanCritic = Object.keys(planCritic).length ? readRoute(planCritic, 'planCritic') : undefined
  return {
    lead: Object.keys(lead).length ? readRoute(lead, 'lead') : undefined,
    worker: Object.keys(worker).length ? readRoute(worker, 'worker') : undefined,
    validator: Object.keys(validator).length ? readRoute(validator, 'validator') : undefined,
    advisor: normalizedAdvisor,
    planCritic: normalizedPlanCritic,
    scrutinyValidator: Object.keys(scrutinyValidator).length ? readRoute(scrutinyValidator, 'scrutinyValidator') : undefined,
    userTestingValidator: Object.keys(userTestingValidator).length ? readRoute(userTestingValidator, 'userTestingValidator') : undefined,
    validatorMode,
    workerPool,
    workerPoolMode,
    maxWorkers,
    workerTimeoutMs,
    workerSoftWrapUpLeadMs,
    validatorTimeoutMs,
    reviewTimeoutMs,
    disposeGraceMs,
    autoEnableTeams,
    stateTtlDays,
    maxValidationRounds,
    validationBudgetScope,
    enforceSessionModelPolicy,
    toolIsolation,
    leadAutoApproveSensitive,
    capabilityCurator,
    repoMirrorMode,
    repoMirrorMaxKeep,
    fsInspectFallback,
    planningDepth,
    advisorMode,
    planCriticMode,
    maxAdvisorRounds,
    maxPlanCriticRounds,
    advisorLenses,
    planningMcpGroups,
    stallAutoAbortMs,
    advisorTimeoutMs,
    planCriticTimeoutMs,
    gateCommands,
    ...extraAdvancedInts,
  }
}

export function sameRoute(a, b) {
  return Boolean(a && b) && a.provider === b.provider && a.model === b.model
}

export function sameFullRoute(a, b) {
  return sameRoute(a, b) && (a.reasoningEffort ?? undefined) === (b.reasoningEffort ?? undefined)
}

/**
 * Read the effective route of the Lead session, preferring `agent.model.current()`
 * (which reflects pending `model/selection` events before the next turn starts)
 * and falling back to `session.requestHeader()` / `agent.options`.
 */
export function currentSessionRoute(agent) {
  if (typeof agent?.model?.current === 'function') {
    const selected = agent.model.current()
    if (selected?.provider && selected?.model) {
      return readRoute(
        { provider: selected.provider, model: selected.model, reasoningEffort: selected.reasoningEffort },
        'current session route',
      )
    }
  }
  if (typeof agent?.session?.requestHeader === 'function') {
    const header = agent.session.requestHeader()
    const source = header === undefined ? agent.options : header?.config
    if (source?.provider && source?.model) {
      return readRoute(
        { provider: source.provider, model: source.model, reasoningEffort: source.reasoningEffort },
        'current session route',
      )
    }
  }
  if (agent?.options?.provider && agent?.options?.model) {
    const { provider, model, reasoningEffort } = agent.options
    return readRoute({ provider, model, reasoningEffort }, 'current session route')
  }
  throw new Error('Không xác định được model hiện tại của phiên Lead.')
}

const SESSION_MODEL_POLICY_KEY = 'subagentModelSelectionPolicy'

/**
 * Read the profile-level `subagentModelSelection` preference that decides which
 * child routes a *new* top-level session is authorized to use. Returns `null`
 * when the Host does not expose the service.
 */
export function readSubagentModelSelectionSetting(ctx) {
  let service
  try {
    service = ctx?.get?.('subagentModelSelection')
  } catch {
    return null
  }
  if (!service) return null
  if (typeof service.current === 'function') {
    let current
    try {
      current = service.current()
    } catch {
      return null
    }
    if (current && typeof current === 'object') {
      const allowed = Array.isArray(current.allowedModels)
        ? current.allowedModels
          .filter(entry => entry && typeof entry.provider === 'string' && typeof entry.model === 'string')
          .map(entry => ({ provider: entry.provider, model: entry.model }))
        : []
      return { enabled: current.enabled === true, allowedModels: allowed }
    }
  }
  // DSH >= 0.3.0 (`subagent-model-selection-live-setting`): `allowedRoutes()`
  // returns the authorized routes array when enabled, or `undefined` when disabled.
  if (typeof service.allowedRoutes === 'function') {
    let routes
    try {
      routes = service.allowedRoutes()
    } catch {
      return null
    }
    if (routes === undefined) return { enabled: false, allowedModels: [] }
    const allowed = Array.isArray(routes)
      ? routes
        .filter(entry => entry && typeof entry.provider === 'string' && typeof entry.model === 'string')
        .map(entry => ({ provider: entry.provider, model: entry.model }))
      : []
    return { enabled: true, allowedModels: allowed }
  }
  return null
}

/** True when `route` (provider/model only) is inside a session allowlist. */
export function policyAllowsRoute(policy, route) {
  if (!Array.isArray(policy) || policy.length === 0) return false
  return policy.some(entry => sameRoute(entry, route))
}

/**
 * Actionable remediation for a route rejected by the session's
 * `subagent/model-selection-policy`: naming the exact Host setting avoids the
 * "Model ... không khả dụng" dead end with no way to fix it.
 */
export function policyRemediationHint({ allowed = [] } = {}) {
  const list = Array.isArray(allowed) && allowed.length > 0
    ? allowed.map(route => `${route.provider}/${route.model}`).join(', ')
    : '(phiên chưa ghi nhận allowlist — chỉ route của phiên Lead được phép chọn tường minh)'
  return 'Cách xử lý: mở Host subagent settings (@deepseek-ai/dsh-tool-subagent/model-selection-settings) '
    + 'và thêm route vào `allowedModels` (hoặc tắt `enforceSessionModelPolicy` trong Settings → Plugins → Mission Pilot '
    + 'để Mission dùng route do Host chỉ định). Allowlist hiện tại: ' + list + '.'
}

/**
 * Safely read the active session's `subagent/model-selection-policy` allowlist.
 * Returns a normalized non-empty array of `{ provider, model }` routes when a
 * session policy is configured, or `null` when absent/unavailable (no-op).
 */
/**
 * Read the session policy *and* whether the allowlist mechanism is available.
 * `available: false` means the Host does not expose the projection at all, so
 * nothing can be asserted; `available: true, routes: null` is DSH's real
 * "no allowlist recorded → parent route only" state.
 */
export function readSessionModelPolicyInfo(ctx, agent) {
  let raw
  let available = false
  // DSH >= 0.3.0 (`subagent-model-selection-live-setting`): subagent model
  // selection reads live Host `ctx.subagentModelSelection.allowedRoutes()`
  // rather than a per-Session projection (`subagentModelSelectionPolicy` was removed).
  try {
    const liveSvc = ctx?.get?.('subagentModelSelection')
    if (typeof liveSvc?.allowedRoutes === 'function') {
      raw = liveSvc.allowedRoutes()
      available = true
    }
  } catch {
    raw = undefined
    available = false
  }
  if (!available) {
    try {
      const projections = ctx?.get?.('sessionProjections')
      if (agent?.session && typeof projections?.stateOf === 'function') {
        raw = projections.stateOf(agent.session, SESSION_MODEL_POLICY_KEY)
        available = true
      }
    } catch {
      raw = undefined
    }
  }
  if (!available && agent?.session?.subagentModelSelectionPolicy !== undefined) {
    raw = agent.session.subagentModelSelectionPolicy
    available = true
  }
  if (!available) return { available: false, routes: null }
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.allowedModels)
      ? raw.allowedModels
      : (Array.isArray(raw?.routes) ? raw.routes : null))
  if (!list || list.length === 0) return { available: true, routes: null }
  const normalized = []
  const seen = new Set()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    if (!EXACT_ID.test(entry.provider) || !EXACT_ID.test(entry.model)) continue
    const key = JSON.stringify([entry.provider, entry.model])
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push({ provider: entry.provider, model: entry.model })
  }
  return { available: true, routes: normalized.length > 0 ? normalized : null }
}

export function readSessionModelPolicy(ctx, agent) {
  return readSessionModelPolicyInfo(ctx, agent).routes
}


/** Optional helper kept for checking generic subagent-tool policy lists when needed. */
export function assertChildRouteAllowed(policy, parent, route) {
  readRoute(route, 'child route')
  if (policy === null) {
    if (sameRoute(route, readRoute(parent, 'parent route'))) return
  } else {
    if (!Array.isArray(policy) || !policy.length) throw new Error('Mission session model allowlist unavailable or invalid')
    const seen = new Set()
    let allowed = false
    for (const entry of policy) {
      fields(entry, ['provider', 'model'], 'session model allowlist')
      const candidate = readRoute(entry, 'session model allowlist')
      const key = JSON.stringify([candidate.provider, candidate.model])
      if (seen.has(key)) continue
      seen.add(key)
      if (sameRoute(route, candidate)) allowed = true
    }
    if (allowed) return
  }
  throw new Error(`Child route ${route.provider}/${route.model} is not allowed for this session`)
}

export async function resolveRoute(ctx, route, signal) {
  signal?.throwIfAborted()
  const checked = readRoute(route, 'route')
  const llm = ctx?.get?.('llm')
  if (typeof llm?.resolveCallConfig !== 'function') {
    throw new Error('Dịch vụ kiểm tra model (llm.resolveCallConfig) không khả dụng.')
  }
  const resolved = await llm.resolveCallConfig({ ...checked }, signal)
  signal?.throwIfAborted()
  if (!resolved || !sameRoute(checked, resolved) ||
      (checked.reasoningEffort !== undefined && checked.reasoningEffort !== resolved.reasoningEffort)) {
    throw new Error(`Model ${checked.provider}/${checked.model} trả về cấu hình route/effort không nhất quán.`)
  }
  const { provider, model, reasoningEffort } = resolved
  return readRoute({ provider, model, reasoningEffort }, 'resolved route')
}

/** Validate a concrete child route against the live LLM adapter runtime. */
export async function validateLiveRoute(ctx, input, agent, signal) {
  signal?.throwIfAborted()
  currentSessionRoute(agent)
  const route = readRoute(input, 'child route')
  return resolveRoute(ctx, route, signal)
}

/**
 * Resolve effective `lead`, `worker`, and `validator` routes plus runtime settings
 * from the Host-owned Mission Pilot configuration, inheriting from the Lead route
 * when a role is left blank.
 */
export async function validateLiveConfig(ctx, config, agent, signal) {
  signal?.throwIfAborted()
  const normalizedCfg = normalizeConfig(config)
  const rawAdvisorSet = Boolean(config?.advisor && Object.keys(unwrap(config.advisor) ?? {}).length > 0)
  const rawCriticSet = Boolean(config?.planCritic && Object.keys(unwrap(config.planCritic) ?? {}).length > 0)
  const advisorRoleLabel = !rawAdvisorSet && rawCriticSet ? 'planCritic' : 'advisor'
  const advisorDisplayLabel = !rawAdvisorSet && rawCriticSet ? 'Plan Critic' : 'Advisor'
  const {
    lead: configuredLead,
    worker: configuredWorker,
    validator: configuredValidator,
    advisor: configuredAdvisor,
    planCritic: configuredPlanCritic,
    scrutinyValidator: configuredScrutiny,
    userTestingValidator: configuredUserTesting,
    validatorMode,
    workerPool: configuredPool,
    workerPoolMode,
    maxWorkers,
    workerTimeoutMs,
    workerSoftWrapUpLeadMs,
    validatorTimeoutMs,
    reviewTimeoutMs,
    disposeGraceMs,
    autoEnableTeams,
    stateTtlDays,
    maxValidationRounds,
    validationBudgetScope,
    enforceSessionModelPolicy,
    toolIsolation,
    leadAutoApproveSensitive,
    capabilityCurator,
    repoMirrorMode,
    repoMirrorMaxKeep,
    fsInspectFallback,
    planningDepth,
    advisorMode,
    planCriticMode,
    maxAdvisorRounds,
    maxPlanCriticRounds,
    advisorLenses,
    planningMcpGroups,
    stallAutoAbortMs,
    advisorTimeoutMs,
    planCriticTimeoutMs,
    gateCommands,
  } = normalizedCfg
  const extraAdvancedInts = {}
  for (const [key] of ADVANCED_INT_SPECS) extraAdvancedInts[key] = normalizedCfg[key]
  const sessionRoute = currentSessionRoute(agent)
  const policyInfo = readSessionModelPolicyInfo(ctx, agent)
  const sessionPolicy = policyInfo.routes
  // DSH only enforces `subagent/model-selection-policy` for the model-facing
  // `subagent` tool; Mission starts children through `subagents.startActivation`
  // with explicit Host-selected routes. Treating a (possibly stale) allowlist as
  // authoritative here silently disables perfectly valid Worker Pool tiers, so it
  // is advisory by default and only hard-fails when the user opts in.
  const enforcePolicy = enforceSessionModelPolicy === true
  const checkPolicy = route => {
    if (!policyInfo.available) return null
    // No allowlist recorded is a real DSH state (parent route only), not "no
    // restriction". Without this branch `enforceSessionModelPolicy: true` would
    // fail open in exactly the strictest case.
    if (sessionPolicy === null) {
      if (sameRoute(route, sessionRoute)) return null
      if (!enforcePolicy) return null
      const denied = new Error(
        `Model ${route.provider}/${route.model} khác route của phiên và phiên chưa ghi nhận allowlist model cho subagent `
        + '(DSH chỉ cho phép route của phiên khi không có allowlist). '
        + policyRemediationHint({ allowed: [] }),
      )
      denied.code = 'MODEL_SELECTION_POLICY_DENIED'
      return denied
    }
    try {
      assertChildRouteAllowed(sessionPolicy, sessionRoute, route)
      return null
    } catch (error) {
      const denied = new Error(
        `Model ${route.provider}/${route.model} nằm ngoài subagent/model-selection-policy của phiên: ${error?.message || String(error)}. `
        + policyRemediationHint({ allowed: sessionPolicy }),
        { cause: error },
      )
      denied.code = 'MODEL_SELECTION_POLICY_DENIED'
      return denied
    }
  }
  const targetLead = configuredLead ?? sessionRoute
  // Name the failing role in every preflight error: a stale route in Settings
  // otherwise surfaces as a bare adapter message and blocks the plan card with
  // no hint about which of Lead/Worker/Validator to fix.
  const resolveRole = async (roleName, route) => {
    try {
      return await resolveRoute(ctx, route, signal)
    } catch (error) {
      const detail = error?.message || String(error)
      throw new Error(`${roleName} route ${formatRoute(route)} không hợp lệ: ${detail}`, { cause: error })
    }
  }
  const lead = await resolveRole('Lead', targetLead)
  const validator = configuredValidator ? await resolveRole('Validator', configuredValidator) : { ...lead }
  // Optional independent validator overrides. Both inherit the single Validator
  // route by default, keeping one predictable "validator" route for reviewers.
  const policyWarnings = []
  const scrutinyValidator = configuredScrutiny
    ? await resolveRole('Scrutiny Validator', configuredScrutiny)
    : { ...validator }
  const userTestingValidator = configuredUserTesting
    ? await resolveRole('User Testing Validator', configuredUserTesting)
    : { ...validator }
  const activeAdvisorRoute = configuredAdvisor ?? configuredPlanCritic
  let advisorInherited = !activeAdvisorRoute
  let advisor = { ...scrutinyValidator }
  if ((advisorMode ?? planCriticMode) !== 'off' && activeAdvisorRoute) {
    try {
      advisor = await resolveRole(advisorDisplayLabel, activeAdvisorRoute)
    } catch (error) {
      advisorInherited = true
      const detail = error?.message || String(error)
      const routeLabel = routeKey(activeAdvisorRoute) || formatRoute(activeAdvisorRoute)
      const fallbackLabel = `${scrutinyValidator.provider}/${scrutinyValidator.model}`
      policyWarnings.push({
        role: advisorRoleLabel,
        route: routeLabel,
        error: `${detail} (tự động dự phòng về ${fallbackLabel})`,
        advisory: true,
      })
      ctx?.logger?.warn?.(
        `Mission: ${advisorDisplayLabel} route (${routeLabel}) không khả dụng (${detail}); tự động dự phòng về ${fallbackLabel}.`,
      )
    }
  } else {
    advisorInherited = true
  }
  const planCritic = { ...advisor }
  const planCriticInherited = advisorInherited

  const poolConfigured = configuredPool.length > 0
  let worker
  let workerPool
  let workerPoolWarnings = []

  if (!poolConfigured) {
    // Backward compatibility: one Worker route exactly as before (`worker || lead`).
    worker = configuredWorker ? await resolveRole('Worker', configuredWorker) : { ...lead }
    workerPool = [{
      ...worker,
      weight: 1,
      priority: 1,
      source: configuredWorker ? 'worker' : 'lead',
    }]
  } else {
    const enabled = configuredPool
      .map((tier, index) => ({ tier, priority: index + 1 }))
      .filter(({ tier }) => tier.weight > 0)
    if (enabled.length === 0) {
      throw new Error(
        'Worker Pool đã cấu hình nhưng tất cả các bậc đều có weight = 0 nên không có model Worker nào khả dụng. '
        + 'Hãy đặt weight ≥ 1 cho ít nhất một bậc trong Settings → Plugins → Mission Pilot (hoặc xoá toàn bộ Worker Pool để quay lại route Worker đơn).',
      )
    }

    // Preflight every enabled tier independently against both session model-selection
    // policy (when present) and live adapter resolution: one disallowed or offline
    // tier must never suppress the plan card or crash the whole mission.
    const settled = await Promise.allSettled(enabled.map(async ({ tier, priority }) => {
      signal?.throwIfAborted()
      const route = {
        provider: tier.provider,
        model: tier.model,
        ...(tier.reasoningEffort === undefined ? {} : { reasoningEffort: tier.reasoningEffort }),
      }
      const policyError = checkPolicy(route)
      if (policyError && enforcePolicy) throw policyError
      if (policyError) {
        policyWarnings.push({
          role: `workerPool#${priority}`,
          priority,
          route: routeKey(route) || formatRoute(route),
          error: policyError.message,
          advisory: true,
        })
      }
      const resolved = await resolveRoute(ctx, route, signal)
      return {
        ...resolved,
        weight: tier.weight,
        priority,
        source: 'pool',
        ...(policyError ? { policyAdvisory: policyError.message } : {}),
      }
    }))
    signal?.throwIfAborted()

    const healthy = []
    settled.forEach((result, index) => {
      const { tier, priority } = enabled[index]
      if (result.status === 'fulfilled') {
        healthy.push(result.value)
        return
      }
      const detail = result.reason?.message || String(result.reason)
      const routeLabel = routeKey(tier) || formatRoute(tier)
      workerPoolWarnings.push({
        priority,
        route: routeLabel,
        error: detail,
      })
      if (result.reason?.code === 'MODEL_SELECTION_POLICY_DENIED') {
        policyWarnings.push({
          role: `workerPool#${priority}`,
          priority,
          route: routeLabel,
          error: detail,
        })
      }
      ctx?.logger?.warn?.(
        `Mission: Worker Pool #${priority} (${routeLabel}) bị bỏ qua vì preflight lỗi: ${detail}`,
      )
    })

    if (healthy.length === 0) {
      const details = workerPoolWarnings
        .map(warning => `#${warning.priority} ${warning.route}: ${warning.error}`)
        .join('; ')
      const policyOnly = workerPoolWarnings.length > 0
        && workerPoolWarnings.every(warning => /model-selection-policy/iu.test(warning.error))
      throw new Error(
        `Không có model Worker nào trong Worker Pool khả dụng: ${details}. `
        + (policyOnly
          ? policyRemediationHint({ allowed: sessionPolicy ?? [] })
          : 'Hãy chạy /mission models hoặc sửa Worker Pool trong Settings → Plugins → Mission Pilot.'),
      )
    }

    healthy.sort((left, right) => left.priority - right.priority)
    workerPool = healthy
    const first = healthy[0]
    worker = {
      provider: first.provider,
      model: first.model,
      ...(first.reasoningEffort === undefined ? {} : { reasoningEffort: first.reasoningEffort }),
    }
  }

  if (policyInfo.available) {
    // Any effective route that differs from the session route is an explicit
    // child selection — including one inherited from a configured `lead`.
    const roleChecks = [
      ...(!poolConfigured && !sameRoute(worker, sessionRoute) ? [{ role: 'worker', route: worker }] : []),
      ...(!sameRoute(validator, sessionRoute) ? [{ role: 'validator', route: validator }] : []),
      ...(configuredScrutiny && !sameRoute(scrutinyValidator, validator)
        ? [{ role: 'scrutinyValidator', route: scrutinyValidator }]
        : []),
      ...(configuredUserTesting && !sameRoute(userTestingValidator, validator)
        ? [{ role: 'userTestingValidator', route: userTestingValidator }]
        : []),
      ...(activeAdvisorRoute && !sameRoute(advisor, scrutinyValidator)
        ? [{ role: advisorRoleLabel, route: advisor }]
        : []),
    ]
    const deniedRoles = []
    for (const entry of roleChecks) {
      const policyError = checkPolicy(entry.route)
      if (!policyError) continue
      const routeLabel = routeKey(entry.route) || formatRoute(entry.route)
      policyWarnings.push({
        role: entry.role,
        route: routeLabel,
        error: policyError.message,
        advisory: !enforcePolicy,
      })
      deniedRoles.push(`${entry.role} (${routeLabel})`)
      ctx?.logger?.warn?.(
        `Mission: vai trò ${entry.role} (${routeLabel}) nằm ngoài subagent/model-selection-policy của phiên: ${policyError.message}`,
      )
    }
    if (enforcePolicy && deniedRoles.length > 0) {
      throw new Error(
        `enforceSessionModelPolicy đang bật nhưng ${deniedRoles.length} vai trò không nằm trong allowlist của phiên: `
        + `${deniedRoles.join(', ')}. ${policyRemediationHint({ allowed: sessionPolicy ?? [] })}`,
      )
    }
  }

  const leadNeedsSwitch = Boolean(configuredLead) && !sameFullRoute(sessionRoute, lead)
  // Non-blocking independence warning: if a validator shares a primary Worker
  // route, self-review bias is possible. The mission still runs.
  const validatorRoutes = [
    { kind: 'validator', route: validator },
    { kind: 'scrutiny', route: scrutinyValidator },
    { kind: 'user_testing', route: userTestingValidator },
  ]
  const validatorIndependenceWarnings = []
  for (const entry of validatorRoutes) {
    const collision = workerPool.find(tier => sameRoute(entry.route, tier))
    if (collision) {
      validatorIndependenceWarnings.push({
        validator: entry.kind,
        model: `${collision.provider}/${collision.model}`,
        message: `Validator (${entry.kind}) đang dùng cùng model với Worker Pool (${collision.provider}/${collision.model}); nên chọn model khác để giảm thiên lệch tự đánh giá.`,
      })
    }
  }
  return {
    lead,
    worker,
    validator,
    advisor,
    planCritic,
    scrutinyValidator,
    userTestingValidator,
    validatorMode,
    validatorSameAsWorker: validatorIndependenceWarnings.length > 0,
    validatorIndependenceWarnings,
    workerPool,
    workerPoolConfigured: poolConfigured,
    workerPoolMode,
    workerPoolWarnings,
    policyWarnings,
    maxWorkers,
    workerTimeoutMs,
    workerSoftWrapUpLeadMs,
    validatorTimeoutMs,
    reviewTimeoutMs,
    disposeGraceMs,
    autoEnableTeams,
    stateTtlDays,
    maxValidationRounds,
    validationBudgetScope,
    enforceSessionModelPolicy: enforcePolicy,
    toolIsolation,
    leadAutoApproveSensitive,
    capabilityCurator,
    repoMirrorMode,
    repoMirrorMaxKeep,
    fsInspectFallback,
    planningDepth,
    advisorMode: advisorMode ?? DEFAULT_ADVISOR_MODE,
    planCriticMode: planCriticMode ?? DEFAULT_PLAN_CRITIC_MODE,
    maxAdvisorRounds,
    maxPlanCriticRounds,
    advisorLenses,
    planningMcpGroups,
    stallAutoAbortMs,
    advisorTimeoutMs,
    planCriticTimeoutMs,
    gateCommands,
    ...extraAdvancedInts,
    sessionPolicy: sessionPolicy ?? null,
    sessionPolicyAvailable: policyInfo.available,
    policyRemediation: sessionPolicy ? policyRemediationHint({ allowed: sessionPolicy }) : null,
    sessionRoute,
    leadNeedsSwitch,
    inherited: {
      lead: !configuredLead,
      // A configured pool supplies the Worker route, so it is not “inherited”.
      worker: poolConfigured ? false : !configuredWorker,
      validator: !configuredValidator,
      advisor: advisorInherited,
      planCritic: planCriticInherited,
      scrutinyValidator: !configuredScrutiny,
      userTestingValidator: !configuredUserTesting,
    },
  }
}

/**
 * Validate Mission routes and, if `config.lead` specifies a different model/effort
 * than the active session, switch the Lead session to that route via `agent.model.select`.
 */
export async function ensureMissionRoutes(ctx, config, agent, signal) {
  const live = await validateLiveConfig(ctx, config, agent, signal)
  let switchedLead = false
  if (live.leadNeedsSwitch) {
    if (typeof agent?.model?.select !== 'function') {
      const target = formatRoute(live.lead)
      const current = formatRoute(live.sessionRoute)
      const error = new Error(
        `Mission không thể chuyển model phiên Lead từ "${current}" sang "${target}" `
        + `vì phiên hiện tại không hỗ trợ agent.model.select.`,
      )
      error.code = 'MISSION_LEAD_SWITCH_UNSUPPORTED'
      error.targetRoute = live.lead
      error.currentRoute = live.sessionRoute
      throw error
    }
    agent.model.select({
      provider: live.lead.provider,
      model: live.lead.model,
      ...(live.lead.reasoningEffort === undefined ? {} : { reasoningEffort: live.lead.reasoningEffort }),
    })
    switchedLead = true
  }
  return { ...live, switchedLead }
}

/** Fetch human-readable model display names from active LLM providers (best-effort). */
export async function resolveDisplayNames(ctx, routes) {
  const display = new Map()
  const llm = ctx?.get?.('llm')
  if (typeof llm?.listModels !== 'function') return display
  const providers = [...new Set(routes.map(route => route?.provider).filter(Boolean))]
  await Promise.all(providers.map(async provider => {
    try {
      for (const model of await llm.listModels(provider)) {
        if (model?.id && model?.name) display.set(`${provider}\0${model.id}`, model.name)
      }
    } catch {
      /* Display names are decorative; exact provider/model IDs remain authoritative. */
    }
  }))
  return display
}

export function formatRoute(route, displayMap) {
  if (!route?.provider || !route?.model) return 'chưa cấu hình'
  const displayName = displayMap?.get?.(`${route.provider}\0${route.model}`)
  const suffix = displayName && displayName !== route.model ? ` — ${displayName}` : ''
  return `${route.provider} / ${route.model}${suffix} (${route.reasoningEffort ?? 'mặc định'})`
}
