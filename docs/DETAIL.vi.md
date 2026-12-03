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
   - Lead khảo sát phạm vi liên quan bằng các công cụ đọc rồi gọi `mission_propose_plan` để hiển thị **Thẻ Duyệt Kế Hoạch** gốc của DSH (`userQuestions` với intent `plan-review`) kèm danh sách task, phụ thuộc, chế độ chạy và cấu hình 3 model `Lead / Worker / Validator`.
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
5. **Cổng kiểm định Validator độc lập (`outputSchema`, `PASS_WITH_NOTES`, ngân sách lượt)**:
   - Khi mọi Worker hoàn tất, Lead gọi `mission_validate` (truyền `candidate_report` trực tiếp hoặc `report_path` để tạo bản chụp snapshot bất biến) nhằm khởi chạy **Validator** độc lập trên route `validator` (cũng được **`ToolsService.guard`** bảo vệ chỉ đọc).
   - **Kiểm định gắn với integration**: khi mọi task worktree hoàn tất đã được tích hợp, Validator chạy với `cwd` là integration worktree và prompt nêu rõ branch/HEAD tích hợp; nếu chưa tích hợp, hệ thống từ chối trừ khi `allow_unmerged: true` (chỉ chẩn đoán). Verdict PASS lưu `validatedHeadSha` + `validatedPlanHash`; nếu HEAD integration hoặc plan hash đổi sau đó, PASS cũ bị vô hiệu và `mission_complete` từ chối seal thường cho đến khi kiểm định lại.
   - **Containment `report_path`**: đường dẫn phải tuyệt đối, nằm trong workspace của Lead hoặc thư mục báo cáo Mission, dùng `.md`/`.txt`/`.json`/`.log`, không chứa thành phần nhạy cảm (`/etc/passwd`, `~/.ssh`, `.env`, credentials, khóa bí mật) và không chứa symlink. Mọi nỗ lực đọc tệp host tùy ý bị từ chối trước khi tạo snapshot hoặc spawn.
   - Validator trả về kết quả kiểm định có cấu trúc qua **`outputSchema`** của DSH với một trong ba kết luận:
     - **`PASS`** — đạt toàn bộ tiêu chí nghiệm thu kèm bằng chứng xác thực; sẵn sàng đóng Mission.
     - **`PASS_WITH_NOTES`** — đã đạt toàn bộ tiêu chí cốt lõi, chỉ còn lưu ý diễn đạt/chỉnh nhỏ không chặn nghiệm thu; Lead cập nhật lưu ý rồi đóng ngay mà không mở thêm vòng lặp thừa.
     - **`RETRY`** — còn lỗi nghiêm trọng (blocker); Lead điều phối sửa đúng trọng tâm rồi kiểm định lại.
   - **Ngân sách lượt kiểm định & leo thang**: `maxValidationRounds` (mặc định `3`) giới hạn **số lượt chạy**, không chỉ số vòng có verdict. Mỗi lượt được đặt trước và lưu bền vững trước khi spawn, nên `ERROR`, timeout, abort và crash/HMR đều tiêu tốn ngân sách và không thể lặp vô hạn. Chạm trần, `mission_complete` mở thẻ tương tác để bạn chọn **chấp nhận & đóng kèm cảnh báo** hoặc **cấp thêm 1 vòng**.
   - **Kiểm định chẩn đoán không thể seal**: `allow_unmerged: true` được ghi nhận là lượt chẩn đoán và không bao giờ cho phép seal thường. Hãy tích hợp sạch và kiểm định lại bình thường, hoặc xác nhận rõ ràng việc đóng kèm cảnh báo tại thẻ leo thang.
   - **Kết toán một lần**: sau khi Worker/Validator kết thúc bởi hoàn tất, timeout hoặc abort, mọi callback kết quả đến muộn đều bị bỏ qua và không thể ghi đè trạng thái đã kết toán hay làm sai `phase`/`attemptsRun`.
6. **Nghiệm thu (Seal) & Dọn dẹp Worktree**:
   - `mission_complete` đóng Mission, tự động xóa các worktree tạm sạch/đã gộp (HEAD là tổ tiên của integration HEAD hoặc Lead HEAD; giữ nguyên mọi worktree còn thay đổi chưa commit hoặc còn file ignored không xác định), hoàn tất mục Goal UI đã đồng bộ và xuất báo cáo tổng hợp cuối cùng.
   - Checkout integration tạm được dọn khi seal; nhánh integration được giữ lại. Nếu nhánh đang đi trước Lead HEAD, báo cáo cuối nêu chính xác lệnh `git merge <integration-branch>` để bạn tự fast-forward checkout của mình.

## Tiện ích trực quan trên DSH WebUI

- **Thanh Dock trên khung nhập (`MissionDock`)**: hiển thị giai đoạn hiện tại, tiến độ task (`xong/tổng`), số Worker đang chạy trên trần `maxWorkers`, số vòng kiểm định (`đã dùng/tối đa`) cùng các nút thao tác nhanh **Tạm dừng / Tiếp tục**, **Cứu hộ** và **Bảng**.
- **Bảng Mission (Thanh bên phải & Thanh tiêu đề phiên)**: liệt kê danh sách task trực tiếp (ID, trạng thái, chế độ, `@worker`, nhánh Git), kết luận + tóm tắt gần nhất của Validator và cảnh báo worktree còn giữ lại.
- **Dấu báo trên danh sách phiên (Thanh bên trái)**: chấm trạng thái nhỏ gọn cho biết phiên đang có Mission chạy hoặc tạm dừng.
- **Menu lệnh `/mission`**: gõ `/mission` mở danh sách thao tác có ô lọc (`status`, `models`, `board`, `worktrees`, `pause`, `resume`, `rescue` và `clear` kèm hộp thoại xác nhận).

## Lệnh `/mission`

| Lệnh | Tác dụng |
|---|---|
| `/mission <mục tiêu>` | Bắt đầu một Mission mới trên WebUI |
| `/mission plan <mục tiêu>` | Khởi tạo Mission tường minh (hữu ích khi mục tiêu bắt đầu bằng tên lệnh phụ) |
| `/mission` / `/mission status` | Xem giai đoạn hiện tại, tiến độ task, Worker/Validator đang chạy, số vòng kiểm định và cấu hình model |
| `/mission models` | Kiểm tra route `lead`, `worker`, `validator`, tham số vận hành và preflight LLM trực tiếp |
| `/mission board` | Xem bảng Shared Tasks của Agent Teams |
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
| `maxWorkers` | Trần số Worker chạy đồng thời (`1–8`, mặc định `2`). Lead tự động chọn từ `1` đến `maxWorkers` theo độ phức tạp từng Mission. |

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
- **Yêu cầu Git ≥ 2.36**: Các task dùng `mode: "worktree"` yêu cầu **Git ≥ 2.36** và thư mục là Git repository đã có ít nhất một commit `HEAD`. Các task phân tích/rà soát dùng `mode: "readonly"` không yêu cầu Git.
- **Thực thi `git` phía Host**: Quá trình tạo, kiểm tra và dọn dẹp worktree chạy lệnh `git` trực tiếp trên tiến trình **DSH Host** (bên ngoài sandbox của subagent) với cơ chế kiểm tra ràng buộc đường dẫn nghiêm ngặt.
