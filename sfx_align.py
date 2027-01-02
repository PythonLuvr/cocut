"""
Real SFX peak/onset analyzer & Openverse CC-audio search helper for CoCut.

- analyze_sfx(path): decodes audio via ffmpeg to mono 16kHz float32, finds real
  duration, first audible onset, loudest transient peak, and clean hit window
  so SFX never start in dead silence or past EOF.
- search_openverse(query, limit=12): queries Openverse public audio API (no key)
  for real openly-licensed sound effects / music.
"""
import json
import pathlib
import subprocess
import urllib.parse
import urllib.request
import numpy as np


def _decode_mono_f32(path: str, sr: int = 16000) -> np.ndarray:
    raw = subprocess.check_output(
        [
            "ffmpeg", "-v", "error", "-i", str(path),
            "-ac", "1", "-ar", str(sr), "-f", "f32le", "-",
        ],
        timeout=30,
    )
    return np.frombuffer(raw, dtype=np.float32)


def analyze_sfx(src: str, target_cut_s: float | None = None, sr: int = 16000) -> dict:
    p = pathlib.Path(src)
    if not p.exists():
        return {"ok": False, "error": f"File not found: {src}"}
    try:
        y = _decode_mono_f32(str(p), sr=sr)
    except Exception as e:
        return {"ok": False, "error": f"ffmpeg decode failed: {e}"}

    if y.size == 0:
        return {"ok": False, "error": "Empty audio stream"}

    dur_s = float(y.size) / sr
    # 10ms RMS window for crisp transient detection
    win = max(1, int(sr * 0.01))
    n_frames = max(1, y.size // win)
    rms = np.sqrt(np.mean(y[: n_frames * win].reshape(n_frames, win) ** 2, axis=1) + 1e-12)
    max_rms = float(np.max(rms))
    if max_rms < 1e-4:
        return {"ok": False, "error": "Audio file is silent"}

    peak_idx = int(np.argmax(rms))
    peak_s = round(peak_idx * 0.01, 3)

    # First audible onset above 10% of peak RMS
    onset_thresh = max(0.005, max_rms * 0.10)
    onset_indices = np.where(rms >= onset_thresh)[0]
    onset_s = round(float(onset_indices[0]) * 0.01, 3) if onset_indices.size else 0.0

    # End of active hit: last frame above 6% of peak RMS within 2.5s after peak
    tail_thresh = max(0.003, max_rms * 0.06)
    search_end = min(n_frames, peak_idx + int(2.5 / 0.01))
    tail_rel = np.where(rms[peak_idx:search_end] >= tail_thresh)[0]
    hit_end_s = round(min(dur_s, (peak_idx + (int(tail_rel[-1]) + 1 if tail_rel.size else 10)) * 0.01), 3)

    # Trim dead leading silence (keep 20ms pre-roll before onset)
    suggested_in = round(max(0.0, onset_s - 0.02), 3)
    suggested_dur = round(max(0.12, min(dur_s - suggested_in, hit_end_s - suggested_in + 0.05)), 3)

    out = {
        "ok": True,
        "src": str(p),
        "duration_s": round(dur_s, 3),
        "onset_s": onset_s,
        "peak_s": peak_s,
        "peak_db": round(20.0 * float(np.log10(max_rms + 1e-12)), 2),
        "suggested_in": suggested_in,
        "suggested_dur": suggested_dur,
    }
    if target_cut_s is not None:
        # Place clip so its loudest peak lands dead-on target_cut_s
        peak_offset = max(0.0, peak_s - suggested_in)
        out["recommended_tl_start"] = round(max(0.0, float(target_cut_s) - peak_offset), 3)
    return out


def search_openverse(query: str, limit: int = 12, cc0_only: bool = False) -> dict:
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "Empty query", "results": []}
    params = {
        "q": q,
        "page_size": max(1, min(20, int(limit))),
    }
    if cc0_only:
        params["license"] = "cc0"
    else:
        params["license_type"] = "commercial"
    url = "https://api.openverse.org/v1/audio/?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "CoCut/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode("utf-8"))
    except Exception as e:
        return {"ok": False, "error": f"Openverse request failed: {e}", "results": []}

    results = []
    for item in data.get("results", []):
        dur_ms = item.get("duration") or 0
        results.append({
            "id": item.get("id", ""),
            "title": item.get("title", "Untitled"),
            "creator": item.get("creator", ""),
            "duration_s": round(float(dur_ms) / 1000.0, 2) if dur_ms else None,
            "license": item.get("license", ""),
            "url": item.get("url", ""),
            "source": item.get("source", ""),
            "filetype": item.get("filetype", ""),
        })
    return {"ok": True, "query": q, "count": len(results), "results": results}
