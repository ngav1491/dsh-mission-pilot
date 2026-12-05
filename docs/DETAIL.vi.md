# Mission pilot

`Mission pilot` mang trọn quy trình điều phối **Lead → Thẻ duyệt kế hoạch → Dàn Worker song song co giãn động → Cổng kiểm định Validator độc lập → Nghiệm thu & Dọn dẹp (Seal)** trực tiếp lên **DSH WebUI**. Bạn chỉ cần gõ `/mission <mục tiêu>` một lần, bấm duyệt trên thẻ kế hoạch; phần chia task, đồng bộ Agent Teams, tách Git worktree cô lập, kiểm định độc lập và nghiệm thu đều do Lead tự động điều phối.

## Luồng hoạt động trên DSH WebUI

1. **Khởi chạy Mission** trong một phiên gốc tại thư mục dự án:
   ```
   /mission <mục tiêu bất kỳ>
   ```
   *(Nếu mục tiêu bắt đầu bằng từ khóa lệnh phụ như `status` hoặc `clear`, hãy dùng `/mission plan <mục tiêu>`.)*
2. **Tự động chuẩn bị**:
   - Khi `autoEnableTeams` đang bật (mặc định `true`), Mission Pilot tự bật **Agent Teams** cho phiên gốc.
   - Nếu có cấu hình route `lead`, phiên tự động chuyển sang model đó qua `agent.model.select`.
   - **Đồng bộ Goal UI**: Mission Pilot tự động gắn và đồng bộ thanh Goal gốc của DSH WebUI (tạm dừng, tiếp tục, chỉnh sửa, hoàn tất và xóa luôn đồng bộ mà không ghi đè Goal thủ công đã tồn tại từ trước).
3. **Khảo sát & Thẻ Duyệt Kế Hoạch gốc (`PlanReviewPanel`)**:
   - Lead khảo sát phạm vi liên quan bằng các công cụ đọc rồi gọi `mission_propose_plan` để hiển thị **Thẻ Duyệt Kế Hoạch** gốc của DSH (`userQuestions` với intent `plan-review`) kèm danh sách task, phụ thuộc, chế độ chạy, cấu hình 3 model `Lead / Worker / Validator`, và khi có khai báo thì cả **milestone** + **validation contract**.
   - **Milestone & validation contract (`P1-1`)**: `milestones` (`[{ id, title, description? }]`) nhóm task thành từng đợt kiểm định; `assertions` (`[{ id, description, milestone_id?, verify_hint?, required?, verifier? }]`) định nghĩa hợp đồng kiểm chứng. Task có thể gắn `milestone_id` + `assertion_ids`. Bỏ trống cả hai sẽ tự tạo milestone mặc định `M1` và giữ tương thích hoàn toàn. Plan validation từ chối ID trùng, tham chiếu treo và vi phạm DAG milestone (task milestone trước không được `blocked_by` task milestone sau). `planHash` gồm objective + milestone + contract + task, nên mọi thay đổi đều vô hiệu hóa duyệt/PASS cũ.
   - Thẻ `PlanReviewPanel` gốc của DSH có đúng hai nút:
     - **Approve / Đồng ý thực thi** — ghi nhận một ràng buộc duyệt bất biến (`planHash` SHA-256 trên mục tiêu/task đã duyệt, `approvedAt`, `planVersion` tăng đơn điệu) rồi mở khóa thực thi. Bảng Shared Tasks của Agent Teams được đồng bộ best-effort sau đó, nên lỗi bảng không thể xóa mất quyết định duyệt bạn đã bấm.
     - **Request changes / Yêu cầu chỉnh sửa** — đóng thẻ duyệt để bạn gõ trực tiếp góp ý điều chỉnh trong ô chat thông thường (trên bản thân thẻ duyệt **không có** ô nhập góp ý nội tuyến). Lead sẽ cập nhật kế hoạch và gửi lại thẻ duyệt mới.
   - **Guard lập kế hoạch & không còn bypass**: khi `phase=planning` và kế hoạch chưa được duyệt, Lead bị chặn ghi/sửa tệp, chạy shell/terminal/Execute, delegation và dispatch. Lệnh `/mission start` và `/mission confirm` đã bị gỡ bỏ; Worker chỉ được cấp việc từ kế hoạch đã duyệt qua `mission_dispatch`.
   - **Duyệt lại khi đổi phạm vi**: sửa mục tiêu Mission trên Goal UI sau khi đã duyệt sẽ thu hồi phê duyệt (`approved=false`, `phase=planning`, `pendingReapproval=true`, xóa `planHash`) nhưng giữ nguyên worktree/bằng chứng, đồng thời báo Lead đề xuất lại. Dispatch, kiểm định và seal đều bị chặn cho đến khi bạn duyệt bản mới.
   - **Xem toàn bộ kế hoạch**: thẻ duyệt chỉ tóm tắt (tiêu đề + mục tiêu); nút **View full plan** mở bản xem trước tạm thời của DSH, dựng từ chính markdown Mission gửi. Mission cố ý **không** gửi `intent.callId`, vì DSH chỉ tra `callId` cho kế hoạch nộp qua `exit_plan_mode` — trường hợp khác sẽ hiện "This plan was not found". Bảng task đầy đủ cũng được nhúng trong thẻ tool `mission_propose_plan` ở transcript.
4. **Dàn Worker song song co giãn động (`1..maxWorkers`) & Bảo vệ chỉ đọc**:
   - Lead điều phối các task sẵn sàng qua `mission_dispatch`. `maxWorkers` (`1–8`, mặc định `2`) là **giới hạn trần** — Lead tự quyết định chạy từ `1` đến `maxWorkers` Worker dựa trên độ phức tạp và đồ thị phụ thuộc, đồng thời có thể truyền tham số `limit` (`1..maxWorkers`) trên `mission_dispatch` để giới hạn số Worker cho từng đợt.
   - **Worker Pool (đa model theo ưu tiên)**: khi `workerPool` có bậc, mỗi Worker được cấp phát vào một bậc theo thứ tự ưu tiên và cách chia `weighted`/`priority` đã cấu hình (ví dụ đợt 8 worker: `#1 opencode/hy4-flash ×3 · #2 qwencode/deepseek ×3 · #3 gpt/gpt-6.1-terra ×2`). Nếu route/model/provider bị từ chối, bậc đó bị đánh dấu degraded cho Mission và task tự chuyển sang bậc kế tiếp còn khỏe; lỗi worktree hoặc người dùng hủy **không** kích hoạt failover. Mỗi task lưu route đã nhận và hiển thị trên Bảng Mission cùng projection.
   - **Task chỉ đọc (`mode: "readonly"`)** chạy trực tiếp trong workspace mà không cần tạo Git worktree và được cưỡng chế bằng **allowlist năng lực nghiêm ngặt** trong `ToolsService.guard` của DSH. Chỉ các công cụ đọc đã allowlist (`read`, `read_image`, `glob`, `grep`, `web_*`, soi session/job/Cordis, …) mới được chạy; mọi công cụ ghi/sửa tệp, shell/terminal/Execute, subagent/delegation, MCP, công cụ lạ và `todo_write` đều bị chặn mặc định. Tham số đường dẫn phải nằm trong workspace của Worker và không được đi theo symlink. Nếu host không có `tools.guard`, Mission **fail closed** và từ chối spawn tác vụ chỉ đọc.
   - **Task sửa mã nguồn (`mode: "worktree"`)** được tự động cấp phát **Git worktree liên kết cô lập** nằm ngoài thư mục checkout chính để các Worker chạy song song không ghi đè nhau và giữ `git status` luôn sạch.
   - **Integration worktree phía Host (`mission_integrate`)**: các nhánh đã hoàn tất được merge tuần tự theo thứ tự `blocked_by` vào nhánh `mission/<mission>/integration` và worktree liên kết dưới `$DSH_HOME/storages/mission-pilot/worktrees/`, khóa bằng cơ chế lockfile worktree hiện có. Checkout của Lead **không bao giờ** bị merge/reset/checkout. Dùng `merge --ff-only` khi HEAD integration là tổ tiên trực tiếp của HEAD task, ngược lại `--no-ff`; repo chưa cấu hình `user.name`/`user.email` được fallback bằng `-c` chỉ trong lệnh, không sửa file cấu hình Git. Conflict được `git merge --abort` ngay trước khi trả về, giữ nguyên nhánh/worktree Worker, trả `conflictFiles`, chặn task phụ thuộc và validation. Task phụ thuộc dispatch sau đó sẽ branch từ HEAD integration đã tiến lên.
   - **Cưỡng chế `write_scopes` (P0-7)**: lúc lập kế hoạch, hai task worktree chạy song song có scope chồng lấn (trùng đường dẫn, cha/con, hoặc toàn repo `.`/`*`) bị từ chối và yêu cầu tách scope hoặc thêm `blocked_by` để tuần tự hóa. Khi tích hợp, mọi đường dẫn added/modified/deleted/renamed/copied trong từng commit và toàn range được kiểm bằng `git diff-tree`/`git diff -M -C`; vi phạm bị đánh dấu `out_of_scope`, lưu `scopeViolation.violatingPaths`, giữ ngoài integration và chặn task phụ thuộc/validation.
   - **Chính sách file bị ignore (P0-6)**: `summarizeWorktreeState` tách ignored thành `disposableIgnored` (artifact build/dependency/cache tái tạo được như `node_modules`, `coverage`, `dist`, `.next`, `__pycache__`, `.venv`, `target`, `*.pyc`) và `unknownIgnored`. Cache disposable **không** chặn integration, validation hay cleanup; dữ liệu cục bộ bị ignore không xác định (`.env.local`, `local.db`, file tùy chỉnh) được báo riêng và giữ lại khi cleanup tự động (fail closed).
   - **Cổng tiến milestone**: `readyTasksOf` và `mission_dispatch` từ chối task thuộc milestone chưa mở. Milestone `k+1` chỉ mở sau khi milestone `k` có `status = "validated"` (cả hai validator ở chế độ dual). `mission_validate` nhận `milestone_id`; mặc định chọn milestone chưa validated kế tiếp đã hoàn tất task.
   - **Fix task có mục tiêu**: sau `RETRY`/assertion fail, Lead gọi `mission_add_fix_tasks` gắn `assertion_ids` bị lỗi trong đúng milestone. Công cụ kiểm tra chồng lấn `write_scopes`, trần tuyệt đối 32 task, ghi `origin: "fix"` + `fixForAssertions`, và reset validation của milestone đó để buộc kiểm định lại — không cần restart toàn Mission.
5. **Cổng kiểm định kép độc lập (`P1-2`)**:
   - Khi task của milestone hoàn tất, Lead gọi `mission_validate` (truyền `candidate_report` trực tiếp hoặc `report_path` để tạo snapshot bất biến).
   - **`validatorMode: "dual"` (mặc định)** chạy hai validator độc lập, mặc định kế thừa route `validator` trừ khi cấu hình override `scrutinyValidator` / `userTestingValidator`:
     - **Scrutiny** (`validatorKind: "scrutiny"`) rà soát mã/diff, scope, độ phủ hợp đồng và regression ở chế độ chỉ đọc nghiêm ngặt; có thể ghi `knowledge_notes` vào `knowledge.md`.
     - **User Testing** (`validatorKind: "user_testing"`) kiểm chứng hành vi black-box trong integration worktree cô lập. `checkUserTestingTool` chặn mọi công cụ ghi/sửa tệp, delegation và Goal; chỉ cho đọc và chạy `bash`/`pwsh` kiểm chứng giới hạn, không sửa Git/tệp, không vượt ranh giới worktree. Khi không có integration worktree (Mission chỉ đọc) hệ thống fallback về `checkReadonlyTool` nghiêm ngặt. Sau khi chạy, Host kiểm `git status --porcelain`; nếu tệp tracked bị sửa, vòng đó fail closed (`RETRY`), worktree được khôi phục về HEAD đã kiểm định và bằng chứng vi phạm được báo lại.
   - Scrutiny chạy trước; nếu fail/`RETRY`, User Testing bị bỏ qua để tiết kiệm token trừ khi Lead chủ động yêu cầu `validator_kind: "user_testing"`. Milestone chỉ `validated` khi cả hai validator bắt buộc pass; chế độ `single` giữ hành vi một validator như trước.
   - **Bằng chứng theo assertion**: validator trả `assertion_results` (`[{ id, status: "pass"|"fail"|"blocked", evidence }]`) và `knowledge_notes`. Bộ đánh giá fail-closed: thiếu assertion bắt buộc, ID trùng/lạ hoặc evidence rỗng sẽ hạ verdict pass xuống `RETRY`. Mission không khai báo assertion có thể trả `[]`.
   - **Kiểm định gắn với integration**: khi mọi task worktree hoàn tất đã được tích hợp, validator chạy với `cwd` là integration worktree và prompt nêu rõ branch/HEAD tích hợp; nếu chưa tích hợp, hệ thống từ chối trừ khi `allow_unmerged: true` (chỉ chẩn đoán). Mỗi milestone PASS lưu `validatedHeadSha` + `validatedPlanHash`; thay đổi sau đó sẽ vô hiệu receipt.
   - **Containment `report_path`**: đường dẫn phải tuyệt đối, nằm trong workspace của Lead hoặc thư mục báo cáo Mission, dùng `.md`/`.txt`/`.json`/`.log`, không chứa thành phần nhạy cảm (`/etc/passwd`, `~/.ssh`, `.env`, credentials, khóa bí mật) và không chứa symlink.
   - Verdict vẫn là `PASS`, `PASS_WITH_NOTES`, `RETRY` qua `outputSchema` có cấu trúc hoặc fallback dòng cuối `MISSION_VERDICT:`.
   - **Nghiệm thu cumulative**: receipt của milestone trước không bao giờ là miễn trừ regression. `mission_complete` yêu cầu mọi assertion bắt buộc của tất cả milestone pass trên HEAD tích hợp mới nhất và `planHash` hiện tại; nếu không sẽ từ chối và yêu cầu kiểm định lại.
   - **Ngân sách lượt & leo thang**: `maxValidationRounds` (mặc định `3`) đếm số vòng `mission_validate`. Mỗi lần gọi đặt trước và lưu **một attempt** trước khi spawn dù dual chạy hai validator, nên vẫn đủ 3 vòng dual đầy đủ. `ERROR`/timeout tiêu tốn attempt nhưng không tính vòng verdict. Chạm trần, `mission_complete` mở thẻ chọn **chấp nhận & đóng kèm cảnh báo** hoặc **cấp thêm 1 vòng**.
   - **Chẩn đoán không thể seal**: `allow_unmerged: true` được ghi nhận là chẩn đoán và không bao giờ cho phép seal thường.
   - **Single-shot settlement**: sau khi Worker/Validator kết thúc bởi hoàn tất, timeout hay abort, callback đến muộn bị bỏ qua và không thể ghi đè trạng thái đã chốt hay reset `phase`/`attemptsRun`.
6. **Nghiệm thu (Seal) & Dọn dẹp Worktree**:
   - `mission_complete` đóng Mission, tự động xóa các worktree tạm sạch/đã gộp (HEAD là tổ tiên của integration HEAD hoặc Lead HEAD; giữ nguyên mọi worktree còn thay đổi chưa commit hoặc còn file ignored không xác định), hoàn tất mục Goal UI đã đồng bộ và xuất báo cáo tổng hợp cuối cùng.
   - Checkout integration tạm được dọn khi seal; nhánh integration được giữ lại. Nếu nhánh đang đi trước Lead HEAD, báo cáo cuối nêu chính xác lệnh `git merge <integration-branch>` để bạn tự fast-forward checkout của mình.

## Tiện ích trực quan trên DSH WebUI

- **Thanh Dock trên khung nhập (`MissionDock`)**: hiển thị giai đoạn hiện tại, tiến độ task (`xong/tổng`), số Worker đang chạy trên trần `maxWorkers`, số vòng kiểm định (`đã dùng/tối đa`) kèm phạm vi ngân sách, thời lượng task chạy trực tiếp (client tự đếm mỗi giây khi có Worker/Validator đang chạy), cùng các nút thao tác nhanh **Tạm dừng / Tiếp tục**, **Cứu hộ** (hỏi xác nhận khi không có tác vụ nào bị treo) và **Bảng**. Mission đã đóng để lại một dòng tổng kết gọn có thể đóng thay vì biến mất.
- **Bảng Mission (Thanh bên phải & Thanh tiêu đề phiên)**: các mục có thể thu gọn và bộ lọc task (`Tất cả` / `Đang chạy` / `Có vấn đề`); thẻ task hiển thị chế độ, model được giao (tooltip route đầy đủ), `@worker`, nhánh, trạng thái tích hợp (`integrated` / `conflict (N tệp)` / `out_of_scope (N tệp)`), commit SHA rút gọn, thời lượng trực tiếp và nút **Báo cáo** mở toàn văn báo cáo Worker; **milestone pill** kèm trạng thái, số task, ngân sách kiểm định theo milestone (`đã dùng/tối đa`) và verdict Scrutiny/User Testing; kết luận Validator gần nhất kèm **blockers** và **notes**, nút mở **biên bản kiểm định**, cùng **lịch sử kiểm định** (vòng/lượt, kind, route, verdict, head SHA rút gọn, thời lượng, báo cáo từng vòng); **danh sách bằng chứng assertion** với badge `PASS`/`FAIL`/`BLOCKED`/`PENDING` và nội dung bằng chứng; mục **Integration** chỉ nêu tên nhánh, SHA rút gọn `base → head` và danh sách task xung đột/out-of-scope (không có diff, không có nút copy lệnh Git); cảnh báo worktree còn giữ. Số token chỉ hiển thị khi host thực sự báo về.
- **Dấu báo trên danh sách phiên (Thanh bên trái)**: chấm trạng thái nhỏ gọn cho biết phiên đang có Mission chạy hoặc tạm dừng.
- **Menu lệnh `/mission`**: gõ `/mission` mở danh sách thao tác có ô lọc (`status`, `models`, `board`, `history`, `worktrees`, `pause`, `resume`, `rescue` và `clear` kèm hộp thoại xác nhận).

## Kiến trúc module (`P1-5`)

`index.js` chỉ còn là điểm vào Cordis gọn (`apply`, `inject`, `Config`, định nghĩa session projection, re-exports) và giữ dưới 800 dòng. Các module triển khai:

| Module | Trách nhiệm |
|---|---|
| `controller.js` | Controller factory, state theo phiên, persistence atomic, vòng đời job/deadline, integration/lineage, seal, nối module |
| `plan-review.js` | Kiểm tra plan, markdown/card duyệt plan, `ask()` có giới hạn + `reviewTimeoutMs` + tự phục hồi `inFlightReview` treo, duyệt bền vững, đồng bộ Teams, re-approval khi Goal đổi |
| `projection.js` | Wire view WebUI (thời gian/commit/tích hợp của task, milestone, contract, lịch sử kiểm định), đồng bộ Goal UI và Agent Teams |
| `commands.js` | Phân tích/xử lý lệnh `/mission` gồm history và resume theo id |
| `worker-runner.js` | Dispatch Worker Pool/failover, worktree cô lập, lineage, deadline, settlement |
| `validation.js` | Chế độ/kind validator, parse verdict nghiêm ngặt, assertion contract, chuỗi Scrutiny → User Testing giữ `validatingStarting` xuyên suốt handoff |
| `history.js` | Sổ lịch sử `missions-index.json` atomic, giới hạn 100 bản ghi và helper tra cứu |
| `contract.js`, `artifacts.js`, `guard.js`, `integration.js`, `worktree.js`, `state.js`, `models.js`, `pool.js`, `dispatch.js`, `tools.js`, `util.js` | Milestone/assertion, artifacts, guard, Git integration, state, routing/pool, schema, helper dùng chung |

Mọi module `.js` production đều có trong `package.json` `files`/`exports`.

## Lệnh `/mission`

| Lệnh | Tác dụng |
|---|---|
| `/mission <mục tiêu>` | Bắt đầu một Mission mới trên WebUI |
| `/mission plan <mục tiêu>` | Khởi tạo Mission tường minh (hữu ích khi mục tiêu bắt đầu bằng tên lệnh phụ) |
| `/mission` / `/mission status` | Xem giai đoạn hiện tại, tiến độ task, Worker/Validator đang chạy, số vòng kiểm định và cấu hình model |
| `/mission models` | Kiểm tra route `lead`, `worker`, `validator`, tham số vận hành, phạm vi ngân sách kiểm định, allowlist model của phiên và preflight LLM trực tiếp (kèm cách xử lý khi route bị allowlist chặn) |
| `/mission board` | Xem bảng Shared Tasks của Agent Teams |
| `/mission history [limit]` | Liệt kê Mission gần đây từ `missions-index.json` (mặc định 20, tối đa 100): id rút gọn, tiêu đề/mục tiêu, pha, số milestone/task, verdict cuối, nhánh tích hợp, thời điểm cập nhật |
| `/mission resume` | Mở lại việc cấp phát cho Mission đang tạm dừng trong phiên hiện tại |
| `/mission resume <missionId>` | Khôi phục Mission paused/executing/planning/validating từ lịch sử vào phiên hiện tại: task đang dở về pending, xóa tên worker cũ, giữ nguyên worktree/integration/artifact. Mission đã completed chỉ in tổng kết lịch sử, không sửa state. Từ chối nếu phiên đang có Mission chưa đóng (hãy clear hoặc resume trong phiên gốc) |
| `/mission worktrees` | Kiểm tra các Git worktree tạm, nhánh và worktree đang giữ lại do còn thay đổi chưa gộp |
| `/mission pause` / `/mission resume` | Tạm dừng hoặc mở lại việc cấp phát Worker/Validator mới |
| `/mission rescue` | Cứu hộ khi Mission bị treo hoặc kẹt trạng thái dừng chưa xác nhận |
| `/mission gc --prune-kept` | Dọn rác các worktree cũ/mồ côi (`--prune-kept` xóa cả worktree từng giữ lại do chưa gộp) |
| `/mission clear` | Xóa trạng thái Mission hiện tại và dọn các worktree tạm sạch |
| `/mission clear --force` | Ép xóa Mission hiện tại kể cả khi cần hủy các tác vụ đang chạy hoặc đang dừng chưa xác nhận |

> `/mission start` và `/mission confirm` đã bị gỡ bỏ và luôn trả lỗi giải thích. Worker/Validator chỉ được cấp việc từ kế hoạch đã duyệt qua `mission_dispatch` / `mission_validate`.

## Cấu hình (`Plugins → Mission pilot → Configure`)

Danh sách provider, model và mức suy luận được nạp trực tiếp từ `remote.session.modelCatalog()` và tự đồng bộ khi cập nhật adapter/model hoặc khôi phục kết nối:

| Trường | Ý nghĩa |
|---|---|
| `lead` | Tùy chọn. Để trống để giữ nguyên model hiện tại của phiên; nếu chọn, `/mission <mục tiêu>` sẽ tự chuyển phiên Lead sang model này. |
| `worker` | Tùy chọn dự phòng. Model và mức suy luận cho dàn Worker song song khi `workerPool` rỗng (để trống sẽ kế thừa từ `lead`). |
| `workerPool` | Danh sách bậc model Worker có thứ tự ưu tiên (`provider`, `model`, `reasoningEffort` tùy chọn, `weight` `0–32`). Thứ tự mảng là thứ tự ưu tiên; `0` tạm dừng bậc. Để rỗng `[]` giữ nguyên hành vi một route `worker`/`lead`. |
| `workerPoolMode` | `weighted` (mặc định) chia slot theo tỉ lệ weight bằng Largest Remainder + ưu tiên khi hòa; `priority` lấp đầy quota từng bậc theo thứ tự rồi chia phần vượt quá theo tỉ lệ. |
| `validator` | Tùy chọn. Model và mức suy luận cho Validator kiểm định độc lập (để trống sẽ kế thừa từ `lead`). |
| `validatorMode` | `dual` (mặc định) chạy Scrutiny + User Testing, milestone chỉ đạt khi cả hai pass; `single` giữ một validator như trước. |
| `maxValidationRounds` | Số vòng kiểm định cho mỗi đơn vị ngân sách (`1–12`, mặc định `3`). Một vòng dual vẫn chỉ tính một lượt; `ERROR`/timeout tính lượt nhưng không tính vòng verdict. |
| `validationBudgetScope` | `milestone` (mặc định) — mỗi milestone có ngân sách riêng; `mission` — một ngân sách chung cho cả Mission. |
| `enforceSessionModelPolicy` | Mặc định `false`. DSH không áp `subagent/model-selection-policy` cho route do Host chỉ định qua `startActivation`, nên bật tuỳ chọn này có thể vô hiệu hoá các bậc Worker Pool hợp lệ. Bật để fail-closed mọi route nằm ngoài allowlist của phiên. |
| `scrutinyValidator` | Override tùy chọn cho Scrutiny (để trống sẽ kế thừa route `validator` chính). |
| `userTestingValidator` | Override tùy chọn cho User Testing (để trống sẽ kế thừa route `validator` chính). |
| `maxWorkers` | Trần số Worker chạy đồng thời (`1–8`, mặc định `2`). Lead tự động chọn từ `1` đến `maxWorkers` theo độ phức tạp từng Mission. |

Phần **Nâng cao** còn hiển thị **allowlist model của phiên** (đọc từ `@deepseek-ai/dsh-tool-subagent/model-selection-settings`) kèm hướng dẫn cấp thêm route, và cảnh báo khi route Validator trùng model với một bậc Worker Pool đang bật (thiên lệch tự đánh giá).

### Cấu hình Nâng cao (mục thu gọn)

| Trường | Mặc định | Giới hạn / Hành vi |
|---|---|---|
| `workerTimeoutMs` | `1.200.000` (20 phút) | `60.000–7.200.000` ms, hoặc đặt `0` để tắt |
| `validatorTimeoutMs` | `600.000` (10 phút) | `60.000–7.200.000` ms, hoặc đặt `0` để tắt |
| `reviewTimeoutMs` | `1.800.000` (30 phút) | `60.000–86.400.000` ms; thời gian Thẻ Duyệt Kế Hoạch chờ bạn phản hồi (`0` = chờ không giới hạn). Hết hạn thì kế hoạch giữ nguyên trạng thái lập kế hoạch và có thể đề xuất lại |
| `disposeGraceMs` | `15.000` (15 giây) | `5.000–120.000` ms thời gian dừng êm khi đóng/reload plugin |
| `autoEnableTeams` | `true` | Tự động bật Agent Teams trên phiên Lead |
| `stateTtlDays` | `14` | `0–365` ngày giữ tệp trạng thái Mission đã hoàn tất (`0` tắt tự dọn) |

## Lưu trữ, Độ bền & Yêu cầu hệ thống

- **Đường dẫn lưu trữ (`DSH_HOME`)**: Trạng thái Mission theo từng phiên được lưu tại `$DSH_HOME/storages/mission-pilot/sessions/` (mặc định `~/.dsh/storages/mission-pilot/sessions/`) và Git worktree tạm tại `$DSH_HOME/storages/mission-pilot/worktrees/`. Trạng thái Mission đang mở **được giữ nguyên qua HMR reload** khi bạn chỉnh cấu hình giữa chừng.
- **Sổ lịch sử Mission (`P1-6`)**: `$DSH_HOME/storages/mission-pilot/missions-index.json` giữ 100 bản ghi nhẹ gần nhất (`missionId`, `sessionId`, tiêu đề/mục tiêu, pha, mốc thời gian, số milestone/task, nhánh/head tích hợp, verdict cuối, attempts/rounds, tổng kết). Cập nhật không chặn khi tạo/duyệt/pause/resume/validation/complete/clear; ghi atomic (`temp + rename`, `0o600`), các bản completed/cleared được giữ làm receipt. `/mission history` và `/mission resume <id>` đọc sổ này rồi hydrate snapshot phiên gốc.
- **Mission directory (`P1-3`)**: mỗi phiên còn có `sessions/<sessionKey>/mission/` gồm `plan.md` (kế hoạch đã duyệt, milestone, task, phụ thuộc, scope, `planHash`, `approvedAt`), `validation-contract.md` (assertion, verifier, hint, trạng thái/bằng chứng mới nhất), `tasks.json` (task/milestone/route/commit/integration trực tiếp), `knowledge.md` (ghi chú kiến trúc/pitfall của Lead và Scrutiny, giới hạn 64 KB, bỏ mục cũ nhất) và `reports/` (bản sao snapshot bất biến). Thư mục quyền `0o700`, tệp ghi nguyên tử `0o600`; guard của Worker/Scrutiny/User Testing được phép đọc trực tiếp. Thư mục bị xóa cùng trạng thái phiên khi `/mission clear` hoặc TTL GC.
- **Yêu cầu Git ≥ 2.36**: Các task dùng `mode: "worktree"` yêu cầu **Git ≥ 2.36** và thư mục là Git repository đã có ít nhất một commit `HEAD`. Các task phân tích/rà soát dùng `mode: "readonly"` không yêu cầu Git.
- **Thực thi `git` phía Host**: Quá trình tạo, kiểm tra và dọn dẹp worktree chạy lệnh `git` trực tiếp trên tiến trình **DSH Host** (bên ngoài sandbox của subagent) với cơ chế kiểm tra ràng buộc đường dẫn nghiêm ngặt.
