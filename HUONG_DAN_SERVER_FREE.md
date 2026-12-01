# CoroPinyin v4 — Hướng dẫn cắm server FREE phục vụ 1000+ user dán link YouTube

## 1. Vì sao bản local không bao giờ lỗi mà bản web lại lỗi?

Bản local trên máy bạn lấy phụ đề bằng **IP nhà bạn (IP dân cư)** + thư viện
`youtube-transcript-api`. YouTube không chặn IP dân cư.

Bản web cũ chạy trên Vercel (IP trung tâm dữ liệu AWS) và gọi API của YouTube
**thiếu `INNERTUBE_API_KEY` + dùng client đời cũ** → YouTube trả
`LOGIN_REQUIRED` ("xác nhận bạn không phải robot") cho gần như mọi video.
Một số nguồn dự phòng trong bản cũ cũng đã chết (Tactiq giờ đòi đăng nhập 401,
youtubetranscript.com chỉ còn trang rỗng).

## 2. Bản v4 đã sửa những gì?

**Lấy phụ đề (api/youtube_extract.js viết lại hoàn toàn)** — đua song song, nguồn nào ra phụ đề tiếng Trung trước thì thắng:

1. **Cách của chính `youtube-transcript-api`** (đúng công thức bản local):
   tải trang xem video → rút `INNERTUBE_API_KEY` → gọi player bằng client
   ANDROID 20.10.38 → lấy đúng đường link phụ đề có chữ ký. Đây là thay đổi
   quan trọng nhất: vượt qua `LOGIN_REQUIRED` ngay trên IP của Vercel.
2. **Server tự host miễn phí của bạn** (mục 4) — nếu bạn cắm.
3. **Invidious / Piped công cộng** (IP của chúng khác IP Vercel).
4. Video có phụ đề nhưng **không có tiếng Trung** → tự lấy bản dịch tiếng
   Trung của YouTube (`tlang=zh-Hans`); nếu YouTube giới hạn (429) thì hệ
   thống **tự dịch bằng Google Translate từng câu, giữ nguyên 100%
   timestamp** — nên hầu như video nào có phụ đề cũng học được.
5. **Supadata** (chìa khóa bạn đã có, còn ~90 credit) chỉ dùng làm phao cuối
   cùng, chế độ "zero-waste": tối đa 1–2 lượt gọi/video, hỗ trợ nhiều key
   cách nhau bằng dấu phẩy để xoay vòng.

Mọi kết quả thành công được **Vercel CDN cache 30 ngày**: 1000 user xem cùng
1 video = chỉ tốn đúng 1 lần lấy phụ đề. User mở lại video đã lưu trong thư
 viện thì tốn 0 lần gọi (đã lưu trên máy user).

**Lệch sub (đã sửa dứt điểm):**
- Bản cũ dịch bằng cách **gộp 15 câu thành 1 cục** gửi Google Translate rồi
  tách theo dấu xuống dòng. Google hay nuốt/gộp dòng → nghĩa tiếng Việt bị
  **dịch sang câu khác, lệch dây chuyền cả đoạn**. Bản v4 dịch **từng câu
  một** qua endpoint mới `/api/translate_batch`, cam kết 1 câu Trung → đúng
  1 câu Việt, timestamp không đổi 1 mili-giây. Dịch **toàn bộ video** (bỏ
  giới hạn 60/120/300 câu như bản cũ) và lưu lại vào thư viện của user.
- Sub Linglass lệch với sub gốc do bộ máy đồng bộ cũ **chỉ tiến, không lùi**:
  kéo thanh thời gian về phía trước hoặc gặp đoạn nghỉ là Linglass kẹt ở câu
  cũ. Bản v4 tính lại câu hiện tại từ thời gian thực mỗi 50ms (kể cả khi
  đang pause mà kéo thanh trượt), khử trùng lặp kiểu "cuộn cửa sổ" của phụ
  đề tự động và chặn end không cho chồng lên câu sau.
- Vẫn còn lệch nhẹ do chính video? Vào **Tùy chỉnh Linglass → "Lệch đồng bộ
  sub"** chỉnh ±0.25s (mặc định 0s là chuẩn theo timestamp gốc YouTube).

## 3. Deploy bản v4 lên Vercel (2 phút)

Cách 1: chạy file `DEPLOY_LEN_VERCEL.bat` trong gói này (như cũ).

Cách 2: vào vercel.com → project `coropinyin` → kéo-thả cả thư mục này lên
mục Deployments, hoặc `npx vercel --prod` trong thư mục này.

Sau khi deploy, vào **Settings → Environment Variables** kiểm tra/thêm:

| Biến | Giá trị | Bắt buộc |
|---|---|---|
| `SUPADATA_API_KEY` | Key ở supadata.ai (nhiều key cách nhau bằng dấu `,`) | Nên có (phao cuối) |
| `CUSTOM_TRANSCRIPT_BACKEND_URL` | Link server free ở mục 4, nhiều link cách nhau bằng dấu `,` | Nên có (không giới hạn) |
| `SUPADATA_ALLOW_GENERATE` | `true` nếu muốn Supadata tự nghe & tạo phụ đề cho video **không có bất kỳ phụ đề nào** (tốn nhiều credit hơn) | Không |
| `GOOGLE_CLIENT_ID`, `STRICT_PAYMENT_MODE`, `ADMIN_SECRET` | Giữ nguyên như cũ nếu đang dùng | Không |

Đổi biến xong nhớ bấm **Redeploy** ở tab Deployments.

## 4. Cắm server FREE không giới hạn (chọn 1, cắm cả 2 càng chắc)

### Cách A — Máy tính nhà bạn + Cloudflare Tunnel (KHUYẾN NGHỊ NHẤT)

Đây chính là bản local "không bao giờ lỗi" của bạn, chỉ thêm 1 đường hầm
HTTPS miễn phí để Vercel gọi vào:

1. Bật server local của bạn như mọi khi (cổng 8765).
2. Chạy file `BAT_CLOUDFLARE_TUNNEL_FREE.bat` trong gói này → nó hiện 1 link
   dạng `https://xxxx.trycloudflare.com`.
3. Dán link đó vào biến `CUSTOM_TRANSCRIPT_BACKEND_URL` trên Vercel →
   Redeploy.

Lưu ý thật: link trycloudflare **đổi mỗi lần chạy lại** file BAT (muốn link
cố định thì tạo Named Tunnel bằng tài khoản Cloudflare miễn phí + 1 tên
miền). Máy tính tắt thì cách A ngừng, nhưng web vẫn còn 3 lớp còn lại +
cách B dưới đây.

### Cách B — HuggingFace Spaces (miễn phí, không cần bật máy nhà)

1. Vào huggingface.co → New Space → đặt tên, chọn **Docker** → Create.
2. Upload **toàn bộ file trong thư mục `free_backend_huggingface/`** của gói
   này (`app.py`, `requirements.txt`, `Dockerfile`) lên Space đó.
3. Đợi Space build xong (vài phút), link của bạn dạng
   `https://<ten-ban>-<ten-space>.hf.space`.
4. Dán link đó vào `CUSTOM_TRANSCRIPT_BACKEND_URL` (sau dấu phẩy nếu đã có
   link cách A) → Redeploy.

Space free sẽ "ngủ" khi không ai dùng; lần gọi đầu tiên đánh thức mất
~20 giây — code Vercel đã chờ sẵn 25 giây cho trường hợp này. Thư mục đó
cũng có sẵn `render.yaml` nếu bạn muốn deploy lên Render free thay thế.

Backend này lấy phụ đề bằng 3 tầng: `youtube-transcript-api` → dịch tự động
sang tiếng Trung bằng chính YouTube → `yt-dlp`. Có sẵn cache trong bộ nhớ.

## 5. Giới hạn thật (nói thẳng)

- Video **không có bất kỳ phụ đề nào** trên YouTube (kể cả tự động): không
  dịch vụ miễn phí nào lấy được "phụ đề gốc" vì nó không tồn tại. Web sẽ báo
  rõ mã `NO_CAPTIONS` và hướng user sang tab **Tải MP3/MP4** (AI nghe tạo
  phụ đề) hoặc **Dán bản chép lời** — đúng như bản local.
- YouTube thỉnh thoảng giới hạn theo đợt (429) với 1 nguồn nào đó; kiến trúc
  4 lớp + cache 30 ngày khiến user gần như không bao giờ chạm vào giới hạn.
- Vercel gói Hobby giới hạn băng thông/function; với cache CDN 30 ngày cho
  cả trang web lẫn phụ đề, 1000 user học các video phổ biến là thoải mái.
  Nếu sau này user tăng mạnh và nhiều video lạ, chi phí thật duy nhất có
  thể phát sinh là credit Supadata — lúc đó cắm thêm key hoặc bật cách A/B.

## 6. Đã kiểm thử những gì? (xem TEST_REPORT.md)

Chạy thật toàn bộ hệ thống trên server local với 8 video thật: 7/8 lấy phụ
đề thành công (0,5–12 giây), 1 video còn lại được yt-dlp xác nhận là **thật
sự không có phụ đề** và web trả đúng mã NO_CAPTIONS thay vì báo lỗi chung
chung như bản cũ (bản live cũ: 4/6 video mẫu lấy thất bại).
