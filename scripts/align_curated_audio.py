#!/usr/bin/env python3
"""
CoroPinyin — Acoustic silence-snapping for the curated video library.

For every video in public/data/catalog.json:
  1. Download a low-bitrate audio track with yt-dlp (cached in .audio_cache/).
  2. Decode with ffmpeg to 16 kHz mono PCM and compute RMS energy (dBFS) every 20 ms.
  3. For each subtitle sentence:
       - end still inside speech  -> push `end` forward to the real start of silence
         (max +0.9 s, always < next.start - 0.04 s)
       - start cuts into speech   -> pull `start` back to the real speech onset
         (max -0.35 s, never before prev.end + 0.02 s)
  4. Write the aligned transcript back to public/data/transcripts/<id>.json and sync the
     real video duration into catalog.json.

`--audit` measures dBFS at the player's stopAt for every sentence (no file changes).

Usage:
  python scripts/align_curated_audio.py --ids 4N33a-_OpJw cF6ur3rkhM8
  python scripts/align_curated_audio.py --all --workers 3
  python scripts/align_curated_audio.py --audit --ids 4N33a-_OpJw
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "public" / "data" / "catalog.json"
TRANSCRIPTS = ROOT / "public" / "data" / "transcripts"
AUDIO_CACHE = ROOT / ".audio_cache"

SR = 16000
FRAME = 0.02  # 20 ms
ABS_THRESHOLD_DB = -32.0
MAX_END_SHIFT = 0.9
MAX_START_SHIFT = 0.35
SILENCE_RUN_FRAMES = 3  # 60 ms of continuous silence = real pause


def download_audio(video_id: str) -> Path:
    AUDIO_CACHE.mkdir(exist_ok=True)
    for f in AUDIO_CACHE.glob(f"{video_id}.*"):
        if f.suffix != ".part" and f.stat().st_size > 10_000:
            return f
    from yt_dlp import YoutubeDL

    opts = {
        "quiet": True,
        "no_warnings": True,
        "format": "ba[abr<=72]/worstaudio/ba",
        "outtmpl": str(AUDIO_CACHE / f"{video_id}.%(ext)s"),
        "noplaylist": True,
        "retries": 3,
    }
    with YoutubeDL(opts) as ydl:
        ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
    for f in AUDIO_CACHE.glob(f"{video_id}.*"):
        if f.suffix != ".part":
            return f
    raise RuntimeError("audio download failed")


def frame_db(audio_path: Path) -> np.ndarray:
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(audio_path), "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
        capture_output=True,
        check=True,
    )
    pcm = np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0
    hop = int(SR * FRAME)
    n = len(pcm) // hop
    if n == 0:
        raise RuntimeError("empty audio")
    frames = pcm[: n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    return 20.0 * np.log10(rms + 1e-9)


def speech_threshold(db: np.ndarray) -> float:
    """-32 dBFS by default; for videos with a constant music bed, sit just above the noise floor."""
    floor = float(np.percentile(db, 10))
    return max(ABS_THRESHOLD_DB, floor + 8.0)


def db_at(db: np.ndarray, t: float, half_window: float = 0.02) -> float:
    i0 = max(0, int((t - half_window) / FRAME))
    i1 = min(len(db), int((t + half_window) / FRAME) + 1)
    if i1 <= i0:
        return -120.0
    return float(np.mean(db[i0:i1]))


def align_sentences(sents: list[dict], db: np.ndarray, thr: float) -> tuple[list[dict], dict]:
    out = [dict(s) for s in sents]
    moved_end = moved_start = 0
    nframes = len(db)
    for i, s in enumerate(out):
        start, end = float(s["start"]), float(s["end"])
        prev_end = float(out[i - 1]["end"]) if i > 0 else 0.0
        next_start = float(out[i + 1]["start"]) if i + 1 < len(out) else end + 5.0

        # --- end: still in speech -> extend to the start of real silence
        if db_at(db, end) > thr:
            cap = min(end + MAX_END_SHIFT, next_start - 0.04)
            fi = int(end / FRAME)
            new_end = cap
            run = 0
            while fi < nframes and fi * FRAME <= cap:
                if db[fi] < thr:
                    run += 1
                    if run >= SILENCE_RUN_FRAMES:
                        new_end = (fi - SILENCE_RUN_FRAMES + 1) * FRAME
                        break
                else:
                    run = 0
                fi += 1
            if new_end > end + 0.005:
                s["end"] = round(new_end, 3)
                moved_end += 1

        # --- start: cuts into speech -> pull back to onset
        if db_at(db, start) > thr:
            floor_t = max(start - MAX_START_SHIFT, prev_end + 0.02)
            fi = int(start / FRAME)
            new_start = start
            while fi > 0 and (fi - 1) * FRAME >= floor_t:
                fi -= 1
                if db[fi] < thr:
                    new_start = (fi + 1) * FRAME
                    break
                new_start = fi * FRAME
            if new_start < start - 0.005:
                s["start"] = round(max(new_start, floor_t), 3)
                moved_start += 1

        if s["end"] - s["start"] < 0.65:
            s["end"] = round(min(s["start"] + 0.65, next_start - 0.02), 3)

    # invariant: monotonic, no overlap
    for i in range(len(out) - 1):
        if out[i]["end"] > out[i + 1]["start"] - 0.02:
            out[i]["end"] = round(out[i + 1]["start"] - 0.02, 3)

    # acoustic cut point: just inside the real pause that follows the last syllable
    for i, s in enumerate(out):
        end = float(s["end"])
        next_start = float(out[i + 1]["start"]) if i + 1 < len(out) else end + 2.0
        limit = next_start - 0.03
        fi = int(end / FRAME)
        silence_start = None
        run = 0
        while fi < nframes and fi * FRAME <= min(end + MAX_END_SHIFT, limit):
            if db[fi] < thr:
                run += 1
                if run >= SILENCE_RUN_FRAMES:
                    silence_start = (fi - SILENCE_RUN_FRAMES + 1) * FRAME
                    break
            else:
                run = 0
            fi += 1
        if silence_start is None:
            cut = min(end + 0.20, limit)
        else:
            gj = int(silence_start / FRAME)
            while gj < nframes and gj * FRAME < limit and db[gj] < thr:
                gj += 1
            silence_len = gj * FRAME - silence_start
            cut = min(silence_start + min(0.22, max(0.06, silence_len * 0.6)), limit)
        s["cut"] = round(cut, 3)
    return out, {"movedEnd": moved_end, "movedStart": moved_start}


def smart_stop_at(seg: dict, nxt: dict | None, user_tail: float = 0.35) -> float:
    """Mirror of computeSmartPlaybackWindow() in public/js/playback_controller.js (syncOffset = 0)."""
    end = float(seg["end"])
    ns = float(nxt["start"]) if nxt is not None else None
    if isinstance(seg.get("cut"), (int, float)):
        stop = float(seg["cut"]) + (user_tail - 0.35)
        stop = max(end - 0.05, stop)
        return min(stop, ns - 0.03) if ns is not None else stop
    if nxt is None:
        return end + max(0.35, user_tail)
    gap = ns - end
    if gap > 0.20:
        tail = max(min(0.75, max(0.35, gap * 0.60)), user_tail)
        return min(end + tail, ns - 0.03)
    return max(end, min(end + 0.20, ns - 0.03))


def audit(sents: list[dict], db: np.ndarray, thr: float) -> dict:
    ok_abs = ok_adapt = 0
    rows = []
    for i, s in enumerate(sents):
        nxt = sents[i + 1] if i + 1 < len(sents) else None
        stop = smart_stop_at(s, nxt)
        level = db_at(db, stop)
        tight = nxt is not None and float(nxt["start"]) - float(s["end"]) <= 0.20
        ok_abs += level < ABS_THRESHOLD_DB
        ok_adapt += level < thr or tight
        rows.append({"i": i + 1, "hz": s["hz"], "end": s["end"], "stopAt": round(stop, 3), "db": round(level, 1)})
    n = max(1, len(sents))
    return {
        "sentences": len(sents),
        "thresholdDb": round(thr, 1),
        "silentAtStopAbs32": round(100 * ok_abs / n, 1),
        "silentAtStopAdaptive": round(100 * ok_adapt / n, 1),
        "rows": rows,
    }


def process(video_id: str, do_audit: bool) -> dict:
    tpath = TRANSCRIPTS / f"{video_id}.json"
    sents = json.loads(tpath.read_text(encoding="utf-8"))
    audio = download_audio(video_id)
    db = frame_db(audio)
    thr = speech_threshold(db)
    duration = len(db) * FRAME
    if do_audit:
        return {"videoId": video_id, "duration": duration, **audit(sents, db, thr)}
    aligned, stats = align_sentences(sents, db, thr)
    tpath.write_text(json.dumps(aligned, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    after = audit(aligned, db, thr)
    after.pop("rows")
    return {"videoId": video_id, "duration": duration, **stats, **after}


def fmt_duration(sec: float) -> str:
    s = max(1, int(round(sec)))
    return f"{s // 60:02d}:{s % 60:02d}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ids", nargs="*", default=[], action="extend")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--audit", action="store_true")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--report", default="")
    args = ap.parse_args()

    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    ids = [c["videoId"] for c in catalog] if args.all else args.ids
    if not ids:
        ap.error("pass --ids ... or --all")

    results, failures = [], []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = {pool.submit(process, vid, args.audit): vid for vid in ids}
        for fut in as_completed(futs):
            vid = futs[fut]
            try:
                r = fut.result()
                results.append(r)
                print(f"OK  {vid}  n={r['sentences']}  stop@silence abs={r['silentAtStopAbs32']}%  adaptive={r['silentAtStopAdaptive']}%"
                      + ("" if args.audit else f"  movedEnd={r['movedEnd']} movedStart={r['movedStart']}"), flush=True)
            except Exception as e:  # keep going on per-video failures
                failures.append({"videoId": vid, "error": str(e)[:200]})
                print(f"ERR {vid}: {str(e)[:160]}", flush=True)

    if not args.audit:
        by_id = {r["videoId"]: r for r in results}
        for c in catalog:
            r = by_id.get(c["videoId"])
            if r:
                c["duration"] = fmt_duration(r["duration"])
                n = json.loads((TRANSCRIPTS / f"{c['videoId']}.json").read_text(encoding="utf-8"))
                c["sentenceCount"] = len(n)
                c["views"] = f"{len(n)} câu"
        CATALOG.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    total = sum(r["sentences"] for r in results) or 1
    abs_ok = sum(r["sentences"] * r["silentAtStopAbs32"] / 100 for r in results)
    ad_ok = sum(r["sentences"] * r["silentAtStopAdaptive"] / 100 for r in results)
    summary = {
        "videos": len(results),
        "failures": failures,
        "sentences": total,
        "silentAtStopAbs32": round(100 * abs_ok / total, 1),
        "silentAtStopAdaptive": round(100 * ad_ok / total, 1),
    }
    print(json.dumps(summary, ensure_ascii=False))
    if args.report:
        Path(args.report).write_text(json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=1), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
