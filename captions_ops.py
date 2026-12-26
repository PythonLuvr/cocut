"""Auto-captions, SRT I/O, and energy-aligned karaoke word timing for CoCut.

Works cleanly with or without local Whisper installed:
- If `faster_whisper` or `openai-whisper` (`whisper`) is installed in the Python
  environment, `start_transcribe_job()` runs local speech-to-text with word
  timestamps.
- Otherwise, CoCut degrades gracefully with `needs_whisper: True` and supports
  full SRT import/export plus real FFmpeg voice-activity energy alignment for
  karaoke word timing.
"""

from __future__ import annotations

import copy
import html
import importlib.util
import math
import os
import pathlib
import re
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable

import numpy as np

_TAG_RE = re.compile(r"<[^>]+>")
_ASS_OVERRIDE_RE = re.compile(r"\{[^}]*\}")
_TS_RE = re.compile(
    r"^\s*(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?\s*$"
)
_WORD_RE = re.compile(r"\S+")

_SAMPLE_RATE = 8000
_HOP_SAMPLES = 80  # 10 ms frames at 8 kHz


def _has_module(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def get_status() -> dict[str, Any]:
    """Report available transcription and alignment engines."""
    has_faster = _has_module("faster_whisper")
    has_openai = _has_module("whisper")
    if has_faster:
        active = "faster_whisper"
        msg = "Local faster-whisper engine ready."
    elif has_openai:
        active = "openai_whisper"
        msg = "Local OpenAI Whisper engine ready."
    else:
        active = "energy_align"
        msg = (
            "Whisper is not installed; SRT import/export and FFmpeg "
            "energy-aligned karaoke timing are ready."
        )
    return {
        "ok": True,
        "engines": {
            "faster_whisper": has_faster,
            "openai_whisper": has_openai,
            "energy_align": True,
        },
        "active_engine": active,
        "message": msg,
    }


def _strip_tags(text: str) -> str:
    cleaned = _TAG_RE.sub("", text or "")
    cleaned = _ASS_OVERRIDE_RE.sub("", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _parse_timestamp(raw: str) -> float | None:
    m = _TS_RE.match(raw or "")
    if not m:
        return None
    hours = int(m.group(1) or 0)
    minutes = int(m.group(2))
    seconds = int(m.group(3))
    frac_str = (m.group(4) or "0").ljust(3, "0")[:3]
    ms = int(frac_str)
    return hours * 3600.0 + minutes * 60.0 + seconds + ms / 1000.0


def _format_timestamp(seconds: float) -> str:
    try:
        val = float(seconds)
    except (TypeError, ValueError):
        val = 0.0
    if not math.isfinite(val) or val < 0.0:
        val = 0.0
    total_ms = int(round(val * 1000.0))
    hours, rem = divmod(total_ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def _char_weight(word: str) -> float:
    alnum = sum(1 for ch in word if ch.isalnum())
    base = max(1.0, float(alnum if alnum > 0 else len(word)))
    # Slight pause bonus on trailing clause punctuation.
    if word.endswith((".", "!", "?")):
        base += 1.4
    elif word.endswith((",", ";", ":")):
        base += 0.8
    return base


def _distribute_words_weighted(text: str, start: float, end: float) -> list[dict[str, Any]]:
    tokens = _WORD_RE.findall(text or "")
    if not tokens:
        return []
    s = float(start)
    e = max(s + 0.02, float(end))
    dur = e - s
    weights = [_char_weight(w) for w in tokens]
    total = sum(weights) or float(len(tokens))

    words: list[dict[str, Any]] = []
    cursor = s
    for idx, (tok, w) in enumerate(zip(tokens, weights)):
        if idx == len(tokens) - 1:
            w_end = e
        else:
            w_end = min(e, cursor + dur * (w / total))
        w_start = max(s, min(cursor, w_end))
        words.append({"w": tok, "s": round(w_start, 3), "e": round(w_end, 3)})
        cursor = w_end
    return words


def parse_srt(srt_text: str) -> list[dict[str, Any]]:
    """Parse SRT content into structured caption segments with word timings.

    Handles UTF-8 BOM, CRLF/CR/LF newlines, comma and dot millisecond
    separators, multi-line cues, optional cue indices, and HTML/ASS tags.
    """
    if not srt_text:
        return []
    normalized = (
        str(srt_text)
        .lstrip("\ufeff")
        .replace("\r\n", "\n")
        .replace("\r", "\n")
    )
    blocks = re.split(r"\n[ \t]*\n+", normalized.strip())
    items: list[dict[str, Any]] = []

    for blk in blocks:
        lines = [ln.rstrip() for ln in blk.split("\n") if ln.strip() != ""]
        if not lines:
            continue

        # Locate the timing arrow line (index line may be omitted).
        arrow_idx = -1
        for i, ln in enumerate(lines[:3]):
            if "-->" in ln:
                arrow_idx = i
                break
        if arrow_idx < 0:
            continue

        time_parts = lines[arrow_idx].split("-->", 1)
        if len(time_parts) != 2:
            continue
        start_raw = time_parts[0].strip()
        # Strip optional WebVTT-style positioning tokens after end timestamp.
        end_raw = time_parts[1].strip().split()[0] if time_parts[1].strip() else ""

        start = _parse_timestamp(start_raw)
        end = _parse_timestamp(end_raw)
        if start is None or end is None:
            continue
        if end <= start:
            end = start + 0.05

        raw_text = " ".join(lines[arrow_idx + 1 :])
        text = _strip_tags(raw_text)
        if not text:
            continue

        idx = len(items)
        s_r = round(start, 3)
        e_r = round(end, 3)
        items.append(
            {
                "id": f"cap_{idx:04d}",
                "start": s_r,
                "end": e_r,
                "text": text,
                "words": _distribute_words_weighted(text, s_r, e_r),
            }
        )
    return items


def format_srt(items: list[dict[str, Any]]) -> str:
    """Format CoCut `texts` or `transcript` items into valid SRT text.

    Skips entries marked `cut: True`, `disabled: True`, or with empty text.
    """
    if not items:
        return ""

    entries: list[tuple[float, float, str]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("cut") or item.get("disabled"):
            continue
        raw_text = item.get("text")
        if raw_text is None:
            continue
        text = str(raw_text).strip()
        if not text:
            continue

        try:
            start = float(item.get("start", 0.0))
        except (TypeError, ValueError):
            start = 0.0
        if "end" in item and item.get("end") is not None:
            try:
                end = float(item["end"])
            except (TypeError, ValueError):
                end = start + 2.0
        elif "dur" in item and item.get("dur") is not None:
            try:
                end = start + float(item["dur"])
            except (TypeError, ValueError):
                end = start + 2.0
        else:
            end = start + 2.0

        if not math.isfinite(start) or start < 0.0:
            start = 0.0
        if not math.isfinite(end) or end <= start:
            end = start + 0.05
        entries.append((start, end, text))

    entries.sort(key=lambda row: (row[0], row[1]))

    blocks = []
    for i, (start, end, text) in enumerate(entries, start=1):
        blocks.append(
            f"{i}\n{_format_timestamp(start)} --> {_format_timestamp(end)}\n{text}"
        )
    return ("\n\n".join(blocks) + "\n") if blocks else ""


def _extract_pcm_8k(audio_path: str | pathlib.Path, timeout: int = 60) -> np.ndarray | None:
    """Extract 8 kHz mono float32 PCM via FFmpeg using an auto-cleaned temp file."""
    src = pathlib.Path(audio_path)
    if not src.exists() or not src.is_file():
        return None

    tmp_path = None
    try:
        fd, tmp_name = tempfile.mkstemp(prefix="cocut_vad_", suffix=".f32")
        os.close(fd)
        tmp_path = pathlib.Path(tmp_name)

        cmd = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(src),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(_SAMPLE_RATE),
            "-f",
            "f32le",
            str(tmp_path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=max(5, int(timeout)))
        if res.returncode != 0 or not tmp_path.exists() or tmp_path.stat().st_size == 0:
            return None
        pcm = np.fromfile(str(tmp_path), dtype=np.float32)
        if pcm.size == 0:
            return None
        return np.nan_to_num(pcm, nan=0.0, posinf=0.0, neginf=0.0)
    except Exception:
        return None
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass


def _compute_rms_envelope(pcm: np.ndarray, hop: int = _HOP_SAMPLES) -> np.ndarray:
    """Compute a lightly smoothed RMS energy envelope at 100 Hz (10 ms frames)."""
    n_frames = pcm.size // hop
    if n_frames <= 0:
        return np.array([], dtype=np.float32)
    trimmed = pcm[: n_frames * hop].reshape(n_frames, hop)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1, dtype=np.float64)).astype(np.float32)
    if rms.size >= 3:
        kernel = np.array([0.2, 0.6, 0.2], dtype=np.float32)
        rms = np.convolve(rms, kernel, mode="same")
    return rms


def _align_segment_with_energy(
    text: str,
    start: float,
    end: float,
    env: np.ndarray,
    frame_s: float,
) -> list[dict[str, Any]]:
    tokens = _WORD_RE.findall(text or "")
    if not tokens:
        return []
    s = max(0.0, float(start))
    e = max(s + 0.02, float(end))
    if env.size == 0:
        return _distribute_words_weighted(text, s, e)

    i0 = max(0, min(env.size - 1, int(math.floor(s / frame_s))))
    i1 = max(i0 + 1, min(env.size, int(math.ceil(e / frame_s))))
    seg_env = env[i0:i1]
    if seg_env.size < 2:
        return _distribute_words_weighted(text, s, e)

    peak = float(np.max(seg_env))
    if peak <= 1e-5:
        return _distribute_words_weighted(text, s, e)

    # Subtract local noise floor and emphasize voiced frames.
    noise_floor = float(np.percentile(seg_env, 15))
    thresh = max(noise_floor * 1.15, peak * 0.06)
    active = np.maximum(0.0, seg_env - noise_floor)
    voiced = seg_env >= thresh

    if not np.any(voiced):
        return _distribute_words_weighted(text, s, e)

    # Trim dead leading/trailing silence inside the cue gently.
    voiced_indices = np.flatnonzero(voiced)
    lead_idx = max(0, int(voiced_indices[0]) - 1)
    tail_idx = min(seg_env.size - 1, int(voiced_indices[-1]) + 1)

    sub_start = max(s, (i0 + lead_idx) * frame_s)
    sub_end = min(e, (i0 + tail_idx + 1) * frame_s)
    if sub_end - sub_start < 0.04 * len(tokens):
        # Too tight to squeeze words naturally; keep full segment span.
        sub_start, sub_end = s, e
        sub_env = active
    else:
        sub_env = active[lead_idx : tail_idx + 1]

    if sub_env.size < 2 or float(np.sum(sub_env)) <= 1e-6:
        return _distribute_words_weighted(text, sub_start, sub_end)

    # Blend 75% real voice-activity energy with 25% uniform baseline so words
    # snap to voiced energy peaks without collapsing to zero width in pauses.
    energy_norm = sub_env / (float(np.mean(sub_env)) + 1e-6)
    density = 0.75 * np.power(np.maximum(0.0, energy_norm), 0.85) + 0.25
    cdf = np.cumsum(density, dtype=np.float64)
    cdf = cdf / cdf[-1]

    char_weights = np.array([_char_weight(tok) for tok in tokens], dtype=np.float64)
    char_cdf = np.cumsum(char_weights) / np.sum(char_weights)

    n = sub_env.size
    sub_dur = sub_end - sub_start
    words: list[dict[str, Any]] = []
    prev_t = sub_start

    for idx, tok in enumerate(tokens):
        if idx == len(tokens) - 1:
            w_end = sub_end
        else:
            target = float(char_cdf[idx])
            pos = int(np.searchsorted(cdf, target, side="left"))
            pos = max(0, min(n - 1, pos))
            # Linear interpolation within the energy frame for smoother boundaries.
            prev_c = float(cdf[pos - 1]) if pos > 0 else 0.0
            cur_c = float(cdf[pos])
            frac = (target - prev_c) / (cur_c - prev_c) if cur_c > prev_c else 0.0
            frame_pos = pos + max(0.0, min(1.0, frac))
            raw_t = sub_start + sub_dur * (frame_pos / n)
            # Blend slightly with pure char-length target to keep readability steady.
            lin_t = sub_start + sub_dur * target
            w_end = 0.78 * raw_t + 0.22 * lin_t
            w_end = max(prev_t, min(sub_end, w_end))

        w_start = max(s, min(prev_t, w_end))
        w_end = max(w_start, min(e, w_end))
        words.append({"w": tok, "s": round(w_start, 3), "e": round(w_end, 3)})
        prev_t = w_end

    return words


def align_karaoke_words(
    audio_path: str | pathlib.Path | None,
    items: list[dict[str, Any]],
    timeout: int = 60,
) -> list[dict[str, Any]]:
    """Compute energy-weighted karaoke word timestamps for each caption item.

    Uses FFmpeg to decode 8 kHz mono float32 PCM and aligns words to the real
    voice-activity energy envelope. Falls back gracefully to character-length
    weighting if FFmpeg or the audio file is unavailable.
    """
    if not items:
        return []

    pcm = _extract_pcm_8k(audio_path, timeout=timeout) if audio_path else None
    env = _compute_rms_envelope(pcm, _HOP_SAMPLES) if pcm is not None else np.array([], dtype=np.float32)
    frame_s = _HOP_SAMPLES / float(_SAMPLE_RATE)

    aligned: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        out = copy.deepcopy(item)
        text = str(out.get("text") or "").strip()
        try:
            start = float(out.get("start", 0.0))
        except (TypeError, ValueError):
            start = 0.0
        try:
            end = float(out.get("end", start + 0.05))
        except (TypeError, ValueError):
            end = start + 0.05
        if end <= start:
            end = start + 0.05

        if not text:
            out["words"] = []
        elif env.size > 0:
            out["words"] = _align_segment_with_energy(text, start, end, env, frame_s)
        else:
            out["words"] = _distribute_words_weighted(text, start, end)
        aligned.append(out)
    return aligned


def start_transcribe_job(
    audio_path: str | pathlib.Path,
    model: str = "base",
    language: str = "en",
    progress_cb: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Transcribe audio locally using faster-whisper or openai-whisper.

    Returns cleanly with `needs_whisper: True` when neither engine is installed.
    """
    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            try:
                progress_cb(max(0.0, min(100.0, float(pct))), msg)
            except Exception:
                pass

    has_faster = _has_module("faster_whisper")
    has_openai = _has_module("whisper")
    if not has_faster and not has_openai:
        return {
            "ok": False,
            "needs_whisper": True,
            "error": "Local Whisper engine not installed",
            "hint": (
                "Install faster-whisper in CoCut's Python environment, "
                "or use Import .SRT / Align Karaoke"
            ),
        }

    src = pathlib.Path(audio_path) if audio_path else None
    if not src or not src.exists() or not src.is_file():
        return {"ok": False, "error": f"Audio file not found: {audio_path}"}

    lang = str(language or "en").strip() or None
    model_name = str(model or "base").strip() or "base"

    if has_faster:
        try:
            _report(5.0, f"Loading faster-whisper ({model_name})...")
            from faster_whisper import WhisperModel  # type: ignore

            fw_model = WhisperModel(model_name, device="auto", compute_type="int8")
            _report(15.0, "Transcribing audio...")
            raw_segments, info = fw_model.transcribe(
                str(src),
                language=lang if lang and lang.lower() != "auto" else None,
                word_timestamps=True,
                vad_filter=True,
            )
            dur = float(getattr(info, "duration", 0.0) or 0.0)
            segments: list[dict[str, Any]] = []
            for seg in raw_segments:
                text = str(getattr(seg, "text", "") or "").strip()
                if not text:
                    continue
                s = round(max(0.0, float(getattr(seg, "start", 0.0))), 3)
                e = round(max(s + 0.05, float(getattr(seg, "end", s + 0.05))), 3)
                words: list[dict[str, Any]] = []
                for w in getattr(seg, "words", None) or []:
                    wt = str(getattr(w, "word", "") or "").strip()
                    if not wt:
                        continue
                    ws = round(max(s, float(getattr(w, "start", s))), 3)
                    we = round(max(ws, min(e, float(getattr(w, "end", ws)))), 3)
                    words.append({"w": wt, "s": ws, "e": we})
                if not words:
                    words = _distribute_words_weighted(text, s, e)
                segments.append(
                    {
                        "id": f"cap_{len(segments):04d}",
                        "start": s,
                        "end": e,
                        "text": text,
                        "words": words,
                    }
                )
                if dur > 0.0:
                    _report(15.0 + 80.0 * min(1.0, e / dur), f"Transcribed {e:.1f}s / {dur:.1f}s")
            _report(100.0, f"Transcribed {len(segments)} captions.")
            return {
                "ok": True,
                "engine": "faster_whisper",
                "model": model_name,
                "language": getattr(info, "language", lang or "en"),
                "segments": segments,
            }
        except Exception as exc:
            return {"ok": False, "engine": "faster_whisper", "error": str(exc)}

    try:
        _report(5.0, f"Loading Whisper ({model_name})...")
        import whisper  # type: ignore

        oa_model = whisper.load_model(model_name)
        _report(20.0, "Transcribing audio...")
        result = oa_model.transcribe(
            str(src),
            language=lang if lang and lang.lower() != "auto" else None,
            word_timestamps=True,
        )
        segments = []
        for seg in result.get("segments") or []:
            text = str(seg.get("text") or "").strip()
            if not text:
                continue
            s = round(max(0.0, float(seg.get("start", 0.0))), 3)
            e = round(max(s + 0.05, float(seg.get("end", s + 0.05))), 3)
            words = []
            for w in seg.get("words") or []:
                wt = str(w.get("word") or "").strip()
                if not wt:
                    continue
                ws = round(max(s, float(w.get("start", s))), 3)
                we = round(max(ws, min(e, float(w.get("end", ws)))), 3)
                words.append({"w": wt, "s": ws, "e": we})
            if not words:
                words = _distribute_words_weighted(text, s, e)
            segments.append(
                {
                    "id": f"cap_{len(segments):04d}",
                    "start": s,
                    "end": e,
                    "text": text,
                    "words": words,
                }
            )
        _report(100.0, f"Transcribed {len(segments)} captions.")
        return {
            "ok": True,
            "engine": "openai_whisper",
            "model": model_name,
            "language": result.get("language", lang or "en"),
            "segments": segments,
        }
    except Exception as exc:
        return {"ok": False, "engine": "openai_whisper", "error": str(exc)}
