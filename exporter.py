"""Standalone FFmpeg exporter (V2) for CoCut project.json.

Bakes every editor feature identically:
- Dynamic W/H/FPS & aspect ratios with automatic h264_nvenc -> libx264 fallback
- True layered compositing (ov_text > ov_cam > ov_images > ov_clips > main) with looping clips
- Video/B-roll/Meme shots w/ speed control (0.25x-4x), zoom/pan framing, dip-to-black / fade-in / fade-out
- Oversampled Ken Burns zoompan photos (blur, color, or transparent overlay over video)
- Borderless (or bordered/rounded/flipped/semi-transparent) lip-synced PiP overlays
- Faded VO-paused dialogue cut-ins
- On-screen Text / Captions lane (safe textfile= drawtext w/ cross-platform font lookup)
- Transcript-cut VO spans
- Full 5-track audio mixer (VO, Game Bed, Cut-ins, Music, SFX) w/ gain, pan, M/S, 3-band EQ, auto-ducking, & keyframed volume envelopes
- Optional loudnorm (-14 LUFS) & safe outro append (adds silent audio if outro lacks an audio stream)
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import math
import os
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import numpy as np
import soundfile as sf
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps

try:
    import luts_ops
except Exception:
    luts_ops = None

try:
    import brand_kits
except Exception:
    brand_kits = None

FPS = 60
SR = 48000

_nvenc_lock = threading.Lock()
_nvenc_available = None
_probe_lock = threading.Lock()
_dur_cache = {}
_aud_stream_cache = {}
_tmp_seq_lock = threading.Lock()
_tmp_seq = 0


def _next_tmp_id():
    global _tmp_seq
    with _tmp_seq_lock:
        _tmp_seq += 1
        return f"{os.getpid()}_{threading.get_ident()}_{_tmp_seq}"


def has_nvenc():
    """Probe FFmpeg h264_nvenc availability once and cache the result."""
    global _nvenc_available
    with _nvenc_lock:
        if _nvenc_available is not None:
            return _nvenc_available
        try:
            # RTX 40-series NVENC requires >= 256x256 (128x128 fails with 'Frame Dimension less than minimum')
            r = subprocess.run(
                [
                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=black:s=256x256:r=30:d=0.1",
                    "-pix_fmt", "yuv420p", "-frames:v", "1", "-c:v", "h264_nvenc", "-f", "null", "-",
                ],
                capture_output=True,
                timeout=15,
            )
            _nvenc_available = (r.returncode == 0)
        except Exception:
            _nvenc_available = False
        return _nvenc_available


def _select_codec(codec=None):
    req = str(codec or "auto").strip().lower()
    if req in ("libx264", "x264", "cpu", "software"):
        return "libx264"
    if req in ("h264_nvenc", "nvenc", "gpu"):
        return "h264_nvenc" if has_nvenc() else "libx264"
    return "h264_nvenc" if has_nvenc() else "libx264"


def _video_enc_args(fps, codec=None, crf=None, with_audio=False):
    eff_fps = max(1, int(fps or 60))
    ts = eff_fps * 1000
    gop = eff_fps * 2
    eff_codec = _select_codec(codec)
    if eff_codec == "h264_nvenc":
        q = int(crf) if crf not in (None, "") else 20
        q = max(0, min(51, q))
        args = [
            "-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", str(q), "-b:v", "0",
            "-pix_fmt", "yuv420p", "-r", str(eff_fps), "-video_track_timescale", str(ts),
            "-g", str(gop), "-bf", "2",
        ]
    else:
        q = int(crf) if crf not in (None, "") else 19
        q = max(0, min(51, q))
        args = [
            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(q),
            "-pix_fmt", "yuv420p", "-r", str(eff_fps), "-video_track_timescale", str(ts),
            "-g", str(gop), "-bf", "2",
        ]
    if not with_audio:
        args.append("-an")
    return args


def _vf_video(W, H):
    return f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"


def _aspect_ratio_str(W, H):
    g = math.gcd(max(1, int(W)), max(1, int(H)))
    rw, rh = int(W) // g, int(H) // g
    known = {(16, 9): "16:9", (9, 16): "9:16", (1, 1): "1:1", (4, 5): "4:5", (4, 3): "4:3", (21, 9): "21:9"}
    return known.get((rw, rh), f"{rw}:{rh}")


def _file_sig(path):
    try:
        st = pathlib.Path(path).stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0)


def probe_media_duration(path):
    """Return cached duration in seconds for a media file, or 0.0 on failure."""
    p = pathlib.Path(path)
    if not p.exists():
        return 0.0
    sig = (str(p), *_file_sig(p))
    with _probe_lock:
        if sig in _dur_cache:
            return _dur_cache[sig]
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(p)],
            text=True,
            timeout=60,
        ).strip()
        dur = float(out) if out else 0.0
        if not math.isfinite(dur) or dur < 0.0:
            dur = 0.0
    except Exception:
        dur = 0.0
    with _probe_lock:
        _dur_cache[sig] = dur
    return dur


def _has_audio_stream(path):
    """Return True if the media file contains at least one audio stream."""
    p = pathlib.Path(path)
    if not p.exists():
        return False
    sig = (str(p), *_file_sig(p))
    with _probe_lock:
        if sig in _aud_stream_cache:
            return _aud_stream_cache[sig]
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "default=noprint_wrappers=1:nokey=1", str(p)],
            text=True,
            timeout=60,
        ).strip()
        has_a = bool(out)
    except Exception:
        has_a = False
    with _probe_lock:
        _aud_stream_cache[sig] = has_a
    return has_a


def _atempo_chain(speed):
    """Chain FFmpeg atempo filters cleanly for any speed in [0.25, 4.0]."""
    spd = max(0.25, min(4.0, float(speed or 1.0)))
    if abs(spd - 1.0) <= 0.01:
        return ""
    parts = []
    while spd > 2.0:
        parts.append("atempo=2.0")
        spd /= 2.0
    while spd < 0.5:
        parts.append("atempo=0.5")
        spd /= 0.5
    parts.append(f"atempo={spd:.4f}")
    return ",".join(parts)


def _db(x): return 10.0 ** (float(x) / 20.0)


def _resolve(src, media_root, proj_dir=None):
    p = pathlib.Path(src)
    if p.is_absolute():
        return str(p)
    rel = src.replace("/", os.sep)
    if proj_dir:
        cand = pathlib.Path(proj_dir) / rel
        if cand.exists():
            return str(cand)
    return str(pathlib.Path(media_root) / rel)


def _eval_envelope_db(keyframes, times):
    if not keyframes:
        return np.zeros_like(times, dtype="float32")
    kfs = sorted(keyframes, key=lambda k: float(k["t"]))
    return np.interp(times, [float(k["t"]) for k in kfs], [float(k["gain_db"]) for k in kfs]).astype("float32")


def _apply_pan(stereo, pan):
    pan = max(-1.0, min(1.0, float(pan)))
    if abs(pan) < 0.01:
        return stereo
    ang = (pan + 1.0) * 0.25 * np.pi
    out = stereo.copy()
    out[:, 0] *= np.cos(ang) * np.sqrt(2.0)
    out[:, 1] *= np.sin(ang) * np.sqrt(2.0)
    return out


def _process_track_eq(arr, eq, tmp_dir, tag):
    parts = []
    if eq:
        lo, mi, hi = float(eq.get("low_db", 0)), float(eq.get("mid_db", 0)), float(eq.get("high_db", 0))
        if abs(lo) >= 0.2: parts.append(f"lowshelf=f=180:g={lo:.2f}")
        if abs(mi) >= 0.2: parts.append(f"equalizer=f=1800:t=q:w=1.0:g={mi:.2f}")
        if abs(hi) >= 0.2: parts.append(f"highshelf=f=6500:g={hi:.2f}")
    if not parts:
        return arr
    tid = _next_tmp_id()
    in_w, out_w = tmp_dir / f"_{tag}_{tid}_in.wav", tmp_dir / f"_{tag}_{tid}_out.wav"
    try:
        sf.write(str(in_w), np.clip(arr, -1.0, 1.0), SR, subtype="PCM_16")
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(in_w), "-af", ",".join(parts), "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(out_w)],
            check=True,
            timeout=300,
        )
        y, _ = sf.read(str(out_w), dtype="float32")
    finally:
        in_w.unlink(missing_ok=True)
        out_w.unlink(missing_ok=True)
    if y.ndim == 1: y = np.column_stack([y, y])
    if len(y) < len(arr): y = np.vstack([y, np.zeros((len(arr) - len(y), 2), dtype="float32")])
    return y[:len(arr)]


def _compute_duck_env(vo_buf, duck_cfg):
    n = len(vo_buf)
    if not duck_cfg or not duck_cfg.get("enabled"):
        return np.ones(n, dtype="float32")
    amount_db = float(duck_cfg.get("amount_db", -12.0))
    if amount_db >= -0.1:
        return np.ones(n, dtype="float32")
    thresh = _db(float(duck_cfg.get("threshold_db", -30.0)))
    hop = int(0.015 * SR)  # 15ms frame hop
    n_f = (n + hop - 1) // hop
    mono = np.sqrt(np.mean(vo_buf ** 2, axis=1))
    env = np.array([1.0 if float(np.sqrt(np.mean(mono[i*hop:min(n,(i+1)*hop)]**2)+1e-12)) > thresh else 0.0 for i in range(n_f)], dtype="float32")
    # 88ms look-ahead (~6 frames at 15ms) so music dips smoothly right before speech lands
    la = min(6, n_f)
    if la > 0:
        env = np.concatenate([env[la:], np.zeros(la, dtype="float32")])
    atk = 1.0 - float(np.exp(-0.015 / 0.015))  # ~15ms attack
    rel = 1.0 - float(np.exp(-0.015 / 0.450))  # ~450ms release (no pumping between words!)
    sm = np.zeros_like(env); cur = 0.0
    for i, target in enumerate(env):
        cur += (target - cur) * (atk if target > cur else rel)
        sm[i] = cur
    frame_gains = 1.0 + sm * (_db(amount_db) - 1.0)
    return frame_gains[np.clip(np.arange(n) // hop, 0, n_f - 1)].astype("float32")


def _hex_to_rgb(val, default=(0, 0, 0)):
    s = re.sub(r"[^0-9a-fA-F]", "", str(val or "").strip().lstrip("#"))
    if len(s) != 6:
        return default
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def _make_framed_photo(src_p, cache_dir, W=1920, H=1080, bg_mode="blur", bg_color="#000000", transparent=False):
    """Build a cached framed photo preserving aspect ratio.

    Supports bg_mode='blur' (default standalone), 'color'/'black', or transparent=True RGBA overlay
    (for compositing ov_images shots over live looping underlay videos).
    """
    src_p = pathlib.Path(src_p)
    mt, sz = _file_sig(src_p)
    eff_mode = "rgba" if transparent else str(bg_mode or "blur").strip().lower()
    if eff_mode == "black":
        eff_mode = "color"
        eff_col = "#000000"
    else:
        eff_col = str(bg_color or "#000000").strip()
    key_str = f"{src_p}|{mt}|{sz}|{W}x{H}|{eff_mode}|{eff_col}"
    safe = hashlib.md5(key_str.encode("utf-8")).hexdigest()[:16] + ".png"
    out_p = cache_dir / f"framed_{safe}"
    if out_p.exists() and out_p.stat().st_size > 0:
        return out_p

    raw = ImageOps.exif_transpose(Image.open(src_p))
    has_alpha = raw.mode in ("RGBA", "LA") or ("transparency" in raw.info)
    fg_rgba = raw.convert("RGBA") if has_alpha else raw.convert("RGB").convert("RGBA")

    pad_ratio_w = 0.916 if fg_rgba.width >= fg_rgba.height * 1.25 else 0.72
    max_w = max(32, int(round(W * pad_ratio_w)))
    max_h = max(32, int(round(H * 0.889)))
    if W < H:  # portrait / vertical canvas
        max_w = max(32, int(round(W * 0.90)))
        max_h = max(32, int(round(H * 0.78)))

    fg = fg_rgba.copy()
    fg.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)
    if fg.width < int(min(W, H) * 0.48) and fg.height < int(min(W, H) * 0.48):
        scale = min(max_w / max(1, fg.width), int(round(H * 0.76)) / max(1, fg.height))
        fg = fg.resize((max(1, int(fg.width * scale)), max(1, int(fg.height * scale))), Image.Resampling.LANCZOS)

    x, y = (W - fg.width) // 2, (H - fg.height) // 2
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if has_alpha:
        # Derive drop shadow from actual alpha silhouette for cutouts / transparent PNGs
        a_mask = fg.split()[3]
        sh_layer = Image.new("RGBA", fg.size, (0, 0, 0, 155))
        shadow.paste(sh_layer, (x, y + 6), a_mask)
    else:
        ImageDraw.Draw(shadow).rectangle([x - 10, y - 6, x + fg.width + 10, y + fg.height + 16], fill=(0, 0, 0, 165))
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=18))

    if eff_mode == "rgba":
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        canvas = Image.alpha_composite(canvas, shadow)
        canvas.alpha_composite(fg, (x, y))
        canvas.save(out_p)
    elif eff_mode == "color":
        rgb = _hex_to_rgb(eff_col, (0, 0, 0))
        bg = Image.new("RGBA", (W, H), (*rgb, 255))
        canvas = Image.alpha_composite(bg, shadow)
        canvas.alpha_composite(fg, (x, y))
        canvas.convert("RGB").save(out_p)
    else:
        bg_rgb = ImageEnhance.Brightness(
            ImageOps.fit(fg_rgba.convert("RGB"), (W, H), method=Image.Resampling.LANCZOS)
            .filter(ImageFilter.GaussianBlur(radius=max(12, int(round(38 * min(W, H) / 1080)))))
        ).enhance(0.32)
        canvas = Image.alpha_composite(bg_rgb.convert("RGBA"), shadow)
        canvas.alpha_composite(fg, (x, y))
        canvas.convert("RGB").save(out_p)
    return out_p


def _video_zoom_pan_filter(zoom, pan_x=0.0, pan_y=0.0, W=1920, H=1080):
    z = max(1.0, min(3.0, float(zoom or 1.0)))
    if z <= 1.005:
        return ""
    cw = max(2, int(round(W / z)) // 2 * 2)
    ch = max(2, int(round(H / z)) // 2 * 2)
    px = max(-1.0, min(1.0, float(pan_x or 0.0)))
    py = max(-1.0, min(1.0, float(pan_y or 0.0)))
    ox = int((W - cw) * (0.5 + px * 0.5))
    oy = int((H - ch) * (0.5 + py * 0.5))
    return f",crop={cw}:{ch}:{ox}:{oy},scale={W}:{H}:flags=lanczos"


FILTER_PRESETS = {
    "cinema": "eq=contrast=1.12:saturation=0.88:brightness=-0.02,colorbalance=rs=-0.04:gs=0.0:bs=0.06:rh=0.05:gh=0.01:bh=-0.04",
    "warm": "eq=saturation=1.08:brightness=0.02,colorbalance=rs=0.07:gs=0.02:bs=-0.06:rh=0.08:gh=0.02:bh=-0.07",
    "cool": "eq=saturation=0.95,colorbalance=rs=-0.06:gs=0.0:bs=0.08:rh=-0.05:gh=0.01:bh=0.07",
    "moody": "eq=contrast=1.18:brightness=-0.05:saturation=0.72,colorbalance=rs=-0.03:gs=0.01:bs=0.05",
    "vintage": "eq=contrast=0.92:brightness=0.03:saturation=0.78,colorchannelmixer=.92:.10:.06:0:.04:.88:.08:0:.04:.12:.74:0",
    "bw": "hue=s=0,eq=contrast=1.10",
    "crisp": "eq=contrast=1.10:saturation=1.08,unsharp=5:5:0.7:5:5:0.0",
}

def _clamp(val, lo, hi, default=0.0):
    try:
        v = float(val)
    except (TypeError, ValueError):
        return float(default)
    if not math.isfinite(v):
        return float(default)
    return max(lo, min(hi, v))

def _clean_hex_color(val, default="00ff00"):
    s = re.sub(r"[^0-9a-fA-F]", "", str(val or "").strip().lstrip("#"))
    return s.lower() if len(s) == 6 else default

NEW_TRANSITIONS = ("wipe_left", "wipe_right", "slide_left", "slide_right", "zoom", "zoom_cut", "flash_white")

def _clean_speed_curve(raw_pts):
    """Validate speed_curve_pts array of [{x, y}] (>=2 pts) with x in [0,1] and y in [0.25,4.0]."""
    if not isinstance(raw_pts, list) or len(raw_pts) < 2:
        return None
    pts = []
    for p in raw_pts:
        if not isinstance(p, dict) or "x" not in p or "y" not in p:
            continue
        x = _clamp(p.get("x"), 0.0, 1.0, 0.0)
        y = _clamp(p.get("y"), 0.25, 4.0, 1.0)
        pts.append({"x": x, "y": y})
    if len(pts) < 2:
        return None
    pts.sort(key=lambda item: item["x"])
    return pts

VALID_MASK_SHAPES = ("circle", "rect", "rounded", "split", "mirror", "star")


def _normalize_mask(mk):
    """Normalize mask dict accepting both type/shape and 0..1 or 0..100 size/feather."""
    if not isinstance(mk, dict):
        return None
    mtype = str(mk.get("shape") or mk.get("type") or "none").strip().lower()
    if mtype == "rectangle":
        mtype = "rect"
    if mtype not in VALID_MASK_SHAPES:
        return None
    raw_sz = mk.get("size", 0.8)
    try:
        sz = float(raw_sz)
    except (TypeError, ValueError):
        sz = 0.8
    if sz > 1.5:
        sz /= 100.0
    sz = _clamp(sz, 0.05, 1.0, 0.8)

    raw_ft = mk.get("feather", 0.0)
    try:
        ft = float(raw_ft)
    except (TypeError, ValueError):
        ft = 0.0
    if ft > 1.5:
        ft /= 100.0
    ft = _clamp(ft, 0.0, 1.0, 0.0)
    return {"type": mtype, "size": sz, "feather": ft, "invert": bool(mk.get("invert", False))}


def _escape_ffmpeg_filter_path(path):
    """Escape a filesystem path (especially Windows drive colons and backslashes) for FFmpeg filter strings."""
    s = str(path or "").replace("\\", "/")
    s = s.replace(":", "\\:").replace("'", "\\'")
    return s


def _normalize_color_wheels(raw):
    """Normalize lift/gamma/gain color wheels dict (each 3 floats in [-1, 1])."""
    if not isinstance(raw, dict):
        return {}
    out = {}
    for key in ("lift", "gamma", "gain"):
        vals = raw.get(key)
        if not isinstance(vals, (list, tuple)) or len(vals) != 3:
            continue
        cleaned = [round(_clamp(v, -1.0, 1.0, 0.0), 4) for v in vals]
        if any(abs(v) > 1e-4 for v in cleaned):
            out[key] = cleaned
    return out


def _extract_clip_fx(s):
    """Extract optional CapCut-parity visual customization properties with safe defaults."""
    raw_op = s.get("opacity")
    raw_sx = s.get("scale_x")
    raw_sy = s.get("scale_y")
    raw_ai_d = s.get("anim_in_dur")
    raw_ao_d = s.get("anim_out_dur")
    raw_tr_d = s.get("transition_dur")
    raw_lut_int = s.get("lut_intensity")
    return {
        "scale_x": _clamp(raw_sx, 0.05, 4.0, 1.0) if raw_sx is not None else None,
        "scale_y": _clamp(raw_sy, 0.05, 4.0, 1.0) if raw_sy is not None else None,
        "pos_x": _clamp(s.get("pos_x", 0.0), -1.0, 1.0, 0.0),
        "pos_y": _clamp(s.get("pos_y", 0.0), -1.0, 1.0, 0.0),
        "rotate_deg": _clamp(s.get("rotate_deg", 0.0), -180.0, 180.0, 0.0),
        "flip_h": bool(s.get("flip_h", False)),
        "flip_v": bool(s.get("flip_v", False)),
        "opacity": _clamp(raw_op, 0.0, 1.0, 1.0) if raw_op is not None else 1.0,
        "adjust": dict(s["adjust"]) if isinstance(s.get("adjust"), dict) else {},
        "filter_preset": str(s.get("filter_preset") or "none").strip().lower(),
        "color_wheels": _normalize_color_wheels(s.get("color_wheels")),
        "lut_id": str(s.get("lut_id") or "").strip(),
        "lut_intensity": _clamp(raw_lut_int, 0.0, 1.0, 1.0) if raw_lut_int is not None else 1.0,
        "chroma_key": dict(s["chroma_key"]) if isinstance(s.get("chroma_key"), dict) else {},
        "mask": dict(s["mask"]) if isinstance(s.get("mask"), dict) else {},
        "anim_in": str(s.get("anim_in") or "none").strip().lower(),
        "anim_out": str(s.get("anim_out") or "none").strip().lower(),
        "anim_in_dur": _clamp(raw_ai_d, 0.0, 10.0, 0.5) if raw_ai_d is not None else 0.0,
        "anim_out_dur": _clamp(raw_ao_d, 0.0, 10.0, 0.5) if raw_ao_d is not None else 0.0,
        "effect_preset": str(s.get("effect_preset") or "none").strip().lower(),
        "reversed": bool(s.get("reversed", False)),
        "speed_curve_pts": _clean_speed_curve(s.get("speed_curve_pts")),
        "optical_flow": bool(s.get("optical_flow", False)),
        "cutout_src": str(s.get("cutout_src") or "").strip(),
        "noise_reduce": _clamp(s.get("noise_reduce", 0.0), 0.0, 100.0, 0.0),
        "voice_isolate": bool(s.get("voice_isolate", False)),
        "pitch_st": _clamp(s.get("pitch_st", 0.0), -12.0, 12.0, 0.0),
        "transition": str(s.get("transition") or "none").strip().lower(),
        "transition_dur": _clamp(raw_tr_d, 0.05, 5.0, 0.45) if raw_tr_d is not None else None,
        "bg_mode": str(s.get("bg_mode") or "").strip().lower(),
        "bg_color": str(s.get("bg_color") or "").strip(),
        "loop": bool(s.get("loop", False)),
        "muted": bool(s.get("muted", False)),
        "gain_db": _clamp(s.get("gain_db", 0.0), -60.0, 24.0, 0.0),
    }

def _fx_cache_key(it):
    """Canonical tuple of non-default CapCut FX properties for segment cache invalidation."""
    parts = []
    for k in ("scale_x", "scale_y"):
        if it.get(k) is not None:
            parts.append((k, round(float(it[k]), 3)))
    for k in ("pos_x", "pos_y", "rotate_deg"):
        v = float(it.get(k, 0.0) or 0.0)
        if abs(v) > 1e-4:
            parts.append((k, round(v, 3)))
    if it.get("flip_h"):
        parts.append(("flip_h", True))
    if it.get("flip_v"):
        parts.append(("flip_v", True))
    op = float(it.get("opacity", 1.0) if it.get("opacity") is not None else 1.0)
    if op < 0.999:
        parts.append(("opacity", round(op, 3)))
    adj = it.get("adjust") or {}
    adj_items = tuple(sorted((str(k), round(float(v), 3) if isinstance(v, (int, float)) and not isinstance(v, bool) else bool(v)) for k, v in adj.items() if v not in (None, 0, 0.0, False, "")))
    if adj_items:
        parts.append(("adjust", adj_items))
    fp = str(it.get("filter_preset") or "none").strip().lower()
    if fp and fp != "none":
        parts.append(("filter_preset", fp))
    cw = _normalize_color_wheels(it.get("color_wheels"))
    if cw:
        parts.append(("color_wheels", tuple((k, tuple(v)) for k, v in sorted(cw.items()))))
    lut_id = str(it.get("lut_id") or "").strip()
    lut_int = _clamp(it.get("lut_intensity", 1.0), 0.0, 1.0, 1.0) if it.get("lut_intensity") is not None else 1.0
    if lut_id and lut_id.lower() != "none" and lut_int > 0.01:
        lut_sig = _file_sig(luts_ops.get_lut_path(lut_id)) if (luts_ops and luts_ops.get_lut_path(lut_id)) else (0, 0)
        parts.append(("lut", lut_id, round(lut_int, 3), lut_sig))
    ck = it.get("chroma_key") or {}
    if ck.get("enabled"):
        ck_key = (
            _clean_hex_color(ck.get("color", "#00ff00")),
            round(_clamp(ck.get("similarity", 0.25), 0.01, 1.0, 0.25), 3),
            round(_clamp(ck.get("blend", 0.1), 0.0, 1.0, 0.1), 3),
        )
        if ck.get("despill"):
            ck_key = (*ck_key, ("despill", True))
        parts.append(("chroma_key", ck_key))
    mk = _normalize_mask(it.get("mask"))
    if mk:
        parts.append(("mask", (
            mk["type"],
            round(mk["size"], 3),
            round(mk["feather"], 3),
            mk["invert"],
        )))
    ep = str(it.get("effect_preset") or "none").strip().lower()
    if ep and ep != "none":
        parts.append(("effect_preset", ep))
    for k in ("anim_in", "anim_out"):
        av = str(it.get(k) or "none").strip().lower()
        if av and av != "none":
            parts.append((k, av))
    for k in ("anim_in_dur", "anim_out_dur"):
        av = float(it.get(k, 0.0) or 0.0)
        if av > 1e-4:
            parts.append((k, round(av, 3)))
    if it.get("reversed"):
        parts.append(("reversed", True))
    sc_pts = _clean_speed_curve(it.get("speed_curve_pts"))
    if sc_pts:
        parts.append(("speed_curve_pts", tuple((round(p["x"], 3), round(p["y"], 3)) for p in sc_pts)))
    if it.get("optical_flow"):
        parts.append(("optical_flow", True))
    cutout = str(it.get("cutout_src") or "").strip()
    if cutout:
        parts.append(("cutout_src", cutout))
    nr = _clamp(it.get("noise_reduce", 0.0), 0.0, 100.0, 0.0)
    if nr > 0.01:
        parts.append(("noise_reduce", round(nr, 2)))
    if it.get("voice_isolate"):
        parts.append(("voice_isolate", True))
    ps = _clamp(it.get("pitch_st", 0.0), -12.0, 12.0, 0.0)
    if abs(ps) >= 0.1:
        parts.append(("pitch_st", round(ps, 2)))
    tr = str(it.get("transition") or "none").strip().lower()
    if tr in NEW_TRANSITIONS:
        parts.append(("transition", tr))
    if it.get("transition_dur") is not None and tr not in ("", "none"):
        tr_d = _clamp(it.get("transition_dur"), 0.05, 5.0, 0.45)
        if tr in NEW_TRANSITIONS or abs(tr_d - 0.45) > 1e-3:
            parts.append(("transition_dur", round(tr_d, 3)))
    bm = str(it.get("bg_mode") or "").strip().lower()
    if bm:
        parts.append(("bg_mode", bm, str(it.get("bg_color") or "")))
    if it.get("loop"):
        parts.append(("loop", True))
    return tuple(parts)

def _build_transform_filter(it, W=1920, H=1080, is_photo=False, keep_alpha=False):
    """Build safe transform/flip FFmpeg filters keeping strict WxH output.
    Returns (filter_str, used_transform_mode).
    """
    has_explicit_scale = it.get("scale_x") is not None or it.get("scale_y") is not None
    pos_x = _clamp(it.get("pos_x", 0.0), -1.0, 1.0, 0.0)
    pos_y = _clamp(it.get("pos_y", 0.0), -1.0, 1.0, 0.0)
    rot = _clamp(it.get("rotate_deg", 0.0), -180.0, 180.0, 0.0)
    flip_h = bool(it.get("flip_h", False))
    flip_v = bool(it.get("flip_v", False))
    has_new = has_explicit_scale or abs(pos_x) > 0.001 or abs(pos_y) > 0.001 or abs(rot) > 0.05 or flip_h or flip_v
    if not has_new:
        return "", False

    base_s = 1.0 if is_photo else _clamp(it.get("zoom", 1.0), 0.05, 4.0, 1.0)
    sx = _clamp(it["scale_x"], 0.05, 4.0, base_s) if it.get("scale_x") is not None else base_s
    sy = _clamp(it["scale_y"], 0.05, 4.0, base_s) if it.get("scale_y") is not None else base_s
    sw = max(2, int(round(W * sx)) // 2 * 2)
    sh = max(2, int(round(H * sy)) // 2 * 2)
    dx = max(-2 * W, min(2 * W, int(round(pos_x * W))))
    dy = max(-2 * H, min(2 * H, int(round(pos_y * H))))
    pad_col = "0x00000000" if keep_alpha else "black"

    parts = []
    if keep_alpha:
        parts.append("format=rgba")
    if sw != W or sh != H:
        parts.append(f"scale={sw}:{sh}:flags=lanczos")
    if flip_h:
        parts.append("hflip")
    if flip_v:
        parts.append("vflip")
    if abs(rot) > 0.05:
        rad = rot * math.pi / 180.0
        parts.append(f"rotate={rad:.6f}:ow='rotw({rad:.6f})':oh='roth({rad:.6f})':c={pad_col}")
    if sw != W or sh != H or abs(rot) > 0.05 or dx != 0 or dy != 0:
        adx, ady = abs(dx), abs(dy)
        parts.append(f"pad='2*ceil((max(iw\\,{W})+2*{adx}+4)/2)':'2*ceil((max(ih\\,{H})+2*{ady}+4)/2)':'(ow-iw)/2':'(oh-ih)/2':color={pad_col}")
        parts.append(f"crop={W}:{H}:'(iw-{W})/2-{dx}':'(ih-{H})/2-{dy}'")
    if parts:
        parts.append("setsar=1")
    return ("," + ",".join(parts)) if parts else "", True

def _build_adjust_and_preset_filter(it):
    """Build FFmpeg color grading filters from filter_preset and adjust dict."""
    parts = []
    preset = str(it.get("filter_preset") or "none").strip().lower()
    if preset in FILTER_PRESETS:
        parts.append(FILTER_PRESETS[preset])

    adj = it.get("adjust") or {}
    if not isinstance(adj, dict) or not adj:
        return ("," + ",".join(parts)) if parts else ""

    bri = _clamp(adj.get("brightness", 0.0), -100.0, 100.0, 0.0)
    con = _clamp(adj.get("contrast", 0.0), -100.0, 100.0, 0.0)
    sat = _clamp(adj.get("saturation", 0.0), -100.0, 100.0, 0.0)
    exp = _clamp(adj.get("exposure", 0.0), -100.0, 100.0, 0.0)

    eq_args = []
    total_bri = (bri / 100.0) * 0.5 + (exp / 100.0) * 0.25
    if abs(total_bri) > 0.004:
        eq_args.append(f"brightness={max(-1.0, min(1.0, total_bri)):.3f}")
    if abs(con) > 0.5:
        eq_args.append(f"contrast={max(0.1, min(2.5, 1.0 + con / 100.0)):.3f}")
    if abs(sat) > 0.5:
        eq_args.append(f"saturation={max(0.0, min(3.0, 1.0 + sat / 100.0)):.3f}")
    if abs(exp) > 0.5:
        eq_args.append(f"gamma={max(0.3, min(3.0, 2.0 ** (exp / 100.0))):.3f}")
    if eq_args:
        parts.append("eq=" + ":".join(eq_args))

    temp = _clamp(adj.get("temp", 0.0), -100.0, 100.0, 0.0)
    if abs(temp) > 0.5:
        t = (temp / 100.0) * 0.25
        parts.append(f"colorbalance=rs={t:.3f}:bs={-t:.3f}:rm={t:.3f}:bm={-t:.3f}:rh={t:.3f}:bh={-t:.3f}")

    tint = _clamp(adj.get("tint", 0.0), -100.0, 100.0, 0.0)
    if abs(tint) > 0.5:
        gm = -(tint / 100.0) * 0.25
        parts.append(f"colorbalance=gs={gm:.3f}:gm={gm:.3f}:gh={gm:.3f}")

    hue = _clamp(adj.get("hue", 0.0), -180.0, 180.0, 0.0)
    if abs(hue) >= 0.5:
        parts.append(f"hue=h={hue:.1f}")

    raw_gs = adj.get("grayscale", 0)
    gs = 1.0 if isinstance(raw_gs, bool) and raw_gs else (0.0 if isinstance(raw_gs, bool) else _clamp(raw_gs, 0.0, 100.0, 0.0) / 100.0)
    if gs >= 0.99:
        parts.append("hue=s=0")
    elif gs > 0.01:
        parts.append(f"hue=s={max(0.0, 1.0 - gs):.3f}")

    sep = _clamp(adj.get("sepia", 0.0), 0.0, 100.0, 0.0) / 100.0
    if sep > 0.01:
        inv = 1.0 - sep
        rr, rg, rb = inv + sep * 0.393, sep * 0.769, sep * 0.189
        gr, gg, gb = sep * 0.349, inv + sep * 0.686, sep * 0.168
        br, bg, bb = sep * 0.272, sep * 0.534, inv + sep * 0.131
        parts.append(f"colorchannelmixer=rr={rr:.3f}:rg={rg:.3f}:rb={rb:.3f}:gr={gr:.3f}:gg={gg:.3f}:gb={gb:.3f}:br={br:.3f}:bg={bg:.3f}:bb={bb:.3f}")

    sh = _clamp(adj.get("sharpen", 0.0), 0.0, 100.0, 0.0)
    if sh > 0.5:
        parts.append(f"unsharp=5:5:{(sh / 100.0) * 2.5:.2f}:5:5:0.0")

    bl = _clamp(adj.get("blur", 0.0), 0.0, 100.0, 0.0)
    if bl > 0.5:
        rad = max(1, int(round((bl / 100.0) * 20.0)))
        parts.append(f"boxblur={rad}:1")

    vig = _clamp(adj.get("vignette", 0.0), 0.0, 100.0, 0.0)
    if vig > 0.5:
        ang = 0.2 + (vig / 100.0) * 1.1
        parts.append(f"vignette=angle={ang:.3f}")

    return ("," + ",".join(parts)) if parts else ""

def _build_effect_preset_filter(it, W=1920, H=1080):
    ep = str(it.get("effect_preset") or "none").strip().lower()
    if ep == "film_grain":
        return ",noise=alls=14:allf=t"
    if ep == "glow":
        return ",eq=brightness=0.05:contrast=1.06:gamma=1.10"
    if ep == "flash":
        return ",eq=brightness='0.65*max(0,1-t/0.22)':eval=frame"
    if ep == "vhs":
        return ",rgbashift=rh=-3:bh=3,noise=alls=10:allf=t,eq=contrast=0.96:saturation=0.90"
    if ep == "chromatic":
        return ",rgbashift=rh=-4:bh=4"
    if ep == "shake":
        px = max(8, int(round(W * 0.0104)) // 2 * 2)
        py = max(6, int(round(H * 0.0102)) // 2 * 2)
        sw, sh = W + 2 * px, H + 2 * py
        ax, ay = max(2, px // 2 - 2), max(2, py // 2 - 2)
        return f",scale={sw}:{sh}:flags=lanczos,crop={W}:{H}:'{px}+{ax}*sin(t*35)':'{py}+{ay}*cos(t*43)'"
    return ""

def _build_chromakey_filter(it, keep_alpha=False):
    ck = it.get("chroma_key") or {}
    if not isinstance(ck, dict) or not ck.get("enabled"):
        return ""
    col = _clean_hex_color(ck.get("color", "#00ff00"), "00ff00")
    sim = _clamp(ck.get("similarity", 0.25), 0.01, 1.0, 0.25)
    blend = _clamp(ck.get("blend", 0.1), 0.0, 1.0, 0.1)
    despill = ""
    if ck.get("despill"):
        g_ch = int(col[2:4], 16)
        b_ch = int(col[4:6], 16)
        d_type = "blue" if b_ch > g_ch else "green"
        despill = f",despill=type={d_type}"
    prem = "" if keep_alpha else ",premultiply=inplace=1"
    return f",format=rgba,chromakey=0x{col}:{sim:.3f}:{blend:.3f}{despill}{prem}"

def _build_audio_fx_filter(it):
    """Build FFmpeg audio cleanup/pitch filter chain for a clip or shot dict."""
    if not isinstance(it, dict):
        return ""
    parts = []
    vi = bool(it.get("voice_isolate", False))
    if vi:
        parts.append("highpass=f=90,lowpass=f=7500,afftdn=nf=-25")
    else:
        nr = _clamp(it.get("noise_reduce", 0.0), 0.0, 100.0, 0.0)
        if nr > 0.0:
            scaled_nr = 4.0 + (nr / 100.0) * 31.0  # 4..35
            parts.append(f"afftdn=nr={scaled_nr:.1f}:nf=-30")
    pitch_st = _clamp(it.get("pitch_st", 0.0), -12.0, 12.0, 0.0)
    if abs(pitch_st) >= 0.1:
        ratio = 2.0 ** (pitch_st / 12.0)
        parts.append(f"rubberband=pitch={ratio:.4f}")
    return ",".join(parts)

def _build_speed_ramp_filter(pts, exact_dur, in_tag, out_tag):
    """Build a piecewise speed-ramp filter_complex chain split into up to 8 segments.

    Each output segment has uniform duration exact_dur/K, preserving exact timeline duration.
    Returns (filter_complex_fragment, total_src_dur, min_speed).
    """
    clean = _clean_speed_curve(pts)
    if not clean or exact_dur <= 0.05:
        return "", exact_dur, 1.0

    xs = [p["x"] for p in clean]
    ys = [p["y"] for p in clean]
    k = min(8, max(2, int(exact_dur / 0.15)))
    dt_out = exact_dur / k

    cur_src = 0.0
    speeds = []
    seg_defs = []
    for i in range(k):
        u = (i + 0.5) / k
        spd = _clamp(float(np.interp(u, xs, ys)), 0.25, 4.0, 1.0)
        speeds.append(spd)
        dt_src = dt_out * spd
        seg_defs.append((i, cur_src, cur_src + dt_src, spd))
        cur_src += dt_src

    split_labels = "".join(f"[sr_in_{i}]" for i in range(k))
    seg_filters = []
    out_labels = []
    for i, a, b, spd in seg_defs:
        seg_filters.append(f"[sr_in_{i}]trim=start={a:.4f}:end={b:.4f},setpts=(PTS-STARTPTS)/{spd:.4f}[sr_o_{i}]")
        out_labels.append(f"[sr_o_{i}]")

    chain = f"[{in_tag}]split={k}{split_labels};" + ";".join(seg_filters) + f";{''.join(out_labels)}concat=n={k}:v=1:a=0[{out_tag}]"
    return chain, cur_src, min(speeds)

def _build_transition_filter(it, W=1920, H=1080):
    """Build single-shot incoming transition filter keeping exact duration."""
    tr = str(it.get("tr_in") or it.get("transition") or "none").strip().lower()
    if tr not in NEW_TRANSITIONS:
        return ""
    dur = float(it.get("exact_dur", it.get("dur", 1.0)) or 1.0)
    raw_d = it.get("transition_dur")
    td = _clamp(raw_d if raw_d is not None else 0.45, 0.05, max(0.05, min(5.0, dur * 0.85)), 0.45)
    if tr == "wipe_left":
        return f",drawbox=x='iw*min(1,t/{td:.3f})':y=0:w=iw:h=ih:color=black@1:t=fill:enable='lt(t,{td:.3f})'"
    if tr == "wipe_right":
        return f",drawbox=x=0:y=0:w='iw*max(0,1-t/{td:.3f})':h=ih:color=black@1:t=fill:enable='lt(t,{td:.3f})'"
    if tr == "slide_left":
        return f",pad=w={W * 2}:h={H}:x={W}:y=0:color=black,crop={W}:{H}:x='{W}*(1-min(1,t/{td:.3f}))':y=0,setsar=1"
    if tr == "slide_right":
        return f",pad=w={W * 2}:h={H}:x=0:y=0:color=black,crop={W}:{H}:x='{W}*max(0,1-t/{td:.3f})':y=0,setsar=1"
    if tr == "zoom":
        fade_d = max(0.04, td * 0.35)
        return (
            f",scale=w='2*trunc((iw*(1+0.25*max(0,1-t/{td:.3f})))/2)'"
            f":h='2*trunc((ih*(1+0.25*max(0,1-t/{td:.3f})))/2)':eval=frame"
            f",crop={W}:{H},setsar=1,fade=t=in:st=0:d={fade_d:.3f}"
        )
    if tr == "zoom_cut":
        return (
            f",scale=w='2*trunc((iw*(1+0.18*max(0,1-t/{td:.3f})))/2)'"
            f":h='2*trunc((ih*(1+0.18*max(0,1-t/{td:.3f})))/2)':eval=frame"
            f",crop={W}:{H},setsar=1"
        )
    if tr == "flash_white":
        # Fade in from white over td seconds (works on both opaque base and RGBA overlay)
        return f",fade=t=in:st=0:d={td:.3f}:c=white"
    return ""

def _build_anim_filter(it, W=1920, H=1080, keep_alpha=False):
    """Build anim_in / anim_out motion filters (zoom_in/out, slide_left/right/up/down). Fade is handled separately."""
    dur = max(0.05, float(it.get("exact_dur", it.get("dur", 1.0)) or 1.0))
    ai = str(it.get("anim_in") or "none").strip().lower()
    ao = str(it.get("anim_out") or "none").strip().lower()
    ai_d = _clamp(it.get("anim_in_dur") or 0.5, 0.05, min(10.0, dur), 0.5)
    ao_d = _clamp(it.get("anim_out_dur") or 0.5, 0.05, min(10.0, dur), 0.5)
    pad_col = "0x00000000" if keep_alpha else "black"
    parts = []

    def _apply_one(mode, p_expr):
        if mode == "zoom_in":
            parts.append(
                f"scale=w='2*trunc((iw*(0.75+0.25*({p_expr})))/2)':h='2*trunc((ih*(0.75+0.25*({p_expr})))/2)':eval=frame,"
                f"pad='2*ceil(max(iw\\,{W})/2)':'2*ceil(max(ih\\,{H})/2)':'(ow-iw)/2':'(oh-ih)/2':color={pad_col},"
                f"crop={W}:{H}:'(iw-{W})/2':'(ih-{H})/2',setsar=1"
            )
        elif mode == "zoom_out":
            parts.append(
                f"scale=w='2*trunc((iw*(1.25-0.25*({p_expr})))/2)':h='2*trunc((ih*(1.25-0.25*({p_expr})))/2)':eval=frame,"
                f"pad='2*ceil(max(iw\\,{W})/2)':'2*ceil(max(ih\\,{H})/2)':'(ow-iw)/2':'(oh-ih)/2':color={pad_col},"
                f"crop={W}:{H}:'(iw-{W})/2':'(ih-{H})/2',setsar=1"
            )
        elif mode == "slide_left":
            parts.append(f"pad=w={W*2}:h={H}:x={W}:y=0:color={pad_col},crop={W}:{H}:x='{W}*(1-({p_expr}))':y=0,setsar=1")
        elif mode == "slide_right":
            parts.append(f"pad=w={W*2}:h={H}:x=0:y=0:color={pad_col},crop={W}:{H}:x='{W}*({p_expr})':y=0,setsar=1")
        elif mode == "slide_up":
            parts.append(f"pad=w={W}:h={H*2}:x=0:y={H}:color={pad_col},crop={W}:{H}:x=0:y='{H}*(1-({p_expr}))',setsar=1")
        elif mode == "slide_down":
            parts.append(f"pad=w={W}:h={H*2}:x=0:y=0:color={pad_col},crop={W}:{H}:x=0:y='{H}*({p_expr})',setsar=1")

    if ai in ("zoom_in", "zoom_out", "slide_left", "slide_right", "slide_up", "slide_down"):
        _apply_one(ai, f"min(1\\,max(0\\,t/{ai_d:.3f}))")
    if ao in ("zoom_in", "zoom_out", "slide_left", "slide_right", "slide_up", "slide_down"):
        st = max(0.0, dur - ao_d)
        # Reverse progress for exit animation
        _apply_one(ao, f"1-min(1\\,max(0\\,(t-{st:.3f})/{ao_d:.3f}))")
    return ("," + ",".join(parts)) if parts else ""

def _build_mask_filter(it, W=1920, H=1080, keep_alpha=False):
    mk = _normalize_mask(it.get("mask"))
    if not mk:
        return ""
    mtype = mk["type"]
    size = mk["size"]
    feather = mk["feather"]
    invert = mk["invert"]
    ft_px = max(0.0, feather * min(W, H) * 0.15)
    cx, cy = W / 2.0, H / 2.0
    prem = "" if keep_alpha else ",premultiply=inplace=1"

    def _alpha_from_sdf(d_expr):
        # d_expr <= 0 means inside the shape
        if ft_px > 1.0:
            inside_a = f"clip(255*(0.5-({d_expr})/{ft_px:.1f})\\,0\\,255)"
            out_a = f"clip(255*(0.5+({d_expr})/{ft_px:.1f})\\,0\\,255)"
            return out_a if invert else inside_a
        return f"if(lte({d_expr}\\,0)\\,0\\,255)" if invert else f"if(lte({d_expr}\\,0)\\,255\\,0)"

    if mtype == "circle":
        r = max(10.0, min(W, H) * size / 2.0)
        d_expr = f"hypot(X-{cx:.1f}\\,Y-{cy:.1f})-{r:.1f}"
        return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"

    if mtype == "rounded":
        hw = max(4.0, W * size / 2.0)
        hh = max(4.0, H * size / 2.0)
        rad = min(hw, hh) * 0.22
        qx = f"max(abs(X-{cx:.1f})-{hw - rad:.1f}\\,0)"
        qy = f"max(abs(Y-{cy:.1f})-{hh - rad:.1f}\\,0)"
        d_expr = f"hypot({qx}\\,{qy})-{rad:.1f}"
        return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"

    if mtype == "star":
        # 5-point star approximated in polar coords around center
        r_outer = max(12.0, min(W, H) * size * 0.48)
        r_amp = r_outer * 0.34
        r_base = r_outer - r_amp
        ang = f"atan2(Y-{cy:.1f}\\,X-{cx:.1f})+1.5708"
        d_expr = f"hypot(X-{cx:.1f}\\,Y-{cy:.1f})-({r_base:.1f}+{r_amp:.1f}*cos(5*({ang})))"
        return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"

    if mtype == "rect":
        if feather > 0.005 or keep_alpha:
            hw = max(2.0, W * size / 2.0)
            hh = max(2.0, H * size / 2.0)
            d_expr = f"max(abs(X-{cx:.1f})-{hw:.1f}\\,abs(Y-{cy:.1f})-{hh:.1f})"
            return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"
        rw = max(2, int(round(W * size)))
        rh = max(2, int(round(H * size)))
        x0 = max(0, (W - rw) // 2)
        y0 = max(0, (H - rh) // 2)
        x1 = min(W, x0 + rw)
        y1 = min(H, y0 + rh)
        if invert:
            return f",drawbox=x={x0}:y={y0}:w={rw}:h={rh}:color=black@1:t=fill"
        boxes = []
        if y0 > 0: boxes.append(f"drawbox=x=0:y=0:w={W}:h={y0}:color=black@1:t=fill")
        if H - y1 > 0: boxes.append(f"drawbox=x=0:y={y1}:w={W}:h={H - y1}:color=black@1:t=fill")
        if x0 > 0: boxes.append(f"drawbox=x=0:y={y0}:w={x0}:h={rh}:color=black@1:t=fill")
        if W - x1 > 0: boxes.append(f"drawbox=x={x1}:y={y0}:w={W - x1}:h={rh}:color=black@1:t=fill")
        return ("," + ",".join(boxes)) if boxes else ""

    if mtype == "split":
        sx = max(0, min(W, int(round(W * size))))
        if feather > 0.005 or keep_alpha:
            d_expr = f"X-{sx:.1f}"
            return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"
        if invert:
            return f",drawbox=x=0:y=0:w={sx}:h={H}:color=black@1:t=fill" if sx > 0 else ""
        return f",drawbox=x={sx}:y=0:w={W - sx}:h={H}:color=black@1:t=fill" if W - sx > 0 else ""

    if mtype == "mirror":
        half = max(1, int(round(W * size / 2.0)))
        if feather > 0.005 or keep_alpha:
            d_expr = f"abs(X-{cx:.1f})-{half:.1f}"
            return f",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{_alpha_from_sdf(d_expr)}'{prem}"
        x0 = max(0, W // 2 - half)
        x1 = min(W, W // 2 + half)
        if invert:
            return f",drawbox=x={x0}:y=0:w={x1 - x0}:h={H}:color=black@1:t=fill"
        boxes = []
        if x0 > 0: boxes.append(f"drawbox=x=0:y=0:w={x0}:h={H}:color=black@1:t=fill")
        if W - x1 > 0: boxes.append(f"drawbox=x={x1}:y=0:w={W - x1}:h={H}:color=black@1:t=fill")
        return ("," + ",".join(boxes)) if boxes else ""

    return ""

def _build_opacity_filter(it, keep_alpha=False):
    raw_op = it.get("opacity")
    op = _clamp(raw_op, 0.0, 1.0, 1.0) if raw_op is not None else 1.0
    if op >= 0.99:
        return ""
    prem = "" if keep_alpha else ",premultiply=inplace=1"
    return f",format=rgba,colorchannelmixer=aa={op:.3f}{prem}"

def _build_color_wheels_filter(it):
    """Build FFmpeg colorbalance filter from lift/gamma/gain color_wheels."""
    cw = _normalize_color_wheels(it.get("color_wheels"))
    if not cw or luts_ops is None:
        return ""
    flt = luts_ops.build_colorbalance_filter(cw)
    return f",{flt}" if flt else ""


def _build_lut3d_filter(it, keep_alpha=False):
    """Build FFmpeg lut3d filter (with intensity blend when < 0.99) for Windows/POSIX paths."""
    if luts_ops is None:
        return ""
    lut_id = str(it.get("lut_id") or "").strip()
    if not lut_id or lut_id.lower() == "none":
        return ""
    intensity = _clamp(it.get("lut_intensity", 1.0), 0.0, 1.0, 1.0) if it.get("lut_intensity") is not None else 1.0
    if intensity <= 0.01:
        return ""
    lut_path = luts_ops.get_lut_path(lut_id)
    if not lut_path or not pathlib.Path(lut_path).exists():
        return ""
    lut_esc = _escape_ffmpeg_filter_path(lut_path)
    if intensity >= 0.99:
        if keep_alpha:
            return f",format=gbrap,lut3d=file='{lut_esc}',format=rgba"
        return f",lut3d=file='{lut_esc}'"
    uid = _next_tmp_id()
    la, lb, ll = f"la{uid}", f"lb{uid}", f"ll{uid}"
    k = f"{intensity:.4f}"
    if keep_alpha:
        return (
            f",format=gbrap,split[{la}][{lb}];"
            f"[{lb}]lut3d=file='{lut_esc}'[{ll}];"
            f"[{la}][{ll}]blend=c0_expr='A*(1-{k})+B*{k}':c1_expr='A*(1-{k})+B*{k}':c2_expr='A*(1-{k})+B*{k}':c3_expr='A',format=rgba"
        )
    return (
        f",format=gbrp,split[{la}][{lb}];"
        f"[{lb}]lut3d=file='{lut_esc}'[{ll}];"
        f"[{la}][{ll}]blend=all_expr='A*(1-{k})+B*{k}'"
    )


def _merge_adjustment_fx(target, adj_rs_list):
    """Merge overlapping non-disabled adjustment layer FX properties into a segment layer dict."""
    if not adj_rs_list or not isinstance(target, dict):
        return target
    merged = dict(target)
    merged_adj = dict(merged.get("adjust") or {})
    merged_cw = _normalize_color_wheels(merged.get("color_wheels"))
    for rs in adj_rs_list:
        s = rs["shot"] if isinstance(rs, dict) and "shot" in rs else rs
        if not isinstance(s, dict):
            continue
        # Merge adjust sliders additively (clamped)
        s_adj = s.get("adjust")
        if isinstance(s_adj, dict):
            for k, v in s_adj.items():
                if isinstance(v, bool):
                    if v:
                        merged_adj[k] = True
                    continue
                try:
                    fv = float(v)
                except (TypeError, ValueError):
                    continue
                if abs(fv) <= 1e-4:
                    continue
                try:
                    base_v = float(merged_adj.get(k, 0.0) or 0.0)
                except (TypeError, ValueError):
                    base_v = 0.0
                if k == "hue":
                    merged_adj[k] = _clamp(base_v + fv, -180.0, 180.0, 0.0)
                elif k in ("grayscale", "sepia", "sharpen", "blur", "vignette"):
                    merged_adj[k] = _clamp(base_v + fv, 0.0, 100.0, 0.0)
                else:
                    merged_adj[k] = _clamp(base_v + fv, -100.0, 100.0, 0.0)
        # Filter preset override
        fp = str(s.get("filter_preset") or "none").strip().lower()
        if fp and fp != "none":
            merged["filter_preset"] = fp
        # Effect preset override
        ep = str(s.get("effect_preset") or "none").strip().lower()
        if ep and ep != "none":
            merged["effect_preset"] = ep
        # Color wheels additive merge per channel
        s_cw = _normalize_color_wheels(s.get("color_wheels"))
        for wk, wvals in s_cw.items():
            base_w = list(merged_cw.get(wk, [0.0, 0.0, 0.0]))
            merged_cw[wk] = [round(_clamp(base_w[i] + wvals[i], -1.0, 1.0, 0.0), 4) for i in range(3)]
        # LUT override
        lut_id = str(s.get("lut_id") or "").strip()
        if lut_id and lut_id.lower() != "none":
            merged["lut_id"] = lut_id
            raw_li = s.get("lut_intensity")
            merged["lut_intensity"] = _clamp(raw_li, 0.0, 1.0, 1.0) if raw_li is not None else 1.0
    merged["adjust"] = merged_adj
    merged["color_wheels"] = _normalize_color_wheels(merged_cw)
    return merged


def _build_clip_fx_tail(it, W=1920, H=1080, keep_alpha=False):
    """Chain adjust/presets, color wheels, LUTs, effect preset, chromakey, mask, and opacity safely."""
    chain = (
        _build_adjust_and_preset_filter(it)
        + _build_color_wheels_filter(it)
        + _build_lut3d_filter(it, keep_alpha=keep_alpha)
        + _build_effect_preset_filter(it, W, H)
        + _build_chromakey_filter(it, keep_alpha=keep_alpha)
        + _build_mask_filter(it, W, H, keep_alpha=keep_alpha)
        + _build_opacity_filter(it, keep_alpha=keep_alpha)
    )
    if not chain:
        return ""
    return f"{chain},format=rgba,setsar=1" if keep_alpha else f"{chain},format=yuv420p,setsar=1"

def _apply_letter_spacing(text, letter_spacing):
    """Approximate letter_spacing safely via hair/thin spaces (drawtext has no native flag)."""
    ls = _clamp(letter_spacing, 0.0, 40.0, 0.0)
    if ls < 1.0:
        return str(text)
    if ls >= 8.0:
        sep = "\u2009" * min(3, int(round(ls / 6.0)))
    elif ls >= 4.0:
        sep = "\u2009"
    else:
        sep = "\u200a"
    return "\n".join(sep.join(list(line)) for line in str(text).split("\n"))

def _resolve_fontfile(font_family="", bold=False, italic=False):
    """Cross-platform font lookup supporting common families + bold/italic variants."""
    fam = str(font_family or "").strip().lower()
    fam_no_sans = fam.replace("sans-serif", "").replace("sans serif", "")
    # Map font family hints to candidate filenames across Windows, macOS, and Linux
    candidates = []
    if "montserrat" in fam or "arial black" in fam:
        candidates += ["Montserrat-Black.ttf", "Montserrat-ExtraBold.ttf", "Montserrat-Bold.ttf", "ariblk.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf"]
    elif "impact" in fam:
        candidates += ["impact.ttf", "ariblk.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf"]
    elif "mono" in fam or "ibm" in fam or "courier" in fam or "consolas" in fam:
        if bold and italic:
            candidates += ["consolaz.ttf", "courbi.ttf", "DejaVuSansMono-BoldOblique.ttf"]
        elif bold:
            candidates += ["consolab.ttf", "courbd.ttf", "DejaVuSansMono-Bold.ttf"]
        elif italic:
            candidates += ["consolai.ttf", "couri.ttf", "DejaVuSansMono-Oblique.ttf"]
        else:
            candidates += ["consola.ttf", "cour.ttf", "DejaVuSansMono.ttf"]
    elif "serif" in fam_no_sans or "fraunces" in fam or "georgia" in fam or "times" in fam:
        if bold and italic:
            candidates += ["georgiaz.ttf", "timesbi.ttf", "DejaVuSerif-BoldItalic.ttf"]
        elif bold:
            candidates += ["georgiab.ttf", "timesbd.ttf", "DejaVuSerif-Bold.ttf"]
        elif italic:
            candidates += ["georgiai.ttf", "timesi.ttf", "DejaVuSerif-Italic.ttf"]
        else:
            candidates += ["georgia.ttf", "times.ttf", "DejaVuSerif.ttf"]
    else:
        if bold and italic:
            candidates += ["arialbi.ttf", "segoeuiz.ttf", "DejaVuSans-BoldOblique.ttf", "LiberationSans-BoldItalic.ttf"]
        elif bold:
            candidates += ["arialbd.ttf", "segoeuib.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"]
        elif italic:
            candidates += ["ariali.ttf", "segoeuii.ttf", "DejaVuSans-Oblique.ttf", "LiberationSans-Italic.ttf"]
        elif fam:
            candidates += ["arial.ttf", "segoeui.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"]

    if not candidates:
        return None
    dirs = [
        "C:/Windows/Fonts",
        "/System/Library/Fonts",
        "/System/Library/Fonts/Supplemental",
        "/Library/Fonts",
        "/usr/share/fonts/truetype/dejavu",
        "/usr/share/fonts/truetype/liberation",
        "/usr/share/fonts/truetype/freefont",
    ]
    for fn in candidates:
        for d in dirs:
            fp = os.path.join(d, fn).replace("\\", "/")
            if os.path.exists(fp):
                return fp
    return None

def _build_drawtext_filter(tx, tf_esc):
    """Build safe drawtext filter preserving textfile= and supporting full style parity."""
    st, en = float(tx.get("start", 0.0)), float(tx.get("end", 4.0))
    sz = int(tx.get("size", 46))
    col = _clean_hex_color(tx.get("color", "#f6f4ee"), "f6f4ee")
    op = _clamp(tx.get("opacity", 1.0), 0.0, 1.0, 1.0)
    xp = float(tx.get("x_pct", 0.5))
    yp = float(tx.get("y_pct", 0.85))
    bold = bool(tx.get("bold", False))
    italic = bool(tx.get("italic", False))
    font_family = str(tx.get("font_family") or "").strip()
    align = str(tx.get("text_align") or "center").strip().lower()

    parts = [f"textfile='{tf_esc}'"]
    font_path = _resolve_fontfile(font_family, bold=bold, italic=italic)
    if font_path:
        parts.append(f"fontfile='{font_path.replace(':', chr(92) + ':')}'")
    elif bold:
        parts.append(f"borderw=1:bordercolor=0x{col}")

    if op < 0.999:
        parts.append(f"fontcolor=0x{col}@{op:.2f}")
    else:
        parts.append(f"fontcolor=0x{col}")
    parts.append(f"fontsize={sz}")

    if align == "left":
        # Anchor left spine cleanly so word-by-word multi-line stacks never jitter horizontally
        lx = max(0.04, xp - 0.14) if xp > 0.55 else xp
        parts.append(f"x=(w*{lx:.3f})")
    elif align == "right":
        parts.append(f"x=(w*{xp:.3f}-text_w)")
    else:
        parts.append(f"x=(w*{xp:.3f}-text_w/2)")
    parts.append(f"y=(h*{yp:.3f}-text_h/2)")

    sw = int(round(_clamp(tx.get("stroke_width", 0.0), 0.0, 24.0, 0.0)))
    if sw > 0:
        sc = _clean_hex_color(tx.get("stroke_color", "#000000"), "000000")
        parts.append(f"borderw={sw}:bordercolor=0x{sc}@{op:.2f}")

    bg_op = _clamp(tx["bg_opacity"], 0.0, 1.0, 0.52) if tx.get("bg_opacity") is not None else 0.52
    if bg_op <= 0.01:
        parts.append("box=0")
    else:
        raw_bg = tx.get("bg_color")
        bg_col = f"0x{_clean_hex_color(raw_bg, '000000')}" if raw_bg else "black"
        parts.append(f"box=1:boxcolor={bg_col}@{bg_op:.2f}:boxborderw=12")

    raw_sh = tx.get("shadow")
    if isinstance(raw_sh, bool) and raw_sh:
        parts.append("shadowcolor=black@0.65:shadowx=2:shadowy=2")
    elif not isinstance(raw_sh, bool) and raw_sh is not None:
        sh_off = int(round(_clamp(raw_sh, 0.0, 12.0, 0.0)))
        if sh_off > 0:
            parts.append(f"shadowcolor=black@0.65:shadowx={sh_off}:shadowy={sh_off}")

    parts.append(f"enable='between(t,{st:.2f},{en:.2f})'")
    return "drawtext=" + ":".join(parts)


_LANE_RANK = {
    "": 0,
    "main": 0,
    "ov_clips": 1,
    "ov_images": 2,
}


def _lane_rank(lane):
    key = str(lane or "").strip().lower()
    if key in _LANE_RANK:
        return _LANE_RANK[key]
    return 1.5


def _resolve_pip_cfg(global_ps, win, W, H):
    """Merge per-window PiP overrides onto global pip_style."""
    merged = dict(global_ps or {})
    if isinstance(win, dict):
        for k in ("x_pct", "y_pct", "w_pct", "h_pct", "border_px", "border_color", "crop", "scale", "opacity", "radius", "flip_h"):
            if win.get(k) is not None:
                merged[k] = win[k]
    # Per-clip w_pct/h_pct already encode the final size (matches preview) — don't double-scale
    if isinstance(win, dict) and win.get("w_pct") is not None:
        merged.pop("scale", None)
    sc = _clamp(merged.get("scale", 1.0), 0.1, 4.0, 1.0)
    pw = max(2, int(round(float(merged.get("w_pct", 0.233)) * W * sc)) // 2 * 2)
    ph = max(2, int(round(float(merged.get("h_pct", 0.233)) * H * sc)) // 2 * 2)
    px = int(round(float(merged.get("x_pct", 0.749)) * W))
    py = int(round(float(merged.get("y_pct", 0.031)) * H))
    bdr = max(0, int(merged.get("border_px", 0) or 0))
    bcol = _clean_hex_color(merged.get("border_color", "#f6f4ee"), "f6f4ee")
    crop = str(merged.get("crop", "1600:900:160:40") or "").strip()
    op = _clamp(merged.get("opacity", 1.0), 0.0, 1.0, 1.0)
    rad = max(0.0, float(merged.get("radius", 0.0) or 0.0))
    flip_h = bool(merged.get("flip_h", False))
    return {
        "w": pw, "h": ph, "x": px, "y": py, "border_px": bdr, "border_color": bcol,
        "crop": crop, "opacity": op, "radius": rad, "flip_h": flip_h,
    }


def _pip_filter_chain(pip_cfg, eff_fps):
    parts = []
    if pip_cfg.get("crop"):
        parts.append(f"crop={pip_cfg['crop']}")
    parts.append(f"scale={pip_cfg['w']}:{pip_cfg['h']}:flags=lanczos")
    if pip_cfg.get("flip_h"):
        parts.append("hflip")
    rad = float(pip_cfg.get("radius", 0.0) or 0.0)
    op = float(pip_cfg.get("opacity", 1.0))
    bdr = int(pip_cfg.get("border_px", 0) or 0)
    bcol = pip_cfg.get("border_color", "f6f4ee")
    if rad > 0.5:
        r = min(rad, min(pip_cfg["w"], pip_cfg["h"]) / 2.0)
        hw, hh = pip_cfg["w"] / 2.0, pip_cfg["h"] / 2.0
        qx = f"max(abs(X-{hw:.1f})-{hw - r:.1f}\\,0)"
        qy = f"max(abs(Y-{hh:.1f})-{hh - r:.1f}\\,0)"
        parts.append(f"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot({qx}\\,{qy})\\,{r:.1f})\\,255\\,0)'")
    if op < 0.99:
        parts.append(f"format=rgba,colorchannelmixer=aa={op:.3f}")
    if bdr > 0:
        parts.append(f"pad={pip_cfg['w']+2*bdr}:{pip_cfg['h']+2*bdr}:{bdr}:{bdr}:color=0x{bcol}")
    parts.append(f"setsar=1,fps={eff_fps}")
    return ",".join(parts)


def _pip_cache_key(pip_cfg):
    return (
        pip_cfg["w"], pip_cfg["h"], pip_cfg["x"], pip_cfg["y"],
        pip_cfg["border_px"], pip_cfg["border_color"], pip_cfg["crop"],
        round(pip_cfg["opacity"], 3), round(pip_cfg["radius"], 1), pip_cfg["flip_h"],
    )


def _is_transparent_layer(shot, has_lower):
    """Determine if an upper shot should composite transparently over a lower layer."""
    if not has_lower:
        return False
    kind = shot.get("kind", "video")
    if kind == "photo":
        bm = str(shot.get("bg_mode") or "").strip().lower()
        # Shots on ov_images (or photos without an explicit opaque bg_mode) overlay lower videos cleanly
        if bm in ("blur", "color", "black"):
            return False
        return True
    if shot.get("cutout_src") or str(shot.get("bg_mode") or "").strip().lower() == "transparent":
        return True
    ck = shot.get("chroma_key") or {}
    if isinstance(ck, dict) and ck.get("enabled"):
        return True
    if _normalize_mask(shot.get("mask")):
        return True
    op = shot.get("opacity")
    if op is not None and _clamp(op, 0.0, 1.0, 1.0) < 0.99:
        return True
    for k in ("scale_x", "scale_y"):
        v = shot.get(k)
        if v is not None and _clamp(v, 0.05, 4.0, 1.0) < 0.99:
            return True
    return False


def _resolve_shots_with_ends(raw_shots, total_dur):
    """Filter disabled shots and resolve explicit or inferred end timestamps."""
    active = []
    for idx, s in enumerate(raw_shots or []):
        if s.get("disabled"):
            continue
        at = max(0.0, float(s.get("at", 0.0) or 0.0))
        active.append((idx, at, s))
    active.sort(key=lambda t: (t[1], t[0]))

    resolved = []
    for i, (orig_idx, at, s) in enumerate(active):
        lane = str(s.get("lane") or "").strip().lower()
        raw_end = s.get("end")
        if raw_end is not None:
            try:
                end = float(raw_end)
            except (TypeError, ValueError):
                end = 0.0
        else:
            end = 0.0
        if end <= at + 0.01:
            # Find next active shot starting after this shot on the same lane (or any lane if legacy/unlaned)
            nxt = None
            for j in range(i + 1, len(active)):
                _, o_at, o_s = active[j]
                if o_at <= at + 0.01:
                    continue
                o_lane = str(o_s.get("lane") or "").strip().lower()
                if not lane or lane == o_lane:
                    nxt = o_at
                    break
            end = nxt if nxt is not None else max(total_dur, at + 0.05)
        resolved.append({
            "shot": s,
            "orig_idx": orig_idx,
            "lane": lane,
            "lane_rank": _lane_rank(lane),
            "at": at,
            "end": end,
        })
    return resolved


def _default_export_out(meta, proj_dir, proj_id, overrides=None):
    ov_out = (overrides or {}).get("export_out")
    if ov_out and str(ov_out).strip():
        return pathlib.Path(str(ov_out).strip())
    m_out = meta.get("export_out")
    if m_out and str(m_out).strip():
        return pathlib.Path(str(m_out).strip())
    return pathlib.Path(proj_dir) / "exports" / f"{proj_id}_FINAL.mp4"


def _read_audio_seg(src_abs, st, dur, tmp_dir, is_bed=False, fx_item=None, speed=1.0, loop=False):
    """Extract an audio slice into a unique temp WAV and return float32 stereo numpy array."""
    if not src_abs or not pathlib.Path(src_abs).exists() or dur <= 0.005:
        return None
    eff_st = max(0.0, float(st or 0.0))
    if loop:
        mdur = probe_media_duration(src_abs)
        if mdur > 0.1:
            eff_st = eff_st % mdur
    tw = tmp_dir / f"_aud_{_next_tmp_id()}.wav"
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if loop:
        cmd += ["-stream_loop", "-1"]
    cmd += ["-ss", f"{eff_st:.4f}", "-t", f"{dur:.4f}", "-i", str(src_abs), "-vn"]
    af_parts = []
    atempo = _atempo_chain(speed)
    if atempo:
        af_parts.append(atempo)
    fx_af = _build_audio_fx_filter(fx_item)
    if is_bed and not (fx_item and fx_item.get("voice_isolate")):
        af_parts.append("highpass=f=80,lowpass=f=6500")
    if fx_af:
        af_parts.append(fx_af)
    if fx_item and fx_item.get("reversed"):
        af_parts.append("areverse")
    if af_parts:
        cmd += ["-af", ",".join(af_parts)]
    cmd += ["-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(tw)]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=120)
        if r.returncode != 0 or not tw.exists() or tw.stat().st_size == 0:
            return None
        d, _ = sf.read(str(tw), dtype="float32")
        return np.column_stack([d, d]) if d.ndim == 1 else d
    except Exception:
        return None
    finally:
        tw.unlink(missing_ok=True)


def export_project(project_path, progress_cb=None, overrides=None):
    overrides = dict(overrides or {})

    def log(pct, msg):
        if progress_cb: progress_cb(pct, msg)
        print(f"[{pct:5.1f}%] {msg}", flush=True)

    proj = json.loads(pathlib.Path(project_path).read_text(encoding="utf-8"))
    meta = proj.get("meta", {})
    proj_id = proj.get("id") or pathlib.Path(project_path).resolve().parent.name
    media_root = meta.get("media_root", "")
    proj_dir = pathlib.Path(project_path).resolve().parent
    editor_root = pathlib.Path(__file__).resolve().parent
    tmp_dir = editor_root / "cache" / f"export_{proj_id}"
    segs_dir = tmp_dir / "segs"
    segs_dir.mkdir(parents=True, exist_ok=True)

    W = max(64, (int(overrides.get("width") or meta.get("width", 1920)) // 2) * 2)
    H = max(64, (int(overrides.get("height") or meta.get("height", 1080)) // 2) * 2)
    eff_fps = max(1, min(240, int(overrides.get("fps") or meta.get("fps", FPS))))
    codec = overrides.get("codec")
    crf = overrides.get("crf")
    enc_v = _video_enc_args(eff_fps, codec=codec, crf=crf, with_audio=False)
    enc_va = _video_enc_args(eff_fps, codec=codec, crf=crf, with_audio=True)
    eff_codec_name = _select_codec(codec)
    vf_video = _vf_video(W, H)

    log(2, f"Preparing timeline ({W}x{H} @ {eff_fps}fps, {eff_codec_name})...")

    pieces_path = pathlib.Path(meta["pieces_json"]) if meta.get("pieces_json") else None
    pieces = json.loads(pieces_path.read_text(encoding="utf-8")) if (pieces_path and pieces_path.exists()) else []
    raw_cam = meta.get("raw_cam", "")
    has_raw_cam = bool(raw_cam and pathlib.Path(raw_cam).exists())
    vo_wav = meta.get("vo_wav", "")
    has_vo = bool(vo_wav and pathlib.Path(vo_wav).exists())
    vo_len = float(meta.get("vo_len_s", 0.0) or 0.0) if has_vo else 0.0
    if has_vo and vo_len <= 0.01:
        vo_len = probe_media_duration(vo_wav)
    outro_tail = float(meta.get("outro_tail_s", 0.0) or 0.0)

    ps = proj.get("pip_style", {})
    pip_wins = sorted([x for x in proj.get("pip_windows", []) if not x.get("disabled")], key=lambda x: float(x.get("vo_s", 0.0)))
    inserts = sorted([x for x in proj.get("inserts", []) if not x.get("disabled")], key=lambda x: float(x.get("vo_at", 0.0)))
    muted_lanes = set(proj.get("muted_lanes") or [])
    music_clips = [x for x in proj.get("music_clips", []) if not x.get("disabled") and (x.get("lane") or "aud_1") not in muted_lanes]
    sfx_clips = [x for x in proj.get("sfx_clips", []) if not x.get("disabled") and (x.get("lane") or "aud_2") not in muted_lanes]

    vo_clips_active = [vc for vc in (proj.get("vo_clips") or []) if not vc.get("disabled")] if isinstance(proj.get("vo_clips"), list) else []
    if vo_clips_active:
        vo_tl_len = max((float(vc.get("tl_start", 0.0) or 0.0) + float(vc.get("dur", 0.0) or 0.0)) for vc in vo_clips_active)
    else:
        vo_tl_len = vo_len

    raw_active_shots = [s for s in proj.get("shots", []) if not s.get("disabled") and s.get("kind") != "adjustment"]
    raw_adj_shots = [s for s in proj.get("shots", []) if not s.get("disabled") and s.get("kind") == "adjustment"]
    max_shot_end = max((float(s["end"]) for s in raw_active_shots if s.get("end") is not None), default=0.0)
    max_shot_at = max((float(s.get("at", 0.0)) for s in raw_active_shots), default=0.0)
    max_mus_end = max((float(c.get("tl_start", 0.0)) + float(c.get("dur", 0.0)) for c in music_clips), default=0.0)
    max_sfx_end = max((float(c.get("tl_start", 0.0)) + float(c.get("dur", 0.0)) for c in sfx_clips), default=0.0)
    total_dur = max(vo_tl_len + outro_tail, max_shot_end, max_mus_end, max_sfx_end)
    if total_dur <= 0.05 and raw_active_shots:
        total_dur = max_shot_at + 5.0
    if total_dur <= 0.05:
        raise ValueError("Timeline is empty — nothing to export")

    resolved_shots = _resolve_shots_with_ends(raw_active_shots, total_dur)
    resolved_adj_shots = _resolve_shots_with_ends(raw_adj_shots, total_dur) if raw_adj_shots else []

    def cam_subclips(vs, ve):
        if not pieces:
            return [(vs, ve, vs)]
        out = [(max(vs, os_), min(ve, oe), rs + (max(vs, os_) - os_)) for rs, re_, os_, oe in pieces if min(ve, oe) - max(vs, os_) > 0.02]
        return out or [(vs, ve, pieces[0][0])]

    def _find_pip_win(t_mid):
        if not has_raw_cam:
            return None
        for pw in pip_wins:
            if float(pw["vo_s"]) <= t_mid < float(pw["vo_e"]):
                return pw
        return None

    def _prepare_layer(s, s_at, s_end, va, vb, is_overlay=False):
        fx = _extract_clip_fx(s)
        tr_mode = str(s.get("transition", "none") or "none").strip().lower()
        if tr_mode == "dissolve":
            tr_mode = "crossfade"
        tr_d_raw = s.get("transition_dur")
        tr_d = _clamp(tr_d_raw, 0.05, 5.0, 0.45) if tr_d_raw is not None else (0.28 if tr_mode == "dip_black" else 0.18)
        is_start = abs(va - s_at) < 0.03
        is_end = abs(vb - s_end) < 0.03
        fi_s = (float(s.get("fade_in_s", 0.0)) + (tr_d if tr_mode in ("dip_black", "crossfade") else 0.0)) if is_start else 0.0
        fo_s = (float(s.get("fade_out_s", 0.0)) + (tr_d if tr_mode == "dip_black" else 0.0)) if is_end else 0.0
        if is_start and fx["anim_in"] == "fade":
            ai_d = _clamp(s.get("anim_in_dur"), 0.0, 10.0, 0.5) if s.get("anim_in_dur") is not None else 0.5
            fi_s = max(fi_s, ai_d)
        if is_end and fx["anim_out"] == "fade":
            ao_d = _clamp(s.get("anim_out_dur"), 0.0, 10.0, 0.5) if s.get("anim_out_dur") is not None else 0.5
            fo_s = max(fo_s, ao_d)
        spd = max(0.25, min(4.0, float(s.get("speed", 1.0))))
        cutout_abs = ""
        if fx.get("cutout_src"):
            cand_c = _resolve(fx["cutout_src"], media_root, proj_dir)
            if pathlib.Path(cand_c).exists():
                cutout_abs = cand_c
        kind = str(s.get("kind", "video") or "video").strip().lower()
        is_img_ext = str(s.get("src", "") or "").lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".avif", ".bmp"))
        if kind == "cam":
            if not has_raw_cam and not cutout_abs:
                return {"kind": "gap", "src_abs": "", "in": 0.0, "is_cutout": False, "audio_bed": False, "speed": 1.0, "fi": 0.0, "fo": 0.0, "tr_in": "none", "zoom": 1.0, "pan_x": 0.0, "pan_y": 0.0, **fx}
            vis_src = cutout_abs or raw_cam
            return {
                "kind": "cam", "src_abs": vis_src, "audio_src_abs": raw_cam if cutout_abs else vis_src,
                "is_cutout": bool(cutout_abs), "in": max(0.0, va - s_at) if cutout_abs else va,
                "audio_bed": False, "speed": 1.0, "fi": fi_s, "fo": fo_s,
                "tr_in": tr_mode if is_start else "none",
                "zoom": float(s.get("zoom", 1.0)), "pan_x": float(s.get("pan_x", 0.0)), "pan_y": float(s.get("pan_y", 0.0)),
                "is_overlay": is_overlay,
                **fx,
            }
        if kind in ("photo", "image") or (is_img_ext and not (cutout_abs and cutout_abs.lower().endswith((".webm", ".mp4", ".mov")))):
            if cutout_abs:
                vis_src = cutout_abs
            else:
                orig_p = pathlib.Path(_resolve(s["src"], media_root, proj_dir))
                if not orig_p.exists():
                    return {"kind": "gap", "src_abs": "", "in": 0.0, "is_cutout": False, "audio_bed": False, "speed": 1.0, "fi": 0.0, "fo": 0.0, "tr_in": "none", "zoom": 1.0, "pan_x": 0.0, "pan_y": 0.0, **fx}
                if is_overlay:
                    framed = _make_framed_photo(orig_p, tmp_dir, W=W, H=H, transparent=True)
                else:
                    bm = fx["bg_mode"] or "black"
                    framed = _make_framed_photo(orig_p, tmp_dir, W=W, H=H, bg_mode=bm, bg_color=fx["bg_color"])
                vis_src = str(framed)
            return {
                "kind": "photo", "src_abs": vis_src, "is_cutout": bool(cutout_abs),
                "in": 0.0, "zoom": float(s.get("zoom", 1.0)), "audio_bed": False,
                "fi": fi_s, "fo": fo_s, "tr_in": tr_mode if is_start else "none",
                "is_overlay": is_overlay,
                "is_rgba_photo": bool(is_overlay or cutout_abs),
                **fx,
            }
        # video (including transparent WebM cutout overlays — ALWAYS offset in_t by va - s_at!)
        raw_src = _resolve(s["src"], media_root, proj_dir)
        vis_src = cutout_abs or raw_src
        aud_bed = bool(s.get("audio_bed", str(s.get("src", "")).startswith("missions/"))) and not fx["muted"]
        in_t = float(s.get("in", 0.0)) + max(0.0, va - s_at) * spd
        if fx["loop"] and vis_src and pathlib.Path(vis_src).exists():
            mdur = probe_media_duration(vis_src)
            if mdur > 0.1:
                in_t = in_t % mdur
        if not cutout_abs and not pathlib.Path(vis_src).exists():
            return {"kind": "gap", "src_abs": "", "in": 0.0, "is_cutout": False, "audio_bed": False, "speed": 1.0, "fi": 0.0, "fo": 0.0, "tr_in": "none", "zoom": 1.0, "pan_x": 0.0, "pan_y": 0.0, **fx}
        return {
            "kind": "video", "src_abs": vis_src, "audio_src_abs": raw_src if cutout_abs else vis_src,
            "is_cutout": bool(cutout_abs), "in": in_t, "audio_bed": aud_bed,
            "speed": spd, "zoom": float(s.get("zoom", 1.0)), "pan_x": float(s.get("pan_x", 0.0)), "pan_y": float(s.get("pan_y", 0.0)),
            "fi": fi_s, "fo": fo_s, "tr_in": tr_mode if is_start else "none",
            "is_overlay": is_overlay,
            **fx,
        }

    # Build sorted deduplicated VO-timeline breakpoints
    raw_bps = {0.0, total_dur}
    for rs in resolved_shots:
        raw_bps.add(max(0.0, min(total_dur, rs["at"])))
        raw_bps.add(max(0.0, min(total_dur, rs["end"])))
    for rs in resolved_adj_shots:
        raw_bps.add(max(0.0, min(total_dur, rs["at"])))
        raw_bps.add(max(0.0, min(total_dur, rs["end"])))
    for ins in inserts:
        raw_bps.add(max(0.0, min(total_dur, float(ins["vo_at"]))))
    for pw in pip_wins:
        raw_bps.add(max(0.0, min(total_dur, float(pw["vo_s"]))))
        raw_bps.add(max(0.0, min(total_dur, float(pw["vo_e"]))))

    bps = []
    for bp in sorted(raw_bps):
        if not bps or bp - bps[-1] > 0.015:
            bps.append(bp)
    if len(bps) < 2:
        bps = [0.0, total_dur]

    items = []
    t_cur = 0.0
    used_inserts = set()

    def _emit_inserts_at(va):
        nonlocal t_cur
        for i_idx, ins in enumerate(inserts):
            if i_idx in used_inserts:
                continue
            if float(ins["vo_at"]) <= va + 0.015:
                used_inserts.add(i_idx)
                d = max(0.05, float(ins.get("dur", 1.0)))
                ins_item = {
                    "kind": "insert", "t0": t_cur, "t1": t_cur + d, "dur": d,
                    "src_abs": _resolve(ins["src"], media_root, proj_dir),
                    "in": float(ins.get("in", 0.0)), "vo_at": float(ins["vo_at"]),
                    "fi": float(ins.get("fade_in_s", 0.22)), "fo": float(ins.get("fade_out_s", 0.25)),
                    "gain_db": float(ins.get("gain_db", 0.0)),
                    "overlays": [], "audio_layers": [],
                }
                for ak in ("noise_reduce", "voice_isolate", "pitch_st", "reversed"):
                    if ins.get(ak) not in (None, 0, 0.0, False):
                        ins_item[ak] = ins[ak]
                items.append(ins_item)
                t_cur += d

    for bi in range(len(bps) - 1):
        va, vb = bps[bi], bps[bi + 1]
        _emit_inserts_at(va)
        if vb - va <= 0.02:
            continue
        mid = 0.5 * (va + vb)
        covering = [rs for rs in resolved_shots if rs["at"] <= mid < rs["end"]]
        covering.sort(key=lambda rs: (rs["lane_rank"], rs["orig_idx"]))

        # Determine effective visual stack (bottom opaque base + transparent overlays on top)
        ov_stack_rs = []
        base_rs = None
        for idx_rev in range(len(covering) - 1, -1, -1):
            rs = covering[idx_rev]
            has_lower = (idx_rev > 0)
            if _is_transparent_layer(rs["shot"], has_lower):
                ov_stack_rs.append(rs)
            else:
                base_rs = rs
                break
        ov_stack_rs.reverse()

        pw = _find_pip_win(mid)
        pip_cfg = _resolve_pip_cfg(ps, pw, W, H) if pw else None
        is_final_bp = (bi == len(bps) - 2)

        def _emit_interval(a, b, ri_opt=None):
            nonlocal t_cur
            if b - a <= 0.02:
                return
            seg_mid = 0.5 * (a + b)
            adj_hits = [rs for rs in resolved_adj_shots if rs["at"] <= seg_mid < rs["end"]]
            adj_hits.sort(key=lambda rs: rs["orig_idx"])
            if base_rs is None:
                base_layer = {"kind": "gap", "src_abs": "", "in": 0.0, "is_cutout": False, "audio_bed": False, "speed": 1.0, "fi": 0.0, "fo": 0.0, "tr_in": "none", "zoom": 1.0, "pan_x": 0.0, "pan_y": 0.0}
            else:
                base_layer = _prepare_layer(base_rs["shot"], base_rs["at"], base_rs["end"], a, b, is_overlay=False)
                if base_layer["kind"] == "cam" and not base_layer.get("is_cutout") and ri_opt is not None:
                    base_layer["in"] = ri_opt
                if adj_hits:
                    base_layer = _merge_adjustment_fx(base_layer, adj_hits)
            ov_layers = [_prepare_layer(rs["shot"], rs["at"], rs["end"], a, b, is_overlay=True) for rs in ov_stack_rs]
            ov_layers = [ol for ol in ov_layers if ol["kind"] != "gap"]
            if adj_hits and ov_layers:
                ov_layers = [_merge_adjustment_fx(ol, adj_hits) for ol in ov_layers]

            # Track audio bed layers that belong to the visible stack
            audio_layers = []
            for lay in [base_layer] + ov_layers:
                if lay.get("kind") == "video" and lay.get("audio_bed") and not lay.get("muted"):
                    audio_layers.append({
                        "src_abs": lay.get("audio_src_abs", lay["src_abs"]),
                        "in": lay["in"],
                        "speed": lay.get("speed", 1.0),
                        "loop": lay.get("loop", False),
                        "gain_db": lay.get("gain_db", 0.0),
                        "fi": lay.get("fi", 0.0),
                        "fo": lay.get("fo", 0.0),
                        "fx": lay,
                    })

            item = dict(base_layer)
            item.update({
                "t0": t_cur, "t1": t_cur + (b - a), "dur": b - a,
                "overlays": ov_layers,
                "pip_cfg": pip_cfg,
                "pip_in": ri_opt if (pip_cfg and ri_opt is not None) else 0.0,
                "audio_layers": audio_layers,
                "fade_out": is_final_bp and (abs(b - vb) < 0.03),
            })
            if pip_cfg and base_layer["kind"] == "video" and not ov_layers:
                item["kind"] = "video_pip"
            items.append(item)
            t_cur += (b - a)

        need_cam_split = bool(pip_cfg) or (base_rs is not None and base_rs["shot"].get("kind") == "cam" and has_raw_cam)
        if need_cam_split:
            for a, b, ri in cam_subclips(va, vb):
                _emit_interval(a, b, ri_opt=ri)
        else:
            _emit_interval(va, vb, ri_opt=None)

    _emit_inserts_at(total_dur + 1.0)

    cum = 0
    for it in items:
        te = round(it["t1"] * eff_fps)
        nf = max(1, te - cum)
        it["n_frames"] = nf
        it["exact_dur"] = nf / eff_fps
        it["exact_t0"] = cum / eff_fps
        cum += nf

    def _build_layer_cache_sig(lay):
        sig = (
            lay.get("kind"), lay.get("src_abs"), *(_file_sig(lay["src_abs"]) if lay.get("src_abs") else (0, 0)),
            round(float(lay.get("in", 0.0)), 3),
            round(float(lay.get("zoom", 1.0)), 3),
            round(float(lay.get("pan_x", 0.0)), 3),
            round(float(lay.get("pan_y", 0.0)), 3),
            round(float(lay.get("speed", 1.0)), 2),
            round(float(lay.get("fi", 0.0)), 3),
            round(float(lay.get("fo", 0.0)), 3),
            bool(lay.get("is_cutout", False)),
            bool(lay.get("is_rgba_photo", False)),
            bool(lay.get("loop", False)),
            _fx_cache_key(lay),
        )
        return sig

    # Render video segments in parallel (content-hashed cache including W, H, FPS, codec, crf, mtime/size)
    seg_files = []
    seg_jobs = []
    for idx, it in enumerate(items):
        ov_list = it.get("overlays") or []
        pip_cfg = it.get("pip_cfg")
        key_obj = (
            "v4", W, H, eff_fps, eff_codec_name, crf,
            it["n_frames"],
            bool(it.get("fade_out", False)),
            _build_layer_cache_sig(it),
            tuple(_build_layer_cache_sig(ol) for ol in ov_list),
            (_pip_cache_key(pip_cfg), round(float(it.get("pip_in", 0.0)), 3)) if pip_cfg else None,
        )
        seg_p = segs_dir / f"seg_{hashlib.md5(repr(key_obj).encode()).hexdigest()[:14]}.mp4"
        seg_files.append(seg_p)

        if not (seg_p.exists() and seg_p.stat().st_size > 1000):
            fi, fo = float(it.get("fi", 0.0)), float(it.get("fo", 0.0))
            fade_tail = _build_transition_filter(it, W, H) + _build_anim_filter(it, W, H, keep_alpha=False)
            if fi > 0.02: fade_tail += f",fade=t=in:st=0:d={fi:.3f}"
            if it.get("fade_out") and it["exact_dur"] > 2.6:
                fade_tail += f",fade=t=out:st={it['exact_dur']-2.5:.3f}:d=2.5"
            elif fo > 0.02:
                fade_tail += f",fade=t=out:st={max(0, it['exact_dur']-fo):.3f}:d={fo:.3f}"

            tmp_seg_p = seg_p.with_suffix(".tmp.mp4")
            has_composite = bool(ov_list) or (pip_cfg is not None)
            if not has_composite:
                # Single-layer fast path
                in_dec = ["-c:v", "libvpx-vp9"] if ((it.get("is_cutout") or it.get("bg_mode") == "transparent") and str(it["src_abs"]).lower().endswith(".webm")) else []
                if it["kind"] == "gap":
                    cmd = [
                        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={eff_fps}:d={it['exact_dur']:.4f}",
                        "-frames:v", str(it["n_frames"]),
                    ] + enc_v + [str(tmp_seg_p)]
                elif it["kind"] == "photo":
                    tr_f, _ = _build_transform_filter(it, W, H, is_photo=True)
                    fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                    if it.get("is_cutout"):
                        # Preserve cutout aspect ratio without stretching
                        vf = f"format=rgba,premultiply=inplace=1,scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black@1,fps={eff_fps},setsar=1{tr_f}{fx_tail}{fade_tail},format=yuv420p"
                        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-loop", "1", "-framerate", str(eff_fps), "-i", it["src_abs"], "-vf", vf, "-frames:v", str(it["n_frames"])] + enc_v + [str(tmp_seg_p)]
                    elif float(it.get("zoom", 1.0)) <= 1.005:
                        vf = f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,fps={eff_fps},setsar=1{tr_f}{fx_tail}{fade_tail},format=yuv420p"
                        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-loop", "1", "-framerate", str(eff_fps), "-i", it["src_abs"], "-vf", vf, "-frames:v", str(it["n_frames"])] + enc_v + [str(tmp_seg_p)]
                    else:
                        z_end = it.get("zoom", 1.06)
                        z_step = (z_end - 1.0) / max(1, it["n_frames"] - 1)
                        vf = f"scale={W*2}:{H*2}:flags=lanczos,zoompan=z='min(1.0+{z_step:.8f}*on,{z_end:.4f})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={it['n_frames']}:s={W}x{H}:fps={eff_fps},setsar=1{tr_f}{fx_tail}{fade_tail}"
                        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", it["src_abs"], "-vf", vf, "-frames:v", str(it["n_frames"])] + enc_v + [str(tmp_seg_p)]
                else:
                    spd = float(it.get("speed", 1.0))
                    rev_f = ",reverse" if it.get("reversed") else ""
                    sc_pts = _clean_speed_curve(it.get("speed_curve_pts"))
                    tr_f, used_tr = _build_transform_filter(it, W, H, is_photo=False)
                    zp = tr_f if used_tr else _video_zoom_pan_filter(it.get("zoom", 1.0), it.get("pan_x", 0.0), it.get("pan_y", 0.0), W=W, H=H)
                    fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                    cut_pre = "format=rgba,premultiply=inplace=1," if it.get("is_cutout") else ""
                    loop_args = ["-stream_loop", "-1"] if it.get("loop") else []
                    if sc_pts:
                        sr_chain, total_src_d, min_spd = _build_speed_ramp_filter(sc_pts, it["exact_dur"], "v_pre", "v_sr")
                        of_f = f",minterpolate=fps={eff_fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir" if (it.get("optical_flow") and min_spd < 0.99) else ""
                        tail_chain = f"{of_f}{fx_tail}{fade_tail}".lstrip(",")
                        tail_part = f"[v_sr]{tail_chain}[out]" if tail_chain else "[v_sr]null[out]"
                        fc = f"[0:v]{cut_pre}{vf_video}{zp}{rev_f}[v_pre];{sr_chain};{tail_part}"
                        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + loop_args + ["-ss", f"{it['in']:.4f}", "-t", f"{total_src_d + 0.25:.4f}"] + in_dec + ["-i", it["src_abs"], "-filter_complex", fc, "-map", "[out]", "-frames:v", str(it["n_frames"])] + enc_v + [str(tmp_seg_p)]
                    else:
                        spd_f = f",setpts=PTS/{spd:.3f}" if abs(spd - 1.0) > 0.02 else ""
                        of_f = f",minterpolate=fps={eff_fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir" if (it.get("optical_flow") and spd < 0.99) else ""
                        in_t_args = ["-t", f"{it['exact_dur'] * spd + 0.25:.4f}"] if it.get("reversed") else []
                        vf = f"{cut_pre}{vf_video}{zp}{rev_f}{spd_f}{of_f}{fx_tail}{fade_tail}"
                        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + loop_args + ["-ss", f"{it['in']:.4f}"] + in_t_args + in_dec + ["-i", it["src_abs"], "-frames:v", str(it["n_frames"]), "-vf", vf] + enc_v + [str(tmp_seg_p)]
            else:
                # True multi-layer compositing (base + overlays + optional PiP)
                inputs_args = []
                fc_parts = []
                in_idx = 0

                # Input 0: base layer
                if it["kind"] == "gap":
                    inputs_args += ["-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={eff_fps}:d={it['exact_dur']:.4f}"]
                    fc_parts.append(f"[{in_idx}:v]format=rgba,setsar=1,fps={eff_fps}[l0]")
                elif it["kind"] == "photo":
                    if it.get("is_cutout"):
                        inputs_args += ["-loop", "1", "-framerate", str(eff_fps), "-i", it["src_abs"]]
                        tr_f, _ = _build_transform_filter(it, W, H, is_photo=True)
                        fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                        fc_parts.append(f"[{in_idx}:v]scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,fps={eff_fps},setsar=1{tr_f}{fx_tail},format=rgba[l0]")
                    elif float(it.get("zoom", 1.0)) <= 1.005:
                        inputs_args += ["-loop", "1", "-framerate", str(eff_fps), "-i", it["src_abs"]]
                        tr_f, _ = _build_transform_filter(it, W, H, is_photo=True)
                        fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                        fc_parts.append(f"[{in_idx}:v]scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,fps={eff_fps},setsar=1{tr_f}{fx_tail},format=rgba[l0]")
                    else:
                        inputs_args += ["-i", it["src_abs"]]
                        z_end = it.get("zoom", 1.06)
                        z_step = (z_end - 1.0) / max(1, it["n_frames"] - 1)
                        tr_f, _ = _build_transform_filter(it, W, H, is_photo=True)
                        fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                        fc_parts.append(f"[{in_idx}:v]scale={W*2}:{H*2}:flags=lanczos,zoompan=z='min(1.0+{z_step:.8f}*on,{z_end:.4f})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={it['n_frames']}:s={W}x{H}:fps={eff_fps},setsar=1{tr_f}{fx_tail},format=rgba[l0]")
                else:
                    in_dec = ["-c:v", "libvpx-vp9"] if ((it.get("is_cutout") or it.get("bg_mode") == "transparent") and str(it["src_abs"]).lower().endswith(".webm")) else []
                    loop_args = ["-stream_loop", "-1"] if it.get("loop") else []
                    spd = float(it.get("speed", 1.0))
                    rev_f = ",reverse" if it.get("reversed") else ""
                    sc_pts = _clean_speed_curve(it.get("speed_curve_pts"))
                    tr_f, used_tr = _build_transform_filter(it, W, H, is_photo=False)
                    zp = tr_f if used_tr else _video_zoom_pan_filter(it.get("zoom", 1.0), it.get("pan_x", 0.0), it.get("pan_y", 0.0), W=W, H=H)
                    fx_tail = _build_clip_fx_tail(it, W, H, keep_alpha=False)
                    cut_pre = "format=rgba,premultiply=inplace=1," if it.get("is_cutout") else ""
                    if sc_pts:
                        sr_chain, total_src_d, min_spd = _build_speed_ramp_filter(sc_pts, it["exact_dur"], f"b_pre", f"b_sr")
                        of_f = f",minterpolate=fps={eff_fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir" if (it.get("optical_flow") and min_spd < 0.99) else ""
                        inputs_args += loop_args + ["-ss", f"{it['in']:.4f}", "-t", f"{total_src_d + 0.25:.4f}"] + in_dec + ["-i", it["src_abs"]]
                        fc_parts.append(f"[{in_idx}:v]{cut_pre}{vf_video}{zp}{rev_f}[b_pre]")
                        fc_parts.append(sr_chain)
                        fc_parts.append(f"[b_sr]{of_f.lstrip(',') + ',' if of_f else ''}{fx_tail.lstrip(',') + ',' if fx_tail else ''}fps={eff_fps},format=rgba[l0]")
                    else:
                        spd_f = f",setpts=PTS/{spd:.3f}" if abs(spd - 1.0) > 0.02 else ""
                        of_f = f",minterpolate=fps={eff_fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir" if (it.get("optical_flow") and spd < 0.99) else ""
                        in_t_args = ["-t", f"{it['exact_dur'] * spd + 0.25:.4f}"] if it.get("reversed") else []
                        inputs_args += loop_args + ["-ss", f"{it['in']:.4f}"] + in_t_args + in_dec + ["-i", it["src_abs"]]
                        fc_parts.append(f"[{in_idx}:v]{cut_pre}{vf_video}{zp}{rev_f}{spd_f}{of_f}{fx_tail},fps={eff_fps},format=rgba[l0]")
                in_idx += 1
                cur_lbl = "l0"

                # Overlay layers (bottom to top), preserving full RGBA transparency
                for oi, ol in enumerate(ov_list):
                    ol_in_dec = ["-c:v", "libvpx-vp9"] if ((ol.get("is_cutout") or ol.get("bg_mode") == "transparent") and str(ol["src_abs"]).lower().endswith(".webm")) else []
                    ol_anim = _build_anim_filter(ol, W, H, keep_alpha=True)
                    ol_tr = _build_transition_filter(ol, W, H)
                    ol_fi, ol_fo = float(ol.get("fi", 0.0)), float(ol.get("fo", 0.0))
                    ol_fade = ""
                    if ol_fi > 0.02: ol_fade += f",fade=t=in:st=0:d={ol_fi:.3f}:alpha=1"
                    if ol_fo > 0.02: ol_fade += f",fade=t=out:st={max(0, it['exact_dur']-ol_fo):.3f}:d={ol_fo:.3f}:alpha=1"
                    if ol["kind"] == "photo":
                        inputs_args += ["-loop", "1", "-framerate", str(eff_fps), "-i", ol["src_abs"]]
                        tr_f, _ = _build_transform_filter(ol, W, H, is_photo=True, keep_alpha=True)
                        fx_tail = _build_clip_fx_tail(ol, W, H, keep_alpha=True)
                        z_end = float(ol.get("zoom", 1.0))
                        # Animate Ken Burns zoom cleanly on RGBA without dropping alpha channel
                        if z_end > 1.005 and not ol.get("is_cutout"):
                            z_rate = (z_end - 1.0) / max(0.05, it["exact_dur"])
                            z_expr = f"scale=w='2*trunc((iw*(1+{z_rate:.6f}*t))/2)':h='2*trunc((ih*(1+{z_rate:.6f}*t))/2)':eval=frame"
                            ov_chain = f"[{in_idx}:v]format=rgba,scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1,fps={eff_fps}{tr_f}{fx_tail}{ol_anim}{ol_tr}{ol_fade},{z_expr}[ov{oi}]"
                            ov_xy = "x='(W-w)/2':y='(H-h)/2'"
                        else:
                            ov_chain = f"[{in_idx}:v]format=rgba,scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1,fps={eff_fps}{tr_f}{fx_tail}{ol_anim}{ol_tr}{ol_fade}[ov{oi}]"
                            ov_xy = "x=0:y=0"
                    else:
                        ol_loop = ["-stream_loop", "-1"] if ol.get("loop") else []
                        spd = float(ol.get("speed", 1.0))
                        spd_f = f",setpts=PTS/{spd:.3f}" if abs(spd - 1.0) > 0.02 else ""
                        rev_f = ",reverse" if ol.get("reversed") else ""
                        in_t_args = ["-t", f"{it['exact_dur'] * spd + 0.25:.4f}"] if ol.get("reversed") else []
                        tr_f, _ = _build_transform_filter(ol, W, H, is_photo=False, keep_alpha=True)
                        fx_tail = _build_clip_fx_tail(ol, W, H, keep_alpha=True)
                        inputs_args += ol_loop + ["-ss", f"{ol['in']:.4f}"] + in_t_args + ol_in_dec + ["-i", ol["src_abs"]]
                        ov_chain = f"[{in_idx}:v]format=rgba,scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1{rev_f}{spd_f}{tr_f}{fx_tail}{ol_anim}{ol_tr}{ol_fade},fps={eff_fps}[ov{oi}]"
                        ov_xy = "x=0:y=0"
                    fc_parts.append(ov_chain)
                    nxt_lbl = f"l{oi + 1}"
                    fc_parts.append(f"[{cur_lbl}][ov{oi}]overlay={ov_xy}:eof_action=pass:format=auto[{nxt_lbl}]")
                    cur_lbl = nxt_lbl
                    in_idx += 1

                # Optional PiP overlay on top of visual layers
                if pip_cfg is not None:
                    inputs_args += ["-ss", f"{it.get('pip_in', 0.0):.4f}", "-i", raw_cam]
                    fc_parts.append(f"[{in_idx}:v]{_pip_filter_chain(pip_cfg, eff_fps)}[pip]")
                    bdr = pip_cfg["border_px"]
                    fc_parts.append(f"[{cur_lbl}][pip]overlay={pip_cfg['x']-bdr}:{pip_cfg['y']-bdr}:shortest=1:format=auto[lpip]")
                    cur_lbl = "lpip"
                    in_idx += 1

                fc_parts.append(f"[{cur_lbl}]format=yuv420p,setsar=1{fade_tail}[out]")
                fc = ";".join(fc_parts)
                cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + inputs_args + ["-filter_complex", fc, "-map", "[out]", "-frames:v", str(it["n_frames"])] + enc_v + [str(tmp_seg_p)]

            seg_jobs.append((idx, cmd, tmp_seg_p, seg_p))

    cached_count = len(items) - len(seg_jobs)
    if seg_jobs:
        workers = 4 if eff_codec_name == "h264_nvenc" else max(2, min(4, (os.cpu_count() or 4) // 2))
        enc_tag = "GPU NVENC" if eff_codec_name == "h264_nvenc" else "CPU"
        log(4 + 62 * cached_count / max(1, len(items)), f"Rendering {len(seg_jobs)} clips ({enc_tag} ×{workers})...")
        done_n = cached_count

        def _run_seg(job):
            j_idx, j_cmd, j_tmp, j_dst = job
            r = subprocess.run(j_cmd, capture_output=True, text=True, timeout=300)
            if r.returncode != 0:
                try: j_tmp.unlink(missing_ok=True)
                except Exception: pass
                raise RuntimeError(f"FFmpeg seg {j_idx} failed: {r.stderr[-500:]}")
            j_tmp.replace(j_dst)
            return j_idx

        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(_run_seg, jb) for jb in seg_jobs]
            for fut in as_completed(futs):
                fut.result()
                done_n += 1
                if done_n % 4 == 0 or done_n == len(items):
                    log(4 + 62 * done_n / max(1, len(items)), f"Video {done_n}/{len(items)} ({enc_tag})")
    else:
        log(66, f"All {len(items)} video clips cached!")

    concat_list = tmp_dir / "concat.txt"
    concat_list.write_text("\n".join(f"file '{p.as_posix()}'" for p in seg_files), encoding="utf-8")
    video_only = tmp_dir / "video_only.mp4"
    log(68, "Joining video clips...")
    subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list), "-c", "copy", "-movflags", "+faststart", str(video_only)],
        check=True,
        timeout=600,
    )

    # Optional On-screen Text / Captions burn-in (Unix LF only — never Windows CRLF tofu boxes! + true word-by-word reveal!)
    texts = [tx for tx in proj.get("texts", []) if not tx.get("disabled")]
    if texts:
        log(72, f"Rendering {len(texts)} text overlays...")
        dt_filters = []
        txt_seq = 0

        def _write_lf(fp, content):
            # Strict Unix LF prevents Windows '\r' from rendering as tofu '□' boxes in FFmpeg drawtext!
            clean = str(content).replace("\r\n", "\n").replace("\r", "\n")
            with open(fp, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(clean)

        def _emit_multiline_drawtext(base_tx, text_str, key_prefix):
            """Emit one single-line drawtext per line (zero '\\n' chars -> zero FreeType '□' tofu boxes!)."""
            lines_list = str(text_str).replace("\r\n", "\n").replace("\r", "\n").split("\n")
            if len(lines_list) <= 1:
                tf = tmp_dir / f"txt_{key_prefix}.txt"
                _write_lf(tf, _apply_letter_spacing(lines_list[0] if lines_list else "", base_tx.get("letter_spacing", 0)))
                tf_esc = str(tf).replace("\\", "/").replace(":", "\\:")
                dt_filters.append(_build_drawtext_filter(base_tx, tf_esc))
                return
            sz_px = int(base_tx.get("size", 46))
            line_h = sz_px * 1.18
            total_lines = len(lines_list)
            yp_center = float(base_tx.get("y_pct", 0.5))
            for li, ln_txt in enumerate(lines_list):
                if not ln_txt.strip():
                    continue
                tf = tmp_dir / f"txt_{key_prefix}_l{li}.txt"
                _write_lf(tf, _apply_letter_spacing(ln_txt, base_tx.get("letter_spacing", 0)))
                tf_esc = str(tf).replace("\\", "/").replace(":", "\\:")
                # Offset each line cleanly around y_pct without ever passing '\n' to FreeType!
                y_off_px = (li - (total_lines - 1) * 0.5) * line_h
                ln_tx = dict(base_tx, y_pct=yp_center + (y_off_px / max(1, H)))
                dt_filters.append(_build_drawtext_filter(ln_tx, tf_esc))

        for ti, tx in enumerate(texts):
            is_reveal = bool(tx.get("karaoke")) and str(tx.get("karaoke_style", "")).lower() == "reveal" and isinstance(tx.get("words"), list) and len(tx["words"]) > 0
            if is_reveal:
                words = tx["words"]
                tx_end = float(tx.get("end", 4.0))
                has_br = any(bool(w.get("br")) for w in words)
                total_lines = 1 + sum(1 for w in words if w.get("br"))
                for wi in range(len(words)):
                    st_w = float(words[wi].get("s", tx.get("start", 0.0)))
                    en_w = float(words[wi + 1].get("s", tx_end)) if wi + 1 < len(words) else tx_end
                    if en_w <= st_w + 0.005:
                        continue
                    parts_w = []
                    for k in range(wi + 1):
                        w_txt = str(words[k].get("w", ""))
                        if tx.get("uppercase"):
                            w_txt = w_txt.upper()
                        parts_w.append(w_txt)
                        if words[k].get("br") and k < wi:
                            parts_w.append("\n")
                        elif k < wi:
                            parts_w.append(" ")
                    step_txt = "".join(parts_w)
                    if has_br:
                        cur_lines = step_txt.count("\n") + 1
                        if cur_lines < total_lines:
                            step_txt += "\n " * (total_lines - cur_lines)
                    step_tx = dict(tx, start=st_w, end=en_w)
                    _emit_multiline_drawtext(step_tx, step_txt, f"{ti}_{wi}")
                    txt_seq += 1
            else:
                raw_txt = str(tx.get("text", ""))
                if tx.get("uppercase"):
                    raw_txt = raw_txt.upper()
                _emit_multiline_drawtext(tx, raw_txt, f"{ti}")
                txt_seq += 1

        if dt_filters:
            video_tx = tmp_dir / "video_text.mp4"
            dt_fc_file = tmp_dir / "dt_filters.txt"
            _write_lf(dt_fc_file, ",".join(dt_filters))
            subprocess.run(
                ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(video_only), "-/filter:v", str(dt_fc_file)] + enc_v + ["-movflags", "+faststart", str(video_tx)],
                check=True,
                timeout=1800,
            )
            video_only = video_tx

    # Optional Brand logo / graphic watermarks (proj.get("graphics", []))
    raw_graphics = [g for g in (proj.get("graphics") or []) if isinstance(g, dict) and not g.get("disabled") and str(g.get("kind") or "").strip().lower() in ("logo", "watermark")]
    resolved_graphics = []
    for g in raw_graphics:
        g_src = str(g.get("src") or "").strip()
        if not g_src:
            continue
        asset_p = None
        if brand_kits is not None:
            asset_p = brand_kits.resolve_asset(g_src)
        if asset_p is None:
            cand_g = pathlib.Path(_resolve(g_src, media_root, proj_dir))
            if cand_g.exists() and cand_g.is_file():
                asset_p = cand_g
        if asset_p is not None and pathlib.Path(asset_p).exists():
            resolved_graphics.append((g, pathlib.Path(asset_p)))
    if resolved_graphics:
        log(74, f"Compositing {len(resolved_graphics)} graphic/logo overlay(s)...")
        g_inputs = ["-i", str(video_only)]
        g_fc = []
        prev_lbl = "0:v"
        for gi, (g, ap) in enumerate(resolved_graphics, start=1):
            is_anim = ap.suffix.lower() in (".gif", ".mp4", ".mov", ".webm", ".mkv", ".avi")
            if is_anim:
                g_inputs += ["-stream_loop", "-1", "-i", str(ap)]
            else:
                g_inputs += ["-loop", "1", "-framerate", str(eff_fps), "-i", str(ap)]
            sc = _clamp(g.get("scale", 0.14), 0.02, 1.0, 0.14)
            target_w = max(8, (int(round(W * sc)) // 2) * 2)
            op = _clamp(g.get("opacity", 1.0), 0.0, 1.0, 1.0)
            op_f = f",colorchannelmixer=aa={op:.3f}" if op < 0.995 else ""
            g_lbl = f"gfx{gi}"
            g_fc.append(f"[{gi}:v]scale={target_w}:-1:flags=lanczos,format=rgba{op_f}[{g_lbl}]")
            # Position: prefer explicit (x_pct, y_pct) if provided, else named corner + margin
            has_xy = g.get("x_pct") is not None or g.get("y_pct") is not None
            if has_xy:
                xp = _clamp(g.get("x_pct", 0.9), 0.0, 1.0, 0.9)
                yp = _clamp(g.get("y_pct", 0.08), 0.0, 1.0, 0.08)
                x_expr = f"W*{xp:.4f}-w/2"
                y_expr = f"H*{yp:.4f}-h/2"
            else:
                pos = str(g.get("position") or "top-right").strip().lower().replace("_", "-")
                margin = max(0, int(round(_clamp(g.get("margin", 28), 0.0, 400.0, 28.0))))
                if pos == "top-left":
                    x_expr, y_expr = f"{margin}", f"{margin}"
                elif pos == "bottom-left":
                    x_expr, y_expr = f"{margin}", f"H-h-{margin}"
                elif pos == "bottom-right":
                    x_expr, y_expr = f"W-w-{margin}", f"H-h-{margin}"
                elif pos == "center":
                    x_expr, y_expr = "(W-w)/2", "(H-h)/2"
                else:  # top-right
                    x_expr, y_expr = f"W-w-{margin}", f"{margin}"
            try:
                g_start = max(0.0, float(g.get("start", 0.0) or 0.0))
            except (TypeError, ValueError):
                g_start = 0.0
            try:
                g_end = float(g.get("end", 0.0) or 0.0)
            except (TypeError, ValueError):
                g_end = 0.0
            en_expr = f":enable='between(t,{g_start:.3f},{g_end:.3f})'" if g_end > g_start + 0.01 else ""
            out_lbl = "gout" if gi == len(resolved_graphics) else f"gv{gi}"
            g_fc.append(f"[{prev_lbl}][{g_lbl}]overlay=x='{x_expr}':y='{y_expr}':shortest=1:format=auto{en_expr}[{out_lbl}]")
            prev_lbl = out_lbl
        video_gfx = tmp_dir / "video_gfx.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + g_inputs + ["-filter_complex", ";".join(g_fc), "-map", f"[{prev_lbl}]"] + enc_v + ["-movflags", "+faststart", str(video_gfx)],
            check=True,
            timeout=1800,
        )
        video_only = video_gfx

    # ---------- Multi-Track Audio Mixer (5 tracks) ----------
    log(76, "Mixing audio tracks...")
    tracks_cfg = proj.get("mixer", {}).get("tracks", {})
    any_solo = any(bool(t.get("solo")) for t in tracks_cfg.values())
    track_on = lambda tid: bool(tracks_cfg.get(tid, {}).get("solo")) if any_solo else not bool(tracks_cfg.get(tid, {}).get("mute"))

    total_samples = max(SR // 10, int(round((cum / eff_fps) * SR)))
    t_axis = np.arange(total_samples, dtype="float32") / SR

    vo_buf = np.zeros((total_samples, 2), dtype="float32")
    if has_vo:
        vo_raw_w = tmp_dir / f"vo_raw_48k_{_next_tmp_id()}.wav"
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", vo_wav, "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(vo_raw_w)],
                check=True,
                timeout=180,
            )
            vo_clean, _ = sf.read(str(vo_raw_w), dtype="float32")
        finally:
            vo_raw_w.unlink(missing_ok=True)
        if vo_clean.ndim == 1: vo_clean = np.column_stack([vo_clean, vo_clean])
        for tr in proj.get("transcript", []):
            if tr.get("cut"):
                a, b = max(0, int(float(tr["start"])*SR)), min(len(vo_clean), int(float(tr["end"])*SR))
                if b > a:
                    fn = min(int(0.025*SR), (b-a)//4)
                    vo_clean[a:b] = 0.0
                    if fn > 0 and a >= fn: vo_clean[a-fn:a] *= np.linspace(1,0,fn,dtype="float32")[:,None]
                    if fn > 0 and b+fn <= len(vo_clean): vo_clean[b:b+fn] *= np.linspace(0,1,fn,dtype="float32")[:,None]
        vo_clips_cfg = proj.get("vo_clips")
        if isinstance(vo_clips_cfg, list):
            vo_assembled = np.zeros((max(len(vo_clean), total_samples), 2), dtype="float32")
            for vc in vo_clips_cfg:
                if vc.get("disabled"):
                    continue
                v_in = max(0.0, float(vc.get("in", 0.0) or 0.0))
                v_dur = max(0.0, float(vc.get("dur", 0.0) or 0.0))
                v_st = max(0.0, float(vc.get("tl_start", 0.0) or 0.0))
                if v_dur <= 0.01:
                    continue
                sa = int(v_in * SR)
                sb = min(len(vo_clean), int((v_in + v_dur) * SR))
                if sb <= sa:
                    continue
                seg = vo_clean[sa:sb].copy()
                g_db = float(vc.get("gain_db", 0.0) or 0.0)
                if abs(g_db) > 0.01:
                    seg *= float(10.0 ** (g_db / 20.0))
                fi_n = min(len(seg), max(0, int(float(vc.get("fade_in_s", 0.0) or 0.0) * SR)))
                fo_n = min(len(seg), max(0, int(float(vc.get("fade_out_s", 0.0) or 0.0) * SR)))
                if fi_n > 0:
                    seg[:fi_n] *= np.linspace(0, 1, fi_n, dtype="float32")[:, None]
                if fo_n > 0:
                    seg[-fo_n:] *= np.linspace(1, 0, fo_n, dtype="float32")[:, None]
                da = int(v_st * SR)
                db = min(len(vo_assembled), da + len(seg))
                if db > da:
                    vo_assembled[da:db] += seg[:db - da]
            n_copy = min(total_samples, len(vo_assembled))
            vo_buf[:n_copy] = vo_assembled[:n_copy]
        else:
            ins_sorted = sorted([it for it in items if it["kind"] == "insert"], key=lambda x: x["exact_t0"])
            vo_cursor, tl_cursor = 0.0, 0.0
            fn_smooth, fn_edge = int(0.18*SR), int(0.02*SR)
            for ins in ins_sorted:
                chunk = vo_clean[int(vo_cursor*SR):min(len(vo_clean), int(ins["vo_at"]*SR))].copy()
                fi = fn_edge if vo_cursor == 0.0 else fn_smooth
                if len(chunk) > fi + fn_smooth:
                    chunk[:fi] *= np.linspace(0,1,fi,dtype="float32")[:,None]
                    chunk[-fn_smooth:] *= np.linspace(1,0,fn_smooth,dtype="float32")[:,None]
                ds = int(tl_cursor*SR); de = min(total_samples, ds+len(chunk))
                if de > ds: vo_buf[ds:de] += chunk[:de-ds]
                vo_cursor = ins["vo_at"]; tl_cursor = ins["exact_t0"] + ins["exact_dur"]
            chunk = vo_clean[int(vo_cursor*SR):].copy()
            if len(chunk) > fn_smooth: chunk[:fn_smooth] *= np.linspace(0,1,fn_smooth,dtype="float32")[:,None]
            ds = int(tl_cursor*SR); de = min(total_samples, ds+len(chunk))
            if de > ds: vo_buf[ds:de] += chunk[:de-ds]

    active_mask = np.sqrt(np.mean(vo_buf ** 2, axis=1)) > 0.01
    vo_active_rms = float(np.sqrt(np.mean(vo_buf[active_mask] ** 2) + 1e-12)) if np.any(active_mask) else 0.08

    bed_buf = np.zeros((total_samples, 2), dtype="float32")
    ins_buf = np.zeros((total_samples, 2), dtype="float32")
    bed_cfg, ins_cfg = tracks_cfg.get("game_bed", {}), tracks_cfg.get("cutins", {})
    for it in items:
        if it["kind"] == "insert":
            d = _read_audio_seg(it["src_abs"], it["in"], it["exact_dur"], tmp_dir, is_bed=False, fx_item=it)
            if d is None or not len(d): continue
            rms = float(np.sqrt(np.mean(d**2)+1e-12))
            if rms < 1e-6: continue
            gain = min((vo_active_rms * _db(float(ins_cfg.get("gain_db", -2.5)) + float(it.get("gain_db", 0.0)))) / rms, _db(16.0))
            seg = np.clip(d * gain, -0.85, 0.85)
            fi_n = min(int(max(0.0, float(it.get("fi", 0.22))) * SR), len(seg)//3)
            fo_n = min(int(max(0.0, float(it.get("fo", 0.25))) * SR), len(seg)//3)
            if fi_n > 0: seg[:fi_n] *= np.linspace(0,1,fi_n,dtype="float32")[:,None]
            if fo_n > 0: seg[-fo_n:] *= np.linspace(1,0,fo_n,dtype="float32")[:,None]
            ds = int(it["exact_t0"]*SR); de = min(total_samples, ds+len(seg))
            if de > ds: ins_buf[ds:de] += seg[:de-ds]
        else:
            for al in it.get("audio_layers") or []:
                d = _read_audio_seg(
                    al["src_abs"], al["in"], it["exact_dur"], tmp_dir,
                    is_bed=True, fx_item=al.get("fx"), speed=al.get("speed", 1.0), loop=al.get("loop", False),
                )
                if d is None or not len(d): continue
                rms = float(np.sqrt(np.mean(d**2)+1e-12))
                if rms < 1e-6: continue
                shot_g = float(al.get("gain_db", 0.0))
                gain = min((vo_active_rms * _db(float(bed_cfg.get("gain_db", -28.0)) + shot_g)) / rms, _db(-6.0))
                seg = np.clip(d * gain, -0.35, 0.35)
                fi_s = float(al.get("fi", 0.0))
                fo_s = float(al.get("fo", 0.0))
                fi_n = min(int((fi_s if fi_s > 0.01 else 0.18) * SR), len(seg)//4)
                fo_n = min(int((fo_s if fo_s > 0.01 else 0.18) * SR), len(seg)//4)
                if fi_n > 0: seg[:fi_n] *= np.linspace(0,1,fi_n,dtype="float32")[:,None]
                if fo_n > 0: seg[-fo_n:] *= np.linspace(1,0,fo_n,dtype="float32")[:,None]
                ds = int(it["exact_t0"]*SR); de = min(total_samples, ds+len(seg))
                if de > ds: bed_buf[ds:de] += seg[:de-ds]

    mus_buf = np.zeros((total_samples, 2), dtype="float32")
    mus_cfg = tracks_cfg.get("music", {})
    for mc in music_clips:
        d = _read_audio_seg(_resolve(mc["src"], media_root, proj_dir), float(mc.get("in", 0)), float(mc.get("dur", 30)), tmp_dir, fx_item=mc)
        if d is None or not len(d): continue
        rms = float(np.sqrt(np.mean(d**2)+1e-12))
        gain = (vo_active_rms * _db(float(mus_cfg.get("gain_db", -22.0)) + float(mc.get("gain_db", 0.0)))) / max(rms, 1e-6)
        seg = np.clip(d * gain, -0.5, 0.5)
        fi, fo = min(int(float(mc.get("fade_in_s", 1.5))*SR), len(seg)//3), min(int(float(mc.get("fade_out_s", 2.0))*SR), len(seg)//3)
        if fi > 0: seg[:fi] *= np.linspace(0,1,fi,dtype="float32")[:,None]
        if fo > 0: seg[-fo:] *= np.linspace(1,0,fo,dtype="float32")[:,None]
        ds = int(float(mc.get("tl_start", 0))*SR); de = min(total_samples, ds+len(seg))
        if de > ds: mus_buf[ds:de] += seg[:de-ds]

    sfx_buf = np.zeros((total_samples, 2), dtype="float32")
    sfx_cfg = tracks_cfg.get("sfx", {})
    for sc in sfx_clips:
        d = _read_audio_seg(_resolve(sc["src"], media_root, proj_dir), float(sc.get("in", 0)), float(sc.get("dur", 5)), tmp_dir, fx_item=sc)
        if d is None or not len(d): continue
        seg = np.clip(d * _db(float(sfx_cfg.get("gain_db", -6.0)) + float(sc.get("gain_db", 0.0))), -0.85, 0.85)
        fi, fo = min(int(float(sc.get("fade_in_s", 0.0))*SR), len(seg)//3), min(int(float(sc.get("fade_out_s", 0.0))*SR), len(seg)//3)
        if fi > 0: seg[:fi] *= np.linspace(0,1,fi,dtype="float32")[:,None]
        if fo > 0: seg[-fo:] *= np.linspace(1,0,fo,dtype="float32")[:,None]
        ds = int(float(sc.get("tl_start", 0))*SR); de = min(total_samples, ds+len(seg))
        if de > ds: sfx_buf[ds:de] += seg[:de-ds]

    mix = np.zeros((total_samples, 2), dtype="float32")
    raw_vo_duck = vo_buf.copy()
    for tid, buf, apply_g in [("vo", vo_buf, True), ("game_bed", bed_buf, False), ("cutins", ins_buf, False), ("music", mus_buf, False), ("sfx", sfx_buf, False)]:
        if not track_on(tid): continue
        cfg = tracks_cfg.get(tid, {})
        b = _process_track_eq(buf, cfg.get("eq"), tmp_dir, tid)
        if apply_g: b *= _db(float(cfg.get("gain_db", 0.0)))
        if cfg.get("keyframes"): b *= (10.0 ** (_eval_envelope_db(cfg["keyframes"], t_axis) / 20.0))[:, None]
        if tid != "vo" and cfg.get("duck", {}).get("enabled"): b *= _compute_duck_env(raw_vo_duck, cfg["duck"])[:, None]
        mix += _apply_pan(b, cfg.get("pan", 0.0))
    mix *= _db(float(proj.get("mixer", {}).get("master_gain_db", 0.0)))

    premix_w, master_w = tmp_dir / "premix.wav", tmp_dir / "master.wav"
    sf.write(str(premix_w), np.clip(mix, -1.0, 1.0), SR, subtype="PCM_16")
    if meta.get("loudnorm_enabled", True):
        lufs = float(meta.get("loudnorm_lufs", -14.0))
        tp = float(meta.get("loudnorm_tp", -1.5))
        lra = 11.0
        log(82, "Measuring loudness (pass 1/2)...")
        p1 = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(premix_w), "-af", f"loudnorm=I={lufs:.1f}:TP={tp:.1f}:LRA={lra:.1f}:print_format=json", "-f", "null", "-"],
            capture_output=True, text=True, timeout=300,
        )
        m_json = None
        if p1.returncode == 0 and "{" in (p1.stderr or ""):
            try:
                blk = p1.stderr[p1.stderr.rfind("{"):p1.stderr.rfind("}")+1]
                m_json = json.loads(blk)
            except Exception:
                m_json = None
        log(86, f"Normalizing loudness ({lufs:.1f} LUFS, linear)...")
        if m_json and m_json.get("input_i") not in (None, "-inf"):
            af = (f"loudnorm=I={lufs:.1f}:TP={tp:.1f}:LRA={lra:.1f}"
                  f":measured_I={m_json['input_i']}:measured_LRA={m_json['input_lra']}"
                  f":measured_TP={m_json['input_tp']}:measured_thresh={m_json['input_thresh']}"
                  f":offset={m_json['target_offset']}:linear=true")
        else:
            af = f"loudnorm=I={lufs:.1f}:TP={tp:.1f}:LRA={lra:.1f}"
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(premix_w), "-af", af, "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(master_w)],
            check=True, timeout=300,
        )
    else:
        shutil.copy2(str(premix_w), str(master_w))

    body_mp4 = tmp_dir / "body.mp4"
    log(90, "Muxing video + audio...")
    subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(video_only), "-i", str(master_w), "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart", str(body_mp4)],
        check=True, timeout=600,
    )

    out_local = _default_export_out(meta, proj_dir, proj_id, overrides=overrides)
    out_local.parent.mkdir(parents=True, exist_ok=True)
    outro_cfg = proj.get("outro", {}) or {}
    outro_enabled = bool(overrides["outro_enabled"]) if "outro_enabled" in overrides and overrides["outro_enabled"] is not None else bool(outro_cfg.get("enabled", False))
    outro_src = str(outro_cfg.get("src") or outro_cfg.get("path") or "").strip()
    if outro_enabled and outro_src and pathlib.Path(outro_src).exists():
        log(94, "Appending project outro...")
        o_mp4 = tmp_dir / f"outro_{eff_fps}.mp4"
        fade_in_o = float(outro_cfg.get("fade_in_s", 0.25))
        vf_o = f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,fps={eff_fps},setsar=1,fade=t=in:st=0:d={fade_in_o:.2f}"
        if _has_audio_stream(outro_src):
            cmd_o = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", outro_src, "-vf", vf_o] + enc_va + ["-c:a", "aac", "-b:a", "256k", "-ar", str(SR), "-ac", "2", str(o_mp4)]
        else:
            cmd_o = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", outro_src,
                "-f", "lavfi", "-i", f"anullsrc=channel_layout=stereo:sample_rate={SR}",
                "-vf", vf_o, "-map", "0:v:0", "-map", "1:a:0", "-shortest",
            ] + enc_va + ["-c:a", "aac", "-b:a", "256k", "-ar", str(SR), "-ac", "2", str(o_mp4)]
        subprocess.run(cmd_o, check=True, timeout=600)
        cf = tmp_dir / "concat_out.txt"
        cf.write_text(f"file '{body_mp4.as_posix()}'\nfile '{o_mp4.as_posix()}'\n", encoding="utf-8")
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(cf), "-c", "copy", "-movflags", "+faststart", str(out_local)],
            check=True, timeout=600,
        )
    else:
        shutil.copy2(str(body_mp4), str(out_local))

    srv_dir = meta.get("server_copy_dir")
    if srv_dir and pathlib.Path(srv_dir).exists():
        log(98, "Copying to server...")
        shutil.copy2(str(out_local), str(pathlib.Path(srv_dir) / out_local.name))

    log(100, f"Done! {out_local.name} ({out_local.stat().st_size/(1024*1024):.1f} MB)")
    return str(out_local)


def export_audio_only(project_path, fmt="mp3", progress_cb=None, overrides=None):
    """Fast audio-only export (MP3 320k or WAV PCM 16-bit 48kHz) from CoCut timeline."""
    overrides = dict(overrides or {})

    def log(pct, msg):
        if progress_cb: progress_cb(pct, msg)
        print(f"[{pct:5.1f}%] {msg}", flush=True)

    proj = json.loads(pathlib.Path(project_path).read_text(encoding="utf-8"))
    meta = proj.get("meta", {})
    proj_id = proj.get("id") or pathlib.Path(project_path).resolve().parent.name
    media_root = meta.get("media_root", "")
    proj_dir = pathlib.Path(project_path).resolve().parent
    editor_root = pathlib.Path(__file__).resolve().parent
    tmp_dir = editor_root / "cache" / f"export_aud_{proj_id}"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    log(10, "Mixing voice, music, and SFX...")

    vo_wav = meta.get("vo_wav", "")
    has_vo = bool(vo_wav and pathlib.Path(vo_wav).exists())
    vo_len = float(meta.get("vo_len_s", 0.0) or 0.0) if has_vo else 0.0
    if has_vo and vo_len <= 0.01:
        vo_len = probe_media_duration(vo_wav)

    muted_lanes = set(proj.get("muted_lanes") or [])
    music_clips = [x for x in proj.get("music_clips", []) if not x.get("disabled") and (x.get("lane") or "aud_1") not in muted_lanes]
    sfx_clips = [x for x in proj.get("sfx_clips", []) if not x.get("disabled") and (x.get("lane") or "aud_2") not in muted_lanes]
    max_mus_end = max((float(c.get("tl_start", 0.0)) + float(c.get("dur", 0.0)) for c in music_clips), default=0.0)
    max_sfx_end = max((float(c.get("tl_start", 0.0)) + float(c.get("dur", 0.0)) for c in sfx_clips), default=0.0)
    max_vo_end = max((float(c.get("tl_start", 0.0)) + float(c.get("dur", 0.0)) for c in (proj.get("vo_clips") or []) if not c.get("disabled")), default=0.0)
    max_shot_end = max((float(s["end"]) for s in proj.get("shots", []) if not s.get("disabled") and s.get("end") is not None), default=0.0)
    tot_dur = max(vo_len, max_mus_end, max_sfx_end, max_vo_end, max_shot_end, 1.0)

    total_samples = max(SR, int(round(tot_dur * SR)))
    t_axis = np.arange(total_samples, dtype="float32") / SR
    tracks_cfg = proj.get("mixer", {}).get("tracks", {})
    any_solo = any(bool(t.get("solo")) for t in tracks_cfg.values())
    track_on = lambda tid: bool(tracks_cfg.get(tid, {}).get("solo")) if any_solo else not bool(tracks_cfg.get(tid, {}).get("mute"))

    vo_buf = np.zeros((total_samples, 2), dtype="float32")
    if has_vo:
        vo_raw_w = tmp_dir / f"vo_48k_{_next_tmp_id()}.wav"
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", vo_wav, "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(vo_raw_w)],
                check=True, timeout=180,
            )
            yc, _ = sf.read(str(vo_raw_w), dtype="float32")
        finally:
            vo_raw_w.unlink(missing_ok=True)
        if yc.ndim == 1: yc = np.column_stack([yc, yc])
        for tr in proj.get("transcript", []):
            if tr.get("cut"):
                a, b = max(0, int(float(tr["start"])*SR)), min(len(yc), int(float(tr["end"])*SR))
                if b > a:
                    fn = min(int(0.025*SR), (b-a)//4)
                    yc[a:b] = 0.0
                    if fn > 0 and a >= fn: yc[a-fn:a] *= np.linspace(1, 0, fn, dtype="float32")[:, None]
                    if fn > 0 and b+fn <= len(yc): yc[b:b+fn] *= np.linspace(0, 1, fn, dtype="float32")[:, None]
        vo_clips_cfg = proj.get("vo_clips")
        if isinstance(vo_clips_cfg, list):
            for vc in vo_clips_cfg:
                if vc.get("disabled"):
                    continue
                v_in = max(0.0, float(vc.get("in", 0.0) or 0.0))
                v_dur = max(0.0, float(vc.get("dur", 0.0) or 0.0))
                v_st = max(0.0, float(vc.get("tl_start", 0.0) or 0.0))
                if v_dur <= 0.01:
                    continue
                sa, sb = int(v_in * SR), min(len(yc), int((v_in + v_dur) * SR))
                if sb <= sa:
                    continue
                seg = yc[sa:sb].copy()
                g_db = float(vc.get("gain_db", 0.0) or 0.0)
                if abs(g_db) > 0.01:
                    seg *= float(10.0 ** (g_db / 20.0))
                fi_n = min(len(seg), max(0, int(float(vc.get("fade_in_s", 0.0) or 0.0) * SR)))
                fo_n = min(len(seg), max(0, int(float(vc.get("fade_out_s", 0.0) or 0.0) * SR)))
                if fi_n > 0:
                    seg[:fi_n] *= np.linspace(0, 1, fi_n, dtype="float32")[:, None]
                if fo_n > 0:
                    seg[-fo_n:] *= np.linspace(1, 0, fo_n, dtype="float32")[:, None]
                da, db = int(v_st * SR), min(total_samples, int(v_st * SR) + len(seg))
                if db > da:
                    vo_buf[da:db] += seg[:db - da]
        else:
            n = min(total_samples, len(yc))
            vo_buf[:n] = yc[:n]

    active_mask = np.sqrt(np.mean(vo_buf ** 2, axis=1)) > 0.01
    vo_rms = float(np.sqrt(np.mean(vo_buf[active_mask] ** 2) + 1e-12)) if np.any(active_mask) else 0.08

    mus_buf = np.zeros((total_samples, 2), dtype="float32")
    mus_cfg = tracks_cfg.get("music", {})
    for mc in music_clips:
        d = _read_audio_seg(_resolve(mc["src"], media_root, proj_dir), float(mc.get("in", 0)), float(mc.get("dur", 30)), tmp_dir, fx_item=mc)
        if d is None or not len(d): continue
        rms = float(np.sqrt(np.mean(d**2)+1e-12))
        gain = (vo_rms * _db(float(mus_cfg.get("gain_db", -22.0)) + float(mc.get("gain_db", 0.0)))) / max(rms, 1e-6)
        seg = np.clip(d * gain, -0.5, 0.5)
        fi, fo = min(int(float(mc.get("fade_in_s", 0.0))*SR), len(seg)//3), min(int(float(mc.get("fade_out_s", 0.0))*SR), len(seg)//3)
        if fi > 0: seg[:fi] *= np.linspace(0, 1, fi, dtype="float32")[:, None]
        if fo > 0: seg[-fo:] *= np.linspace(1, 0, fo, dtype="float32")[:, None]
        ds = int(float(mc.get("tl_start", 0))*SR); de = min(total_samples, ds+len(seg))
        if de > ds: mus_buf[ds:de] += seg[:de-ds]

    sfx_buf = np.zeros((total_samples, 2), dtype="float32")
    sfx_cfg = tracks_cfg.get("sfx", {})
    for sc in sfx_clips:
        d = _read_audio_seg(_resolve(sc["src"], media_root, proj_dir), float(sc.get("in", 0)), float(sc.get("dur", 5)), tmp_dir, fx_item=sc)
        if d is None or not len(d): continue
        g = _db(float(sfx_cfg.get("gain_db", -6.0)) + float(sc.get("gain_db", 0.0)))
        seg = np.clip(d * g, -0.85, 0.85)
        fi, fo = min(int(float(sc.get("fade_in_s", 0.0))*SR), len(seg)//3), min(int(float(sc.get("fade_out_s", 0.0))*SR), len(seg)//3)
        if fi > 0: seg[:fi] *= np.linspace(0, 1, fi, dtype="float32")[:, None]
        if fo > 0: seg[-fo:] *= np.linspace(1, 0, fo, dtype="float32")[:, None]
        ds = int(float(sc.get("tl_start", 0))*SR); de = min(total_samples, ds+len(seg))
        if de > ds: sfx_buf[ds:de] += seg[:de-ds]

    mix = np.zeros((total_samples, 2), dtype="float32")
    raw_vo = vo_buf.copy()
    for tid, buf, ag in [("vo", vo_buf, True), ("music", mus_buf, False), ("sfx", sfx_buf, False)]:
        if not track_on(tid): continue
        cfg = tracks_cfg.get(tid, {})
        b = _process_track_eq(buf, cfg.get("eq"), tmp_dir, tid)
        if ag: b *= _db(float(cfg.get("gain_db", 0.0)))
        if cfg.get("keyframes"): b *= (10.0 ** (_eval_envelope_db(cfg["keyframes"], t_axis) / 20.0))[:, None]
        if tid != "vo" and cfg.get("duck", {}).get("enabled"): b *= _compute_duck_env(raw_vo, cfg["duck"])[:, None]
        mix += _apply_pan(b, cfg.get("pan", 0.0))
    mix *= _db(float(proj.get("mixer", {}).get("master_gain_db", 0.0)))

    pre_w = tmp_dir / "premix_aud.wav"
    sf.write(str(pre_w), np.clip(mix, -1.0, 1.0), SR, subtype="PCM_16")
    base_out = _default_export_out(meta, proj_dir, proj_id, overrides=overrides)
    out_p = base_out.with_suffix(f".{fmt}")
    out_p.parent.mkdir(parents=True, exist_ok=True)
    log(65, f"Encoding {fmt.upper()}...")
    if fmt == "mp3":
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(pre_w), "-c:a", "libmp3lame", "-b:a", "320k", str(out_p)]
    else:
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(pre_w), "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", str(out_p)]
    subprocess.run(cmd, check=True, timeout=300)
    log(100, f"Done! {out_p.name} ({out_p.stat().st_size/(1024*1024):.1f} MB)")
    return str(out_p)


def export_capcut_draft(project_path, out_dir=None):
    """Export CoCut project to an unencrypted CapCut International draft_content.json bundle."""
    import time as _time, uuid
    proj = json.loads(pathlib.Path(project_path).read_text(encoding="utf-8"))
    meta = proj.get("meta", {})
    proj_id = proj.get("id") or pathlib.Path(project_path).resolve().parent.name
    proj_dir = pathlib.Path(project_path).resolve().parent
    media_root = meta.get("media_root", "")
    W, H = int(meta.get("width", 1920)), int(meta.get("height", 1080))
    fps = int(meta.get("fps", 60))
    us = lambda s: int(round(max(0.0, float(s)) * 1_000_000))
    vo_len = float(meta.get("vo_len_s", 0.0) or 0.0) if (meta.get("vo_wav") and pathlib.Path(meta["vo_wav"]).exists()) else 0.0
    max_shot_end = max((float(s["end"]) for s in proj.get("shots", []) if not s.get("disabled") and s.get("end") is not None), default=0.0)
    tot_s = max(vo_len + float(meta.get("outro_tail_s", 0.0) or 0.0), max_shot_end, 1.0)

    if out_dir:
        draft_dir = pathlib.Path(out_dir)
    else:
        draft_dir = _default_export_out(meta, proj_dir, proj_id).parent / f"{proj_id}_capcut_draft"
    draft_dir.mkdir(parents=True, exist_ok=True)

    materials = {"videos": [], "audios": [], "texts": [], "speeds": [], "stickers": [], "video_effects": [], "material_animations": [], "transitions": [], "canvases": []}
    tracks = []
    draft_mats = []

    def add_speed(spd=1.0):
        sid = str(uuid.uuid4()).upper()
        materials["speeds"].append({"id": sid, "type": "speed", "speed": float(spd), "curve_speed": None, "mode": 0})
        return sid

    # Main Video Track
    main_segs = []
    shots = [s for s in sorted(proj.get("shots", []), key=lambda x: float(x.get("at", 0.0))) if not s.get("disabled") and s.get("kind") != "adjustment"]
    for i, s in enumerate(shots):
        s_at = float(s.get("at", 0.0))
        if s.get("end") is not None and float(s["end"]) > s_at:
            end = float(s["end"])
        else:
            end = float(shots[i+1]["at"]) if i+1 < len(shots) else tot_s
        dur = max(0.05, end - s_at)
        src_abs = meta.get("raw_cam", "") if s.get("kind") == "cam" else _resolve(s.get("src", ""), media_root, proj_dir)
        mid = str(uuid.uuid4()).upper()
        mtype = "photo" if s.get("kind") == "photo" else "video"
        materials["videos"].append({"id": mid, "type": mtype, "path": str(src_abs), "material_name": pathlib.Path(str(src_abs)).name, "width": W, "height": H, "duration": us(dur if mtype == "photo" else max(dur, float(s.get("in", 0))+dur))})
        draft_mats.append({"id": mid, "file_Path": str(src_abs), "extra_info": pathlib.Path(str(src_abs)).name, "type": 0})
        spd = float(s.get("speed", 1.0))
        spid = add_speed(spd)
        main_segs.append({
            "id": str(uuid.uuid4()).upper(),
            "material_id": mid,
            "target_timerange": {"start": us(s_at), "duration": us(dur)},
            "source_timerange": {"start": us(s.get("in", 0.0)), "duration": us(dur * spd)},
            "speed": spd,
            "volume": 1.0 if (s.get("audio_bed") and not s.get("muted")) else 0.0,
            "visible": True,
            "clip": {"scale": {"x": float(s.get("zoom", 1.0)), "y": float(s.get("zoom", 1.0))}, "rotation": 0.0, "transform": {"x": 0.0, "y": 0.0}},
            "extra_material_refs": [spid],
            "common_keyframes": [],
        })
    tracks.append({"id": str(uuid.uuid4()).upper(), "type": "video", "segments": main_segs})

    # Text Track (UTF-16 code unit count!)
    tx_segs = []
    for tx in [x for x in proj.get("texts", []) if not x.get("disabled")]:
        txt_str = str(tx.get("text", ""))
        if tx.get("uppercase"):
            txt_str = txt_str.upper()
        u16_len = len(txt_str.encode("utf-16-le")) // 2
        content = json.dumps({"text": txt_str, "styles": [{"range": [0, u16_len], "fill": {"content": {"solid": {"color": [0.96, 0.96, 0.93]}}}, "size": float(tx.get("size", 46)) / 10.0}]}, ensure_ascii=False)
        tid = str(uuid.uuid4()).upper()
        materials["texts"].append({"id": tid, "type": "text", "content": content})
        tx_segs.append({
            "id": str(uuid.uuid4()).upper(),
            "material_id": tid,
            "target_timerange": {"start": us(tx.get("start", 0)), "duration": us(max(0.1, float(tx.get("end", 3)) - float(tx.get("start", 0))))},
            "source_timerange": None,
            "speed": 1.0,
            "volume": 0.0,
            "visible": True,
            "clip": {"scale": {"x": 1.0, "y": 1.0}, "rotation": 0.0, "transform": {"x": (float(tx.get("x_pct", 0.5))-0.5)*2.0, "y": (0.5-float(tx.get("y_pct", 0.85)))*2.0}},
            "extra_material_refs": [],
            "common_keyframes": [],
        })
    if tx_segs:
        tracks.append({"id": str(uuid.uuid4()).upper(), "type": "text", "segments": tx_segs})

    # Audio Tracks (VO + Music + SFX)
    aud_segs = []
    if meta.get("vo_wav") and pathlib.Path(meta["vo_wav"]).exists():
        aid = str(uuid.uuid4()).upper()
        materials["audios"].append({"id": aid, "type": "extract_music", "path": str(meta["vo_wav"]), "name": pathlib.Path(meta["vo_wav"]).name, "duration": us(vo_len)})
        aud_segs.append({"id": str(uuid.uuid4()).upper(), "material_id": aid, "target_timerange": {"start": 0, "duration": us(vo_len)}, "source_timerange": {"start": 0, "duration": us(vo_len)}, "speed": 1.0, "volume": 1.0, "visible": True, "extra_material_refs": [add_speed(1.0)], "common_keyframes": []})
    for key in ("music_clips", "sfx_clips"):
        for c in [x for x in proj.get(key, []) if not x.get("disabled")]:
            ap = _resolve(c["src"], media_root, proj_dir)
            aid = str(uuid.uuid4()).upper()
            materials["audios"].append({"id": aid, "type": "music", "path": str(ap), "name": pathlib.Path(ap).name, "duration": us(c.get("dur", 5.0))})
            aud_segs.append({"id": str(uuid.uuid4()).upper(), "material_id": aid, "target_timerange": {"start": us(c.get("tl_start", 0)), "duration": us(c.get("dur", 5.0))}, "source_timerange": {"start": us(c.get("in", 0)), "duration": us(c.get("dur", 5.0))}, "speed": 1.0, "volume": round(_db(c.get("gain_db", 0.0)), 3), "visible": True, "extra_material_refs": [add_speed(1.0)], "common_keyframes": []})
    if aud_segs:
        tracks.append({"id": str(uuid.uuid4()).upper(), "type": "audio", "segments": aud_segs})

    draft_id = str(uuid.uuid4()).upper()
    draft_content = {
        "id": draft_id,
        "name": meta.get("title", proj_id),
        "duration": us(tot_s),
        "fps": fps,
        "canvas_config": {"width": W, "height": H, "ratio": _aspect_ratio_str(W, H)},
        "platform": {"app_source": "cc", "app_version": "9.5.0"},
        "tracks": tracks,
        "materials": materials,
        "free_render_index_mode_on": False,
    }
    draft_meta = {
        "draft_id": draft_id,
        "draft_name": meta.get("title", proj_id),
        "tm_duration": us(tot_s),
        "tm_draft_create": int(_time.time() * 1_000_000),
        "tm_draft_modified": int(_time.time() * 1_000_000),
        "draft_materials": [{"type": 0, "value": draft_mats}],
    }
    dc_p = draft_dir / "draft_content.json"
    dm_p = draft_dir / "draft_meta_info.json"
    dc_p.write_text(json.dumps(draft_content, indent=2, ensure_ascii=False), encoding="utf-8")
    dm_p.write_text(json.dumps(draft_meta, indent=2, ensure_ascii=False), encoding="utf-8")
    return str(draft_dir)


if __name__ == "__main__":
    p = sys.argv[1] if len(sys.argv) > 1 else str(pathlib.Path(__file__).resolve().parent / "projects" / "video-05" / "project.json")
    export_project(p)

