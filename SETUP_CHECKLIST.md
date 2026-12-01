# Checklist Triển Khai CoroPinyin SaaS (0đ/tháng)

Tài liệu hướng dẫn từng bước cấu hình hạ tầng Free Tier cho **CoroPinyin** (`https://coropinyin.vercel.app`) trước khi bấm **Redeploy** trên Vercel.

---

## 1. Cấu hình Supabase Free (Auth + Database + Shared Cache)

1. Tạo project miễn phí trên [Supabase Dashboard](https://supabase.com/dashboard).
2. Vào **SQL Editor** → **New query** → dán toàn bộ nội dung file [`supabase/schema.sql`](./supabase/schema.sql) → bấm **Run**.
   - Tạo đủ 6 bảng kèm RLS bảo mật: `profiles`, `video_transcripts`, `user_videos`, `user_vocab`, `orders`, `guest_daily_usage` và trigger tự động `handle_new_user`.
3. Vào **Authentication → Providers**:
   - **Email:** Bật sẵn (có thể tắt *Confirm email* tạm thời nếu muốn user đăng ký vào học ngay không cần bấm mail xác nhận, hoặc giữ nguyên nếu muốn xác thực mail).
   - **Google:** Bật và điền `Client ID` + `Client Secret` từ Google Cloud Console. Ở Google Cloud Console, thêm **Authorized redirect URI** là URL callback Supabase hiển thị (dạng `https://<project-ref>.supabase.co/auth/v1/callback`).
4. Vào **Authentication → URL Configuration**:
   - **Site URL:** `https://coropinyin.vercel.app`
   - **Redirect URLs:** Thêm `https://coropinyin.vercel.app` và `https://coropinyin.vercel.app/**`.
5. Vào **Project Settings → API** copy 3 giá trị:
   - `Project URL` → dùng cho `SUPABASE_URL`
   - `anon` (`public`) key → dùng cho `SUPABASE_ANON_KEY`
   - `service_role` (`secret`) key → dùng cho `SUPABASE_SERVICE_ROLE_KEY` (**tuyệt đối chỉ đặt trên Vercel Env, không lộ ra frontend**).

---

## 2. Deploy YouTube Transcript Backend trên Render.com Free (Chống Sleep)

1. Vào [Render Dashboard](https://dashboard.render.com) → **New + → Web Service** (hoặc **Blueprint** trỏ tới `transcript-backend/render.yaml`).
2. Cấu hình:
   - **Root Directory:** `transcript-backend`
   - **Runtime:** `Docker`
   - **Instance Type:** `Free` (750h/tháng)
3. Sau khi deploy thành công (VD: `https://coropinyin-transcript.onrender.com`), kiểm tra:
   - `GET https://<domain-render>/health` trả về `{"status":"ok",...}`
   - `GET https://<domain-render>/extract?videoId=dQw4w9WgXcQ` hoạt động bình thường.
4. **Chống sleep 15 phút của Render Free:**
   - Vào [UptimeRobot](https://uptimerobot.com/) hoặc [cron-job.org](https://cron-job.org/) (đều miễn phí), tạo 1 HTTP monitor ping `https://<domain-render>/health` mỗi **10 phút**.
5. Lấy URL domain Render (không có dấu `/` ở cuối) điền vào biến `CUSTOM_TRANSCRIPT_BACKEND_URL` trên Vercel.

---

## 3. Cấu hình VietQR Động & Webhook Tự Động (SePay / Casso Free)

Hệ thống hỗ trợ chuẩn đơn hàng `COROxxxxxx` qua VietQR động (`img.vietqr.io`) và duyệt Premium ngay khi tiền về tài khoản:

1. Chuẩn bị thông tin tài khoản nhận tiền:
   - `BANK_ID`: Mã ngân hàng theo chuẩn VietQR (VD: `MB`, `VCB`, `TCB`, `ACB`, `BIDV`, `VPB`, `TPB`).
   - `BANK_ACCOUNT_NO`: Số tài khoản ngân hàng.
   - `BANK_ACCOUNT_NAME`: Tên chủ tài khoản in hoa không dấu (VD: `NGUYEN VAN A`).
2. Đăng ký tài khoản **SePay** (gói Free) và liên kết tài khoản ngân hàng trên:
   - Vào mục **Webhooks → Thêm Webhook**.
   - **URL Webhook:** `https://coropinyin.vercel.app/api/payment-webhook`
   - **Sự kiện kích hoạt:** Chỉ nhận giao dịch tiền vào (*Có tiền vào*).
   - **Chứng thực (Auth):** Chọn kiểu **API Key** và đặt header `Authorization: Apikey <WEBHOOK_SECRET>` (hoặc nhập đúng chuỗi bí mật trùng với biến `WEBHOOK_SECRET` trên Vercel).
3. *(Tùy chọn dùng Casso Free)*: Cài Webhook URL trỏ về `https://coropinyin.vercel.app/api/payment-webhook`, đặt **Secure Token** trùng với `WEBHOOK_SECRET`.

---

## 4. Khai báo Environment Variables trên Vercel & Redeploy

Vào **Vercel Dashboard → Project CoroPinyin → Settings → Environment Variables**, thêm đầy đủ các biến sau cho **Production** (và Preview nếu cần):

| Tên Biến | Bắt Buộc | Bảo Mật | Giá Trị Mẫu / Ghi Chú |
| :--- | :---: | :--- | :--- |
| `SUPABASE_URL` | Bắt buộc | Public + Server | `https://xxxxxxxxxxxx.supabase.co` |
| `SUPABASE_ANON_KEY` | Bắt buộc | Public + Server | `eyJhbGciOi...` (anon key của Supabase) |
| `SUPABASE_SERVICE_ROLE_KEY` | Bắt buộc | **Chỉ Server** | `eyJhbGciOi...` (service_role secret của Supabase) |
| `CUSTOM_TRANSCRIPT_BACKEND_URL` | Bắt buộc | **Chỉ Server** | `https://coropinyin-transcript.onrender.com` (hỗ trợ nhiều URL cách nhau dấu `,`) |
| `SUPADATA_API_KEY` | Tùy chọn | **Chỉ Server** | Key fallback cuối cùng khi mọi nguồn free đều lỗi (hỗ trợ nhiều key cách nhau `,`) |
| `BANK_ID` | Bắt buộc (QR) | Public qua `/api/config` | Mã ngân hàng VietQR (VD: `MB`, `VCB`, `TCB`, `ACB`) |
| `BANK_ACCOUNT_NO` | Bắt buộc (QR) | Public qua `/api/config` | Số tài khoản nhận tiền |
| `BANK_ACCOUNT_NAME` | Khuyên dùng | Public qua `/api/config` | Tên chủ tài khoản không dấu (VD: `NGUYEN VAN A`) |
| `WEBHOOK_SECRET` | Bắt buộc (QR) | **Chỉ Server** | Chuỗi bí mật ngẫu nhiên ≥ 24 ký tự dùng chung với SePay/Casso |
| `FREELLMAPI_KEY` | Bắt buộc (AI Pro) | **Chỉ Server** | Key từ FreeLLMAPI (hỗ trợ nhiều key cách nhau dấu `,`) |
| `FREELLMAPI_BASE_URL` | Tùy chọn | **Chỉ Server** | Mặc định: `https://api.freellmapi.com/v1/chat/completions` |
| `FREELLMAPI_MODELS` | Tùy chọn | **Chỉ Server** | Mặc định: `gpt-4o-mini,llama-3.3-70b-versatile,auto` |
| `ADMIN_SECRET` | Khuyên dùng | **Chỉ Server** | Mật khẩu bí mật dùng khi gọi API cấp License Key dự phòng (`POST /api/license`) |

Sau khi lưu xong toàn bộ Environment Variables:
- Vào tab **Deployments → ... → Redeploy** để Vercel nạp biến môi trường mới vào toàn bộ 10 API Serverless Functions.

---

## 5. Kiểm tra tự động sau khi chỉnh sửa code

Chạy bộ test tích hợp SaaS (kiểm tra cú pháp JS/Python, giới hạn 12 function Vercel Hobby, filter `>= 25%` Hán tự, Supabase cache + quota lock 3 video/ngày, VietQR + SePay/Casso webhook idempotency, AI Proxy gating, và rà soát bảo mật frontend):

```bash
node tests/verify_saas.mjs
```
