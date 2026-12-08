// Model-facing Mission orchestration tools and prompt guidance for the Lead session.
// Admitted exclusively to the live root Lead session while an active Mission is open;
// Worker and Validator subagents never see or execute these tools.
import { importHostModule } from './schema.js'

const { defineTool } = await importHostModule('@deepseek-ai/dsh-tools')

export const MAX_MISSION_TASKS = 16

export const MISSION_PROPOSE_PLAN = 'mission_propose_plan'
export const MISSION_DISPATCH = 'mission_dispatch'
export const MISSION_INTEGRATE = 'mission_integrate'
export const MISSION_VALIDATE = 'mission_validate'
export const MISSION_COMPLETE = 'mission_complete'
export const MISSION_ADD_FIX_TASKS = 'mission_add_fix_tasks'
export const MISSION_GIT_INSPECT = 'mission_git_inspect'
export const MISSION_INSPECT_ARTIFACT = 'mission_inspect_artifact'

export const MISSION_POLICY = `Chế độ DSH Mission đang hoạt động trên phiên Lead này.

Quy trình điều phối bắt buộc trên WebUI:
1. LẬP KẾ HOẠCH (phase = planning):
   - Khảo sát nhanh phạm vi liên quan bằng các công cụ đọc: \`glob\`, \`grep\` (CHỈ nhận \`{ pattern, path?, include? }\` — \`include\` là một glob dương duy nhất như \`*.{ts,tsx}\`, KHÔNG dùng phủ định \`!\` hay danh sách phẩy; dùng cờ inline \`(?i)\` trong \`pattern\` để không phân biệt hoa/thường), \`read\`, \`mission_git_inspect\` (xem git status/log/diff/show/branch/worktree_list không cần shell), và \`mission_inspect_artifact\`. Không tự sửa file dự án trước khi kế hoạch được duyệt — trong phase planning, mọi công cụ ghi file/chạy shell/delegation đều bị guard chặn tự động (KHÔNG thử lặp lại \`bash\`).
   - Chia mục tiêu thành 1–${MAX_MISSION_TASKS} task rõ ràng, độc lập (ưu tiên 1–8 task gọn, thực chất; tối đa ${MAX_MISSION_TASKS} task):
     * Dùng mode = "readonly" cho mọi task phân tích, đánh giá, rà soát, kiểm tra mà không sửa tệp dự án (có thể bỏ qua mode nếu không có write_scopes, hệ thống sẽ tự mặc định "readonly").
     * Dùng mode = "worktree" cho các task cần tạo/sửa tệp mã nguồn trong Git repository, kèm write_scopes tách biệt và blocked_by (nếu có phụ thuộc thứ tự).
   - Quy tắc tự điều tiết số Worker song song (Dynamic Scaling):
     * Lead tự quyết định số worker song song từ 1 đến maxWorkers tùy độ phức tạp: 1–2 cho việc nhỏ, 3–4 cho việc vừa, 5–8 chỉ cho việc lớn đa mảng; không chia vụn chỉ để lấp đầy maxWorkers.
   - Gọi công cụ \`mission_propose_plan\` để hiển thị Thẻ Duyệt Kế Hoạch trực tiếp trên giao diện WebUI cho người dùng bấm duyệt. Không yêu cầu người dùng gõ lệnh CLI thủ công.
   - Với Mission vừa/lớn, khai báo thêm \`milestones\` (mỗi milestone có id/title/description) và \`assertions\` (validation contract: id, description, milestone_id, verify_hint, required, verifier = "scrutiny" | "user_testing" | "both"). Mỗi task có thể gắn \`milestone_id\` và \`assertion_ids\` để Validator kiểm chứng đúng hành vi. Mission nhỏ có thể bỏ trống: hệ thống tự tạo milestone mặc định \`M1\` và giữ tương thích hoàn toàn.
   - Task ở milestone k+1 chỉ được dispatch sau khi milestone k đã \`validated\`; không khai báo phụ thuộc ngược từ milestone trước sang milestone sau.
   - Nếu người dùng chọn thảo luận/chỉnh sửa (status = "revise" hoặc "revise_requested"), hãy đợi góp ý hoặc cập nhật kế hoạch theo góp ý và gọi lại \`mission_propose_plan\`.

2. THỰC THI DÀN WORKER (phase = executing):
   - Ngay khi \`mission_propose_plan\` trả về approved = true, gọi \`mission_dispatch\` để khởi chạy song song các task sẵn sàng (có thể truyền \`limit\` từ 1–8 để chủ động điều tiết số worker trong đợt chạy, luôn bị chặn bởi trần maxWorkers). Hệ thống tự quản lý bảng Shared Tasks và tự tạo Git worktree cô lập cho các task mode = "worktree".
   - Sau khi gọi \`mission_dispatch\`, nếu chỉ còn chờ các Worker đang chạy hoàn tất, hãy KẾT THÚC LƯỢT NGAY: TUYỆT ĐỐI KHÔNG dùng \`bash\` \`sleep\` hay lặp gọi \`job_output\` để chờ (polling). Hệ thống sẽ tự gộp kết quả và gửi thông báo đánh thức phiên Lead khi tác vụ hoàn tất.
   - Khi được đánh thức mà vẫn còn Worker khác đang chạy (runningJobs > 0):
     * Nếu có task mới vừa mở khóa phụ thuộc (ready) và còn slot trống, gọi \`mission_dispatch\` cho task đó rồi kết thúc lượt.
     * Nếu chưa có task mới cần chạy, hãy kết thúc lượt ngắn gọn để chờ nốt các Worker còn lại hoàn tất; TUYỆT ĐỐI KHÔNG gọi \`mission_validate\` hoặc kết luận sớm khi vẫn còn Worker đang chạy.
   - Khi tất cả task đã hoàn thành (runningJobs = 0):
     * Nếu có task mode = "worktree" tạo commit/thay đổi, hãy gọi \`mission_integrate\` để host tự động merge tuần tự theo thứ tự blocked_by vào mission integration branch/worktree (KHÔNG tự chạy git merge vào checkout của Lead). Kết quả trả về danh sách \`integrated\`, \`already_integrated\`, \`conflicts\` (kèm tệp conflict), \`out_of_scope\` (kèm tệp vi phạm write_scopes) và \`integration_head\`.
     * Nếu có conflict: nhánh Worker vẫn được giữ nguyên và merge đã được abort; hãy xử lý conflict trong worktree của Worker rồi gọi \`mission_integrate\` lại, hoặc re-plan. KHÔNG gọi \`mission_validate\` khi còn conflict/out_of_scope.
     * Nếu task vi phạm write_scopes (out_of_scope), task bị giữ ngoài integration và chặn validation; hãy sửa/re-run trong đúng phạm vi hoặc re-plan.
     * Khi mọi task worktree đã integrated, Validator sẽ tự chạy trên mission integration worktree; mặc định hệ thống chặn kiểm định nếu còn worktree chưa tích hợp hoặc còn file bẩn/unknown ignored, trừ khi bạn chủ động truyền \`allow_unmerged: true\` (chỉ là chẩn đoán, không thể seal thường).

3. CỔNG KIỂM ĐỊNH ĐỘC LẬP (Validator Gate) & CHỐNG XUNG ĐỘT:
   - Mission directory nằm trong \`$DSH_HOME/storages/mission-pilot/sessions/<session>/mission/\`: \`plan.md\`, \`validation-contract.md\`, \`tasks.json\`, \`knowledge.md\`, \`reports/\`. Worker/Validator được cấp quyền đọc trực tiếp; hãy dùng chúng thay vì lặp lại toàn bộ kế hoạch trong prompt.
   - Cấu hình mặc định chạy HAI validator độc lập: **Scrutiny** (rá soát mã/diff, scope, hợp đồng, regression; chỉ đọc) và **User Testing** (kiểm chứng hành vi black-box trong integration worktree cô lập). Cả hai mặc định kế thừa route Validator; có thể override trong Settings → Advanced.
   - Khi mọi task của milestone hiện tại đã hoàn thành và runningJobs = 0, BẮT BUỘC gọi \`mission_validate\` kèm \`candidate_report\` (hoặc \`report_path\` trỏ tới tệp .md/.txt/.json/.log nằm trong workspace của Lead; đường dẫn ngoài workspace, symlink và tệp nhạy cảm bị từ chối. Hệ thống tự tạo bản chụp snapshot bất biến cho Validator), rồi kết thúc lượt chờ biên bản. Có thể truyền \`milestone_id\` để chỉ định milestone; mặc định là milestone sẵn sàng kế tiếp.
   - Validator trả \`assertion_results\` ([{ id, status: "pass"|"fail"|"blocked", evidence }]) và \`knowledge_notes\`. Thiếu assertion bắt buộc, ID lạ/trùng hoặc evidence rỗng đều bị coi là fail-closed.
   - Nếu Scrutiny fail/RETRY, hệ thống dừng ngay để bạn sửa trước khi chạy User Testing (trừ khi bạn chủ động truyền \`validator_kind: "user_testing"\`); trong chế độ dual, milestone chỉ \`validated\` khi CẢ HAI validator pass trên cùng headSha/planHash.
   - Sau RETRY/failed assertion, dùng \`mission_add_fix_tasks\` để thêm fix task gắn \`assertion_ids\` bị lỗi trong đúng milestone (trần tổng 32 task kể cả fix), rồi dispatch và validate lại milestone đó. Không cần restart cả Mission.
   - Trong lúc Validator đang chạy (phase = validating / runningJobs > 0), nếu có tin nhắn đánh thức giữa chừng: TUYỆT ĐỐI KHÔNG sửa tệp báo cáo ứng viên và KHÔNG gọi \`mission_validate\` hay \`mission_dispatch\` — hãy kết thúc lượt ngay để chờ biên bản kết thúc của Validator.
   - Khi Validator trả kết quả về:
     * Nếu verdict là PASS hoặc PASS_WITH_NOTES: áp dụng nhanh các lưu ý nhỏ (nếu có) vào câu trả lời cuối, gọi \`mission_complete\` để đóng (seal) Mission, rồi trình bày báo cáo tổng hợp cuối cùng rõ ràng cho người dùng.
     * Nếu verdict là RETRY và chưa chạm trần số vòng kiểm định: chỉ sửa/chạy lại đúng các phần có lỗi nghiêm trọng (blocker) rồi gọi \`mission_validate\` lại.
     * Ngân sách kiểm định tách theo từng đơn vị (mặc định: mỗi milestone một ngân sách riêng, cấu hình validationBudgetScope = "mission" để dùng ngân sách chung như trước). Ngân sách của milestone đã validated không bị milestone sau dùng chung.
     * Nếu ngân sách của đơn vị đang kiểm định đã dùng hết (mọi verdict ERROR/timeout đều tính lượt) mà vẫn chưa PASS: TUYỆT ĐỐI KHÔNG tự ý bỏ cổng đóng và kết thúc lượt — hãy gọi \`mission_complete\` để hệ thống bật thẻ tương tác xin người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".

4. ĐỒNG BỘ THANH GOAL, SHARED TASKS & BẢO VỆ RUNTIME:
   - Thanh Goal và bảng Shared Tasks được Mission Pilot tự động đồng bộ từ \`plan.tasks\` và đóng khi gọi \`mission_complete\`: TUYỆT ĐỐI KHÔNG gọi \`create_goal\`, \`update_goal\`, \`team_task_create\` hoặc \`team_task_update\` thủ công trong khi Mission đang mở.
   - TUYỆT ĐỐI KHÔNG sửa/xóa tệp runtime storage (\`$DSH_HOME/storages/mission-pilot\`), plugin/bundle cài đặt của DSH (\`dsh-mission-pilot\`) hay khởi động lại \`dsh-web.service\` (guard sẽ chặn tự động).`

/** Hard ceiling for the plan text carried by the tool-call transcript card. */
const MAX_CALL_PLAN_CHARS = 24_000

function escapePlanCell(value) {
  return String(value ?? '').replace(/\r?\n/gu, ' ').replace(/\|/gu, '\\|').trim()
}

function planTaskMode(task) {
  if (task?.mode === 'readonly' || task?.mode === 'worktree') return task.mode
  return Array.isArray(task?.write_scopes) && task.write_scopes.length > 0 ? 'worktree' : 'readonly'
}

/**
 * Deterministic markdown for the `mission_propose_plan` tool-call card.
 *
 * `presentCall` is replayed for historical arguments, so it must be pure: no live
 * model routes or display names. DSH's own `exit_plan_mode` renders the full plan
 * in its call card; Mission mirrors that so the user can read what they approve
 * even when the sidebar plan preview is unavailable.
 * @param {object} args Raw tool arguments.
 * @returns {string} Plan markdown capped at {@link MAX_CALL_PLAN_CHARS}.
 */
export function buildPlanCallMarkdown(args) {
  const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : 'Mission'
  const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
  const tasks = Array.isArray(args?.tasks) ? args.tasks : []
  const lines = [`# Kế hoạch Mission: ${title}`, '']
  if (summary) lines.push(summary, '')
  const milestones = Array.isArray(args?.milestones) ? args.milestones : []
  if (milestones.length > 0) {
    lines.push(`**Milestones:** ${milestones.map(m => `\`${escapePlanCell(m?.id ?? '?')}\` ${escapePlanCell(m?.title ?? '')}`).join(' → ')}`, '')
  }
  const assertions = Array.isArray(args?.assertions) ? args.assertions : []
  if (assertions.length > 0) {
    lines.push(`**Validation contract:** ${assertions.length} assertion`)
    for (const assertion of assertions.slice(0, 40)) {
      lines.push(`- \`${escapePlanCell(assertion?.id ?? '?')}\` (${escapePlanCell(assertion?.verifier ?? 'both')}) — ${escapePlanCell(assertion?.description ?? '')}`)
    }
    lines.push('')
  }
  lines.push(`**Số lượng task:** ${tasks.length}`, '')
  if (tasks.length > 0) {
    lines.push('| ID | Milestone | Công việc | Chế độ | Phụ thuộc | Phạm vi sửa file |', '|---|---|---|---|---|---|')
    for (const task of tasks) {
      const deps = Array.isArray(task?.blocked_by) && task.blocked_by.length > 0
        ? task.blocked_by.map(dep => `\`${escapePlanCell(dep)}\``).join(', ')
        : '—'
      const scopes = Array.isArray(task?.write_scopes) && task.write_scopes.length > 0
        ? task.write_scopes.map(scope => `\`${escapePlanCell(scope)}\``).join(', ')
        : '—'
      lines.push(
        `| \`${escapePlanCell(task?.id ?? '?')}\` | \`${escapePlanCell(task?.milestone_id ?? 'M1')}\` | `
        + `${escapePlanCell(task?.subject ?? '')} | ${planTaskMode(task)} | ${deps} | ${scopes} |`,
      )
    }
    lines.push('')
    for (const task of tasks) {
      const description = String(task?.description ?? '').trim()
      if (!description) continue
      lines.push(`#### \`${escapePlanCell(task?.id ?? '?')}\` — ${escapePlanCell(task?.subject ?? '')}`, '', description, '')
    }
  }
  const markdown = lines.join('\n').trim()
  if (markdown.length <= MAX_CALL_PLAN_CHARS) return markdown
  return `${markdown.slice(0, MAX_CALL_PLAN_CHARS).trimEnd()}\n\n… (kế hoạch đã được rút gọn trong thẻ tool call; xem đầy đủ ở Thẻ Duyệt Kế Hoạch)`
}

/**
 * Synchronously register Mission prompt guidance, live state context, Lead orchestration tools,
 * and monotonic runtime tool guards (Goal authority + read-only Worker/Validator enforcement).
 * @param {any} toolCtx Cordis context with `tools` and `systemPrompt` available
 * @param {ReturnType<import('./index.js').createController>} control
 * @returns {() => void} cleanup disposer
 */
export function registerMissionTools(toolCtx, control) {
  // High order (9800) appends Mission policy near the tail of the system prompt
  // so DSH's leading static prefix cache stays warm across non-Mission turns (OPT-04).
  const disposePolicy = toolCtx.systemPrompt.section({
    name: 'mission:policy',
    order: 9800,
    interpolate: false,
    text: context => (context?.agent && control.isMissionLead(context.agent) ? MISSION_POLICY : ''),
  })

  const disposeContext = toolCtx.systemPrompt.context({
    name: 'mission:state',
    order: 650,
    interpolate: false,
    required: true,
    text: context => (context?.agent && control.isMissionLead(context.agent)
      ? control.renderPromptContext(context.agent)
      : ''),
  })

  const whenLead = ({ agent }) => control.isMissionLead(agent)

  const proposePlanTool = defineTool({
    name: MISSION_PROPOSE_PLAN,
    description: 'Hiển thị Thẻ Duyệt Kế Hoạch Mission tương tác trên DSH WebUI để người dùng bấm duyệt, và tự động khởi tạo bảng Shared Tasks khi được duyệt.',
    parameters: {
      title: {
        type: 'string',
        required: true,
        description: 'Tiêu đề ngắn gọn của Mission (ví dụ: "Đánh giá kiến trúc & hiệu năng module abcd").',
      },
      summary: {
        type: 'string',
        required: true,
        description: 'Tóm tắt kết quả khảo sát nhanh hiện trạng và chiến lược chia việc.',
      },
      milestones: {
        type: 'array',
        description: 'Tùy chọn: danh sách milestone theo thứ tự thực hiện [{ id, title, description? }]. Bỏ trống để tự tạo milestone mặc định "M1".',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Mã milestone duy nhất (ví dụ "M1", "auth-core").' },
            title: { type: 'string', required: true, description: 'Tên ngắn gọn của milestone.' },
            description: { type: 'string', description: 'Mô tả phạm vi/tiêu chí của milestone.' },
          },
        },
      },
      assertions: {
        type: 'array',
        description: 'Tùy chọn: validation contract [{ id, description, milestone_id?, verify_hint?, required?, verifier? }]. Validator phải trả bằng chứng cho từng assertion bắt buộc.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Mã assertion duy nhất (ví dụ "AUTH-001").' },
            description: { type: 'string', required: true, description: 'Hành vi/tiêu chí kiểm chứng được.' },
            milestone_id: { type: 'string', description: 'Milestone chứa assertion; mặc định milestone đầu tiên.' },
            verify_hint: { type: 'string', description: 'Gợi ý cách kiểm chứng (lệnh, tệp, kịch bản).' },
            required: { type: 'boolean', description: 'Assertion bắt buộc (mặc định true).' },
            verifier: { type: 'string', enum: ['scrutiny', 'user_testing', 'both'], description: 'Validator chịu trách nhiệm assertion (mặc định "both").' },
          },
        },
      },
      tasks: {
        type: 'array',
        required: true,
        description: `Danh sách từ 1 đến ${MAX_MISSION_TASKS} gói công việc (ưu tiên 1–8 task gọn, độc lập) của Mission.`,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: {
              type: 'string',
              required: true,
              description: 'Mã ngắn duy nhất của task (chữ thường/số/gạch ngang, ví dụ: "task-1", "audit-core").',
            },
            subject: {
              type: 'string',
              required: true,
              description: 'Tên ngắn gọn của task (tối đa 180 ký tự).',
            },
            description: {
              type: 'string',
              required: true,
              description: 'Mô tả chi tiết phạm vi, yêu cầu thực hiện và tiêu chí nghiệm thu kiểm chứng được.',
            },
            mode: {
              type: 'string',
              enum: ['readonly', 'worktree'],
              description: 'Tùy chọn: "readonly" cho tác vụ chỉ đọc/phân tích/đánh giá; "worktree" cho tác vụ sửa/tạo file trong Git repository. Nếu bỏ trống, hệ thống tự mặc định "worktree" khi có write_scopes và "readonly" khi không có.',
            },
            write_scopes: {
              type: 'array',
              items: { type: 'string' },
              description: 'Danh sách đường dẫn tương đối trong workspace dự kiến sửa đổi (bỏ qua hoặc để trống nếu mode="readonly").',
            },
            blocked_by: {
              type: 'array',
              items: { type: 'string' },
              description: 'Danh sách ID các task trong kế hoạch này phải hoàn thành trước khi task này chạy.',
            },
            milestone_id: {
              type: 'string',
              description: 'Tùy chọn: milestone chứa task (mặc định "M1" hoặc milestone đầu tiên).',
            },
            assertion_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tùy chọn: các assertion trong validation contract mà task này phải thỏa.',
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            required: true,
            enum: ['approved', 'revise', 'revise_requested', 'dismissed', 'timed_out'],
          },
          approved: { type: 'boolean', required: true },
          ready_task_ids: { type: 'array', required: true, items: { type: 'string' } },
          feedback: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Kế hoạch Mission: ${typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : 'Mission'}`,
      kind: 'other',
      content: [{ type: 'text', text: buildPlanCallMarkdown(args) }],
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi duyệt kế hoạch Mission' : 'Duyệt kế hoạch Mission',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_propose_plan yêu cầu phiên Agent hợp lệ.')
      return control.proposePlan(exec.agent, args, exec)
    },
  })

  const dispatchTool = defineTool({
    name: MISSION_DISPATCH,
    timeoutMs: 120_000,
    description: 'Khởi chạy song song các Worker subagent cho các task đã được duyệt (tự động dùng model Worker đã cấu hình và tự động chuẩn bị Git worktree nếu mode="worktree").',
    parameters: {
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Danh sách ID task muốn khởi chạy ngay. Bỏ trống để hệ thống tự chọn các task sẵn sàng (ready) theo giới hạn maxWorkers.',
      },
      limit: {
        type: 'integer',
        enum: [1, 2, 3, 4, 5, 6, 7, 8],
        description: 'Tùy chọn: số Worker tối đa muốn khởi chạy trong đợt này (1–8, luôn bị chặn bởi trần maxWorkers) để chủ động điều tiết mức song song.',
      },
      retry_notes: {
        type: 'string',
        description: 'Ghi chú bổ sung cho Worker khi chạy lại task theo yêu cầu của Validator.',
      },
      reset_worktree: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định false): khi chạy lại task worktree bị lỗi/out_of_scope, đặt true để reset nhánh worktree về gốc sạch trước khi Worker chạy lại.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          started: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                task_id: { type: 'string', required: true },
                worker_name: { type: 'string', required: true },
                mode: { type: 'string', required: true },
                cwd: { type: 'string', required: true },
                branch: { type: 'string', required: true },
                model: { type: 'string', required: true },
                priority: { type: 'integer' },
              },
            },
          },
          failed: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                task_id: { type: 'string', required: true },
                error: { type: 'string', required: true },
              },
            },
          },
          deferred_task_ids: { type: 'array', required: true, items: { type: 'string' } },
          running_count: { type: 'integer', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => {
      const ids = Array.isArray(args?.task_ids) && args.task_ids.length > 0 ? args.task_ids.join(', ') : null
      const limitSuffix = Number.isInteger(args?.limit) ? ` (giới hạn ${args.limit})` : ''
      return {
        card: 'generic',
        title: ids
          ? `Điều phối Worker: ${ids}${limitSuffix}`
          : `Điều phối các Worker sẵn sàng${limitSuffix}`,
        kind: 'execute',
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi điều phối Worker' : 'Kết quả điều phối Worker',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_dispatch yêu cầu phiên Agent hợp lệ.')
      return control.dispatchTasks(exec.agent, {
        taskIds: args.task_ids,
        limit: args.limit,
        retryNotes: args.retry_notes,
        resetWorktree: args.reset_worktree,
      }, exec.signal)
    },
  })

  const integrateTool = defineTool({
    name: MISSION_INTEGRATE,
    timeoutMs: 240_000,
    description: 'Tích hợp (host-side) các nhánh worktree đã hoàn tất vào mission integration branch theo thứ tự blocked_by. Không bao giờ merge vào checkout của Lead; conflict được abort an toàn và trả về danh sách tệp xung đột. Task vi phạm write_scopes bị đánh dấu out_of_scope và giữ ngoài integration.',
    parameters: {
      task_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: chỉ tích hợp các task ID này (theo thứ tự topological). Bỏ trống để tích hợp mọi task worktree đã hoàn tất.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          integrated: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string', required: true },
                branch: { type: 'string' },
                taskHead: { type: 'string' },
                integrationHead: { type: 'string' },
                files: { type: 'array', items: { type: 'string' } },
                fastForward: { type: 'boolean' },
              },
            },
          },
          already_integrated: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string', required: true },
                headSha: { type: 'string' },
              },
            },
          },
          conflicts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string', required: true },
                branch: { type: 'string' },
                files: { type: 'array', items: { type: 'string' } },
                message: { type: 'string' },
                aborted: { type: 'boolean' },
              },
            },
          },
          out_of_scope: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string', required: true },
                violatingPaths: { type: 'array', items: { type: 'string' } },
                checkedPaths: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          skipped: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                taskId: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          integration_branch: { type: 'string' },
          integration_head: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => {
      const ids = Array.isArray(args?.task_ids) && args.task_ids.length > 0 ? args.task_ids.join(', ') : null
      return {
        card: 'generic',
        title: ids ? `Tích hợp Worktree: ${ids}` : 'Tích hợp các Worktree đã hoàn tất',
        kind: 'execute',
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi tích hợp Worktree' : 'Kết quả tích hợp Worktree',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_integrate yêu cầu phiên Agent hợp lệ.')
      return control.integrateTasks(exec.agent, { taskIds: args.task_ids })
    },
  })

  const validateTool = defineTool({
    name: MISSION_VALIDATE,
    timeoutMs: 120_000,
    description: 'Khởi chạy Validator subagent độc lập (dùng model Validator đã cấu hình) sau khi toàn bộ Worker hoàn tất để kiểm định kết quả và bằng chứng. Hỗ trợ truyền trực tiếp candidate_report hoặc đường dẫn tệp report_path (hệ thống tự tạo bản chụp snapshot bất biến).',
    parameters: {
      candidate_report: {
        type: 'string',
        description: 'Bản tổng hợp kết quả từ các Worker, bằng chứng tệp/dòng lệnh, kết quả test và thay đổi đã tích hợp. Có thể bỏ trống nếu đã truyền report_path.',
      },
      report_path: {
        type: 'string',
        description: 'Tùy chọn: đường dẫn tuyệt đối tới tệp báo cáo trong workspace của Lead (.md/.txt/.json/.log). Hệ thống kiểm tra containment, từ chối symlink/tệp nhạy cảm và tự sao chép sang snapshot bất biến riêng của Mission.',
      },
      focus_areas: {
        type: 'array',
        items: { type: 'string' },
        description: 'Các điểm rủi ro hoặc tiêu chí nghiệm thu trọng tâm cần Validator soi kỹ.',
      },
      allow_unmerged: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định false): cho phép chạy Validator dù vẫn còn nhánh worktree chưa gộp hoặc còn tệp bẩn (danh sách nhánh chưa gộp sẽ được đưa vào prompt cho Validator).',
      },
      milestone_id: {
        type: 'string',
        description: 'Tùy chọn: chỉ kiểm định milestone này (mặc định milestone kế tiếp đã hoàn tất task).',
      },
      validator_kind: {
        type: 'string',
        enum: ['scrutiny', 'user_testing', 'both'],
        description: 'Tùy chọn: validator nào chạy (mặc định "both" ở chế độ dual, "scrutiny" ở chế độ single).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          validator_name: { type: 'string', required: true },
          model: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          snapshot_path: { type: 'string' },
          validation_round: { type: 'integer', required: true },
          validation_attempt: { type: 'integer' },
          rounds_used: { type: 'integer' },
          max_validation_rounds: { type: 'integer', required: true },
          budget_scope: { type: 'string' },
          budget_used: { type: 'integer' },
          budget_max: { type: 'integer' },
          milestone_id: { type: 'string' },
          validator_kinds: { type: 'array', items: { type: 'string' } },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => ({
      card: 'generic',
      title: args?.report_path
        ? `Khởi chạy Validator kiểm định (${args.report_path})`
        : 'Khởi chạy Validator kiểm định độc lập',
      kind: 'execute',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi khởi chạy Validator' : 'Khởi chạy Validator kiểm định',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_validate yêu cầu phiên Agent hợp lệ.')
      return control.runValidator(exec.agent, {
        candidateReport: args.candidate_report,
        reportPath: args.report_path,
        focusAreas: args.focus_areas,
        allowUnmerged: args.allow_unmerged,
        milestoneId: args.milestone_id,
        validatorKind: args.validator_kind,
      }, exec.signal)
    },
  })

  const fixTasksTool = defineTool({
    name: MISSION_ADD_FIX_TASKS,
    description: 'Thêm các fix task có mục tiêu rõ ràng, gắn với assertion_ids đang fail/blocked trong milestone hiện tại sau một vòng kiểm định RETRY. Không cần restart Mission; milestone đó sẽ phải được validate lại.',
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        description: 'Danh sách fix task cần thêm (tối đa 16 mỗi lần, tổng toàn Mission tối đa 32 task kể cả fix).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Mã fix task duy nhất (ví dụ "fix-auth-1").' },
            subject: { type: 'string', required: true, description: 'Tên ngắn gọn của fix task.' },
            description: { type: 'string', required: true, description: 'Mô tả lỗi cần sửa và tiêu chí kiểm chứng lại.' },
            assertion_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Các assertion bị fail/blocked mà fix task này phải khắc phục (có thể bỏ trống nếu Mission không khai báo validation contract hoặc dùng supersedes_task_ids).',
            },
            supersedes_task_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tùy chọn: danh sách ID các task lỗi/out_of_scope/conflict cùng milestone mà fix task này thay thế hoàn toàn sau khi tích hợp.',
            },
            milestone_id: { type: 'string', description: 'Milestone chứa fix task; mặc định suy ra từ assertion.' },
            mode: { type: 'string', enum: ['readonly', 'worktree'], description: 'readonly cho điều tra; worktree khi cần sửa mã.' },
            write_scopes: { type: 'array', items: { type: 'string' }, description: 'Phạm vi tệp được sửa (bắt buộc với mode="worktree").' },
            blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task phải hoàn tất trước fix task này.' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          added: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                task_id: { type: 'string', required: true },
                milestone_id: { type: 'string', required: true },
                assertion_ids: { type: 'array', items: { type: 'string' } },
                mode: { type: 'string' },
              },
            },
          },
          ready_task_ids: { type: 'array', required: true, items: { type: 'string' } },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => {
      const list = Array.isArray(args?.tasks) ? args.tasks : []
      return {
        card: 'generic',
        title: `Thêm ${list.length} fix task cho assertion bị lỗi`,
        kind: 'execute',
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi thêm fix task' : 'Kết quả thêm fix task',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_add_fix_tasks yêu cầu phiên Agent hợp lệ.')
      return control.addFixTasks(exec.agent, { tasks: args.tasks })
    },
  })

  const completeTool = defineTool({
    name: MISSION_COMPLETE,
    description: 'Đóng (seal) Mission sau khi Validator đã xác nhận PASS / PASS_WITH_NOTES và dọn dẹp các Git worktree tạm. Nếu đã chạm trần số vòng kiểm định mà vẫn chưa PASS, công cụ sẽ mở thẻ tương tác để người dùng quyết định chấp nhận đóng có cảnh báo hoặc chạy thêm 1 vòng.',
    parameters: {
      summary: {
        type: 'string',
        required: true,
        description: 'Tóm tắt kết quả hoàn thành Mission để lưu vào hồ sơ phiên.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            required: true,
            enum: ['completed', 'continue', 'paused_at_limit', 'invalid_answer', 'timed_out'],
          },
          validator_verdict: { type: 'string', required: true },
          removed_worktrees: { type: 'integer', required: true },
          kept_worktrees: { type: 'integer', required: true },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: () => ({
      card: 'generic',
      title: 'Nghiệm thu & Đóng Mission (Seal)',
      kind: 'other',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi nghiệm thu Mission' : 'Nghiệm thu & Đóng Mission',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_complete yêu cầu phiên Agent hợp lệ.')
      return control.completeMission(exec.agent, { summary: args.summary }, exec)
    },
  })

  const gitInspectTool = defineTool({
    name: MISSION_GIT_INSPECT,
    description: 'Kiểm tra Git chỉ đọc (không dùng shell) trên workspace của Lead, integration worktree hoặc worktree của một task cụ thể. Hỗ trợ status, log, diff, show, branch, worktree_list, changed_files.',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: ['status', 'log', 'diff', 'show', 'branch', 'worktree_list', 'changed_files'],
        description: 'Thao tác Git chỉ đọc cần thực hiện.',
      },
      target: {
        type: 'string',
        description: 'Tùy chọn: "workspace" (mặc định), "integration", hoặc mã taskId của task worktree.',
      },
      ref: {
        type: 'string',
        description: 'Tùy chọn: commit SHA hoặc tên nhánh dùng cho log, show, diff hoặc changed_files.',
      },
      base_ref: {
        type: 'string',
        description: 'Tùy chọn: gốc so sánh (base commit/nhánh) cho diff, changed_files hoặc log.',
      },
      path: {
        type: 'string',
        description: 'Tùy chọn: đường dẫn tệp/thư mục tương đối trong repository (tự tách sau `--`).',
      },
      limit: {
        type: 'integer',
        description: 'Tùy chọn: số lượng commit/dòng tối đa (1–100).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          op: { type: 'string', required: true },
          target: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.output || '(không có dữ liệu)',
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Git inspect: ${args?.op ?? 'status'}${args?.target ? ` (${args.target})` : ''}`,
      kind: 'read',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi kiểm tra Git' : 'Kết quả kiểm tra Git',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_git_inspect yêu cầu phiên Agent hợp lệ.')
      if (typeof control.gitInspect !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_git_inspect.')
      }
      return control.gitInspect(exec.agent, args)
    },
  })

  const inspectArtifactTool = defineTool({
    name: MISSION_INSPECT_ARTIFACT,
    description: 'Đọc chỉ đọc các tệp artifact và báo cáo của Mission (plan, plan_version, contract, tasks, knowledge, worker_report, validator_report) theo tên logic mà không cần dùng bash trên $DSH_HOME.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: ['plan', 'plan_version', 'contract', 'tasks', 'knowledge', 'worker_report', 'validator_report'],
        description: 'Loại artifact cần đọc.',
      },
      name: {
        type: 'string',
        description: 'Tên tệp (bắt buộc cho plan_version/worker_report/validator_report, ví dụ "plan-v1.md", "worker-t1-a1.md", "validator-r1-a1.md").',
      },
      offset: {
        type: 'integer',
        description: 'Tùy chọn: dòng bắt đầu (1-indexed).',
      },
      limit: {
        type: 'integer',
        description: 'Tùy chọn: số dòng tối đa muốn đọc (mặc định 200, tối đa 1000).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          kind: { type: 'string', required: true },
          name: { type: 'string', required: true },
          text: { type: 'string', required: true },
          total_lines: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          updated_at: { type: 'number' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.text || '(trống)',
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Đọc artifact Mission: ${args?.kind ?? 'plan'}${args?.name ? ` (${args.name})` : ''}`,
      kind: 'read',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi đọc artifact Mission' : 'Artifact Mission',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_inspect_artifact yêu cầu phiên Agent hợp lệ.')
      if (typeof control.inspectArtifact !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_inspect_artifact.')
      }
      return control.inspectArtifact(exec.agent, args)
    },
  })

  const whenLeadOrReadonlyChild = ({ agent }) =>
    control.isMissionLead(agent) || Boolean(control.isMissionReadonlyChild?.(agent))

  const disposers = [
    disposePolicy,
    disposeContext,
    toolCtx.tools.register(proposePlanTool, { when: whenLead }),
    toolCtx.tools.register(dispatchTool, { when: whenLead }),
    toolCtx.tools.register(integrateTool, { when: whenLead }),
    toolCtx.tools.register(validateTool, { when: whenLead }),
    toolCtx.tools.register(fixTasksTool, { when: whenLead }),
    toolCtx.tools.register(completeTool, { when: whenLead }),
    toolCtx.tools.register(gitInspectTool, { when: whenLeadOrReadonlyChild }),
    toolCtx.tools.register(inspectArtifactTool, { when: whenLead }),
  ]

  if (typeof toolCtx.tools?.guard === 'function' && typeof control.checkToolGuard === 'function') {
    disposers.push(toolCtx.tools.guard(exec => control.checkToolGuard(exec)))
    control.markGuardInstalled?.()
  }

  if (typeof toolCtx.on === 'function' && typeof control.onToolResult === 'function') {
    const disposeResult = toolCtx.on('tools/result', (exec, result) => {
      control.onToolResult(exec, result)
    })
    if (typeof disposeResult === 'function') disposers.push(disposeResult)
  }

  return () => {
    for (const dispose of [...disposers].reverse()) {
      try { dispose?.() } catch { /* ignore late disposal */ }
    }
  }
}
