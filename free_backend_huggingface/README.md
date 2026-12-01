---
title: CoroPinyin Transcript Backend
emoji: 🐼
colorFrom: green
colorTo: blue
sdk: docker
app_port: 7860
pinned: false
---

# CoroPinyin Free Unlimited Transcript Backend v2

Backend lấy phụ đề YouTube tiếng Trung **miễn phí, không giới hạn** cho
CoroPinyin (https://coropinyin.vercel.app/).

- `GET /` → kiểm tra sống: `{"status":"ok", ...}`
- `POST /api/youtube-extract` với body `{"videoId":"..."}` → `{title, sentences, source}`

Chuỗi lấy phụ đề: youtube-transcript-api → YouTube tự dịch sang zh-Hans →
yt-dlp. Có cache trong bộ nhớ.

Cách nối vào web: dán URL của Space này vào biến môi trường
`CUSTOM_TRANSCRIPT_BACKEND_URL` trên Vercel (xem `HUONG_DAN_SERVER_FREE.md`
ở thư mục gốc của gói mã nguồn). File `render.yaml` đính kèm dùng được cho
Render free nếu muốn deploy bản sao thứ hai.
