// Model-facing Mission orchestration tools and prompt guidance for the Lead session.
// Admitted exclusively to the live root Lead session while an active Mission is open;
// Worker and Validator subagents never see or execute these tools.
import { importHostModule } from './schema.js'
import { isHardDeniedGroup, isHardDeniedTool } from './capabilities.js'
import { checkEscalationCapabilities } from './guard.js'
import { registerPromptEntrySafe, registerToolRegistrySafe, registerToolsSafe } from './host-adapter.js'
import { ADVISOR_LENSES } from './models.js'
import { ADVISORY_LENS_IDS } from './plan-advisor.js'
import { refreshObservedHostToolNames, runInToolVisibilityPredicate } from './platform.js'
import { resolveWorkspaceGateCommands } from './workspace-config.js'

const { defineTool } = await importHostModule('@deepseek-ai/dsh-tools')

export const MAX_MISSION_TASKS = 16

export const MISSION_ADVISE_PLAN = 'mission_advise_plan'
export const MISSION_CRITIC_PLAN = 'mission_critic_plan'
export const MISSION_PROPOSE_PLAN = 'mission_propose_plan'
export const MISSION_DISPATCH = 'mission_dispatch'
export const MISSION_INTEGRATE = 'mission_integrate'
export const MISSION_VALIDATE = 'mission_validate'
export const MISSION_COMPLETE = 'mission_complete'
export const MISSION_ADD_FIX_TASKS = 'mission_add_fix_tasks'
export const MISSION_GIT_INSPECT = 'mission_git_inspect'
export const MISSION_FS_INSPECT = 'mission_fs_inspect'
export const MISSION_INSPECT_ARTIFACT = 'mission_inspect_artifact'
export const MISSION_CATALOG_SEARCH = 'mission_catalog_search'
export const MISSION_PLANNING_RESEARCH = 'mission_planning_research'
export const MISSION_GRANT_CAPABILITIES = 'mission_grant_capabilities'
export const MISSION_WORKER_ESCALATE = 'mission_worker_escalate'

export const WORKER_ESCALATE_REASON_CODES = Object.freeze([
  'needs_scope',
  'needs_capability',
  'missing_dependency',
  'ambiguous_contract',
  'external_blocker',
])
const WORKER_ESCALATE_REASON_SET = new Set(WORKER_ESCALATE_REASON_CODES)

export const MISSION_PLANNING_POLICY = `Vai trò: **Principal Architect / Technical Lead** (pha \`planning\` — lập kế hoạch dựa trên bằng chứng thực tế, TUYỆT ĐỐI không phỏng đoán).

1. KHẢO SÁT BẰNG CHỨNG & TUYỂN CHỌN NĂNG LỰC (Discovery + Curation):
   - Đọc mã nguồn thực tế, quy ước repo (\`AGENTS.md\`, \`README\`, ADRs, bộ test), entry points và callers TRƯỚC khi đặt \`write_scopes\` (KHÔNG đoán tên tệp hay symbol).
   - Công cụ chỉ đọc sẵn có: \`read\`, \`glob\`, \`grep\` (CHỈ nhận \`{ pattern, path?, include? }\` — \`include\` là một glob dương duy nhất như \`*.{ts,tsx}\`, KHÔNG dùng phủ định \`!\` hay danh sách phẩy; dùng cờ inline \`(?i)\` trong \`pattern\` để không phân biệt hoa/thường), \`mission_git_inspect\` (git status/log/diff/show/branch/worktree_list không cần shell), \`mission_inspect_artifact\` (đọc \`research\`, \`plan\`, \`knowledge\`...), \`mission_catalog_search\` (tìm trong 332 Agency persona, Skills và Tool Groups), và các MCP tìm kiếm/tài liệu chỉ đọc đã duyệt (như Exa, Tavily, Context7, Brave hoặc nhóm khai báo trong \`planningMcpGroups\` nếu khả dụng).
   - Với nhiệm vụ vừa/lớn, nhiều mảng hoặc chế độ \`--deep\` / \`planningDepth="deep"\`, BẮT BUỘC gọi \`mission_planning_research\` (1–3 subagent chỉ đọc \`capability_curator\`, \`codebase_scout\`, \`web_researcher\` chạy nền bất đồng bộ qua Worker Pool failover) để khảo sát sâu kiến trúc/caller/test/web (tận dụng cả web search & search MCP chỉ đọc) và tuyển chọn bộ \`tool_groups\`, \`skills\`, \`persona_slug\` tối giản. Tool trả về \`status: "started"\` ngay lập tức: hãy KẾT THÚC LƯỢT để hệ thống đánh thức bạn kèm tóm tắt, đường dẫn \`research-*.md\` (\`mission_inspect_artifact({ kind: "research_report", name })\`) và \`research.md\` khi hoàn tất; không gọi \`ask_user_question\`, \`mission_advise_plan\`, \`mission_critic_plan\` hay \`mission_propose_plan\` khi subagent Research đang chạy.
   - Khi lập \`capabilities\`, BẮT BUỘC rà soát rõ các nhóm \`mcp:*\` đang cài đặt (tài liệu/tìm kiếm/chuyên ngành), \`skills\` và \`persona_slug\` phù hợp thay vì bỏ sót MCP hữu ích; ghi rõ trong \`capabilities.reason\` nhóm MCP/skill nào cần bật và nhóm nào cần giữ ẩn để tiết kiệm token.
   - Trong pha \`planning\`, mọi công cụ ghi file/chạy shell/delegation đều bị guard chặn tự động — KHÔNG thử lặp lại \`bash\`/\`write\`; thư mục làm việc hiện tại đã được cung cấp sẵn trong dòng \`Current working directory:\` của ngữ cảnh phiên (không gọi \`working_directory({ cd })\`).

2. HIẾN CHƯƠNG LẬP KẾ HOẠCH 6 CHIỀU (Evidence-First 6-Dimension Charter):
   Trước khi gọi \`mission_propose_plan\`, hãy đánh giá đầy đủ cả 6 chiều:
   (1) **Architecture & Codebase Impact**: liệt kê tệp, symbol, caller và phạm vi ảnh hưởng đã xác minh trực tiếp.
   (2) **Design Options & Trade-offs**: với nhiệm vụ vừa/lớn/deep, khai báo ≥2 phương án thực chất trong \`design_options\` theo đúng dạng \`[{ title, summary, pros?, cons?, chosen? }]\` — mỗi phần tử BẮT BUỘC có \`title\` và \`summary\` (ví dụ \`[{"title":"Phương án A","summary":"Tóm tắt cách tiếp cận","pros":["..."],"cons":["..."],"chosen":true}]\`) và đánh dấu ít nhất một phương án \`chosen: true\`.
   (3) **Cross-Task Interface Contracts**: chốt chính xác chữ ký hàm (function signatures), HTTP routes, JSON payload/schemas, shared types/events và error codes TRƯỚC khi tách nhiều worktree song song để các Worker không lệch hợp đồng.
   (4) **Edge Cases, Backward Compatibility & Cross-Platform**: xử lý rõ \`win32\`/\`linux\`, \`pwsh\`/non-Git, trạng thái rỗng/lỗi/đồng thời và tương thích ngược.
   (5) **Security, Storage Boundaries & Concrete Risks**: khai báo \`risks\` (\`[{ risk, mitigation }]\`) cụ thể về bảo mật, containment, ranh giới lưu trữ (\`$DSH_HOME\` vs \`<repo>\`) và regression.
   (6) **Verification Strategy**: khai báo \`assertions\` (id, description, milestone_id, \`verify_hint\` với lệnh test/kịch bản thực chạy được, required, verifier = \`"scrutiny" | "user_testing" | "both"\`) gắn vào từng task.

3. GIAO THỨC PHỎNG VẤN CÓ CẤU TRÚC (Code-First Grounded Interviewer — \`ask_user_question\`):
   - **Đọc code TRƯỚC khi hỏi (Code-First Grounding)**: BẮT BUỘC đọc entry points, quy ước repo, callers/tests (hoặc chạy \`mission_planning_research\` khi nhiệm vụ đa mảng / \`--deep\`) TRƯỚC khi đặt câu hỏi để mọi câu hỏi và phương án khuyến nghị đều bám mã nguồn thật — TUYỆT ĐỐI không hỏi người dùng những gì có thể tự đọc từ repo.
   - **Rà soát 5 trục mơ hồ**: (a) Scope & Non-goals, (b) Acceptance Criteria & Verification, (c) Architecture / Data / API Trade-offs, (d) UX / Edge Cases / Cross-Platform, (e) Constraints & Sensitive Permissions.
   - **Hỏi gộp 1–2 batch gọn**: chỉ gọi 1–2 lượt \`ask_user_question\` (mỗi lượt 1–4 câu hỏi có \`options\` kèm phương án khuyến nghị dựa trên code đã đọc). Hoàn tất phỏng vấn TRƯỚC khi gọi \`mission_propose_plan\` (không gọi \`ask_user_question\` chồng lên Thẻ Duyệt Kế Hoạch).
   - **Bỏ qua khi đặc tả đã khóa**: chỉ bỏ qua bước hỏi khi đây là bugfix đã khóa chặt phạm vi hoặc đặc tả đã chốt rõ không còn đánh đổi mở — khi đó truyền \`clarifications: { status: "locked_spec", decisions: [...], assumptions: [...] }\` vào \`mission_propose_plan\`.
   - **Xử lý Skip / Hủy (\`ASK_CANCELLED\`) & Cấm hỏi lặp**: nếu người dùng bấm **Skip** (\`selected: []\`), trả lời một phần, hoặc đóng card (\`ASK_CANCELLED\`), hãy áp dụng phương án mặc định an toàn nhất, ghi rõ vào \`clarifications.assumptions\` (\`status: "skipped_by_user"\` hoặc \`"clarified"\`), và **TUYỆT ĐỐI KHÔNG** hỏi lặp lại cùng câu hỏi trong pha \`planning\`.

4. THẨM ĐỊNH PLANNING ADVISORY (Adversarial Plan Critic) & MỞ THẺ DUYỆT (\`mission_advise_plan\` → \`mission_propose_plan\`):
   - Trình tự chuẩn pha \`planning\`: **\`mission_planning_research\` (nếu cần, chạy nền) → chờ đánh thức → \`ask_user_question\` (hoặc \`locked_spec\`) → Draft Plan → \`mission_advise_plan\` (nếu \`deep\` + \`blocking\` hoặc \`advisory\`, chạy nền) → chờ đánh thức → \`mission_propose_plan({ use_verified_draft: true })\` → Người dùng Duyệt**. (\`mission_critic_plan\` vẫn là bí danh tương thích.)
   - **Quy tắc kích thước Milestone & Task (Milestone Sizing Governance — ADR-0014)**:
     * **Quantitative Milestone Sizing**: 1–4 task → 1 milestone; 5–8 task → 2 milestones; ≥9 task hoặc sửa đa tầng → **3–5 milestones**, nhắm **3–5 task** và **2–4 assertion** nguyên tử mỗi milestone.
     * **Risk-Layered Slicing**: không dồn core contracts/migrations, quét tệp hàng loạt và docs/tests vào 1 mega-milestone; tách tuần tự: (1) Core Contracts & Backend/Data → (2) Client/UI Wiring → (3) Bulk Sweeps, Docs & Existing Tests → (4) Packaging, Gates & Acceptance.
     * **Worker Task Granularity**: giữ mỗi task worktree gọn ≤ ~15–20 tệp (\`write_scopes\` gọn, tránh >25 tệp/task); Worker chỉ chạy test hẹp theo phạm vi trong worktree, nhường full-suite gate cho Host Pre-Validation Gate / User Testing.
     * **Verifier Alignment**: gán kiểm tra tĩnh/diff/tài liệu cho \`verifier="scrutiny"\`, kiểm chứng chạy shell/test/build/pack cho \`verifier="user_testing"\`, và chỉ dùng \`"both"\` khi \`verify_hint\` tách rõ phần đọc mã và phần thực thi lệnh.
   - Chia mục tiêu thành 1–${MAX_MISSION_TASKS} task độc lập (ưu tiên 1–8 task gọn, thực chất; tối đa ${MAX_MISSION_TASKS} task):
     * \`mode = "readonly"\`: mọi task phân tích, đánh giá, rà soát, kiểm tra không sửa tệp dự án (bỏ trống \`write_scopes\` tự mặc định \`"readonly"\`).
     * \`mode = "worktree"\`: task tạo/sửa tệp mã nguồn trong Git repository, kèm \`write_scopes\` tách biệt đã xác minh và \`blocked_by\` khi có phụ thuộc thứ tự.
   - **Chuẩn 5 phần cho \`description\` của mọi task \`worktree\`**:
     (a) Tệp & symbol đã xác minh cần đọc/sửa;
     (b) Thay đổi cụ thể + **Cross-Task Interface Contract** (chữ ký hàm/route/schema/error code chính xác);
     (c) Edge cases, tương thích ngược & guardrails;
     (d) Lệnh kiểm thử & tiêu chí nghiệm thu (gắn \`assertion_ids\`);
     (e) Non-goals / phạm vi ngoài giới hạn (tôn trọng \`write_scopes\`).
   - Khai báo \`capabilities\` (\`tool_groups\`, \`extra_tools\`, \`skills\`, \`reason\`) và gắn \`persona_slug\` (đúng slug thực từ \`mission_catalog_search\`), \`skills\`, \`tool_groups\` cho từng task khi phù hợp.
   - Quy tắc tự điều tiết số Worker song song (Dynamic Scaling): Lead tự quyết định số worker song song từ 1 đến maxWorkers tùy độ phức tạp: 1–2 cho việc nhỏ, 3–4 cho việc vừa, 5–8 chỉ cho việc lớn đa mảng; không chia vụn chỉ để lấp đầy maxWorkers.
   - Với Mission vừa/lớn, chia \`milestones\` theo thứ tự thực hiện (task ở milestone k+1 chỉ chạy sau khi milestone k đã \`validated\`; không phụ thuộc ngược). Mission nhỏ có thể bỏ trống để tự tạo \`M1\`.
   - Ở chế độ Deep Planning (\`advisorMode\` / \`planCriticMode\` mặc định \`blocking\`), BẮT BUỘC gọi \`mission_advise_plan\` (hoặc \`mission_critic_plan\`) trước và KẾT THÚC LƯỢT chờ subagent Planning Advisory chạy nền trả kết quả đánh thức:
     * Nếu \`verdict = "APPROVE" | "APPROVE_WITH_NOTES"\` (hoặc \`verdict = "REVISE"\` đã chạm trần \`maxAdvisorRounds\`, hoặc đang ở chế độ \`advisory\` 1 lượt): gọi \`mission_propose_plan({ use_verified_draft: true })\` để mở Thẻ Duyệt Kế Hoạch (kèm đầy đủ khối tư vấn/rủi ro/đánh đổi hoặc cảnh báo đỏ nếu vượt trần).
     * Nếu \`verdict = "REVISE"\` ở chế độ \`blocking\` và còn vòng: sửa kế hoạch theo các phát hiện đã kiểm chứng và gọi lại \`mission_advise_plan\`.
     * Nếu \`verdict = "ERROR"\` (lỗi/timeout) ở chế độ \`blocking\`: thông báo rõ nguyên nhân cho người dùng và DỪNG LẠI (không mở thẻ); ở chế độ \`advisory\`: fail-open và vẫn mở được Thẻ Duyệt.
   - Ở chế độ Auto / kế hoạch nhẹ không cần Advisory trước thẻ, gọi trực tiếp \`mission_propose_plan\` (hoặc kiểm tra trước qua \`dry_run: true\`). Nếu người dùng chọn chỉnh sửa (\`status = "revise"\` hoặc \`"revise_requested"\`), hãy kiểm tra lại mã nguồn tại các mảng liên quan đến góp ý, cập nhật kế hoạch rồi thẩm định/trình lại.`

export const MISSION_EXECUTION_POLICY = `Quy trình thực thi, tích hợp & kiểm định bắt buộc trên WebUI (pha \`executing\` / \`validating\`):

1. THỰC THI DÀN WORKER & MỞ RỘNG NĂNG LỰC (phase = executing):
   - Ngay khi \`mission_propose_plan\` trả về approved = true, gọi \`mission_dispatch\` để khởi chạy song song các task sẵn sàng (có thể truyền \`limit\` từ 1–8 để chủ động điều tiết số worker trong đợt chạy, luôn bị chặn bởi trần maxWorkers). Hệ thống tự quản lý bảng Shared Tasks và tự tạo Git worktree cô lập cho các task mode = "worktree".
   - Nếu trong quá trình thực thi phát hiện thiếu nhóm tool, skill hoặc cần gán/đổi Agency persona cho Lead hoặc Worker, gọi \`mission_grant_capabilities\` kèm lý do rõ ràng (hệ thống tự chặn tuyệt đối Hard-Denylist, không cấp quyền ghi cho task readonly, và hỏi xác nhận người dùng nếu yêu cầu nhóm nhạy cảm \`mcp:frida\`/\`mcp:windows\`/\`android\` khi \`leadAutoApproveSensitive=false\`).
   - **Xử lý task báo tắc sớm (\`task.status === "blocked"\` qua \`mission_worker_escalate\`):** Worker bị chặn sẽ tự kết thúc lượt sớm, giữ nguyên commits/dirty files trong worktree và đánh thức Lead ngay kèm \`blockInfo\` (\`reasonCode\`, \`summary\`, \`requestedWriteScopes\`, \`requestedToolGroups\`, \`requestedSkills\`, \`blockingDep\`):
     * \`needs_capability\`: kiểm tra yêu cầu hợp lệ (không thuộc Hard-Denylist), gọi \`mission_grant_capabilities({ target: "task:<id>", ... })\` rồi gọi \`mission_dispatch({ task_ids: ["<id>"], retry_notes })\` (Warm Retry tự động giữ worktree & nạp ngữ cảnh cũ).
     * \`needs_scope\`: nếu phạm vi bổ sung không chồng lấn với các task song song khác trong cùng milestone, gọi \`mission_dispatch({ task_ids: ["<id>"], expand_write_scopes: [...], retry_notes })\`; nếu chồng lấn với task cùng milestone, đợi đợt đang chạy xong rồi dùng \`mission_add_fix_tasks({ tasks: [{ ..., supersedes_task_ids: ["<id>"] }] })\`.
     * \`ambiguous_contract\` / \`missing_dependency\` / \`external_blocker\`: làm rõ hợp đồng (có thể hỏi người dùng qua \`ask_user_question\` vì Lead là phiên gốc), cập nhật \`retry_notes\` rồi gọi \`mission_dispatch({ task_ids: ["<id>"] })\`, hoặc thay thế bằng \`mission_add_fix_tasks({ supersedes_task_ids })\`.
   - **Warm Retry sau Validator \`RETRY\`:** Khi gọi \`mission_dispatch({ task_ids: [...] })\` với \`reset_worktree: false\` (mặc định) và \`inherit_retry_context: true\` (mặc định), hệ thống tự động nạp commits/dirty files, \`git diff --stat\`, trích đoạn báo cáo trước và danh sách blockers/assertions bị lỗi vào prompt Worker mới — \`retry_notes\` chỉ cần ghi hướng dẫn bổ sung ngắn gọn. Chỉ đặt \`reset_worktree: true\` cho task bị \`out_of_scope\`/\`conflict\` nghiêm trọng.
   - Sau khi gọi \`mission_dispatch\`, nếu chỉ còn chờ các Worker đang chạy hoàn tất, hãy KẾT THÚC LƯỢT NGAY: TUYỆT ĐỐI KHÔNG dùng \`bash\` \`sleep\` hay lặp gọi \`job_output\` để chờ (polling). Hệ thống sẽ tự gộp kết quả và gửi thông báo đánh thức phiên Lead khi tác vụ hoàn tất.
   - Khi được đánh thức mà vẫn còn Worker khác đang chạy (runningJobs > 0):
     * Nếu có task mới vừa mở khóa phụ thuộc (ready) và còn slot trống, gọi \`mission_dispatch\` cho task đó rồi kết thúc lượt.
     * Nếu chưa có task mới cần chạy, hãy kết thúc lượt ngắn gọn để chờ nốt các Worker còn lại hoàn tất; TUYỆT ĐỐI KHÔNG gọi \`mission_validate\` hoặc kết luận sớm khi vẫn còn Worker đang chạy.
   - Khi tất cả task đã hoàn thành (runningJobs = 0):
     * Nếu có task mode = "worktree" tạo commit/thay đổi, hãy gọi \`mission_integrate\` để host tự động merge tuần tự theo thứ tự blocked_by vào mission integration branch/worktree (KHÔNG tự chạy git merge vào checkout của Lead). Kết quả trả về danh sách \`integrated\`, \`already_integrated\`, \`conflicts\` (kèm tệp conflict), \`out_of_scope\` (kèm tệp vi phạm write_scopes) và \`integration_head\`.
     * Nếu có conflict: nhánh Worker vẫn được giữ nguyên và merge đã được abort; hãy xử lý conflict trong worktree của Worker rồi gọi \`mission_integrate\` lại, hoặc re-plan. KHÔNG gọi \`mission_validate\` khi còn conflict/out_of_scope.
     * Nếu task vi phạm write_scopes (out_of_scope), task bị giữ ngoài integration và chặn validation; hãy sửa/re-run trong đúng phạm vi hoặc re-plan.
     * Khi mọi task worktree đã integrated, Validator sẽ tự chạy trên mission integration worktree; mặc định hệ thống chặn kiểm định nếu còn worktree chưa tích hợp hoặc còn file bẩn/unknown ignored, trừ khi bạn chủ động truyền \`allow_unmerged: true\` (chỉ là chẩn đoán, không thể seal thường).

2. CỔNG KIỂM ĐỊNH ĐỘC LẬP (Validator Gate) & CHỐNG XUNG ĐỘT:
   - Mission directory nằm trong \`$DSH_HOME/storages/mission-pilot/sessions/<session>/mission/\`: \`plan.md\`, \`validation-contract.md\`, \`tasks.json\`, \`knowledge.md\`, \`research.md\`, \`reports/\`. Worker/Validator được cấp quyền đọc trực tiếp; hãy dùng chúng thay vì lặp lại toàn bộ kế hoạch trong prompt.
   - Cấu hình mặc định (\`dual\`) chạy HAI validator độc lập: **Scrutiny** (rá soát mã/diff, scope, hợp đồng, regression; chỉ đọc) và **User Testing** (kiểm chứng hành vi black-box trong integration worktree cô lập, hoặc kiểm tra consumer/contract chỉ đọc nếu không có worktree). Cả hai mặc định kế thừa route Validator; mỗi loại validator có ngân sách riêng \`maxValidationRounds\` lượt (mặc định 3 Scrutiny + 3 User Testing).
   - Khi mọi task của milestone hiện tại đã hoàn thành và runningJobs = 0, BẮT BUỘC gọi \`mission_validate\` kèm \`candidate_report\` (hoặc \`report_path\` trỏ tới tệp .md/.txt/.json/.log nằm trong workspace của Lead; đường dẫn ngoài workspace, symlink và tệp nhạy cảm bị từ chối. Hệ thống tự tạo bản chụp snapshot bất biến cho Validator), rồi kết thúc lượt chờ biên bản. Có thể truyền \`milestone_id\` để chỉ định milestone; mặc định là milestone sẵn sàng kế tiếp. Khuyến nghị giữ mặc định \`validator_kind: "both"\` ở chế độ \`dual\` (chạy Scrutiny → User Testing nối tiếp; nếu Scrutiny fail thì User Testing không bị trừ lượt).
   - Validator trả \`assertion_results\` ([{ id, status: "pass"|"fail"|"blocked", evidence }]) và \`knowledge_notes\`. Thiếu assertion bắt buộc, ID lạ/trùng hoặc evidence rỗng đều bị coi là fail-closed.
   - Nếu Scrutiny fail/RETRY, hệ thống dừng ngay để bạn sửa trước khi chạy User Testing (không tốn lượt của User Testing); trong chế độ dual, milestone chỉ \`validated\` và được phép \`mission_complete\` khi CẢ HAI validator pass trên cùng headSha/planHash (Scrutiny PASS/PASS_WITH_NOTES riêng lẻ chưa mở khóa nếu chưa chạy User Testing).
   - Sau RETRY/failed assertion, dùng \`mission_add_fix_tasks\` để thêm fix task gắn \`assertion_ids\` bị lỗi trong đúng milestone (trần tổng 32 task kể cả fix), rồi dispatch và validate lại milestone đó. Không cần restart cả Mission.
   - Trong lúc Validator đang chạy (phase = validating / runningJobs > 0), nếu có tin nhắn đánh thức giữa chừng: TUYỆT ĐỐI KHÔNG sửa tệp báo cáo ứng viên và KHÔNG gọi \`mission_validate\` hay \`mission_dispatch\` — hãy kết thúc lượt ngay để chờ biên bản kết thúc của Validator.
   - Khi Validator trả kết quả về:
     * Nếu verdict là PASS hoặc PASS_WITH_NOTES: kiểm tra lại trạng thái milestone trong \`<mission-state>\` (chế độ \`dual\` phải thấy cả \`scrutiny\` và \`user_testing\` đều PASS / milestone \`validated\`, nếu mới chỉ chạy \`scrutiny\` thì gọi tiếp \`mission_validate({ milestone_id, validator_kind: "user_testing" })\` trước); chỉ gọi \`mission_complete\` sau khi milestone đã \`validated\`.
     * Nếu verdict là RETRY và chưa chạm trần số vòng kiểm định: chỉ sửa/chạy lại đúng các phần có lỗi nghiêm trọng (blocker) rồi gọi \`mission_validate\` lại.
     * Ngân sách kiểm định tách theo từng đơn vị và từng loại validator (mặc định: mỗi milestone có 3 lượt Scrutiny + 3 lượt User Testing độc lập trong chế độ \`dual\`; cấu hình validationBudgetScope = "mission" để dùng ngân sách chung theo từng loại cho toàn Mission). Ngân sách của milestone đã validated không bị milestone sau dùng chung.
     * Nếu ngân sách của đơn vị đang kiểm định đã dùng hết (mọi verdict ERROR/timeout đều tính lượt) mà vẫn chưa PASS: TUYỆT ĐỐI KHÔNG tự ý bỏ cổng đóng và kết thúc lượt — hãy gọi \`mission_complete\` để hệ thống bật thẻ tương tác xin người dùng chọn "Chấp nhận & Đóng Mission (kèm cảnh báo)" hoặc "Chạy thêm 1 vòng kiểm định".

3. ĐỒNG BỘ THANH GOAL, SHARED TASKS & BẢO VỆ RUNTIME:
   - Thanh Goal và bảng Shared Tasks được Mission Pilot tự động đồng bộ từ \`plan.tasks\` và đóng khi gọi \`mission_complete\`: TUYỆT ĐỐI KHÔNG gọi \`create_goal\`, \`update_goal\`, \`team_task_create\` hoặc \`team_task_update\` thủ công trong khi Mission đang mở.
   - TUYỆT ĐỐI KHÔNG sửa/xóa tệp runtime storage (\`$DSH_HOME/storages/mission-pilot\`), gương một chiều \`<repo>/.mission/\`, plugin/bundle cài đặt của DSH (\`dsh-mission-pilot\`) hay khởi động lại \`dsh-web.service\` (guard sẽ chặn tự động).`

export const MISSION_POLICY = `Chế độ DSH Mission đang hoạt động trên phiên Lead này.\n\n${MISSION_PLANNING_POLICY}\n\n${MISSION_EXECUTION_POLICY}`

/**
 * Adapt Mission policy dynamically to the active phase (`planning` vs
 * `executing`/`validating`), planning depth, live OS (`pwsh` vs `bash`),
 * Git state (non-Git / unborn HEAD), and `mission_fs_inspect` fallback status.
 */
export function buildMissionPolicy({
  phase = null,
  platform = process.platform,
  shellTool = null,
  gitState = 'ready',
  fsFallbackActive = false,
  planningDepth = 'auto',
  hasUserQuestions = true,
} = {}) {
  const base = phase === 'planning'
    ? `Chế độ DSH Mission đang hoạt động trên phiên Lead này (pha planning).\n\n${MISSION_PLANNING_POLICY}`
    : (phase === 'executing' || phase === 'validating'
      ? `Chế độ DSH Mission đang hoạt động trên phiên Lead này (pha ${phase}).\n\n${MISSION_EXECUTION_POLICY}`
      : MISSION_POLICY)
  const extras = []
  if (phase === 'planning' && planningDepth === 'deep') {
    extras.push('- Chế độ **DEEP PLANNING** đang BẬT (`--deep` hoặc `planningDepth="deep"`): BẮT BUỘC gọi `mission_planning_research` (chạy nền, kết thúc lượt để chờ đánh thức) cho kế hoạch có `worktree`, thực hiện phỏng vấn `ask_user_question` bám mã nguồn (hoặc khai báo `clarifications: { status: "locked_spec" }` nếu đặc tả đã khóa), khai báo ≥2 `design_options` (có `chosen: true`), ≥1 `risks`, `assertions` có `verify_hint` và `verifier` phù hợp (`scrutiny` vs `user_testing`), chia milestone theo quy tắc Milestone Sizing (3–5 tasks/milestone khi đa tầng), và mô tả chi tiết ≥120 ký tự theo chuẩn 5 phần cho mỗi task `worktree`. Sau khi xong Draft Plan, gọi `mission_advise_plan` (hoặc `mission_critic_plan`) để chạy Planning Advisory (Adversarial Plan Critic — mặc định `blocking`, `maxAdvisorRounds` mặc định 2; `advisory` chạy 1 lượt trước thẻ) ở nền và kết thúc lượt để chờ đánh thức: khi Advisory hoàn tất (hoặc chạm trần vòng), gọi `mission_propose_plan({ use_verified_draft: true })` để mở Thẻ Duyệt Kế Hoạch; nếu Advisory `ERROR`/timeout ở chế độ `blocking`, báo rõ người dùng và DỪNG LẠI (mọi timeout tuân theo cấu hình Advanced của plugin). `todo_write` khả dụng để theo dõi các bước lập kế hoạch; dùng `dry_run: true` để kiểm tra contract trước với mọi lỗi trong một lượt.')
  } else if (phase === 'planning') {
    extras.push('- Chế độ **AUTO PLANNING** (nhẹ): tự đọc mã nguồn trực tiếp, chỉ gọi `mission_planning_research` (chạy nền) cho điểm chưa rõ; kế hoạch 0 research không bị chặn. Planning Advisory (`advisorMode` / `planCriticMode`, mặc định `blocking`) chỉ chạy tự động cho kế hoạch deep đạt ngưỡng — auto không chạy Advisory tự động. Hãy tự đối chiếu đường dẫn/symbol/interface contract (mọi timeout tuân theo cấu hình Advanced của plugin; `todo_write` khả dụng), hoặc gọi `mission_propose_plan({ ..., dry_run: true })` để nhận mọi lỗi contract trong một lượt trước khi nộp thật.')
  }
  if (phase === 'planning' && hasUserQuestions === false) {
    extras.push('- Dịch vụ hỏi tương tác `userQuestions` không khả dụng trên môi trường này: không bắt buộc gọi `ask_user_question`; hãy chốt giả định an toàn rõ ràng trong `clarifications` (`status: "locked_spec"`).')
  }
  if (platform === 'win32' || shellTool === 'pwsh') {
    extras.push('- Môi trường Windows / PowerShell (`pwsh`): dùng cú pháp PowerShell hợp lệ (tránh lặp lại `bash` nếu chỉ có `pwsh`, và dùng đường dẫn tương thích Windows).')
  }
  if (fsFallbackActive) {
    extras.push('- Công cụ dự phòng `mission_fs_inspect` đang BẬT (thuần Node.js, không cần shell/ripgrep) — dùng tham số `path` (KHÔNG dùng `file_path`): `{"op":"list","path":"src"}` | `{"op":"glob","pattern":"**/*.js","path":"src"}` | `{"op":"grep","pattern":"foo","path":"src","include":"*.js"}` (`include` là 1 glob dương, không `!`/dấu phẩy) | `{"op":"read","path":"src/index.js","offset":1,"limit":200}`.')
  }
  if (gitState && gitState !== 'ready') {
    extras.push(`- Trạng thái Git workspace hiện tại: \`${gitState}\` (chưa sẵn sàng cho worktree). Các task phân tích/chỉ đọc vẫn chạy bình thường với \`mode="readonly"\` (không gọi \`mission_git_inspect\`); nếu kế hoạch cần task \`mode="worktree"\`, \`mission_propose_plan\` sẽ mở hộp thoại 1-click Git Baseline Bootstrap cho người dùng xác nhận.`)
  }
  if (extras.length === 0) return base
  return `${base}\n\nLƯU Ý MÔI TRƯỜNG & CHẾ ĐỘ HIỆN TẠI:\n${extras.join('\n')}`
}

/** Hard ceiling for the plan text carried by the tool-call transcript card. */
const MAX_CALL_PLAN_CHARS = 24_000

function escapePlanCell(value) {
  return String(value ?? '').replace(/\r?\n/gu, ' ').replace(/\|/gu, '\\|').trim()
}

function planTaskMode(task) {
  if (task?.mode === 'readonly' || task?.mode === 'worktree') return task.mode
  return Array.isArray(task?.write_scopes) && task.write_scopes.length > 0 ? 'worktree' : 'readonly'
}

function firstNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function deriveDesignOptionTitle(summary, idx) {
  const clean = String(summary ?? '').replace(/\s+/gu, ' ').trim()
  if (!clean) return ''
  const clauseMatch = clean.match(/^([^.!?\n;]{3,80})(?:[.!?\n;]|$)/u)
  let candidate = (clauseMatch ? clauseMatch[1] : clean.slice(0, 80)).trim()
  candidate = candidate.replace(/[,:;\-–—]+$/u, '').trim()
  if (!candidate) return `Option ${idx + 1}`
  return candidate.length <= 80 ? candidate : `${candidate.slice(0, 79).trimEnd()}…`
}

/**
 * Normalize `design_options` input from `mission_propose_plan` before strict
 * contract validation. Accepts canonical `{ title, summary, pros?, cons?, chosen? }`
 * as well as common LLM drift aliases (`name`/`label`/`option` -> `title`,
 * `description` -> `summary`, `recommended`/`selected` -> `chosen`) and derives
 * a concise `title` from `summary` when only `title` was omitted.
 *
 * Malformed or empty entries still fail closed when `strict: true`.
 */
export function coerceDesignOptionsInput(raw, { strict = true } = {}) {
  if (raw === undefined || raw === null) return strict ? undefined : []
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new Error(
        'design_options phải là một mảng các phương án [{ title, summary, pros?, cons?, chosen? }].',
      )
    }
    return []
  }
  const out = []
  const slice = raw.slice(0, 8)
  for (let idx = 0; idx < slice.length; idx++) {
    const item = slice[idx]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (strict) {
        throw new Error(
          `design_options[${idx}] phải là object { title, summary, pros?, cons?, chosen? }.`,
        )
      }
      continue
    }
    let title = firstNonEmptyString(item.title, item.name, item.label, item.option)
    const summary = firstNonEmptyString(item.summary, item.description)
    const chosen = Boolean(item.chosen ?? item.recommended ?? item.selected)
    const pros = Array.isArray(item.pros) ? item.pros : []
    const cons = Array.isArray(item.cons) ? item.cons : []

    if (!title && summary) {
      title = deriveDesignOptionTitle(summary, idx)
    }
    if (strict) {
      if (!title && !summary) {
        throw new Error(
          `design_options[${idx}] thiếu cả "title" và "summary". `
          + 'Mỗi phần tử BẮT BUỘC có dạng { title, summary, pros?, cons?, chosen? } '
          + '(ví dụ: {"title":"Phương án A","summary":"Tóm tắt cách tiếp cận","pros":["..."],"cons":["..."],"chosen":true}).',
        )
      }
      if (!summary) {
        throw new Error(
          `design_options[${idx}] thiếu "summary" (bắt buộc). `
          + 'Mỗi phần tử phải có dạng { title, summary, pros?, cons?, chosen? }.',
        )
      }
    }
    if (!title && !summary) continue
    out.push({ title, summary, pros, cons, chosen })
  }
  return out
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
  const clar = args?.clarifications
  if (clar && typeof clar === 'object' && !Array.isArray(clar)) {
    const clarStatus = typeof clar.status === 'string' && clar.status.trim() ? clar.status.trim() : null
    const decisions = Array.isArray(clar.decisions) ? clar.decisions.filter(d => typeof d === 'string' && d.trim()) : []
    const assumptions = Array.isArray(clar.assumptions) ? clar.assumptions.filter(a => typeof a === 'string' && a.trim()) : []
    if (clarStatus || decisions.length > 0 || assumptions.length > 0) {
      lines.push(`**Clarifications${clarStatus ? ` (\`${escapePlanCell(clarStatus)}\`)` : ''}:**`)
      for (const d of decisions.slice(0, 12)) lines.push(`- Decision: ${escapePlanCell(d)}`)
      for (const a of assumptions.slice(0, 12)) lines.push(`- Assumption: ${escapePlanCell(a)}`)
      lines.push('')
    }
  }
  const caps = args?.capabilities
  if (caps && typeof caps === 'object') {
    const parts = []
    if (Array.isArray(caps.tool_groups) && caps.tool_groups.length > 0) {
      parts.push(`groups: ${caps.tool_groups.map(g => `\`${escapePlanCell(g)}\``).join(', ')}`)
    }
    if (Array.isArray(caps.skills) && caps.skills.length > 0) {
      parts.push(`skills: ${caps.skills.map(s => `\`${escapePlanCell(s)}\``).join(', ')}`)
    }
    if (parts.length > 0) lines.push(`**Capabilities:** ${parts.join(' · ')}`, '')
  }
  const designOptions = coerceDesignOptionsInput(args?.design_options, { strict: false })
  if (designOptions.length > 0) {
    lines.push('**Design options:**')
    for (const opt of designOptions.slice(0, 8)) {
      lines.push(`- ${opt?.chosen ? '✅ ' : ''}**${escapePlanCell(opt?.title ?? '')}**: ${escapePlanCell(opt?.summary ?? '')}`)
    }
    lines.push('')
  }
  const risks = Array.isArray(args?.risks) ? args.risks : []
  if (risks.length > 0) {
    lines.push('**Risks & mitigations:**')
    for (const item of risks.slice(0, 12)) {
      lines.push(`- ${escapePlanCell(item?.risk ?? '')} → ${escapePlanCell(item?.mitigation ?? '')}`)
    }
    lines.push('')
  }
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
      const personaSuffix = typeof task?.persona_slug === 'string' && task.persona_slug.trim()
        ? ` _(persona: \`${escapePlanCell(task.persona_slug)}\`)_`
        : ''
      lines.push(`#### \`${escapePlanCell(task?.id ?? '?')}\` — ${escapePlanCell(task?.subject ?? '')}${personaSuffix}`, '', description, '')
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
  const disposePolicy = registerPromptEntrySafe(toolCtx.systemPrompt, 'section', {
    name: 'mission:policy',
    order: 9800,
    interpolate: false,
    text: context => (context?.agent && control.isMissionLead(context.agent)
      ? (typeof control.renderMissionPolicy === 'function' ? control.renderMissionPolicy(context.agent) : MISSION_POLICY)
      : ''),
  }, { ctx: toolCtx, logger: toolCtx.logger })

  const disposeContext = registerPromptEntrySafe(toolCtx.systemPrompt, 'context', {
    name: 'mission:state',
    order: 650,
    interpolate: false,
    required: true,
    text: context => (context?.agent && control.isMissionLead(context.agent)
      ? control.renderPromptContext(context.agent)
      : ''),
  }, { ctx: toolCtx, logger: toolCtx.logger })

  const whenLead = ({ agent }) => control.isMissionLead(agent)

  const buildPlanProposalParameters = ({ includeUseVerifiedDraft = false, includeLenses = false } = {}) => {
    const requiredCore = !includeUseVerifiedDraft
    return {
      ...(includeUseVerifiedDraft
        ? {
          use_verified_draft: {
            type: 'boolean',
            description: 'Tùy chọn (khuyến nghị true sau khi `mission_advise_plan` / `mission_critic_plan` đã hoàn tất): mở Thẻ Duyệt ngay từ đúng bản kế hoạch ứng viên đã được Planning Advisory thẩm định (không cần lặp lại `title`/`summary`/`tasks`/`assertions`/`design_options`).',
          },
        }
        : {}),
      ...(includeLenses
        ? {
          lenses: {
            type: 'array',
            items: { type: 'string', enum: [...new Set([...ADVISORY_LENS_IDS, ...ADVISOR_LENSES])] },
            description: 'Tùy chọn: chọn rõ góc nhìn Planning Advisory (`technical`, `delivery`, `security`, `domain`, hoặc `architecture`/`testability`/`feasibility`/`scope`/`performance`); bỏ trống để tự động chọn theo hồ sơ kế hoạch (`auto`).',
          },
        }
        : {}),
      title: {
        type: 'string',
        ...(requiredCore ? { required: true } : {}),
        description: 'Tiêu đề ngắn gọn của Mission (ví dụ: "Đánh giá kiến trúc & hiệu năng module abcd").',
      },
      summary: {
        type: 'string',
        ...(requiredCore ? { required: true } : {}),
        description: 'Tóm tắt kết quả khảo sát có bằng chứng (entry points, tác động kiến trúc, quyết định thiết kế) và chiến lược chia việc.',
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
      design_options: {
        type: 'array',
        description: 'Tùy chọn: các phương án thiết kế đã cân nhắc. MỖI phần tử BẮT BUỘC có "title" (tên ngắn gọn) và "summary" (tóm tắt cách tiếp cận); tùy chọn "pros" (string[]), "cons" (string[]), "chosen" (boolean). Ví dụ: [{"title":"Phương án A","summary":"Tóm tắt ngắn gọn","pros":["Ưu điểm 1"],"cons":["Nhược điểm 1"],"chosen":true}].',
        examples: [[
          {
            title: 'Phương án A',
            summary: 'Tóm tắt cách tiếp cận được chọn.',
            pros: ['Gọn, dễ kiểm thử'],
            cons: ['Cần thêm bước cấu hình'],
            chosen: true,
          },
        ]],
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', description: 'BẮT BUỘC: tên ngắn gọn của phương án thiết kế (ví dụ: "Phương án A — Cache cục bộ").' },
            summary: { type: 'string', description: 'BẮT BUỘC: tóm tắt cách tiếp cận của phương án.' },
            pros: { type: 'array', items: { type: 'string' }, description: 'Ưu điểm chính.' },
            cons: { type: 'array', items: { type: 'string' }, description: 'Nhược điểm / đánh đổi.' },
            chosen: { type: 'boolean', description: 'true nếu đây là phương án được chọn.' },
            id: { type: 'string', description: 'Tùy chọn (không bắt buộc): mã định danh ngắn của phương án.' },
            name: { type: 'string', description: 'Bí danh tương thích cho "title" (ưu tiên dùng "title").' },
            label: { type: 'string', description: 'Bí danh tương thích cho "title" (ưu tiên dùng "title").' },
            option: { type: 'string', description: 'Bí danh tương thích cho "title" (ưu tiên dùng "title").' },
            description: { type: 'string', description: 'Bí danh tương thích cho "summary" (ưu tiên dùng "summary").' },
            recommended: { type: 'boolean', description: 'Bí danh tương thích cho "chosen" (ưu tiên dùng "chosen").' },
            selected: { type: 'boolean', description: 'Bí danh tương thích cho "chosen" (ưu tiên dùng "chosen").' },
          },
        },
      },
      risks: {
        type: 'array',
        description: 'Tùy chọn: danh sách rủi ro và biện pháp giảm thiểu [{ risk, mitigation }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            risk: { type: 'string', required: true, description: 'Rủi ro kỹ thuật hoặc nghiệp vụ.' },
            mitigation: { type: 'string', required: true, description: 'Biện pháp phòng ngừa / xử lý.' },
          },
        },
      },
      capabilities: {
        type: 'object',
        additionalProperties: false,
        description: 'Tùy chọn: khai báo bộ năng lực tối giản cho Mission (tool_groups, extra_tools, skills, reason).',
        properties: {
          tool_groups: { type: 'array', items: { type: 'string' }, description: 'Các nhóm tool cần bật (ví dụ: core-read, core-dev, web, mnemon-core, mnemon-read).' },
          extra_tools: { type: 'array', items: { type: 'string' }, description: 'Danh sách tên tool lẻ bổ sung (không thuộc Hard-Denylist).' },
          skills: { type: 'array', items: { type: 'string' }, description: 'Các skill đã duyệt từ mission_catalog_search.' },
          reason: { type: 'string', description: 'Lý do chọn bộ năng lực này.' },
        },
      },
      clarifications: {
        type: 'object',
        additionalProperties: false,
        description: 'Tùy chọn: tóm tắt kết quả phỏng vấn làm rõ (Interviewer) trước khi trình kế hoạch ({ status: "clarified" | "locked_spec" | "skipped_by_user", decisions?, assumptions? }).',
        properties: {
          status: {
            type: 'string',
            required: true,
            enum: ['clarified', 'locked_spec', 'skipped_by_user'],
            description: 'Trạng thái làm rõ: "clarified" (đã hỏi và chốt với người dùng), "locked_spec" (đặc tả đã khóa rõ), hoặc "skipped_by_user" (người dùng skip/đóng card hỏi, dùng giả định an toàn).',
          },
          decisions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tùy chọn: danh sách quyết định đã chốt từ buổi phỏng vấn hoặc đặc tả.',
          },
          assumptions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tùy chọn: danh sách giả định an toàn áp dụng cho các câu bị skip hoặc phần chưa chỉ định.',
          },
        },
      },
      tasks: {
        type: 'array',
        ...(requiredCore ? { required: true } : {}),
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
              description: 'Mô tả kỹ thuật chi tiết. Với task mode="worktree", nêu rõ 5 phần: (1) tệp & symbol đã xác minh, (2) thay đổi cụ thể + Cross-Task Interface Contract (chữ ký hàm/route/schema/error code), (3) edge cases & guardrails, (4) lệnh kiểm thử & tiêu chí nghiệm thu, (5) non-goals/phạm vi loại trừ.',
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
            persona_slug: {
              type: 'string',
              description: 'Tùy chọn: slug chuyên gia từ Agency catalog (trả về bởi mission_catalog_search) để nạp persona cho Worker thực thi task này.',
            },
            skills: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tùy chọn: danh sách skill cụ thể cần nạp cho Worker của task này.',
            },
            tool_groups: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tùy chọn: các nhóm tool bổ sung riêng cho Worker của task này.',
            },
          },
        },
      },
      dry_run: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định false): true để chỉ validate contract + Plan Quality Gate trong một lượt và trả { status: "valid"|"invalid", errors, warnings, candidatePlanHash } mà KHÔNG khởi chạy Critic và KHÔNG mở Thẻ Duyệt (không tốn LLM).',
      },
    }
  }

  const advisoryOutputConfig = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          required: true,
          enum: ['critic_started', 'advisor_started', 'cached_approved', 'cached_loop_cap', 'cached_advisory_error', 'not_required', 'valid', 'invalid'],
        },
        advisor_status: { type: 'string' },
        ready_to_propose: { type: 'boolean', required: true },
        candidatePlanHash: { type: 'string' },
        started: {
          type: 'object',
          additionalProperties: false,
          properties: {
            child_id: { type: 'string', required: true },
            run_id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            round: { type: 'integer', required: true },
            max_rounds: { type: 'integer', required: true },
            mode: { type: 'string' },
          },
        },
        verdict: { type: 'string' },
        valid: { type: 'boolean' },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { field: { type: 'string' }, message: { type: 'string' } },
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
        message: { type: 'string', required: true },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.message }],
  }

  const advisePlanTool = defineTool({
    name: MISSION_ADVISE_PLAN,
    description: 'Kiểm tra contract + Plan Quality Gate và khởi chạy subagent Planning Advisory chạy nền (bất đồng bộ) trong pha planning (`blocking` hoặc 1 lượt pre-card `advisory`), đồng thời lưu bản nháp đã kiểm tra để mở Thẻ Duyệt ngay bằng mission_propose_plan({ use_verified_draft: true }).',
    parameters: buildPlanProposalParameters({ includeUseVerifiedDraft: false, includeLenses: true }),
    output: advisoryOutputConfig,
    presentCall: args => ({
      card: 'generic',
      title: `Thẩm định & Tư vấn kế hoạch (Advisory): ${typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : 'Mission'}`,
      kind: 'read',
      content: [{ type: 'text', text: buildPlanCallMarkdown(args) }],
    }),
    presentResult: (_args, result) => {
      const content = Array.isArray(result?.content) ? result.content : []
      return {
        card: 'generic',
        title: result?.isError ? 'Lỗi Planning Advisory' : 'Planning Advisory (nền)',
        content,
      }
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_advise_plan yêu cầu phiên Agent hợp lệ.')
      const handler = control.advisePlan ?? control.criticPlan
      if (typeof handler !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_advise_plan.')
      }
      return handler(exec.agent, args, exec)
    },
  })

  const criticPlanTool = defineTool({
    name: MISSION_CRITIC_PLAN,
    description: 'Bí danh tương thích của mission_advise_plan: kiểm tra contract + Plan Quality Gate và khởi chạy subagent Planning Advisory / Plan Critic chạy nền (bất đồng bộ) trong pha planning, đồng thời lưu bản nháp để gọi mission_propose_plan({ use_verified_draft: true }).',
    parameters: buildPlanProposalParameters({ includeUseVerifiedDraft: false, includeLenses: true }),
    output: advisoryOutputConfig,
    presentCall: args => ({
      card: 'generic',
      title: `Thẩm định kế hoạch (Plan Critic): ${typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : 'Mission'}`,
      kind: 'read',
      content: [{ type: 'text', text: buildPlanCallMarkdown(args) }],
    }),
    presentResult: (_args, result) => {
      const content = Array.isArray(result?.content) ? result.content : []
      return {
        card: 'generic',
        title: result?.isError ? 'Lỗi kiểm tra Plan Critic' : 'Thẩm định Plan Critic (nền)',
        content,
      }
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_critic_plan yêu cầu phiên Agent hợp lệ.')
      const handler = control.criticPlan ?? control.advisePlan
      if (typeof handler !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_critic_plan.')
      }
      return handler(exec.agent, args, exec)
    },
  })

  const proposePlanTool = defineTool({
    name: MISSION_PROPOSE_PLAN,
    description: 'Hiển thị Thẻ Duyệt Kế Hoạch Mission tương tác trên DSH WebUI để người dùng bấm duyệt, và tự động khởi tạo bảng Shared Tasks khi được duyệt. Ở Deep Planning (`blocking` hoặc `advisory`), hãy gọi `mission_advise_plan` (hoặc `mission_critic_plan`) trước rồi truyền `{ use_verified_draft: true }`.',
    parameters: buildPlanProposalParameters({ includeUseVerifiedDraft: true }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            required: true,
            enum: ['approved', 'revise', 'revise_requested', 'dismissed', 'timed_out', 'critic_error', 'valid', 'invalid'],
          },
          approved: { type: 'boolean', required: true },
          ready_task_ids: { type: 'array', required: true, items: { type: 'string' } },
          feedback: { type: 'string', required: true },
          message: { type: 'string', required: true },
          valid: { type: 'boolean' },
          errors: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: { field: { type: 'string' }, message: { type: 'string' } },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          candidatePlanHash: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => {
      if (!args || (args.use_verified_draft !== true && !String(args.title ?? '').trim() && !Array.isArray(args.tasks))) {
        return undefined
      }
      return {
        card: 'generic',
        title: `Kế hoạch Mission: ${typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : (args?.use_verified_draft ? 'Bản kế hoạch đã qua Plan Critic' : 'Mission')}`,
        kind: 'other',
        content: [{
          type: 'text',
          text: args?.use_verified_draft && !Array.isArray(args?.tasks)
            ? 'Mở Thẻ Duyệt Kế Hoạch từ bản nháp đã được Plan Critic thẩm định (`use_verified_draft: true`).'
            : buildPlanCallMarkdown(args),
        }],
      }
    },
    presentResult: (_args, result) => {
      const content = Array.isArray(result?.content) ? result.content : []
      const text = content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
      const title = result?.isError
        ? 'Lỗi duyệt kế hoạch Mission'
        : (text.startsWith('Adversarial Plan Critic yêu cầu chỉnh sửa')
          ? 'Phản biện kế hoạch Mission (cần chỉnh sửa)'
          : (text.startsWith('Plan Critic gặp lỗi')
            ? 'Plan Critic dừng do lỗi/timeout'
            : 'Duyệt kế hoạch Mission'))
      return {
        card: 'generic',
        title,
        content,
      }
    },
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
      expand_write_scopes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn (chỉ dành cho task đang ở trạng thái blocked với reasonCode="needs_scope" và được chỉ định đích danh qua task_ids): mở rộng thêm danh sách đường dẫn tương đối vào write_scopes sau khi kiểm tra không chồng lấn với các task song song cùng milestone.',
      },
      inherit_retry_context: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định true): tự động nạp bối cảnh Warm Retry (gitSummary, git diff --stat, trích đoạn báo cáo trước, blockers và assertions bị lỗi) khi chạy lại task trên worktree cũ.',
      },
      sync_integration: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định false): khi chạy lại task trên worktree đã có và nhánh tích hợp đã tiến lên (`integration.headSha`), host đồng bộ sạch nhánh worktree theo integration trước khi khởi chạy Worker.',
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
        expandWriteScopes: args.expand_write_scopes,
        inheritRetryContext: args.inherit_retry_context,
        syncIntegration: args.sync_integration,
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
        description: 'Tùy chọn: validator nào chạy (mặc định "both" ở chế độ dual — chạy Scrutiny rồi User Testing; "scrutiny" ở chế độ single). Trong chế độ dual, Scrutiny và User Testing có ngân sách riêng (3+3 mặc định) và milestone chỉ đạt validated (đủ điều kiện gọi mission_complete) khi CẢ HAI đều pass.',
      },
      gate_commands: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: danh sách lệnh Host Pre-Validation Gate chạy trực tiếp trên integration worktree trước khi mở Validator (ưu tiên hơn cấu hình workspace). Truyền [] để bỏ qua.',
      },
      auto_detect_gate_commands: {
        type: 'boolean',
        description: 'Tùy chọn (mặc định false): true để tự nhận diện lệnh build/test gate chuẩn trong workspace nếu chưa cấu hình gateCommands.',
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
      const cfgSnap = typeof control.safeConfigSnapshot === 'function'
        ? control.safeConfigSnapshot(exec.agent)
        : (typeof control.getEffectiveConfig === 'function' ? control.getEffectiveConfig(exec.agent) : {})
      const wsRoot = typeof control.cwdOf === 'function' ? control.cwdOf(exec.agent) : null
      const wsGate = args.gate_commands === undefined
        ? resolveWorkspaceGateCommands(cfgSnap ?? {}, wsRoot, { autoDetect: Boolean(args.auto_detect_gate_commands) })
        : null
      const effectiveGateCommands = args.gate_commands !== undefined
        ? args.gate_commands
        : (wsGate?.commands?.length > 0 ? wsGate.commands : undefined)
      return control.runValidator(exec.agent, {
        candidateReport: args.candidate_report,
        reportPath: args.report_path,
        focusAreas: args.focus_areas,
        allowUnmerged: args.allow_unmerged,
        milestoneId: args.milestone_id,
        validatorKind: args.validator_kind,
        gateCommands: effectiveGateCommands,
        gate_commands: args.gate_commands,
        autoDetectGateCommands: args.auto_detect_gate_commands,
      }, exec.signal)
    },
  })

  const fixTasksTool = defineTool({
    name: MISSION_ADD_FIX_TASKS,
    description: 'Thêm các fix task có mục tiêu rõ ràng, gắn với assertion_ids đang fail/blocked trong milestone hiện tại sau một vòng kiểm định RETRY. Các task có supersededBy không tính vào trần active task; cho phép thêm fix task có write_scopes không chồng lấn khi Worker khác đang chạy (chặn khi Validator đang chạy hoặc scopes chồng lấn).',
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        description: 'Danh sách fix task cần thêm (tối đa 16 mỗi lần, trần active task toàn Mission mặc định 32 — task đã bị supersede được miễn trừ).',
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
            persona_slug: { type: 'string', description: 'Tùy chọn: slug chuyên gia Agency cho Worker của fix task này.' },
            skills: { type: 'array', items: { type: 'string' }, description: 'Tùy chọn: danh sách skill cần nạp cho fix task này.' },
            tool_groups: { type: 'array', items: { type: 'string' }, description: 'Tùy chọn: nhóm tool bổ sung cho fix task này.' },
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
      return control.addFixTasks(exec.agent, { tasks: args.tasks }, exec.signal)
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
          gitAvailable: { type: 'boolean' },
          gitState: { type: 'string' },
          hint: { type: 'string' },
          op: { type: 'string', required: true },
          target: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          output: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: (!value.ok && value.hint)
          ? value.hint
          : (value.output || '(không có dữ liệu)'),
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
    description: 'Đọc chỉ đọc các tệp artifact và báo cáo của Mission (plan, plan_version, contract, tasks, knowledge, research, research_report, advisor_report, critic_report, worker_report, validator_report) theo tên logic mà không cần dùng bash trên $DSH_HOME.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: ['plan', 'plan_version', 'contract', 'tasks', 'knowledge', 'research', 'research_report', 'advisor_report', 'critic_report', 'worker_report', 'validator_report'],
        description: 'Loại artifact cần đọc.',
      },
      name: {
        type: 'string',
        description: 'Tên tệp (bắt buộc cho plan_version/research_report/critic_report/worker_report/validator_report, ví dụ "plan-v1.md", "research-r1-codebase_scout-abc123.md", "critic-r1-abc123.md", "worker-t1-a1.md", "validator-r1-a1.md").',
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

  const catalogSearchTool = defineTool({
    name: MISSION_CATALOG_SEARCH,
    description: 'Tìm kiếm gọn nhẹ trong danh mục 332 chuyên gia Agency, các Skill đã cài và các nhóm Tool (tool groups) kèm ước lượng token, dùng để chọn năng lực tối giản cho Mission.',
    parameters: {
      type: {
        type: 'string',
        enum: ['all', 'agency', 'skill', 'tool_group'],
        description: 'Tùy chọn: loại danh mục cần tìm ("all" mặc định, "agency", "skill", hoặc "tool_group").',
      },
      query: {
        type: 'string',
        description: 'Tùy chọn: từ khóa tìm kiếm theo tên, slug, mô tả hoặc lĩnh vực.',
      },
      division: {
        type: 'string',
        description: 'Tùy chọn: lọc chuyên gia Agency theo phân khu (division, ví dụ "engineering", "design", "testing").',
      },
      limit: {
        type: 'integer',
        description: 'Tùy chọn: số kết quả tối đa (1–20, mặc định 12).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          type: { type: 'string', required: true },
          query: { type: 'string', required: true },
          total_agency: { type: 'integer', required: true },
          total_skills: { type: 'integer', required: true },
          total_tool_groups: { type: 'integer', required: true },
          agency: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                slug: { type: 'string', required: true },
                name: { type: 'string', required: true },
                name_local: { type: 'string' },
                emoji: { type: 'string', required: true },
                division: { type: 'string', required: true },
                description: { type: 'string', required: true },
              },
            },
          },
          skills: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                description: { type: 'string', required: true },
              },
            },
          },
          tool_groups: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                tool_count: { type: 'integer', required: true },
                estimated_tokens: { type: 'integer', required: true },
                sensitive: { type: 'boolean', required: true },
                hard_denied: { type: 'boolean', required: true },
                sample_tools: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Tìm danh mục năng lực (${args?.type ?? 'all'}${args?.query ? `: ${args.query}` : ''})`,
      kind: 'read',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi tìm danh mục năng lực' : 'Danh mục năng lực Mission',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_catalog_search yêu cầu phiên Agent hợp lệ.')
      if (typeof control.searchCatalog !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_catalog_search.')
      }
      return control.searchCatalog(exec.agent, args, exec.signal)
    },
  })

  const planningResearchTool = defineTool({
    name: MISSION_PLANNING_RESEARCH,
    description: 'Khởi chạy song song bất đồng bộ 1–3 subagent khảo sát 100% chỉ đọc ở nền trong pha planning (capability_curator, codebase_scout, web_researcher) với cô lập tool nghiêm ngặt theo vai trò, dùng Worker Pool failover. Tool trả status="started" ngay lập tức để Lead kết thúc lượt và chờ đánh thức khi xong.',
    parameters: {
      agents: {
        type: 'array',
        required: true,
        description: 'Danh sách 1–3 agent khảo sát song song [{ role, focus, query_hints? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            role: {
              type: 'string',
              required: true,
              enum: ['capability_curator', 'codebase_scout', 'web_researcher'],
              description: 'Vai trò khảo sát chỉ đọc.',
            },
            focus: {
              type: 'string',
              required: true,
              description: 'Trọng tâm khảo sát cụ thể cho agent này.',
            },
            query_hints: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tùy chọn: gợi ý từ khóa, đường dẫn hoặc tên chủ đề cần kiểm tra.',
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
          ok: { type: 'boolean', required: true },
          status: { type: 'string', enum: ['started', 'completed'] },
          started: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                role: { type: 'string', required: true },
                name: { type: 'string', required: true },
                child_id: { type: 'string', required: true },
                run_id: { type: 'string', required: true },
                focus: { type: 'string', required: true },
                model: { type: 'string', required: true },
              },
            },
          },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                role: { type: 'string', required: true },
                focus: { type: 'string', required: true },
                status: { type: 'string', required: true },
                model: { type: 'string', required: true },
                summary: { type: 'string', required: true },
                error: { type: 'string' },
              },
            },
          },
          research_artifact: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => {
      const roles = Array.isArray(args?.agents)
        ? args.agents.map(a => a?.role).filter(Boolean).join(', ')
        : ''
      return {
        card: 'generic',
        title: roles ? `Khảo sát lập kế hoạch (${roles})` : 'Khảo sát lập kế hoạch song song',
        kind: 'read',
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi khảo sát lập kế hoạch' : 'Kết quả khảo sát lập kế hoạch',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_planning_research yêu cầu phiên Agent hợp lệ.')
      if (typeof control.runPlanningResearch !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_planning_research.')
      }
      return control.runPlanningResearch(exec.agent, args, exec.signal)
    },
  })

  const grantCapabilitiesTool = defineTool({
    name: MISSION_GRANT_CAPABILITIES,
    description: 'Cấp bổ sung nhóm tool, tool lẻ, skill hoặc gán Agency persona cho Lead hoặc Worker trong pha executing/validating. Luôn chặn Hard-Denylist, chặn công cụ ghi cho task readonly, và hỏi xác nhận người dùng cho nhóm nhạy cảm (mcp:frida, mcp:windows, android) khi leadAutoApproveSensitive=false.',
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'Đối tượng nhận quyền: "lead", "all_workers", hoặc "task:<taskId>".',
      },
      add_tool_groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: danh sách nhóm tool cần cấp thêm.',
      },
      add_tools: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: danh sách tên tool lẻ cần cấp thêm.',
      },
      add_skills: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: danh sách tên skill cần cấp thêm.',
      },
      set_persona_slug: {
        type: 'string',
        description: 'Tùy chọn: gán/đổi Agency persona slug cho task mục tiêu.',
      },
      reason: {
        type: 'string',
        required: true,
        description: 'Lý do cụ thể cần mở rộng năng lực (lưu trong nhật ký kiểm toán capabilityGrants).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true, enum: ['granted', 'denied', 'timed_out'] },
          granted: { type: 'boolean', required: true },
          granted_by: { type: 'string' },
          grant_id: { type: 'string' },
          target: { type: 'string', required: true },
          added_tool_groups: { type: 'array', items: { type: 'string' } },
          added_tools: { type: 'array', items: { type: 'string' } },
          added_skills: { type: 'array', items: { type: 'string' } },
          persona_slug: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Mở rộng năng lực (${args?.target ?? '?'})`,
      kind: 'execute',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi mở rộng năng lực' : 'Kết quả mở rộng năng lực',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_grant_capabilities yêu cầu phiên Agent hợp lệ.')
      if (typeof control.grantCapabilities !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_grant_capabilities.')
      }
      return control.grantCapabilities(exec.agent, args, exec)
    },
  })

  const fsInspectTool = defineTool({
    name: MISSION_FS_INSPECT,
    description:
      'Kiểm tra và đọc tệp chỉ đọc thuần Node.js (không cần shell hay ripgrep; bỏ qua .git/node_modules và tệp nhị phân, tối đa 32 KB). '
      + 'LƯU Ý THAM SỐ THEO `op` (luôn dùng `path`, KHÔNG dùng `file_path`): '
      + '(1) `list`: {"op":"list","path":"src"} (`path` là thư mục, bỏ trống = gốc workspace); '
      + '(2) `glob`: {"op":"glob","pattern":"**/*.js","path":"src"} (`path` là thư mục, `pattern` là glob); '
      + '(3) `grep`: {"op":"grep","pattern":"createController","path":"src","include":"*.{js,ts}","case_insensitive":true} (`pattern` là regex bắt buộc; `include` là MỘT glob dương duy nhất, KHÔNG dùng `!` hay danh sách phẩy); '
      + '(4) `read`: {"op":"read","path":"src/index.js","offset":1,"limit":200} (`path` BẮT BUỘC là tệp thường).',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: ['list', 'glob', 'grep', 'read'],
        description: 'Thao tác cần chạy: list (thư mục), glob (tìm tên tệp theo mẫu), grep (tìm nội dung theo regex), read (đọc nội dung tệp).',
      },
      path: {
        type: 'string',
        description: 'Đường dẫn tương đối theo workspace hoặc tuyệt đối trong phạm vi cho phép (KHÔNG dùng file_path). Với list/glob: phải là thư mục (bỏ trống = gốc). Với read: BẮT BUỘC là tệp thường. Với grep: tệp hoặc thư mục.',
      },
      pattern: {
        type: 'string',
        description: 'Chỉ dùng cho op="glob" (mẫu glob, mặc định "**/*") hoặc op="grep" (regex bắt buộc, không được rỗng). Không dùng cho list/read.',
      },
      include: {
        type: 'string',
        description: 'Chỉ dùng cho op="grep": MỘT mẫu glob dương lọc tên tệp (ví dụ "*.js" hoặc "*.{js,ts}"). KHÔNG dùng phủ định "!" hay danh sách cách dấu phẩy.',
      },
      case_insensitive: {
        type: 'boolean',
        description: 'Chỉ dùng cho op="grep": bật true để tìm không phân biệt chữ hoa/thường.',
      },
      offset: {
        type: 'integer',
        description: 'Chỉ dùng cho op="read": dòng bắt đầu (bắt đầu từ 1).',
      },
      limit: {
        type: 'integer',
        description: 'Chỉ dùng cho op="read": số dòng tối đa cần đọc (mặc định 200, tối đa 1000).',
      },
      max_results: {
        type: 'integer',
        description: 'Chỉ dùng cho op="list" / "glob" / "grep": số kết quả tối đa (1–500, mặc định 100).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          op: { type: 'string', required: true },
          path: { type: 'string', required: true },
          output: { type: 'string', required: true },
          matches_count: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          engine: { type: 'string' },
          total_lines: { type: 'integer' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.output || '(không có kết quả)',
      }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `FS inspect: ${args?.op ?? 'list'}${args?.path ? ` (${args.path})` : ''}${args?.pattern ? ` [${args.pattern}]` : ''}`,
      kind: 'read',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi đọc/tìm tệp' : 'Kết quả đọc/tìm tệp',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec.agent) throw new Error('mission_fs_inspect yêu cầu phiên Agent hợp lệ.')
      if (typeof control.fsInspect !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_fs_inspect.')
      }
      return control.fsInspect(exec.agent, args)
    },
  })

  const workerEscalateTool = defineTool({
    name: MISSION_WORKER_ESCALATE,
    description: 'Báo tắc nghẽn có cấu trúc về Lead và kết thúc lượt Worker ngay lập tức (giữ nguyên commits/files làm dở trong worktree, không đốt thời gian chờ timeout) khi thiếu write_scopes, thiếu nhóm tool/skill, thiếu phụ thuộc, hoặc gặp mâu thuẫn hợp đồng.',
    parameters: {
      reason_code: {
        type: 'string',
        required: true,
        enum: [...WORKER_ESCALATE_REASON_CODES],
        description: 'Mã lý do tắc nghẽn: needs_scope | needs_capability | missing_dependency | ambiguous_contract | external_blocker.',
      },
      summary: {
        type: 'string',
        required: true,
        description: 'Mô tả rõ ràng nguyên nhân bị chặn và hành động cần Lead hỗ trợ (10–2.000 ký tự).',
      },
      requested_write_scopes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn (tối đa 20): các đường dẫn tương đối cần mở rộng thêm vào write_scopes (khi reason_code="needs_scope").',
      },
      requested_tool_groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: các nhóm tool cần Lead cấp bổ sung (tuyệt đối không yêu cầu nhóm/tool thuộc Hard-Denylist như agency/undo/subagent).',
      },
      requested_skills: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tùy chọn: các skill cần Lead nạp bổ sung cho task này.',
      },
      blocking_dep: {
        type: 'string',
        description: 'Tùy chọn: ID task hoặc thành phần phụ thuộc đang chặn tiến độ.',
      },
      partial_progress: {
        type: 'string',
        description: 'Tùy chọn (tối đa 2.000 ký tự): tóm tắt ngắn gọn phần việc đã làm dở hoặc đã commit trên worktree để lần Warm Retry tiếp nối.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          status: { type: 'string', required: true, enum: ['escalated'] },
          reason_code: { type: 'string', required: true },
          task_id: { type: 'string' },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    presentCall: args => ({
      card: 'generic',
      title: `Worker báo tắc nghẽn (${args?.reason_code ?? 'blocked'})`,
      kind: 'other',
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result?.isError ? 'Lỗi báo tắc nghẽn Worker' : 'Đã ghi nhận báo tắc nghẽn Worker',
      content: Array.isArray(result?.content) ? result.content : [],
    }),
    async execute(args, exec) {
      if (!exec?.agent) throw new Error('mission_worker_escalate yêu cầu phiên Worker hợp lệ.')
      if (control.isMissionLead(exec.agent) || !control.isMissionWorkerChild?.(exec.agent)) {
        throw new Error('Chỉ Worker subagent đang thực thi trong Mission mới được gọi mission_worker_escalate.')
      }
      if (typeof control.recordChildEscalation !== 'function') {
        throw new Error('Controller chưa hỗ trợ mission_worker_escalate.')
      }

      const reasonCode = typeof args?.reason_code === 'string' ? args.reason_code.trim() : ''
      if (!WORKER_ESCALATE_REASON_SET.has(reasonCode)) {
        throw new Error(`reason_code "${reasonCode}" không hợp lệ (chỉ nhận: ${WORKER_ESCALATE_REASON_CODES.join(', ')}).`)
      }
      const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
      if (summary.length < 10 || summary.length > 2_000) {
        throw new Error('summary phải dài từ 10 đến 2.000 ký tự.')
      }

      const normalizeArgArray = (raw, label, { max = 20, maxLen = 300 } = {}) => {
        if (raw === undefined || raw === null) return []
        if (!Array.isArray(raw)) throw new Error(`${label} phải là một mảng chuỗi.`)
        if (raw.length > max) throw new Error(`${label} tối đa ${max} phần tử.`)
        const out = []
        const seen = new Set()
        for (const item of raw) {
          if (typeof item !== 'string') throw new Error(`${label} chỉ chấp nhận chuỗi.`)
          const clean = item.trim()
          if (!clean) continue
          if (clean.length > maxLen) throw new Error(`${label} có phần tử vượt quá ${maxLen} ký tự.`)
          if (!seen.has(clean)) {
            seen.add(clean)
            out.push(clean)
          }
        }
        return out
      }

      const requestedWriteScopes = normalizeArgArray(args?.requested_write_scopes, 'requested_write_scopes', { max: 20, maxLen: 300 })
      const requestedToolGroups = normalizeArgArray(args?.requested_tool_groups, 'requested_tool_groups', { max: 20, maxLen: 120 })
      const requestedSkills = normalizeArgArray(args?.requested_skills, 'requested_skills', { max: 20, maxLen: 120 })
      const blockingDep = typeof args?.blocking_dep === 'string' && args.blocking_dep.trim()
        ? args.blocking_dep.trim().slice(0, 200)
        : null
      const partialProgress = typeof args?.partial_progress === 'string' && args.partial_progress.trim()
        ? args.partial_progress.trim()
        : null
      if (partialProgress && partialProgress.length > 2_000) {
        throw new Error('partial_progress tối đa 2.000 ký tự.')
      }

      // Enforce Hard-Denylist immediately (Rule R2): Workers may never escalate to request denied capabilities.
      const guardCheck = checkEscalationCapabilities({ requestedToolGroups })
      const capDenied = requestedToolGroups
        .filter(item => isHardDeniedGroup(item) || isHardDeniedTool(item))
        .map(item => (isHardDeniedGroup(item) ? `group:${item}` : item))
      const deniedAll = [...new Set([...guardCheck.denied, ...capDenied])]
      if (deniedAll.length > 0) {
        throw new Error(
          `Từ chối yêu cầu năng lực thuộc Hard-Denylist trong mission_worker_escalate (cấm tuyệt đối trong Mission): ${deniedAll.join(', ')}.`,
        )
      }

      const recorded = control.recordChildEscalation(exec.agent, {
        reasonCode,
        summary,
        requestedWriteScopes,
        requestedToolGroups,
        requestedSkills,
        blockingDep,
        partialProgress,
      })

      // Terminate Worker turn immediately after this tool batch (dsh-tools exec.concludeTurn).
      exec.concludeTurn?.()

      const taskId = typeof recorded?.taskId === 'string' && recorded.taskId ? recorded.taskId : undefined
      return {
        ok: true,
        status: 'escalated',
        reason_code: reasonCode,
        ...(taskId ? { task_id: taskId } : {}),
        message: `Đã ghi nhận báo tắc nghẽn (${reasonCode}) và kết thúc lượt để đánh thức Lead xử lý; mọi commits/files làm dở trong worktree được giữ nguyên.`,
      }
    },
  })

  const whenGitInspect = ({ agent }) => {
    if (control.isMissionLead(agent)) return true
    if (!control.isMissionReadonlyChild?.(agent)) return false
    return typeof control.isGitReadyForAgent === 'function'
      ? control.isGitReadyForAgent(agent)
      : true
  }

  const whenFsInspect = ({ agent }) => Boolean(control.shouldAdmitFsInspect?.(agent))

  const whenLeadOrCurator = ({ agent }) =>
    control.isMissionLead(agent) || Boolean(control.isCapabilityCuratorChild?.(agent))

  const whenMissionWorker = ({ agent }) =>
    !control.isMissionLead(agent) && Boolean(control.isMissionWorkerChild?.(agent))

  // HMR overlap hardening (F-06, ADR-0009) + DSH 0.3.0 composable ToolRegistry
  // compatibility (`tool-registry-roots`):
  // - On DSH >= 0.3.0 (`typeof toolCtx.tools?.include === 'function'`),
  //   `ToolsService.register(tool)` dropped the `{ when }` option. Including a
  //   per-scope `ConditionalMissionToolRegistry` preserves exact per-Agent
  //   visibility (ordinary non-Mission chats see 0 `mission_*` tools, while the
  //   unscoped view lists all 15 tools for catalog & `tools.restrict({ allow })`
  //   inheritance checks).
  // - On DSH 0.2.2 (and single-method test harnesses), fall back to
  //   `registerToolsSafe(toolCtx.tools, tool, { when })`.
  const missionToolEntries = [
    [advisePlanTool, whenLead],
    [criticPlanTool, whenLead],
    [proposePlanTool, whenLead],
    [dispatchTool, whenLead],
    [integrateTool, whenLead],
    [validateTool, whenLead],
    [fixTasksTool, whenLead],
    [completeTool, whenLead],
    [gitInspectTool, whenGitInspect],
    [fsInspectTool, whenFsInspect],
    [inspectArtifactTool, whenLead],
    [catalogSearchTool, whenLeadOrCurator],
    [planningResearchTool, whenLead],
    [grantCapabilitiesTool, whenLead],
    [workerEscalateTool, whenMissionWorker],
  ]

  const disposers = [
    disposePolicy,
    disposeContext,
  ]

  if (typeof toolCtx.tools?.include === 'function') {
    const conditionalRegistry = createConditionalMissionToolRegistry(missionToolEntries)
    disposers.push(
      registerToolRegistrySafe(toolCtx.tools, conditionalRegistry, { ctx: toolCtx, logger: toolCtx.logger }),
    )
    refreshObservedHostToolNames(toolCtx)
    if (typeof toolCtx.on === 'function') {
      const disposeObs = toolCtx.on('tools/change', () => {
        refreshObservedHostToolNames(toolCtx)
      })
      if (typeof disposeObs === 'function') disposers.push(disposeObs)
    }
  } else {
    const registerToolSafe = (tool, options) => registerToolsSafe(toolCtx.tools, tool, options, { ctx: toolCtx, logger: toolCtx.logger })
    for (const [tool, when] of missionToolEntries) {
      disposers.push(registerToolSafe(tool, { when }))
    }
  }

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

/**
 * Build a composable per-Agent `ToolRegistry` (`{ get, getAll }`) for DSH >= 0.3.0
 * (`ctx.tools.include(registry)`).
 * - Unscoped queries (`scope === undefined`) return all registered definitions
 *   so `ToolsService.include()` conflict checks, unscoped catalog lookups, and
 *   `agent.ctx.tools.restrict({ allow })` inheritance checks see every Mission tool.
 * - Scoped queries (`scope !== undefined`) evaluate each entry's `when({ agent: scope })`
 *   under `runInToolVisibilityPredicate` (preventing `ctx.tools` re-entrancy cycles)
 *   so ordinary non-Mission sessions see 0 `mission_*` tools.
 */
export function createConditionalMissionToolRegistry(entries = []) {
  const normalized = []
  const byName = new Map()
  for (const item of Array.isArray(entries) ? entries : []) {
    const [tool, when] = Array.isArray(item) ? item : [item?.tool, item?.when]
    if (!tool || typeof tool.name !== 'string' || !tool.name) continue
    normalized.push([tool, typeof when === 'function' ? when : null])
    byName.set(tool.name, { tool, when: typeof when === 'function' ? when : null })
  }
  const allTools = Object.freeze(normalized.map(([tool]) => tool))
  const isAdmitted = (when, scope) => {
    if (scope === undefined) return true
    if (typeof when !== 'function') return true
    try {
      return runInToolVisibilityPredicate(() => Boolean(when({ agent: scope })))
    } catch {
      return false
    }
  }
  return {
    get(name, scope) {
      const record = byName.get(name)
      if (!record) return undefined
      return isAdmitted(record.when, scope) ? record.tool : undefined
    },
    getAll(scope) {
      if (scope === undefined) return allTools
      const visible = []
      for (const [tool, when] of normalized) {
        if (isAdmitted(when, scope)) visible.push(tool)
      }
      return visible
    },
  }
}
