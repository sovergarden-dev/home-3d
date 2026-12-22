# Nhật ký Codex — Phố Nhà Mình

## Hiện trạng (22/12/2026) — Hình học nhà số 58

Phiên bản 0.11.0 dùng cùng hình học đã căn cho thân nhà, vùng chọn, camera đi bộ và người mô phỏng. Bài kiểm tra chọn công trình sau khi đổi lớp đối chiếu hai phía của mặt tiền và khoảng dừng của camera. [Cách đồng bộ](DECISIONS.md#hình-học-nhà-số-58-trong-chế-độ-đi-bộ-22122026)

Trên Windows, `bun run check` đạt 865 bài có đo độ phủ, 2 bài hiệu năng và 281 bài xử lý dữ liệu. Hai bài quyền tệp POSIX được bỏ qua. Vỏ ứng dụng sau nén gzip 139.270 byte. Kiểm tra Chromium trước khi chỉnh hướng qua đường đạt 10/10. Sau khi chỉnh, cả hai lối phía nam có người đi trọn hai chiều trong bài hồi quy. Bản dựng đạt 5/5 bài PWA và kiểm tra Worker cục bộ với dữ liệu giả lập. Kết quả này chưa xác nhận thời gian chờ tối đa trong lượt chạy dài.

Ở [lượt CI đầu của PR #70](https://github.com/sovergarden-dev/home-3d/actions/runs/51071240912), WebKit hết thời gian tải các gói Ubuntu. Chromium đạt sau khi chạy lại trên cùng mã. Hai lần sau, bản mới hoàn thành 20 lần chuyển góc nhưng bản tham chiếu không khởi động đúng. Bản tham chiếu `ba0c67a` cần `sonner` và `@tanstack/react-query` đã gỡ ở bản mới. Cài riêng theo tệp khóa của bản tham chiếu trong thư mục tạm, kiểm tra cục bộ đạt 20.114 ms. [Cách chạy](../scripts/h6-ci-baseline.mjs)

## Nhà số 58 và quyền ưu tiên tại giao lộ (22/12/2026)

Đã tách phần dựng nhà số 58, các điểm đi bộ trước cửa, logic cấp lượt và phép xét giao nhau giữa các hướng rẽ. Nhãn hiện hành là “Mô hình minh họa” và “Illustrative model”. Mô hình nhà mới chờ bản vẽ hoặc dữ liệu khảo sát. Đã rà soát mã và phần thay đổi. Hiển thị và chuyển động sau khi tách ở trạng thái `NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#nhà-số-58-và-quyền-ưu-tiên-tại-giao-lộ-22122026)

## Đoạn đi bộ ngắn và lượt rẽ (22/12/2026)

Đã sửa cách xét lối ra trên đoạn đi bộ ngắn và cách cấp lượt ở đầu hàng. Bản cục bộ trên nền `c88b0b7` đã được rà soát tĩnh. Hiệu quả trong mô phỏng ở trạng thái `NOT_VERIFIED`. [Quy tắc vào giao lộ](DECISIONS.md#đoạn-đi-bộ-ngắn-và-lượt-rẽ-22122026)

Ở mật độ mặc định, dữ liệu trước lần sửa này ghi nhận một người chờ 218 giây ở hạt 793. Người phía sau dừng trên đường rẽ vào cùng đoạn chỉ dài 0,5 m giữa hai chỗ rẽ. Ở hạt 90422, phần chờ vượt 30 giây của người đi bộ giảm từ 1.771 xuống 1.671 giây trong khi tổng của mọi tác nhân tăng từ 4.816 lên 6.279 giây. [Số đo trước khi sửa](#hai-nút-rẽ-liền-nhau-và-nhà-chờ)

## Lối qua đường và góc Toàn khu (22/12/2026)

Bản cục bộ trên nền `c88b0b7` đạt một phần (`PARTIAL`). Đã gỡ ca chờ 399 giây và hàng xe ở hạt 793 mật độ 3,5. Còn trường hợp đứng lâu nhất 218 giây. Chỉ đo trên máy tính. Mốc 30 FPS trên Android ở trạng thái `NOT_VERIFIED`, thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#lối-qua-đường-và-góc-toàn-khu-22122026)

### Hai nút rẽ liền nhau và nhà chờ

Mỗi dòng cộng ba lượt 600 giây với hạt 90421, 90422 và 793, mức 200 tác nhân, cùng [quy ước đo](#lối-rẽ-và-hàng-chờ). Thời gian chờ cộng phần vượt 30 giây của từng đợt dừng.

| Người trên 100 m | Người đi bộ đứng quá 120 giây | Tất cả tác nhân đứng quá 120 giây | Chờ lâu nhất (giây) | Tổng chờ (giây) | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 | 6 → 3 | 12 → 4 | 399 → 218 | 13.921 → 14.652 | 14.218 → 14.166 |
| 3,5 | 9 → 2 | 21 → 6 | 326 → 203 | 13.610 → 10.257 | 14.181 → 14.412 |

Ở mật độ 3, hạt 90421 giảm từ 7 xuống 2 tác nhân đứng lâu. Tác nhân từng kẹt 399 giây dừng lâu nhất 11 giây trong 450 giây đầu. Ở hạt 90422, số ca đứng quá 120 giây về 0 nhưng thời gian chờ cộng dồn tăng từ 4.816 lên 6.279 giây. Ở mật độ 3,5, hạt 793 giảm từ 13 ca về 0, lượt đến đích của người đi từ nhà chờ phía tây tăng từ 14 lên 21.

Kiểm tra 317.067 cặp ở gần nhau theo từng bước mô phỏng, loại người bán hàng và các cặp khác cao độ, ghi nhận 0 lần chồng hộp. Thử riêng bốn người ghé cửa ở cả hai mật độ, lần lượt 60, 200 và 800 tác nhân, 90 giây nắng rồi 90 giây mưa. Trong 129.600 mẫu có 0 lần chồng hộp. Cả ba mức có 6, 5, 15, 15 lượt đến đích ở mật độ 3 và 5, 4, 15, 15 ở mật độ 3,5.

### Chi tiết khi thu nhỏ sa bàn

Windows, Chrome 159.0.8154.110, GTX 1660 Ti qua ANGLE D3D11, cửa sổ 423 × 804 px CSS, DPR thiết bị 1,7, mức thấp, khử răng cưa bốn mẫu. So hai bản dựng cục bộ, một mẫu 4,2 giây mỗi góc. Góc Toàn khu giữ 931 công trình nguồn và gửi đủ 60 tác nhân ở khung cuối.

| Toàn khu | Tam giác ở khung cuối | Lượt vẽ | Nhịp gửi WebGL (FPS) | Khoảng khung p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Nắng | 265.236 → 232.248 | 66 → 66 | 142,85 → 144,05 | 7,7 → 7,7 |
| Mưa | 265.520 → 232.532 | 69 → 69 | 143,79 → 143,81 | 7,5 → 7,6 |

Sau khi về nhà trong mưa, cả hai bản có 248.262 tam giác. Đã đối chiếu ảnh Toàn khu và thử Mặt bằng, Đi bộ, đổi mức đồ họa, tắt bật giao thông, đổi góc khi đồng hồ dừng và trở về Diorama. TypeScript, ESLint trên bốn tệp, 218 bài Vitest liên quan và bản dựng đều đạt. Vỏ ứng dụng sau nén gzip 139.269 byte.

## Nhường đường và tầm nhìn (22/12/2026)

Bản cục bộ trên nền `c88b0b7` đạt một phần (`PARTIAL`). Đã gỡ trường hợp đối đầu kéo dài 489 giây. Còn hàng chờ ở cả hai mật độ. Lượt này đo trên máy tính, mục tiêu 30 FPS Android của bản mới ở trạng thái `NOT_VERIFIED`. Trạng thái thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#nhường-đường-và-tầm-nhìn-22122026)

### Tránh nhau tại đầu đoạn đường

Đối chiếu ba hạt 90421, 90422 và 793 ở mỗi mật độ theo [cách đo 600 giây](#lối-rẽ-và-hàng-chờ). Mỗi dòng cộng ba lần chạy. Cột đứng lâu đếm tác nhân có lúc ở trong bán kính 10 cm quá 120 giây, mỗi tác nhân tối đa một lần mỗi lượt.

| Người trên 100 m | Người đi bộ đứng lâu | Tất cả tác nhân đứng lâu | Chờ sau 30 giây, tổng giây | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: |
| 3 | 18 → 6 | 22 → 12 | 18.608 → 13.921 | 13.618 → 14.218 |
| 3,5 | 12 → 9 | 17 → 21 | 13.460 → 13.610 | 13.998 → 14.181 |

Ở mật độ mặc định, cặp người đi bộ và chó tại hạt 90421 dừng lâu nhất khoảng 12,6 giây mỗi bên trong 170 giây đầu. Trên cả lượt 600 giây, thời gian đứng lâu nhất của mọi tác nhân còn 399 giây. Ở mật độ 3,5, hạt 793 tăng từ 4 lên 13 tác nhân đứng lâu, số lượt tới cửa từ nhà chờ phía tây giảm từ 22 xuống 14. Cả sáu lượt có 163.521 mẫu bước tránh, 0 lần chồng hộp. Phép thử riêng bốn người ghé cửa trong 180 giây nắng rồi mưa ở 60, 200 và 800 vị trí có 0 lần chồng hộp trong 129.600 mẫu.

### Đồ họa theo tầm nhìn

Chrome trên Windows, GTX 1660 Ti, khung 423 × 804 px CSS, tỷ lệ điểm ảnh thiết bị 1,7, mức thấp, khử răng cưa bốn mẫu. Mỗi bản có một cửa sổ đo khoảng 4,2 giây mỗi góc. Đếm lúc gửi lệnh WebGL và lấy số tam giác ở cuối cửa sổ. Vị trí tác nhân thay đổi theo thời gian.

| Cảnh mưa | Tam giác trước → sau | Lượt vẽ trước → sau | Nhịp gửi khung trước → sau, FPS |
| --- | ---: | ---: | ---: |
| Tại nhà | 264.486 → 244.260 | 69 → 63 | 135,90 → 143,28 |
| Toàn khu | 265.148 → 265.520 | 69 → 69 | 138,78 → 143,75 |
| Đi bộ | 297.904 → 274.436 | 60 → 50 | 142,34 → 143,77 |

Kiểm tra cùng góc Về nhà mình khi đồng hồ tạm dừng cho 17 tác nhân trong tầm nhìn, 60 khi xem Toàn khu và 17 khi trở về. Chuyển mức cao, thấp, trung bình rồi cao cho 800, 60, 200 và 800 tác nhân mô phỏng. Cả bốn lần đều có một canvas và 70 đối tượng hình học trong bộ đếm của Three.js. TypeScript, ESLint trên 7 tệp, bản dựng, kiểm tra dung lượng và 275 bài Vitest liên quan đều đạt. Đã thử mở ngoại tuyến, lỗi bộ đệm và trình duyệt chặn worker.

## Quyền rẽ và lần mở đầu trên điện thoại (22/12/2026)

Bản cục bộ trên nền `c88b0b7` đạt một phần (`PARTIAL`). Còn người chờ quá hai phút và nhịp gửi khung trên Android dưới 30 FPS. Trạng thái thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#quyền-rẽ-và-chi-tiết-mặt-tiền-22122026)

### Kiểm tra đoạn giữa lối rẽ

Dùng lại [cách đo 600 giây](#lối-rẽ-và-hàng-chờ) với các hạt 90421, 90422 và 793. Mỗi cột cộng ba lượt theo mật độ. Tính cả động vật trong cột chuyển đoạn đi bộ.

| Người trên 100 m | Người đi bộ đứng lâu | Tất cả tác nhân đứng lâu | Chậm dọc tuyến | Chuyển đoạn đi bộ | Tổng lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 | 36 → 18 | 63 → 22 | 66 → 27 | 3.883 → 4.041 | 13.803 → 13.618 |
| 3,5 | 13 → 12 | 20 → 17 | 23 → 21 | 4.259 → 4.355 | 13.621 → 13.998 |

Ở mật độ mặc định, số người đứng lâu theo từng hạt lần lượt là 28 → 7, 3 → 3 và 5 → 8. Hạt 90421 còn một trường hợp đứng 489 giây, lượt tới cửa từ nhà chờ phía tây tăng từ 12 lên 18. Tổng thời gian chờ sau 30 giây giảm từ 24.425 xuống 18.608 giây. Ở mật độ 3,5, thời gian đứng lâu nhất giảm từ 464 xuống 340 giây. Trên cả hai mật độ, 169.889 mẫu nhường lối có 0 lần chồng hộp. Thử bốn người ghé cửa qua nắng và mưa ở 60, 200 và 800 vị trí cho cùng số lượt đến đích như trước, 0 lần chồng hộp trong 129.600 mẫu.

### Mở khu phố qua USB và giả lập 4G

Android 14, Chrome 159, Mali-G57, 423 × 804 px CSS, mức thấp, 60 vị trí. Mỗi bản dùng một địa chỉ cục bộ mới qua USB có gzip, sau đó tải lại ba lần. Nhiệt độ pin đầu và cuối phiên là 32,3 và 34,4 °C.

| Phép đo | Trước | Sau |
| --- | ---: | ---: |
| Lần đầu sẵn sàng | 6,70 giây | 4,95 giây |
| Dựng lưới lần đầu | 2.798 ms | 1.336 ms |
| Trung vị tải lại | 3,83 giây | 3,57 giây |
| Gửi khung khi mưa tại nhà trong 4 giây | 25,47 FPS | 26,39 FPS |
| Gửi khung khi mưa ở Toàn khu trong 5,8 giây | 26,27 FPS | 26,99 FPS |

Mỗi bản có một mẫu mở đầu. Nhịp đo tại lúc gửi lệnh WebGL. Trong hai lần bật mưa mỗi góc, khoảng cách lớn nhất giữa các khung ở 1,6 giây đầu giảm từ 73 xuống 68,7 ms tại nhà và từ 107,2 xuống 82,6 ms ở Toàn khu. Tắt khử răng cưa trong thử nghiệm riêng đạt 28,74 và 28,79 FPS khi mưa. Bản dùng thực tế giữ khử răng cưa bốn mẫu trên máy này.

Lưới chi tiết mặt tiền dùng 56.136 tam giác khi thu nhỏ, 91.260 khi nhìn gần hoặc xuất ảnh lớn trong phép thử và 16.582 mặt hướng lên khi nhìn thẳng từ trên. Kiểm tra trên điện thoại gồm trời nắng, mưa, mép sa bàn trong mây, Mặt bằng, Đi bộ và trở về Diorama.

Trên Windows, Chrome 159 với GTX 1660 Ti giới hạn tải xuống 1,6 Mbps và độ trễ 150 ms ở trang và service worker. Cả sáu lần mở mới dựng cục bộ trong 6,36–7,09 giây, sáu lần tải lại dùng dữ liệu chuẩn bị sẵn trong 1,20–1,37 giây. Thử ngoại tuyến, bộ đệm hỏng và worker bị chặn đều hiện một cảnh, 931 công trình nguồn, 916 khối ước lượng, đủ sáu biến thể và một canvas.

## Mật độ người đi bộ và tải lại (22/12/2026)

Bản cục bộ trên nền `c88b0b7`. Mật độ người đi bộ trong [cấu hình khu phố](../src/engine/life/homeTraffic.ts) là 3 người trên 100 m. Phép đo 600 giây của các lượt trước dùng 3,5 người trên 100 m. Các kết quả dưới đây dùng cùng bộ ba hạt giống cho mỗi mật độ. Trạng thái thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#lối-rẽ-và-dữ-liệu-mái-nhà-22122026)

### Lối rẽ và hàng chờ

Mỗi lượt có 200 vị trí, trời nắng, 30 bước mỗi giây. Đồng hồ bắt đầu 15 giờ 30 và tiến một phút sau mỗi giây. Đếm mỗi tác nhân một lần trong mỗi lượt nếu có lúc ở trong bán kính 10 cm quá 120 giây. Loại người bán hàng, thời gian vắng mặt và giai đoạn rời cảnh. Cột chậm dọc tuyến dùng ngưỡng 0,5 m trên cùng đoạn, loại thêm nhóm ghé cửa.

| Mật độ | Hạt giống | Người đi bộ đứng lâu | Tổng tác nhân đứng lâu | Chậm dọc tuyến | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 | 90421 | 27 → 28 | 58 → 55 | 57 → 57 | 4.282 → 4.340 |
| 3 | 90422 | 8 → 3 | 26 → 3 | 26 → 4 | 4.504 → 4.582 |
| 3 | 793 | 23 → 5 | 82 → 5 | 85 → 5 | 3.825 → 4.881 |
| 3,5 | 90421 | 0 → 2 | 0 → 3 | 1 → 5 | 4.538 → 4.676 |
| 3,5 | 90422 | 8 → 7 | 9 → 10 | 15 → 11 | 4.415 → 4.344 |
| 3,5 | 793 | 12 → 4 | 14 → 7 | 18 → 7 | 4.599 → 4.601 |

Ở mật độ 3, tổng số người đứng lâu giảm từ 58 xuống 36 và số lượt chuyển đoạn của người đi bộ và động vật tăng từ 3.609 lên 3.883. Ở mật độ 3,5, số người đứng lâu giảm từ 20 xuống 13 và số lượt tăng từ 3.923 lên 4.259. Kiểm tra 147.414 mẫu nhường lối trên vỉa hè ở bản mới ghi nhận 0 lần chồng hộp. Quãng dịch chuyển lớn nhất của tác nhân liên tục hoạt động là 23,5 cm mỗi bước. Tại mật độ mặc định, hạt 793, người ở nhà chờ phía tây tới đích 21 lần sau khi sửa, trước đó 0 lần. Cả hai mật độ còn trường hợp đứng lâu, đặc biệt hạt 90421 mặc định tới 489 giây. Ở mật độ 3,5, chờ lâu nhất tăng từ 446 lên 464 giây. Mục này đạt một phần.

Thử riêng bốn người ghé cửa trong 180 giây nắng rồi mưa ở từng mức 60, 200 và 800 vị trí. Mật độ 3 ghi nhận 6, 5, 15, 15 lượt ở hai mức đầu và 3, 5, 15, 15 lượt ở mức 800. Tại mức 800, thời gian đứng lâu nhất là 77,7 giây, bằng lượt đối chứng trên mã cũ. Mật độ 3,5 ghi nhận 5, 4, 15, 15 lượt ở cả ba mức. Tổng 129.600 mẫu của bốn người, 0 lần chồng hộp và bước dài nhất khoảng 4,6 cm.

### Thời gian trên Android và nhịp mưa

Android 14, Chrome qua USB, bản production cục bộ có gzip. Màn hình dọc 423 × 804 px CSS, tỷ lệ điểm ảnh 1,7, mức thấp với 60 vị trí. Mỗi bản dùng một cổng mới và ba lần tải lại sau khi service worker kiểm soát trang. Các thay đổi cuối về quay lại lối cũ được kiểm tra bằng mô phỏng trên máy tính sau phiên đo điện thoại.

| Mẫu | Bản đầu | Bản có dữ liệu mái và điều tiết khung |
| --- | ---: | ---: |
| Lần đầu sẵn sàng | 6,60 giây | 6,93 giây |
| Ba lần tải lại | 5,27 / 3,79 / 4,06 giây | 4,01 / 3,50 / 3,49 giây |
| Trung vị dựng lưới khi tải lại | 1.467 ms | 963 ms |

Dữ liệu mái và trang trí tăng dung lượng worker từ 909.036 lên 1.552.640 byte. Cả ba lần mở lại đều dùng kết quả chuẩn bị sẵn. Bốn lưới mái và chi tiết có 28.706 tam giác. Đối chiếu các mảng tọa độ đỉnh, pháp tuyến, vật liệu UV và màu của lưới tĩnh ghi nhận trùng khớp giữa hai cách dựng.

Khi tải máy thay đổi, nhịp gửi khung giảm từ khoảng 30 xuống khoảng 25 FPS, kể cả khi ép trình duyệt dựng trực tiếp. Giữa hai lượt đo theo cách cũ, thử dùng thời điểm gửi thật cho GPU cho thấy số khoảng dài hơn 50 ms giảm từ 13 và 17 xuống 5 và 3 trong các cửa sổ 4,2 giây. Trong phép đo hai lần bật mưa ở mỗi góc, khoảng dài nhất từ lúc chạm tới hết 1,6 giây đầu giảm từ 107,5 xuống 99,6 ms ở góc nhà, từ 72,8 xuống 64,9 ms ở Toàn khu. Khi đổi lại nắng, giá trị lớn nhất tăng từ 84,6 lên 98,1 ms. Lượt mưa kéo dài trên bản sau ghi nhận 25,50 FPS gần nhà và 26,16 FPS ở Toàn khu. Đầu phiên, trước thay đổi, ghi nhận 30,04 và 29,84 FPS khi mưa. Mục tiêu 30 FPS còn thiếu. Nhiệt độ pin từ 31,1 tới 33,5 °C. Hai lượt đầu và cuối khác nhau về tải hệ thống.

### Kiểm chứng tích hợp trên bản khu phố

TypeScript, ESLint, 863 bài Vitest, hai bài hiệu năng CPU, bản dựng và giới hạn 250.000 byte cho giao diện ban đầu đều đạt. Giao diện sau nén gzip chiếm 139.089 byte. Playwright đạt 115 bài, bỏ qua hai bài kiểm tra thu hồi bộ nhớ trên Firefox và WebKit vì cần Chrome DevTools Protocol. Cả năm bài PWA đạt. Thử mở ngoại tuyến bình thường, khi dữ liệu mái hỏng và khi trình duyệt chặn worker đều có một cảnh, 931 công trình nguồn, 916 khối ước lượng, sáu biến thể và một canvas. Khi quay lại trang trong cùng phiên, ứng dụng dùng lại dữ liệu đã giải nén.

`bun run check` dừng ở phần kiểm tra dữ liệu vì một bài vượt 5 giây. Chạy lại riêng nhóm này có ba bài khác vượt cùng ngưỡng. Lượt thứ ba giữ thời hạn ban đầu, đạt 281 bài trên Windows và bỏ qua hai bài quyền tệp POSIX. Hai bài này chạy riêng trên Ubuntu, đạt 28 phép xác nhận. Bản dựng, kiểm tra dung lượng, PWA, đo tải và Playwright đều chạy riêng trên cùng mã.

Chrome trên GTX 1660 Ti, bản production cục bộ, 4G giả lập với 150 ms trễ, 1,6 Mbps tải xuống và 0,75 Mbps tải lên, 3 phiên ở mỗi cỡ 1.440 × 900 và 390 × 844. Cả sáu lượt mở đầu đạt 6,45–7,35 giây và sáu lượt tải lại đạt 1,20–1,80 giây. Mọi lượt tải lại đều dùng gói chuẩn bị sẵn. [Cách đo](M3_DESKTOP_RUNBOOK.md)

## Nhà, người đi bộ và mưa (21/12/2026)

Bản cục bộ trên nền `c88b0b7`. Đã thử trên Android 14 qua USB. Trạng thái thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#dựng-theo-chiều-cao-và-nhường-chỗ-trên-hè-21122026)

### Thân nhà trên Android

Gói khu phố có 916 khối nhà ước lượng, bốn nhóm chiều cao và bảy lỗ trong các mặt bằng. Kiểm tra 16.172 tam giác thân nhà bằng cách đối chiếu vị trí, pháp tuyến, tọa độ vật liệu và màu đỉnh, cho phép thay đổi thứ tự tam giác. Kết quả trùng nhau, đủ 916 định danh trong lớp chọn, một lệnh vẽ cho thân nhà gộp. Bật lớp độ tin cậy ẩn được phần minh họa và tắt lớp này khôi phục được phần đó.

Trên cùng máy Android 14, Chrome 159, 423 × 804 px CSS, tỷ lệ điểm ảnh 1,7, mức thấp và 60 vị trí, dùng bản production cục bộ qua USB có gzip. Mỗi bản mở ở cổng mới rồi tải lại ba lần sau khi bộ nhớ đệm kiểm soát trang. Thời gian dựng lưới bao gồm cả cảnh quan và đường.

| Phép đo | Trước | Sau |
| --- | ---: | ---: |
| Dựng lưới lần đầu | 2.908 ms | 2.778 ms |
| Dựng lưới khi mở lại | 1.573, 1.404, 1.583 ms | 1.480, 1.321, 1.357 ms |
| Cảnh sẵn sàng lần đầu | 6,75 giây | 6,46 giây |
| Cảnh sẵn sàng khi mở lại | 5,12, 3,86, 4,04 giây | 4,34, 3,84, 3,87 giây |

### Nhường chỗ rồi quay lại

Cùng điều kiện với [phép thử 600 giây ở lối ra](#khi-đuôi-xe-còn-trong-nút-giao). Chỉ số đứng lâu đếm từng tác nhân ở trong bán kính 10 cm trên 120 giây. Độ trễ dọc tuyến dùng ngưỡng 0,5 m trên cùng đoạn, loại các lượt ghé cửa.

| Hạt giống | Người đi bộ đứng lâu | Tổng tác nhân đứng lâu | Chậm dọc tuyến | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: |
| 90421 | 5 → 0 | 5 → 0 | 8 → 1 | 4.504 → 4.538 |
| 90422 | 21 → 8 | 24 → 9 | 27 → 15 | 4.394 → 4.415 |
| 793 | 16 → 12 | 19 → 14 | 21 → 18 | 4.323 → 4.599 |

Tổng thời gian chờ tính từ sau 30 giây đầu mỗi lần dừng giảm từ 25.311 xuống 17.198 giây. Riêng 90421 tăng từ 4.385 lên 4.461 giây. Lượt chuyển đoạn của người đi bộ và động vật giảm từ 3.958 xuống 3.923, của xe tăng từ 9.263 lên 9.629. Không ghi nhận lần chồng hộp trong 103.148 mẫu nhường lối hoặc bước liên tục dài hơn 35 cm. Hạt 90422 có thêm một lượt ghé cửa, hai hạt còn lại giữ số lượt. Chờ lâu nhất giảm từ 473 xuống 446 giây. Kết quả `PARTIAL`.

### Đổi thời tiết trên điện thoại

Đo các khoảng giữa hai lần gửi khung WebGL từ lúc nhấc tay. Trong 1,6 giây sau khi chạm Mưa, khoảng dài nhất ở góc nhà giảm từ 108,9 xuống 79,5 ms, ở Toàn khu giảm từ 93 xuống 51,6 ms. Bản thử chưa chuẩn bị hiệu ứng có một khoảng 527,4 ms. Bản đo trên Android còn một khoảng 165,1 ms khi nắng trong ba giây đầu của lượt đo và 88,7 ms khi thử bật mưa lại.

Khi mưa đã ổn định, đo thêm 375 khung ở góc nhà trong 12,5 giây và 465 khung Toàn khu trong 15,5 giây. Cả hai đạt khoảng 30 FPS, có một khoảng 52,2 ms ở Toàn khu. Nhiệt độ pin từ 27,7 lên 32,7 °C trong phiên có cắm cáp. Đã thử ẩn rồi hiện giao diện, chuyển Mặt bằng, Đi bộ và trở về sa bàn với một canvas và 60 vị trí. Chậm khung khi chuyển thời tiết còn `PARTIAL`.

### Kiểm chứng bản dựng theo nhóm

Trên Windows, `bun run check` đạt TypeScript, ESLint, 863 bài Vitest, hai bài hiệu năng CPU và giới hạn dung lượng giao diện ban đầu với 139.095 byte gzip. Pipeline đạt 281 bài, bỏ qua hai bài quyền tệp POSIX. Năm bài PWA đạt. Playwright đạt 115 bài trên Chromium, Firefox và WebKit, bỏ qua hai bài thu hồi bộ nhớ cần Chrome DevTools Protocol trên Firefox và WebKit.

Trên máy tính giả lập 4G, sáu lượt mở đầu mất 6,46–7,22 giây và sáu lần tải lại mất 1,40–1,91 giây. Tất cả đều đạt mục tiêu tương ứng 8 và 2 giây. [Cấu hình đo](M3_DESKTOP_RUNBOOK.md)

### Kiểm tra lối qua đường sau khi gộp nhà (22/12/2026)

Đợt kiểm tra trên Android, 4G giả lập và bộ kiểm thử đầy đủ ở trên diễn ra trước thay đổi cuối về xe nhường đường. Ở mức 800 vị trí, người từ nhà chờ đi tới rạp bị xe máy chắn lối khi hàng xe vừa nhích lên. Người này đến đích hai lần trong 180 giây, thời gian đứng lâu nhất 111,7 giây. Khi xe xếp hàng chờ người đã bắt đầu sang đường, số lượt tới đích trở lại năm lần.

Sau thay đổi, mô phỏng 180 giây nắng rồi mưa ở cả ba mức 60, 200 và 800 vị trí ghi nhận bốn người tới cửa lần lượt 5, 4, 15 và 15 lần. Thời gian đứng lâu nhất của bốn người là 21,8 giây. Không ghi nhận lần chồng hộp hoặc bước dài quá 8 cm. Đối chiếu 20.130 mẫu khi nghỉ, sai lệch lớn nhất so với mặt hè là 5 mm. Lặp lại ba kịch bản 600 giây cho cùng số liệu ở [bảng nhường chỗ](#nhường-chỗ-rồi-quay-lại).

TypeScript, ESLint cho tệp đổi, bản dựng, giới hạn dung lượng và 62 bài kiểm thử liên quan đều đạt. Thử ngoại tuyến với worker sẵn có, bị chặn và hết hạn đều mở đủ cảnh. Mười hai bài kiểm tra lại trên Chromium, Firefox và WebKit đạt, gồm đổi thời tiết, xe ôm, GPU còn bận và mở lại cảnh.

## Lối ra giao lộ và nhịp dựng cảnh Android (21/12/2026)

Bản cục bộ trên nền `c88b0b7`. Đã kiểm tra trên Android 14 qua USB. Hàng chờ và nhịp vẽ còn giới hạn ở một số tình huống. Trạng thái thực địa `REAL_WORLD_NOT_VERIFIED`. [Quyết định kỹ thuật](DECISIONS.md#đuôi-xe-và-nhịp-gửi-khung-21122026)

### Khi đuôi xe còn trong nút giao

Trong mô phỏng 793, xe máy vào đường rẽ khi xe buýt đã qua đoạn kế tiếp nhưng đuôi xe còn chắn lối. Hai xe chặn nhau hơn 430 giây. Đo trước và sau khi chờ phần đuôi ra khỏi đường rẽ. Cùng điều kiện 600 giây, 200 vị trí, 30 bước/giây và các phép đếm của [lần thử bước tránh](#hàng-chờ-và-lưu-lượng).

| Hạt giống | Đứng lâu hơn 120 giây | Chậm dọc tuyến | Tổng giây chờ sau 30 giây đầu | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: |
| 90421 | 7 → 5 | 10 → 8 | 4.669 → 4.385 | 4.576 → 4.504 |
| 90422 | 21 → 24 | 28 → 27 | 11.354 → 10.599 | 4.210 → 4.394 |
| 793 | 81 → 19 | 81 → 21 | 27.642 → 10.327 | 3.850 → 4.323 |

`PARTIAL`. Tổng lượt chuyển đoạn của xe tăng từ 8.939 lên 9.263, nhóm đi bộ và động vật tăng từ 3.697 lên 3.958. Cả ba lượt có bước lớn nhất 23,5 cm. Trong 153.859 mẫu nhường lối trên hè, số lần chồng hộp va chạm bằng 0. Ở hạt 90422, một người ghé cửa 23 lần so với 24 lần trước và thêm ba tác nhân chờ quá hai phút. Ở hạt 90421, lượt chuyển đoạn giảm 72. Chờ lâu nhất vẫn là 473 giây.

### So sánh hai bản trên Android

Chrome 159, màn hình dọc 423 × 804 px CSS, tỷ lệ điểm ảnh 1,7, mức thấp, 60 vị trí. Cùng thiết bị, có khử răng cưa bốn mẫu. Đếm số khung gửi qua WebGL trong từng khoảng 4,4 giây. Thử tắt khử răng cưa cho kết quả 22,5–22,7 FPS. Cho phép hai khung nối tiếp ngay lập tức gây nhịp xen kẽ 11 và 56 ms. Đặt khoảng cách tối thiểu 20 ms khi khung trước còn bận cho kết quả 26,4–28,2 FPS. Chọn 30 ms để các lượt gửi cách nhau khoảng ba lần làm mới màn hình ở 90 Hz.

| Góc nhìn | Bản trước | Bản mới | Bản mới đo riêng qua bộ đếm ứng dụng trong 6,8 giây |
| --- | ---: | ---: | ---: |
| Nhà | 22,48 FPS | 29,54 FPS | 29,41 FPS |
| Toàn khu, nắng | 22,49 FPS | 30,00 FPS | 30,59 FPS |
| Toàn khu, mưa | 22,27 FPS | 30,00 FPS | 29,39 FPS |

Đa số khoảng cách giữa khung ở lượt kiểm tra nhịp là 33–34 ms. Mục tiêu 30 FPS còn `PARTIAL`. Có khung chậm 122,1 ms trong số đo lúc mưa. Ứng dụng trở lại sa bàn từ chế độ đi bộ với một canvas. Cảm biến pin tăng từ 29,8 lên 31,8 °C trong phiên cắm cáp.

Qua USB, lượt mở đầu ở cổng mới mất 7,36 giây. Ba lần mở lại mất 4,46, 3,92 và 4,70 giây. Trung vị lần này 4,46 giây, lần trước 4,51 giây. Mỗi lượt đều biên dịch đủ sáu biến thể. Thời gian chuẩn bị tuyến kiểm tra độ tin cậy lúc mở lại giảm từ khoảng 340 xuống 235 ms. Riêng khâu dựng lưới còn mất 1,40–1,61 giây. Tệp worker tăng 34.492 byte, lên 909.036 byte. Hai mạng đường khởi tạo độc lập trùng 10.280 lựa chọn làn, 7.394 đoạn nối và 180.000 mẫu trạng thái người xe qua hai chế độ. [Cách đo và phạm vi](M3_DESKTOP_RUNBOOK.md)

### Kiểm tra tích hợp trên bản mới

Lượt `bun run check` đầu có bốn bài vượt thời hạn khi đo độ bao phủ. Bốn bài đều đạt khi chạy riêng. Lượt đầy đủ tiếp theo trên cùng mã và thời hạn đạt TypeScript, ESLint, 863 bài Vitest và hai bài hiệu năng CPU. Pipeline trên Windows đạt 281 bài, bỏ qua hai bài quyền tệp POSIX đã chạy trên Ubuntu ở lượt trước. Build có phần giao diện ban đầu 139.096 byte gzip. Năm bài PWA đạt. Thử mở ngoại tuyến khi worker hoạt động, bị chặn và quá hạn đều hiện đủ cảnh. Playwright đạt 115 bài trên ba trình duyệt. Hai bài thu hồi bộ nhớ cần Chrome DevTools Protocol được bỏ qua trên Firefox và WebKit.

Trên máy tính giả lập 4G, sáu lần mở đầu mất 6,43–7,33 giây và sáu lần mở lại mất 1,33–1,60 giây. Tất cả đều đạt mục tiêu tương ứng 8 và 2 giây. [Cấu hình đo](M3_DESKTOP_RUNBOOK.md)

## Giao thông, tải lại và Android (21/12/2026)

Bản cục bộ trên nền `c88b0b7` đạt mục tiêu tải lại trên máy tính giả lập 4G. Android thật qua USB còn chậm. Hàng chờ dài giảm trong cả ba kịch bản nhưng có một kịch bản giảm lưu lượng. Khu phố vẫn ở trạng thái `REAL_WORLD_NOT_VERIFIED`. [Quyết định và phạm vi dữ liệu chuẩn bị sẵn](DECISIONS.md#chừa-lối-trên-hè-và-mở-lại-khu-phố-21122026)

### Hàng chờ và lưu lượng

`PARTIAL`. So sánh hai lượt bật và tắt bước tránh, mỗi lượt 600 giây ở 30 bước/giây với 200 vị trí, trời nắng, mật độ 1, đồng hồ phố bắt đầu 15 giờ 30 và tăng một phút mỗi giây. Ba hàng ứng với ba hạt giống. Cột đứng lâu đếm các tác nhân từng ở trong bán kính 10 cm quá 120 giây, loại người bán hàng và thời gian vắng mặt hoặc rời cảnh. Cột chậm dọc tuyến đếm tác nhân ở cùng đoạn trong phạm vi 0,5 m dọc tuyến quá 120 giây, loại thêm hành trình ghé cửa.

| Hạt giống | Đứng lâu | Chậm dọc tuyến | Chờ lâu nhất (giây) | Lượt chuyển đoạn |
| --- | ---: | ---: | ---: | ---: |
| 90421 | 14 → 7 | 21 → 10 | 565 → 285 | 4.322 → 4.576 |
| 90422 | 29 → 21 | 37 → 28 | 517 → 465 | 4.842 → 4.210 |
| 793 | 90 → 81 | 97 → 81 | 541 → 473 | 3.844 → 3.850 |

Tổng thời gian chờ của các tác nhân sau 30 giây đầu của mỗi lần dừng giảm từ 52.204 xuống 43.665 giây. Có 14.336 bước dịch ngang trong 172.702 mẫu nhường lối, kể cả lúc chờ trở lại. Kiểm tra hộp va chạm tại các mẫu này ghi nhận 0 lần chồng. Bước lớn nhất của tác nhân đang hoạt động là 23,5 cm. Cả ba cặp thử có số lượt ghé cửa bằng nhau. Tổng lượt chuyển đoạn giảm 2,9%. Riêng hạt 90422 giảm 13,1%. Cần kiểm tra khoảng trống sau nút giao để xác định nguyên nhân.

Thử riêng người ghé cửa trong 180 giây nắng rồi mưa ở từng mức 60, 200 và 800 vị trí. Bốn người tới đích lần lượt 5, 4, 15 và 15 lần ở mỗi mức. Sai lệch lớn nhất khi dừng trên mặt hè khoảng 5 mm qua 20.130 mẫu. Không ghi nhận lần chồng hộp hay bước quá 8 cm ở bốn người này. [Kiểm tra lối đi](P9_RUNBOOK.md)

### Thời gian mở lại sau khi chuẩn bị hình học

Kết quả trên Chrome máy tính, ba phiên cho mỗi cỡ 1.440 × 900 và 390 × 844. Sáu lần đầu dựng trực tiếp, cả sáu lần mở lại dùng worker. Tất cả các mẫu đều đạt ngưỡng 8 giây lúc đầu và 2 giây khi mở lại. [Cấu hình đo 4G](M3_DESKTOP_RUNBOOK.md)

| Cảnh sẵn sàng | Trước | Sau |
| --- | ---: | ---: |
| Lần đầu | 7,40–8,37 giây | 6,70–7,23 giây |
| Mở lại | 2,48–4,08 giây | 1,57–1,92 giây |

Giải nén tệp worker của bản dựng và so với kết quả tính lại từ đầu. Trùng 916 khối nhà, 557 mặt tiền, 116 khối bổ sung và 413 đoạn hè. Hai phiên mô phỏng độc lập trùng 10.280 lựa chọn làn của 10 loại tác nhân qua hai chế độ, 3.730 đoạn nối thông thường và 3.664 đoạn nối kiểm tra độ tin cậy. Trong 900 bước chuyển giữa hai chế độ, 180.000 mẫu trạng thái trùng nhau. Khi mất mạng, cả trường hợp worker hoạt động, bị chặn và quá hạn đều hiển thị một cảnh với một canvas và đủ sáu biến thể. [Bộ đo tải](../scripts/load-benchmark.mjs)

### Điện thoại Android qua USB

Android 14, Chrome 159.0.8154.107, 423 × 804 px CSS, tỷ lệ điểm ảnh 1,7. Mức thấp, 60 vị trí. Bản production cục bộ truyền gzip qua USB. Mở ở cổng mới mất 6,78 giây. Ba lượt mở lại sau khi có bộ nhớ đệm mất 5,33, 4,13 và 4,51 giây. Cả ba đều dùng dữ liệu chuẩn bị sẵn. Riêng phần dựng lưới mất 1,40–1,58 giây. Từ lúc mở trang đến khi gửi khung đầu mất 3,58–4,67 giây. Cần đo chi phí khởi tạo và gửi hình lên GPU trên máy này.

Công cụ kiểm thử gửi sự kiện chạm tới Chrome trên điện thoại. Chụm hai ngón đổi chiều cao bản đồ nhìn thấy từ 300 m xuống 95,45 m. Chạm sau khi ẩn giao diện khôi phục các nút ở đúng mức thu phóng. Từ lúc nhấc tay tới khi trang đổi chế độ, lần vào Mặt bằng mất 279 ms, Đi bộ 231 ms và Xe ôm 19 ms. Mỗi chế độ đo một lần. Mỗi lần trở về có một canvas và 60 vị trí.

Ở góc Toàn khu, đếm khung ứng dụng thực sự vẽ trong hai khoảng 5,2 giây. Nắng có 114 khung, mưa có 115 khung, lần lượt 21,9 và 22,1 FPS. Mục tiêu 30 FPS mức thấp còn thiếu. Cảm biến pin ghi 29,7 °C trước và 31,5 °C sau phiên khi cắm cáp. Chưa đo iPhone hoặc mạng di động thực.

### Kiểm tra sau khi tích hợp

Trên Windows, `bun run check` với Bun 1.4.3 và Node 22.23.5 hoàn tất. TypeScript, ESLint, 862 bài Vitest có đo độ bao phủ và hai bài hiệu năng CPU đạt. Pipeline đạt 281 bài, bỏ qua hai bài quyền tệp POSIX trên Windows. Hai bài này đạt trên Ubuntu với 28 phép xác nhận. Phần giao diện ban đầu sau khi nén gzip có dung lượng 139.091 byte, thấp hơn giới hạn 250.000 byte. Bản dựng còn cảnh báo đoạn mã lớn hơn 500 kB và Vite bỏ qua `inlineDynamicImports` khi chia mã.

Bản production cục bộ đạt 5 bài PWA và 136 tổ hợp bố cục. Playwright đạt 115 bài trên Chromium, Firefox và WebKit. Hai bài thu hồi bộ nhớ cần Chrome DevTools Protocol được bỏ qua trên Firefox và WebKit. [Cách kiểm tra](M3_DESKTOP_RUNBOOK.md)

Trên Chrome 159.0.8154.110, GTX 1660 Ti, D3D11, trình điều khiển 32.0.16.1074, mức trung bình có 200 vị trí. Bốn cảnh ngày, đêm, mưa và giông đạt trung vị xấp xỉ 144 FPS. Khung dài nhất 20,2 ms. Tối đa 81 lệnh vẽ và 412.314 tam giác. Cận trên toàn GPU 432.418.816 byte còn gồm tải khác. Bộ nhớ vật lý riêng của ứng dụng ở mức này vẫn `NOT_VERIFIED`.

## Sa bàn tròn và tuyến đi bộ (21/12/2026)

Bản cục bộ trên nền `c88b0b7` có sa bàn bán kính 300 m, nhìn toàn khu giữa mây, lối đi dọc các mặt tiền và chuyến dạo qua rạp Đại Quang. Tệp nguồn khu phố và dữ liệu tham chiếu vẫn theo phiên bản đã được phép. Mô hình nhà tâm điểm đang chờ bản thiết kế từ kiến trúc sư và [đối chiếu thực địa](T5_SURVEY.md). Trạng thái `REAL_WORLD_NOT_VERIFIED`. [Quyết định hình học và giao thông](DECISIONS.md#lối-đi-xuyên-suốt-và-mép-sa-bàn-21122026)

### Kiểm tra mặt đường và biên hiển thị

Trước khi căn toàn khu, phép giao đa giác trên 916 khối ước lượng phát hiện 102 khối chồng vào phần xe chạy, 241 khối nếu tính cả dải vỉa hè thiết kế. Đây là số khối phân biệt trong từng phép thử. Điểm giao được kiểm tiếp trên dãy nhà tâm, cửa hàng lấp nền, lối vào rạp, phần chân ngân hàng và các góc ngã tư. Sau điều chỉnh, bộ kiểm tra mặt bằng trên đường mặt đất ghi nhận 0 trường hợp giao quá 0,0001 m² trên mỗi cặp. Mỗi khối được thu vào trong hình nguồn. Các mái đua trên cao, vật dụng, trụ tín hiệu và nhà chờ trên dải phân cách có chức năng riêng. [Kiểm tra hình học](../src/engine/world/frontageAlignment.test.ts)

Trên WebGL2, đối chiếu ảnh đầy đủ và ảnh chỉ còn môi trường từ cùng camera. Bốn góc ngày, một góc bão ban đêm, một mặt bằng máy tính và hai chế độ điện thoại đều ghi nhận 0 điểm ảnh khác biệt ở ngoài đường bao chiếu của khối trụ kiểm tra. Phép đo dùng dải cao từ −31 m đến 35 m, sai số mép hai pixel và ngưỡng tổng chênh lệch ba kênh màu lớn hơn 3. Màn hình thử 1.440 × 900 và 390 × 844 ở DPR 1.

### Lối đi, góc nhìn và chuyển động

Trên cùng bộ 60 tác nhân, chuyển mức thấp → trung bình → thấp khi dừng đồng hồ giữ đủ 60 định danh và hạt giống. Độ lệch vị trí trung vị bằng 0 m ở cả hai lần chuyển. Kiểm tra khu phố trên Chrome bằng 17 kích thước khung nhìn, bốn chế độ, tiếng Việt và tiếng Anh. Cả 136 tổ hợp có vùng chạm tối thiểu 44 px, hiện đủ ghi công bản đồ và diện tích bảng điều khiển dưới 25%. Ở 390 × 844, Sa bàn 15%, Mặt bằng 13,6%, Đi bộ 13,5%, Xe ôm 11,4%. [Bố cục và thao tác](P9_RUNBOOK.md)

Trong 180 giây mô phỏng nắng rồi mưa ở từng mức 60, 200 và 800 tác nhân, bốn người có đích đến ghi nhận lần lượt 5, 4, 15 và 15 lượt đến. Đối chiếu hộp va chạm từng bước ghi nhận 0 lần chồng với tác nhân khác, 0 bước dài quá 8 cm và khoảng cách lớn nhất của cặp đi cùng là 96 cm. Mỗi phép thử chạy 5.400 bước với hạt giống 90421. Sáu điểm trên chuyến đi được chụp lúc sáng, chiều, tối và mưa, mỗi lần giữ đồng hồ giao thông tại cùng thời điểm.

Hai góc chụp ngày và đêm cho thấy tấm ốp cao 8,9 m che cánh cửa rạp. Sau khi thu tấm ốp lên ngang mái đón, tia kiểm tra đi qua cả khối rạp và mặt tiền chạm đúng tay nắm, tấm kính và khung cửa. [Kiểm tra cửa và vạch qua đường](../src/engine/world/storefrontJoinery.test.ts)

Một người dừng tại dãy cửa hàng trước khi bước chân kịp lên hết vỉa hè. Tách chuyển động theo chiều cao khỏi điều kiện dừng theo phương ngang và tính thời điểm bước qua bó vỉa theo độ cao bậc. Dò thẳng đứng trên lưới tam giác thực tế của cảnh, từ khi đứng đợi tại điểm đến được 0,3 giây. Ba mức có tổng cộng 20.130 mẫu. Sai lệch lớn nhất giữa cao độ đặt người và mặt hoàn thiện khi nghỉ giảm từ 91 mm xuống khoảng 5 mm. Phép đo xét điểm đặt người khi dừng. [Kiểm tra hành trình](../src/test/p9-pov.test.ts)

**Còn hiện tượng chờ lâu trong mạng hỗn hợp.** Thử ở mức trung bình với 200 vị trí, mật độ 1, trời nắng, 600 giây, bước 1/30 giây. Đồng hồ phố tiến một phút sau mỗi giây từ 15 giờ 30. Với hạt giống mặc định 90421, 14 tác nhân có ít nhất một lần ở trong bán kính 10 cm lâu hơn 120 giây. Cả năm xe máy trong nhóm này sau đó đi tiếp. Phép đếm loại người bán hàng, thời điểm vắng mặt và giai đoạn ra khỏi cảnh. Hạt giống 90422 có 29 trường hợp. Thử né ngang kết hợp giữ chỗ ở đoạn nối làm số trường hợp giảm còn 9 với 90421 nhưng tăng lên 53 với 90422. Cần xử lý hai chiều dùng chung lối hẹp và kiểm tra chỗ thoát ở các nút kề nhau trên nhiều trạng thái ban đầu. [Việc tiếp theo](BACKLOG.md#kiểm-chứng-khu-phố-sau-pr-69)

### Hiệu năng và độ bền trên máy tính

Windows, Chrome 159.0.8154.110, NVIDIA GeForce GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, 1.440 × 900, DPR 1. Mỗi mức chạy độc lập trên máy chủ phát triển, bốn cảnh nắng, đêm, mưa và bão với 600 bước camera mỗi cảnh. Cả 12 lượt đạt đúng tải, ngân sách hình học và FPS. Qua 216 lần chuyển lớp hoặc đổi góc, ghi nhận 0 lỗi trang và 0 yêu cầu ra ngoài. Số đo thuộc cây mã đang sửa. [Quy trình đo](M3_DESKTOP_RUNBOOK.md#kiểm-tra-chuyển-cảnh-trên-khu-phố-300-m)

| Mức | Tác nhân | FPS trung vị từng cảnh | Khung chậm nhất | Lệnh vẽ tối đa | Tam giác tối đa | Chênh lệch đỉnh toàn GPU | Ngân sách bộ nhớ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Thấp | 60 | 139,3–144,0 | 16,3 ms | 75 | 304.790 | 418.082.816 B | `NOT_VERIFIED` |
| Trung bình | 200 | 139,4–144,0 | 21,1 ms | 81 | 412.314 | 374.558.720 B | `NOT_VERIFIED` |
| Cao | 800 | 95,0–128,9 | 82,8 ms | 81 | 710.606 | 376.942.592 B | `MET` trong lượt đo |

Ngưỡng 50 ms áp dụng cho mức trung bình. Ở mức cao, cảnh đêm có một khung mất 82,8 ms. WDDM tính cả những tiến trình khác trên GPU nên chưa xác định được phần bộ nhớ vật lý riêng của ứng dụng ở mức thấp và trung bình. Các ngưỡng lần lượt là 200 MB, 350 MB và 1 GB.

Cùng bốn cảnh ở mức trung bình, Edge 159.0.4402.72 đạt 137,1–144,0 FPS, khung chậm nhất 21,9 ms. Firefox 146.0.1 của Playwright đạt 105,4–127,1 FPS, khung chậm nhất 30 ms. Firefox báo `NVIDIA GeForce GTX 980 ... or similar`, phiên bản driver lấy từ Windows, chưa ghép được mã thiết bị với WebGL. Trình duyệt Chrome ở DPR 2 với mức trung bình giới hạn WebGL ở DPR 1,5, đạt 135–144 FPS, khung chậm nhất 17,2 ms. Toàn bộ 24 kịch bản đạt tải, hình học và ngưỡng tốc độ tương ứng, 432 lần chuyển trạng thái.

Chạy liên tục 1.800.653 ms sau mẫu đầu, 39 vòng trong cùng trang ở mức trung bình. Bật Tiếng phố, đi bộ trong mưa, về sa bàn, tắt tiếng, chuyển lớp độ tin cậy và đổi góc nhìn trên mỗi vòng. Cả 40 mẫu sau thu gom giữ 83 geometry, 13 texture, một AudioContext, 6 node âm thanh và 4 listener âm thanh. Heap từ 193.168.996 lên 196.893.688 byte, đỉnh tăng 4,10% so với giới hạn 10%. Mỗi lần vào Đi bộ, âm thanh báo đang chạy. Sau khi tắt, cả 40 mẫu đều báo tạm ngưng. Lượt trước đạt 40 vòng trong 1.833.976 ms, đỉnh tăng 1,82%. Bộ đo kết thúc khi đã chạy đủ 30 phút và ít nhất 20 vòng.

### Chi phí theo giai đoạn

Đo bốn giai đoạn bằng bốn phiên riêng cho mỗi mức trên Chrome. Bảng ghi khoảng chênh lệch bộ nhớ chuyên dụng của toàn GPU so với trước khi mở trình duyệt, tính bằng MB thập phân. Cần dùng lượt đo đầy đủ để xét ngân sách. [Phương pháp](M3_DESKTOP_RUNBOOK.md#đo-riêng-từng-giai-đoạn)

| Giai đoạn | Thấp | Trung bình |
| --- | --- | --- |
| Khởi động | 114,03 đến 173,61 (4 mẫu) | 136,37 đến 374,30 (3 mẫu) |
| Ổn định | 117,46 đến 227,01 (12 mẫu) | 110,10 đến 187,39 (11 mẫu) |
| Chuyển cảnh và chụp ảnh | 253,14 đến 358,91 (5 mẫu) | 157,89 đến 255,57 (6 mẫu) |
| Sau khi mở lại cảnh | 194,61 đến 317,55 (8 mẫu) | 172,91 đến 356,06 (8 mẫu) |

Sau 20 lần mở lại cảnh trong cùng trang, chênh lệch heap sau thu gom lần lượt là 2,33% và 2,25%. Số geometry và texture ở mẫu cuối bằng mẫu đầu ở cả hai mức.

### Khởi động và mạng 4G giả lập

Ở 1.280 × 720, DPR 1, Chrome trên GPU NVIDIA, năm lượt mở bản production cục bộ dùng ngữ cảnh mới và tắt service worker. Trung vị nội dung đầu tiên 100 ms, gửi khung WebGL đầu 2.072 ms, chuẩn bị tuyến kiểm tra độ tin cậy 204,5 ms và sẵn sàng thao tác 2.380 ms. Cả năm lượt biên dịch đủ sáu biến thể.

Cấu hình mạng 4G giả lập trên máy tính, độ trễ 150 ms, tải xuống 1,6 Mbps, tải lên 0,75 Mbps và gzip. Ba phiên độc lập cho mỗi kích thước 1.440 × 900 và 390 × 844, mỗi phiên mở lần đầu và tải lại sau khi service worker kiểm soát trang. Cả 12 mẫu đều dùng gói khu phố chuẩn. Phần ghi nhận loại dữ liệu trong [bộ đo tải trang](../scripts/load-benchmark.mjs) lấy theo loại cảnh thực tế của từng mẫu. Thời gian dựng lưới, gửi khung đầu và chuẩn bị tuyến kiểm tra độ tin cậy được ghi riêng.

| Chỉ số | Lần đầu | Tải lại | Mục tiêu |
| --- | ---: | ---: | --- |
| Hiện nội dung đầu tiên | 544–836 ms | 224–292 ms | Dưới 2 giây, `MET` |
| Cảnh 3D sẵn sàng | 7,40–8,37 giây | 2,48–4,08 giây | Dưới 8 giây và 2 giây, `NOT_MET` |

Trong sáu lần tải lại, riêng phần dựng lưới mất 970–1.651 ms và chuẩn bị mạng kiểm tra độ tin cậy sau khung đầu mất 229–417 ms. Cần đối chiếu chi phí dựng vỉa hè, tạo khối nhà và mạng đường trên thiết bị mục tiêu. [Cách đo](M3_DESKTOP_RUNBOOK.md)

### Kiểm chứng bản cục bộ

`bun run check` hoàn tất trên Windows với Bun 1.4.3, Node 22.23.5. TypeScript, ESLint, 861 bài Vitest có đo độ bao phủ và hai bài hiệu năng CPU đạt. Pipeline đạt 281 trên 283 bài ở Windows. Hai bài quyền tệp POSIX chạy riêng trên Ubuntu bằng Bun 1.4.3, đạt 28 phép xác nhận. Build đạt giới hạn dung lượng vỏ 138.776 trên 250.000 byte gzip. Năm bài PWA đạt trên bản production cục bộ.

Playwright hoàn thành trên Chromium, Firefox và WebKit với 115 bài đạt. Hai bài thu hồi bộ nhớ sau điều hướng trên Firefox và WebKit cần Chrome DevTools Protocol nên được bỏ qua. Lượt Chromium kiểm tra được bốn lần rời cảnh và quay lại. Đo 20 lần chuyển góc và mở lại cảnh trên ba trình duyệt mất lần lượt 26,4, 11,3 và 22,4 giây. Kiểm tra sương trong bão bao gồm danh sách vẽ thực của vành cắt và mây, độ đậm sương ở góc Toàn khu và trở lại góc cửa nhà.

Một lượt đo độ bao phủ trước đó có ba bài giao thông vượt thời hạn. Cả ba đạt khi chạy riêng và trong lượt kiểm tra đầy đủ sau đó với cùng mã và cùng thời hạn. Build vẫn cảnh báo có đoạn mã lớn hơn 500 kB và tùy chọn `inlineDynamicImports` bị bỏ qua do đã cấu hình chia mã.

Trên Chrome, chuyến dạo tự về tới nhà trong 138,7 giây sau khi thử tạm dừng rồi tiếp tục. Có 200 vị trí mô phỏng và một AudioContext. Sau khi hiện lại giao diện bằng Esc, nhấn thêm lần nữa để về sa bàn và tắt âm thanh, ngữ cảnh chuyển về tạm ngưng. Ghi nhận tín hiệu xe có âm thanh nổi lệch phía và 0 lỗi trang. Ở góc Toàn khu, mật độ sương vẫn dương và tăng dần từ nắng qua mưa tới bão. Chế độ Giảm chuyển động giữ mây đứng yên. Đối chiếu thêm 15 tỷ lệ khung hình, hai khoảng cách và 34 góc nghiêng cho thấy vành nằm trong khung hình ở cả 1.020 tổ hợp.

Kiểm tra phép cắt mặt bằng qua 60.000 lượt với cả hai cách cấp phát, gồm đa giác rỗng, cạnh trùng, điểm nằm trên biên và tọa độ rất nhỏ. Kết quả so sánh từng đỉnh với bản gốc trùng khớp. Toàn bộ vỉa hè, mặt tiền đã căn và phần lát bổ sung cũng trùng nhau sau khi dùng lại kết quả xác định đỉnh trước nằm ở phía nào của đường cắt. [Xử lý đa giác](../src/world/geometry.ts)

## Kiểm chứng cục bộ trước khi dựng sa bàn tròn (20/12/2026)

### Mặt bằng và bộ nhớ đồ họa

Trên nhánh cục bộ `codex/t10-junction-walks`, Mặt bằng ưu tiên tên đường, hiển thị nhãn chi tiết khi phóng gần và ẩn nhãn trùng ở gần nhau. Khi xoay ngang ở 844 × 390, cụm điều khiển chuyển thành hai hàng dưới nút ẩn giao diện. Các vị trí trùng tên dùng chung ô chữ, giải phóng ảnh nguồn ngay khi hủy bảng nhãn. Kích thước bảng giảm từ 2.048 × 912 px ở cảnh thường và 2.048 × 960 px ở lớp độ tin cậy xuống 2.048 × 144 px ở cả hai lớp.

Chrome 159.0.8154.110, GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, 1.440 × 900, DPR 1. Trong phép thử Mặt bằng ở mức trung bình, đổi lớp độ tin cậy 24 lần, đổi ngôn ngữ mỗi bốn lần. Khi chỉ dùng chung ô chữ, bộ đếm `canvas` của Chrome tăng từ 10.797.056 lên 46.186.496 byte. Sau khi thu hồi ảnh, cả bảy mẫu đều là 10.797.056 byte. Mức này gồm toàn bộ ảnh canvas trong tiến trình dựng trang.

Đo riêng WebGL ở chín trạng thái mỗi mức gồm ngày, bão, mưa, đêm, kiểm tra độ tin cậy, mặt bằng, đi bộ, xe ôm và về sa bàn. Lấy `buffers` và `drawing_buffer` của một ngữ cảnh từ Chrome DevTools `Tracing.requestMemoryDump`, cộng dung lượng texture theo kích thước từng mức ảnh và bộ đệm độ sâu 4 byte mỗi điểm ảnh còn hoạt động. Mẫu cao nhất ở mức thấp là 132.997.940 byte, mức trung bình là 134.561.948 byte. Đây là ước lượng tài nguyên tại thời điểm lấy mẫu. Bộ nhớ đệm của trình điều khiển, bộ tổng hợp hình ảnh và đỉnh cấp phát giữa hai mẫu cần kiểm tra riêng.

Sau khi thu gọn bảng nhãn, chạy riêng bốn cảnh mỗi mức bằng [quy trình đo Windows](M3_DESKTOP_RUNBOOK.md). Cả tám cảnh đạt tải, giới hạn hình học và FPS với trung vị 141,6–144 FPS. Cận trên WDDM toàn GPU lần lượt là 315.686.912 và 383.524.864 byte. Ngân sách vật lý 200 MB và 350 MB vẫn ở trạng thái `NOT_VERIFIED`. Các phép đo trên cây mã đang sửa chỉ dùng để chẩn đoán cục bộ.

Kiểm thử tập trung đạt 129 bài Vitest trong năm tệp. Trên Chromium, Firefox và WebKit, 18 bài hiển thị và thao tác đạt. Ba bài kiểm tra tương phản ở 390 × 844 phát hiện chữ thước tỷ lệ chỉ đạt 3,61:1. Sau khi đổi màu, cả chín bài kiểm tra khả năng truy cập tại ba kích thước đều đạt. TypeScript, ESLint và Prettier trên phần sửa, build, kiểm tra dung lượng vỏ (137.013 byte gzip) và năm bài PWA đều đạt.

### Đợt kiểm chứng trước khi tối ưu nhãn

Nhánh `codex/t10-junction-walks` dựa trên `c88b0b7`. Đã căn 12 mặt tiền minh họa theo mép hè, bỏ nhãn nổi ở tâm, thêm nút ẩn giao diện và cập nhật chuyển động, ánh sáng ban đêm, âm thanh xe. Đã gỡ 47 thành phần giao diện thừa. Số phụ thuộc trực tiếp khi chạy giảm từ 55 xuống 20. [Quyết định](DECISIONS.md) · [Đối chiếu thực địa còn chờ](BACKLOG.md)

**Đi bộ.** Bốn lượt ở mức trung bình lúc 15 giờ 30 với hạt giống 90422 (nắng 100%, mưa 50%) và 90423 (nắng 50%, mưa 100%). Mỗi lượt ghi nhận người hướng vào lối sang đường trong 600 giây, theo dõi thêm 60 giây ở 30 bước mỗi giây. Một lượt qua trọn vạch cần đi từ hè này qua dải phân cách đến hè đối diện. Thời gian đứng tại chỗ tính đến khi người đó dịch chuyển 10 cm.

| Lối phía nam  | Hướng vào lối | Qua về đông | Qua về tây | Rời vùng theo dõi trước khi qua trọn vạch | Đứng lâu nhất | Khoảng cách nhỏ nhất tới xe trên vạch |
| ------------- | ------------: | ----------: | ---------: | ----------------------------------------: | ------------: | ------------------------------------: |
| Gần ngã tư    |            51 |          13 |          8 |                                        30 |    14,03 giây |                                4,19 m |
| Gần vòng xoay |            30 |           5 |          3 |                                        22 |    13,43 giây |                                4,12 m |

Cả 29 lượt hoàn thành có trung vị thời gian chờ 0 giây, cao nhất 4,13 giây khi tính tổng các bước chậm dưới 0,05 m/s. Lượt nắng 90422 trước khi tách hai chiều đi bộ và động vật từng ghi nhận 73,53 giây đứng tại chỗ ở lối ra gần ngã tư, sau khi sửa còn 10,33 giây. Các lần đổi hướng được tính riêng. Cả bốn lượt đều hết người trong danh sách theo dõi khi kết thúc.

**Đồ họa.** Chrome 159.0.8154.110 trên Windows, GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, 1.440 × 900, DPR 1. Ba lượt chạy riêng theo [quy trình đo](M3_DESKTOP_RUNBOOK.md) gồm 12 cảnh và 216 lần chuyển lớp hoặc góc nhìn. FPS trung vị theo cảnh từ 141,6 đến 144. Khung dài nhất khi xoay và thu phóng ở mức trung bình là 20,4 ms. Lần bật độ tin cậy đầu tiên mất 29,8–38,0 ms đến khi gửi khung hình, so với 252,8–514,5 ms ở lượt đo tích hợp trước tối ưu. GPU báo hoàn tất ở lần kiểm tra sau 40,4–65,8 ms. Cả 12 cảnh đạt tải yêu cầu, giới hạn hình học, DPR và FPS.

| Mức        | Tác nhân | Lệnh vẽ tối đa | Tam giác tối đa | Cận trên mức tăng bộ nhớ toàn GPU | Xác nhận ngân sách bộ nhớ |
| ---------- | -------: | -------------: | --------------: | --------------------------------: | ------------------------- |
| Thấp       |       60 |             71 |         257.891 |                         529,45 MB | `NOT_VERIFIED`            |
| Trung bình |      200 |             77 |         318.587 |                         542,10 MB | `NOT_VERIFIED`            |
| Cao        |      800 |             77 |         432.759 |                         410,22 MB | `MET`                     |

**Kiểm thử trên Windows.** `bun run check` đạt TypeScript, ESLint và 851 bài Vitest rồi dừng ở hai bài dựng dữ liệu quá 5 giây trong lúc chạy trình duyệt. Chạy riêng `bun run check:pipeline` đạt 281 bài, bỏ qua hai bài về quyền tệp POSIX. Hai bài từng quá hạn đạt 3,39 và 2,85 giây. `bun run build`, `bun run check:bundle` (137.014 byte gzip) và cả 5 bài `bun run test:production` đều đạt. Gitleaks 8.30.1 quét 306 commit, phần sửa mã và các tệp mới đều sạch.

**Trình duyệt.** 15 bài Playwright tập trung vào ẩn giao diện, bàn phím ở 390 × 844, xoay màn hình, khởi động và phục hồi WebGL đều đạt trên Chromium, Firefox và WebKit. Chrome mô phỏng cảm ứng giữ màn hình sạch sau khi chụm và xoay, chạm để hiện điều khiển. Khi đang đi bộ, đổi lớp độ tin cậy hai lần rồi nhấn Esc vẫn ở chế độ đi bộ. Android và iPhone thật còn chờ kiểm tra.

## PR #69 (20/12/2026 — hợp nhất tại `c88b0b7dee24ee5e382d1df447a9de18b98991fb`)

- [PR #69](https://github.com/sovergarden-dev/home-3d/pull/69) căn vạch sơn, mặt lát, khoảng chờ và đường đi bộ ở hai đầu dải phân cách phía nam. Cây, cột và xe đỗ được dịch để chừa lối. Vị trí, kích thước và tín hiệu đèn cần khảo sát thực địa. Gói giữ trạng thái `REAL_WORLD_NOT_VERIFIED`. [Căn cứ](DECISIONS.md) · [Phiếu khảo sát B4](T5_SURVEY.md)
- Hai lần mô phỏng, mỗi lần 600 giây với 200 tác nhân, ghi nhận tổng cộng 23 lượt qua đường trọn vẹn, có đủ hai chiều. Trên Chrome 159.0.8154.110, NVIDIA GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, khung hình ban đêm với 800 tác nhân dùng 74 lệnh vẽ và 400.014 tam giác.
- Bản `ce10f41b0253e1189a991adec3d9b7a816fa344c` đạt [CI 50577135330](https://github.com/sovergarden-dev/home-3d/actions/runs/50577135330) **4/4**. Cây mã sau hợp nhất trùng với bản đã kiểm thử. [CI 50578322044 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50578322044) đạt **4/4** sau một lần chạy lại riêng `quality`. WebKit đổi góc nhìn 20 lần trong 11.809 ms, mốc đối chiếu cùng máy là 13.815 ms. Vỏ ứng dụng đạt 136.684 byte gzip.
- [Lần đầu trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50578322044/job/156065635947) có ba bài Vitest quá hạn. Trong 39 tệp khác chạy trên 50 ms ở PR, 38 tệp chậm hơn trên main, mức tăng trung vị là 45%. Dấu hiệu máy CI chạy chậm trên diện rộng là căn cứ để [chạy lại trên cùng commit](https://github.com/sovergarden-dev/home-3d/actions/runs/50578322044/job/156073987645). Hai bài kiểm tra vạch sơn và cao độ lần lượt đạt 3.510 và 2.674 ms với ngưỡng 5 giây. Bài đi bộ qua lối bắc đạt 29.393 ms với ngưỡng 45 giây.
- Kết quả cuối của cả PR và main đều đạt 843 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài và bỏ qua một bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch. Trên Windows, pipeline đạt 281 bài và bỏ qua hai bài về quyền tệp POSIX.

## PR #68 (20/12/2026 — hợp nhất tại `97abd459ae9241470cb4a75276136d5d2543284d`)

- [PR #68](https://github.com/sovergarden-dev/home-3d/pull/68) nối các vạch sang đường với vỉa hè ở bốn góc và lát hai khoảng chờ trên lối bắc. Khoảng cách ngang từ góc vạch gần ki-ốt nhất tới mép tây khối nhà trong mô hình tăng từ 0,34 m lên 2,34 m. Vật liệu và vị trí chờ cần kiểm tra thực địa. Gói giữ trạng thái `REAL_WORLD_NOT_VERIFIED`. [Căn cứ](DECISIONS.md) · [Phiếu khảo sát B3](T5_SURVEY.md)
- Bản `b90793e794f152d8eb2f830acfe827e633ad9466` đạt [CI 50548985251](https://github.com/sovergarden-dev/home-3d/actions/runs/50548985251) **4/4**. Cây mã sau hợp nhất trùng với bản đã kiểm thử và đạt [CI 50550930477 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50550930477) **4/4**. Trên main, WebKit đổi góc nhìn 20 lần trong 16.386 ms, mốc đối chiếu cùng máy là 19.515 ms. Vỏ ứng dụng đạt 136.686 byte gzip.
- Mỗi lượt CI đạt 843 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài và bỏ qua một bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch. Trên Windows, pipeline đạt 281 bài và bỏ qua hai bài về quyền tệp POSIX. Sau rà soát độc lập, thông báo lỗi kiểm tra chân đèn dùng số thứ tự cột và hướng góc đế.
- Trong 600 giây mô phỏng với 200 tác nhân, 15 lượt đi trọn lối bắc đúng pha đèn gồm 9 lượt sang đông và 6 lượt sang tây. Cả 72 xe quan sát được đều đi ngoài vùng lát. Trên Chrome 159.0.8154.110, GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, mẫu ban đêm với 800 tác nhân dùng 74 lệnh vẽ và 395.118 tam giác.

## PR #67 (20/12/2026 — hợp nhất tại `10dac160bbfdf367d1ba63e92a5059d73ecc3097`)

- [PR #67](https://github.com/sovergarden-dev/home-3d/pull/67) khôi phục lối đi bộ phía bắc giữa ngân hàng và ki-ốt theo cả hai chiều khi bật đèn hai pha. Người đi bộ có thể chờ giữa ba phần đường và xét lại đèn trước mỗi chặng. Bốn cột đèn dùng chung vị trí cho hiển thị và kiểm tra va chạm. [Căn cứ](DECISIONS.md)
- Trong 240 giây mô phỏng có xe lưu thông, bài kiểm thử ghi nhận người đi bộ tới vỉa hè đối diện ở cả hai chiều. Bài kiểm thử đối chiếu pha đèn khi vào từng phần đường, kiểm tra đèn Bắc–Nam đỏ trong suốt thời gian băng qua và đo khoảng cách với xe. Vị trí cột, khoảng chờ và chu kỳ đèn còn chờ khảo sát. Gói giữ trạng thái `REAL_WORLD_NOT_VERIFIED`. [Phiếu khảo sát B3](T5_SURVEY.md)
- Bản `d6093d5d5a2c5a63b157869f52caf4c5b24e604e` đạt [CI 50523826911](https://github.com/sovergarden-dev/home-3d/actions/runs/50523826911) **4/4**. Cây mã sau hợp nhất trùng với bản đã kiểm thử và đạt [CI 50526986037 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50526986037) **4/4**. Trên main, bài H6 của WebKit chạy trong 11.789 ms, mốc đối chiếu trên cùng máy là 19.530 ms. Vỏ ứng dụng đạt 136.683 byte gzip.
- Mỗi lượt CI đạt 843 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài, bỏ qua một bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch ở cả hai lượt. Trên Windows, pipeline đạt 281 bài và bỏ qua hai bài về quyền tệp POSIX.
- Đã kiểm tra cảnh ngày và đêm trên Chrome 159.0.8154.110 với NVIDIA GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074.

## PR #66 (19/12/2026 — hợp nhất tại `8282dc182d3138d9e52d52f48eee3c6f27395b59`)

- [PR #66](https://github.com/sovergarden-dev/home-3d/pull/66) bổ sung năm khối nhà ước lượng quanh ngã tư, sân lát và mái đón Sik Dak Fook. Vạch sơn và quỹ đạo xe dùng chung số làn OSM. Mô phỏng dành 18 đoạn cho người đi bộ. Sau rà soát độc lập, bản sửa căn bánh xe theo mặt hè tại từng trục, nối vỉa hè đối diện trên đường một chiều và kiểm tra va chạm từng đoạn rẽ ở ki-ốt Đông Bắc. [Căn cứ](DECISIONS.md) · [Phiếu khảo sát](T5_SURVEY.md)
- [CI 50494904487](https://github.com/sovergarden-dev/home-3d/actions/runs/50494904487) báo lỗi định dạng Prettier trong bài kiểm tra đường ra. Sau khi sửa, head `b14f84ea2fe4f064dd78bcaeb848827ad082328e` đạt [CI 50496456715](https://github.com/sovergarden-dev/home-3d/actions/runs/50496456715) **4/4**. [CI 50498150160 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50498150160) đạt **4/4**. Cây mã sau hợp nhất trùng với head. Trên main, WebKit đổi góc nhìn 20 lần trong 13.309 ms, mốc đối chiếu trên cùng máy là 15.838 ms. Vỏ ứng dụng đạt 136.685 byte gzip.
- Cả hai lượt CI cuối đều đạt 842 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài, bỏ qua bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch. Trên Windows, pipeline đạt 281 bài và bỏ qua hai bài quyền tệp POSIX.
- Trên Chrome 159.0.8154.110, GTX 1660 Ti, Direct3D 11, driver 610.74, đã kiểm tra cảnh ngày đêm, chuyển mức chi tiết, chọn công trình, đi bộ và xe ôm với các mức 60, 200 và 800 tác nhân trước đợt sửa sau rà soát. Mặt đứng, chiều cao và phân làn nhánh đông còn chờ khảo sát. Gói giữ trạng thái `REAL_WORLD_NOT_VERIFIED`.
- Trong bán kính 200 m, bài kiểm tra xác nhận cả hai hướng của lối phía bắc và hai lối phía nam đều có đường vào và ra trước khi lọc theo đèn. Khi bật đèn hai pha, mô phỏng loại các đoạn rẽ cắt cả hai luồng xe nên người đi bộ tự động chưa đi xuyên qua lối phía bắc. Người dùng vẫn có thể điều khiển đi bộ qua đây.

## PR #65 (19/12/2026 — hợp nhất tại `38037bf31633ef1ad2d5972b0be2e933c2c7c53b`)

- [PR #65](https://github.com/sovergarden-dev/home-3d/pull/65) căn lại bốn lối qua đường, chừa hai đầu vỉa hè phía nam, nối cánh sau ngân hàng với dãy phố phía tây và chỉnh mặt tiền quanh ngã tư. Nhà tâm điểm đang xây được phân biệt với cửa hàng bên cạnh. Cánh nhà, tầng ở và biển cửa hàng vẫn là minh họa. [Căn cứ](DECISIONS.md) · [Phiếu khảo sát](T5_SURVEY.md)
- [CI 50343320162](https://github.com/sovergarden-dev/home-3d/actions/runs/50343320162) báo quá hạn 5 giây ở bài kiểm tra ngân hàng. Bản sửa dùng chung cảnh khi kiểm tra chuyển lớp, kiểm tra đúng mã công trình trước và sau khi chuyển lớp, giữ các ngưỡng gốc. Head `3631493ce8405aed14474604a763218cb3823df1` đạt [CI 50350939528](https://github.com/sovergarden-dev/home-3d/actions/runs/50350939528) **4/4**. [CI 50357793691 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50357793691) đạt **4/4**. Trên main, WebKit đổi góc nhìn 20 lần trong 13.147 ms, mốc đối chiếu trên cùng máy là 15.790 ms.
- Mỗi lượt CI xanh đạt 838 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài, bỏ qua bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch. Trên Windows, pipeline đạt 281 bài và bỏ qua hai bài quyền tệp POSIX.
- Trên Chrome 159.0.8154.59, GTX 1660 Ti, Direct3D 11, driver 610.74, đã kiểm tra ngày đêm, đi bộ từ hai nhà chờ tới cổng rạp và quay lại, đi xe ôm đến cuối tuyến ở 4× khi bật Giảm chuyển động và xoay khung nhìn. Gói giữ trạng thái `REAL_WORLD_NOT_VERIFIED`.

## PR #64 (18/12/2026 — hợp nhất tại `c5eb1bb9282132b463ca4df56f0e56181a75986f`)

- [PR #64](https://github.com/sovergarden-dev/home-3d/pull/64) sửa va chạm khi đi bộ, ổn định cổng rạp Đại Quang và hành trình xe ôm. Sau review độc lập, đã sửa các trường hợp sát góc tường, khe hẹp ở đầu tuyến và xe đứng chắn đường khi bật Giảm chuyển động. Hình học cổng và vệt chạy vẫn là minh họa, gói giữ `REAL_WORLD_NOT_VERIFIED`. [Giới hạn mô phỏng](DECISIONS.md) · [Phiếu khảo sát T5](T5_SURVEY.md)
- Head `fcc2455ce6b22916e11a99d67b27d7e3aab345ff` đạt [CI 50310002020](https://github.com/sovergarden-dev/home-3d/actions/runs/50310002020) **4/4**. [CI 50312271471 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50312271471) đạt **4/4**. Cả hai lượt đạt ngay lần đầu. Trên main, WebKit đổi góc nhìn 20 lần trong 16.112 ms, mốc đối chiếu trên cùng máy là 21.404 ms.
- Mỗi lượt CI đạt 836 bài Vitest, 283 bài pipeline, 38 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 37 bài, bỏ qua bài đo bộ nhớ cần giao thức DevTools của Chromium. Gitleaks sạch. Trên Windows, `bun run check` đạt 836 bài Vitest và 281 bài pipeline, bỏ qua hai bài quyền tệp POSIX.
- Trên Chrome 159.0.8154.59, GTX 1660 Ti, Direct3D 11, driver 32.0.16.1074, đã kiểm tra đi bộ tới cổng, chọn rạp và đổi lớp hiển thị ngày đêm. Sau review, xe ôm ở tốc độ 4× tới đích khi bật Giảm chuyển động và xoay màn hình giữa chuyến. Đồng hồ giao thông đứng yên, cảnh còn một canvas. Màn hình ngang 568 × 320 được mô phỏng trên máy tính.

## PR #63 (18/12/2026 — hợp nhất tại `9cd642429cbfaf7ec06a678abffa94ee25282040`)

- [PR #63](https://github.com/sovergarden-dev/home-3d/pull/63) bổ sung sân Đông Bắc, hai nhà chờ, dải cây, mái dốc và phân luồng trước rạp Đại Quang. Đã sửa vùng va chạm, vị trí mái ki-ốt, nhãn và cách hiển thị lớp độ tin cậy sau review độc lập. Chi tiết lô đất, nhà chờ và số căn vẫn cần khảo sát. [Nguồn và giới hạn](DECISIONS.md)
- Head `03fb7decc1efa8a51535905ead3a5d2c19f22bfc` đạt [CI 50190771461](https://github.com/sovergarden-dev/home-3d/actions/runs/50190771461) **4/4**. [CI 50196423112 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50196423112) đạt **4/4**. Cả hai lượt đều xanh ngay lần đầu. WebKit trên main hoàn tất 20 vòng trong 15.934 ms, mốc đối chiếu trên cùng máy là 19.619 ms.
- CI trên main đạt 283 bài pipeline, 36 bài Chromium và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 35 bài, bỏ qua bài đo bộ nhớ riêng của Chromium. Gitleaks sạch. Trên Windows, năm bài pipeline quá hạn đã qua khi chạy lại với ngưỡng gốc. Lượt `bun run check` cuối đạt 819 bài Vitest, 281 bài pipeline, bỏ qua hai bài quyền tệp POSIX.
- Ở hai góc đo trên GTX 1660 Ti, lớp độ tin cậy dùng 36 lệnh vẽ mỗi khung và 38 lệnh khi cập nhật bóng ở mức trung bình. Đã kiểm tra chọn nhà, chuyển lớp, đi bộ và đi xe. [Số đo trước và sau](BACKLOG.md)

## PR #62 (17/12/2026 — hợp nhất tại `773a66f1a4e86e150b78e8000dd3db461e5ec8bf`)

- [PR #62](https://github.com/sovergarden-dev/home-3d/pull/62) hoàn thiện mặt tiền và vạch qua đường phía bắc. Review độc lập đã xác nhận sửa lỗi hai thanh cửa trùng mặt và kiểm tra đủ ba trục đường. Vị trí biển, ranh công trình và hiện trạng lô Đông Bắc cần xác minh thực địa. [Phạm vi minh họa](DECISIONS.md)
- Head `949f4c6ace3651d246083ce5bd35c637528cc901` đạt [CI 50071664255](https://github.com/sovergarden-dev/home-3d/actions/runs/50071664255) **4/4**. [CI 50074891708 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50074891708) đạt **4/4**. Cả hai lượt đều xanh ngay lần đầu. Trên main, WebKit đổi góc nhìn 20 lần trong 11.914 ms, mốc đối chiếu trên cùng máy là 20.882 ms.
- Hai lượt CI đạt 815 bài Vitest, 283 bài pipeline, 4 nhóm kiểm tra Worker, 36 bài Chromium và 5 bài PWA mỗi lượt. Firefox và WebKit mỗi trình duyệt đạt 35 bài, bỏ qua bài đo bộ nhớ riêng của Chromium. Gitleaks sạch. Trên Windows, pipeline đạt 281 bài và bỏ qua 2 bài quyền tệp POSIX.

## PR #61 (17/12/2026 — hợp nhất tại `9c20bfac1f75a045adfc65d81efa8b735b4a311b`)

- [PR #61](https://github.com/sovergarden-dev/home-3d/pull/61) gộp chi tiết cố định sau khi xử lý vạch qua đường. Trên thiết bị báo 1–4 luồng, WebGL dùng một mẫu mỗi điểm ảnh, các cạnh chéo có thể kém mịn hơn. Đã kiểm tra 4 luồng mô phỏng và 16 luồng trên GPU thật. Điện thoại thật và hiện trạng rạp vẫn cần kiểm chứng.
- [CI 50035839366](https://github.com/sovergarden-dev/home-3d/actions/runs/50035839366) qua 35 bài chức năng WebKit. Bài đo hiệu năng vượt trần ở cả hai lượt. Lý do chạy lại là thời gian của bản đối chiếu biến động mạnh trên cùng mẫu CPU. Bản tiếp theo điều chỉnh khử răng cưa theo thiết bị.
- Head `a307d1a32315f8d394f0fed8aa99fc50d1f11bb4` đạt [CI 50042913337](https://github.com/sovergarden-dev/home-3d/actions/runs/50042913337) **4/4**. [CI 50045270304 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50045270304) đạt **4/4** ngay lượt đầu. WebKit đổi góc nhìn 20 lần trong 11.816 ms, nhanh hơn 34,99% so với mốc 18.176 ms trên cùng máy. Bài chuyển mức chi tiết đạt 31,6 giây.
- Cục bộ đạt 814 bài Vitest và 281 bài pipeline, bỏ qua 2 bài quyền tệp POSIX trên Windows. Trên Linux, pipeline đạt 283 bài, Chromium đạt 36 bài và PWA đạt 5 bài. Firefox và WebKit mỗi trình duyệt đạt 35 bài, bỏ qua bài đo bộ nhớ dành riêng cho Chromium.

## PR #60 (17/12/2026 — hợp nhất tại `08415a6264625b4a5a4a1a60fa8d4ab9905dd816`)

- [PR #60](https://github.com/sovergarden-dev/home-3d/pull/60) thêm rạp Đại Quang, các mặt tiền quanh ngã tư, vùng tránh va chạm và sửa khôi phục camera. Kích thước và hiện trạng công trình minh họa cần khảo sát thực địa. Xem [quyết định kiến trúc](DECISIONS.md).
- Head `bb1821fb2f3940c862f5158e259d82b28394c8bf` đạt [CI 50018553860](https://github.com/sovergarden-dev/home-3d/actions/runs/50018553860) **4/4** sau khi gộp hình học tĩnh. Bài WebKit 20 lần đổi góc nhìn đạt 18.004 ms so với mốc 21.643 ms. Chromium đạt 36 bài và 5 bài PWA. Firefox và WebKit mỗi trình duyệt đạt 35 bài, bỏ qua 1 bài đo bộ nhớ dành cho Chromium. Trên Windows, 813 bài Vitest đạt, pipeline đạt 281 bài và bỏ qua 2 bài quyền tệp POSIX. Trên Linux, pipeline đạt 283 bài.
- [CI 50021853257 trên main](https://github.com/sovergarden-dev/home-3d/actions/runs/50021853257) **3/4**. WebKit hết 90 giây khi đo chuyển mức chi tiết. Chạy lại riêng WebKit vì thời gian các bài trên máy CI tăng đồng loạt với cùng cây mã. Lần hai qua 35 bài chức năng, bài hiệu năng mất 19.026 ms so với mốc 14.731 ms, vượt trần 10%. Giữ nguyên các ngưỡng và chuyển sang tối ưu chi phí vẽ chi tiết tĩnh.

## Mốc kiểm chứng trước PR #60 (17/12/2026 — PR #58 hợp nhất tại `e4e55451c66d4f3bf14c974dafac1ec1aa58d748`)

- **Gói khu phố chuẩn bán kính `300 m` (`datasetRevision: "h6-osm-overture-focal-300m-2026-12-02"`, mã băm gói `3b02f761…19c7`):** gồm **`138` tuyến đường OSM** và **`931` công trình nguồn** = **`15` công trình khảo sát cụm tâm** + **`368` OpenStreetMap** + **`7` Overture Maps (`ODbL 1.0`)** + **`541` Google Open Buildings (`CC BY 4.0`)**, kèm **`916` khối dựng cao ước lượng (`estimated_procedural`)**, **`116` khối lấp nền minh hoạ (`estimated_infill`, không chọn được)** và **`413` đoạn vỉa hè nổi suy luận**. Tuyến POV `43` đoạn (`16d5114b…`), `origin` trong `homeNeighborhood.georef.json` và trạng thái `verificationStatus: "REAL_WORLD_NOT_VERIFIED"` giữ nguyên vẹn; [Bảng kê nguồn và phạm vi trích xuất](../pipeline/data/home-300m/manifest.json).
- **Chuỗi PR #54 → #58 trên `origin/main`:**
  - **PR #54 (`28e7051` → merge `d005243`):** mở rộng khu phố `300 m` (`742` nhà ban đầu), vỉa hè nổi và khối lấp nền (`PR CI 49744250204` **4/4**, `main CI 49746376967` **4/4**).
  - **PR #55 (`1bd3ccc` → merge `3f292ce`):** phục hồi polygon gốc qua `pipeline/src/clip-polygon.ts` lên **`931` công trình nguồn** (giữ nguyên toàn bộ `15` công trình cụm tâm), sửa công bằng làn thoát và tối ưu tốc độ CPU H6 (`PR CI 49762178411` **4/4**, `main CI 49764858696` **4/4**).
  - **PR #56 (`1abf369` → merge `1b6dd2e`):** nâng cấp kiến trúc nhà phố Sài Gòn (`4` `DataTexture` `128×128` + trim atlas `512×512` đệm `8 px`, `MeshLambertMaterial` dùng chung shader, Early-Z draw order, live-uniform `getShadow()` early-out, sửa bung chọn đối tượng `+1` draw call và đồng bộ LOD tác nhân sống; `PR CI 49807039437` **4/4**, `main CI 49809764046` **4/4**).
  - **PR #57 (`6d001e9` → merge `8f4badc`):** cắt mặt mái theo polygon thật và khép hồi mái, picking theo lưới AABB 3D dựng theo nhu cầu & loại đế ẩn `coveredByMassing`, khóa trần DPR `1.0 / 1.5 / 2.0` + `finally` xuất bưu thiếp, kiểm lỗ sân lệch tâm và xử lý lỗ vát `1 cm` trong clipper (`PR CI 49836098715` **4/4**, WebKit H6 `−20,65 %`; `main CI 49839006255` **3/4** do biến động một mẫu baseline H6 `14.322 ms` trên `Xeon 6975P-C` trong khi bản chạy đạt `16.583 ms`, đã kiểm chứng ổn định lại ở PR #58).
  - **PR #58 (`8296d3c` → merge `e4e5545`):** nền bê tông Sài Gòn màu đỉnh không texture (`1.352` tam giác), chân tường AO & tường hông kẹp đoạn thông thoáng + chỉ phân tầng `infill`, hồi mái `0 mm`, quầng đèn phố đêm không sương mù (`fog: false`, `9` quầng trong `30 m`, `0 ms` H6 ban ngày), xoay tán cây theo toàn ID (`5 → 260`), HUD thu gọn `7` ký tự SHA + bản đầy đủ `40` ký tự ở `sr-only`/trang Giới thiệu, hướng nhìn mở đầu `Đi bộ` (`≤ 16°`, giữ nguyên POV golden `16d5114b…`) và timeout `15 s` cho bài test repin (`PR CI 49856300062` **4/4** WebKit H6 `+3,24 %`, `main CI 49859536306` **4/4** WebKit H6 `17.209 / 20.943 ms` = **`−17,83 %`**).
- **Biên nhận cổng kiểm định đã xác minh trên `8296d3c` (`harnessTreeClean: true`):**
  - `bun run check`: `typecheck` & `lint` (`0` lỗi / `0` cảnh báo), Vitest **`85/85` tệp / `808/808` bài pass**, v8 coverage **`88,75 %` statements / `83,50 %` branches / `98,79 %` functions / `89,89 %` lines**, P9 CPU (`200` tác nhân `p50 = 0,623 ms` / `p95 = 1,415 ms`, `300 m` `p50 = 2,055 ms` / `p95 = 4,156 ms`), pipeline **`281` pass / `2` skip Windows POSIX / `0` fail** (`3.495` assertions), vỏ JS **`136.299 / 250.000 B` gzip-9** (`MET`), Workerd private runtime **4/4**, PWA production **5/5**, `SCENE_BUDGET_ENFORCE=1` **`52` draw calls / `139.703` tam giác** (`desktop-1440x900`) và **`52` draw calls / `123.815` tam giác** (`phone-390x844`).
  - **GPU vật lý `NVIDIA GeForce GTX 1660 Ti` (`D3D11`, `1440×900`, `DPR 1`, `errors: []`, `externalHosts: []`):** bộ nhớ GPU **`midBudgetStatus: MET`** (`adapterUpperBound 250,0 MB`, `perProcessPeak 301,6 MB`, `nvidia-smi +237 MiB ≤ 350 MB`), **`4/4` kịch bản `MET`** (`frameBudget`, `fpsBudget`, `geometryBudget`: `fpsP05 = 135,0–144,0`, `frameMs.max = 18,80–38,50 ms ≤ 50 ms`, `58–120` draw calls, `152.503–165.427` tam giác; ghi nhận minh bạch lượt chạy 1 có `2` khung nhiễu DWM đơn lẻ `50,50 / 55,30 ms` trên `details` dù `p95 ≤ 9,90 ms` và `MET` VRAM `282 MiB`).
  - **Lighthouse local production (`8296d3c`, Lighthouse `13.8.0`, `HeadlessChrome/158.0.0.0`, `GTX 1660 Ti D3D11`, `externalHosts: []`, `runtimeError: null`):** **Accessibility `100/100`** cả Mobile & Desktop (`MET`), **Mobile Performance `62`** (`FCP/LCP 1.204 ms`, `TBT 4.760 ms`), **Desktop Performance `66`** (`FCP/LCP 326 ms`, `TBT 832 ms`).
  - **Vòng đời bộ nhớ SPA 20 chu kỳ (`scripts/h6-lifecycle-memory.mjs` trên `8296d3c`):** **PASS** (`cycle-5 → cycle-20`: `Documents: 0`, `Nodes: 0` [`272 → 272`], `JSEventListeners: 0` [`230 → 230`], `JSHeapUsedSize: +1,63 MB ≤ 4,0 MB`).
  - **Giới hạn giữ nhãn trung thực (`NOT_VERIFIED` / `REAL_WORLD_NOT_VERIFIED` / chờ chủ dự án):** chưa đo trên iPhone Safari, Android thật, Firefox GPU thật hoặc `DPR > 1`; bài soak 30 phút vẫn giữ mốc lịch sử M3 (chưa chạy lại soak 30 phút trên bản 931 nhà); khảo sát thực địa (gồm khoảng sân Tây Bắc và hiện trạng nhà `#58`) giữ `REAL_WORLD_NOT_VERIFIED`; bản công khai trên Lovable cần chủ dự án bấm Publish lại sau khi kiểm tra Preview.

| Kịch bản (`8296d3c`, `1440×900`, `DPR 1`) | FPS `p05` | Frame ms `p50 / p95 / max` | Draw calls |  Tam giác | Kết quả |
| ----------------------------------------- | --------: | -------------------------: | ---------: | --------: | ------- |
| `sunny-paused-plain`                      |   `144,0` |      `6,90 / 7,60 / 18,80` |       `61` | `165.427` | `MET`   |
| `sunny-paused-details`                    |   `141,7` |      `6,90 / 7,60 / 19,20` |       `58` | `154.939` | `MET`   |
| `storm-active-plain`                      |   `139,3` |      `7,00 / 9,40 / 27,70` |      `119` | `152.503` | `MET`   |
| `storm-active-details`                    |   `135,0` |      `7,00 / 9,10 / 38,50` |      `120` | `160.223` | `MET`   |

### Mốc lịch sử trước chuỗi 300 m (Wave 5E / PR #49 — 30/11/2026)

- Ngày 30/11/2026 (`origin/main` = `7f291c5396a69ebe744717ac4125c8d12a7f068a` sau PR #42 → #49): bốn job CI trên `main` qua PR #49 (`quality`, `e2e-full-chromium`, `e2e-full-firefox`, `e2e-full-webkit` — run `46378713957`) đều **PASS 4/4**. Phạm vi Wave 5 gồm `5A`–`5C`, `5E` (bỏ qua `5D`) cộng PR #47–#49 trên lõi `180 m` (`339` nhà, vỏ `136.540 B` gzip, Lighthouse `179dc259` Accessibility `100` / Desktop `80` / Mobile `68`, `GTX 1660 Ti` `4/4 MET` `291.688.448 B`). Bảng đo lịch sử Wave 5E (`179dc259`) và PR-6 (`17c93f83`) giữ nguyên bên dưới để đối chiếu.

| Kịch bản (`179dc259`, `1440×900`, `DPR 1`) |      FPS `p05 / p50 / p95` | Frame ms `p50 / p95 / max` | Draw calls |  Tam giác | Instance minh hoạ | Kết quả |
| ------------------------------------------ | -------------------------: | -------------------------: | ---------: | --------: | ----------------: | ------- |
| `sunny-paused-plain`                       | `139,34 / 143,99 / 144,02` |      `6,90 / 7,60 / 13,70` |       `60` | `113.772` |               `0` | `MET`   |
| `sunny-paused-details`                     | `139,34 / 143,99 / 144,06` |      `6,90 / 7,50 / 21,00` |       `63` | `128.832` |             `689` | `MET`   |
| `storm-active-plain` (`tet`)               | `130,95 / 141,61 / 144,02` |      `7,10 / 8,50 / 13,70` |      `118` | `105.106` |               `0` | `MET`   |
| `storm-active-details` (`tet`)             | `130,92 / 141,61 / 144,02` |      `7,10 / 8,10 / 13,20` |      `121` | `120.166` |             `689` | `MET`   |

- Lịch sử trước Wave 5 (`9f12a152` ngày 28/11/2026 sau PR #41, CI `46149746065` 4/4, vỏ `155.036 B`, `GTX 1660 Ti` Chrome `158.0.8127.37`, `adapterUpperBoundBytes = 278.642.688 B` `MET`, `4/4` kịch bản `MET`, `sunny-paused` `53–56` draw calls / `storm-active` `108–111` draw calls, `1.187` instance minh hoạ, `report.json` SHA-256 `35931cfca7300a6fe9eecd7f471b2d56df5b5a50b3ceba4752f4426c8c8b1ed0`) và mốc PR-6 (`c5cbeeb5` / `17c93f83`): (`sourceSha = harnessSha = 17c93f835a043aed3034b774b93c9362e250aa23`, `harnessTreeClean: true`, `syntheticOnly: false` — `317` công trình, `315` khối ước lượng, `242` hộp mặt tiền ban công/cửa hàng, `2.648` tứ giác vỉa hè/bó vỉa/vạch đường, `352` cây + `200` đạo cụ + `200` tác nhân sống bậc `mid`; Chrome `157.0.8103.78` headed, `ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Ti (0x00002182) Direct3D11 vs_5_0 ps_5_0, D3D11)`, driver `32.0.16.1074`, viewport `1440×900`, `DPR 1`, `errors: []`, `externalHosts: []`): cả 4 kịch bản × 600 bước xoay/zoom đều **`MET`** ngay lượt đo đầu tiên (không lọc frame chậm) và bộ nhớ GPU cấp adapter đạt **`midBudgetStatus: MET`** (`adapterUpperBoundBytes = 160.686.080 B` ≈ `153,24 MiB <= 350.000.000 B`, khớp `nvidia-smi` `+150 MiB`, `adapterMatchesNvidia: true`; đỉnh tiến trình con trình duyệt `perProcessPeakBytes = 213.172.224 B` ≈ `203,30 MiB`, `perProcessReliable: true`; `scriptSha256 = bd6e78449f1e0c103f0fc66e128f89bec814088a8ea59c8221493101a0d8d1a7`, `fixtureSha256 = e71c54670b30bf49bca4d6f990483b21fe61df8f69f08880cdfdf3fefdecc6dd`, SHA-256 tệp thô: `report.json` `367.156 B` = `7a7f0808a5d047a6ee0a81d4ecb73c013cbcae7c110a86ca5d6528d027298117`, `gpu-memory.json` `104.303 B` = `72ed56370b212bcdbcb3c6edd8f1fcb9b74ec3e225b246fe171432d3a710f38d`, `gpu-memory.json.baseline.json` `1.744 B` = `9d484ba20a8067daf99a3f601b6c8fbf98b0449b7043e42c32d2df9381c71bd3`):

| Kịch bản (`17c93f83`, `1440×900`, `DPR 1`) |      FPS `p05 / p50 / p95` | Frame ms `p50 / p95 / max` | Draw calls |  Tam giác | Instance minh hoạ | Kết quả |
| ------------------------------------------ | -------------------------: | -------------------------: | ---------: | --------: | ----------------: | ------- |
| `sunny-paused-plain`                       | `143,95 / 143,99 / 144,02` |       `6,90 / 7,60 / 8,40` |       `48` | `117.940` |               `0` | `MET`   |
| `sunny-paused-details`                     | `118,37 / 137,14 / 144,02` |      `7,20 / 9,40 / 20,10` |       `51` | `138.740` |             `690` | `MET`   |
| `storm-active-plain`                       | `121,70 / 143,95 / 144,02` |      `7,00 / 9,30 / 13,60` |       `49` |  `92.992` |               `0` | `MET`   |
| `storm-active-details`                     | `128,98 / 141,64 / 144,02` |      `7,00 / 8,60 / 17,50` |       `52` | `113.792` |             `690` | `MET`   |

- Giới hạn còn giữ nhãn trung thực (`NOT_VERIFIED`): chưa đo lại cảnh canonical 317 công trình trên trình duyệt/GPU khác ngoài Chrome + `GTX 1660 Ti` (`DPR 1`) hoặc ở `DPR > 1`, chưa kiểm trên thiết bị thật iOS Safari / Android, khảo sát thực địa giữ `REAL_WORLD_NOT_VERIFIED`, và chủ sở hữu đã Publish `nhacvl.lovable.app` trước PR #49 nên cần bấm Publish lại sau khi merge PR #49/#50.

| PR  | Tiêu đề & nhánh                                                                                                                             | Head SHA đã review                                               | CI của PR                                                                            | Merge SHA trên `main`                      | CI push `main`                                                | Ghi chú                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #23 | `docs: reconcile final Home 3D freeze receipts` (`docs/reconcile-final-audit-receipts`)                                                     | `463a4574fde89f452227661d39ff84a65c67158c`                       | `42944865946` 4/4                                                                    | `6e6348694e2aa939eeb82b288662f4b0e6403510` | `42945442888` 4/4                                             | Tag biên nhận `audit/2026-11-11-receipts`                                                                                                                                                                                |
| #24 | `Real neighborhood canonical: POV perf, overlay fixes, docs handoff (2026-11-12)` (`forge/docs-handoff`)                                    | `bd09adf40e09d1cbc7330ab6f6e7502b2ba3fada`                       | `43288534416` 4/4                                                                    | `74ca7149fab24f3b27c988dd71f1c5e052cadbf9` | `43296312572` 4/4                                             | Hợp nhất khu phố canonical OSM + G1, sửa chồng chéo `.h6-top-info` và phục hồi E2E                                                                                                                                       |
| #25 | `PR-0: pin G1 hash + report-only scene geometry budget in CI` (`pulse/pr0-baseline-g1`)                                                     | `8e579b79e6d67c4562e349faf45b930e92e76ee1`                       | `43338876639` 4/4                                                                    | `64952ee89163576fa15de8975511534adb830398` | `43364988538` 4/4                                             | Khoá `g1-pin.test.ts` và báo cáo ngân sách hình học trong CI (PR #27 phụ trợ sau đó đóng ngày 13/11/2026, không merge)                                                                                                   |
| #26 | `perf(world): merge base building and road meshes under draw-call budget` (`forge/pr1-mesh-merge`)                                          | `e3c3a6323710f792a0ea5f3a0b135cec927e949c`                       | `43388008670` 4/4                                                                    | `15e65f4c25c903ed7af26e2a93be13fa5c46b5b1` | `43418459471` 4/4                                             | PR-1: gộp tĩnh đường và nhà theo vật liệu (`mergeGeometries`), giữ proxy raycast trên layer 1                                                                                                                            |
| #28 | `feat(world): PR-2 OSM surroundings snapshot + planSurroundings` (`forge/pr2-osm-surroundings`)                                             | `d19aae4c5c5147f1725ba75078e626a0e76c625b`                       | `43599495589` 4/4                                                                    | `19f507657a1effbf72bb9bfbfcfca6dc6ab8237c` | `43600384101` 4/4                                             | PR-2: lớp `homeNeighborhood.enrichment.json` + `InstancedMesh` cây/đạo cụ + lọc khoảng cách `1,0 m`                                                                                                                      |
| #29 | `feat(world): PR-3 estimated building massing + shadow frustum bounds` (`forge/pr3-building-massing`)                                       | `9cb688466dedc58ae56e4b4aa5726f251b894596`                       | `44137200469` 4/4                                                                    | `5a4b63f6dc0958f2c1cf07a50fa08b9714a7b7c8` | `44139471659` 4/4                                             | PR-3: `315` khối nhà ước lượng (`0,08 m` inset, golden `9e47e8b5…`) + `deriveShadowCameraBounds`                                                                                                                         |
| #30 | `feat(life): PR-4 life density profile, high tier controls, and reduced motion` (`forge/pr4-life-density`)                                  | `0d12f5d371ab8a5630ee14308f95f8427edf14d7`                       | `44153867038` 4/4                                                                    | `7db1392632ce4451320807e2083e58487c0e6c48` | `44155835761` 4/4                                             | PR-4: `generator.life`, bậc `high`, `.h6-life-actions`, `prefers-reduced-motion` (fix-forward sau timeout `44152018735` ở `da84d2c` bằng AABB broadphase `polygonsIntersect`)                                            |
| #31 | `feat(roads): street styling, inferred sidewalks/curbs, and lane markings by road class (PR-5)` (`forge/pr5-street-styling`)                | `8279c2e134f7dc5554a37c64fd986143ac45eb4e`                       | `44172939794` 4/4                                                                    | `201837a8f73e945274127b333c9748903f6095d3` | `44175034537` 4/4                                             | PR-5: `5` lớp mặt đường, `2.648` tứ giác `InstancedMesh` (golden `f4f060c1…`), gộp lượt `render()` store (fix-forward sau `44168238922` / `59e0797` vượt trần `H6_COMPARISON` `+14,04 %` xuống còn `-32,13 %`)           |
| #32 | `chore: reconcile PR #23-#31 receipts and trim internal street-styling types` (`forge/audit-hygiene-receipts`)                              | `47278e3d7beb453dbb8ffdc9d9f6fc952025eb57`                       | `44181782011` 4/4                                                                    | `a0e5fda6d9ddf4f3578ab720f114292aeff5ec74` | `44209286870` 4/4                                             | Đồng bộ nhật ký PR #23–#31, làm rõ `AGENTS.md`, tái dùng `EstimatedRoofType` và bỏ export/type nội bộ thừa                                                                                                               |
| #33 | `feat(world): PR-6 procedural street-frontage balconies/shopfronts + canonical GPU benchmark` (`forge/pr6-massing-facades`)                 | `5c685ca310db680f6212964220ae7d9632aa04c5` (runtime `17c93f83…`) | `44218242709` 4/4                                                                    | `c5cbeeb5f58eb3bb907cb8445ac2706e51accb94` | `44222066005` 4/4                                             | PR-6: `242` hộp ban công/cửa hàng (golden `27323e0c…`) + mở khoá `desktop-benchmark.mjs` cho `mode === "home"` + GPU `GTX 1660 Ti` `4/4 MET` (`160.686.080 B`)                                                           |
| #34 | `docs(audit): synchronize final audit packet, backlog, log, and docs index through PR #33` (`docs/reconcile-pr33-audit-packet`)             | `8892a65294f41d2ffaaa723cd739bbddfd165d19`                       | `44226509736` 4/4                                                                    | `a0adff11238650cfe093c2b2282a5abf00444c61` | `44228405210` 4/4                                             | Đồng bộ `AUDIT_PACKET.md`, `BACKLOG.md`, `CODEX_LOG.md` & `docs/index.md` (`24/24` tệp; rerun 1 lượt job WebKit bị huỷ do nghẽn tải gói runner `23m37s`)                                                                 |
| #35 | `fix(ui): restore focus after inert, block POV keys under splash, and clear 1280x720 hint` (`forge/p3-backlog-polish`)                      | `f87de438cee63198f09c53406a041a4a64abfdf5`                       | `45947757796` 4/4                                                                    | `7e869db13eedbba30be723a10981a120bfc03cee` | `45982707331` 4/4                                             | Khép 3 mục P3 tồn đọng (khôi phục focus sau `<main inert>`, chặn phím POV dưới splash, căn `.h6-scene-hint`)                                                                                                             |
| #36 | `fix(ui,roads): shorten home label and eliminate coplanar road z-fighting` (`fix/home-label-and-road-zfight`)                               | `fdf55b7edc4ba4bc1dba501c0ede52a873cbbfd0`                       | `46118757635` 4/4                                                                    | `7a69e36a48a858fbe7c0b219b20ba91848d05706` | `46120043475` 4/4                                             | Rút gọn nhãn "Nhà của tôi", sửa z-fighting tim/vạch đường đồng phẳng                                                                                                                                                     |
| #37 | `feat(world): expand neighborhood with Overture buildings and focal block models` (`feat/neighborhood-overture-and-focal-block`)            | `28e7be5095973fb62f279190b62bec528b463053`                       | `46125097834` 4/4                                                                    | `8db9242b070674703b6a28c8f1426eeac97c25f6` | `46128023503` 3/4                                             | Hợp nhất khối Overture/Open Buildings & 15 công trình cụm tâm; `main` Chromium timeout ở `fixed-home-scene`, khắc phục ở PR #38                                                                                          |
| #38 | `perf(world,e2e): focus buildings on 180m core, cull buried slabs, split scene E2E` (`feat/trim-core-neighborhood-and-ci`)                  | `49a2de349d6331e4b024f617e61a107ce5b8a22b`                       | `46130593299` 4/4                                                                    | `8700fc98244e370211f8b80f27a21eaa2d1856d4` | `46132027105` 4/4                                             | Khoanh khu nhà lõi 180 m, loại slab ngầm và tách scene E2E giúp CI 4/4 ổn định                                                                                                                                           |
| #39 | `feat(scene): frame core diorama, craft focal streetscape, and polish copy` (`feat/diorama-framing-and-focal-streetscape`)                  | `ef534386142d978b3fefff73150ff3ecb28d854d`                       | `46139999202` 4/4                                                                    | `5fd0162fc6e0f758b8a9c0ffe132c157aeb6d60a` | `46140793830` 4/4                                             | Wave 1: khoanh góc diorama lõi, dựng cảnh quan cụm tâm & cổng `activeCamera !== planCamera` + `MeshLambertMaterial` hạ H6 WebKit còn `17.090 ms` (`-16,38 %`)                                                            |
| #40 | `feat(ui): unlock street POV, real-street confirmation, audio, sunset, and live clock` (`feat/street-experience-pov-realstreet-audio`)      | `da30e78a9c30d80d1ad7c946d7e35dd1522c7398`                       | `46143526132` 4/4                                                                    | `7f5449e8d688b979fa7e319d53ac78732ca975cb` | `46145062947` 4/4                                             | Wave 2: mở `Đi bộ` / `Ngồi sau xe ôm`, `Phố thật` mở Google Street View có xác nhận, `Tiếng phố`, `Hoàng hôn 17:45`, `Giờ Sài Gòn (UTC+7)` & sửa chồng lấn `568×320`                                                     |
| #41 | `feat(world,ui): add tap inspector, verified street labels, 2K postcard, and festivals` (`feat/inspector-postcard-festivals`)               | `6c4b3c228e35560dd57f3d3cc9c6e5ede6ce547b`                       | `46148889057` 4/4                                                                    | `9f12a152d52c856d6bc833ec4095013134ab3cc6` | `46149746065` 4/4                                             | Wave 3: chạm xem nhà/đường (`FeatureInspectorCard`), nhãn đường Việt/Anh, xuất bưu thiếp 2K (`2048×1152`), đèn Tết/Trung Thu opt-in với `warmFestivals: false` giữ startup `6/6`                                         |
| #42 | `docs: sync PR #35-#41 receipts and GTX 1660 Ti desktop benchmark` (`docs/sync-pr35-pr41-and-gpu-benchmark`)                                | `5493891e87e67b48545f7f91d139c4436bf23a99`                       | `46151057159` 4/4                                                                    | `d3fb7e123bd8cc688e50455a522af67665dc6f73` | `46152346212` 4/4                                             | Wave 4: đồng bộ tài liệu PR #35–#41 & benchmark `GTX 1660 Ti` (`9f12a152`)                                                                                                                                               |
| #43 | `feat(atmosphere,world): gradient sky dome, night streetlamp glow, lit windows, and taillights` (`feat/night-glow-and-sky-dome`)            | `e750dc99238b6f49776b280d162db87bdb2fbd37`                       | `46222904698` 4/4                                                                    | `22f4173379496f0c74d64cb2eb699a0385e9d009` | `46223733620` 4/4                                             | Wave 5A: bầu trời gradient dome, cửa sổ sáng lõi 165 m, đèn đường + quầng sáng đất & đèn pha/hậu xe 17:30+ (`life-headlamps` giữ nguyên 11 mesh)                                                                         |
| #44 | `feat(world): handcraft all 15 focal buildings, storefront signage, and intersection props` (`feat/focal-block-15-and-intersection-props`)  | `9234e3c2ca4735d7644ef04591862c43f15f263c`                       | `46224774376` 4/4                                                                    | `cf6234057d1f2d42dcb06834db3501706254f850` | `46225503108` 4/4                                             | Wave 5B: dựng đủ 15/15 nhà cụm tâm, biển `SANG SÁNG`, xe máy vỉa hè, 4 trụ đèn giao thông + 2 biển tên đường                                                                                                             |
| #45 | `feat(ui,camera): add continuous time scrubber, 4 fly-to presets, and shareable deep-link URLs` (`feat/time-scrubber-flyto-and-share-link`) | `bb0163264a7ed489ad23451ce9a2d4094e46e4d1`                       | `46227827550` 4/4                                                                    | `04e4a3573290ed7eec5f8e6ac683c8d692b2cb44` | `46228660693` 4/4                                             | Wave 5C: thanh kéo giờ `00:00–23:55`, 4 góc fly-to mượt & chia sẻ/khôi phục URL `#v=1&...`                                                                                                                               |
| #46 | `perf(shell): strip Radix and private-world session from home shell and lazy-load memories` (`perf/mobile-shell-bundle-and-lighthouse`)     | `a9dee88aa20cb95c255d40f35ee504c3c5ba5822` (`179dc259` + docs)   | `46230638947` 4/4                                                                    | `e41d0bf9d11979ec808b23dc2a0d4d2e527d4681` | `46231402307` 4/4                                             | Wave 5E: vỏ `/` không Radix/session (`136.473 B` gzip), đo `GTX 1660 Ti` (`4/4 MET`) & Lighthouse Mobile `68`/Desktop `80`/A11y `100`                                                                                    |
| #47 | `fix(ui,world,docs): polish Wave 5 audit findings and sync PR #46 receipts` (`fix/wave5-audit-polish`)                                      | `10f9351bef4eecfa5d4f7a0aeca425540009835b`                       | `46236392252` 4/4 (WebKit H6 rerun `141265765314`: `18.224 / 21.206 ms`, `−14,06 %`) | `6aa7b139f8a09f4ee041f4588ed250bf4a2978b9` | `46237642378` 4/4 (WebKit H6 `17.731 / 18.600 ms`, `−4,67 %`) | 6 điểm rà soát sau Wave 5: `confirm()` đồng bộ + focus trap/tự đóng ở `HomeRealStreetButton`, biển tên đường `FrontSide` 2 mặt, dispose 3 `InstancedMesh`, render frame cuối fly-to `t = 1,0` & đồng bộ biên nhận PR #46 |
| #48 | `docs: sync PR #47 merge receipts and Wave 5 final totals` (`docs/sync-pr47-merge-receipt`)                                                 | `8a522bd75c5f3f8ea93a6d29e58ae4bce13ea15f`                       | `46241890524` 4/4                                                                    | `99f7af53cbe8258f9b733945549203d56aabc43d` | `46242594484` 4/4                                             | Đồng bộ biên nhận PR #47 và tổng kết Wave 5                                                                                                                                                                              |
| #49 | `feat(life,ui,world): fix traffic flow, sync signals, remove curb bikes, streamline dock` (`feat/traffic-flow-dock-and-live-fixes`)         | `ee57f10e6b2582064d08d1670bb7a06a726e4511`                       | `46375515130` 4/4 (1 lượt rerun `e2e-full-webkit` `141709796604`: `5m7s`)            | `7f291c5396a69ebe744717ac4125c8d12a7f068a` | `46378713957` 4/4                                             | Bỏ 4 xe máy vỉa hè #58–#64, sửa deadlock giao lộ & dồn mật độ lõi `<= 200 m`, đồng bộ 4 cột đèn giao thông, dock `Chiều/Tối` & `Nắng/Mưa`, sửa `Sang Sáng`, ẩn `SHA` rỗng, ẩn `scene-hint` & căn popover `SceneExtras` |
| #50 | `feat(atmosphere,world,docs): realistic 3D rain, textured asphalt, neighbor details` (`feat/realistic-rain-asphalt-and-focal-details`)      | `fe40617fac1076ed0e00b2345a12cd84d04ff987`                       | `46391663785` 4/4                                                                    | `f8c45fd57a36c9176fafc1718ec172231e051deb` | `46437414870` đỏ (khắc phục ở PR #51)                         | Mưa 3D, nhựa đường có texture và chi tiết nhà lân cận                                                                                                                                                                     |
| #51 | `perf(engine): adapt software WebGL shadow/frame pacing and gate transition shadow bakes` (`perf/software-webgl-and-shadow-gating`)         | `7adb4c2163816eb7637330221408c26543f6551a`                       | `46445554738` 4/4                                                                    | `1cc8c57f736266906e5b99432ccbb808bdb7ee26` | `46446988960` 4/4                                             | Điều chỉnh nhịp khung/bóng đổ cho software WebGL và khoá bake bóng đổ khi chuyển trạng thái                                                                                                                               |
| #52 | `feat(life): 1:1 metric scale, orientation fix, and split non-tinted meshes` (`feat/life-true-scale-and-orientation`)                       | `864b25c0119a5d8a2aa3492c74cb0d1e38c59699`                       | `46698016492` 4/4                                                                    | `225cd759ae15bf06c1dc6c8450f18988a1865dfc` | `46703140313` đỏ (khắc phục ở PR #53)                         | Tỷ lệ tác nhân sống 1:1 mét, sửa hướng quay và tách mesh không nhuộm màu                                                                                                                                                  |
| #53 | `feat(life): boundary-only traffic lifecycle, C1 curves, and anti-deadlock flow` (`feat/life-boundary-lifecycle-and-flow`)                  | `0d54c605f8d4e752da0655eb9962e5146cf306e9`                       | `46791000678` 4/4                                                                    | `0d850bc0d16ef6cc72e9696c5c6f2cf3621d79ee` | `46791867625` 4/4                                             | Vòng đời giao thông sinh/huỷ ở biên, đường cong C1 và chống tắc nghẽn giao lộ                                                                                                                                             |
| #54 | `feat(world,pipeline,life): expand 300m neighborhood, raised sidewalks, and urban infill` (`feat/world-300m-infill-and-sidewalks`)         | `28e7051ff018a6324d180001f3d852cce952a705`                       | `49744250204` 4/4                                                                    | `d0052437d9102edb270bc12ddb288ce07b1c8d4d` | `49746376967` 4/4                                             | Mở rộng gói chuẩn bán kính `300 m` (`742` nhà ban đầu), `404` vỉa hè nổi và `148` khối lấp nền                                                                                                                            |
| #55 | `feat(pipeline,world,life): recover real open-data building polygons and fix exit-lane fairness` (`feat/world-300m-native-polygon-recovery`) | `1bd3ccc2544d43854b9d32946edc8b9324f3675c`                       | `49762178411` 4/4                                                                    | `3f292ce6f53f02ed168c7046b8793fc5264b36e7` | `49764858696` 4/4                                             | Phục hồi polygon thật (`clip-polygon.ts`) lên `931` nhà nguồn (`15/368/7/541`), `916` massing, `116` infill, `413` vỉa hè nổi và tối ưu CPU H6                                                                            |
| #56 | `feat(world,life): upgrade Saigon architectural visuals, selection overlay, and LOD lifecycle` (`feat/world-300m-saigon-visuals`)           | `1abf36988e29725f8811f15280d64ebcc1d18382`                       | `49807039437` 4/4                                                                    | `1b6dd2e4c1ce41c6011f8b55a19ec94ae2bdc2c9` | `49809764046` 4/4                                             | Mỹ thuật Sài Gòn (`4` `DataTexture` `128²` + atlas `512²` đệm `8 px`, `Lambert`, Early-Z, `getShadow()` early-out, `+1` draw chọn nhà, LOD tác nhân)                                                                     |
| #57 | `fix(world,picking,pipeline): enforce roof containment, lazy spatial picking, tier DPR caps, and clipper hole handling` (`fix/post-pr56-correctness-and-picking`) | `6d001e90efd69cd1ae41d6dec1ec53b1353d76db`                       | `49836098715` 4/4 (WebKit H6 `−20,65 %`)                                             | `8f4badc0de2e217fa98e92af9a21bcdefabf5d26` | `49839006255` 3/4 (lệch 1 mẫu baseline H6 `14.322 ms` vs `16.583 ms`; xác nhận lại ở PR #58) | Cắt mái theo polygon thật, picking AABB 3D theo nhu cầu & loại đế `coveredByMassing`, trần DPR `1.0/1.5/2.0`, lỗ lệch tâm & lỗ vát `1 cm` trong clipper                                                                  |
| #58 | `feat(world,ui,life): add concrete ground, wall grounding, night street glow, tree variation, and HUD/walk polish` (`feat/saigon-ground-walls-night-hud-polish`) | `8296d3c39dd4880bbf4eda0eebc30a833ccfffdb`                       | `49856300062` 4/4 (WebKit H6 `18.917 / 18.324 ms`, `+3,24 %`)                        | `e4e55451c66d4f3bf14c974dafac1ec1aa58d748` | `49859536306` 4/4 (WebKit H6 `17.209 / 20.943 ms`, `−17,83 %`) | Nền bê tông màu đỉnh `1.352` tris, AO chân tường & tường hông kẹp span, hồi mái `0 mm`, quầng đèn đêm `fog: false`, xoay tán cây `5 → 260`, HUD gọn SHA, Walk `≤ 16°` & timeout `15 s` pipeline                            |

## 11–12/11/2026 — Bàn giao nhánh canonical OSM + G1 trước lộ trình PR-0..PR-5

- Ngày 12/11/2026 (bổ sung quyền hạn bàn giao, tag `handoff/2026-11-12-grok`): chủ dự án (Syringa) cấp **toàn quyền** cho đội ngũ Grok trên GitHub (`sovergarden-dev/home-3d` đọc/ghi, push, PR, merge `main`, tag, visibility), Lovable (`nhacvl.lovable.app` Publish/deploy, Lovable Cloud) và Notion. Tài liệu ủy quyền và bất biến kỹ thuật nằm tại [GROK_HANDOFF.md](GROK_HANDOFF.md).
- Ngày 11–12/11/2026 (nhánh `codex/real-neighborhood-canonical`, mốc runtime `3ac12db` / tag `handoff/2026-11-11-grok` `fff419e`): chủ dự án cho phép dùng snapshot OSM (`138` đường, `317` footprints, `0` lô; chiều cao suy luận) cùng companion G1 (`cd4f0146fd3399d0995111bd19a46751c86e0347a56d3e2a770a4832852a7ce3`) cho ngôi nhà đang xây để cho thuê. Ranh lô, cao độ và hiện trạng thực địa vẫn giữ `REAL_WORLD_NOT_VERIFIED`.
- Tại mốc `3ac12db4b7ce6d0d5eb9059661a7f4f4c6b6840a`: đã mở rộng khung camera/ground theo bounds thật trong `src/engine/demoScene.ts` và thêm AABB broadphase pre-filtering (`surfaceBounds`) trong `src/engine/life/simulation.ts` để khắc phục treo main thread khi khởi tạo (`createLifeSimulation(HOME_NEIGHBORHOOD, 1)` đo trên Bun 1.4.3 `WINDOWS_LOCAL` hết ~288,9 ms).
- Cổng kiểm đạt tại `3ac12db`: `bun run check` pass (typecheck, eslint, 436 unit test + `p9-life-performance`, coverage ratchet đạt, 50 pipeline test, `vite build`, PWA manifest, `check:bundle` shell gzip `123.515 / 250.000 B` — lưu ý chunk `demoScene` ~1,42 MB / 243,68 KB gzip tải riêng không nằm trong giới hạn shell); `check:secrets` sạch (188 commits tại `3ac12db`, 191 commits tại `fff419e`).
- E2E Chromium (`WINDOWS_LOCAL`, SwiftShader, `REQUIRE_WEBGL2=1`) trên `3ac12db` mới chạy một phần và **CHƯA XANH ĐỦ CỔNG**:
  - Đạt: `fixed-home-render.spec.ts` (`40,6 s`, `colorBins: 90`, `nonBackground: 18827`), `fixed-home-scene.spec.ts` (`41,1 s`), và 4 test đầu của `fixed-home.spec.ts` (shell controls, time/weather/lang, legacy preview query disabled, WebGL fallback).
  - Đỏ: `fixed-home-recovery.spec.ts` (timeout 120 s tại bước click `"Thử lại 3D"` chờ `#scene-root` về `ready`) và `fixed-home.spec.ts:110` (`portrait and short-landscape` fail do `.h6-top-info` chồng lên `.dock`).
  - Chưa chạy trên nhánh này: 2 test cuối của `fixed-home.spec.ts`, `startup-gate.spec.ts`, toàn bộ suite còn lại của Chromium/Firefox/WebKit, và benchmark GPU vật lý trên scene 317 công trình.
- Tính đến 11/11/2026 (trước khi bàn giao toàn quyền cho đội Grok): bản đóng băng `audit/2026-11-11` trên `main` và site `nhacvl.lovable.app` chưa Publish/deploy; `AGENTS.md` §2 chưa sửa trong nhánh này (đội Grok được phép cập nhật trong PR riêng cho khớp ủy quyền mới).

`READY_FOR_FINAL_AUDIT` at the immutable application tag `audit/2026-11-11` (`e4a9b9b3b45680d56ba1415965ad85f3e9a0e1fa`). PR #22 reviewed head `f617ec988cd7bc319784a9a5f1ac04f6460e370e`; independent review `MERGE_OK`; PR CI `42919226343` and main CI `42920498616` passed 4/4. The tag is the frozen application snapshot. A separate docs-only receipt correction reconciles historical status entries without changing the application tag or runtime. Its final PR/head, exact-head CI, merge SHA and main CI belong in the separate receipt-tag annotation, created only after both CI gates pass. M0–M4 `DONE` (`M4: READY_TO_DEPLOY_NOT_DEPLOYED`); M5 `PARTIAL`; `REAL_WORLD_NOT_VERIFIED` remains. No deployment or Publish.

- Main trước khi merge PR công cụ bộ nhớ GPU cấp adapter là `ee2322f4abbb1711c0c6a082ddced5a8001c8ab7` (merge PR #18 `codex/m2-controls-attribution`, 09/11/2026 02:47:55Z; CI push `42552896266` 4/4, WebKit H6 48.485 ms, baseline `de71732` cùng run 58.800 ms, −17,54 %). Trước đó: PR #17 `9f0639e` (CI push `42541032040` 4/4), PR #16 `dab9d3b` (CI push `42530523502` 4/4), PR #15 `53fa7e5` (CI push `41420119958` 4/4), PR #14 `69543c2`, PR #13 `a76daab`, PR #12 `5e6aec5` (biên nhận chỉ docs của PR #11), PR #11 `beacd9b48b429db0e22530777e7d335d74369c7d` (CI push `41263307199` 4/4), PR #8 `cf3cb26` (M0 DONE, CI push `40717187350` 4/4). CI push main `41383947465` ở `69543c2` trước đó 3/4: WebKit fail bài H6 20 vòng vì process mạng WebKit crash; lỗi có từ trước PR #14 và chưa sửa, main xanh không được coi là đã sửa. Sau khi merge PR `codex/m2-gpu-adapter` và CI push `main` đạt 4/4, `main` đóng băng và gắn tag `audit/2026-11-09` trên full SHA merge commit cuối để đạt vạch đích `READY_FOR_FINAL_AUDIT` (§7).
- PR #8, #11–#18 đã merge; PR #9/#10 (draft) được GitHub tự đánh dấu MERGED lúc 01/11/2026 01:59:22Z vì head đã nằm trong `beacd9b`. PR cuối trước đóng băng: `codex/m2-gpu-adapter` (công cụ bộ nhớ GPU cấp adapter cho Firefox + chốt gói audit cuối §7–§8).
- Trạng thái các milestone theo vạch đích §7 và quyết định T18 ở [DECISIONS.md](DECISIONS.md): **M0 `DONE`**, **M1 `DONE`**, **M2 `DONE`**, **M3 `DONE`**, **M4 `DONE` (`READY_TO_DEPLOY_NOT_DEPLOYED`)**, **M5 `PARTIAL` có lý do hợp lệ** (M5.1 và M5.2 xong phần mềm với 50 pipeline test; dữ liệu khu thật mặc định "Không", `REAL_WORLD_NOT_VERIFIED`). Mọi giới hạn mức hạng mục vẫn giữ nhãn trung thực: H6 WebKit CI `MET` ở mọi `main` nhưng độ ổn định mạng WebKit quản lý theo Q2 (bảng đếm dồn ở [BACKLOG.md](BACKLOG.md)); P8/P9 lần đo 1 `MET` trên GPU NVIDIA (chưa chứng nhận toàn vòng đời P8, không đo mẫu âm thanh vật lý đầu tiên); trên NVIDIA: FPS Chrome/Edge/Firefox `MET`, soak `+1,28 %` `MET` (Intel UHD `+22,16 %` `NOT_MET`), bộ nhớ GPU Chrome/Edge `MET` (cận trên adapter Chrome 157,52 MB), Firefox `NOT_VERIFIED` (cận trên adapter `361.734.144` B / `nvidia-smi` `+344` MiB, thay cho counter per-process hỏng 22,94–23,17 GB); Lighthouse Accessibility 100, Performance desktop NVIDIA 97 `MET`, mobile NVIDIA 50–56 `NOT_MET`, Intel UHD 26/60 `NOT_MET`; 4G cold/warm `MET` local (`252f5e7`); ObjectURL `NOT_EXERCISED`; Android/iPhone/Safari thật `NOT_VERIFIED`.
- Không Publish/deploy, không đăng nhập cloud, không nạp height tile khu thật. `REAL_WORLD_NOT_VERIFIED` giữ nguyên cho hiện trạng/ranh lô/cao độ.

## 10/11/2026 — Phục hồi E2E theo hợp đồng fixed-home (T19)

- Giữ startup shader gate, WebGL context loss/retry, SPA teardown, accessibility, responsive UI và benchmark cycle; thay assertion hash/tab/preset cũ bằng contract controls hiện hành. Bổ sung pixel evidence từ screenshot canvas và geometry/resource stability qua nhiều lần Plan/Diorama. Chromium CDP retention vẫn là một test riêng và chỉ chạy được trên Chromium.
- Retired, không tính là skip/pass: E2E chỉ dành cho package upload/export/editor/roundtrip, real-street, festival, audio/POV, memories/storage/tour/postcard. Mapping retained/retired nằm ở `docs/DECISIONS.md` T19 và `docs/REUSE_PLAYBOOK.md`.
- Sau review độc lập vòng 1: khôi phục link “Giới thiệu” trong `TopActions.tsx` và chuyển toàn bộ test điều hướng (`navigation-retention.spec.ts`, `cycle-budget.spec.ts`, `fixed-home.spec.ts`) sang click link UI thật thay cho `history.pushState`; mở rộng `accessibility.spec.ts` quét axe thêm `VI Plan controls` và trạng thái preset Tối/Mưa VI/EN, qua đó bắt và sửa lỗi tương phản trung gian trên WebKit (`transition: none !important` dưới `prefers-reduced-motion: reduce` + bỏ lớp màu chồng ở `Dock.tsx`).
- Kết quả E2E cuối, local Windows + Bun 1.4.3, `CI=1 REQUIRE_WEBGL2=1`: Chromium 19/19 pass; Firefox 18 pass/1 Chromium-CDP-only skip; WebKit 18 pass/1 Chromium-CDP-only skip. Pixel evidence (color bins/chromatic samples): Chromium 152/24.825 at 1280×800, Firefox 141/24.840 at 1280×800, WebKit 188/98.651 at 2560×1600. This proves browser-rendered nonblank WebGL2 output, not physical-GPU performance.
- `bun run check`: 428 unit, coverage ratchet, 50 pipeline, typecheck/lint/build/bundle pass; 159,986/250,000 gzip bytes. Production PWA 5/5; private Workerd 4 checks; Gitleaks 178 commits, no leaks.
- WebKit view-cycle benchmark: 18,190 ms against same-runner baseline `ba0c67a` at 22,013 ms (−17.37%), below the 70,000 ms and +10% limits. Scope is 20 Plan/Diorama view changes plus one real link-driven About/home remount; historical package/capture cycle is retired and not directly comparable.
- Đo GPU vật lý (`T20`, commit code sạch `75235e0f11824c0260f4f792a76ead49fe173fb0`, `harnessTreeClean: true`, Chrome `157.0.8103.38` headed, `NVIDIA GeForce GTX 1660 Ti`, driver `32.0.16.1074`, `1440×900`, `dpr: 1`): cả 4 kịch bản × 600 bước (`sunny-paused-plain/details`, `storm-active-plain/details`) đều **`MET`** — `fps.p50 = 141,68–143,99` (≥ 55), `frameMs.max = 9,50–16,90 ms` (≤ 50 ms), `drawCalls = 103–107` (≤ 200), `triangles = 7.300–16.264` (≤ 800.000), `adapterUpperBoundBytes = 177.893.376 B` (~169,65 MiB ≤ 350 MB, `midBudgetStatus: MET`). Raw và hash: [fixed-home-gpu-2026-11-10](assets/qa/codex/m4/fixed-home-gpu-2026-11-10/README.md).

## 28/10/2026 — M0 hoàn tất

### Phạm vi và quyền

Đã đọc file bàn giao do chủ dự án cung cấp rồi `AGENTS.md`. Bàn giao thay phân vai/quy trình cũ, quy tắc cứng giữ nguyên. Chủ dự án uỷ quyền PR và merge commit sau các cổng §5.2; Notion AI chỉ audit cuối khi được yêu cầu. Không dùng quyền admin hiện có để thay cài đặt; không tạo token hoặc mở dữ liệu riêng.

### Bằng chứng thu mới bởi Codex

| Kiểm tra                   | Kết quả                                    | Nguồn                                    |
| -------------------------- | ------------------------------------------ | ---------------------------------------- |
| Remote main                | `de7173261a8a3928685555252c2b479f76a713fe` | Git/GitHub đọc trực tiếp                 |
| PR mở khi bắt đầu          | 0                                          | GitHub CLI                               |
| GPU được Windows nhận diện | Intel(R) UHD Graphics                      | Win32_VideoController                    |
| Driver                     | `32.0.101.7082`                            | Win32_VideoController                    |
| Chrome đã cài              | `152.0.7977.76`                            | File version                             |
| Edge đã cài                | `156.0.4314.42`                            | File version                             |
| Bun riêng của dự án        | `1.4.3 (c6da4a4d3)`                        | Binary chính thức và checksum            |
| Renderer WebGL/DPR         | Intel UHD / ANGLE D3D11, DPR native = 1    | Raw GPU M0; không suy từ tên GPU Windows |

Baseline CI cũ được đọc lại tại run [39968559993](https://github.com/sovergarden-dev/home-3d/actions/runs/39968559993): quality và ba job E2E success. Log có 362 unit pass, 39 pipeline pass, Chromium 77 pass, WebKit 77 pass, Firefox 48 pass và 29 skip. Đây là CI Linux tại baseline, không thay kết quả Windows mới. Những số H6/P10/SwiftShader trong bàn giao là evidence lịch sử, chưa phải số đo Codex.

### Quyết định môi trường

Dùng toolchain Bun cục bộ riêng cho Home 3D, không nâng Bun toàn máy để tránh ảnh hưởng dự án khác. Không thay Defender, quyền truy cập, nguồn điện hay Windows Update. Tên GPU/driver/trình duyệt được phép vào evidence; đường dẫn tuyệt đối, tên máy/user và profile trình duyệt không vào artifact public. Dùng profile trình duyệt kiểm thử riêng và chỉ fixture tổng hợp.

### PR và cổng

Lịch sử mở PR #8 (trạng thái tại lượt đầu): `docs: Codex takeover`, published head đầu `66514aec92a0d432094f916a562d16db4830a5a4`, CI PR run `40687608932` đã 4/4 success. Chưa merge. Sửa chữa sau self-review và evidence mới chưa nằm trong head đó; phải có CI mới đúng head cuối.

Receipt cuối PR #8: head `aee3b1e2354091d9653afb1413bc2b805094b207`, CI PR [40712548192](https://github.com/sovergarden-dev/home-3d/actions/runs/40712548192) 4/4 success. Self-review vòng 2 độc lập không còn finding; gitleaks ba commit sạch. Build/smoke ứng viên đúng head đạt. Merge commit `cf3cb262dfa7b69a881bef63c0d9a89dd32668fb`, CI push [40717187350](https://github.com/sovergarden-dev/home-3d/actions/runs/40717187350) 4/4 success. Main CI: 362 unit, 39 pipeline; Chromium 77/0/0, Firefox 48/0/29, WebKit 77/0/0; H6 Chromium 51,5 giây, WebKit 56,7 giây. Không đổi nhãn skip thành pass. Nhánh M0 remote đã xoá sau ancestor check.

### Những lượt chưa đạt — giữ lại, không trộn vào kết quả xanh

- Lượt check đầu quét nhầm sáu lỗi format trong JavaScript của Chromium tải về nằm dưới checkout. Đã chuyển công cụ ra ngoài, không tắt lint hay thêm ignore vào cấu hình dự án.
- Baseline check kế tiếp: typecheck đạt, lint 0 lỗi/7 cảnh báo, 361 unit pass/1 fail. Test P9 200 tác nhân cho p50 0,284 ms, p95 5,6094 ms, vượt trần 4 ms. Lúc này có khởi động Vite cho E2E song song; chưa kết luận nguyên nhân. Lượt chỉ riêng file P9 sau đó đạt 6/6. Gate toàn bộ đang chạy lại khi không có tác vụ kiểm khác cạnh tranh CPU.
- E2E lần đầu chưa chạy được case nào: dev server không sẵn sàng trong 60 giây. Sau đó khởi động riêng, Vite báo ready trong 5.784 ms. Giữ timeout/test/guard, chưa gọi E2E PASS.
- Gitleaks 8.30.1 tải chính thức/checksum khớp. Sáu kết quả ban đầu đều được đối chiếu đúng commit/dòng: ID fixture công khai, không phải credential. Sau allowlist exact theo DECISIONS, quét 81 commit không có leak. Raw redacted giữ cục bộ; summary public không chứa đường dẫn máy.
- Control âm cho allowlist: cùng ID fixture qua stdin (không khớp hai path) vẫn bị bắt, exit 1. Ngoại lệ không tắt rule hoặc áp cho toàn bộ repo.
- Lượt check toàn bộ tiếp theo gặp nhiều timeout và worker termination timeout; CPU hệ thống đo được 100%, RAM còn khoảng 5,7 GiB. Không đóng ứng dụng khác. Vitest hiện cài có `VITEST_MAX_WORKERS`; đang thực hiện lượt full gate cuối với một worker, không đổi test, timeout hoặc ngưỡng. Các lượt đỏ/không hoàn thành giữ nhãn riêng, không cộng vào pass.
- Lượt một fork worker đã kết thúc: 307 pass, 2 fail, bảy lỗi worker, chỉ 51/58 file chạy; 1088,54 giây. P9 p50 0,357 ms, p95 6,477 ms. Đây là FAIL/incomplete, không phải 362 case đã được kiểm. Đang thử runner thread Windows theo DECISIONS; chưa có kết quả xanh của ứng viên mới.
- Ứng viên runner thread Windows đã chạy `bun run check` exit 0: 58 file/362 unit pass, 39 pipeline pass, typecheck/build đạt, lint 0 lỗi/7 cảnh báo. Giữ nguyên assertion/ngưỡng; fingerprint các file liên quan ở `docs/assets/qa/codex/m0/windows-check.json`. Đây là gate ứng viên mới, không đổi nhãn các lượt baseline fork đã đỏ.
- Chromium Windows baseline đầy đủ: 61 pass, 16 fail, 0 skip, 1079,338 giây. H6 timeout 90 giây; phần lớn các lỗi P8 còn lại không thấy `#scene-root` trong 5 giây. Snapshot chụp sau lỗi có giao diện đã mount, nên chưa kết luận chức năng thời tiết hỏng. Raw JSON được giữ; từ Firefox đã thêm sao chép artifact hoàn tất trước khi project kế tiếp dọn output mặc định.
- Firefox Windows baseline: 68 pass, 9 fail, 0 skip, 1283,827 giây. H6 timeout; tám lỗi còn lại ở chờ giao diện client ban đầu trong 5 giây. WebKit đang chạy. Không thay skip hoặc assertion để đạt số giống Linux.
- WebKit Windows baseline: 66 pass, 11 fail, 0 skip, 1174,125 giây. Ngoài H6/tải giao diện, môi trường này thiếu `OfflineAudioContext` và một ca bộ đếm audio chưa đạt. Không gọi Playwright WebKit là native Safari. Toàn bộ raw JSON đã khử đường dẫn workspace, giữ riêng từng browser trong evidence; 60 artifact hoàn tất của các lượt sau được sao chép cục bộ.

### GPU và build đã đo trực tiếp

Checkout baseline riêng, detached tại `de7173261a8a3928685555252c2b479f76a713fe`; source module phục vụ đã kiểm thuộc checkout baseline. Build Windows và production smoke đạt, SHA trong build đúng baseline; không deploy. Raw: `docs/assets/qa/codex/m0/`.

Chrome headed 152.0.7977.76 xác nhận ANGLE Intel UHD Graphics Direct3D11, driver 32.0.101.7082, 1440×900. DPR gốc bằng 1. Mỗi nhóm latency có 15 add và 15 delete: DPR 1 p50 135,1/116,7 ms, native 141,7/138,6 ms; chưa đủ số mẫu M1 và chưa đạt dưới 100 ms. H6 có một lượt 20 vòng pass trong 44,351 giây, 0 fail/skip; giữ riêng lượt setup lỗi và lượt timeout 90 giây. Không suy GPU memory hoặc kiểm thiết bị thật khác từ các số này.

Self-review độc lập vòng 1 tìm hai P2: summarizer hard-code môi trường và harness gán HEAD của launcher cho server. Đã sửa producer/consumer, nguồn SHA lấy từ UI server và kiểm với SHA yêu cầu; metadata regression probes 3/3 đạt, giữ outlier và từ chối trộn môi trường. Chưa thay bằng review vòng cuối của ứng viên.

### Neo Git đã hoàn tất

Tag object `b5b9b602bbabc58f0820cf4ce464981946a2605d` đã push; peeled commit đúng `de7173261a8a3928685555252c2b479f76a713fe`. Trước xoá remote P10 đã kiểm SHA đúng `a5d9011d404f531f2ebe28efb18d40f2ab0040b9` và ancestor của origin/main; remote sau xoá chỉ còn main. SHA này có thể dùng tạo lại nhánh nếu chủ dự án cần, không cần viết lại lịch sử. Tag không kích hoạt workflow mới theo cấu hình hiện hành; CI baseline push main vẫn 4/4 success tại run 39968559993.

## 28/10/2026 — M1 đang thực hiện

K3 checkpoint `c2c7116`; đã merge main M0 vào nhánh, không rebase. Chú thích đo TextMetrics thật, gap 0,6 lần line-height nhỏ hơn; vùng ảnh/độ phân giải không đổi. Unit media 18/18 đạt. Test renderer thật trên baseline bắt lỗi gap −29 px ở 4K (yêu cầu ≥44,30772 px). Bản sửa: 18 case Chromium, 18 Firefox, 18 WebKit đạt ở 3840/2048/1920 × VI/EN × tên trống/40 ký tự/có dấu. WebKit ban đầu không import được module chưa tải trên trang Giới thiệu; fallback import của harness đã dùng URL tuyệt đối, giữ nguyên phép đo/assertion. Một lượt chạy lại không hợp lệ do lệnh sửa chưa thực thi được giữ riêng, không tính vào pass. K3 còn ảnh trực quan và kiểm màu R1; chưa DONE. K1/K2 chưa sửa runtime.

### M1 — Tiến độ đo K1 ngày 29/10/2026

Runtime K1/K2/K3 đã checkpoint tại `1331034d85b4ece080eeedcbb20b11c5814733cb`; trước = `de7173261a8a3928685555252c2b479f76a713fe`. Phép đo thử xác nhận GPU fence/DOM và SHA. Ma trận đầu dừng vì viewport 960×600 tạo tier mid 120 pin, không đúng condition 300; raw timeout giữ ở `latency-real`. Harness đã sửa bằng khởi tạo high tier rồi resize trước warm-up, kiểm `data-memory-pins`; ca zero↔one thử đã pass.

Ma trận sửa `latency-real-verified` đang chạy. Active-300 đã đủ 60+60 mỗi source: trước add/delete p50 169,45/165,10 ms; sau 102,10/99,95 ms. Vì add chưa dưới 100 ms, chưa chốt H_MET. DOM median sau ở ca active là 39,5 ms so với 23,6 ms ca tĩnh; mutation CPU khoảng 1,1 ms. Chưa sửa source trong khi đo. Đang chuẩn bị ứng viên cuối để thu hẹp subscription của HUD, journal và postcard về dữ liệu thực dùng, giữ quota/validator/persistence; chỉ áp dụng sau khi ma trận hiện tại hoàn tất.

M2 mới chuẩn bị ở worktree riêng: build identity, README/LF, CI/bundle/coverage scripts, lint, recovery và sheet tests. Chưa cài coverage provider, chưa đo baseline coverage, chưa chạy check/E2E; không tính DONE hoặc merge.

Ứng viên cuối K1/UI tại `0265a53b9e8b571b18fd19ad496e0c9ccdad181d`: check Windows đạt 370/370 unit (59 file), 39/39 pipeline, typecheck/build, lint 0 lỗi/7 cảnh báo cũ; frozen install không đổi dependency. Chín browser smoke (mỗi Chromium/Firefox/WebKit ba ca import/reprocess/public export, guest privacy, postcard 4K/2K/cancel) đạt 9/0/0. Có một lỗi typecheck tạm do thiếu selector ready của postcard, đã sửa giữ guard rồi chạy lại toàn check; không dùng lượt đỏ làm bằng chứng xanh. Ma trận GPU thật cuối bắt đầu sau khi mọi install/check khác đã dừng.

K1 matrix cuối hoàn tất `H_MET_REAL_GPU`; raw ở `docs/assets/qa/codex/m1/latency-real-final`, nguồn `0265a53b9e8b571b18fd19ad496e0c9ccdad181d`. Active add/delete p50 86,50/84,75 ms; p95 103,30/98,80 ms. Static p50 66,25/51,30 ms. Toàn bộ 48 batch complete, 60+60 mỗi condition/source. Giữ hai lượt trước riêng, không chọn bỏ mẫu chậm. SwiftShader chưa kết luận: ba raw batch đầu có fence timeout/censored; dừng để tách tải scan, chưa dùng làm nhãn nghiệm thu.

Privacy trước draft PR: source gitleaks 5 commit sạch, evidence dir sạch, kiểm cả trace giải nén không còn đường dẫn máy/loopback/HMR query token, tất cả file <1 MB. Hai URL WebSocket Vite tạm trước đó đã được che; kiểm event counts và ts/dur/tts/tdur không đổi, hash gzip cập nhật. Không có dữ liệu thật. M1 vẫn PARTIAL; đang chuẩn bị draft PR để CI kiểm độc lập trong lúc hoàn tất QA cục bộ, không bật auto-merge.

### Draft PR #9 đã mở

[PR #9](https://github.com/sovergarden-dev/home-3d/pull/9) `perf(memories): improve 300-pin latency, picking and postcard captions`, head ban đầu `797512f9a3979af1034720c1d13a48dbe978bb36`. Runtime đo/check tại `0265a53…`; commit sau chỉ docs/evidence và scrub URL WebSocket của profiler. Scan toàn diff sáu commit sạch; scan riêng 68,93 MB trace giải nén sạch. Branch chứa main M0, không behind. PR đang draft, không auto-merge. CI và self-review độc lập đang chạy; chưa có merge SHA. Tiếp tục K2 Firefox/WebKit, software diagnostic, gallery/R1, H6 và soak/full regression.

K2 bổ sung tại source runtime 0265a53: Firefox/WebKit 28/28 đạt (mỗi browser 12 ca pixel theo 3 viewport × 2 mode × gần/xa và 2 ca hit/overlap). Ghép Chromium trước đó thành đủ ba browser; chưa thay cho ảnh manual. Color R1 GPU thật ở 2K đạt: độ sáng chênh 4,38%, từng kênh RGB 2,47/3,72/7,50%, dưới trần 15%; không page error. Ảnh/bảng raw ở color-real.

CI draft head `797512f9a3979af1034720c1d13a48dbe978bb36`, run [40750407968](https://github.com/sovergarden-dev/home-3d/actions/runs/40750407968): cả bốn job success. Self-review CLI phiên độc lập không thấy actionable finding và xác nhận nhãn K1 phù hợp harness/raw; không gọi đây là quyền merge khi QA còn thiếu.

H6 GPU thật 20 vòng tại source 0265a53 đạt 46,820 s, so với baseline Windows 44,351 s là +5,57%, trong trần +10%; driver được đọc lại vẫn 32.0.101.7082. Lượt chọn nhầm regex trước đó chạy 0 test, NOT_MEASURED, không phải pass hoặc hồi quy app.

SwiftShader retry riêng ở static-300 (1 add/1 delete mỗi source) hoàn tất được fence, chứng tỏ không phải API fence luôn không dùng được. Đây vẫn là diagnostic thiếu mẫu. Bắt đầu ma trận cuối đủ condition/batch sau khi toàn bộ scan, reviewer và browser QA khác đã kết thúc; giữ nguyên threshold và protocol.

Đọc log chi tiết CI draft: Chromium 109 pass, Firefox 66 pass/43 skip, WebKit 109 pass. Tuy nhiên H6 WebKit hiển thị 1,4 phút, vượt cổng riêng <70 s dù job xanh; M1 chưa đủ merge. Chromium H6 52,4 s (M0 main 51,5 s). Cần phân biệt CI test success với budget success; đang so log baseline và đường render pin rỗng trước khi quyết định sửa/đo lại. Không rerun cùng head, không nới timeout 90 s.

Soak GPU thật hoàn tất 600.024 ms, 11 vòng: không page error, URL/bitmap/IDB/audio context đang mở đều 0 ở mọi mẫu; RAF luôn 1, world luôn 1, geometry 42 và texture 3 ổn định, render target tạm 0. Heap sau yêu cầu GC từ 70.954.468 xuống 56.983.130 byte (−19,69%); đây không phải số đo GPU memory. `soak-real/summary.json` PASS cho cổng M1 10 phút/10 vòng. Lease giữ máy thức chỉ tồn tại trong tiến trình QA và đã được khôi phục trong finally.

Head `b1d9bb18e8d7355eec3ca70540f6ff9399846860` bổ sung cổng H6 WebKit, attachment số đo bbox và tuỳ chọn ảnh ghim với tab Thời gian. Không thay runtime app. Full check Windows lặp lại đã PASS; toàn bộ 327 ca E2E Windows bắt đầu chạy tuần tự, artifact nằm riêng để tránh bị lượt sau xoá. Đã xem gallery 12 góc ghim (3 viewport × 2 mode × gần/xa) và outline trắng của ghim active; overlay cũ vẫn có thể che một phần scene khi zoom gần, độ chật landscape dành cho M2.

CI head b1d9bb, run 40765218170: unit/pipeline và cả ba browser đều không có assertion fail (Chromium/WebKit 109 pass, Firefox 66 pass/43 skip), nhưng reporter mới chặn WebKit ở H6 88.745 ms ≥70.000 ms; job WebKit failure đúng thiết kế. Chromium H6 33.462 ms. Đây là lần budget WebKit không đạt thứ hai; không merge, không rerun cùng head. Cần so baseline/candidate trên cùng runner và kiểm việc compile/render lớp ghim rỗng trong H6 trước vòng sửa có đo tiếp theo.

Probe shader rỗng: trước sửa WebKit 4 shader pin ở mỗi remount dù 0 ghim; sau tháo mesh rỗng khỏi group, cả Chromium/Firefox/WebKit đều 0, test PASS 3/3. Unit pin layer tăng thành 9/9, typecheck PASS. H6 CI vòng tiếp theo sẽ có baseline de71732 trong cùng worker/browser (warm demo rồi unchanged H6), cache Vite riêng, receipt không chứa đường dẫn máy; candidate vẫn phải <70 s và không quá +10% baseline. Probe logic reporter 9 boundary/skip/missing/comparison cases đạt; số thời gian trong các probe này là fixture unit, không là benchmark. Runtime mới đang full-check; chưa gán H_MET của source 0265a53 cho code mới.

Sau sửa mesh rỗng, full check Windows đạt 371 unit/59 file, 39 pipeline, typecheck/build; lint vẫn 7 cảnh báo cũ. Helper baseline CI đã được chạy thật cục bộ ở port riêng: warm demo pass, baseline de71732 H6 WebKit timed out ở 92.844 ms gồm teardown; helper giữ đúng trạng thái timedOut, không gọi pass, và tự đóng đúng server của nó. Đây là giới hạn Windows WebKit đã có ở M0, không thay kết quả CI. Đang chạy candidate WebKit với cùng hai test/warm-up để quan sát delta; cổng CI vẫn cần kết quả trên runner CI.

WebKit Windows đối chiếu: warm demo đạt ở cả hai; cả baseline và candidate H6 đều timed out, vì vậy delta NOT_VERIFIED_CENSORED, không lấy 92,844 s làm baseline pass. Source check 371/39 và shader 4→0 đã đạt; source scan hai commit mới sạch. Đã push 59f6d6881261a542e1f1b52b4d0d2d6e86f4834a cho vòng CI budget thứ ba, kèm baseline cùng runner. Self-review độc lập phần delta đang chạy; PR vẫn draft.

Self-review phần delta tìm một P1 ở harness baseline: Vite CI có ANSI quanh port nên match URL liên tục có thể không báo ready. Đã sửa bằng marker ASCII riêng sau listen, kiểm port thực của HTTP server, vẫn đối chiếu SHA endpoint. Probe ANSI/chunk split/wrong port đạt; không đổi runtime app hay ngưỡng. Đây là sửa lỗi công cụ, không phải rerun cùng head để chọn kết quả nhanh; cần commit mới và CI xác minh. Reviewer không thấy defect mới ở detach/re-attach pin hoặc zero-frame witness.

Run 40774796288 tại59f6: H6 WebKit 67.841 ms, ngưỡng tuyệt đối <70 s MET; Chromium52.429ms. Chromium/WebKit110pass, Firefox66pass/44skip,371unit/39pipelinepass. JobWebKit đỏ vì baselineDIAGNOSTIC_FAILED do P1ANSI, không phải test chức năng hoặc ngưỡng70. Sửa handshake marker là vòng sửa công cụ; runtime/threshold/cycle giữ nguyên. Không tính việc sửa harness là tối ưu lặp lại app hay ghi baseline pass khi chưa đo.

Requalification runtime59f6 hoàn tất đủ48batch/4condition/60add+60delete mỗi nguồn, không censored: H_MET_REAL_GPU cho300ghim. Active300 p50add/delete86,90/85,90ms, p95 104,90/100,70ms; static30067,90/67,55ms. Diagnostic0↔1ghim103,55/101,85ms làNOT_MET theo mốc100, không gọi tất cả thao tác đều đạt. Không lọc mẫu chậm. Source59f6 được giữ tách khỏi các receipt0265cũ. H6native vàsoak10phút ở59f6 đang requalify; camera/hit/capture pixel tests đã có ởCI110case.

Smoke production đầu ở cuối QA đã chặn đúng SHA: build59f6 nhưng Git HEADddc3246 do commit công cụ. Không tính pass, không sửa assertion; giữ screenshot vàreceipt FAILED_SOURCE_IDENTITY_CHECK rồi build lại đúngHEAD. So sánh frame snapshot stationary-camera/active-life trongmatrix59f6 giữ41drawcall, triangles9028→4842; medianp50snapshot17,10→17,15ms (+0,29%, dưới10%). Đây là snapshot rolling củaengine, không phảiGPUexecutiontime.

### Tổng kết QA M1 trước merge

- Runtime cuối: `59f6d6881261a542e1f1b52b4d0d2d6e86f4834a`; commit công cụ đã xanh CI: `ddc3246b38fea900c3e9413d146061fbaa2a7861`, run `40777137757`. Không thay các giá trị này bằng SHA của commit receipt.
- Full Windows check: 371 unit / 59 file và 39 pipeline PASS. Related lifecycle: 12/12 ở ba browser PASS, gồm shader rỗng, actual pixels/no rebuild, journal VI/EN/privacy và flight/pause/hidden/reduced-motion. Production build đúng ddc3246 rồi smoke PASS; không ngoài host, không lỗi hydration/shader, SSR/build không chứa sentinel.
- K1 GPU thật đủ matrix: 300 ghim active p50 86,90/85,90 ms; K2 renderer pixel/hit/overlap và K3 bbox/ảnh/R1 đã kiểm. H6 native 41,481 giây; CI WebKit cùng runner 58,262→57,605 giây. Soak runtime cuối 600,002 giây / 11 vòng, tài nguyên ổn định, heap giảm 20,81%; heap không phải GPU memory.
- Self-review độc lập đã đóng P1 readiness; source scan sạch. Còn quét artifact/commit receipt cuối và CI đúng head đó trước merge; PR vẫn draft. Chi tiết và giới hạn ở P10_1_RUNBOOK và evidence README.

## 29/10/2026 — M2 chuẩn bị, chưa mở PR

`PARTIAL`: worktree riêng từ main M0, chưa merge thay M1. Typecheck đã PASS sau sửa build identity, lint helpers, context recovery và sheet. Coverage provider 4.1.11 cùng chín version bắc cầu được resolve bằng Bun 1.4.3, giữ guard 24h; frozen install scripts-disabled đạt, chưa chạy coverage/check/E2E. Đã kiểm metadata và tarball đủ integrity của mười package mới: không binary native hoặc preinstall/install/postinstall. `parser.exe` trong nested node_modules là shim Windows do Bun tạo cho Babel parser JS có sẵn, không có trong npm tarball magicast. Chi tiết/giấy phép trong ATTRIBUTION và `dependency-review.json`.

Còn phải làm: đo baseline coverage rồi ratchet, xác minh bundle manifest/budget, lint 0, check/E2E recovery/sheet, P8/P9 GPU/landscape/context warnings, quét riêng tư và review/PR/CI. Không coi typecheck là hoàn tất các cổng. Tám JSON M0 CRLF sẽ renormalize trong commit riêng giữ nguyên giá trị.

### M2 sơ bộ và cập nhật cổng M1

Kiểm Windows sơ bộ M2: 365 ca semantic với V8 coverage đạt, sau đó ca CPU giữ nguyên 600 frame/4 ms không instrumentation đạt; typecheck và lint không lỗi/cảnh báo. Vỏ sơ bộ 221.427 byte gzip. Cổng head tích hợp cuối NOT_VERIFIED. PR #9 CI `40781481203` đỏ ở H6 WebKit 87.777 ms (baseline cùng runner 88.233 ms); PR vẫn draft, chưa merge.

## 29/10/2026 — M2 trước PR tích hợp

Checkpoint a68da1c chuẩn bị reliability/quality, merge M1 bằng 0b56c49, tối ưu audio/đọc tác nhân 1da524d, LF riêng 487156d, sửa review 6cce959, tăng assertion lost capture ff55065. Không rebase/amend/squash. Main vẫn cf3cb262dfa7b69a881bef63c0d9a89dd32668fb; branch không behind main.

Full check tại6cce959 đạt 377 unit semantic có coverage + ca CPU nguyên600frame/4ms,39pipeline,typecheck/lint/build,bundle222305gzip. NativeH6 cùng harnessChrome/Intel/DPR1/no-preference: de71732 43434ms→6cce959 41839ms (−3,67%). C/F22case liên quan đạt; layout9/9 ba browser vàlost-capturetrướcmouseup6/6 đạt. WindowsWebKit audio thực không cóAPI, giữfail/NOT_VERIFIED_UNSUPPORTED; không đổi skipguard.

P8/P9raw487 giữ mọi mẫu: P8 420actionsmax78,4ms, continuous717intervalmax44,5ms; P9cold-contextp5077,10,p9592,10,max124,20;warmp5061,55,p9576,80,max108. P9NOT_MET cho mọi mẫu<100; không đo firstaudible. Reviewer riêng xác nhận protocol/hash, tìm2P2đãsửa/đóng và1P3assertionđãtăngcường/kiểm6browsercase. Không gọi CI/mergeDONE khi chưa có run đúngheadcuối.

Chuẩn bị M3 phát hiện prerender opt-in qua wrapper làm mất Wrangler output config; chuyển hậu xử lý sang chính fetch export đã build, config phục hồi và shell/hash được sinh thật. PWA ba ca production local đã đạt ở bước chuẩn bị, cần kiểm sau tích hợp. M4 17 unit JWT và dry-run thật Wrangler4.151.3 đạt, chưa deploy; runtime Workerd còn cần kiểm. M5 47pipelinecases synthetic đạt, gồm GeoTIFFWGS/UTM và canonical+G1; phần renderer/hiệu năng cuối chưa nghiệm thu. Đây là tiến độ, không phải milestoneDONE.

Review cuối ở ff550657 xác nhận không còn actionable finding. Assertion lost capture nay chờ sự kiện native và kiểm height trước mouseup, đã chạy6/6 ởC/F/W. Evidence M2 gồm34file, max168124byte trước receipt cuối; gitleaksdir515340byte sạch, path/token scan sạch. H6raw đã khử path/loopback. Đang commitreceipt để mở PR, chưa gọi CI4/mergepass.

### CI PR #10 vòng đầu

Run40800634965 ởhead5f59f0e: qualityvàWebKit đạt, Firefox68pass/46skip/1fail ởfocus sau pointercancel trongportrait. Geometry đãkhôi phục; phép kiểm gửi pointercancel tổng hợp rồi mouseup native đểdọn driver, bước sau cóthểfocus phần tử đangnằm dưới con trỏ sau khisheetđổiheight. Giữ assertionfocus nhưng kiểmngaysau cancel trước bướcdriver cleanup; dùngpointerIDthực cho mọicancel. Không thayruntime, timeout hoặcskipguard; đây làharnessfix cầnheadmớivàCIkiểm, khôngreruncùnghead.

ChromiumCI lượt40800634965 có114pass/1fail: HUDportrait-label tronglandscape dùngfontLinux xuốngthêm1dòng, chồngPOV12px (screenshot synthetic đãxem). Giữđủnội dung, đưagiờ/ngày thànhhai cột trongHUDlandscape đểgiảmchiềucao; giữnguyênzero-overlap assertion. WebKit115/115pass, H6baseline59970ms→55801ms (−6,95%), ngưỡng70s/+10%đạt. Đây làCIheadđầuM2, chưađủ4/4.

Headabed181đãfullchecklại:378unit/39pipeline/lint0, shell222303gzip;3layoutcasevà6cancelcaseC/F/Wđạt. Review độc lập phầnCI-fixkhôngcònactionablefinding, xácnhậntimingassertionfocusđúngsựkiệnchứkhôngnớiđiềukiện. Chuẩn bịheadreceiptmới choCI; khôngrerun5f59f0e.

## 29/10/2026 — PR #10 tích hợp M1/M2 đã mở

[PR #10](https://github.com/sovergarden-dev/home-3d/pull/10), head `5f59f0ee69fef323e3db202012a97796331b7859`, draft. Source thực thi đã check tại6cce959, test-only cuối ff550657 vàreceipt5f59f0e; reviewer độc lập không còn actionable finding. Gitleaks cuối17commits/4,26MB sạch; evidence/path/token/size sạch. Main chưa merge, CI đúngheadđangchạy. PR #9parked đượcgiữ lại vìheadcũkhôngđủcổng; không rerun hoặc nớiH6. M3 tíchhợp nhánhứngviên đểtiếptục việcđộc lập, không coilàmainđãđạt.

### Điều tra focus CI vònghai

Run40804608976 Firefoxvẫnfailtrướcmouseup, nên giảthuyếtcleanupkhônggiảithíchđủ. ProbeFirefoxWindowsépnoWebGL2 táihiện:ởfullsnap725px, pointerdownkhôngtớihandle vìcardfallbacknằmtrênnó; focusvềbodyvàheightkhôngđổikéo. ScreenshotCIxácnhậncardchehandle. Sheetexpandedđượcnângz-indextrênfallback/POV; testthêmcheckfocus/capturethậtvàheightphảithayđổitrướccancel, tránhnoopvẫngreen. GiữmọiassertionvàchưakếtluậnCIpass.

### M2 — Hồi quy nút thử lại ở landscape

CI vòng ba `40810779896` đã qua toàn bộ ca kéo bảng; Firefox còn lỗi mới ở nút Retry 3D sau chuỗi consent thời tiết EN landscape (69 pass, 46 skip, 1 fail). Bảng half cao 48dvh với z50 che nút ở mép trên; bản sửa trước đã nâng cả half và full dù probe chỉ chứng minh vấn đề full. Giới hạn z50 cho full; half giữ z20 để thẻ fallback vẫn thao tác được. Giữ nguyên test thời tiết/click thật và ca hủy kéo; không nới timeout hoặc assertion. Mục kéo bảng đã có bằng chứng đạt; hồi quy vừa phát hiện được kiểm riêng trước khi xin cổng CI ở head mới. Chưa merge hoặc đánh dấu M2 DONE.

## 29/10/2026 — Review tích hợp M3–M5

Phiên review độc lập `01a185af-1d0b-73e3-8903-d047f9e42cc0` đưa ra bốn P2 cụ thể: cache install lỗi đẩy mất cache đang dùng; enrichment bỏ qua ranh lô override; GeoTIFF tie-point không ở pixel zero; chi tiết dùng parent thay vì building parts. Đã sửa cả bốn và thêm test tương ứng. Pipeline 50/50 và detail unit 3/3 đạt. Check/PWA và lượt review xác nhận sửa vẫn pending; M3/M4/M5 giữ PARTIAL.

M2 head `88e0306` check cục bộ đạt 378 unit/39 pipeline, lint/type/build/bundle; run liên quan Windows giữ 17 pass/4 fail (đều 5 giây khởi tạo scene, không phải assertion tương tác). Không đổi timeout. Bản tự host font M3 sẽ được kiểm tích hợp lại; chưa dùng kết quả này để khẳng định mọi E2E Windows đạt.

### PR #10 được giữ parked

Đã cập nhật mô tả PR #10 với head `46b1fd87da630bcc8aa509de2e9bd8d449bf099a`, CI `40810779896`, hồi quy Retry 3D và H6 vượt 70 giây. Head local `88e0306` đã được review không còn finding và nằm trong bản tích hợp; chưa merge PR. Check tích hợp đạt 401 unit/50 pipeline, shell 224.355 byte gzip. PWA 5 production test tại `5e093ccc471464e9cd5d8bae86335b87afdae6be` đạt; review độc lập đóng tất cả phát hiện source, bao gồm rollback. Kiểm giao diện mở rộng còn lỗi nút collapsed private panel bị sheet che một phần ở landscape, đang sửa. Main chưa đóng băng.

### Gate UI/PWA sau sửa

Axe mở rộng 9/9 (1440×900, 390×844, 740×390 trên C/F/W) đạt, có cả keyboard đưa sheet về peek và nút private panel hiện lại. PWA production dùng gzip đạt 5/5 tại `a948321b72d9d95833ab2af7338c55e4dc24d05e`; shell 224.364 byte gzip. Review cuối chỉ thêm P3 cho QA transport bỏ qua gzip;q=0; đã sửa parser quality và kiểm 4 HTTP request thật, body hash khớp asset build trong mọi chế độ. Không có finding runtime còn mở; cổng CI/native/GPU cuối vẫn chưa đạt.

Probe thêm test thời tiết gốc trên build production: Chromium/Firefox đạt; WebKit fail mock request counter (0 thay vì 1). Trace thực ghi HTTP 200 từ host Open-Meteo trong lúc Service Worker điều khiển trang, chỉ với fixture/companion tổng hợp. [Playwright ghi rõ page.route không chặn được request do Service Worker xử lý](https://playwright.dev/docs/api/class-page#page-route). Giữ fail, không gọi đây là phép thử hoàn toàn mock hoặc chứng nhận Safari; không tiếp tục probe mạng này. Test weather dev trên WebKit ở lượt tích hợp đã đạt 4/4. Không có dữ liệu khu thật hoặc host mới trong app.

## 29/10/2026 — PR #11 tích hợp và CI đầu tiên

[PR #11](https://github.com/sovergarden-dev/home-3d/pull/11) đã mở draft ở `43a0edeb30c8f50ff3ae5f771dd87961cd98b505`; main vẫn `cf3cb262dfa7b69a881bef63c0d9a89dd32668fb`. CI `40817266052`: Chromium success; quality qua 401 unit/50 pipeline/build/bundle rồi lỗi gốc module ở probe Workerd; Firefox 70 pass/47 skip/3 fail do test cố focus nút sound disabled; WebKit 120 pass nhưng H6 89.097 ms >70.000 ms (baseline cùng runner 89.716 ms). Không rerun cùng head.

Đã sửa modulesRoot và xác minh Worker native đầy đủ trên Windows. Test a11y phân biệt nút có khả năng hoạt động và disabled, giữ kiểm focus hiện hữu khi ready, thêm forced fallback; lượt mới 12/12 Windows đạt. Review độc lập không còn finding cho hai sửa. Ngưỡng, timeout và guard H6 giữ nguyên.

Ma trận desktop GPU thật đã chạy đủ Chrome/Edge/Firefox, 4 cảnh ×600 bước/cảnh; raw và ảnh trong m3/desktop-development. Draw/tam giác đạt mid; FPS và một số khung >50 ms không đạt. Chrome WDDM peak244MB, Edge179MB; Firefox shared counter bất thường14,98GB trong khi committed378MB, không gọi đây là VRAM vật lý hoặc bằng chứng leak. Kiểm production ngắn 180 bước vẫn thấy storm p95>50ms; giữ nhãn diagnostic, không thay ma trận hoặc loại mẫu chậm. Chưa chạy soak30phút/Lighthouse/4G tại mục này.

Lighthouse13.5 production tại `a948321b72d9d95833ab2af7338c55e4dc24d05e`, gzip, headless Chrome152 IntelUHD: mobilePerformance26/Accessibility100; desktop60/100. Performance NOT_MET, accessibility đạt95. MobileTBT9.914,5ms, desktop936,5ms; không request ngoài. Audit chỉ ra42,3s ScriptEvaluation ở engine trong profile mobile, không có căn cứ đổ lỗi cho React UI là nguyên nhân chính. Giữ đầy đủ JSON gzip, không giảm tiêu chuẩn hoặc thay root bằng trang nhẹ để báo xanh.

Quét endpoint build xác nhận /.vite/manifest.json trả200 kèm đường dẫn build; đã chuyển manifest nội bộ sang server-only, check bundle vẫn đọc graph gốc. Test production mới yêu cầu URL nội bộ404, đang chạy. Không có dữ liệu khu thật và chưa Publish/deploy.

## 29/10/2026 — Tạm dừng theo chủ dự án để khởi động lại máy

Đã dừng phép đo Edge đang chạy và các server/browser QA cục bộ thuộc Home 3D. Mã ứng viên `4e5136f1cfdcd5e69a31af7a7455d5fa2f40c74a` đã push lên PR #11; main vẫn `cf3cb262dfa7b69a881bef63c0d9a89dd32668fb`, chưa merge/freeze/audit tag. CI `40836100757` chạy độc lập trên GitHub: quality success, ba browser còn đang chạy tại thời điểm tạm dừng. Không hủy/rerun CI.

Soak30phút đã hoàn tất và raw được lưu. Lượt Edge full matrix bị ngắt theo yêu cầu chủ dự án: giữ tất cả batch đã ghi, đánh dấu INTERRUPTED, không coi là ma trận hoàn chỉnh. Điểm tiếp tục cục bộ ghi đủ đường dẫn, log, giới hạn và việc còn lại; sau reboot phải xem kết quả CI cũ trước, không tự rerun cùng head. Chưa Publish/deploy hoặc mở dữ liệu khu thật.

## 30–31/10/2026 — Chuyển máy; Notion AI tạm tiếp quản

Codex đóng gói ZIP bàn giao ngày 30/10 để chuyển sang máy mạnh hơn; máy đó bận nên ngày 31/10 chủ dự án yêu cầu Notion AI tạm tiếp quản và làm tiếp từ PR #11, không làm lại M0. Môi trường: Linux sandbox 2 vCPU Xeon 2,5 GHz, 4 GiB RAM, không GPU. Phiên này không có quyền ghi GitHub (không token/gh), nên không push, không mở PR, không chạy CI; kết quả giao bằng git bundle. Không Publish/deploy, không đăng nhập cloud, không dữ liệu khu thật.

### Khôi phục và đọc lại trạng thái

Gói ZIP khớp manifest SHA-256 (1.064 tệp). Bundle khôi phục đúng `9b12c1d8b2581b3a7eaed55af1579a944589b905`, working tree sạch, `git fsck` sạch, tag `baseline/p10-published` đúng. Đọc remote công khai (không cần đăng nhập): main vẫn `cf3cb26`, PR #11 draft head `4e5136f`, PR #9/#10 draft, run `40836100757` vẫn failure như lúc đóng gói. Không rerun hay dispatch.

### Cổng local Linux tại 9b12c1d

Bun 1.4.3 (checksum khớp), Node 24.14.1, `bun install --frozen-lockfile`. `bun run check` đạt trong 108 s: typecheck, lint 0, 400 unit có coverage + 1 bài CPU, ratchet coverage, 50 pipeline, build, bundle 224.385 gzip ≤250.000. Host Amazon Linux 2023 thiếu glibc 2.38 cho Playwright WebKit, nên E2E WebKit chạy trong chroot Ubuntu 24.04 (WebKit 26.0).

### H6 WebKit — nguyên nhân và sửa

Spec H6 nguyên vẹn trên máy này timeout 90 s ở `9b12c1d` (10 chu kỳ trong 90 s); máy chậm hơn runner CI ~1,9 lần nên số này không so trực tiếp với CI. Chẩn đoán: WebKit chạy Desktop Safari DPR 2 (Chromium DPR 1); mỗi lần chọn chế độ main thread chỉ bận ~140–190 ms, nhưng Playwright chờ ~1 s để phần tử "stable" vì rAF chỉ chạy 3–4 lần/1,5 s. Tắt riêng từng yếu tố bằng CSS inject: bỏ backdrop blur −31%, bỏ transition −20%, bỏ box-shadow −9%, ẩn canvas −4%.

`d4fca77` bỏ backdrop blur của panel kính và bảng riêng, tăng alpha nền 0,72→0,8; transition, shadow, test, ngưỡng, timeout và guard giữ nguyên (lý do trong DECISIONS). ABBA mã thật 6+6 lượt: vòng chẩn đoán 3 chu kỳ 25.358→16.894 ms trung bình (−33,4%), hai khoảng không chồng nhau. Spec nguyên vẹn vẫn timeout trên máy này nhưng hoàn thành 14 thay vì 10 chu kỳ (chu kỳ ổn định 8,3→6,1 s). Sau sửa, các yếu tố còn lại đều <10% và nhiễu; DPR 1 nhanh gấp đôi DPR 2. Phép chiếu CI ~58–66 s là NOT_VERIFIED. Bằng chứng: [h6-webkit-linux-2026-10-31](assets/qa/codex/m2/h6-webkit-linux-2026-10-31/README.md).

Theo quy tắc ba vòng: nếu CI đúng head mới vẫn ≥70 s thì dừng tối ưu H6, ghi NOT_MET/PARTIAL và hỏi chủ dự án về cổng chuẩn hoá theo baseline cùng runner; không nới ngưỡng hoặc đổi runner để chọn số.

### Bằng chứng còn thiếu trong repo

Đã chép nguyên văn 20 tệp bằng chứng Codex đã khử thông tin khi đóng gói (soak 30 phút, tải 4G và probe throttle, K1 Chrome active-300, H6 hardware) vào [handoff-2026-10-30](assets/qa/codex/m3/handoff-2026-10-30/README.md). SHA-256 khớp provenance của gói; nhãn giữ nguyên: peak heap và K1 NOT_MET, ObjectURL NOT_EXERCISED, delta H6 hardware NOT_VERIFIED. Edge INTERRUPTED và trace lớn chỉ nằm trong ZIP.

### Cổng local sau sửa (d4fca77)

`bun run check` đạt trong 115 s: 400 unit + 1 bài CPU, 50 pipeline, bundle 224.367 gzip. Workerd native Linux (chroot, wrangler theo lock của repo) PASS 4 nhóm, JWKS chặn cục bộ 1 request; pipeline dry-run hợp lệ, 0 issue. E2E WebKit đầy đủ trong 24,0 phút: 120 pass, 1 fail là H6 20 vòng timeout 90 s do máy chậm (15 chu kỳ trong 90 s; reporter không enforce ngoài CI). Đây không phải kết quả đạt và không thay CI. Gitleaks 8.30.1 (checksum khớp) sạch trên toàn lịch sử local và trên `4e5136f..HEAD`. Chưa chạy Chromium/Firefox local, chưa đo GPU thật; self-review độc lập trước merge vẫn là việc của phiên kế tiếp.

### Bàn giao lại

Không push. Gói tiếp nối gồm git bundle đầy đủ và bundle tăng dần từ `4e5136f`, README hướng dẫn fast-forward lên PR #11 (không force), log/số liệu thô và script chẩn đoán. Việc kế tiếp: push, đọc CI đúng head mới, đi tiếp các cổng §5 nếu đủ 4/4. Việc cần GPU thật: K1 full matrix, H6 hardware, FPS/GPU, P9, Lighthouse ở head mới.

## 31/10–01/11/2026 — Máy Windows GPU thật (Notion AI qua Aki MCP)

Chủ dự án cho Notion AI làm trên máy Windows có GPU thật qua Aki MCP, với allowlist lệnh do chủ dự án cấp (`powershell` và `cmd` có sẵn từ trước). GitHub CLI đã đăng nhập sẵn nên phiên này push được nhánh PR #11; không force-push, không đổi cài đặt repo. Không Publish/deploy, không đăng nhập cloud, không dữ liệu khu thật. Số của máy này không trộn với máy Intel UHD (M0–M1), sandbox Linux hay runner CI.

### Môi trường

NVIDIA GeForce GTX 1660 Ti 6 GB (driver 32.0.16.1074, ANGLE D3D11), i7-10700, 29 GiB, Windows 10.0.26200, màn hình 144 Hz. Chrome 156.0.8078.47, Edge 156.0.4314.50; Playwright 1.58.2 với Firefox 146.0.1 và WebKit 26.0 (cài vào cache người dùng). Node 22.14.0; Bun 1.4.3 chỉ qua `npx`; mỗi checkout `bun install --frozen-lockfile`. GPU có tải nền khoảng 32% từ ứng dụng khác; các nguồn được đo xen kẽ nên nhiễu chia đều.

### Push, CI và sửa trên Windows

Fast-forward nhánh lên `ec7d6fd` (gồm `9b12c1d`, `d4fca77` và commit tài liệu từ sandbox Linux) rồi push. CI `41187853749` 4/4; H6 WebKit 60.422 ms, nên `d4fca77` đã gỡ chặn H6.

- `fba1e09` — Node 22.14 trên Windows: webcrypto từ chối ArrayBuffer tạo trong realm jsdom nên ba unit test nhập âm thanh fail. Hash qua view `Uint8Array` của cùng byte, giống các chỗ gọi digest khác.
- `a4f0121` — axe trên Firefox Windows báo `aria-prohibited-attr` (serious) ở 390 và 740 px: thanh tiến trình splash là `div` có `aria-label` mà không có role, có từ trước baseline; máy nhanh quét shell khi splash còn mờ dần. Chuyển thành `role="progressbar"` có tên dịch VI/EN và giá trị 0–100; test jsdom axe mới fail trên markup cũ và pass sau sửa.
- `bun run check` Windows ở `a4f0121` đạt: typecheck, lint 0, 402 unit + 1 bài CPU, 50 pipeline, build, bundle 224.418 gzip. CI `41209405262` ở `a4f0121` 4/4: quality; Chromium 121 + PWA 5; Firefox 74 pass/47 skip; WebKit 121, H6 52.623 ms so với `de71732` cùng runner 69.984 ms (−24,81%).

### Bằng chứng GPU thật

Chi tiết, raw và cách tái lập: [real-gpu-2026-10-31](assets/qa/codex/m3/real-gpu-2026-10-31/README.md). Baseline luôn là `de71732` (baseline chính thức của P10/M1); `4e5136f` chỉ là head cũ để thấy tác động của `d4fca77`.

- H6 hardware (Chrome headed, harness `fba1e09`, 2 lượt mỗi nguồn sau warm-up, thứ tự cân bằng): `de71732` 46.932 ms, `fba1e09` 48.743,5 ms (+3,86%, `PASS` ≤ +10%), `4e5136f` 48.680,5 ms. Bỏ blur không đổi thời gian trên Chrome có GPU.
- K1 full matrix (48 batch, before `de71732`, after `fba1e09`): `H_MET_REAL_GPU` chỉ cho máy này; after p50 27,6–34,1 ms, không mẫu nào > 50 ms; baseline có mẫu ≥ 100 ms ở mọi nhóm 300 ghim. Diagnostic 0↔1 chậm hơn baseline 6,85 ms p50 (+19,7%), chưa rõ nguyên nhân.
- FPS/GPU ở `a4f0121`: Chrome và Edge đạt mọi ngân sách (bộ nhớ GPU đỉnh 176.943.104 / 181.006.336 byte). Firefox đạt FPS/khung/hình học nhưng bộ nhớ GPU `NOT_MET`; counter WDDM tăng tới 23,2 GB, vượt VRAM 6 GB, nên cần công cụ khác trước khi kết luận.
- Controls Chrome ở `a4f0121`: P8 420/420 < 100 ms (max 65,8 ms) nhưng kéo camera 4/1.380 khoảng khung > 50 ms `NOT_MET`; P9 60/60, một mẫu warm 107,5 ms `NOT_MET`.
- E2E liên quan (Playwright bundled): `a4f0121` Chromium 19/19, Firefox 19/19, WebKit 17/19. Hai ca WebKit fail là Web Audio không có trong WebKit Windows (`NOT_VERIFIED_UNSUPPORTED`, như M2); CI WebKit Linux chạy đủ. Spec H6 chạy sát timeout 90 s ở cả ba engine trên máy này (headless, workers 1), không riêng WebKit và không phải cổng.

### Review độc lập và sửa sau review

Review ở phiên mới (Notion AI ẩn danh, chỉ đọc repo qua Aki MCP) cho phạm vi `7179e01..a4f0121` và evidence chưa commit: `MERGE_BLOCKED` với 1 P1, 5 P2, 4 P3. Xử lý:

- P1, chưa có bằng chứng CI/check ở `a4f0121` trong repo: đã ghi ở trên và trong AUDIT_PACKET; head cuối chạy lại check và CI.
- P2: AUDIT_PACKET còn nói không có quyền ghi GitHub và head `4e5136f` — đã cập nhật. 4G warm bị ghi đạt quá tay — đã kiểm raw: navigation warm đi qua service worker (network-first) nên nằm ngoài throttle, hạ xuống NOT_VERIFIED; cold giữ kết luận. K1 thiếu môi trường/hash — thêm `provenance.json`, giới hạn nhãn trong máy này. E2E fail chưa chú thích — thêm `annotations.json`. Evidence chưa commit — commit cùng README.
- P3: ghi giới hạn H6 (ứng viên `fba1e09`, Vite dev, 2 lượt/nguồn). Soak tính `modeChanges`/`audioCycles`/`verifiedPackageTransitions` bằng phép nhân — `400ab08` đếm theo trạng thái scene quan sát được, thiếu quan sát thì dừng. `build-pwa` không chạy lại được và để `.vite/manifest.json` trong public — `400ab08` sửa, thêm `public/.assetsignore`, xoá shell có hash cũ khi chạy lại. Script chẩn đoán H6 Linux không có trong repo — gắn `NOT_REPRODUCIBLE_FROM_REPO`, ghi CI đã thay phép chiếu.

### Soak liên tục

Lượt đầu ở `a4f0121` dừng sau 6 warm-up và 27 vòng đo (1.570.495 ms) vì cửa sổ Chrome bị đóng giữa chừng; raw giữ với `complete: false`, không dùng cho kết luận. Lượt hai ở `400ab08` (harness đếm theo trạng thái quan sát), Chrome 156 GPU thật, một document: 6 warm-up + 31 vòng trong 1.803.134 ms; 124 lần đổi mode, 62 lần chuyển gói, 31 chu kỳ âm thanh; không page error; tối đa 1 canvas/1 RAF/1 AudioContext, ImageBitmap 74 tạo/74 đóng. Heap cuối −17,98%, đỉnh +1,28% so baseline 79.955.818 byte: tiêu chí < 10% `MET` trên máy này. Heap nằm ở ba mức theo trạng thái vòng nên số âm chủ yếu do khác mức; cùng mức vẫn trôi +1,42% đến +2,97% sau 30 phút, chưa chứng minh không rò rỉ. ObjectURL `NOT_EXERCISED`. Soak Intel của Codex (đỉnh +22,16% `NOT_MET`) giữ nguyên, không bị thay.

### Cổng local trước merge (`400ab08`)

- `bun install --frozen-lockfile` không đổi; `bun run check` đạt: typecheck, lint, 402 unit + 1 bài CPU, 50 pipeline, build, bundle 224.408 gzip < 250.000. Commit tài liệu sau đó không đổi mã.
- Production PWA (`playwright.production.config.ts`) 5/5 trên Windows, vì `400ab08` sửa `build-pwa`.
- Gitleaks 8.30.1 sạch: toàn lịch sử local 131 commit và `cf3cb26..400ab08` 47 commit; tài liệu/evidence chưa commit quét chế độ `dir` sạch. Quét riêng tư các tệp sắp commit chỉ còn dương tính giả (từ tiếng Việt thông thường, số byte có dạng IPv4); mọi tệp < 1 MB.
- CI đúng head cuối, review độc lập phần delta và biên nhận merge ghi ở PR tài liệu tiếp theo.

### CI, review và merge PR #11 (01/11/2026)

- CI `41261238654` ở head `c6240276a987fae61cdee4dcebca5f44b1345034` đạt 4/4. Quality: 402 unit + 1 bài CPU, 50 pipeline, bundle 224.410 gzip. Chromium 121 + PWA production 5; Firefox 74 pass/47 skip theo capability; WebKit 121, H6 61.710 ms < 70.000 ms, baseline `de71732` cùng run 89.851 ms (−31,32%, ngưỡng ≤ +10%). Runner lần này chậm hơn lần `a4f0121` (baseline 69.984 ms), nên chỉ so với baseline cùng run.
- Review độc lập phần delta `a4f0121..c624027` ở phiên mới (Notion AI ẩn danh, chỉ đọc qua Aki MCP): `MERGE_OK`, không có P0–P2. Review xác nhận mọi phát hiện của lượt trước đã sửa hoặc gắn nhãn đúng, số soak khớp raw (sha256 khớp, tính lại được +1,28% và −17,98%), `src/` và `tests/` không đổi từ `a4f0121`, quét riêng tư sạch. Sáu P3 và cách xử lý:
  - Hai shell không hash vẫn nằm trong public, câu trong DECISIONS nói chỉ còn hai shell: sửa câu, đưa việc bỏ tệp vào BACKLOG.
  - Kiểm `.vite` chạy sau khi ghi output: ghi trong DECISIONS, đưa vào BACKLOG.
  - Node DOM tăng 1 sau mỗi lần SPA navigation (797 → 803): ghi trong README soak, đưa vào BACKLOG.
  - Soak phần lớn thời gian là render nhàn (thời gian vòng đo 9,83%), phạm vi "bộ nhớ" và nhãn bộ đếm bitmap chưa ghi: bổ sung trong README soak. Nhãn `MET` giữ nguyên theo cách M3.2 định nghĩa.
  - H6 WebKit của head cuối chưa ghi: ghi ở mục này.
  - Provenance benchmark phụ thuộc người chạy (có từ trước): đưa vào BACKLOG.
- PR body cập nhật theo trạng thái cuối, `gh pr ready 11`, rồi `gh pr merge 11 --merge --match-head-commit` đúng head trên lúc 01:59:20Z. Merge commit `beacd9b48b429db0e22530777e7d335d74369c7d` có hai cha `cf3cb26` và `c624027`; không squash/rebase, không force-push, không đổi cài đặt repo.
- CI push main `41263307199` ở `beacd9b` đạt 4/4: quality 402 unit + 1 bài CPU, 50 pipeline, gitleaks sạch; Chromium 121 + PWA production 5; Firefox 74 pass/47 skip; WebKit 121, H6 61.210 ms < 70.000 ms, baseline `de71732` cùng run 89.656 ms (−31,73%).
- Dọn máy sau merge: xoá hai worktree đo tạm (`400ab08` và baseline `de71732`). Trước khi xoá đã đối chiếu raw soak gốc với bản đã commit: cùng nội dung JSON, bản commit chỉ thêm ký tự xuống dòng cuối do Prettier, nên sha256 ghi trong `summary.json` là của bản commit.
- Sửa ghi chú cũ: PRIVATE_DEPLOY_RUNBOOK còn ghi Linux CI pending, trong khi bước `Verify private Worker locally (no deployment)` của job quality đạt (4 nhóm kiểm, 0 outbound bất ngờ) ở CI main `41263307199`; ATTRIBUTION còn ghi ma trận tích hợp cuối pending. Đã cập nhật hai tệp; M4 vẫn PARTIAL vì runbook chưa rà xong; Lighthouse ở head cuối vẫn NOT_VERIFIED.
- Merge vào main tự cập nhật Lovable Preview; không Publish, không mở hay sửa Lovable. Build của Lovable vẫn NOT_VERIFIED.
- PR #9 và #10 (draft) được GitHub tự đánh dấu MERGED lúc 01:59:22Z, 2 giây sau PR #11, vì head `b662038` và `46b1fd8` đã là tổ tiên của `beacd9b`; không có merge riêng, không còn gì để đóng. Ghi chú "draft parked" trước đây là sai.
- Xoá nhánh remote đã merge theo §5.1, sau khi `git merge-base --is-ancestor <sha> beacd9b` trả 0 cho từng nhánh; SHA để khôi phục (lấy từ `git ls-remote origin` ngay trước khi xoá): `codex/m1-p10-polish` `b6620382f389545850bb025dbd1d4fff7452ec99`, `codex/m2-reliability` `46b1fd87da630bcc8aa509de2e9bd8d449bf099a`, `codex/m4-private-runtime` `80817f34141c8bb68cf832231f52f9ec046b9e22`, `codex/m5-local-height-detail` `c6240276a987fae61cdee4dcebca5f44b1345034`. Commit con `092d093` của nhánh m4 vào m5 qua merge `5ca766a`, cũng nằm trong `beacd9b`. Nhánh của PR #12 xoá sau khi PR #12 merge.
- PR #12 (biên nhận này): CI `41264961644` ở head trung gian `ab634a2` 4/4 (WebKit H6 47.724 ms, baseline `de71732` cùng run 61.970 ms), không phải cổng merge. Review độc lập phiên mới trả `MERGE_BLOCKED`: P1 ghi PR #9/#10 còn mở trong khi GitHub đã đánh dấu MERGED; P2 Lighthouse mất nhãn NOT_MET; P2 dòng M4 trong AUDIT_PACKET còn ghi full native đang chờ; P2 nhãn K1 không ghi máy/SHA nên đọc như trộn máy; P3 "thao tác 9,83%" thật ra là thời gian vòng đo gồm GC và 500 ms chờ; P3 câu về PR #12 đọc như đã merge. Sáu mục đã sửa ở `b2c8550`, kèm sửa dòng trạng thái cũ của P10_1, M2 và M3 runbook. Review lại lần hai xác nhận sáu mục đã đóng nhưng vẫn `MERGE_BLOCKED`: P2 câu 0↔1 NOT_MET ở P10_1/BACKLOG đọc như kết quả NVIDIA (thật ra là Intel UHD `59f6`); P3 dòng CI head trung gian mâu thuẫn dòng đầu; P3 chưa ghi nguồn SHA nhánh m4; P3 dòng trạng thái M3 runbook thiếu Lighthouse NOT_MET. Bốn mục đã sửa ở commit tiếp theo; kết quả review cuối ghi trong PR #12.

## 01/11/2026 — Lighthouse ở main và PR #13 (khung đầu chờ shader song song)

- Lighthouse 13.5.0 trên máy NVIDIA (Chrome 156 headless, server gzip loopback, cấu hình mặc định, 3 lượt mỗi form) ở main `5e6aec5`: mobile 44/45/43 (trung vị 44; FCP 3.775 ms, LCP 5.468 ms, TBT 1.562 ms), desktop 79/78/79 (79; FCP 742 ms, LCP 1.146 ms, TBT 401,5 ms); Accessibility 100. Raw, hash và cách đo nằm trong thư mục evidence `m3/real-gpu-2026-11-01` của Codex.
- Chẩn đoán: lượt mobile 1 có task 917,9 ms (audit `main-thread-tasks`) khi chunk `demoScene` chạy (report đã lưu). Profile production lạnh (chẩn đoán, không lưu raw) thấy khoảng 456–459 ms chờ link shader đồng bộ ở render đầu, khoảng 116 ms `atmosphere.warm`, khoảng 200 ms dựng cảnh.
- PR #13, commit `2c21b54` (chỉ mã): khung đầu chờ biên dịch song song qua `KHR_parallel_shader_compile`; không có extension thì không có trạng thái để hỏi, khung đầu vẽ ngay và chương trình link khi dùng lần đầu như main; 18 biến thể khí quyển làm ấm mỗi task một biến thể sau khung đầu; `SceneRuntime.ready` để splash và điều khiển chờ khung đầu thật; hash link chỉ áp sau khung đầu. Thêm 3 unit test: làm ấm theo lát giữ đúng thứ tự và trạng thái render; chỉ báo sẵn sàng sau khung đầu; khung đầu lỗi thì fallback và giải phóng cảnh.
- Đo lại ở `2c21b54`: desktop 97/97/98 (97; FCP 738 ms, LCP 967 ms, TBT 112,5 ms) `MET`; mobile 56/56/58 (56; FCP 3.776 ms, LCP 4.820 ms, TBT 654,5 ms) `NOT_MET`; Accessibility 100. Profile lạnh (chẩn đoán, không lưu raw): task dựng 805 ms còn 425 và 304 ms, render đầu tách thành task 59 ms; `getContext("webgl2")` vẫn chiếm khoảng 150–300 ms.
- Quyết định: mục Lighthouse dùng 1/3 vòng thử theo §5.6 handoff và dừng ở đây. Giả thuyết, chưa thử (`NOT_VERIFIED`): mobile bị giới hạn bởi JS tải trước FCP trên đường mô phỏng 1,6 Mbps và task dựng nhân CPU ×4, nên đạt ≥ 90 có thể cần đổi kiến trúc (entry nhỏ hơn, render ngoài main thread hoặc tương đương), ngoài phạm vi đợt này. Không hoãn tải cảnh tới sau FCP chỉ để tăng điểm. Ngưỡng không nới.
- Cổng local ở `2c21b54`: `bun run check` đạt (405 unit + 1 bài CPU, 50 pipeline, build, bundle 224.444 gzip < 250.000).
- CI `41312548072` ở head `da450d4`: chromium và webkit FAIL ở `illustrative-details`, số geometry [40, 41, 41] thay vì ba số bằng nhau. Spec debug tạm (không commit, không lưu raw): ở main lúc sẵn sàng đã có 42 geometry và chuyển Mặt bằng không tạo buffer mới; ở PR có 37, lần chuyển Mặt bằng đầu tiên tạo 4 buffer (một geometry chỉ góc đó vẽ) rồi giữ nguyên, không tạo chương trình nào ở cả hai. Main có số đó sớm nhờ một lượt vẽ trong `mountWorld` trước khi áp hiển thị lớp; cổng khung đầu bỏ lượt vẽ đó. Không có rò rỉ. Commit `079f5c5` cho test vẽ Mặt bằng rồi Diorama một lần trước khi đếm, giữ assertion ba số bằng nhau, đính kèm số đếm trước khi assert. Đột biến tạo lại chi tiết mỗi lần bật làm test FAIL với ba số khác nhau.
- Review độc lập phiên mới ở `da450d4`: `MERGE_BLOCKED`, 9 mục, đã sửa ở `deb4a91` (mã và test), `079f5c5`, `07fc66e` (script) và commit tài liệu này:
  - P1 CI FAIL: như trên.
  - P1 mất context trong lúc khởi động để splash (tiến trình 0,85) che nút Thử lại: viewport đặt tiến trình 1 khi mất context.
  - P2 thao tác mở trước khi biến thể xong, trái AGENTS.md: chuỗi khởi động mới `src/engine/startupSequence.ts`; `ready` chỉ báo `interactive` sau khi mọi biến thể đã biên dịch, báo `stopped` khi dispose hoặc mất context. Quyết định ghi ở DECISIONS.
  - P2 test chỉ mock `ready`: thêm 6 unit test cho chuỗi khởi động (hỏi trạng thái, giới hạn 10 s, dừng, bước lỗi), 2 test viewport (khởi động dừng thì không báo sẵn sàng; mất context lần hai trước khi xong thì bỏ splash) và e2e `startup-gate` giữ chương trình chưa link: còn loading và splash tới khi mọi biến thể xong, mất context hai lần thì hiện Thử lại bấm được, hash đổi trong lúc chờ vẫn được áp. Đột biến báo sẵn sàng ngay sau khung đầu làm e2e FAIL; bỏ dòng đặt tiến trình 1 làm test viewport FAIL.
  - P3 chú thích `ready` hứa quá và các lượt vẽ chưa chặn: viết lại chú thích; nhánh lỗi gói riêng dùng `render()` (không vẽ trước khung đầu); đổi world giữ lượt biên dịch đồng bộ, có chú thích; chụp bưu thiếp trước khung đầu trả `CAPTURE_UNAVAILABLE`.
  - P3 số profile không lưu raw và giới hạn mobile ghi như sự thật: gắn nhãn chẩn đoán/giả thuyết ở log, README evidence và M3 runbook.
  - P3 README evidence suy luận nguyên nhân CLS: thay bằng giá trị từng lượt.
  - P3 `summary.json` gộp không tái tạo được từ repo: thêm `scripts/lighthouse-summary.mjs` (ghi hoặc `--check`); `--check` đạt cho ba thư mục; sáu ca sửa tay (trung vị, nhãn, dòng run, đổi report, hash script, bỏ một run) đều bị bắt.
  - P3 BACKLOG mất dòng Lighthouse Intel UHD `a948321` NOT_MET: đã khôi phục.
- Đo lại ở head mã `07fc66e` (vẫn vòng thử 1, không phải vòng tối ưu mới): desktop 98/97/97 (97; FCP 734 ms, LCP 969 ms, TBT 84 ms) `MET`; mobile 42/50/58 (50; FCP 3.772 ms, LCP 5.209 ms, TBT 876,5 ms) `NOT_MET`; Accessibility 100. Task lớn nhất lượt mobile 1–3 là 671,5 / 438,8 / 238,1 ms (audit `main-thread-tasks`, thời gian quan sát; main 917,9 / 813,1 / 864,9 ms, `2c21b54` 266,2 / 242,3 / 178,3 ms); lượt 3 cùng cỡ `2c21b54`, lượt 1–2 lớn hơn, chưa xác định nguyên nhân (`NOT_VERIFIED`). Bản trước ghi số mô phỏng của audit `long-tasks` (1.343, 1.134 và 878 ms); review delta PR #13 chỉ ra trộn hai cơ sở, đã sửa trong PR theo sau. Đo khởi động (Chrome headed GPU thật, không throttle, 5 lượt, raw trong evidence; script tạm, bản commit là `scripts/startup-timing.mjs` ở PR đo 02/11): khung đầu trung vị 421 ms, sẵn sàng 562 ms, khoảng giữa 125–280 ms (trung vị 141 ms), không có long task sau khung đầu.
- Cổng ở `07fc66e`: `bun run check` đạt (413 unit + 1 bài CPU, 50 pipeline, build, bundle 224.458 gzip < 250.000); `startup-gate` và `illustrative-details` đạt local trên chromium, firefox và webkit; CI `41338350050` 4/4 (head trung gian, không phải cổng merge). CI đúng head cuối, review độc lập và biên nhận merge ghi ở PR #13 và PR tài liệu tiếp theo.

## 02/11/2026 — Merge PR #13 và PR #14 (sửa sau review delta)

- PR #13 merge bằng merge commit `a76daab5536eea81a488e55119ba3fe9bd6a78df` lúc 01/11/2026 19:49:03Z, `--match-head-commit c670e9c`. CI head `41340901104` 4/4 (WebKit H6 50.760 ms, baseline cùng lượt 61.300 ms, −17,19%); CI push main `41343646768` 4/4 (H6 55.169 ms, baseline 71.262 ms, −22,58%; WebKit 122 passed). Gitleaks `5e6aec5..c670e9c` sạch; nhánh remote xoá sau kiểm ancestor; biên nhận ở comment PR #13.
- Review delta phiên mới ở `c670e9c`: `MERGE_OK`, 5 mục cho PR sau: R-N2 (P2) splash không quay lại ở lượt khởi động sau phục hồi hoặc Thử lại; R-N1 README evidence 01/11 trộn hai cơ sở số task; R-N3 nhánh không có `KHR_parallel_shader_compile` chưa có test; R-N4 test chi tiết minh hoạ đọc baseline geometry mà không dùng; R-N5 script đo khởi động chưa commit (để PR đo tiếp theo).
- PR #14 `codex/m3-followups` từ `a76daab`; quyết định ghi ở DECISIONS (mục sau review delta PR #13):
  - `abe18d2` (R-N2, R-N3): splash hiện lại khi lượt khởi động mới bắt đầu. Unit test mới và e2e `startup-gate` kiểm điểm chạm ở tâm canvas và nút giờ là splash lúc tải lần đầu, sau phục hồi và sau Thử lại, là chính nó sau `ready`; e2e mới chặn extension: lần đầu có `ready` đã đủ n/n biến thể, mọi mẫu còn tải có splash. Đạt local trên chromium, firefox, webkit. Đột biến bỏ bản sửa: unit test và e2e FAIL ở bước sau Thử lại.
  - `aeddb52` (R-N4): số geometry khi bật chi tiết phải lớn hơn lúc chưa bật.
  - `6a0c697`, `394789b`: rò canvas khi điều hướng SPA (+1 node DOM mỗi lượt ở soak 31/10). Probe heap trên build production (Chromium, 3 lượt Giới thiệu ↔ Về phố giữa hai snapshot, script tạm, không lưu raw): canvas Three.js đã gỡ tăng 3 → 6, đường giữ là geometry dùng chung của `Sprite` → listener `dispose` của renderer → context WebGL2 → canvas. Sửa: đưa geometry dùng chung vào danh sách dispose. Sau sửa: node DOM 477 → 477, node tách 14 → 14 (trước 480 → 483, 17 → 20). Unit test mới và e2e `navigation-retention` (Chromium, CDP); đột biến bỏ bản sửa: unit FAIL, e2e đếm 4 canvas tách sau 4 lượt.
  - `cd7cbeb`: `build-pwa` kiểm `.vite` và chuyển manifest trước khi ghi, chỉ ghi shell có hash. Kiểm âm bằng script tạm: shell không hash cũ bị xoá; tệp lạ trong `.vite` và thiếu manifest dừng với output không đổi; chạy lại sạch đạt. E2e PWA kiểm hai đường shell không hash trả 404.
  - Tài liệu (R-N1): README evidence 01/11 và mục 01/11 của log dùng một cơ sở `main-thread-tasks`; số `long-tasks` ghi rõ là mô phỏng Lantern. Cập nhật DECISIONS, BACKLOG, AUDIT_PACKET và README soak 31/10.
- Cổng local ở `394789b` (cùng tài liệu chưa commit): `bun run check` đạt (415 unit + 1 bài CPU, 50 pipeline, build, bundle 224.467 gzip < 250.000); production PWA 5/5. CI, review độc lập và biên nhận merge ghi ở PR #14 và PR tài liệu tiếp theo.
- CI `41347880882` ở `be72eca`: quality, Chromium, Firefox đạt; WebKit 122 pass, 1 fail ở bài 20 vòng của H6 (`h6-completion.spec.ts:311`, vòng 17/20, bước mở gói; reporter ghi 59.700 ms là thời gian chạy tới lúc fail, không phải số đo H6; baseline cùng run 88.464 ms). Trace: process mạng của WebKit crash lúc đọc tệp gói (`Network process crashed`, `WebKit encountered an internal error`); client Vite mất WebSocket HMR, kết nối lại rồi tải lại trang về `/`, nên gói vừa mở bị mất và bước chờ "Đã mở gói cục bộ" hết 5 s. Ở vòng 16, WebKit báo quá nhiều context WebGL đang sống và bỏ context cũ nhất, kèm thông báo `loseContext: context already lost`. Thông báo chỉ chứng minh có context đã mất trước đó (gỡ scene gọi `forceContextLoss`); việc context đó chỉ chờ GC hay bị WebKit giữ lại là suy luận, chưa kiểm (`NOT_VERIFIED`, sửa nhãn theo review PR #14 mục F4); vòng 16 vẫn qua các bước kiểm. PR #14 không đổi tải mạng, blob, IndexedDB hay số context mỗi vòng; bài này đạt ở CI head và CI main của PR #13, và đạt 3/3 lượt local WebKit (Windows) ở `be72eca` (mỗi lượt 1,4 phút; không lưu raw). Phân loại lúc đó: lỗi hạ tầng trình duyệt (xem lại ở mục CI main của PR #14 bên dưới). Không nới ngưỡng, không sửa test, không rerun cùng head; commit tài liệu này là head mới để CI chạy lại đủ bốn job. Việc giữ context trên WebKit ghi ở BACKLOG.
- CI `41380859828` ở head cuối `88dcbe7` (commit tài liệu trên) 4/4: WebKit 123 pass, 1 skip; H6 55.371 ms < 70.000 ms, baseline cùng run 71.367 ms (−22,41%). Gitleaks `a76daab..88dcbe7` sạch.
- Review độc lập phiên mới ở `88dcbe7`: `MERGE_OK`, không có P0–P2; bốn mục P3: F1 bước "sau phục hồi" của unit `sceneLifecycle` và e2e `startup-gate` làm mất context khi lượt khởi động đầu còn giữ, nên vẫn đạt khi bỏ bản sửa (chỉ bước Thử lại phân biệt được); F2 `build-pwa` còn hai điểm dừng sau lần ghi đầu (icon bắt buộc, đọc template); F3 script đo khởi động (R-N5) chưa có mục theo dõi; F4 suy luận ghi như sự thật ở log và BACKLOG. F3, F4 sửa ở PR đo M3 (mục dưới); F1, F2 ghi ở BACKLOG cho PR sau.
- PR #14 merge bằng merge commit `69543c2489a3b1d36de93e924bf4e7615b200607` lúc 02/11/2026 03:35:40Z, `--match-head-commit 88dcbe7`; nhánh remote xoá sau kiểm ancestor; biên nhận ở comment PR #14.
- CI push main `41383947465` ở `69543c2`: quality, Chromium, Firefox đạt; WebKit 122 pass, 1 fail ở cùng bài 20 vòng (vòng 6/20, bước mở gói; baseline cùng run 73.217 ms; 20.498 ms là thời gian chạy tới lúc fail). Trace cùng dấu hiệu: `Network process crashed` trong lúc `setInputFiles`, Vite tải lại trang, gói mất.
- Chẩn đoán, không phải cổng merge: nhánh tạm chỉ chạy bài 20 vòng trên WebKit nhiều lần (`--repeat-each`), mỗi head dispatch một lần. Run `41386555203` ở `a76daab` (trước PR #14): 10 lượt, 2 fail (vòng 20 và 10). Run `41386558130` ở `69543c2`: 10 lượt, 2 fail (vòng 12 và 20). Run `41388914976` ở `69543c2` có ghi bộ nhớ: 10/10 đạt; runner 4 CPU, RAM 15.983 MB, dùng tối đa 5.036 MB; process web WebKit tới khoảng 3 GB RSS mỗi lượt, process mạng không nằm trong 7 process lớn nhất mà log bộ nhớ ghi mỗi mẫu; dmesg không có OOM. Cả bốn lần fail cùng dấu hiệu: process mạng WebKit crash khoảng 2 s sau khi `setInputFiles` bắt đầu (bình thường gói mở trong khoảng 0,3 s). Kết luận: lỗi có từ trước PR #14 (4/30 lượt chẩn đoán: `a76daab` 2/10, `69543c2` 2/20). Phân loại "lỗi hạ tầng trình duyệt" ở trên lúc đó chưa kiểm (`NOT_VERIFIED`) và sai khi coi là hiếm; core dump ở mục sau PR #15 cho thấy process mạng WebKit tự abort. Câu chữ sửa theo review PR #15 mục N3. Nguyên nhân crash chưa rõ (`NOT_VERIFIED`); trong lượt không crash, bộ nhớ còn xa giới hạn.
- Xử lý: không nới ngưỡng, không thêm retry, không sửa test, không rerun CI main; CI main chạy lại khi merge PR kế tiếp. Theo dõi ở BACKLOG. Theo review PR #15 mục N2, để main đỏ như vậy là lệch quy trình (không sửa/revert, không rerun theo §5.1 có ghi lý do); lệch quy trình, giả thuyết và bước tiếp ghi ở mục sau PR #15.

## 02/11/2026 — Đo 4G warm, thời gian khởi động và provenance benchmark

- PR đo M3 `codex/m3-measurements`, chỉ đổi script đo; merge main `252f5e7` để đo trên mã app của main `69543c2`. Quyết định ghi ở DECISIONS (mục đo 02/11).
  - `ca9cfab`: `launchBenchmark` ghi driver GPU do Chrome báo (`SystemInfo.getInfo` qua CDP, `driverSource: BROWSER_SYSTEM_INFO`), chọn GPU khớp device ID trong renderer WebGL; Firefox vẫn dùng `BENCH_GPU_DRIVER` (`OPERATOR_ENV`). Thêm `harnessTreeClean`. Probe trên máy này: Chrome liệt kê GTX 1660 Ti hai lần, Intel UHD và Microsoft Basic Render Driver; chọn đúng driver 32.0.16.1074 theo device ID.
  - `0c4d46f`: `load-benchmark` throttle cả service worker qua client CDP thứ hai. Đột biến bỏ throttle worker ở `c670e9c` (script tạm, không lưu raw): navigation warm 6,3–8,3 ms, kết luận warm `NOT_VERIFIED`.
  - `4c8cf09`: `scripts/startup-timing.mjs` (review delta PR #13 mục R-N5).
- Đo trên build production `252f5e7` (cây mã sạch, Chrome 156 headed, GTX 1660 Ti, driver do Chrome báo). 4G (6 lượt cold, 6 warm; worker gắn 6, throttle 6, 0 lỗi): cold FCP 700–916 ms, world 3.996–4.493 ms, navigation 192–204 ms, 0/6 qua worker; warm FCP 220–240 ms, world 595–642 ms, navigation 194–207 ms, 6/6 qua worker. Bốn kết luận MET theo phương pháp local (CDP trên loopback, không phải mạng di động thật), không có host ngoài. Khởi động 5 lượt: trung vị FCP 96 ms, khung đầu 420 ms, đủ biến thể 545 ms, sẵn sàng 558 ms, khung đầu → sẵn sàng 133 ms (127–277 ms); không có long task sau khung đầu; task trước khung đầu lượt 1 là 262 ms, lượt 2–5 là 85–92 ms. Raw, hash và giới hạn ở README evidence `m3/real-gpu-2026-11-02`.
- Tài liệu: AUDIT_PACKET (hàng Tải 4G và khởi động, PR #14, H6 WebKit), BACKLOG (M3 4G warm MET; F1, F2, crash WebKit, công cụ bộ nhớ GPU Firefox; harness chưa dùng driver do browser báo), DECISIONS, M3 và P10_1 runbook, README evidence 01/11 (F3) và log này (F4).
- Cổng local ở `252f5e7` (cùng tài liệu chưa commit): `bun run check` đạt (415 unit + 1 bài CPU, 50 pipeline, build, bundle 224.468 gzip < 250.000). CI, review độc lập và biên nhận merge ghi ở PR đo M3 và PR sau.

## 02/11/2026 — Sau PR #15: sửa theo review PR #14, PR #15 và core dump WebKit

- PR #15 `codex/m3-measurements`: head cuối `619b759`, CI `41391611859` 4/4 (WebKit H6 65.843 ms < 70.000 ms, baseline cùng run 79.891 ms, −17,58%; 123 pass, 1 skip). Review độc lập phiên mới `MERGE_OK`. Hai mục P2: N1 `load-benchmark` đếm worker đã throttle trên tổng thay vì theo từng context và kết luận bỏ qua lỗi throttle; N2 để CI main đỏ chờ PR kế tiếp, không sửa hay revert, cũng không rerun theo §5.1 có ghi lý do. Sáu mục P3: N3 câu chữ mạnh hơn dữ liệu; N4 driver suy theo hãng ghi giống driver khớp device ID; N5 "4G MET" thiếu chữ phương pháp local; N6 README thiếu giới hạn; N7 trung vị khởi động lặng lẽ bỏ giá trị không phải số; N8 thân PR (sửa trước merge). Gitleaks `69543c2..619b759` sạch. Merge commit `53fa7e511e1bc20a1b3373f3c92beaf717876b0c` lúc 09:22:31Z, `--match-head-commit 619b759`; CI push main `41420119958` 4/4 (WebKit H6 51.115 ms, baseline cùng run 60.149 ms, −15,02%; 123 pass, 1 skip); nhánh remote xoá sau kiểm ancestor; biên nhận ở comment PR #15.
- Core dump crash WebKit (chẩn đoán, không phải cổng merge): run `41390507085` trên nhánh tạm (`69543c2` cộng các commit chỉ sửa `ci.yml` để bật core dump và ghi bộ nhớ), chỉ WebKit, bài 20 vòng `--repeat-each=15`: 5 fail, 10 đạt; cả 5 fail ở cùng bước chờ "Đã mở gói cục bộ". `coredumpctl` có 5 core dump SIGABRT của `WPENetworkProcess`, mỗi lần fail một dump. Stack của dump cuối (không có symbol): vòng lặp sự kiện GLib trong `libWPEWebKit` → `g_object_unref` → giảm refcount → `g_log` báo lỗi critical → cấp phát bộ đệm ghi log → `malloc` abort. Suy luận từ stack không có symbol (không bắt được thông báo glibc): process mạng WebKit tự abort sau khi refcount một đối tượng GLib về dưới 0 và bộ cấp phát phát hiện heap đã hỏng — lỗi trong trình duyệt, không phải runner hết bộ nhớ (dmesg không có OOM; đỉnh RSS `WPEWebProcess` mỗi lượt 2.528.980–2.999.628 KiB, tức khoảng 2,59–3,07 GB / 2,41–2,86 GiB; lượt crash theo chỉ số Playwright là 1, 6, 7, 9, 13, trong đó hai đỉnh thấp nhất là lượt 6 với 2.532.620 KiB và lượt 7 với 2.528.980 KiB; RAM available thấp nhất 10.744 MB, used cao nhất 5.239/15.983 MB mọi lượt và 5.106 MB ở các lượt không crash). Lỗi WebKit cụ thể `NOT_VERIFIED`; giả thuyết chưa kiểm: đường đọc tệp tải lên hoặc fetch bị huỷ gọi unref hai lần. Tổng chẩn đoán: 9/45 lượt crash (`a76daab` 2/10; `69543c2` 2/10, 0/10 và 5/15). Artifact không đưa vào repo vì có định danh máy runner; số ở đây chép từ artifact.
- Lệch quy trình (review PR #15 mục N2) và quy tắc rerun WebKit (review PR #16 mục F3, Q2 đã đóng 09/11/2026): CI push main ở `69543c2` đỏ từ lúc merge PR #14 (03:35Z) tới CI push `41420119958` ở `53fa7e5`. Không sửa hay revert vì lỗi có từ trước PR #14 và chưa có bản sửa phía app; không rerun theo §5.1 vì lúc đó chưa có bằng chứng lỗi nằm trong trình duyệt. CI xanh ở `53fa7e5` không phải bản sửa: với 9/45 lượt crash, lượt WebKit nào cũng có thể đỏ. Quy tắc đã chốt từ nay tới lúc đóng băng (phương án (a) của Q2): (a) Bằng chứng bắt buộc: trace Playwright của bài fail phải có chữ "Network process crashed" hoặc "WebKit encountered an internal error" ngay sau `setInputFiles` ở bước mở gói; không có trace hoặc không có chữ crash thì coi là lỗi thật vì log CI chỉ có assertion timeout, không phân biệt được với lỗi app; (b) Tối đa 1 rerun cho mỗi head (SHA); rerun đỏ thì giữ đỏ, cần head mới; (c) Áp dụng cho cả PR lẫn push `main` theo quyết định của chủ dự án (đẩy thêm commit tài liệu chỉ để có run mới là rerun đi đường vòng; không đẩy commit rỗng hay vô nghĩa); (d) Ghi bảng đếm dồn mọi lần xuất hiện trong [BACKLOG.md](BACKLOG.md). Hướng sửa gốc (thử Playwright/WebKit mới hơn, tái hiện ngoài app rồi báo lỗi WebKit) để PR riêng.
- PR `codex/m3-followups-2` (PR #16) từ main `53fa7e5`; quyết định ghi ở DECISIONS (mục sau review PR #14, PR #15 và PR #16):
  - `162af1b` và bản sửa F4 (review PR #14 mục F2, review PR #16 mục F4): `build-pwa` kiểm `.vite`, icon bắt buộc, đọc template, tên và bản ghi shell trước bất kỳ thao tác ghi, đổi tên hay xoá nào; việc dời `.vite/manifest.json` sang `client-manifest.json` và xoá `.vite` chỉ chạy ở đầu pha ghi, nên dừng ở bất kỳ kiểm nào cũng giữ nguyên output của bước build (kể cả `.vite`). Kiểm âm bằng script tạm (7 ca lỗi gồm ca G fresh-build thiếu icon giữ nguyên `.vite/manifest.json` và chưa tạo `client-manifest.json`, cộng ca D chạy lại sạch): script mới đạt cả 8 ca; script của `main` (`53fa7e5`) và của `116edc3` đều fail ca G vì đã dời `.vite/manifest.json` trước khi kiểm icon.
  - `64f40bc` và bản sửa F6 (review PR #14 mục F1, việc splash chưa chặn bàn phím, review PR #16 mục F6): `<main>` có `inert` khi tiến độ khởi động < 1, splash nằm ngoài `main`. Unit `sceneLifecycle` mới: scene đã tương tác rồi mất context thì splash hiện lại. E2e `startup-gate`: kiểm Tab không tới shell lúc splash che cả ở lần khởi động đầu và sau khi mất context từ trạng thái đã tương tác, đồng thời kiểm dương Tab tới shell sau khi `ready` ở cả hai lượt. Đạt local trên chromium, firefox, webkit (9/9). Đột biến bỏ reset splash: unit mới và e2e fail; đột biến bỏ `inert`: e2e fail ở bước Tab trên cả chromium, firefox và webkit. Hai giới hạn còn lại ghi vào BACKLOG (P3): focus rơi về `body` khi `inert` bật lại, và listener `keydown` trên `window` của `src/engine/life/pov.ts:541` vẫn nhận phím khi phục hồi bị che ở chế độ đi bộ/đi xe.
  - `d0ea22c` (review PR #15 mục N1, N7): `load-benchmark` ghi `serviceWorkerThrottled` cho từng mẫu theo `browserContextId` của trang và của worker; kết luận qua `scripts/load-verdict.mjs`: không có mẫu, mẫu không chịu độ trễ, mẫu warm mà worker của chính context chưa throttle, hoặc có bất kỳ lỗi gắn/throttle worker nào thì `NOT_VERIFIED`. Report vẫn ghi trước khi script dừng với lỗi, nay với kết luận `NOT_VERIFIED`. `startup-timing` dừng với `STARTUP_MARKS_MISSING` khi một lượt thiếu FCP, khung đầu, đủ biến thể hoặc sẵn sàng, nên trung vị không còn bỏ giá trị; chú thích đổi thành "đã gửi biên dịch" như README. 4 unit test mới; đột biến bỏ kiểm worker theo context và bỏ kiểm lỗi throttle: mỗi đột biến làm test tương ứng fail.
  - `ede6b60` (review PR #15 mục N4): chọn driver tách ra `scripts/renderer-driver.mjs` và ghi thêm `driverMatch` (`DEVICE_ID`, `VENDOR_UNIQUE`, `NONE`); renderer có device ID mà không khớp GPU nào thì không lấy driver theo hãng. 3 unit test; đột biến bỏ kiểm này làm test tương ứng fail. Renderer trong bằng chứng 02/11 có device ID khớp GTX 1660 Ti, nên driver khi đó đã lấy theo device ID; quy tắc mới cho cùng kết quả.
  - Câu chữ (review PR #15 mục N3, N5, N6; review PR #16 mục F2, F3, F5): log này, BACKLOG, AUDIT_PACKET, M3 runbook và README evidence 02/11 (thêm giới hạn: CDP throttle theo từng target; 2/17 tài nguyên warm đi mạng qua worker; raw ghi trước khi có kiểm theo context; gắn nhãn "suy luận" cho kết luận từ stack không symbol và tách rõ số bộ nhớ từng run). Raw và hash không đổi.
- Chạy thử harness sau sửa ở `ede6b60` trên máy này (không phải bằng chứng, không lưu raw): `load-benchmark` gắn và throttle worker ở 6/6 context, mọi mẫu `serviceWorkerThrottled: true`, 0 lỗi, bốn kết luận MET, `driverMatch: DEVICE_ID`; `startup-timing` 2 lượt có đủ bốn mốc.
- CI và review ở head `116edc3` của PR #16 (review PR #16 mục F1):
  - Run `41424788589` lần 1: quality, Chromium, Firefox đạt; WebKit 1 fail, 123 pass, 1 skip ở bài H6 20 vòng (vòng 15/20, bước mở gói `tests/e2e/h6-completion.spec.ts:357` → `:138`). Trace có "WebKit encountered an internal error" và "WebSocket network error: Network process crashed." 1,6 s sau `setInputFiles`, kèm `[vite] server connection lost` rồi trang reload về `/`; `H6_DURATION` lúc fail là 46.877 ms, baseline `de71732` cùng run đạt 70.828 ms. Đúng dấu hiệu crash trình duyệt nên chạy lại 1 lần theo §5.1 (ghi chú ở comment PR #16).
  - Run `41424788589` lần 2 (`gh run rerun --failed`, job WebKit `125218812745`): 124 pass, 1 skip, không crash, nhưng `H6_WEBKIT_GATE_NOT_MET` với 71.768 ms > 70.000 ms; baseline `de71732` cùng run timeout ở 91.976 ms (runner Xeon 8370C, chậm hơn Xeon 8573C của lần 1; thời gian job WebKit 15,9 phút so với 11,7 phút). Đây là dấu hiệu khác lần 1 nên tính là lỗi thật và dừng rerun trên head `116edc3` theo §5.1, §5.6.
  - Review độc lập `53fa7e5..116edc3`: `MERGE_BLOCKED` với 6 mục F1–F6 (F1 CI đỏ; F2 dải bộ nhớ `WPEWebProcess` 2.528.980–2.999.628 KiB; F3 quy tắc rerun WebKit cần chuẩn bằng chứng trace, giới hạn 1 lần/head, bảng đếm dồn và chốt Q2; F4 `build-pwa` dời `.vite/manifest.json` trước kiểm cuối; F5 gắn nhãn suy luận và ghi rõ run của số 5.036 MB; F6 bổ sung kiểm Tab sau mất context và sau `ready`, đột biến trên cả 3 trình duyệt, ghi BACKLOG 2 mục P3). Toàn bộ F1–F6 được xử lý ở `a13f16f`, `4ee41f5`, `15ab951`.
  - CI `42520453329` ở `15ab951` (09/11/2026): job `quality` đạt; ba job trình duyệt dừng ở bước `bun x playwright install --with-deps` vì GitHub Actions vừa đổi `ubuntu-latest` sang Ubuntu 26.04.1 (`ubuntu26.04-x64`), còn Playwright 1.58.2 báo `Cannot install dependencies for ubuntu26.04-x64 with Playwright 1.58.2!`. Pin `runs-on: ubuntu-24.04` trong `.github/workflows/ci.yml` (quyết định T13 ở DECISIONS) để giữ nguyên môi trường Ubuntu 24.04 LTS như các run trước.

## 09/11/2026 — Hermes tiếp quản: merge PR #16 và hoàn tất M4 (`READY_TO_DEPLOY_NOT_DEPLOYED`)

- Tiếp quản từ gói bàn giao 06/11 (bản 2 ngày 09/11): kiểm 32/32 tệp khớp SHA-256 trong `MANIFEST.txt`, kiểm trạng thái thật của các worktree và GitHub khớp bàn giao (`main` `53fa7e5`, PR #16 mở ở `116edc3`, `_tmp/wt-m4` ở `a356b34`).
- Merge PR #16 `codex/m3-followups-2`:
  - Head cuối `4406a10b870f07df0e9ca116958ae2428d17b9d7` đạt CI `42521896358` 4/4 (`quality` đạt; Chromium 125 pass + PWA production 5 pass; Firefox 74 pass/51 skip; WebKit 124 pass/1 skip, H6 55.533 ms < 70.000 ms, baseline `de71732` cùng run 71.811 ms, −22,67%).
  - Review delta độc lập ở phiên mới chỉ đọc (`116edc3..4406a10`, đối chiếu cả `53fa7e5..4406a10`): F1–F6 và T13 FIXED, C1–C7 FIXED/OK, 0 finding mới, `VERDICT: MERGE_OK`. Gitleaks `53fa7e5..4406a10` (9 commit) sạch.
  - Cập nhật thân PR, merge bằng `gh pr merge 16 --merge --match-head-commit 4406a10b870f07df0e9ca116958ae2428d17b9d7` thành `dab9d3b4ae3f7e5e9250e5e1aab6afa2bf356454` lúc 08/11/2026 22:29:58Z. CI push `main` `42530523502` đạt 4/4 (WebKit H6 50.393 ms < 70.000 ms, baseline cùng run 60.564 ms, −16,79%; 124 pass, 1 skip). Kiểm `git merge-base --is-ancestor`, xoá nhánh remote/local `codex/m3-followups-2`, đăng biên nhận ở comment PR #16 và dọn worktree `_tmp/wt-fu2` (gỡ junction `node_modules` trước).
- PR M4 `codex/m4-runbook` (từ `a356b34`, merge `origin/main` `dab9d3b` bằng `b9943a0`; quyết định ghi ở DECISIONS):
  - `8ed460a`: `scripts/private-workerd-smoke.mjs` đọc trực tiếp `compatibility_date` và `compatibility_flags` từ `wrangler.private.jsonc` (yêu cầu JSON thuần không comment), kiểm định dạng lịch hợp lệ, từ chối cờ lạ hoặc ngày mới hơn ngày `workerd` cục bộ hỗ trợ, và ghi các trường này vào `workerd-smoke.json`. Kiểm âm 5 ca cấu hình lỗi (`comment`, `future`, `overflow`, `flags`, `missing`) đều bị từ chối đúng mã lỗi.
  - `61d3cd3`: `src/test/private-checklist.test.ts` khoá tập khoá được phép trong `wrangler.private.jsonc` (không account, domain, secret, storage hay logging), kiểm `public/robots.txt` chặn toàn bộ crawler, và kiểm `scripts/private-deploy.mjs` từ chối `--deploy` khi có `CI=1` cũng như tham số lạ. Đột biến bỏ guard `CI` trong `scripts/private-deploy.mjs` làm test fail ngay.
  - `b9da569`: hoàn tất `docs/PRIVATE_DEPLOY_RUNBOOK.md` với trạng thái `READY_TO_DEPLOY_NOT_DEPLOYED`, hướng dẫn bước 6 smoke production tuỳ chọn (`scripts/private-production-smoke.ts`), mục analytics không cookie mặc định Tắt, các bước cấu hình Access/secret/kiểm sau deploy/rollback đủ để chủ dự án tự làm, và bảng kiểm riêng tư 10 mục từ roadmap §10.
  - Cổng local trên Windows: `check-private-runtime.mjs` (dry-run Wrangler 4.151.3 + Workerd 1.20261019.1 native 4 nhóm kiểm, `compatibilityDate: 2026-06-01` ≤ `2026-10-19`, 0 outbound bất ngờ), `bun run check` (426 unit + 1 bài CPU, 50 pipeline, build, bundle), kiểm âm smoke 5/5 và đột biến deploy guard đạt. Không đăng nhập Cloudflare hay Google, không deploy. Chốt M4 `DONE` (`READY_TO_DEPLOY_NOT_DEPLOYED`).

## 09/11/2026 — Merge PR #17 (M4, T14) và P8/P9 lần đo 1

- Merge PR #17 `codex/m4-runbook`:
  - Head `ab0b16800aefaf39adb27ae13d25e7839ad59545`. Cổng local: `bun run check` (426 unit + 1 CPU, 50 pipeline, build, bundle 224.482 gzip < 250.000), `check-private-runtime.mjs` (Wrangler 4.151.3 dry-run + Workerd 1.20261019.1 4/4), kiểm âm compatibility 5/5, đột biến khoá `CI` làm `private-checklist.test.ts` fail, `test:production` 5/5, gitleaks `dab9d3b..HEAD` sạch, quét riêng tư chỉ dương tính giả đã biết.
  - CI `pull_request` `42532756267`: 3/4. WebKit 124 passed / 1 skipped, H6 64.897 ms < 70.000 ms, baseline `de71732` `timedOut` 92.395 ms trên AMD EPYC 7763 → `H6_WEBKIT_GATE_NOT_MET` vì `changePct: null`. Không có bài fail, không có dấu crash.
  - T14 ([DECISIONS](DECISIONS.md)): không rerun, không commit vô nghĩa, không nới ngưỡng/timeout, đúng một `workflow_dispatch` độc lập trên cùng head. CI `42539034661` đạt 4/4: WebKit baseline 70.724 ms (AMD EPYC 9V74), H6 54.642 ms, −22,74 %, 124 passed / 1 skipped. Cả hai run đều `attempt 1`; `git diff dab9d3b..ab0b168 -- playwright.config.ts .github package.json bun.lock vite.config.ts` rỗng.
  - Review delta độc lập phiên mới chỉ đọc (`dab9d3b..ab0b168`): `VERDICT: MERGE_OK`, C1–C7 OK, không finding P0/P1/P2/P3 mới. Merge bằng `gh pr merge 17 --merge --match-head-commit ab0b16800aefaf39adb27ae13d25e7839ad59545` thành `9f0639ea7ca7766b83cb94b9b2bfd5ddbdbec4ca` lúc 09/11/2026 00:35:39Z. CI push `main` `42541032040` 4/4 (WebKit H6 55.429 ms, baseline cùng run 72.579 ms, −23,63 %, 124 passed / 1 skipped). Xoá nhánh remote `codex/m4-runbook` sau `git merge-base --is-ancestor`; biên nhận ở comment PR #17. M4 `DONE` — `READY_TO_DEPLOY_NOT_DEPLOYED`, không deploy.
- P8/P9 lần đo 1 (nhánh `codex/m2-controls-attribution`, harness `1423f104e1ea2bcfc19db4b64c15fbbf944a0dec`):
  - Áp `patches/controls-attribution.patch`: `pause(16)` quay trên đồng hồ đơn điệu thay `page.waitForTimeout(16)`, observer long-animation-frame, timestamp `pointermove`, `endFrames` chờ 2 rAF, đếm `longFrames`. Chỉ đổi harness, không đổi app hay ngưỡng. `node --check` và Prettier đạt.
  - Dev server Vite trên loopback cổng 4196 với `VITE_BUILD_SHA` trùng full SHA harness; `harnessTreeClean: true`, `sourceSha` khớp, `REAL_GPU` (GTX 1660 Ti, driver 32.0.16.1074, Chrome 157.0.8103.38, DPR 1), `errors: []`.
  - P8 30 vòng `MET`: 420/420 thao tác < 100 ms (max 45,9 ms), 1.380/1.380 khoảng kéo ≤ 50 ms (p50 27,6 ms, max 42,1 ms), 0 khung dài, 0 link chương trình mới. P9 30 vòng `MET`: 60/60 mẫu < 100 ms, cold p50 51,7 ms / p95 72,3 ms / max 72,7 ms, warm p50 34,05 ms / p95 46 ms / max 51 ms, 2 `longFrames` ở cold chỉ để quy nguyên nhân. Raw và README: [real-gpu-2026-11-09](assets/qa/codex/m2/real-gpu-2026-11-09/README.md). Lần đo 1 theo §5.6 (T8); không xác nhận toàn vòng đời P8.
  - Cổng local trên head harness: `bun run check` (426 unit + 1 CPU, 50 pipeline, build, bundle 224.483 gzip < 250.000), `test:production` 5/5, Prettier, quét riêng tư 0 finding, gitleaks `9f0639e..HEAD` sạch.
  - Biên nhận, CI và review của PR #18 (`codex/m2-controls-attribution`, head cuối `3fd2a0087ef9e5896ccbcce951fb7124446ad47c`):
    - CI `pull_request` `42546213836` lần 1 đỏ 3/4: `e2e-full-webkit` 123 pass / 1 skip / 1 fail ở `h6-completion.spec.ts:138` (`openPackage`), baseline cùng runner `de71732` đạt 60.894 ms, `changePct -27,32 %`. Trace của bài fail có `WebKit encountered an internal error`, `WebSocket network error: Network process crashed.` và `[vite] server connection lost` ngay sau `setInputFiles` — đúng Q2(a) (khác T14 vì ở đây có bài fail). Áp đúng 1 rerun `gh run rerun 42546213836 --failed` theo Q2(b) (T15/N4): lần 2 đạt 4/4 (WebKit 124 pass / 1 skip, H6 58.921 ms < 70.000 ms, baseline 71.737 ms, `-17,87 %`). Không đẩy commit rỗng trên `3fd2a00` để ghi bảng đếm dồn.
    - Review độc lập #1 trả `MERGE_BLOCKED` riêng ở C1 do chính đề bài review gộp nhầm hai họ SHA (`BENCH_SOURCE_SHA` / HUD SHA `1423f104...` và `scriptSha256` `a28194b9...`), còn C2–C6 đều PASS và CI lần 2 đã kiểm 4/4. Không sửa tệp hay đẩy commit mới; đăng ghi chú N5/T16 và phát lại 1 phiên review độc lập chỉ đọc trên **cùng head không đổi** `3fd2a00` với C1 đã tách hai họ SHA → `VERDICT: MERGE_OK` (C1–C5 PASS; C6 chỉ WARN vì máy local không cài binary `gitleaks`, nhưng bước `check:secrets` trên CI `quality` xanh; cổng local Bun 1.4.3 pin đạt hết 426 + 1 + 50 test, build, bundle 224.484 < 250.000; Bun hệ thống 1.3.14 dừng ở `pipeline/bun.lock` `lockfileVersion: 2` là lệch toolchain đã có ở base `9f0639e`).
    - Merge bằng `gh pr merge 18 --merge --match-head-commit 3fd2a0087ef9e5896ccbcce951fb7124446ad47c` thành `ee2322f4abbb1711c0c6a082ddced5a8001c8ab7` lúc 09/11/2026 02:47:55Z. CI push `main` `42552896266` đạt 4/4 (WebKit H6 48.485 ms < 70.000 ms, baseline cùng run 58.800 ms, −17,54 %, 124 pass / 1 skip). Kiểm ancestor, xoá nhánh remote `codex/m2-controls-attribution`, đăng biên nhận ở comment PR #18.

## 09/11/2026 — Công cụ bộ nhớ GPU cấp adapter cho Firefox và gói audit cuối §7–§8

- Nhánh `codex/m2-gpu-adapter` từ `ee2322f`, commit harness `c53bddc9c338f5945e61f03809bb6902e8491d72` (quyết định T17, T18 ở [DECISIONS.md](DECISIONS.md)):
  - `scripts/windows-gpu-memory.ps1` thêm `-Mode baseline` (chụp `GPUAdapterMemory DedicatedUsage` đỉnh giữa các LUID + `nvidia-smi memory.used` trước khi mở trình duyệt) và `-Mode sample` (ghi mỗi giây cả WDDM per-process, adapter và `nvidia-smi`; đánh dấu `perProcessReliable: false` khi tổng per-process > `1,05 ×` tổng adapter; kiểm chéo `adapterMatchesNvidia`; không ghi PID/tên máy). `scripts/desktop-benchmark.mjs` chạy baseline trước `launchBenchmark`, giữ nguyên ngân sách `350.000.000` byte, và chỉ đặt `midBudgetStatus = "MET"` khi `adapterUpperBoundBytes ≤ 350.000.000`, ngược lại `NOT_VERIFIED`.
  - Đo trên GPU thật GTX 1660 Ti (driver `32.0.16.1074`, DPR 1, 1440×900, Vite dev server cổng 4196 với `VITE_BUILD_SHA` khớp HUD, `harnessTreeClean: true`, `errors: []`, `externalHosts: []`), chi tiết và hash ở [gpu-adapter-2026-11-09](assets/qa/codex/m3/gpu-adapter-2026-11-09/README.md):
    - Hiệu chuẩn Chrome `157.0.8103.38`: baseline adapter `1.064.042.496` B / `1.007` MiB, đỉnh `1.221.566.464` B / `1.157` MiB → cận trên delta `157.523.968` B (`150,23` MiB) khớp `nvidia-smi` `+150` MiB (`adapterMatchesNvidia: true`), per-process đỉnh `190.656.512` B (`perProcessReliable: true`) → `midBudgetStatus: MET`; cả 4 kịch bản đạt hình học/khung/FPS.
    - Firefox `146.0.1` (lần đo 1/3 theo §5.6): baseline adapter `1.064.812.544` B / `1.008` MiB, đỉnh `1.426.546.688` B / `1.352` MiB → cận trên delta `361.734.144` B (`344,98` MiB) khớp `nvidia-smi` `+344` MiB (`adapterMatchesNvidia: true`), trong khi WDDM per-process lại trôi lên `22.944.378.880` B (`perProcessReliable: false`). Đỉnh cận trên vượt ngân sách 350 MB đúng `11.734.144` B (`+3,35 %`) chỉ ở mẫu #6/#8/#9 rồi giữ ở 310,2–334,3 MB tới cuối bài → xếp **`NOT_VERIFIED`** thay cho nhãn `NOT_MET` cũ (vốn dựa trên counter hỏng 23 GB). FPS p50 đạt cả 4 kịch bản (74,48–132,93 ≥ 55); `frameBudget` đạt 3/4 kịch bản và có 1/600 khoảng ở `storm-active-details` bằng 63 ms > 50 ms (p50 13 ms, p95 18 ms; lượt 31/10 không gọi `nvidia-smi` mỗi giây đạt 4/4 `frameBudget` với max 22–36 ms).
- Chốt trạng thái các milestone theo vạch đích §7 (T18): M0–M4 `DONE` (`M4` giữ `READY_TO_DEPLOY_NOT_DEPLOYED`), M5 `PARTIAL` có lý do hợp lệ (dữ liệu khu thật mặc định "Không", `REAL_WORLD_NOT_VERIFIED`); hoàn tất `docs/AUDIT_PACKET.md` theo đủ 7 đầu mục của §8. Sau khi PR này qua cổng local, CI 4/4 trên đúng head, review độc lập `MERGE_OK`, merge vào `main` và CI push `main` đạt 4/4: đóng băng `main`, tạo và push tag `audit/2026-11-09` trên đúng full SHA merge commit cuối, cập nhật callout trang điều phối Notion và báo `READY_FOR_FINAL_AUDIT`.

## Application freeze — PR #22 and T21 (11/11/2026)

- PR #21 merged at `8cff23444739135898d94f47b6408156321b08c2`; PR CI `42879983796` and main CI `42882952454` passed 4/4; independent review `MERGE_OK`.
- PR #22 reviewed head `f617ec988cd7bc319784a9a5f1ac04f6460e370e`; independent review `MERGE_OK`. Exact-head PR CI `42919226343` passed 4/4. Merge commit `e4a9b9b3b45680d56ba1415965ad85f3e9a0e1fa`; post-merge main CI `42920498616` passed 4/4.
- Immutable application tag `audit/2026-11-11` contains the synthetic-only application snapshot at the time it was frozen. No deployment or Publish; this separate OSM update is on its own branch.
- Gói B tại clean code SHA `cfbb1f4b610b7a3a9ad4240ca0bc68c402f078d1`: shader startup `6/6`, PWA alertdialog keyboard regression, PWA production 5/5. Local quality: 433 unit plus CPU test 1/1, pipeline 50/50, typecheck/lint/build/bundle; shell gzip 123,262 B. E2E `CI=1 REQUIRE_WEBGL2=1`: 55 passed, 2 Chromium-CDP-only skips, 0 failed; nonblank pixel render verified on Chromium/Firefox/WebKit. Workerd 4/4 checks.
- T21 run 2 is on the same clean code SHA `cfbb1f4`; Chrome 157.0.8103.50 headed / GTX 1660 Ti / driver 32.0.16.1074 / DPR 1. All four scenarios passed; adapter delta `172,969,984 B`, `nvidia-smi +171 MiB`, `MET`. Attempt 1 (`802,377,728 B`) remains `NOT_VERIFIED` due to other GPU processes sharing the adapter.
- T21 artifact and hashes: [receipt](assets/qa/codex/m5/polished-home-gpu-2026-11-11/README.md). The receipt contains only the synthetic fixture and its benchmark evidence; it does not cover the OSM neighborhood. `REAL_WORLD_NOT_VERIFIED` remains.

## Receipt-only audit correction (11/11/2026)

The receipt-only correction reconciles stale pre-merge language in `AUDIT_PACKET.md`, `BACKLOG.md`, `CODEX_LOG.md`, and `DECISIONS.md`. It changes no runtime code and does not alter the application freeze tag. Require independent review, exact-head PR CI and post-merge main CI 4/4; record the final PR/head/merge/CI receipts in a separate annotated tag. No deployment or Publish.
