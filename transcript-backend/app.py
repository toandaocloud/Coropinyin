"""
CoroPinyin Free YouTube Transcript Backend v4.0 (FastAPI • Render/Docker)
=========================================================================
Key Upgrades in v4.0:
1. Races `youtube-transcript-api` AND multi-client `yt-dlp` (`android_vr`,
   `tv_embedded`, `web_embedded`, `ios`, `mweb`) CONCURRENTLY in < 3.5s!
2. Supports both `YOUTUBE_COOKIES_B64` (Base64 Netscape cookies.txt - safe for
   Render Environment Variables) and `YT_COOKIES_TXT` + `YT_PROXY_URL`.
3. Preserves exact word-level timestamps (`words: [{ w, s, e }]`, `lastWordEnd`)
   from YouTube `json3` (`tStartMs + tOffsetMs`) and `srv3` (`<p t><s t>`),
   eliminating premature last-word truncation and ASR rolling-window drift.
"""

import base64
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed
import html
import json
import os
import re
import threading
import time
from typing import Optional
import urllib.parse
import urllib.request

from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

ZH_LANGS = ["zh-Hans", "zh-CN", "zh-SG", "zh", "cmn", "cmn-Hans", "zh-Hant", "zh-TW", "zh-HK"]
MAX_CACHE_ITEMS = 2000
START_TIME = time.time()

_cache: OrderedDict[str, dict] = OrderedDict()
_cache_lock = threading.Lock()
_inflight: dict[str, threading.Event] = {}
_inflight_lock = threading.Lock()

app = FastAPI(title="CoroPinyin Transcript Backend", version="4.0.0")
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
    txt = re.sub(r"\[[^\]]{1,28}\]", " ", txt)
    txt = re.sub(r"【[^】]{1,28}】", " ", txt)
    txt = re.sub(
        r"[(\（]\s*(?:音乐|掌声|笑|笑声|欢呼|鼓掌|叹气|咳嗽|背景音乐|伴奏|Music|Applause|Laughter|Chuckles?|Sighs?|Background\s*music)\s*[)\）]",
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


def _count_cjk(text: str) -> int:
    return len(re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", str(text or "")))


def _natural_dur(text: str) -> float:
    cjk = _count_cjk(text)
    digits = len(re.findall(r"\d", str(text or "")))
    units = max(1, cjk + digits)
    return min(2.4, max(0.28, units * 0.24 + 0.16))


def _join_zh(a: str, b: str) -> str:
    s1 = str(a or "").strip()
    s2 = str(b or "").strip()
    if not s1:
        return s2
    if not s2:
        return s1
    if re.search(r"[\u3400-\u9fff\d]$", s1) and re.match(r"^[\u3400-\u9fff\d]", s2):
        return f"{s1}{s2}"
    return re.sub(r"\s+", " ", f"{s1} {s2}").strip()


def extract_zh_from_cue(raw: str) -> tuple[str, str]:
    lines = [clean_text(ln) for ln in re.split(r"<br\s*/?>|\r?\n", str(raw or ""), flags=re.I)]
    lines = [ln for ln in lines if ln]
    if not lines:
        return "", ""
    if len(lines) == 1:
        return lines[0], ""
    zh_lines = [ln for ln in lines if _count_cjk(ln) >= 1]
    vi_lines = [
        ln
        for ln in lines
        if _count_cjk(ln) == 0
        and re.search(r"[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]", ln, re.I)
        and not re.search(r"[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]", ln, re.I)
    ]
    if zh_lines:
        return " ".join(zh_lines), " ".join(vi_lines)
    return " ".join(lines), ""


def is_mostly_chinese(sentences: list[dict]) -> bool:
    if not sentences:
        return False
    total_chars = 0
    hanzi_chars = 0
    for s in sentences:
        compact = re.sub(r"\s+", "", str(s.get("hz") or ""))
        if not compact:
            continue
        total_chars += len(compact)
        hanzi_chars += _count_cjk(compact)
    if not total_chars or not hanzi_chars:
        return False
    return (hanzi_chars / total_chars) >= 0.25


HARD_END_RE = re.compile(r"[。！？!?…]+['\"”’）)\]]*\s*$")
HARD_SPLIT_RE = re.compile(r"([^。！？!?]+[。！？!?]+['\"”’）)\]]*)")


def _split_hard_sentences(text: str, dur: float) -> list[str]:
    clean = clean_text(text)
    if not clean:
        return []
    parts = [m.group(0).strip() for m in HARD_SPLIT_RE.finditer(clean) if m.group(0).strip()]
    consumed = sum(len(m.group(0)) for m in HARD_SPLIT_RE.finditer(clean))
    if consumed < len(clean):
         tail_m = HARD_SPLIT_RE.sub("", clean).strip()
         if tail_m:
             parts.append(tail_m)
    base = parts if parts else [clean]
    out: list[str] = []
    for p in base:
        if _count_cjk(p) > 34 and dur > 9.0 and re.search(r"[；;，,]", p):
            pieces = [x.strip() for x in re.split(r"(?<=[；;，,])", p) if x.strip()]
            acc = ""
            for pc in pieces:
                if not acc:
                    acc = pc
                elif _count_cjk(acc) < 10:
                    acc = _join_zh(acc, pc)
                else:
                    out.append(acc)
                    acc = pc
            if acc:
                out.append(acc)
        else:
            out.append(p)
    return out or [clean]


def normalize_and_merge_chinese_segments(raw_list: list[dict]) -> list[dict]:
    """Preserves exact YouTube cues & word-level timestamps without clipping final syllables."""
    cleaned: list[dict] = []
    for item in raw_list or []:
        start = round(max(0.0, float(item.get("start") or 0.0)), 3)
        hz, vi_auto = extract_zh_from_cue(item.get("hz") or item.get("text") or "")
        vi = clean_text(vi_auto or item.get("vi") or "")
        if not hz or (_count_cjk(hz) == 0 and not re.search(r"\d", hz)):
            continue
        raw_end = item.get("end")
        end = round(float(raw_end), 3) if raw_end is not None and float(raw_end) > start else round(start + _natural_dur(hz), 3)
        words = item.get("words")
        last_word_end = item.get("lastWordEnd")
        if isinstance(words, list) and words:
            lw = words[-1]
            last_word_end = round(max(float(lw.get("e", end)), float(lw.get("s", start)) + _natural_dur(lw.get("w", ""))), 3)
            end = round(max(end, min(last_word_end, start + 12.0)), 3)
        entry = {"start": start, "end": end, "hz": hz, "vi": vi}
        if isinstance(words, list) and words:
            entry["words"] = words
        if last_word_end is not None:
            entry["lastWordEnd"] = round(float(last_word_end), 3)
        cleaned.append(entry)

    if not cleaned:
        return []

    cleaned.sort(key=lambda s: (s["start"], s["end"]))
    deduped: list[dict] = []
    for s in cleaned:
        if deduped:
            prev = deduped[-1]
            if abs(s["start"] - prev["start"]) <= 0.04:
                if len(s["hz"]) > len(prev["hz"]):
                    prev["hz"] = s["hz"]
                    if "words" in s:
                        prev["words"] = s["words"]
                    if "lastWordEnd" in s:
                        prev["lastWordEnd"] = s["lastWordEnd"]
                if not prev["vi"] and s["vi"]:
                    prev["vi"] = s["vi"]
                prev["end"] = round(max(prev["end"], s["end"]), 3)
                continue
            if s["hz"] == prev["hz"] and s["start"] <= prev["end"] + 0.25:
                prev["end"] = round(max(prev["end"], s["end"]), 3)
                continue
            if s["start"] < prev["end"] and _count_cjk(prev["hz"]) >= 2 and s["hz"].startswith(prev["hz"]):
                prev["hz"] = s["hz"]
                prev["end"] = round(max(prev["end"], s["end"]), 3)
                prev["vi"] = s["vi"] or prev["vi"]
                if "lastWordEnd" in s:
                    prev["lastWordEnd"] = s["lastWordEnd"]
                continue
            if s["start"] < prev["end"] and _count_cjk(s["hz"]) >= 2 and prev["hz"].startswith(s["hz"]):
                prev["end"] = round(max(prev["end"], s["end"]), 3)
                continue
        deduped.append(s)

    # Resolve overlaps cleanly WITHOUT subtracting 0.02s from contiguous cues
    resolved: list[dict] = []
    for i, cur in enumerate(deduped):
        nxt = deduped[i + 1] if i + 1 < len(deduped) else None
        dur = cur["end"] - cur["start"]
        min_sp = _natural_dur(cur["hz"])
        if dur < min(0.65, min_sp):
            ceil_t = nxt["start"] if nxt else (cur["start"] + min_sp)
            if ceil_t > cur["end"]:
                cur["end"] = round(min(ceil_t, cur["start"] + min_sp), 3)
        if nxt and cur["end"] > nxt["start"]:
            lwe = cur.get("lastWordEnd")
            if lwe and cur["start"] + 0.25 <= lwe <= nxt["start"] + 0.15:
                cur["end"] = round(min(lwe, nxt["start"]), 3)
            elif nxt["start"] - cur["start"] < 0.28 and (_count_cjk(cur["hz"]) + _count_cjk(nxt["hz"])) <= 24:
                nxt["start"] = cur["start"]
                nxt["hz"] = _join_zh(cur["hz"], nxt["hz"])
                nxt["vi"] = " ".join(x for x in (cur["vi"], nxt["vi"]) if x)
                continue
            else:
                cur["end"] = round(max(cur["start"] + 0.30, nxt["start"]), 3)
        resolved.append(cur)

    # Glue only true 1-char dangling stubs so 1 YouTube subtitle = 1 sentence
    merged: list[dict] = []
    for seg in resolved:
        cjk = _count_cjk(seg["hz"])
        if merged:
            prev = merged[-1]
            gap = seg["start"] - prev["end"]
            has_term = bool(HARD_END_RE.search(prev["hz"]))
            comb = _count_cjk(prev["hz"]) + cjk
            if gap <= 0.35 and not has_term and (cjk <= 1 or _count_cjk(prev["hz"]) <= 1 or (prev["end"] - prev["start"]) < 0.42) and comb <= 26:
                prev["hz"] = _join_zh(prev["hz"], seg["hz"])
                prev["end"] = round(max(prev["end"], seg["end"]), 3)
                if "lastWordEnd" in seg:
                    prev["lastWordEnd"] = seg["lastWordEnd"]
                if "words" in prev and "words" in seg:
                    prev["words"] = prev["words"] + seg["words"]
                continue
        merged.append(seg)

    final_out: list[dict] = []
    for s in merged:
        if _count_cjk(s["hz"]) >= 1 and s["end"] > s["start"]:
            item = {
                "start": round(s["start"], 2),
                "end": round(max(s["start"] + 0.35, s["end"]), 2),
                "hz": s["hz"].strip(),
                "vi": s.get("vi", "").strip(),
            }
            if "lastWordEnd" in s:
                item["lastWordEnd"] = round(float(s["lastWordEnd"]), 3)
            if "words" in s:
                item["words"] = s["words"]
            final_out.append(item)
    return final_out


def normalize_sentences(raw_list: list[dict]) -> list[dict]:
    return normalize_and_merge_chinese_segments(raw_list)


def _parse_json3_obj(data: dict) -> list[dict]:
    events = data.get("events") or []
    if not events:
        return []
    append_cnt = sum(1 for ev in events if ev.get("aAppend"))
    offset_cnt = sum(
        1
        for ev in events
        for sg in (ev.get("segs") or [])
        if int(sg.get("tOffsetMs") or 0) > 0
    )
    is_rolling_asr = append_cnt >= 2 or offset_cnt >= max(5, len(events))

    if is_rolling_asr:
        raw_words = []
        for ev in events:
            segs = ev.get("segs")
            if not segs:
                continue
            base_ms = float(ev.get("tStartMs") or 0)
            dur_ms = float(ev.get("dDurationMs") or 2500)
            for sg in segs:
                u = str(sg.get("utf8") or "")
                if not u or u == "\n":
                    continue
                wc = clean_text(u)
                if not wc:
                    continue
                s_sec = max(0.0, (base_ms + float(sg.get("tOffsetMs") or 0)) / 1000.0)
                raw_words.append({
                    "w": wc,
                    "s": round(s_sec, 3),
                    "maxEnd": round((base_ms + dur_ms) / 1000.0, 3),
                    "br": "\n" in u,
                })
        if not raw_words:
            return []
        raw_words.sort(key=lambda x: x["s"])
        tokens = []
        for tk in raw_words:
            if tokens and abs(tk["s"] - tokens[-1]["s"]) <= 0.03 and tk["w"] == tokens[-1]["w"]:
                continue
            tokens.append(tk)
        for i, cur in enumerate(tokens):
            nxt = tokens[i + 1] if i + 1 < len(tokens) else None
            nat = _natural_dur(cur["w"])
            if nxt:
                gap = nxt["s"] - cur["s"]
                cur["e"] = round(max(cur["s"] + 0.12, min(nxt["s"], cur["s"] + nat) if gap > 0.05 else cur["s"] + min(0.28, nat)), 3)
            else:
                cur["e"] = round(min(cur["maxEnd"], cur["s"] + nat), 3)

        sents = []
        buf = []
        buf_cjk = 0
        for i, tk in enumerate(tokens):
            nxt = tokens[i + 1] if i + 1 < len(tokens) else None
            buf.append(tk)
            buf_cjk += _count_cjk(tk["w"])
            ends_p = bool(HARD_END_RE.search(tk["w"]))
            sil = (nxt["s"] - tk["e"]) if nxt else 99.0
            tot_d = tk["e"] - buf[0]["s"]
            if (
                not nxt
                or ends_p
                or (sil >= 0.38 and buf_cjk >= 3)
                or (sil >= 0.22 and buf_cjk >= 12)
                or (tk["br"] and buf_cjk >= 7 and sil >= 0.10)
                or buf_cjk >= 24
                or tot_d >= 7.5
            ):
                txt = ""
                for b in buf:
                    txt = _join_zh(txt, b["w"])
                if _count_cjk(txt) >= 1:
                    sents.append({
                        "start": buf[0]["s"],
                        "end": buf[-1]["e"],
                        "lastWordEnd": buf[-1]["e"],
                        "hz": txt,
                        "words": [{"w": b["w"], "s": b["s"], "e": b["e"]} for b in buf],
                    })
                buf = []
                buf_cjk = 0
        return normalize_sentences(sents)

    out = []
    for ev in events:
        segs = ev.get("segs")
        if not segs:
            continue
        base_ms = float(ev.get("tStartMs") or 0)
        dur_ms = ev.get("dDurationMs")
        start_s = round(max(0.0, base_ms / 1000.0), 3)
        raw_txt = "".join(str(s.get("utf8") or "") for s in segs)
        hz, vi = extract_zh_from_cue(raw_txt)
        if not hz:
            continue
        end_s = round(start_s + float(dur_ms) / 1000.0, 3) if dur_ms else round(start_s + _natural_dur(hz), 3)
        words = []
        if len(segs) > 1 and any(int(s.get("tOffsetMs") or 0) > 0 for s in segs):
            for k, sg in enumerate(segs):
                wt = clean_text(sg.get("utf8") or "")
                if not wt:
                    continue
                ws = round(start_s + float(sg.get("tOffsetMs") or 0) / 1000.0, 3)
                nxt_off = (
                    round(start_s + float(segs[k + 1].get("tOffsetMs") or 0) / 1000.0, 3)
                    if k + 1 < len(segs) and int(segs[k + 1].get("tOffsetMs") or 0) > 0
                    else end_s
                )
                we = round(max(ws + 0.12, min(end_s, nxt_off)), 3)
                words.append({"w": wt, "s": ws, "e": we})
        entry = {"start": start_s, "end": max(start_s + 0.35, end_s), "hz": hz, "vi": vi}
        if words:
            entry["words"] = words
            entry["lastWordEnd"] = words[-1]["e"]
        out.append(entry)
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
    if raw_s.startswith("{"):
        return _parse_json3_obj(json.loads(raw_s))

    # YouTube srv3 XML with `<p t=".." d=".."><s t="..">...</s></p>`
    if re.search(r'<p\b[^>]*\bt="\d+"', raw_s, re.I):
        evs = []
        for m in re.finditer(r"<p\b([^>]*)>([\s\S]*?)</p>", raw_s, re.I):
            attrs, body = m.group(1), m.group(2)
            tm = re.search(r'\bt="(\d+)"', attrs)
            if not tm:
                continue
            dm = re.search(r'\bd="(\d+)"', attrs)
            a_app = 1 if re.search(r'\ba="1"', attrs) else 0
            t_ms = int(tm.group(1))
            d_ms = int(dm.group(1)) if dm else 2800
            if "<s" in body:
                segs = []
                for sm in re.finditer(r"<s\b([^>]*)>([\s\S]*?)</s>", body, re.I):
                    om = re.search(r'\bt="(\d+)"', sm.group(1))
                    segs.append({
                        "utf8": html.unescape(sm.group(2)),
                        "tOffsetMs": int(om.group(1)) if om else 0,
                    })
                if segs:
                    evs.append({"tStartMs": t_ms, "dDurationMs": d_ms, "aAppend": a_app, "segs": segs})
                    continue
            hz, vi = extract_zh_from_cue(body)
            if hz:
                evs.append({
                    "tStartMs": t_ms,
                    "dDurationMs": d_ms,
                    "aAppend": a_app,
                    "segs": [{"utf8": f"{hz}\n{vi}" if vi else hz, "tOffsetMs": 0}],
                })
        if evs:
            return _parse_json3_obj({"events": evs})

    out: list[dict] = []
    if "<text" in raw_s:
        for m in re.finditer(r'<text\b[^>]*\bstart="([\d.]+)"(?:[^>]*\bdur="([\d.]+)")?[^>]*>([\s\S]*?)</text>', raw_s, re.I):
            start = float(m.group(1))
            dur = max(0.35, float(m.group(2) or "2.5"))
            hz, vi = extract_zh_from_cue(m.group(3))
            if hz:
                out.append({"start": start, "end": start + dur, "hz": hz, "vi": vi})
        if out:
            return normalize_sentences(out)

    if 'begin="' in raw_s:
        for m in re.finditer(r"<p\b([^>]*)>([\s\S]*?)</p>", raw_s, re.I):
            attrs, body = m.group(1), m.group(2)
            bm = re.search(r'\bbegin="([^"]+)"', attrs)
            if not bm:
                continue
            start = _parse_time_sec(bm.group(1))
            em = re.search(r'\bend="([^"]+)"', attrs)
            dm = re.search(r'\bdur="([^"]+)"', attrs)
            end_v = _parse_time_sec(em.group(1)) if em else (start + max(0.35, _parse_time_sec(dm.group(1) if dm else "2.5")))
            hz, vi = extract_zh_from_cue(body)
            if hz:
                out.append({"start": start, "end": max(start + 0.35, end_v), "hz": hz, "vi": vi})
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
            start = _parse_time_sec(s_str)
            end = max(_parse_time_sec(e_str.strip().split()[0]), start + 0.35)
            hz, vi = extract_zh_from_cue("\n".join(lines[t_idx + 1 :]))
            if hz:
                out.append({"start": start, "end": end, "hz": hz, "vi": vi})
        return normalize_sentences(out)

    return []


def _snippets_to_out(snippets) -> list[dict]:
    out = []
    for it in snippets:
        text = it.text if hasattr(it, "text") else it.get("text", "")
        start = float(it.start if hasattr(it, "start") else it.get("start", 0))
        dur = max(0.35, float(it.duration if hasattr(it, "duration") else it.get("duration", 2.5)))
        out.append({"start": round(start, 3), "end": round(start + dur, 3), "hz": text})
    return normalize_sentences(out)


def _gtx_translate_zh(text: str, sl: str) -> str:
    c5_url = (
        "https://clients5.google.com/translate_a/t?client=dict-chrome-ex"
        f"&sl={urllib.parse.quote(sl)}&tl=zh-CN&q={urllib.parse.quote(text)}"
    )
    try:
        req = urllib.request.Request(c5_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            if isinstance(data, list) and data:
                if isinstance(data[0], str):
                    return data[0]
                if isinstance(data[0], list) and data[0] and isinstance(data[0][0], str):
                    return data[0][0]
    except Exception:
        pass
    return ""


def _translate_segments_to_zh(sentences: list[dict], src_lang: str) -> list[dict]:
    sl = (src_lang or "auto").split("-")[0] or "auto"
    subset = (sentences or [])[:350]
    if not subset:
        return []
    out: list[Optional[dict]] = [None] * len(subset)
    todo: list[tuple[int, dict, str]] = []
    for i, s in enumerate(subset):
        hz = str(s.get("hz") or "").strip()
        compact = re.sub(r"\s+", "", hz)
        if compact and (_count_cjk(compact) / len(compact)) >= 0.4:
            out[i] = s
        elif hz:
            todo.append((i, s, hz))
    for idx in range(0, len(todo), 15):
        chunk = todo[idx : idx + 15]
        try:
            full = _gtx_translate_zh("\n".join(x[2] for x in chunk), sl)
            lines = [ln.strip() for ln in full.splitlines() if ln.strip()]
            if len(lines) == len(chunk):
                for (orig_i, seg, _), zh in zip(chunk, lines):
                    out[orig_i] = {"start": seg["start"], "end": seg["end"], "hz": zh}
        except Exception:
            continue
    return normalize_sentences([x for x in out if x is not None])


def _prepare_cookie_file() -> Optional[str]:
    b64 = os.environ.get("YOUTUBE_COOKIES_B64", "").strip()
    raw_txt = os.environ.get("YT_COOKIES_TXT", "").strip()
    content = ""
    if b64:
        try:
            content = base64.b64decode(b64).decode("utf-8", errors="ignore").strip()
        except Exception:
            content = ""
    elif raw_txt:
        content = raw_txt
    if not content:
        return None
    cookie_path = "/tmp/yt_cookies.txt"
    try:
        with open(cookie_path, "w", encoding="utf-8") as f:
            f.write(content + "\n")
        return cookie_path
    except Exception:
        return None


def fetch_via_transcript_api(video_id: str) -> tuple[str, str, list[dict]]:
    from youtube_transcript_api import YouTubeTranscriptApi

    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    if proxy:
        from youtube_transcript_api.proxies import GenericProxyConfig

        api = YouTubeTranscriptApi(proxy_config=GenericProxyConfig(http_url=proxy, https_url=proxy))
    else:
        api = YouTubeTranscriptApi()

    tlist = api.list(video_id)
    for finder_name in ("find_manually_created_transcript", "find_generated_transcript", "find_transcript"):
        finder = getattr(tlist, finder_name, None)
        if not finder:
            continue
        try:
            tr = finder(ZH_LANGS)
            sents = _snippets_to_out(list(tr.fetch()))
            if is_mostly_chinese(sents):
                return "", getattr(tr, "language_code", "zh-Hans"), sents
        except Exception:
            pass

    for tr in list(tlist):
        if getattr(tr, "is_translatable", True):
            try:
                sents = _snippets_to_out(list(tr.translate("zh-Hans").fetch()))
                if is_mostly_chinese(sents):
                    return "", "zh-Hans", sents
            except Exception:
                pass
    raise ValueError("transcript-api: no zh captions")


def fetch_via_ytdlp(video_id: str) -> tuple[str, str, list[dict]]:
    import requests
    from yt_dlp import YoutubeDL

    opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "socket_timeout": 6,
        "extractor_args": {
            "youtube": {
                "player_client": ["android_vr", "tv_embedded", "web_embedded", "ios", "mweb"],
            }
        },
    }
    proxy = os.environ.get("YT_PROXY_URL", "").strip()
    if proxy:
        opts["proxy"] = proxy
    cookie_file = _prepare_cookie_file()
    if cookie_file:
        opts["cookiefile"] = cookie_file

    with YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)

    title = info.get("title", "") or ""
    subs = info.get("subtitles") or {}
    autos = info.get("automatic_captions") or {}
    candidates: list[tuple[str, list[dict], bool]] = []

    for is_auto, pool in ((False, subs), (True, autos)):
        for lang in ZH_LANGS:
            for k, fmts in pool.items():
                if k.lower() == lang.lower():
                    candidates.append((k, fmts, is_auto))

    for is_auto, pool in ((False, subs), (True, autos)):
        for lang, fmts in pool.items():
            if not any(lang.lower() == z.lower() for z in ZH_LANGS):
                candidates.append((lang, fmts, is_auto))

    for lang, fmts, _ in candidates:
        # Always prioritize `json3` -> `srv3` -> `vtt` to preserve word-level timestamps!
        fmt = (
            next((f for f in fmts if f.get("ext") == "json3"), None)
            or next((f for f in fmts if f.get("ext") == "srv3"), None)
            or next((f for f in fmts if f.get("ext") in ("vtt", "ttml")), None)
            or (fmts[0] if fmts else None)
        )
        if not fmt or not fmt.get("url"):
            continue
        raw_url = fmt["url"]
        is_zh = any(lang.lower() == z.lower() for z in ZH_LANGS) or lang.lower().startswith(("zh", "cmn", "yue"))
        urls_to_try = [raw_url] if is_zh else [
            raw_url + (("&" if "?" in raw_url else "?") + "tlang=zh-Hans") if "tlang=" not in raw_url else raw_url,
            raw_url,
        ]
        for try_url in urls_to_try:
            r = requests.get(try_url, timeout=6, headers={"User-Agent": "Mozilla/5.0"})
            if not r.ok or len(r.text) < 10:
                continue
            sents = _parse_ttml_or_vtt(r.text)
            if not sents:
                continue
            if is_mostly_chinese(sents):
                return title, ("zh-Hans" if not is_zh else lang), sents
            if not is_zh:
                zh_sents = _translate_segments_to_zh(sents, lang)
                if is_mostly_chinese(zh_sents):
                    return title, "zh-Hans", zh_sents

    raise ValueError("yt-dlp: no usable zh captions")


def fetch_title_oembed(video_id: str) -> str:
    try:
        import requests

        r = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            timeout=3,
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
    winner_payload: Optional[dict] = None

    # Race yt-dlp (word-level json3 + multi-client) AND youtube-transcript-api concurrently!
    with ThreadPoolExecutor(max_workers=2) as pool:
        fut_map = {
            pool.submit(fetch_via_ytdlp, video_id): "render-yt-dlp-v4",
            pool.submit(fetch_via_transcript_api, video_id): "render-transcript-api-v4",
        }
        for fut in as_completed(fut_map, timeout=7.0):
            src_name = fut_map[fut]
            try:
                title, lang, sents = fut.result()
                if sents and is_mostly_chinese(sents):
                    winner_payload = {
                        "videoId": video_id,
                        "title": title or fetch_title_oembed(video_id),
                        "lang": lang,
                        "sentences": sents,
                        "source": src_name,
                    }
                    break
            except Exception as exc:
                errors.append(f"{src_name}: {exc}")

    if not winner_payload:
        raise RuntimeError(" | ".join(errors) or "Không tìm thấy phụ đề tiếng Trung")

    _cache_set(video_id, winner_payload)
    return winner_payload


@app.get("/")
@app.get("/health")
def health():
    with _cache_lock:
        cached_count = len(_cache)
    return {
        "status": "ok",
        "service": "coropinyin-transcript-backend-v4",
        "cached": cached_count,
        "hasCookies": bool(os.environ.get("YOUTUBE_COOKIES_B64") or os.environ.get("YT_COOKIES_TXT")),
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
        status = 422 if "no usable zh" in msg.lower() or "no zh" in msg.lower() else 502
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
