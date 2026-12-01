# CoroPinyin — Luyện Nghe Chép Chính Tả Tiếng Trung, Pinyin & Shadowing AI

> Nền tảng SaaS luyện nghe chép Pinyin không dấu, Shadowing và phụ đề tương tác Linglass qua video YouTube, Facebook, TikTok & Audio/Video cá nhân.
> **Production:** https://coropinyin.vercel.app

## Cấu trúc dự án

```text
├── api/                     # Vercel Serverless Functions (YouTube extract, AI Proxy, Quota, Orders, VietQR Webhook)
├── lib/                     # Shared utilities (transcript_utils.js, plans.js, supabase.js, quota.js, curated_ids.js)
├── public/                  # Frontend SPA (index.html, manifest.json, logo.png, data/catalog.json & transcripts/)
├── supabase/                # Database schema & SQL migrations
├── tests/                   # Automated verification suite (verify_saas.mjs)
├── transcript-backend/      # Optional Python yt-dlp/transcript backend service
├── payment-automation/      # Timo / SePay payment automation scripts
├── package.json
└── vercel.json
```

## Kiểm thử & Triển khai

```bash
# Chạy toàn bộ bộ test tự động (Syntax, Unit, E2E API Integration, Security)
node tests/verify_saas.mjs

# Deploy lên Vercel Production
npx --yes vercel --prod --yes
```

---

## Lịch sử phiên bản (Releases)

### `v1.0` — Bản phát hành chuẩn hóa đầu tiên
- **Giao diện SaaS cao cấp & GSAP 3 (60fps):** Thiết kế Glass-Surface Emerald Mesh, Sidebar tối giản chuẩn Linear/Notion, Dark Cinema Mode (`coropinyin_theme_v1`), hệ thống chuyển động GSAP 3 + ScrollTrigger + Flip tôn trọng `prefers-reduced-motion`.
- **Kho 88 Video YouTube có sẵn phụ đề tiếng Trung (CC) thật:** Chia thành **9 Playlist tuyển tập**, **12 Chủ đề**, bộ lọc **HSK 1–6** và học miễn phí không trừ hạn mức 3 video/ngày.
- **Đồng bộ Âm thanh ↔ Phụ đề Linglass ↔ Câu chép chính tả chuẩn từng câu một:**
  - Tách triệt để mọi phụ đề gộp nhiều câu thành 1 câu đơn lẻ cả ở Backend (`lib/transcript_utils.js`), toàn bộ 24 file phụ đề tải sẵn (`5.068` câu đơn) và Frontend (`splitIntoSingleSentences()`).
  - Bộ máy phát & Auto-Pause (`getPreciseMediaState()`, `startPlaybackWatcher()`, `pendingSeek`) ngắt dừng chính xác cuối từng câu, không trôi sang câu kế tiếp và không giật ngược khi chuyển câu.
- **Hệ thống SaaS hoàn chỉnh:** Đăng nhập Google OAuth & Email (Supabase Auth), đồng bộ tiến độ & Sổ từ vựng Cloud, hạn mức 3 video ngoài/ngày cho Free, nâng cấp Premium tự động qua VietQR động (Timo/SePay) & License Key, AI Router & Google Dịch miễn phí.
