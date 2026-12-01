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

### `v1.2` — Mở bài học tức thì (Hover Prefetch + 78 Phụ đề tĩnh 1-câu)
- **Tải sẵn 78 phụ đề tĩnh chuẩn 1 câu đơn lên Edge CDN (`public/data/transcripts/`):** Tăng gấp 3 lần số bài mở tức thì (`< 50ms`), phủ đều cả 10 chủ đề (*Mới bắt đầu, Giao tiếp, Podcast, Vlog đời sống, Truyện & Thành ngữ, Văn hóa, Công việc & Kinh doanh, Công nghệ & AI, Tin tức & Giáo dục, Phim & Giải trí*) và đưa lên đầu `public/data/catalog.json` với nhãn `⚡ Vào ngay`.
- **Hover Prefetch & Frame-0 Studio Open (`public/index.html`):** Rê chuột vào thẻ video (`pointerenter`) tải trước phụ đề vào RAM (`__transcriptCache`); bấm học là chuyển vào Phòng Học & gắn trình phát YouTube ngay ở frame 0, không còn cảnh đứng chờ 30 giây ngoài màn hình chính.
- **Giữ nguyên toàn bộ kho 510 video CC thật:** Các video còn lại tự động trích xuất & lưu cache dùng chung trên Supabase khi mở.

### `v1.1` — Mở rộng Kho Video lên 510 bài học có sẵn chuẩn CC
- **Kho 510 Video YouTube có phụ đề tiếng Trung (CC) thật:** Tham khảo nguồn nội dung chất lượng từ Corodomo, NhaiHSK và Baolingo, xác thực phát & phụ đề trực tiếp qua YouTube InnerTube cho toàn bộ **510 video** (cập nhật `public/data/catalog.json` và `lib/curated_ids.js`).
- **Phân bổ cân đối 10 chủ đề & đầy đủ HSK 1–6:** *Truyện & Thành ngữ (60), Công việc & Kinh doanh (60), Tin tức & Giáo dục (58), Podcast (55), Giao tiếp (52), Công nghệ & AI (51), Vlog đời sống (46), Văn hóa (44), Mới bắt đầu (42), Phim & Giải trí (42)*.
- **Chuẩn hóa trải nghiệm như dán link YouTube:** Toàn bộ 510 video mở học miễn phí không trừ hạn mức 3 video/ngày, tự động tách 1 câu đơn lẻ + đồng bộ Linglass & Auto-Pause chuẩn xác.
- **Tối ưu hiển thị lưới video:** Nâng bước phân trang lên 24 video/lượt (`visibleLibraryLimit: 24`) để duyệt kho 510 bài mượt 60fps.

### `v1.0` — Bản phát hành chuẩn hóa đầu tiên
- **Giao diện SaaS cao cấp & GSAP 3 (60fps):** Thiết kế Glass-Surface Emerald Mesh, Sidebar tối giản chuẩn Linear/Notion, Dark Cinema Mode (`coropinyin_theme_v1`), hệ thống chuyển động GSAP 3 + ScrollTrigger + Flip tôn trọng `prefers-reduced-motion`.
- **Kho 88 Video YouTube có sẵn phụ đề tiếng Trung (CC) thật:** Chia thành **9 Playlist tuyển tập**, **12 Chủ đề**, bộ lọc **HSK 1–6** và học miễn phí không trừ hạn mức 3 video/ngày.
- **Đồng bộ Âm thanh ↔ Phụ đề Linglass ↔ Câu chép chính tả chuẩn từng câu một:**
  - Tách triệt để mọi phụ đề gộp nhiều câu thành 1 câu đơn lẻ cả ở Backend (`lib/transcript_utils.js`), toàn bộ 24 file phụ đề tải sẵn (`5.068` câu đơn) và Frontend (`splitIntoSingleSentences()`).
  - Bộ máy phát & Auto-Pause (`getPreciseMediaState()`, `startPlaybackWatcher()`, `pendingSeek`) ngắt dừng chính xác cuối từng câu, không trôi sang câu kế tiếp và không giật ngược khi chuyển câu.
- **Hệ thống SaaS hoàn chỉnh:** Đăng nhập Google OAuth & Email (Supabase Auth), đồng bộ tiến độ & Sổ từ vựng Cloud, hạn mức 3 video ngoài/ngày cho Free, nâng cấp Premium tự động qua VietQR động (Timo/SePay) & License Key, AI Router & Google Dịch miễn phí.
