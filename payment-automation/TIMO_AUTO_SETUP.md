# Hướng Dẫn Thiết Lập Tự Động Duyệt Tiền Timo 0đ (Cách 3: Gmail + Android MacroDroid)

Giải pháp chạy song song **2 luồng 0đ / không giới hạn số giao dịch/tháng** cho tài khoản **Timo Digital Bank by BVBank (`9021524171473` — `DAO VAN TOAN`)**:
- **Luồng Android MacroDroid:** Đọc thông báo đẩy app Timo → duyệt tự động sau **2–5 giây**.
- **Luồng Gmail Google Apps Script:** Đọc email biến động số dư Timo → dự phòng 24/7 ngay cả khi điện thoại tắt mạng, duyệt sau **15–60 giây**.
- Cả 2 cùng bắn vào `https://coropinyin.vercel.app/api/payment-webhook`. Hệ thống đã khóa chống cộng trùng (`markOrderPaidIfPending` trong database), nên dù cả 2 bắn cùng lúc cũng **chỉ nâng gói đúng 1 lần duy nhất**!

---

## Bước 0 (BẮT BUỘC LÀM TRƯỚC): Sửa dứt điểm lỗi `permission denied for table profiles`

Nếu trên web hiện thông báo đỏ `"permission denied for table profiles"` khi mở nạp Premium:

1. Mở [Supabase Dashboard](https://supabase.com/dashboard) → chọn project đang nối web (`pokbjlgfeeavfnnwbkzh`).
2. Vào **SQL Editor** → **+ New query** → copy chạy đoạn lệnh sau:
   ```sql
   grant usage on schema public to anon, authenticated, service_role;
   grant all on all tables in schema public to service_role;
   grant select on public.profiles, public.orders, public.video_transcripts to authenticated;
   grant select on public.video_transcripts to anon;
   grant select, insert, update, delete on public.user_videos, public.user_vocab to authenticated;
   ```
   *(Nếu trước đó chưa chạy toàn bộ `supabase/schema.sql`, hãy copy chạy hết file [`supabase/schema.sql`](../supabase/schema.sql)).*
3. Kiểm tra **Project Settings → API Keys**:
   - Copy đúng key ở mục **Secret keys** bắt đầu bằng **`sb_secret_...`** (không dùng `sb_publishable_...`).
   - Vào **Vercel Dashboard → `coropinyin` → Settings → Environment Variables → `SUPABASE_SERVICE_ROLE_KEY`**: chắc chắn đang lưu đúng key `sb_secret_...`. Nếu vừa sửa, qua tab **Deployments → `...` → Redeploy**.
   - Cùng chỗ Environment Variables trên Vercel, bấm xem giá trị của **`WEBHOOK_SECRET`** và copy lại để dùng cho Bước 1 & Bước 2 bên dưới.

---

## Bước 1 (Luồng 24/7): Cài Gmail + Google Apps Script cho Timo

> Trước tiên hãy mở **App Timo trên điện thoại → Cài đặt → Thông báo / Bảo mật** đảm bảo mục **Nhận email thông báo biến động số dư** đang bật về Gmail của bạn.

1. Mở [script.google.com](https://script.google.com) bằng đúng tài khoản Gmail nhận mail từ Timo → bấm **Dự án mới (New project)**.
2. Xóa hết code mẫu mặc định (`function myFunction()...`), copy toàn bộ nội dung file [`timo_gmail_apps_script.gs`](./timo_gmail_apps_script.gs) dán vào.
3. Ở dòng `WEBHOOK_SECRET = '...'`, thay bằng chuỗi **`WEBHOOK_SECRET`** bạn vừa copy từ Vercel Env.
4. Bấm biểu tượng **Lưu (Ctrl + S)** và đặt tên dự án là `CoroPinyin Timo Auto`.
5. Ở thanh công cụ trên, chọn hàm **`testWebhookConnection`** → bấm **Chạy (Run)**:
   - Google sẽ hiện hộp thoại xin quyền (*Authorization required*) → bấm **Xem xét quyền (Review permissions)** → chọn Gmail → bấm **Nâng cao (Advanced)** → **Đi tới CoroPinyin Timo Auto (không an toàn)** → **Cho phép (Allow)**.
   - Kiểm tra **Nhật ký thực thi** hiện `HTTP 200: {"success":true,"processed":[]}` là kết nối Vercel thành công 100%!
6. Cài tự động chạy dự phòng **siêu ổn định mỗi 5 phút** (khuyến nghị, tránh lỗi `"We're sorry, a server error occurred"` do Google quá tải trigger 1 phút — 1.440 lần/ngày):
   - Ở thanh công cụ trên, chọn hàm **`setupStableTrigger`** → bấm **Chạy (Run)** (tự động xóa trigger cũ và cài trigger 5 phút sạch sẽ).
   - *(Hoặc cài thủ công trong **Triggers → + Add Trigger**: Hàm `checkTimoPaymentEmails`, `Time-driven`, `Minutes timer`, `Every 5 minutes`)*.
   - **Vì sao an toàn 100% với khách hàng?** Khi khách đang mở mã QR trên web, Vercel `/api/orders/status` đã kích hoạt trực tiếp Web App Turbo (`doPost`) mỗi ~3.5 giây nên tiền về vẫn được duyệt trong **3–10 giây**; trigger 5 phút chỉ làm luồng dự phòng nếu khách tắt trình duyệt sớm.
   - Bản **v3 Ultra-Stable** truy vấn thẳng `from:(timo.vn OR bvbank.net.vn) is:unread newer_than:2d` (tối đa 10 luồng/lượt), giới hạn chạy cứng `25s`, và bọc `try/catch` toàn bộ `LockService`/`CacheService`/`GmailApp` để không bao giờ văng lỗi trigger nữa.
7. **Bật chế độ Turbo (~3–10 giây) bằng Web App (bắt buộc để duyệt tức thì):**
   - Trong Apps Script Editor, bấm **Triển khai (Deploy) → Quản lý các lần triển khai (Manage deployments)** (hoặc **Tùy chọn triển khai mới / New deployment**) → chọn loại **Ứng dụng web (Web app)**:
     - **Thực thi dưới tư cách (Execute as):** `Tôi (Me)`
     - **Ai có quyền truy cập (Who has access):** `Bất kỳ ai (Anyone)`
   - Bấm **Triển khai (Deploy)** (nếu cập nhật code mới, chọn **Phiên bản mới / New version**) và đảm bảo biến môi trường **`GAS_SYNC_URL`** trên Vercel trùng với URL `/exec` mới nhất. Khi user đang mở mã QR, `/api/orders/status` sẽ tự kích hoạt Apps Script quét Gmail ngay lập tức mỗi ~3.5 giây!

---

## Bước 2 (Luồng siêu tốc 3 giây): Cài App MacroDroid trên Android

> Nếu bạn dùng iPhone hoặc không muốn cài app trên điện thoại thì có thể bỏ qua Bước 2 — chỉ cần Bước 1 (Gmail Apps Script) là đủ chạy 24/7!

1. Tải app **MacroDroid - Device Automation** miễn phí trên CH Play.
2. Mở app → bấm **Add Macro** (Thêm Macro):
   - **Triggers (Kích hoạt) → `+` → Device Events → Notification → Notification Received**:
     - Chọn **Select Application(s)** → tick chọn app **Timo** (`vn.timo.bank` / `Timo`).
     - Chọn **Text Content → Contains**: `CORO` (tùy chọn **Any** cũng được, server sẽ tự lọc).
   - **Actions (Hành động) → `+` → Web Interactions / Connectivity → HTTP Request**:
     - **Request Method:** `POST`
     - **URL:** `https://coropinyin.vercel.app/api/payment-webhook`
     - **Header params (vào tab Header / Custom Headers bấm `+`):**
       - Tên Header: `X-Webhook-Secret`
       - Giá trị: *(Dán đúng chuỗi `WEBHOOK_SECRET` từ Vercel)*
     - **Content Type:** `application/json`
     - **Content Body (Raw JSON):**
       ```json
       {
         "source": "macrodroid",
         "text": "[not_title] [not_text]"
       }
       ```
       *(Trong MacroDroid, có thể bấm nút `...` bên cạnh ô Content Body để chọn đúng Magic Text `[not_title]` và `[not_text]` — Thông báo tiêu đề & nội dung).*
   - Đặt tên Macro: `Timo -> CoroPinyin Auto` và gạt **Bật Macro**.
3. Cấp quyền **Notification Access (Đọc thông báo)** và tắt tối ưu pin cho app MacroDroid để chạy nền ổn định.

---

## Bước 3: Test Chuyển Tiền Thật Từ A → Z

1. Mở `https://coropinyin.vercel.app`, bấm **`Ctrl + F5`**, đăng nhập tài khoản Google/Email.
2. Bấm **👑 Nâng cấp Premium**, chọn **Gói Tháng (30.000đ)** (sẽ tự hiện QR Timo **`9021524171473 - DAO VAN TOAN`**, số tiền **`30.000`**, nội dung **`COROxxxxxx`**).
3. Dùng app ngân hàng khác (hoặc ví/ngân hàng bất kỳ) quét mã QR chuyển đúng `30.000đ` với nguyên nội dung `COROxxxxxx`.
4. Giữ nguyên màn hình QR khoảng 3–15 giây:
   - Ngay khi MacroDroid hoặc Gmail Apps Script gửi webhook về Vercel, popup sẽ tự nhảy sang tích xanh **"✅ Thanh toán thành công! Tài khoản đã lên Premium"** kèm hạn dùng chuẩn giờ Việt Nam (`HSD DD/MM/YYYY, HH:mm (GMT+7)`).
