"""
CoroPinyin Free YouTube Transcript Backend (FastAPI)
===================================================
Deploy 1-click trên Render.com Free (750h/tháng) hoặc Railway/Koyeb.
Cắm UptimeRobot/Cron-job.org ping GET /health mỗi 10 phút để chống sleep.
"""

from collections import OrderedDict
import html
import json
import os
import re
import threading
import time
from typing import Optional
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

ZH_LANGS = ["zh-Hans", "zh-CN", "zh", "zh-Hant", "zh-TW", "zh-HK"]
MAX_CACHE_ITEMS = 500
START_TIME = time.time()

_cache: OrderedDict[str, dict] = OrderedDict()
_cache_lock = threading.Lock()

app = FastAPI(title="CoroPinyin Transcript Backend", version="3.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class ExtractRequest(BaseModel):
    videoId: str
    forceAi: Optional[bool] = False


def strip_sound_annotations(raw: str) -> str:
    txt = str(raw or "")
    txt = re.sub(r"\[[^\]]{1,24}\]", " ", txt)
    txt = re.sub(r"【[^】]{1,24}】", " ", txt)
    txt = re.sub(
        r"[（(]\s*(?:音乐|掌声|笑|笑声|欢呼|鼓掌|叹气|咳嗽|Music|Applause|Laughter|Chuckles?|Sighs?|Background\s*music)\s*[）)]",
        " ",
        txt,
        flags=re.I,
    )
    txt = re.sub(r"[♪♫♬♩]+", " ", txt)
    return re.sub(r"\s+", " ", txt).strip()


def clean_text(raw: str) -> str:
    txt = html.unescape(str(raw or ""))
    txt = re.sub(r"<[^>]+>", "", txt)
    return strip_sound_annotations(txt)


def extract_zh_from_cue(raw: str) -> str:
    """Unpack trilingual cues (Pinyin / Hanzi / English) keeping Chinese lines."""
    lines = [clean_text(ln) for ln in re.split(r"<br\s*/?>|\r?\n", str(raw or ""), flags=re.I)]
    lines = [ln for ln in lines if ln]
    if not lines:
        return ""
    if len(lines) > 1:
        zh_lines = [ln for ln in lines if len(re.findall(r"[\u4e00-\u9fff]", ln)) >= 2]
        if zh_lines:
            return " ".join(zh_lines)
    return " ".join(lines)


def is_mostly_chinese(sentences: list[dict]) -> bool:
    """Bắt buộc tỷ lệ ký tự Hán >= 25% (/[\u4e00-\u9fff]/); từ chối phụ đề Đức/Anh/..."""
    if not sentences:
        return False
    total_chars = 0
    hanzi_chars = 0
    for s in sentences:
        compact = re.sub(r"\s+", "", str(s.get("hz") or ""))
        if not compact:
            continue
        total_chars += len(compact)
        hanzi_chars += len(re.findall(r"[\u4e00-\u9fff]", compact))
    if not total_chars or not hanzi_chars:
        return False
    return (hanzi_chars / total_chars) >= 0.25


def _count_cjk(text: str) -> int:
    return len(re.findall(r"[\u4e00-\u9fff]", str(text or "")))


def _join_zh(a: str, b: str) -> str:
    s1 = str(a or "").strip()
    s2 = str(b or "").strip()
    if not s1:
        return s2
    if not s2:
        return s1
    return re.sub(r"\s+", " ", f"{s1} {s2}").strip()


def normalize_and_merge_chinese_segments(raw_list: list[dict]) -> list[dict]:
    """Smart Chinese Transcript Merger (Corodomo/Baolingo standard)."""
    cleaned = []
    for item in raw_list or []:
        start = round(max(0.0, float(item.get("start") or 0)), 2)
        raw_end = float(item.get("end") or (start + 0.6))
        end = round(raw_end if raw_end > start else start + 0.6, 2)
        hz = clean_text(item.get("hz") or item.get("text") or "")
        vi = clean_text(item.get("vi") or "")
        if hz and _count_cjk(hz) > 0:
            cleaned.append({"start": start, "end": end, "hz": hz, "vi": vi})

    if not cleaned:
        return []

    cleaned.sort(key=lambda s: (s["start"], s["end"]))
    deduped: list[dict] = []
    for s in cleaned:
        if deduped:
            prev = deduped[-1]
            if s["start"] <= prev["start"] + 0.05:
                if len(s["hz"]) > len(prev["hz"]):
                    prev["hz"] = s["hz"]
                if not prev["vi"] and s["vi"]:
                    prev["vi"] = s["vi"]
                prev["end"] = round(max(prev["end"], s["end"]), 2)
                continue
            if s["start"] < prev["end"] and s["hz"] == prev["hz"]:
                prev["end"] = round(max(prev["end"], s["end"]), 2)
                continue
            if s["start"] < prev["end"] and len(prev["hz"]) >= 2 and s["hz"].startswith(prev["hz"]):
                deduped[-1] = {
                    "start": prev["start"],
                    "end": round(max(prev["end"], s["end"]), 2),
                    "hz": s["hz"],
                    "vi": s["vi"] or prev["vi"],
                }
                continue
            if s["start"] < prev["end"] and len(prev["hz"]) >= 2 and prev["hz"].startswith(s["hz"]):
                prev["end"] = round(max(prev["end"], s["end"]), 2)
                continue
        deduped.append(s)

    for i, cur in enumerate(deduped):
        dur = cur["end"] - cur["start"]
        if dur <= 0.65:
            natural = min(6.0, max(0.85, _count_cjk(cur["hz"]) * 0.27 + 0.45))
            if i + 1 < len(deduped):
                room = deduped[i + 1]["start"] - cur["start"] - 0.03
                if room > dur:
                    cur["end"] = round(cur["start"] + min(room, natural), 2)
            else:
                cur["end"] = round(cur["start"] + natural, 2)

    clamped: list[dict] = []
    for s in deduped:
        if clamped and clamped[-1]["end"] > s["start"]:
            prev = clamped[-1]
            if s["start"] - prev["start"] < 0.4:
                prev["hz"] = _join_zh(prev["hz"], s["hz"])
                prev["end"] = round(max(prev["end"], s["end"]), 2)
                prev["vi"] = ""
                continue
            prev["end"] = round(max(prev["start"] + 0.35, s["start"] - 0.02), 2)
        clamped.append(s)

    merged: list[dict] = []
    for seg in clamped:
        if not merged:
            merged.append(seg)
            continue
        cur = merged[-1]
        gap = round(seg["start"] - cur["end"], 2)
        cur_dur = cur["end"] - cur["start"]
        cur_cjk = _count_cjk(cur["hz"])
        seg_cjk = _count_cjk(seg["hz"])
        merged_hz = _join_zh(cur["hz"], seg["hz"])
        merged_cjk = _count_cjk(merged_hz)
        merged_dur = seg["end"] - cur["start"]
        has_term = bool(re.search(r"[。！？.!?]\s*$", cur["hz"]))
        # One real subtitle line = one sentence. Only glue true stubs (<= 2 Hanzi) to the next cue.
        should_merge = (
            gap <= 0.45
            and not has_term
            and cur_cjk <= 2
            and merged_cjk <= 22
            and merged_dur <= 8.0
        )
        if should_merge:
            cur["hz"] = merged_hz
            cur["end"] = round(max(cur["end"], seg["end"]), 2)
            cur["vi"] = ""
        else:
            merged.append(seg)

    final_out: list[dict] = []
    for i, s in enumerate(merged):
        nxt = merged[i + 1] if i + 1 < len(merged) else None
        if nxt and s["end"] > nxt["start"] - 0.02:
            s["end"] = round(nxt["start"] - 0.02, 2)
        dur = s["end"] - s["start"]
        cjk = _count_cjk(s["hz"])
        if (dur < 0.65 or cjk < 2) and final_out:
            prev = final_out[-1]
            if s["start"] - prev["end"] <= (2.5 if cjk < 2 else 0.85):
                prev["hz"] = _join_zh(prev["hz"], s["hz"])
                prev["end"] = round(max(prev["end"], s["end"]), 2)
                prev["vi"] = ""
                continue
        if dur < 0.65:
            max_end = (nxt["start"] - 0.02) if nxt else (s["start"] + 0.75)
            if max_end >= s["start"] + 0.65:
                s["end"] = round(min(max_end, s["start"] + 0.75), 2)
        if _count_cjk(s["hz"]) >= 2 and (s["end"] - s["start"]) >= 0.65:
            final_out.append(s)
        elif final_out:
            prev = final_out[-1]
            prev["hz"] = _join_zh(prev["hz"], s["hz"])
            prev["end"] = round(max(prev["end"], s["end"]), 2)
            prev["vi"] = ""

    return final_out


def normalize_sentences(raw_list: list[dict]) -> list[dict]:
    """Giữ độ chính xác 0.01s, gộp câu thông minh, loại bỏ ASR rolling-window duplicates & chống chồng lấn."""
    return normalize_and_merge_chinese_segments(raw_list)


def _snippets_to_out(snippets) -> list[dict]:
    out = []
    for it in snippets:
        text = it.text if hasattr(it, "text") else it.get("text", "")
        start = float(it.start if hasattr(it, "start") else it.get("start", 0))
        dur = float(it.duration if hasattr(it, "duration") else it.get("duration", 3.0))
        dur = max(0.6, dur)
        out.append({
            "start": round(start, 2),
            "end": round(start + dur, 2),
            "hz": text,
        })
    return normalize_sentences(out)


def _parse_json3(raw: str) -> list[dict]:
    data = json.loads(raw)
    out = []
    for ev in data.get("events", []):
        segs = ev.get("segs")
        if not segs:
            continue
        text = "".join(s.get("utf8", "") for s in segs)
        if not clean_text(text):
            continue
        start = round((ev.get("tStartMs", 0)) / 1000.0, 2)
        dur = max(0.6, (ev.get("dDurationMs", 3000)) / 1000.0)
        out.append({"start": start, "end": round(start + dur, 2), "hz": text})
    return normalize_sentences(out)


def _parse_time_sec(val: str) -> float:
    s = str(val or "").strip().replace(",", ".")
    if not s:
        return 0.0
    if s.endswith("s") and ":" not in s:
        try:
            return float(s[:-1])
        except Exception:
            return 0.0
    parts = s.split(":")
    try:
        nums = [float(p) for p in parts]
        if len(nums) == 3:
            return nums[0] * 3600 + nums[1] * 60 + nums[2]
        if len(nums) == 2:
            return nums[0] * 60 + nums[1]
        return nums[0]
    except Exception:
        return 0.0


def _parse_ttml_or_vtt(raw: str) -> list[dict]:
    raw_s = str(raw or "").strip()
    if not raw_s:
        return []
    out: list[dict] = []
    if raw_s.startswith("{"):
        return _parse_json3(raw_s)
    if "<text" in raw_s or "<p" in raw_s:
        cleaned_xml = re.sub(r"<br\s*/?>", " ", raw_s, flags=re.I)
        if "<text" in cleaned_xml:
            for m in re.finditer(r'<text\b[^>]*\bstart="([\d.]+)"(?:[^>]*\bdur="([\d.]+)")?[^>]*>([\s\S]*?)</text>', cleaned_xml):
                start = round(float(m.group(1)), 2)
                dur = max(0.6, float(m.group(2) or "3"))
                txt = clean_text(m.group(3))
                if txt:
                    out.append({"start": start, "end": round(start + dur, 2), "hz": txt})
            if out:
                return normalize_sentences(out)
        if "begin=" in cleaned_xml:
            for m in re.finditer(r"<p\b([^>]*)>([\s\S]*?)</p>", cleaned_xml):
                attrs, body = m.group(1), m.group(2)
                bm = re.search(r'\bbegin="([^"]+)"', attrs)
                if not bm:
                    continue
                start = round(_parse_time_sec(bm.group(1)), 2)
                em = re.search(r'\bend="([^"]+)"', attrs)
                dm = re.search(r'\bdur="([^"]+)"', attrs)
                end_v = _parse_time_sec(em.group(1)) if em else (start + max(0.6, _parse_time_sec(dm.group(1) if dm else "3")))
                end = round(max(end_v, start + 0.6), 2)
                txt = clean_text(body)
                if txt:
                    out.append({"start": start, "end": end, "hz": txt})
            if out:
                return normalize_sentences(out)
        if re.search(r'\bt="\d+"', cleaned_xml):
            for m in re.finditer(r"<p\b([^>]*)>([\s\S]*?)</p>", cleaned_xml):
                attrs, body = m.group(1), m.group(2)
                tm = re.search(r'\bt="(\d+)"', attrs)
                if not tm:
                    continue
                dm = re.search(r'\bd="(\d+)"', attrs)
                start = round(int(tm.group(1)) / 1000.0, 2)
                dur = max(0.6, (int(dm.group(1)) if dm else 3000) / 1000.0)
                txt = clean_text(body)
                if txt:
                    out.append({"start": start, "end": round(start + dur, 2), "hz": txt})
            if out:
                return normalize_sentences(out)
    if "-->" in raw_s:
        blocks = re.split(r"\n\s*\n", raw_s.replace("\r\n", "\n"))
        for b in blocks:
            lines = [ln.strip() for ln in b.split("\n") if ln.strip()]
            t_idx = next((i for i, ln in enumerate(lines) if "-->" in ln), -1)
            if t_idx == -1:
                continue
            s_str, e_str = lines[t_idx].split("-->", 1)
            start = round(_parse_time_sec(s_str), 2)
            end = round(max(_parse_time_sec(e_str.split(" ")[0]), start + 0.6), 2)
            txt = clean_text(" ".join(lines[t_idx + 1 :]))
            if txt:
                out.append({"start": start, "end": end, "hz": txt})
        return normalize_sentences(out)
    return []


def _gtx_translate_zh(text: str, sl: str) -> str:
    c5_url = (
        "https://clients5.google.com/translate_a/t?client=dict-chrome-ex"
        f"&sl={urllib.parse.quote(sl)}&tl=zh-CN&q={urllib.parse.quote(text)}"
    )
    try:
        req = urllib.request.Request(c5_url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
        with urllib.request.urlopen(req, timeout=6) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        if isinstance(data, list) and data:
            if isinstance(data[0], str):
                return data[0]
            if isinstance(data[0], list) and data[0] and isinstance(data[0][0], str):
                return data[0][0]
    except Exception:
        pass
    url = (
        "https://translate.googleapis.com/translate_a/single?client=gtx"
        f"&sl={urllib.parse.quote(sl)}&tl=zh-CN&dt=t&q={urllib.parse.quote(text)}"
    )
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
    with urllib.request.urlopen(req, timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="ignore"))
    if isinstance(data, list) and data and isinstance(data[0], list):
        return "".join(seg[0] or "" for seg in data[0] if isinstance(seg, list) and seg)
    return ""


def _translate_segments_to_zh(sentences: list[dict], src_lang: str) -> list[dict]:
    sl = (src_lang or "auto").split("-")[0] or "auto"
    subset = (sentences or [])[:450]
    if not subset:
        return []
    out: list[Optional[dict]] = [None] * len(subset)
    todo: list[tuple[int, dict, str]] = []
    for i, s in enumerate(subset):
        hz = str(s.get("hz") or "").replace("\r", " ").replace("\n", " ").strip()
        compact = re.sub(r"\s+", "", hz)
        hanzi_cnt = len(re.findall(r"[\u4e00-\u9fff]", compact))
        if compact and (hanzi_cnt / len(compact)) >= 0.4:
            out[i] = {"start": s["start"], "end": s["end"], "hz": hz}
        elif hz:
            todo.append((i, s, hz))

    for idx in range(0, len(todo), 12):
        chunk = todo[idx : idx + 12]
        mapped: Optional[list[str]] = None
        try:
            full = _gtx_translate_zh("\n".join(item[2] for item in chunk), sl)
            lines = [ln.strip() for ln in full.splitlines() if ln.strip()]
            if len(lines) == len(chunk):
                mapped = lines
        except Exception:
            pass
        if mapped:
            for (orig_i, seg, _), zh in zip(chunk, mapped):
                out[orig_i] = {"start": seg["start"], "end": seg["end"], "hz": zh}
        else:
            for orig_i, seg, raw_txt in chunk:
                try:
                    zh = _gtx_translate_zh(raw_txt, sl).strip()
                    if zh:
                        out[orig_i] = {"start": seg["start"], "end": seg["end"], "hz": zh}
                except Exception:
                    continue
    return normalize_sentences([item for item in out if item is not None])


def fetch_via_transcript_api(video_id: str) -> tuple[str, list[dict]]:
    from youtube_transcript_api import YouTubeTranscriptApi

    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    if proxy:
        from youtube_transcript_api.proxies import GenericProxyConfig

        api = YouTubeTranscriptApi(proxy_config=GenericProxyConfig(http_url=proxy, https_url=proxy))
    else:
        api = YouTubeTranscriptApi()

    tlist = api.list(video_id)

    # 1. Ưu tiên phụ đề tiếng Trung thủ công trước, sau đó đến phụ đề tự động
    for finder_name in ("find_manually_created_transcript", "find_generated_transcript", "find_transcript"):
        finder = getattr(tlist, finder_name, None)
        if not finder:
            continue
        try:
            tr = finder(ZH_LANGS)
            sents = _snippets_to_out(list(tr.fetch()))
            if is_mostly_chinese(sents):
                return getattr(tr, "language_code", "zh-Hans"), sents
        except Exception:
            pass

    # 2. Video chỉ có phụ đề ngôn ngữ khác -> ưu tiên phụ đề thủ công (manual) trước, rồi trích xuất Hanzi nhúng hoặc dịch
    ordered_tracks = sorted(
        list(tlist),
        key=lambda tr: (
            1 if getattr(tr, "is_generated", False) else 0,
            0 if str(getattr(tr, "language_code", "")).lower().startswith("en") else 1,
        ),
    )
    for tr in ordered_tracks:
        try:
            raw_snippets = list(tr.fetch())
            zh_embedded = []
            for it in raw_snippets:
                txt = it.text if hasattr(it, "text") else it.get("text", "")
                hz = extract_zh_from_cue(txt)
                if len(re.findall(r"[\u4e00-\u9fff]", hz)) >= 2:
                    st = float(it.start if hasattr(it, "start") else it.get("start", 0))
                    dur = max(0.6, float(it.duration if hasattr(it, "duration") else it.get("duration", 3.0)))
                    zh_embedded.append({"start": round(st, 2), "end": round(st + dur, 2), "hz": hz})
            if zh_embedded and len(zh_embedded) / max(1, len(raw_snippets)) >= 0.3:
                norm_emb = normalize_sentences(zh_embedded)
                if is_mostly_chinese(norm_emb):
                    return "zh-Hans", norm_emb
        except Exception:
            pass
        if getattr(tr, "is_translatable", True):
            try:
                sents = _snippets_to_out(list(tr.translate("zh-Hans").fetch()))
                if is_mostly_chinese(sents):
                    return "zh-Hans", sents
            except Exception:
                pass
        try:
            raw_sents = _snippets_to_out(list(tr.fetch()))
            if raw_sents:
                zh_sents = _translate_segments_to_zh(raw_sents, getattr(tr, "language_code", "auto"))
                if is_mostly_chinese(zh_sents):
                    return "zh-Hans", zh_sents
        except Exception:
            continue

    raise ValueError("Video không có phụ đề tiếng Trung hợp lệ (youtube-transcript-api)")


def _cookie_file() -> Optional[str]:
    """Decode YOUTUBE_COOKIES_B64 (Netscape cookies.txt base64) or YT_COOKIES_TXT once into /tmp."""
    path = "/tmp/yt_cookies.txt"
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    import base64

    b64 = os.environ.get("YOUTUBE_COOKIES_B64", "").strip()
    raw = ""
    if b64:
        try:
            raw = base64.b64decode(b64).decode("utf-8", errors="ignore")
        except Exception:
            raw = ""
    if not raw:
        raw = os.environ.get("YT_COOKIES_TXT", "").strip()
    if not raw:
        return None
    with open(path, "w", encoding="utf-8") as f:
        f.write(raw if raw.endswith("\n") else raw + "\n")
    return path


YTDLP_CLIENT_SETS = [
    ["android", "ios"],
    ["tv_embedded", "web_embedded"],
    ["mweb", "web"],
]


def fetch_via_ytdlp(video_id: str) -> tuple[str, str, list[dict]]:
    import http.cookiejar
    import requests
    from yt_dlp import YoutubeDL

    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    cookie_file = _cookie_file()
    info = None
    last_err: Exception = ValueError("yt-dlp: no client succeeded")
    for clients in YTDLP_CLIENT_SETS:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "noplaylist": True,
            "socket_timeout": 8,
            "extractor_args": {"youtube": {"player_client": clients}},
        }
        if proxy:
            opts["proxy"] = proxy
        if cookie_file:
            opts["cookiefile"] = cookie_file
        try:
            with YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
            if info:
                break
        except Exception as e:  # rotate to next client set
            last_err = e
            continue
    if not info:
        raise last_err

    session = requests.Session()
    session.headers["User-Agent"] = "Mozilla/5.0"
    if proxy:
        session.proxies = {"http": proxy, "https": proxy}
    if cookie_file:
        try:
            jar = http.cookiejar.MozillaCookieJar(cookie_file)
            jar.load(ignore_discard=True, ignore_expires=True)
            session.cookies = jar  # type: ignore[assignment]
        except Exception:
            pass

    title = info.get("title", "") or ""
    subs = info.get("subtitles") or {}
    autos = info.get("automatic_captions") or {}
    candidates: list[tuple[str, list[dict]]] = []

    for pool in (subs, autos):
        for lang in ZH_LANGS:
            if lang in pool:
                candidates.append((lang, pool[lang]))

    for pool in (subs, autos):
        for lang, fmts in pool.items():
            if not any(lang.lower() == z.lower() for z in ZH_LANGS):
                candidates.append((lang, fmts))

    for lang, fmts in candidates:
        fmt = (
            next((f for f in fmts if f.get("ext") == "json3"), None)
            or next((f for f in fmts if f.get("ext") in ("vtt", "ttml", "srv3")), None)
            or (fmts[0] if fmts else None)
        )
        if not fmt or not fmt.get("url"):
            continue
        raw_url = fmt["url"]
        is_zh_lang = any(lang.lower() == z.lower() for z in ZH_LANGS) or lang.lower().startswith("zh")
        urls_to_try = [raw_url] if is_zh_lang else [
            raw_url + (("&" if "?" in raw_url else "?") + "tlang=zh-Hans") if "tlang=" not in raw_url else raw_url,
            raw_url,
        ]
        for try_url in urls_to_try:
            r = session.get(try_url, timeout=15)
            if not r.ok or len(r.text) < 10:
                continue
            sents = _parse_ttml_or_vtt(r.text)
            if not sents:
                continue
            if is_mostly_chinese(sents):
                return title, ("zh-Hans" if not is_zh_lang else lang), sents
            if not is_zh_lang:
                zh_sents = _translate_segments_to_zh(sents, lang)
                if is_mostly_chinese(zh_sents):
                    return title, "zh-Hans", zh_sents

    raise ValueError("Video không có phụ đề tiếng Trung hợp lệ (yt-dlp)")


def fetch_title_oembed(video_id: str) -> str:
    try:
        import requests

        r = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            timeout=6,
        )
        if r.ok:
            return r.json().get("title", "") or ""
    except Exception:
        pass
    return ""


def _cache_get(video_id: str) -> Optional[dict]:
    with _cache_lock:
        item = _cache.get(video_id)
        if item is not None:
            _cache.move_to_end(video_id)
        return item


def _cache_set(video_id: str, payload: dict) -> None:
    with _cache_lock:
        _cache[video_id] = payload
        _cache.move_to_end(video_id)
        while len(_cache) > MAX_CACHE_ITEMS:
            _cache.popitem(last=False)


def extract_zh_transcript(video_id: str) -> dict:
    cached = _cache_get(video_id)
    if cached is not None:
        return cached

    errors: list[str] = []
    title = ""
    lang = "zh-Hans"
    sentences: Optional[list[dict]] = None
    source = ""

    # Run both extractors concurrently; first valid Chinese result wins (yt-dlp uses cookies/proxy if set).
    from concurrent.futures import ThreadPoolExecutor, as_completed

    pool = ThreadPoolExecutor(max_workers=2)
    futs = {
        pool.submit(fetch_via_transcript_api, video_id): "render-transcript-api",
        pool.submit(fetch_via_ytdlp, video_id): "render-yt-dlp",
    }
    try:
        for fut in as_completed(futs, timeout=25):
            name = futs[fut]
            try:
                res = fut.result()
            except Exception as exc:
                errors.append(f"{name}: {str(exc)[:200]}")
                continue
            if name == "render-yt-dlp":
                title, lang, cand = res
            else:
                lang, cand = res
            if cand and is_mostly_chinese(cand):
                sentences = cand
                source = name
                break
    except Exception as exc:
        errors.append(f"timeout: {exc}")
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    if not sentences or not is_mostly_chinese(sentences):
        raise RuntimeError(" | ".join(errors) or "Không tìm thấy phụ đề tiếng Trung")

    if not title:
        title = fetch_title_oembed(video_id)

    result = {
        "videoId": video_id,
        "title": title,
        "lang": lang,
        "sentences": sentences,
        "source": source,
    }
    _cache_set(video_id, result)
    return result


@app.get("/")
@app.get("/health")
def health():
    with _cache_lock:
        cached_count = len(_cache)
    return {
        "status": "ok",
        "service": "coropinyin-transcript-backend",
        "cached": cached_count,
        "uptimeSec": int(time.time() - START_TIME),
    }


def _run_extract(video_id: str):
    vid = (video_id or "").strip()
    if not re.fullmatch(r"[a-zA-Z0-9_-]{11}", vid):
        return JSONResponse(status_code=400, content={"error": "invalid videoId", "code": "BAD_LINK"})
    try:
        data = extract_zh_transcript(vid)
        return JSONResponse(status_code=200, content=data)
    except Exception as exc:
        msg = str(exc)
        status = 422 if "không có phụ đề tiếng Trung" in msg.lower() else 502
        return JSONResponse(status_code=status, content={"error": msg, "code": "NO_ZH_CAPTIONS"})


@app.get("/extract")
@app.get("/api/youtube-extract")
def extract_get(
    videoId: Optional[str] = Query(default=None),
    v: Optional[str] = Query(default=None),
):
    return _run_extract(videoId or v or "")


@app.post("/api/youtube-extract")
def extract_post(payload: ExtractRequest):
    return _run_extract(payload.videoId)
