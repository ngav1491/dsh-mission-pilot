# Mission pilot

`Mission pilot` mang luồng điều phối **Lead → Thẻ duyệt WebUI → Worker song song → Validator độc lập → Nghiệm thu (Seal)** trực tiếp lên giao diện **DSH WebUI**. Bạn chỉ cần gõ `/mission <mục tiêu>` một lần và bấm nút duyệt trên thẻ kế hoạch; phần chia task, tạo bảng Shared Tasks, tách Git worktree (khi cần sửa code), chờ kết quả và kiểm định chéo đều do Lead tự động điều phối.

## Luồng hoạt động trên DSH WebUI

1. Mở một phiên gốc tại thư mục dự án trên DSH WebUI và gõ:
   ```
   /mission <mục tiêu bất kỳ>
   ```
   *(Ví dụ: `/mission em tiến hành đánh giá toàn bộ repo hiện tại và đề xuất tối ưu`)*
2. **Tự động chuẩn bị**: Plugin tự bật `Agent Teams` cho phiên, đồng thời chuyển phiên Lead sang model đã chọn trong mục `lead` (nếu có cấu hình).
3. **Khảo sát & Thẻ Duyệt Kế Hoạch**: Lead khảo sát nhanh phạm vi liên quan rồi gọi `mission_propose_plan` để bật **Thẻ Duyệt Kế Hoạch** ngay trong khung chat WebUI với danh sách task và cấu hình 3 model `Lead / Worker / Validator`.
   - Bấm **`Duyệt & Chạy Mission`** để đồng ý thực thi.
   - Bấm **`Chỉnh sửa kế hoạch`** (kèm góp ý nếu muốn) để Lead điều chỉnh lại.
4. **Bảng Shared Tasks & Chạy dàn Worker song song**:
   - Ngay khi bấm duyệt, toàn bộ task tự động được tạo lên bảng **Shared Tasks** của Agent Teams.
   - Tác vụ chỉ đọc/đánh giá (`mode: "readonly"`) chạy thẳng trên thư mục làm việc hiện tại mà không cần tạo Git worktree.
   - Tác vụ sửa mã nguồn (`mode: "worktree"`) được tự động cấp phát một **Git worktree liên kết sạch** bên ngoài thư mục checkout chính (`~/.dsh/storages/mission-pilot/worktrees/...`) để tránh đè file nhau khi chạy song song (tối đa `maxWorkers`, từ `1` đến `8`).
   - Worker chạy với cơ chế `delivery: 'parent'`: ngay khi xong việc, báo cáo tự động chảy về đánh thức phiên Lead.
5. **Cổng kiểm định độc lập (`Validator`) & Đóng Mission (`Seal`)**:
   - Khi mọi Worker hoàn thành, Lead bắt buộc chạy `mission_validate` để khởi tạo **Validator** độc lập (dùng model `validator`, chỉ đọc/kiểm chứng).
   - Nếu Validator trả về `MISSION_VERDICT: RETRY`, Lead tự điều phối Worker bổ sung rồi kiểm định lại.
   - Khi đạt `MISSION_VERDICT: PASS`, Lead gọi `mission_complete` để dọn sạch các worktree tạm đã tích hợp (giữ nguyên worktree còn thay đổi chưa gộp) và xuất báo cáo tổng hợp cuối cùng.

## Lệnh `/mission` rút gọn trên WebUI

| Lệnh | Tác dụng |
|---|---|
| `/mission <mục tiêu>` | Bắt đầu Mission mới trên WebUI |
| `/mission` | Xem nhanh tiến độ Mission hiện tại và cấu hình model 3 vai trò |
| `/mission models` | Kiểm tra chi tiết route + preflight của `lead`, `worker`, `validator` |
| `/mission board` | Xem bảng Shared tasks của Agent Teams |
| `/mission pause` / `/mission resume` | Tạm dừng hoặc mở lại việc cấp phát Worker/Validator mới |
| `/mission clear` | Xóa trạng thái Mission hiện tại (và dọn worktree tạm sạch) |

## Cấu hình model theo vai trò

Mở **Plugins** → **Mission pilot** → **Configure** để chọn trực tiếp từ danh sách model đang hoạt động của DSH (`remote.session.modelCatalog()`):

| Trường | Ý nghĩa |
|---|---|
| `lead` | Tùy chọn. Để trống để giữ nguyên model hiện tại của phiên; nếu chọn, Mission tự động chuyển phiên sang model này khi khởi chạy `/mission <mục tiêu>`. |
| `worker` | Tùy chọn. Model và mức suy luận dùng cho các Worker song song; để trống sẽ kế thừa từ Lead. |
| `validator` | Tùy chọn. Model và mức suy luận dùng cho Validator kiểm định độc lập; để trống sẽ kế thừa từ Lead. |
| `maxWorkers` | Số Worker chạy đồng thời tối đa, từ `1` đến `8` (mặc định `2`). |

## Độ bền trạng thái

- Trạng thái Mission (`objective`, danh sách `tasks`, tiến độ và kết quả kiểm định) được lưu tự động theo từng phiên tại `~/.dsh/storages/mission-pilot/sessions/` nên **không bị mất khi HMR reload plugin** (ví dụ lúc bạn chỉnh cấu hình model trong trang Plugins rồi quay lại chat).
