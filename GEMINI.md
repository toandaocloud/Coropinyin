# CoroPinyin — Quy Tắc Dự Án Bắt Buộc (Workspace Rules)

Mọi cuộc trò chuyện mới mở trong thư mục dự án `d:\Vibe code` **BẮT BUỘC** phải tuân thủ đầy đủ các quy tắc dưới đây, không được làm mất các tính năng đã sửa ở các phiên bản trước.

---

## 1. Quy Trình Phát Hành Bắt Buộc (Sau Mọi Lần Sửa / Nâng Cấp Web)
Mỗi khi hoàn thành bất kỳ nâng cấp hoặc sửa lỗi nào cho **CoroPinyin**, agent **BẮT BUỘC** phải thực hiện đủ 4 bước sau trước khi báo cáo xong:
1. **Kiểm thử tự động:** Chạy `node tests/verify_saas.mjs` và đảm bảo thoát mã `0` (giữ số lượng Serverless Function trong `api/` `<= 12` theo giới hạn Vercel Hobby).
2. **Deploy lên Vercel Production:**
   - Luôn chạy: `npx --yes vercel --prod --yes --archive=tgz`
   - **Lưu ý quan trọng:** Phải có cờ `--archive=tgz` (nếu thiếu sẽ bị Vercel chặn `DEPLOYMENT_BLOCKED` do khác author Git) và chờ tới trạng thái `READY` trên `https://coropinyin.vercel.app`.
3. **Commit, gắn Tag Version & Đẩy lên GitHub (`https://github.com/toandaocloud/Coropinyin.git`):**
   - Kiểm tra tag mới nhất bằng `git tag --sort=-v:refname` (hiện tại từ `v1.6` tăng dần `v1.7`, `v1.8`...), cập nhật mục changelog tương ứng vào `README.md`.
   - Giữ cấu trúc repo chuyên nghiệp ở thư mục gốc (tuyệt đối không bọc trong thư mục cha `Vibe code/`).
   - Chạy:
     ```powershell
     git add -A; git commit -m "vX.Y: <tóm tắt tính năng/fix>"; git tag -a vX.Y -m "vX.Y: <mô tả>"; git push origin main --tags
     ```
4. **Báo cáo rõ ràng cho người dùng:** Ghi rõ **GitHub version (`vX.Y`)**, **commit hash**, danh sách tính năng/lỗi đã sửa và kết quả kiểm thử thực tế (để người dùng dễ rollback về bất kỳ tag cũ nào nếu cần).

---

## 2. Kiểm Thử Trực Tiếp Trên Trình Duyệt (Live QA)
- Sau khi deploy lên `https://coropinyin.vercel.app`, dùng `browser` subagent (`Model: "flash"`) kiểm tra trực tiếp trên web live:
  - **0 console errors**, **0 CORS errors**, **0 HTTP >= 400**, **0 thông báo lỗi đỏ (toast)**.
  - Kiểm tra cả **luồng bấm video mẫu trong kho** lẫn **luồng dán link YouTube ngoài** (kể cả chuyển qua lại nhiều video để chắc chắn trình phát YouTube không bị đen/trống).

---

## 3. Các Nguyên Tắc Kỹ Thuật Cốt Lõi (Không Được Phép Regression)

### A. Nghe Chép Từng Câu Một & Auto-Pause Chính Xác
- Video chỉ được phát **đúng 1 câu đơn lẻ**, đến cuối câu phải **tự động ngắt dừng ngay**, tuyệt đối không trôi sang câu thứ 2 và không chấm điểm gộp 2 câu.
- Giữ nguyên logic tách câu đơn `splitIntoSingleSentences()` ở cả Backend (`lib/transcript_utils.js`), dữ liệu tĩnh (`public/data/transcripts/*.json`) và Frontend (`public/index.html`), cùng cơ chế đồng bộ chính xác `getPreciseMediaState()`, `startPlaybackWatcher()` (`40ms`) và `pendingSeek`.

### B. Kho Video Mẫu Mở Tức Thì (< 50ms, 0 Lỗi)
- Mọi video xuất hiện trong `public/data/catalog.json` (và `lib/curated_ids.js`) **BẮT BUỘC** phải có sẵn file phụ đề tĩnh 1-câu đã kiểm chứng trong `public/data/transcripts/<videoId>.json` (`hasExternalTranscript: true`, `autoExtractOnOpen: false`).
- Không đưa video chưa tải sẵn phụ đề vào kho mẫu (tránh lỗi `ALL_SOURCES_BLOCKED` hoặc bắt user chờ 30s khi bấm học).

### C. Dán Link YouTube Ngoài & Dịch Miễn Phí Đa Tầng
- Giữ popup tiến trình `#extractLoadingOverlay` khi dán link YouTube ngoài và lưu cache dùng chung vào Supabase `video_transcripts` để 10.000+ user dùng lại tức thì.
- `api/youtube_extract.js`: Không phụ thuộc Supadata (bỏ qua nhanh khi hết hạn mức), không `await` đồng bộ danh sách Invidious lúc cold start (`getHealthyInvidiousHosts()` trả về ngay và làm mới nền).
- Dịch miễn phí dùng chung qua `lib/translate_utils.js` (`clients5.google.com` -> `gtx` -> `GEMINI_API_KEY` Gemini Flash fallback) cho `/api/translate`, `/api/translate_batch` (giữ khớp 1:1 theo index) và dịch phụ đề ngoại ngữ sang tiếng Trung.
- Trên bản web HTTPS, không gọi thẳng `translate.googleapis.com` từ JS trình duyệt để tránh lỗi CORS console.

### D. Hiệu Năng 60fps, Trình Phát & SaaS
- Giữ `state.ytPlayerReady` trong `mountYouTubePlayer()` (chỉ gọi `cueVideoById` khi đã `onReady`, nếu chưa thì `destroy()` sạch player cũ và tạo mới), cờ `__openStudioSeq`, `renderSentenceStrip()` cập nhật `O(1)`, lazy-render tab Phụ đề/Quiz, không dùng `backdrop-blur` trên `.video-card`.
- Không làm hỏng các hệ thống SaaS hiện có: Supabase Auth (Google/Email), Quota, VietQR Webhook, AI Proxy, Linglass và GSAP 3.

---

## 4. Lưu Ý Môi Trường Windows / PowerShell 5
- Shell mặc định là PowerShell 5: dùng dấu `;` thay cho `&&` khi nối lệnh.
