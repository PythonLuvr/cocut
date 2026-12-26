"""Media processing helpers for CoCut.

Provides:
- extract_freeze_frame: single exact PNG frame extraction via FFmpeg
- remove_bg_image: RGBA PNG cutout via rembg (cached, atomic write)
- remove_bg_video: trimmed RGBA WebM (VP9 alpha) cutout via cv2 + rembg
- detect_beats: fast FFmpeg PCM decode + numpy spectral/energy onset peak detector
"""
import math
import os
import pathlib
import subprocess
import tempfile
import threading
import numpy as np

# Serialize lazy rembg session creation to avoid duplicate model downloads.
_rembg_lock = threading.Lock()
_rembg_sessions = {}


def _atomic_replace(tmp_path, out_path):
    """Replace out_path with tmp_path using retry backoff for Windows file locks."""
    import time

    last_err = None
    for attempt in range(7):
        try:
            os.replace(str(tmp_path), str(out_path))
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.03 * (2 ** attempt))
    try:
        pathlib.Path(tmp_path).unlink(missing_ok=True)
    except Exception:
        pass
    raise last_err


def _is_cached(out_path, src_path):
    """Return True if out_path exists, is non-empty, and is at least as new as src_path."""
    out_p = pathlib.Path(out_path)
    src_p = pathlib.Path(src_path)
    if not out_p.exists() or out_p.stat().st_size <= 0:
        return False
    try:
        return out_p.stat().st_mtime >= src_p.stat().st_mtime
    except OSError:
        return out_p.stat().st_size > 0


def _get_rembg_session(model_name="u2netp"):
    """Lazily initialize and cache a rembg ONNX session (u2netp with u2net fallback)."""
    with _rembg_lock:
        if model_name in _rembg_sessions:
            return _rembg_sessions[model_name]
        try:
            import rembg
        except Exception as exc:
            raise RuntimeError(f"rembg is not available: {exc}") from exc

        errors = []
        candidates = [model_name]
        if model_name != "u2net":
            candidates.append("u2net")
        for name in candidates:
            if name in _rembg_sessions:
                return _rembg_sessions[name]
            try:
                sess = rembg.new_session(name)
                _rembg_sessions[name] = sess
                return sess
            except Exception as exc:
                errors.append(f"{name}: {exc}")
        raise RuntimeError(
            "Failed to initialize rembg model (download may have failed or timed out). "
            + " | ".join(errors)
        )


def _probe_video_info(media_path):
    """Return (width, height, duration_s) for a media file via ffprobe."""
    cmd = [
        "ffprobe", "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height:format=duration",
        "-of", "json",
        str(media_path),
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(f"ffprobe failed for {media_path}: {(r.stderr or '').strip()[:300]}")
    import json
    data = json.loads(r.stdout or "{}")
    streams = data.get("streams") or []
    w = int(streams[0].get("width", 0)) if streams else 0
    h = int(streams[0].get("height", 0)) if streams else 0
    try:
        dur = float((data.get("format") or {}).get("duration", 0.0) or 0.0)
    except (TypeError, ValueError):
        dur = 0.0
    return w, h, dur


def extract_freeze_frame(media_path, time_s, out_path):
    """Extract an exact single PNG frame at time_s (clamped >= 0) atomically.

    Returns the resolved output path string.
    """
    src_p = pathlib.Path(media_path)
    if not src_p.exists() or not src_p.is_file():
        raise FileNotFoundError(f"Source media not found: {src_p}")

    out_p = pathlib.Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)

    try:
        t = float(time_s)
    except (TypeError, ValueError):
        t = 0.0
    if not math.isfinite(t) or t < 0.0:
        t = 0.0

    is_img = src_p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp", ".bmp")
    tmp_p = out_p.with_name(f"{out_p.stem}.tmp.{os.getpid()}.{threading.get_ident()}.png")
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if not is_img:
        cmd += ["-ss", f"{t:.3f}"]
    cmd += ["-i", str(src_p), "-frames:v", "1", "-q:v", "1", str(tmp_p)]

    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if r.returncode != 0 or not tmp_p.exists() or tmp_p.stat().st_size == 0:
            err = (r.stderr or "").strip()[-400:]
            raise RuntimeError(f"FFmpeg freeze-frame failed at {t:.3f}s: {err or 'empty output'}")
        _atomic_replace(tmp_p, out_p)
    except Exception:
        tmp_p.unlink(missing_ok=True)
        raise
    return str(out_p)


def remove_bg_image(src_path, out_path):
    """Remove background from an image using rembg and write an RGBA PNG atomically.

    Returns cached output immediately if out_path exists, is non-empty, and is newer than src_path.
    """
    src_p = pathlib.Path(src_path)
    if not src_p.exists() or not src_p.is_file():
        raise FileNotFoundError(f"Source image not found: {src_p}")

    out_p = pathlib.Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    if _is_cached(out_p, src_p):
        return str(out_p)

    try:
        import rembg
    except Exception as exc:
        raise RuntimeError(f"rembg is not available: {exc}") from exc

    raw_bytes = src_p.read_bytes()
    try:
        sess = _get_rembg_session("u2net")
        result_bytes = rembg.remove(raw_bytes, session=sess)
    except RuntimeError:
        raise
    except Exception as exc:
        raise RuntimeError(f"Background removal failed (model download or inference error): {exc}") from exc

    if not result_bytes:
        raise RuntimeError("rembg returned empty image data")

    tmp_p = out_p.with_name(f"{out_p.stem}.tmp.{os.getpid()}.{threading.get_ident()}.png")
    try:
        tmp_p.write_bytes(result_bytes)
        if tmp_p.stat().st_size == 0:
            raise RuntimeError("Cutout PNG output was empty")
        _atomic_replace(tmp_p, out_p)
    except Exception:
        tmp_p.unlink(missing_ok=True)
        raise
    return str(out_p)


def remove_bg_video(src_path, in_s, dur_s, out_path, max_dur_s=12.0, fps=15):
    """Create a VP9-alpha WebM cutout for a trimmed video segment using cv2 + rembg.

    Caps duration to max_dur_s to prevent runaway CPU jobs. Uses u2netp (fallback u2net).
    Writes output atomically and reuses cached output when newer than source.
    """
    src_p = pathlib.Path(src_path)
    if not src_p.exists() or not src_p.is_file():
        raise FileNotFoundError(f"Source video not found: {src_p}")

    out_p = pathlib.Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    if _is_cached(out_p, src_p):
        return str(out_p)

    try:
        import cv2
        import rembg
    except Exception as exc:
        raise RuntimeError(f"Video cutout dependencies (cv2/rembg) missing: {exc}") from exc

    in_t = max(0.0, float(in_s or 0.0))
    req_dur = float(dur_s) if dur_s is not None else max_dur_s
    if not math.isfinite(req_dur) or req_dur <= 0.0:
        req_dur = max_dur_s
    eff_dur = min(req_dur, float(max_dur_s))
    target_fps = max(1, int(fps or 15))

    src_w, src_h, src_dur = _probe_video_info(src_p)
    if src_dur > 0.0 and in_t >= src_dur:
        raise RuntimeError(f"Cutout start ({in_t:.2f}s) exceeds media duration ({src_dur:.2f}s)")
    if src_dur > 0.0:
        eff_dur = min(eff_dur, max(0.05, src_dur - in_t))

    # Initialize model before creating temp files / encoding subprocesses.
    session = _get_rembg_session("u2netp")

    tmp_webm = out_p.with_name(f"{out_p.stem}.tmp.{os.getpid()}.{threading.get_ident()}.webm")
    trim_dir = tempfile.mkdtemp(prefix="cocut_bg_")
    trim_mp4 = pathlib.Path(trim_dir) / "trim.mp4"
    enc_proc = None
    cap = None

    try:
        # Pre-trim and normalize FPS so VFR sources stay frame-accurate under cv2.
        trim_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-ss", f"{in_t:.3f}", "-t", f"{eff_dur:.3f}",
            "-i", str(src_p),
            "-vf", f"fps={target_fps},scale='trunc(iw/2)*2':'trunc(ih/2)*2'",
            "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18",
            "-pix_fmt", "yuv420p", str(trim_mp4),
        ]
        tr = subprocess.run(trim_cmd, capture_output=True, text=True, timeout=120)
        if tr.returncode != 0 or not trim_mp4.exists():
            raise RuntimeError(f"FFmpeg pre-trim failed: {(tr.stderr or '').strip()[-400:]}")

        cap = cv2.VideoCapture(str(trim_mp4))
        if not cap.isOpened():
            raise RuntimeError(f"OpenCV could not open trimmed clip: {trim_mp4}")

        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) // 2 * 2
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) // 2 * 2
        if w <= 0 or h <= 0:
            w = (src_w // 2 * 2) if src_w > 0 else 0
            h = (src_h // 2 * 2) if src_h > 0 else 0
        if w <= 0 or h <= 0:
            raise RuntimeError("Could not determine video dimensions for cutout")

        enc_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "rawvideo", "-pix_fmt", "rgba",
            "-s", f"{w}x{h}", "-r", str(target_fps),
            "-i", "-",
            "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
            "-auto-alt-ref", "0", "-b:v", "0", "-crf", "32",
            "-an", str(tmp_webm),
        ]
        enc_proc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

        frame_count = 0
        max_frames = max(1, int(math.ceil(eff_dur * target_fps)) + 2)
        while frame_count < max_frames:
            ok, bgr = cap.read()
            if not ok or bgr is None:
                break
            if bgr.shape[1] != w or bgr.shape[0] != h:
                bgr = cv2.resize(bgr, (w, h), interpolation=cv2.INTER_AREA)
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            rgba = rembg.remove(rgb, session=session)
            if not isinstance(rgba, np.ndarray):
                from PIL import Image
                rgba = np.asarray(rgba.convert("RGBA"), dtype=np.uint8)
            elif rgba.ndim == 3 and rgba.shape[2] == 3:
                alpha = np.full((h, w, 1), 255, dtype=np.uint8)
                rgba = np.concatenate([rgba, alpha], axis=2)
            if rgba.shape[0] != h or rgba.shape[1] != w:
                rgba = cv2.resize(rgba, (w, h), interpolation=cv2.INTER_AREA)
            enc_proc.stdin.write(np.ascontiguousarray(rgba, dtype=np.uint8).tobytes())
            frame_count += 1

        if frame_count == 0:
            raise RuntimeError("No video frames decoded for background removal")

        enc_proc.stdin.close()
        stderr_data = enc_proc.stderr.read().decode("utf-8", errors="replace")
        ret = enc_proc.wait(timeout=180)
        if ret != 0 or not tmp_webm.exists() or tmp_webm.stat().st_size == 0:
            raise RuntimeError(f"VP9 alpha encode failed: {stderr_data.strip()[-400:]}")
        _atomic_replace(tmp_webm, out_p)
    except Exception:
        if enc_proc is not None and enc_proc.poll() is None:
            try:
                enc_proc.kill()
                enc_proc.wait(timeout=3)
            except Exception:
                pass
        tmp_webm.unlink(missing_ok=True)
        raise
    finally:
        if cap is not None:
            cap.release()
        try:
            trim_mp4.unlink(missing_ok=True)
            pathlib.Path(trim_dir).rmdir()
        except Exception:
            pass

    return str(out_p)


def detect_beats(audio_path, max_dur_s=300.0):
    """Detect strong beat/onset timestamps (seconds) via FFmpeg PCM decode + numpy.

    Returns up to 500 sorted timestamps separated by at least 0.25s.
    """
    src_p = pathlib.Path(audio_path)
    if not src_p.exists() or not src_p.is_file():
        raise FileNotFoundError(f"Audio/media file not found: {src_p}")

    sr = 16000
    dur_cap = max(1.0, float(max_dur_s or 300.0))
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-vn", "-t", f"{dur_cap:.3f}",
        "-i", str(src_p),
        "-ac", "1", "-ar", str(sr),
        "-f", "f32le", "pipe:1",
    ]
    r = subprocess.run(cmd, capture_output=True, timeout=120)
    if r.returncode != 0:
        err = (r.stderr or b"").decode("utf-8", errors="replace").strip()[-300:]
        raise RuntimeError(f"FFmpeg audio decode failed for beat detection: {err}")

    if not r.stdout or len(r.stdout) < 4 * 512:
        return []

    y = np.frombuffer(r.stdout, dtype=np.float32)
    if y.size < 1024 or float(np.max(np.abs(y))) < 1e-5:
        return []

    # Frame into overlapping windows for spectral flux + energy onset envelope.
    win_len = 1024
    hop = 256  # 16ms per frame at 16kHz
    n_frames = 1 + (y.size - win_len) // hop
    if n_frames < 6:
        return []

    stride = y.strides[0]
    frames = np.lib.stride_tricks.as_strided(
        y, shape=(n_frames, win_len), strides=(hop * stride, stride)
    )
    window = np.hanning(win_len).astype(np.float32)
    mag = np.abs(np.fft.rfft(frames * window, axis=1))
    log_mag = np.log1p(10.0 * mag)

    # Half-wave rectified spectral flux captures sharp transients cleanly.
    spec_diff = np.maximum(0.0, np.diff(log_mag, axis=0, prepend=log_mag[:1]))
    flux = np.mean(spec_diff, axis=1)

    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    rms_diff = np.maximum(0.0, np.diff(rms, prepend=rms[:1]))

    # Normalize and blend both cues so pure percussive clicks & tonal music both register.
    f_std = float(np.std(flux))
    r_std = float(np.std(rms_diff))
    if f_std < 1e-8 and r_std < 1e-8:
        return []
    onset = (flux / f_std if f_std >= 1e-8 else 0.0) + 0.6 * (rms_diff / r_std if r_std >= 1e-8 else 0.0)

    # Light smoothing suppresses single-frame jitter.
    kernel = np.array([0.2, 0.6, 0.2], dtype=np.float32)
    onset = np.convolve(onset, kernel, mode="same")

    # Local adaptive threshold over a ~1.0s sliding window.
    pad = int(round(0.5 * sr / hop))
    win_size = 2 * pad + 1
    padded = np.pad(onset, (pad, pad), mode="edge")
    csum = np.cumsum(np.concatenate([[0.0], padded]))
    local_mean = (csum[win_size:] - csum[:-win_size]) / win_size
    csum2 = np.cumsum(np.concatenate([[0.0], padded * padded]))
    local_var = np.maximum(0.0, (csum2[win_size:] - csum2[:-win_size]) / win_size - local_mean * local_mean)
    local_std = np.sqrt(local_var)

    global_med = float(np.median(onset))
    global_floor = global_med + 0.65 * float(np.std(onset))
    thresh = np.maximum(local_mean + 1.0 * local_std, global_floor)

    min_gap_frames = max(1, int(math.ceil(0.25 * sr / hop)))

    # Collect local maxima above threshold.
    candidates = []
    for i in range(1, n_frames - 1):
        v = float(onset[i])
        if v > float(thresh[i]) and v >= float(onset[i - 1]) and v >= float(onset[i + 1]):
            candidates.append((v, i))

    # Greedy strongest-first non-maximum suppression with >= 0.25s spacing.
    candidates.sort(key=lambda item: item[0], reverse=True)
    selected = []
    for strength, idx in candidates:
        if all(abs(idx - kept_idx) >= min_gap_frames for _, kept_idx in selected):
            selected.append((strength, idx))
            if len(selected) >= 500:
                break

    beats = sorted(round((idx * hop + win_len // 2) / sr, 3) for _, idx in selected)
    return beats
