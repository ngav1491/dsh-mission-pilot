# Mission pilot (`0.4.5`)

`Mission pilot` mang trọn quy trình điều phối **Lập kế hoạch thích ứng & Chọn lọc năng lực → Thẻ duyệt kế hoạch gốc → Dàn Worker cô lập song song → Cổng kiểm định kép độc lập → Nghiệm thu & Dọn dẹp (Seal)** trực tiếp lên **DSH WebUI** trên Linux, macOS và Windows. Khởi chạy bằng `/mission <mục tiêu>` (hoặc `/mission --deep <mục tiêu>`), tùy chỉnh model riêng cho từng dự án ngay tại tab **`Models`** ở thanh bên phải, duyệt kế hoạch có cấu trúc trên thẻ duyệt và để Lead điều phối Worker cô lập, kiểm định độc lập và nghiệm thu cuối cùng.

> **Tài liệu chuyên sâu:** [Kiến trúc hệ thống](ARCHITECTURE.md) · [Quy trình chi tiết](WORKFLOWS.md) · [Danh bạ tính năng & Chống trùng lặp](FEATURE-REGISTRY.md) · [Thuật ngữ](../GLOSSARY.md) · [ADR-0001 (Ngân sách kiểm định)](adr/0001-validation-budget-scope.md) · [ADR-0002 (Cô lập năng lực & Curator)](adr/0002-capability-isolation-and-curation.md) · [ADR-0003 (Mirror `.mission/` một chiều)](adr/0003-repo-mission-mirror.md) · [ADR-0004 (Windows, Doctor, Git Bootstrap & Cấu hình theo dự án)](adr/0004-cross-platform-windows-git-bootstrap-and-workspace-config.md)

## Luồng hoạt động trên DSH WebUI

1. **Khởi chạy Mission** trong một phiên gốc tại thư mục dự án:
   ```
   /mission <mục tiêu bất kỳ>
   ```
   *(Dùng `/mission plan <mục tiêu>` nếu mục tiêu bắt đầu bằng từ khóa lệnh phụ, hoặc `/mission --deep <mục tiêu>` — hay bật `planningDepth: "deep"` — để kích hoạt khảo sát song song dựa trên bằng chứng, đánh giá 6 chiều và Cổng Chất lượng Kế hoạch nghiêm ngặt.)*
2. **Tự động chuẩn bị, Cấu hình 2 tầng & Repo Fingerprint (0 token)**:
   - Hợp nhất cấu hình 2 tầng **Workspace Profile → Global Default** (`workspace-config.js`, 19 khóa ghi đè theo dự án trong tổng số 25 thiết lập), tự bật **Agent Teams** (`autoEnableTeams: true`), chuyển model Lead nếu có cấu hình `lead` (`agent.model.select`), và gắn thanh **Goal UI** đồng bộ (không ghi đè Goal thủ công có sẵn).
   - Quét dấu vết dự án `buildRepoFingerprint` (0 token + `platform`, `gitState`, `fsFallbackActive`) để gợi ý nhóm công cụ ban đầu, nạp **`MISSION_PLANNING_POLICY`** tách theo pha (Hiến chương lập kế hoạch 6 chiều) và áp dụng cô lập chỉ-lập-kế-hoạch `lead_planning` (`MISSION_LEAD_PLANNING_TOOLS` ẩn toàn bộ công cụ thực thi cho tới khi duyệt).
3. **Lập kế hoạch chuyên sâu dựa trên bằng chứng, Cổng Chất lượng Kế hoạch, Khởi tạo Git 1 chạm & Thẻ Duyệt Kế Hoạch gốc (`PlanReviewPanel`)**:
   - Lead khảo sát mã nguồn/caller/test thực tế bằng công cụ chỉ đọc (`read`, `glob`, `grep`, `mission_git_inspect`, `mission_inspect_artifact`, `mission_catalog_search` — tự động mở thêm `mission_fs_inspect` thuần Node khi Environment Doctor phát hiện thiếu tool FS/ripgrep trên host, tốn 0 token trên máy khỏe) và chạy song song 1–3 subagent khảo sát chỉ đọc qua `mission_planning_research` (`capability_curator`, `codebase_scout` [checklist 5 phần kiến trúc/caller/test/rủi ro/phạm vi], `web_researcher` [checklist 4 phần nguồn chuẩn/API/tương thích]) trên Worker Pool có failover. Toàn bộ báo cáo khảo sát đầy đủ được lưu riêng trong `$DSH_HOME/.../mission/research.md` (`MAX_RESEARCH_BYTES = 192 KB`, đọc qua `mission_inspect_artifact` `kind: "research"`, không bao giờ ghi ra `<repo>/.mission/` trong pha `planning`).
   - Theo quy tắc hỏi làm rõ 2 chiều qua `ask_user_question` (bắt buộc hỏi khi phạm vi mở hoặc có đánh đổi kiến trúc/UX/bảo mật lớn; chỉ bỏ qua khi là bugfix khóa chặt phạm vi hoặc đặc tả đã chốt), Lead gọi `mission_propose_plan` kèm **milestone**, **validation contract** (`assertions` có `verify_hint`), **phương án thiết kế** (`design_options`), **rủi ro** (`risks`), **gói năng lực** (`capabilities`: `toolGroups`, `skills`, nhóm nặng bị ẩn + ước tính token tiết kiệm), route model và danh sách task (kèm `persona_slug`, `skills`, `tool_groups` tùy chọn cùng mô tả 5 phần cho task `worktree` gồm **Cross-Task Interface Contracts**).
   - **Cổng Chất lượng Kế hoạch (`evaluatePlanQuality`)**: Tự động chặn các kế hoạch sơ sài ở chế độ `deep` hoặc đa worktree (`≥ 2`) kèm phản hồi cụ thể trước khi mở Thẻ Duyệt Kế Hoạch (kèm 1 lần nhắc chạy `mission_planning_research` không gây deadlock ở chế độ `deep`; yêu cầu `assertions`/`verify_hint`, `risks`, `≥ 2` `design_options` có `chosen: true`, và mô tả `worktree` `≥ 120` ký tự ở chế độ `deep` / `≥ 80` ký tự ở đa worktree thường), đồng thời giữ nguyên sự gọn nhẹ cho Mission `readonly` nhỏ hoặc 1 worktree thường.
   - **Hỗ trợ thư mục chưa có Git & Khởi tạo Git Baseline 1 chạm ([ADR-0004](adr/0004-cross-platform-windows-git-bootstrap-and-workspace-config.md))**: Nếu kế hoạch có task `mode: "worktree"` trên thư mục `no_git` hoặc `unborn_head`, Mission hỏi xác nhận qua `userQuestions.ask()` (`mission-git-bootstrap`) để chạy khởi tạo 1 chạm an toàn (`git init` + `commit --allow-empty`, không bao giờ chạy `git add -A`) rồi mở thẳng Thẻ Duyệt Kế Hoạch. Các Mission chỉ đọc và Validator chạy sạch trên thư mục non-Git mà không bị lỗi Git.
   - Bấm **Approve** ghi nhận ràng buộc duyệt bất biến (`planHash` SHA-256, `approvedAt`, `planVersion` tăng đơn điệu), chuyển Lead sang `MISSION_EXECUTION_POLICY` + công cụ `lead_executing`, đồng bộ Agent Teams best-effort và bật mirror một chiều `<repo>/.mission/` (khi `repoMirrorMode: "on-approve"`). Bấm **Request changes** đóng thẻ để bạn gõ góp ý trong khung chat (nhắc Lead kiểm tra lại mã nguồn/caller/test liên quan trước khi đề xuất lại).
   - **Khóa lập kế hoạch & duyệt lại**: Khi `phase = planning`, Lead bị guard chặn ghi tệp, chạy shell, delegation và dispatch; `/mission start` và `/mission confirm` đã gỡ bỏ. Sửa mục tiêu trên Goal UI sau khi duyệt sẽ thu hồi phê duyệt (`pendingReapproval = true`) nhưng giữ nguyên worktree/bằng chứng.
4. **Dàn Worker cô lập (`1..maxWorkers`), Agency Persona & Cấp quyền khẩn cấp**:
   - `mission_dispatch` co giãn động (`1..maxWorkers`, hỗ trợ `limit`, `retry_notes`, `reset_worktree: true`) theo **Worker Pool** ưu tiên (`weighted` hoặc `priority`, failover tự động khi lỗi route/model/provider).
   - **Cô lập năng lực hai lớp ([ADR-0002](adr/0002-capability-isolation-and-curation.md))**: Trước lượt LLM đầu tiên của mỗi child (`agent/created`), Mission áp dụng `tools.restrict({ allow })` (giao với danh sách tool hợp lệ), lọc `system-prompt/assemble`, `suppressRuntimeContext()`, nạp đúng nội dung skill đã duyệt (tránh khối `<available_skills>` ~22 KB), và lớp phủ persona chuyên gia từ `@michengai/dsh-agency-agents` (đã escape, giới hạn ≤ 6.000 ký tự, đặt *sau* luật an toàn/`write_scopes` của Mission). Các công cụ `summon_expert*`, spawn subagent thô, Goal, sửa Teams và `undo_*` nằm cố định trong **Hard-Denylist**.
   - **Bảo vệ chỉ đọc & Worktree (`ToolsService.guard`)**: Task `mode: "readonly"` chạy không cần worktree dưới allowlist fail-closed của `ToolsService.guard` (kiểm soát đường dẫn/symlink). Task `mode: "worktree"` nhận Git worktree liên kết cô lập ngoài checkout chính.
   - **Van cấp quyền giữa chừng (`mission_grant_capabilities`)**: Ở pha `executing`/`validating`, Lead có thể mở thêm nhóm tool/skill/persona an toàn (`lead` / `all_workers` / `task:<id>`) và lưu dấu vết kiểm toán trong `capabilityGrants[]`. Các **nhóm nhạy cảm** (`mcp:frida`, `mcp:windows`, `android`) bắt buộc hỏi xác nhận người dùng qua `userQuestions.ask()` trừ khi đã duyệt trong kế hoạch hoặc bật `leadAutoApproveSensitive: true`.
   - **Tích hợp phía Host (`mission_integrate`)**: Merge tuần tự theo `blocked_by` vào `mission/<slug>/integration` mà không bao giờ chạm checkout của Lead; cưỡng chế `write_scopes` theo **net-diff** (`git diff -M -C base..head`), phân loại file ignore disposable/unknown và giữ cổng tiến milestone.
   - **Phục hồi bền vững**: Nhắc gọn việc chủ động qua `steer()` tại `max(80%, timeout - 120s)` + biên bản partial khi timeout, gộp thông báo đánh thức (`agent.inbox.remove`) + `syncGoalDisarm`, và thêm fix task có mục tiêu qua `mission_add_fix_tasks` (hỗ trợ `assertion_ids` và `supersedes_task_ids`, trần 32 task).
5. **Cổng kiểm định kép độc lập & Ngân sách theo Milestone ([ADR-0001](adr/0001-validation-budget-scope.md))**:
   - **`validatorMode: "dual"` (mặc định)** chạy **Scrutiny** (rá soát mã/diff chỉ đọc) rồi **User Testing** (kiểm chứng black-box trong integration worktree với trình quét `bash` / PowerShell `pwsh` `checkUserTestingTool`, liên kết `'junction'` không cần quyền Admin trên Windows, và tự khôi phục nếu phát hiện sửa tệp tracked qua `git status --porcelain`). Nếu Scrutiny trả `RETRY`/lỗi, User Testing bị bỏ qua để tiết kiệm token. Ở thư mục chưa sẵn sàng Git (`!integration && !isGitReady`), Validator tự ẩn `mission_git_inspect` và kiểm chứng trực tiếp tệp workspace.
   - Validator trả JSON có cấu trúc qua **`outputSchema`** (`PASS`, `PASS_WITH_NOTES`, `RETRY`, `assertion_results`, `blockers`, `notes`, `knowledge_notes`); thiếu assertion bắt buộc hoặc thiếu bằng chứng bị fail-closed.
   - Ngân sách tách theo đơn vị (`validationBudgetScope: "milestone"` mặc định + bucket `__final__` nghiệm thu cumulative; hoặc `"mission"` dùng chung) lưu ở state schema **v4**. Lượt chẩn đoán (`allow_unmerged: true`) không tạo receipt và không cho seal thường. Chạm trần ngân sách của đơn vị chặn sẽ bật thẻ leo thang trên `mission_complete` (**đóng kèm cảnh báo**, **cấp thêm 1 vòng tuyệt đối**, hoặc **tạm dừng**).
6. **Nghiệm thu (Seal), Dọn dẹp & Mirror `.mission/` một chiều ([ADR-0003](adr/0003-repo-mission-mirror.md))**:
   - `mission_complete` kiểm tra nghiệm thu cumulative trên `integrationHead` và `planHash` mới nhất, dọn worktree sạch/đã gộp (giữ lại bản chưa gộp hoặc có file ignore không xác định), đóng Goal UI, khôi phục toàn bộ `tools.restrict` cho Lead, xuất `summary.md` vào `<repo>/.mission/<missionId>/` và cung cấp lệnh `git merge <integration-branch>` chính xác.

## Tiện ích trực quan trên DSH WebUI

- **Thanh Dock (`MissionDock`)**: pha hiện tại, tiến độ task, số Worker đang chạy / `maxWorkers`, ngân sách kiểm định + phạm vi, bộ đếm thời lượng 1 giây, Tạm dừng/Tiếp tục, Cứu hộ có xác nhận, nút mở Kế hoạch/Bảng/**Models (`⚙`)** và dòng tổng kết gọn khi đã đóng.
- **Bảng Mission, Kế hoạch & Models (Thanh bên phải)**:
  - **Models** *(mở được cả trước khi chạy `/mission` lẫn khi đang chạy — `[ Board | Models ]` hoặc `[ Board | Plan v{N} | Models ]`)*: Chuyển phạm vi giữa **`This Project (<workspaceName>)`** (mặc định; lưu riêng theo dự án qua `POST /api/mission-pilot/workspace-config` với `credentials: "same-origin"`, thư mục gốc do Host suy ra từ `sessionId`/`workspaceId` đã xác thực, trạng thái tùy chỉnh/kế thừa, dải route hiệu lực, nút Thử lại + Mở Global Default khi gặp lỗi `no-workspace` mà không khóa mục `This Project`, nút **Reset to Global Defaults**) và **`Global Default`** (`MissionForm` nhúng trực tiếp), kèm thẻ **Environment Doctor** (OS/arch, `gitState`, `fsFallbackActive`, danh sách kiểm tra kèm nút Copy `installHint` và **Re-check**).
  - **Kế hoạch (Plan)**: xem Có cấu trúc / Markdown, chuyển phiên bản kế hoạch, thẻ **Năng lực & Cô lập** (chế độ, nhóm tool/skill đang mở, nhóm ẩn, ước tính token tiết kiệm từ projection, trạng thái repo mirror), **Phương án thiết kế**, **Rủi ro**, và badge persona/skill từng task.
  - **Bảng (Board)**: dải cảnh báo Environment Doctor có thể đóng (chỉ hiện khi `warn`/`error`, dẫn sang `Models`), dải **Agent đang chạy** (tool trực tiếp từ Tier-2 `POST /api/mission-pilot/live-activity`, badge persona, lịch sử từ chối guard, mở trực tiếp chat subagent), Milestone pill, bằng chứng Assertion, tìm kiếm Task (khớp cả persona) + ngăn chi tiết `TaskDetailDrawer`, mục **Kiểm toán cấp quyền năng lực**, lịch sử kiểm định, tab đọc Artifact (`dsh-resource://mission-pilot/...`), cảnh báo worktree còn giữ và mục **Integration** gọn (chỉ tên nhánh, SHA `base → head` và mã task xung đột/out-of-scope — không hiện diff hay nút copy lệnh Git).
- **Thanh tiêu đề phiên & Dấu báo danh sách phiên**: nút mở nhanh Bảng và chấm trạng thái phiên đang chạy/tạm dừng.

## Lệnh `/mission`

| Lệnh | Tác dụng |
|---|---|
| `/mission <mục tiêu>` / `/mission plan [--deep] <mục tiêu>` | Bắt đầu một Mission mới trên WebUI |
| `/mission --deep <mục tiêu>` | Bắt đầu Mission với lập kế hoạch chuyên sâu dựa trên bằng chứng (khảo sát song song → `mission/research.md`, đánh giá 6 chiều, Cổng Chất lượng Kế hoạch nghiêm ngặt; cũng bật qua `planningDepth: "deep"`) |
| `/mission` / `/mission status` | Xem pha hiện tại, tiến độ task, tác vụ đang chạy, ngân sách kiểm định và route |
| `/mission models` | Kiểm tra route vai trò hiệu lực (Workspace → Global), tham số vận hành, phạm vi ngân sách, allowlist phiên và preflight LLM |
| `/mission doctor` | Chạy Environment Doctor kiểm tra Git ≥ 2.36, `pwsh`/`bash`, công cụ FS, ripgrep, trạng thái Git workspace, Windows longpaths + lệnh cài đặt; hoặc chạy `npm run doctor` |
| `/mission board` | Xem bảng Shared Tasks của Agent Teams |
| `/mission history [limit]` | Liệt kê Mission gần đây từ `missions-index.json` (mặc định 20, tối đa 100) |
| `/mission pause` / `/mission resume [<missionId>]` | Tạm dừng, tiếp tục Mission hiện tại hoặc khôi phục Mission đang mở từ lịch sử |
| `/mission worktrees` | Kiểm tra các Git worktree quản lý, nhánh và thay đổi chưa gộp còn giữ |
| `/mission rescue` | Cứu hộ Mission bị treo hoặc kẹt trạng thái `stopping-unconfirmed` |
| `/mission gc --prune-kept` | Dọn trạng thái hết hạn TTL và worktree cũ (`--prune-kept` gồm cả worktree giữ lại đã cũ) |
| `/mission clear` / `/mission clear --force` / `/mission cancel [--force]` | Xóa/hủy trạng thái Mission, khôi phục công cụ Lead và dọn worktree sạch (`--force` hủy cả job đang chạy/dừng) |

> `/mission start` và `/mission confirm` đã bị gỡ bỏ và luôn trả lỗi giải thích.

## Cấu hình (`Plugins → Mission pilot → Configure` & Tab `Models` thanh bên phải)

Danh sách model nạp trực tiếp từ `remote.session.modelCatalog()`. Plugin Settings giữ **Mặc định toàn cục (Global Defaults)**; mở tab **`Models`** ở thanh bên phải trên bất kỳ dự án nào để ghi đè route và tham số riêng cho **Dự án này** (kế thừa 2 tầng `Workspace → Global`, lưu tại `$DSH_HOME/storages/mission-pilot/workspace-profiles.json`).

| Trường | Mặc định | Ý nghĩa |
|---|---|---|
| `lead` / `worker` / `validator` | `{}` | Route tùy chọn theo vai trò (để trống sẽ kế thừa phiên hoặc Lead). |
| `workerPool` / `workerPoolMode` | `[]` / `weighted` | Bậc Worker ưu tiên (`weight: 0–32`, `0` tạm dừng) và chế độ `weighted` \| `priority`. |
| `validatorMode` | `dual` | `dual` (Scrutiny + User Testing) hoặc `single`. |
| `scrutinyValidator` / `userTestingValidator` | `{}` | Override tùy chọn cho chế độ dual (để trống kế thừa `validator`). |
| `maxWorkers` | `2` | Trần số Worker chạy song song (`1–8`). |
| `maxValidationRounds` / `validationBudgetScope` | `3` / `milestone` | Số vòng mỗi đơn vị ngân sách (`1–12`) và phạm vi `milestone` \| `mission`. |
| `enforceSessionModelPolicy` | `false` | Tùy chọn fail-closed theo `subagent/model-selection-policy` của phiên. |

### Cấu hình Nâng cao (mục thu gọn)

| Trường | Mặc định | Giới hạn / Hành vi |
|---|---|---|
| `workerTimeoutMs` | `1.200.000` (20p) | `60.000–7.200.000` ms, hoặc `0` để tắt |
| `validatorTimeoutMs` | `600.000` (10p) | `60.000–7.200.000` ms, hoặc `0` để tắt |
| `reviewTimeoutMs` | `1.800.000` (30p) | `60.000–86.400.000` ms (`0` = chờ không giới hạn) |
| `disposeGraceMs` | `15.000` (15s) | `5.000–120.000` ms thời gian dừng êm khi reload |
| `autoEnableTeams` | `true` | Tự bật Agent Teams trên phiên Lead |
| `stateTtlDays` | `14` | `0–365` ngày giữ trạng thái đã đóng (`0` tắt tự dọn) |
| `toolIsolation` *(0.4.2)* | `strict` | `strict` (Lead + child) \| `workers-only` \| `off` (`ToolsService.guard` luôn bật) |
| `leadAutoApproveSensitive` *(0.4.2)* | `false` | Khi `false`, cấp giữa chừng `mcp:frida`/`mcp:windows`/`android` phải hỏi người dùng |
| `capabilityCurator` *(0.4.2)* | `auto` | `auto` \| `always` \| `inline` chế độ curator lập kế hoạch |
| `repoMirrorMode` *(0.4.2)* | `on-approve` | `on-approve` \| `on-seal` \| `off` xuất mirror một chiều `<repo>/.mission/` (không ghi lúc `planning`) |
| `repoMirrorMaxKeep` *(0.4.2)* | `10` | `1–50` Mission lịch sử giữ trong `<repo>/.mission/` |
| `fsInspectFallback` *(0.4.3)* | `auto` | `auto` (chỉ mở `mission_fs_inspect` khi Doctor báo thiếu FS/ripgrep — 0 token trên máy khỏe) \| `always` \| `off` |
| `planningDepth` *(0.4.5)* | `auto` | `auto` (thích ứng chuẩn + cổng chất lượng đa worktree) \| `deep` (tương đương `--deep`: khảo sát + đánh đổi 6 chiều + Cổng Chất lượng Kế hoạch nghiêm ngặt) |

## Lưu trữ, Độ bền & Yêu cầu hệ thống

- **Nguồn dữ liệu chuẩn (`DSH_HOME`)**: Snapshot phiên (`SCHEMA_VERSION = 4`, atomic `0o600` qua `atomicWriteSyncSafe`), thư mục Mission (`plan.md`, `plan-v<N>.md`, `validation-contract.md`, `tasks.json`, `knowledge.md`, `research.md` [trần 192 KB, không ghi mirror khi `planning`], `reports/`), Git worktree quản lý, sổ lịch sử 100 bản ghi `missions-index.json` và hồ sơ cấu hình từng dự án `workspace-profiles.json` (19 khóa ghi đè trong 25 thiết lập) nằm tại `$DSH_HOME/storages/mission-pilot/`. Mission đang mở sống sót qua HMR reload; telemetry trực tiếp chạy hoàn toàn trên RAM (`/api/mission-pilot/live-activity`, không làm phình `session.v4.jsonl`).
- **Mirror một chiều trong repo (`<repo>/.mission/`)**: Xuất một chiều best-effort không chặn luồng, tự ẩn qua `<git-common-dir>/info/exclude` (không sửa `.gitignore` có theo dõi Git) và được guard chặn Worker/Validator ghi.
- **Đa nền tảng & Yêu cầu Git ≥ 2.36**: Hoạt động đồng nhất trên Linux, macOS và Windows (chuẩn hóa đường dẫn không phân biệt hoa thường, quét PowerShell `pwsh`, liên kết `'junction'` không cần quyền Admin, `-c core.longpaths=true` + `windowsHide`). Task `mode: "worktree"` cần **Git ≥ 2.36** và Git repo có ít nhất 1 commit `HEAD` (tự hỏi xác nhận khởi tạo baseline trống 1 chạm trên thư mục `no_git`/`unborn_head`); task `mode: "readonly"` và Validator non-Git không cần Git. Mọi lệnh `git` quản lý chạy trên DSH Host bên ngoài sandbox của subagent.
