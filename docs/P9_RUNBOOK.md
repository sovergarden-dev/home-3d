# P9 — Sự sống và âm thanh

P9 dựng người và xe từ hạt giống cố định. Cảnh chính sử dụng [gói khu phố được phép](../README.md), các bài kiểm tra cô lập dùng dữ liệu tổng hợp. Lộ trình, giờ hoạt động, lưu lượng và âm thanh đều là minh họa. [Phạm vi ban đầu](https://app.notion.com/p/e26beb96a134464fa5f46303ff86e64e)

## Mở bản local để xem tổng thể

Chạy `bun install --frozen-lockfile`, rồi `bun run dev --host 127.0.0.1`. Mở **Tùy chọn khác** để điều chỉnh **Đồ họa**, **Lưu lượng tối đa**, **Mật độ mô phỏng** và **Tiếng phố**. Chọn Dừng để giữ người và xe đứng yên, chọn 1× để tiếp tục. Mặt bằng ẩn tác nhân.

Khi chọn Đi bộ, khung cảnh nhận bàn phím ngay. Dùng WASD, phím mũi tên hoặc các nút cảm ứng để di chuyển ở tầm mắt 1,62 m. Kéo để nhìn, dùng nút khóa chuột khi cần và thả bằng Esc. Nhả phím khi đã chuyển sang nút khác cũng dừng bước đi.

Chọn **Dạo phố qua rạp Đại Quang** trong **Tùy chọn khác** trên gói khu phố khi lớp độ tin cậy đang tắt. Hành trình tự đi qua hai nhà chờ, cửa rạp, lối bắc của giao lộ, dãy cửa hàng rồi về nhà. Nút tạm dừng giữ nguyên góc nhìn. Kéo để nhìn hoặc chủ động di chuyển sẽ chuyển sang đi bộ tự do. Khi đang ẩn giao diện, nhấn Esc một lần để hiện lại các nút, nhả rồi nhấn thêm lần nữa để thoát. Thử lại với giao thông đang chạy và khi đồng hồ dừng.

Xe ôm dùng tầm mắt 1,45 m. Tạm dừng giữ vị trí, tiếp tục đi từ điểm dừng, thoát trả lại góc nhìn trước chuyến đi. Khi đồng hồ ở 0×, chọn 1× hoặc 4× để xe chạy. Nghiêng điện thoại cần cấp quyền cho chuyến đang đi. Khi đến đích hoặc rời chuyến, ứng dụng ngừng nhận dữ liệu nghiêng. Chuyến mới bắt đầu lại từ đầu tuyến. Trên màn hình nhỏ, nút tạm dừng, tiếp tục và thoát dùng biểu tượng. Khi bật Giảm chuyển động, các tác nhân đứng yên. Trong chuyến xe ôm, ứng dụng tạm ẩn những xe đứng chắn vệt chạy. Các xe khác vẫn hiện. Rời chuyến hoặc tắt Giảm chuyển động sẽ hiển thị lại các xe đó.

Chọn **Toàn khu**, xoay hết một vòng rồi kiểm tra khi mưa và ban đêm. Nhìn dọc mép cắt để kiểm tra đường, nhà, cây và xe tại vành. Thử chạm vào khoảng mây ngoài đĩa và chọn lại một nhà phía trong. Xoay điện thoại khi đang ở Mặt bằng và thu nhỏ vừa hết vành. Thử lại với lớp độ tin cậy.

Ở đoạn hè có hai dòng đi ngược, quan sát người đi bộ dừng chờ, bước sang phía trống và trở lại khi đủ chỗ. Kiểm tra cả khi có người khác đi vào khoảng vừa nhường. Đếm riêng thời gian chờ tại chỗ và tiến độ dọc tuyến để phát hiện trường hợp chỉ bước qua lại. Đối chiếu số lượt qua đoạn, tín hiệu và số lượt đến cửa theo từng hạt giống. [Kết quả mô phỏng](CODEX_LOG.md#hàng-chờ-và-lưu-lượng)

Trên đoạn ngắn nối hai giao lộ, quan sát xe buýt vừa ra khỏi nút trước khi xe phía sau rẽ sang nhánh khác. Kiểm tra vị trí đuôi xe, khoảng trống khi chuyển hướng và việc cả hai xe đi tiếp. Đo số khung ứng dụng gửi trong cùng thời lượng ở góc nhà, Toàn khu nắng và Toàn khu mưa. Trên màn hình 90 Hz, ghi cả phân bố khoảng cách giữa các khung để nhận ra nhịp xen kẽ ngắn và dài. [Kết quả trên Android](CODEX_LOG.md#so-sánh-hai-bản-trên-android)

Để thử va chạm, đi từ hai nhà chờ qua chỗ ngắt dải cây tới mái đón Đại Quang. Đi sát cửa, trượt ngang rồi lùi ra. Bật lớp độ tin cậy để xem phần đất phía dưới khối minh họa, sau đó tắt ngay khi đang đứng trong khối. Kiểm tra có thể đi tiếp ở vị trí trống. Với xe ôm, thử cả khi có xe khác, khi tắt lớp sống và khi chuyển lớp độ tin cậy giữa chuyến. Trên gói nhà, hành trình dài khoảng 399 m theo đường, nằm trong bán kính 300 m và kết thúc bằng thông báo cuối tuyến. [Quyết định về va chạm và hướng chạy](DECISIONS.md)

## Đồng hồ, đồ thị và nguồn dữ liệu

Điều khiển Dừng/1×/4× của P8 dùng chung; đồng hồ lịch P8 vẫn là 1 phút/giây tại 1× theo quy ước đã được chấp nhận, còn vận tốc tác nhân tại 1× là một giây chuyển động/giây thực. P9 tích phân bước cố định 1/30 giây, kẹp dt và bỏ catch-up khi ẩn tab; không tạo vòng RAF/timer riêng. Đổi giờ/mật độ/lớp/mode không dựng lại world.

Đường và footprint đang hiển thị được đọc để tạo đồ thị và BVH client-only. Làn/lối đi/bề rộng thiếu là inferred, không ghi ngược vào working package. Đồ thị thiếu đoạn sử dụng được làm lớp sống tắt có lý do; khi hành lang bị footprint chặn, có thể không tạo tác nhân thay vì xuyên hình học. Tác nhân đi trên các cạnh nối tại nút có cùng tầng/cấu trúc, có làn/lối đi suy ra, ưu tiên giao lộ xác định và khoảng cách vật lý bảo thủ; cuối mạng không có cạnh ra thì fade rồi tái bố trí an toàn, không vòng/teleport trên cạnh đang thấy. Footprint và mọi lô (kể cả lô trống) là vùng tránh; đoạn suy ra bị vật cản cắt có thể bị bỏ hoàn toàn thay vì đoán đường vòng. Ranh va chạm là ranh fixture/gói, không phải xác nhận ranh thửa. Footprint thiếu chiều cao dùng tường va chạm bảo thủ cao 3 m; không thay chiều cao nguồn.

Giới hạn tác nhân lần lượt là 60, 200, 800 ở ba mức giao diện và 2.000 ở mức `ultra` trong bộ mô phỏng. Khi đổi đồ họa, lưu lượng giữ theo thiết lập riêng. Nút chuyển nhanh trên màn hình lớn thay đổi cả hai. Mức lưu lượng có thể giảm sau hai giây FPS thấp và tăng lại khi có đủ dư địa trong năm giây. Chuyển về mật độ 0 rồi khôi phục sẽ tiếp tục hành trình cũ. Thử xoay màn hình, chuyển mức và bật tắt lớp độ tin cậy khi người đi bộ đang qua đường.

Tối đa 20 nhóm hình học cho mười loại tác nhân và một nhóm đèn. Hai nhóm nhân vật có khớp dùng quãng đường để tính bước chân, vòng quay bánh xe và tư thế theo vận tốc. Khi mưa, lớp thời tiết dùng thêm một nhóm vệt nước ở bánh sau. Bốn người trên tuyến mẫu gồm hai người từ nhà chờ đến rạp hoặc cửa hàng và một cặp cùng đi giữa nhà với dãy cửa hàng. Họ chờ ở điểm đến và lưu lượt đến trong bộ nhớ của phiên.

## Tiếng phố và clip cục bộ

Chọn **Tiếng phố** để bật hoặc tắt âm thanh tổng hợp. Tiếng xe máy thay đổi theo khoảng cách, hướng camera, vận tốc tương đối theo đường ngắm và vật cản. Một cảnh dùng tối đa một AudioContext, khởi tạo sau thao tác bật tiếng hoặc nạp clip. Thử ẩn tab, quay lại, bật tắt tiếng và rời trang để kiểm tra trạng thái âm thanh cùng số listener.

Khe clip ở Thời gian → Nạp clip cục bộ nhận manifest JSON và tệp audio tối đa 1.000.000 byte. Manifest có `name`, `size`, `type`, `sha256` (64 ký tự hex). Ví dụ chỉ dùng clip tự tổng hợp:

```json
{
  "name": "synthetic.wav",
  "size": 1644,
  "type": "audio/wav",
  "sha256": "<SHA-256 của chính bytes clip>"
}
```

Tệp/manifest chỉ ở phiên trình duyệt, không upload, không lưu localStorage/IndexedDB và không nằm trong export world. Thiếu/lỗi clip dùng tổng hợp. Thư mục tùy chọn `src/engine/life/audio-local/` bị gitignore; không tự fetch đường dẫn, không tải từ bên thứ ba, không xin micro. Không commit audio hoặc asset trên 1 MB. Muốn tạo manifest cho clip riêng phải làm bên ngoài repo; tên/hash clip riêng không đưa vào PR/Notion/log.

## Cổng kiểm chứng

- Frozen install; `bun run check`; pipeline synthetic dry-run.
- Full Playwright Chromium/Firefox/WebKit trên đúng mã cuối. Chromium yêu cầu WebGL2; fallback/GPU skips ở hai browser còn lại phải báo riêng, không gọi GPU pass.
- Production build và local smoke, không deploy. Pixel/capture thật, mobile 390×844, landscape 740×390, VI/EN, reduced-motion, context recovery, no-network sentinel.
- Benchmark before là `main` full SHA `7221b0c416633d2bd4273afdbd77b894b9ac5f23`; ba lượt cùng fixture/camera/giờ/viewport/DPR. Giữ raw slow frame; tách idle/parse/build/capture. Ngưỡng đặt trước: chi phí update P9 tier mid p95 ≤ 4 ms CPU; latency đổi presentation mục tiêu <100 ms sau warm-up. SwiftShader không chứng nhận GPU vật lý.
- Soak ≥20 phút/≥20 chu kỳ có raw retained-JS-memory estimate, AudioContext/node/listener/RAF. Estimate không phải GPU memory.
- Một `workflow_dispatch` cuối ở stable full head với bốn job tên hiện hữu; không sửa workflow/guard để làm xanh.

Kết quả chạy, counts, skips, raw artifacts và giới hạn được ghi trong receipt cuối trên scope/PR, không lấy dự định ở runbook này làm bằng chứng đã đạt.

## Ranh giới bàn giao

Nhánh `feat/p9-life-sound`, PR thường vào `main`, không stacked. Chỉ `SUBMITTED_FOR_TECHNICAL_REVIEW`; Notion AI quyết định review. Không merge/auto-merge/Publish/deploy, đổi Lovable sync/settings, viết lại lịch sử đã push, xóa nhánh hoặc mở P10–P13. Không giao checklist QA lẻ cho chủ dự án. GPU vật lý, native Safari/iOS/Android và khu thật chưa chạy ghi NOT_VERIFIED, không suy từ headless.

## Batch review vòng 1 — P9-R1…R4

Đối chứng WebKit H6 20 vòng trên main `7221b0c` và P9 cũ `9c6893c`, cùng máy ba lượt: tách mở gói, Mặt bằng/Đi bộ/Diorama, capture, Giới thiệu/Về phố/ready; ghi mountWorld/createLifeRuntime, enter/exit POV và frame. Probe bên ngoài dùng weak references để không tự giữ renderer/canvas; số context logic đã lost không phải bằng chứng driver đã thu hồi VRAM. So với bảng từng bài CI P8 `d93b908`, không quy chậm do hạ tầng nếu chưa có bằng chứng.

Bản sửa dùng demand render cho Walk đứng yên, vẫn đánh thức bằng input/pose và giữ frame cuối. Dispose mọi batch instance, kể cả đèn, và detach group cũ. Tách constructor/resume AudioContext, tổng hợp buffer/node và draw đầu; context vẫn chỉ tạo trong gesture. Nếu phần first-draw còn vượt 100 ms trên SwiftShader thì giữ NOT_MET, không đổi ngưỡng. BVH là mã riêng `src/engine/life/collision.ts`; `three-mesh-bvh` không cài, không thêm dependency.

Trước nộp: ít nhất năm lượt WebKit H6 liên tiếp nguyên bài; frozen install/full check/pipeline dry-run/ba browser/production smoke cùng mã cuối. Mục tiêu H6 WebKit CI ≤70 giây, test timeout vẫn 90 giây. Chỉ một workflow_dispatch mới tại head mới; nếu đỏ thì dừng, giữ trace + bảng pha cho reviewer, không dispatch lại hoặc rerun run cũ `39654782393`. Kết quả thực ở receipt, không lấy hướng dẫn này làm bằng chứng đã đạt.
