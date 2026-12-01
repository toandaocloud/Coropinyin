"""
CoroPinyin Free Unlimited Transcript Backend v2
================================================
Deploy this on any free host (HuggingFace Spaces, Render, your own PC via
Cloudflare Tunnel) and point Vercel env CUSTOM_TRANSCRIPT_BACKEND_URL at it
(comma-separated list allowed). Because it runs on YOUR infrastructure it is
not bound by Supadata credits, and on a home PC it uses a residential IP -
exactly like the flawless local desktop version.

Extraction chain (first success wins):
  1. youtube-transcript-api  (watch page + INNERTUBE_API_KEY + ANDROID client)
  2. youtube-transcript-api with &tlang: any existing caption track translated
     by YouTube itself into Simplified Chinese (keeps original timestamps)
  3. yt-dlp (visionos/web clients) subtitles + automatic captions, json3

Responses are cached in memory, so repeat videos cost nothing.
Optional env:
  PORT            listen port (default 7860; Render sets it automatically)
  YT_PROXY_URL    e.g. http://user:pass@host:port - used if YouTube blocks
                  the host's IP and you have any proxy (even a free one)
  YT_COOKIES_TXT  full Netscape cookies.txt content for yt-dlp (last resort
                  for age-restricted / bot-checked videos)
"""

import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "7860"))
ZH_LANGS = ["zh-Hans", "zh-CN", "zh", "zh-Hant", "zh-TW", "zh-HK"]

_cache = {}
_cache_lock = threading.Lock()


def _tighten(out):
    out.sort(key=lambda s: s["start"])
    deduped = []
    for s in out:
        if deduped:
            prev = deduped[-1]
            if s["start"] <= prev["start"] + 0.05:
                if len(s["hz"]) > len(prev["hz"]):
                    prev["hz"] = s["hz"]
                prev["end"] = max(prev["end"], s["end"])
                continue
            if s["start"] < prev["end"] and s["hz"] == prev["hz"]:
                continue
            if s["start"] < prev["end"] and len(prev["hz"]) >= 2 and s["hz"].startswith(prev["hz"]):
                deduped[-1] = s
                continue
            if s["start"] < prev["end"] and len(s["hz"]) >= 2 and prev["hz"].startswith(s["hz"]):
                continue
        deduped.append(s)
    for i in range(len(deduped) - 1):
        nxt = deduped[i + 1]["start"]
        if nxt > deduped[i]["start"] and deduped[i]["end"] > nxt:
            deduped[i]["end"] = round(max(deduped[i]["start"] + 0.4, nxt - 0.03), 2)
    return deduped


def _mostly_chinese(out):
    if not out:
        return False
    hits = sum(1 for s in out if re.search(r"[\u4e00-\u9fff]", s["hz"]))
    return hits / len(out) >= 0.25


def _snippets_to_out(snippets):
    out = []
    for it in snippets:
        text = (it.text if hasattr(it, "text") else it.get("text", "")).replace("\n", " ").strip()
        start = float(it.start if hasattr(it, "start") else it.get("start", 0))
        dur = float(it.duration if hasattr(it, "duration") else it.get("duration", 3.5))
        if text:
            out.append({
                "start": round(start, 2),
                "end": round(max(start + dur, start + 0.6), 2),
                "hz": text,
                "vi": "",
            })
    return _tighten(out)


def fetch_via_transcript_api(video_id: str):
    from youtube_transcript_api import YouTubeTranscriptApi

    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    if proxy:
        from youtube_transcript_api.proxies import GenericProxyConfig
        api = YouTubeTranscriptApi(proxy_config=GenericProxyConfig(http_url=proxy, https_url=proxy))
    else:
        api = YouTubeTranscriptApi()

    # 1) Native Chinese track
    try:
        return _snippets_to_out(list(api.fetch(video_id, languages=ZH_LANGS)))
    except Exception:
        pass

    # 2) Any track -> YouTube auto-translate to Simplified Chinese
    tlist = api.list(video_id)
    try:
        tr = tlist.find_transcript(ZH_LANGS)
        return _snippets_to_out(list(tr.fetch()))
    except Exception:
        pass
    for tr in tlist:
        try:
            return _snippets_to_out(list(tr.translate("zh-Hans").fetch()))
        except Exception:
            continue
    raise RuntimeError("no usable transcript via youtube-transcript-api")


def _parse_json3(raw: str):
    data = json.loads(raw)
    out = []
    for ev in data.get("events", []):
        segs = ev.get("segs")
        if not segs:
            continue
        text = "".join(s.get("utf8", "") for s in segs).replace("\n", " ").strip()
        if not text:
            continue
        start = round((ev.get("tStartMs", 0)) / 1000, 2)
        dur = max(0.6, (ev.get("dDurationMs", 3000)) / 1000)
        out.append({"start": start, "end": round(start + dur, 2), "hz": text, "vi": ""})
    return _tighten(out)


def fetch_via_ytdlp(video_id: str):
    import requests
    from yt_dlp import YoutubeDL

    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True}
    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    if proxy:
        opts["proxy"] = proxy
    cookies_txt = os.environ.get("YT_COOKIES_TXT", "").strip()
    cookie_file = None
    if cookies_txt:
        cookie_file = "/tmp/yt_cookies.txt"
        with open(cookie_file, "w", encoding="utf-8") as f:
            f.write(cookies_txt)
        opts["cookiefile"] = cookie_file

    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)

    title = info.get("title", "") or ""
    pools = []
    subs = info.get("subtitles") or {}
    autos = info.get("automatic_captions") or {}
    for pool in (subs, autos):
        for lang in ZH_LANGS:
            if lang in pool:
                pools.append(pool[lang])
    if not pools and autos:
        # translate the ASR source track to zh-Hans via its json3 URL + tlang
        src = autos.get("zh-Hans") or next(iter(autos.values()), None)
        if src:
            pools.append(src)

    for fmts in pools:
        fmt = next((f for f in fmts if f.get("ext") == "json3"), None) or (fmts[0] if fmts else None)
        if not fmt or not fmt.get("url"):
            continue
        url = fmt["url"]
        if "tlang=" not in url and not any(lang in url for lang in ZH_LANGS):
            url += ("&" if "?" in url else "?") + "tlang=zh-Hans"
        r = requests.get(url, timeout=20, headers={"User-Agent": "Mozilla/5.0"})
        if r.ok and len(r.text) > 10:
            try:
                out = _parse_json3(r.text)
            except Exception:
                continue
            if _mostly_chinese(out):
                return title, out
    raise RuntimeError("no usable transcript via yt-dlp")


def fetch_title_oembed(video_id: str):
    try:
        import requests
        r = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            timeout=8,
        )
        if r.ok:
            return r.json().get("title", "") or ""
    except Exception:
        pass
    return ""


def fetch_zh_transcript(video_id: str):
    with _cache_lock:
        if video_id in _cache:
            return _cache[video_id]
    errors = []
    title = ""
    out = None
    try:
        out = fetch_via_transcript_api(video_id)
        if not _mostly_chinese(out):
            out = None
            errors.append("transcript-api: not zh")
    except Exception as exc:
        errors.append(f"transcript-api: {exc}")
    if out is None:
        try:
            title, out = fetch_via_ytdlp(video_id)
            if not _mostly_chinese(out):
                out = None
                errors.append("yt-dlp: not zh")
        except Exception as exc:
            errors.append(f"yt-dlp: {exc}")
    if out is None:
        raise RuntimeError(" | ".join(errors) or "no transcript")
    if not title:
        title = fetch_title_oembed(video_id)
    result = (title, out)
    with _cache_lock:
        _cache[video_id] = result
    return result


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, code, obj):
        payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(payload)

    def do_OPTIONS(self):
        self._send_json(200, {"status": "ok"})

    def do_GET(self):
        if self.path.startswith("/api/youtube-extract"):
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            video_id = (qs.get("v") or qs.get("videoId") or [""])[0]
            return self._handle_extract(video_id)
        self._send_json(200, {"status": "ok", "service": "coropinyin-unlimited-transcript-backend-v2"})

    def do_POST(self):
        if not self.path.startswith("/api/youtube-extract"):
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception:
            body = {}
        self._handle_extract(str(body.get("videoId", "")).strip())

    def _handle_extract(self, video_id):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{11}", video_id or ""):
            return self._send_json(400, {"error": "invalid videoId"})
        try:
            title, sents = fetch_zh_transcript(video_id)
            self._send_json(200, {"title": title, "sentences": sents, "source": "free-backend-v2"})
        except Exception as exc:
            self._send_json(500, {"error": str(exc)})

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
