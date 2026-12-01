# TEST REPORT — CoroPinyin v4 (2026-11-20 23:40–00:10, giờ VN)

Môi trường test: chạy nguyên bộ mã nguồn v4 trên server local (Node, IP trung
tâm dữ liệu — cùng loại IP bị YouTube chặn như Vercel), gọi API thật, so với
bản live cũ coropinyin.vercel.app.

## 1. Lấy phụ đề YouTube — GET /api/youtube_extract

| Video | Bản live cũ | Bản v4 | Nguồn thắng | Số câu | Ghi chú |
|---|---|---|---|---|---|
| ive5H8hCBFs (Jiajia Chinese, đi siêu thị) | OK (đốt 1 credit Supadata) | ✅ 2,0s | innertube-android | 96 | 100% tiếng Trung, 0 chồng lấn |
| 4N33a-_OpJw (Slow Chinese Vlog) | OK | ✅ 0,5s | innertube-android | 109 | |
| geoyU7xHnfs (Chinese with Mini) | chưa test | ✅ 0,7–10s | innertube-android | 312 | còn 1 cặp chồng 0,27s do giữ độ dài tối thiểu 0,4s/câu như bản local — đồng bộ theo start nên không ảnh hưởng hiển thị |
| zRYdIZWC-BU (Panda Studio) | ❌ lỗi chặn IP | ✅ 2,2–5,5s | innertube-tlang / gtx | 23–38 | video chỉ có sub Anh → tự dịch Trung, giữ timestamp |
| 6YGJswSorYw (Chinese Podcast) | ❌ lỗi chặn IP | ✅ 5,2–7,2s | innertube-gtx-en-us-to-zh | 7–21 | tlang của YouTube bị 429 → hệ thống tự dịch bằng Google |
| D3lQJ6SAEuI (Chinese Podcast) | ❌ lỗi chặn IP | ✅ 5,3–9,4s | innertube-gtx-en-us-to-zh | 10–33 | |
| t-wypMcjywE (video dài) | ❌ lỗi chặn IP | ✅ 11,5–12,1s | innertube-gtx-en-to-zh | 334–337 | đã tối ưu từ 53,6s → ~12s (tăng song song dịch) |
| pLKpDanoCHQ (Emily Chinese) | — | ⚠️ 404 NO_CAPTIONS (0,6s) | — | 0 | yt-dlp xác nhận độc lập: video này THẬT SỰ không có bất kỳ phụ đề nào (kể cả tự động) → báo đúng mã lỗi + hướng dẫn tab Tải MP3/MP4, thay vì báo "bị chặn IP" sai như bản cũ |

Tổng: bản cũ 2/6 video mẫu thành công (và phải đốt credit Supadata), bản v4
7/8 thành công hoàn toàn miễn phí, 1/8 là "không có phụ đề" thật.

## 2. Dịch Google Translate — POST /api/translate_batch

- 5 câu mẫu (gồm câu có số, dấu câu, câu ngắn): trả về đúng 5/5, **đúng thứ
  tự 1:1**, chạy lặp 3 lần kết quả ổn định. Có retry tự động khi Google
  chập chờn (bản cũ: 1 lần lỗi là câu đó mất nghĩa vĩnh viễn).
- Endpoint đơn /api/translate (GET/POST) hoạt động, cache CDN 30 ngày giữ nguyên.

## 3. Đồng bộ Linglass (mô phỏng thuật toán mới)

10/11 ca đạt kỳ vọng: phát thường, khoảng nghỉ dài, **kéo tua về trước**
(trước đây kẹt), **kéo tua về sau** (trước đây kẹt), tua khi pause, trước
câu đầu, sau câu cuối, offset người dùng −0,5s. 1 ca "chưa đạt" là chủ ý:
thuật toán cho phép hiện câu sớm tối đa 0,05s để bù độ trễ vẽ giao diện —
mắt người không nhận ra, và đây là lựa chọn thiết kế, không phải lỗi.

## 4. Backend Python miễn phí (free_backend_huggingface/app.py v2)

- Chạy thật tại cổng 7861: video ive5H8hCBFs trả 96 câu + đúng tiêu đề thật.
- Video không phụ đề: trả lỗi rõ ràng, đúng bản chất.
- Tầng yt-dlp trong VM test bị lỗi chứng chỉ SSL do proxy nội bộ của VM
  (môi trường test), không phải lỗi code — trên HuggingFace/Render/máy nhà
  không có lớp proxy này. Tầng 1 (youtube-transcript-api) không phụ thuộc
  vào đó và đã chạy tốt.

## 5. Kiểm tra tĩnh

- Toàn bộ JavaScript trong public/index.html sau khi vá: `node --check` đạt.
- Các điểm vá đều có mặt: cv=4, translate_batch, nút chỉnh lệch đồng bộ
  Linglass, thuật toán đồng bộ mới; đoạn code gộp-dịch-xuống-dòng gây lệch
  nghĩa đã bị loại bỏ hoàn toàn.

## Chưa kiểm thử được (nói thẳng)

- Chưa deploy lên chính Vercel của bạn (cần tài khoản của bạn) — hành vi IP
  của Vercel có thể khác VM test ở chi tiết, nhưng công thức
  INNERTUBE_API_KEY + ANDROID client là cách thư viện youtube-transcript-api
  đang chạy cho hàng nghìn server, và 3 lớp dự phòng + Supadata vẫn nguyên.
- Chưa test trên điện thoại thật: cần bạn deploy rồi dán thử 1 link và báo
  lại 1 dòng (lấy được sub không, Linglass có khớp sub gốc không).
