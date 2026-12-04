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

### `v3.0` — CoroPinyin 3.0 Pro Upgrade
- **Transcript Engine v6.0 ([lib/transcript_utils.js](lib/transcript_utils.js)):** Hỗ trợ word-level timestamps (`words: [{ w, s, e }]`) từ `json3` (`tStartMs + tOffsetMs`) và `srv3`, phân biệt phụ đề cuộn ASR và phụ đề thủ công của creator để cắt chuẩn từng chữ không cắt lẹm từ cuối.
- **YouTube Extractor v6.0 ([api/youtube_extract.js](api/youtube_extract.js)):** Bổ sung gộp request đồng thời (`inflightMap`) + Supabase Shared Cache v4 (`<100ms`), đua song song đủ 5 InnerTube clients (`ANDROID_VR`, `TVHTML5_SIMPLY_EMBEDDED`, `WEB_EMBEDDED_PLAYER`, `IOS`, `ANDROID`), Watch Page bypass consent, Render backend, Piped/Invidious và Supadata fallback trong ngân sách `<8.5s`.
- **Render Transcript Backend v4.0 ([transcript-backend/app.py](transcript-backend/app.py), [transcript-backend/requirements.txt](transcript-backend/requirements.txt)):** Đồng bộ thuật toán phân tách câu & trích xuất phụ đề cho FastAPI server.
- **Playback Controller v3.0 & Studio UI v3.0 ([public/js/playback_controller.js](public/js/playback_controller.js), [public/js/coro_studio_v3.js](public/js/coro_studio_v3.js), [public/css/coro_studio_v3.css](public/css/coro_studio_v3.css)):** Cải tiến trình điều khiển phát câu chính xác và lớp giao diện Studio Pro 3.0 gắn vào [public/index.html](public/index.html) kèm cấu hình `Cache-Control: public, max-age=0, must-revalidate` cho `/js/*` và `/css/*` trong [vercel.json](vercel.json).
- **Kiểm thử v3.0 ([tests/verify_v3_upgrade.mjs](tests/verify_v3_upgrade.mjs)):** Bổ sung bộ test xác nhận các thuật toán và tài nguyên v3.0.

### `v2.4` — Pipeline dán link theo ngân sách thời gian, Căn chỉnh âm học 181 video & Khôi phục UI v2.1
- **Dán link YouTube ([api/youtube_extract.js](api/youtube_extract.js)):**
  - Tầng 1: Supabase cache v3.
  - Tầng 2: `Promise.any` song song (Render, innertube, watch-page, invidious, piped), giới hạn cứng 3,8s.
  - Tầng 3: Supadata và Gemini (`gemini-2.5-flash` / `flash-latest` / `flash-lite-latest`; đã bỏ các model 404) chạy đua nhau.
  - Lỗi trả về `debugSources`, không lộ khóa.
  - Kết quả Gemini một phần được tự nối tiếp ở nền (`partial`/`nextStartSec`).
- **Render backend ([transcript-backend/app.py](transcript-backend/app.py)):**
  - Hỗ trợ `YOUTUBE_COOKIES_B64`.
  - yt-dlp xoay vòng client android/ios/tv_embedded/web_embedded/mweb.
  - Chạy transcript-api và yt-dlp song song.
- **Căn chỉnh âm học ([scripts/align_curated_audio.py](scripts/align_curated_audio.py)):**
  - Phân tích RMS 20ms cho 181 video; mỗi câu có điểm cắt `cut` nằm trong khoảng lặng.
  - Tỉ lệ điểm dừng rơi vào khoảng lặng: 98,7% (ngưỡng thích ứng); Morning Routine đạt 98,1% ở ngưỡng tuyệt đối −32 dBFS.
  - Cập nhật thời lượng thật của video.
  - Bỏ video bị chặn theo vùng `91lskKLn-Iw`.
- **Player ([public/js/playback_controller.js](public/js/playback_controller.js)):** dừng tại `cut` âm học; nếu câu không có `cut` thì dùng tail thích ứng (mặc định +0,35s).
- **Khôi phục UI v2.1:**
  - Chép chính tả real-time, chế độ dễ, số câu mỗi lượt, che sub, chia cột.
  - Phím tắt: Shift+Space, Alt+R, Shift+←/→, Alt+H, Esc.

### `v2.3` — Tách Chuẩn 1 Dòng Phụ Đề = 1 Câu (`normalizeAndMergeChineseSegments`) & Dựng Lại Kho 182 Video (`43.799` Câu)
- **Fix dứt điểm lỗi gộp nhầm 2 câu phụ đề thành 1 câu ([lib/transcript_utils.js](lib/transcript_utils.js), [transcript-backend/app.py](transcript-backend/app.py)):**
  - Chỉnh quy tắc `normalizeAndMergeChineseSegments`: **1 dòng phụ đề thật = 1 câu đơn lẻ**, chỉ nối các mảnh vụn thực sự (`<= 2` chữ Hán) vào câu kế tiếp — khắc phục triệt để tình trạng nghe chép & chấm điểm gộp 2 câu (như video `cF6ur3rkhM8` *Why You Must Listen First*).
- **Dựng lại toàn bộ 182 video mẫu từ dữ liệu gốc `v1.7` (`43.799` câu sạch):**
  - Giữ nguyên timestamp từng dòng gốc, `0` câu `< 0.65s`, `0` chồng lấn timestamp, `0` mảnh `< 2` chữ Hán; đồng bộ `sentenceCount` & `views` trong [public/data/catalog.json](public/data/catalog.json) (`cF6ur3rkhM8`: `226` câu).
- **Nâng cấp phiên bản cache Supabase `video_transcripts` lên `version: 3` ([api/youtube_extract.js](api/youtube_extract.js)):** Tự động chuẩn hóa lại các bản cache cũ bị gộp sai khi user mở lại link YouTube đã lưu.

### `v2.2` — Khôi phục giao diện `v2.0` & Siết chặt chống ngắt sớm trước phụ đề (`playback_controller.js`)
- **Khôi phục trọn vẹn giao diện `v2.0`:** Hoàn tác `v2.1` về lại giao diện `v2.0` gọn nhẹ ổn định (sidebar đầy đủ, `#hardsubMask` bám sát mép đáy, Cinema Fullscreen CSS không reload YouTube).
- **Fix dứt điểm lỗi ngắt sớm trước sub ([public/js/playback_controller.js](public/js/playback_controller.js), [public/index.html](public/index.html)):**
  - Chặn nội suy thời gian vượt mặt âm thanh thật: chỉ cho phép dừng khi `estTime >= stopAt && rawTime >= stopAt - 0.18` (trần nội suy `<= 0.20s`).
  - Nâng `SEEK-GUARD` khi bấm nghe lại từ gần cuối câu: kiểm tra `seekInitialTime` & `nearStart` để không chuyển sang `PLAYING_SEGMENT` khi `getCurrentTime()` vẫn đang ở cuối câu cũ.
  - Nâng `minPlayMs` lên `65%` thời lượng câu (`max(280, min(6000, (end - start) * 650 / rate))`), giữ `stopAt >= segEnd + syncOffset` (khi không đụng câu sau), và sửa `getTailPadding()` tôn trọng cả giá trị `0.00s` / âm của người dùng.

### `v2.0` — Smart Adaptive Tail-Padding, Chuẩn hóa Chữ Số Pinyin, Cinema Fullscreen Không Reload & Đồng bộ Kho 182 Video
- **Smart Adaptive Tail-Padding & Nội suy thời gian YouTube (`<30ms`) ([public/js/playback_controller.js](public/js/playback_controller.js)):**
  - Đặt mặc định **Nhịp dừng `+0.35s`**, tự động ăn đệm vào khoảng lặng trước câu sau (`adaptiveTail = min(0.75, max(0.35, gapToNext * 0.55))` khi `gapToNext > 0.20s`, hoặc kẹp chặt `<= nextStart - 0.03` khi 2 câu sát nhau) — trị dứt điểm lỗi mất 1–2 chữ cuối câu (như Câu 8 `我简单整理一下被子和枕头`).
  - Tích hợp nội suy thời gian mượt trên `requestAnimationFrame` khắc phục bước nhảy `250ms` của `YT.Player.getCurrentTime()`, giữ nguyên `SEEK-GUARD` & `playToken`.
- **Chuẩn hóa Chữ Số Tiếng Trung sang Pinyin & Chép Chính Tả ([public/js/playback_controller.js](public/js/playback_controller.js), [public/index.html](public/index.html)):**
  - Bổ sung `normalizeChineseNumbersForPinyin()` & `normalizeChineseNumbersWithMap()` quy đổi `0–9999`, năm 4 số (`2026年` → `二零二六年`), phần trăm (`50%` → `百分之五十`), số thập phân và `2` → `两` theo lượng từ; câu `早上7点` sinh đủ 4 âm tiết `zǎo shàng qī diǎn`, đủ 4 ô nhập và chấm đúng cả `zao shang qi dian` lẫn `zao shang 7 dian`.
- **Nâng cấp Phòng Học & Trang Chủ ([public/index.html](public/index.html), [public/data/catalog.json](public/data/catalog.json)):**
  - **Che Sub Gốc (`#hardsubMask`):** Bám sát mép đáy khung video (`bottom: 0; left: 0; right: 0; height: 22%`, `blur(14px)`).
  - **Full Màn + Chép Chính Tả không reload YouTube:** Chuyển sang CSS Fixed Fullscreen (`cinema-stage-fixed` + `syncCinemaStageRect()`) giữ nguyên `iframe` đang phát ở mọi kích thước màn hình.
  - Đổi ô nhập Pinyin sang auto-grow `<textarea>`, thay mũi tên SVG sắc nét, thêm fallback ảnh bìa `naturalWidth <= 120`, bỏ cắt chữ thanh danh mục, và đồng bộ lại `duration` + `sentenceCount` thật cho toàn bộ 182 video trong `catalog.json` (VD: *Morning Routine* `08:57` • `92 câu`).

### `v1.9` — Sentence Playback State Machine (`SEEK-GUARD`), Smart Chinese Transcript Merger & Chuẩn hóa 100% Kho 182 Video
- **Lõi Player 4 trạng thái chống ngắt sớm ([public/js/playback_controller.js](public/js/playback_controller.js), [public/index.html](public/index.html)):**
  - Thay `setInterval` cũ bằng `SentencePlaybackController` chạy trên `requestAnimationFrame` với 4 trạng thái `IDLE` → `SEEKING` → `PLAYING_SEGMENT` → `PAUSED_AT_END` và cơ chế `playToken` chống đè lệnh khi bấm chuyển câu nhanh.
  - **Bộ khóa `SEEK-GUARD`:** Chỉ canh điểm dừng `stopAt` khi YouTube IFrame đã thực sự ở trạng thái `PLAYING (1)`, `currentTime` đã rơi vào vùng câu hợp lệ và đã phát thực tế tối thiểu `minPlayMs = max(220, (end - start) * 450 / playbackRate)` — triệt tiêu hoàn toàn lỗi đọc 1 âm tiết đã tự ngắt.
  - Hỗ trợ lặp câu nghỉ nhịp `650ms` mượt mà, khóa chặt câu hiện tại & phụ đề Linglass trong Chép Pinyin / Shadowing, tự mở khóa cuộn theo video khi xem tự do ở tab Phụ đề, và tinh chỉnh nút **Sync sub `±0.1s`** lưu riêng theo từng `videoId`.
- **Smart Chinese Transcript Pipeline ([lib/transcript_utils.js](lib/transcript_utils.js), [api/youtube_extract.js](api/youtube_extract.js), [transcript-backend/app.py](transcript-backend/app.py)):**
  - Bổ sung `normalizeAndMergeChineseSegments` (Node/Python): lọc sạch chú thích âm thanh (`[音乐]`, `（笑）`, `♪`), sửa các cue bị cắt cụt `<= 0.65s` theo khoảng trống thật, khử 100% chồng lấn timestamp, gộp thông minh các mảnh vỡ ngắn (`gap <= 0.45s`) và hấp thụ mảnh mồ côi `< 2` chữ Hán.
  - Chuẩn hóa toàn bộ **182 video mẫu** (`33.051` câu sạch: `0` câu `< 0.65s`, `0` chồng lấn timestamp, `0` mảnh `< 2` chữ Hán), gắn `version: 2` cho Supabase cache `video_transcripts`.
- **Kiểm thử đồng bộ & kho video ([tests/verify_sync_and_library.mjs](tests/verify_sync_and_library.mjs)):**
  - Kiểm định toàn bộ 182 video tĩnh + unit test `SEEK-GUARD` (`300ms` stale `getCurrentTime`), `playToken` race (`5` lần chuyển câu trong `200ms`) và Auto-Loop `650ms`.

### `v1.7` — Trích xuất YouTube < 10 Giây (Gemini Flash Song Song + Invidious + Cache) & Kho 182 Video Mở Tức Thì
- **Động cơ trích xuất YouTube `< 10s` không gián đoạn ([api/youtube_extract.js](api/youtube_extract.js)):**
  - Đua song song Render / InnerTube / WatchPage / Invidious / Piped cùng **Gemini YouTube AI (`tryGeminiYouTubeExtract`)** (`gemini-2.5-flash-lite` + `gemini-2.0-flash` chạy song song sau `250ms` head-start, `thinkingBudget: 0`, cap `9.5s`), xử lý cả video không có phụ đề hoặc phụ đề bị YouTube giới hạn, sau đó tự động tải nối tiếp phần còn lại dưới nền qua `mode=extend_gemini` và lưu cache dùng chung lên Supabase `video_transcripts`.
  - Bổ sung `mode=check` và `mode=commit_client`, loại bỏ mirror chết `inv.nadeko.net`, xóa gọi mirror bên thứ 3 trực tiếp từ trình duyệt để giữ **0 lỗi console / CORS**.
  - **Sửa lỗi phụ đề 3 dòng (`V1inpdn0Vco` — Pinyin + Hán tự + Tiếng Anh) & chọn nhầm track tự động ([lib/transcript_utils.js](lib/transcript_utils.js)):** `pickBestAnyTrack()` ưu tiên phụ đề thủ công (`en`/`vi`/...) trước `asr`; `extractChineseFromCueLines()` & `extractEmbeddedChineseSegments()` bóc tách chuẩn dòng chữ Hán; `normalizeSentences()` giữ nguyên nghĩa tiếng Việt có sẵn.
- **Sửa lỗi dịch lô 1:1 ([lib/translate_utils.js](lib/translate_utils.js)):** Hạ chunk xuống 10 câu (8 worker song song), luôn fallback từng dòng `clients5` → `gtx` khi số dòng lệch, và dùng header `x-goog-api-key` + `thinkingBudget: 0` cho Gemini.
- **Nâng cấp Kho Video lên 182 bài học 100% mở tức thì (`< 50ms`) & Bộ lọc mới ([public/data/catalog.json](public/data/catalog.json), [public/index.html](public/index.html)):**
  - Mở rộng kho phụ đề tĩnh 1-câu từ 78 lên **182 video** (`hasExternalTranscript: true`, `autoExtractOnOpen: false`), mở là học ngay không chờ trích xuất.
  - Tự động chạy khi dán link (`paste`), bổ sung bộ lọc **Thời lượng** (`< 5 phút`, `5–15 phút`, `> 15 phút`) và nút **🎲 Bài ngẫu nhiên**.

### `v1.6` — Khắc phục triệt để lỗi dán link YouTube (`502` / `ALL_SOURCES_BLOCKED`) & Sửa `/api/translate`
- **Tạo bộ dịch đa tầng miễn phí dùng chung ([lib/translate_utils.js](lib/translate_utils.js)):**
  - Chuyển sang endpoint Google `clients5.google.com/translate_a/t` làm nguồn chính (không bị YouTube/Google chặn từ IP datacenter Vercel như `translate.googleapis.com`), kèm fallback `gtx` và **Gemini Flash (`gemini-2.5-flash-lite` / `gemini-2.0-flash`)** theo lô 80 câu.
  - Sửa dứt điểm lỗi `HTTP 502` trên cả `/api/translate`, `/api/translate_batch` và bước dịch phụ đề video ngoại ngữ sang tiếng Trung trong `/api/youtube_extract`.
- **Tối ưu tốc độ trích xuất YouTube ([api/youtube_extract.js](api/youtube_extract.js)):**
  - Loại bỏ bước `await` đồng bộ danh sách Invidious lúc cold start (`getHealthyInvidiousHosts()` trả về ngay tại `t=0ms` và tự làm mới nền), bỏ qua nhanh mirror trả body rỗng, và nâng giới hạn `Promise.race` lên `14s` cho các video cần dịch phụ đề từ ngôn ngữ khác sang tiếng Trung (ví dụ `KgjBklvWQCQ`).
  - Giữ lại nghĩa tiếng Việt gốc nếu video đã có sẵn track tiếng Việt (`vi`), không cần dịch lại.
- **Cập nhật [transcript-backend/app.py](transcript-backend/app.py):** Bổ sung `clients5.google.com` vào `_gtx_translate_zh` để đồng bộ với Vercel.

### `v1.5` — Kho 78 video chuẩn 100% mở tức thì (0 lỗi) & Sửa dứt điểm trình phát/console
- **Chuẩn hóa `public/data/catalog.json` & `lib/curated_ids.js` về 78 bài học đã tải sẵn phụ đề tĩnh 1-câu (`public/data/transcripts/`):** Phủ đều cả 10 chủ đề (*Mới bắt đầu: 10, Giao tiếp: 14, Podcast: 9, Vlog đời sống: 7, Truyện & Thành ngữ: 10, Văn hóa: 6, Công việc & Kinh doanh: 5, Công nghệ & AI: 7, Tin tức & Giáo dục: 7, Phim & Giải trí: 3*), loại bỏ hoàn toàn các bài chưa có sẵn JSON để **100% video trong kho mở `< 50ms` và không bao giờ lỗi `ALL_SOURCES_BLOCKED`**.
- **Nâng cấp `api/youtube_extract.js` cho link dán ngoài:** Tăng timeout `tryInvidious()` lên `7.5s` và giới hạn `Promise.race` lên `11.5s` để giữ được các node Invidious khỏe mạnh phản hồi chậm hơn.
- **Sửa dứt điểm lỗi đen/trống trình phát khi chuyển bài & lỗi CORS console (`public/index.html`):**
  - Thêm cờ `state.ytPlayerReady` trong `mountYouTubePlayer()` để chỉ gọi `cueVideoById()` khi player đã sẵn sàng, nếu chưa thì hủy sạch player cũ và tạo mới.
  - Ngăn `googleTranslateFree()` gọi thẳng `translate.googleapis.com` từ trình duyệt trên bản web HTTPS (tránh lỗi CORS console khi `/api/translate` lỗi), giữ nguyên fallback qua local proxy cho bản desktop.

### `v1.4` — Xử lý dứt điểm lỗi lag, giật màn hình & nhấp nháy con trỏ chuột
- **Sửa đệ quy vô hạn `openVideoInStudio()` ↔ `switchView('studio')`:** Gán `state.currentVideo = videoObj` trước khi gọi `switchView('studio')`, loại bỏ lần gọi trùng `mountYouTubePlayer()` thứ hai và thêm cờ `__openStudioSeq` chống xung đột khi bấm chuyển nhanh nhiều video.
- **Tối ưu render DOM trong Phòng Học (`public/index.html`):**
  - `renderSentenceStrip()` cập nhật O(1) tại chỗ với 1 delegated listener thay vì xóa và dựng lại hàng trăm nút mỗi lần chuyển câu.
  - `renderBilingualTranscript()` và `generateQuizForCurrentVideo()` chỉ render lười (lazy-render) khi mở đúng tab tương ứng, giới hạn 120 dòng đầu + nút *Xem toàn bộ* và dùng 1 delegated listener.
  - Tự ngắt vòng lặp dịch nền `batchTranslateSentencesGoogleFree()` ngay khi người dùng chuyển sang video khác; giảm tần suất `startPlaybackWatcher()` xuống 40ms (25Hz) và bỏ qua khi không ở màn hình học.
  - Loại bỏ `backdrop-blur` thừa trên 72 badge góc ảnh `.video-card` để cuộn trang mượt 60fps.

### `v1.3` — Trích xuất phụ đề tự phục hồi < 10 giây (Không phụ thuộc Supadata) & Popup tiến trình
- **Nâng cấp `api/youtube_extract.js` tốc độ < 8,5 giây & tự phục hồi:**
  - Tự động phát hiện & xoay vòng các node Invidious HTTPS khỏe mạnh từ `api.invidious.io` (`getHealthyInvidiousHosts()` cache 15 phút), kết hợp đua song song đồng thời với InnerTube (`ANDROID` + `IOS`), Watch Page `captionTracks` (`tryWatchPageCaptions()`), Custom Backend (`7,5s`), Piped và Supabase Shared Cache (`video_transcripts` cho 10.000+ user dùng chung chỉ mất < 150ms).
  - Cắt ngắn timeout fallback Supadata xuống 4,5–5s và bỏ qua ngay nếu key hết hạn mức (`402/403/429`), không làm treo hệ thống.
- **Popup tiến trình trích xuất đẹp mắt (`#extractLoadingOverlay` trong `public/index.html`):**
  - Ngay khi dán link YouTube (hoặc nhấn `Enter`), hiện popup kính mờ kèm ảnh bìa video, đồng hồ đếm giây thực, thanh tiến độ mượt và 3 bước trạng thái trực quan trong lúc tải song song metadata + phụ đề.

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
