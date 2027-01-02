"""Canonical project builder, multi-project manager, library scanner & waveform helpers."""
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import threading
import time

EDITOR_ROOT = pathlib.Path(__file__).resolve().parent
EJ_GAMING_ROOT = EDITOR_ROOT.parent.parent / "projects" / "ej-gaming"
EDIT_LIBRARY = EJ_GAMING_ROOT / "EDIT-LIBRARY"
PACK_SFX = EJ_GAMING_ROOT / "pack" / "assets" / "sfx"
PROJECTS_DIR = EDITOR_ROOT / "projects"
ARCHIVED_DIR = PROJECTS_DIR / "_archived"
CACHE_DIR = EDITOR_ROOT / "cache"
PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
CACHE_DIR.mkdir(parents=True, exist_ok=True)

DEFAULT_OUTRO = ""

ASPECT_PRESETS = {
    "16:9": (1920, 1080),
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
}


def _atomic_write_text(path, text):
    """Write UTF-8 text atomically in the target directory with fsync and Windows retry backoff."""
    dest = pathlib.Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_p = dest.with_name(f"{dest.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    with open(tmp_p, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    last_err = None
    for attempt in range(7):
        try:
            os.replace(tmp_p, dest)
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.03 * (2 ** attempt))
    try:
        tmp_p.unlink(missing_ok=True)
    except Exception:
        pass
    raise last_err


def _sanitize_project_id(proj_id):
    safe = re.sub(r"[^a-zA-Z0-9_-]", "-", str(proj_id or "").strip()).strip("-").lower()
    return safe


def _is_within(path, root):
    try:
        p_res = os.path.normcase(str(pathlib.Path(path).resolve()))
        r_res = os.path.normcase(str(pathlib.Path(root).resolve()))
        return os.path.commonpath([p_res, r_res]) == r_res
    except (ValueError, OSError):
        return False

def parse_srt(srt_path):
    if not srt_path:
        return []
    p = pathlib.Path(srt_path)
    if not p.exists():
        return []
    txt = p.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    blocks = [b.strip() for b in re.split(r"\n{2,}", txt) if b.strip()]
    def ts(s):
        h, m, r = s.strip().split(":")
        sec, ms = r.split(",")
        return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms) / 1000.0
    items = []
    for i, blk in enumerate(blocks):
        lines = blk.splitlines()
        if len(lines) < 3 or "-->" not in lines[1]:
            continue
        a, b = lines[1].split("-->")
        text = " ".join(x.strip() for x in lines[2:] if x.strip())
        items.append({"id": f"tr_{i:04d}", "start": round(ts(a), 3), "end": round(ts(b), 3), "text": text, "cut": False})
    return items

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".avi"}
PHOTO_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"}
_IGNORE_DIRS = {"__pycache__", ".git", "cache", "tmp", ".temp", "node_modules"}

def _pretty_group_label(group):
    if group in ("", "root"):
        return "Media"
    leaf = group.split("/")[-1]
    special = {"ost": "OST", "broll": "B-Roll", "sfx": "SFX", "vo": "VO", "real-images": "Photos"}
    if leaf.lower() in special:
        return special[leaf.lower()]
    return re.sub(r"[-_]+", " ", leaf).strip().title()

def scan_media_catalog(media_root):
    """Recursively scan ANY folder structure inside media_root by file extension."""
    root = pathlib.Path(media_root) if media_root else None
    catalog = []
    if not root or not root.exists():
        return catalog
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and d.lower() not in _IGNORE_DIRS)
        rel_dir = pathlib.Path(dirpath).relative_to(root).as_posix()
        group = "root" if rel_dir == "." else rel_dir.lower()
        group_label = _pretty_group_label(group)
        for fname in sorted(filenames):
            if fname.startswith("."):
                continue
            f = pathlib.Path(dirpath) / fname
            ext = f.suffix.lower()
            if ext in VIDEO_EXTS: kind = "video"
            elif ext in PHOTO_EXTS: kind = "photo"
            elif ext in AUDIO_EXTS: kind = "audio"
            else: continue
            rel_src = f.relative_to(root).as_posix()
            try:
                sz = f.stat().st_size
            except OSError:
                sz = 0
            catalog.append({"src": rel_src, "name": fname, "group": group, "group_label": group_label, "kind": kind, "size": sz})
    return catalog

def scan_library():
    """Scan EJ's EDIT-LIBRARY (MUSIC by mood, SFX, MEMES) + Kick Me! pack SFX."""
    lib = {"music": [], "sfx": [], "memes": []}
    # Music grouped by mood folder
    mus_root = EDIT_LIBRARY / "MUSIC"
    if mus_root.exists():
        for mood_dir in sorted(mus_root.iterdir()):
            if not mood_dir.is_dir():
                continue
            for f in sorted(mood_dir.iterdir()):
                if f.is_file() and f.suffix.lower() in (".mp3", ".m4a", ".wav", ".ogg", ".flac"):
                    lib["music"].append({"src": str(f), "name": f.stem, "mood": mood_dir.name, "kind": "music"})
    # SFX (EDIT-LIBRARY/SFX preserving real subfolders + pack/assets/sfx)
    seen = set()
    for sfx_root, grp in [(EDIT_LIBRARY / "SFX", "Library"), (PACK_SFX, "SFX Pack")]:
        if not sfx_root.exists():
            continue
        for f in sorted(sfx_root.rglob("*")):
            if f.is_file() and f.suffix.lower() in (".wav", ".mp3", ".m4a", ".ogg"):
                key = f.name.lower()
                if key in seen:
                    continue
                seen.add(key)
                rel_parts = f.parent.relative_to(sfx_root).parts
                real_grp = rel_parts[0] if rel_parts else grp
                lib["sfx"].append({"src": str(f), "name": f.stem, "group": real_grp, "kind": "sfx"})
    # Memes
    meme_root = EDIT_LIBRARY / "MEMES"
    if meme_root.exists():
        for f in sorted(meme_root.iterdir()):
            if f.is_file() and f.suffix.lower() in (".mp4", ".mov", ".webm"):
                lib["memes"].append({"src": str(f), "name": f.stem.replace("_", " "), "kind": "video"})
    return lib

def default_mixer_tracks():
    return {
        "vo": {"id": "vo", "label": "Voiceover", "gain_db": 0.0, "pan": 0.0, "mute": False, "solo": False, "eq": {"low_db": 0.0, "mid_db": 0.0, "high_db": 0.0}, "duck": {"enabled": False, "source": "vo", "amount_db": 0.0, "threshold_db": -34.0}, "keyframes": []},
        "game_bed": {"id": "game_bed", "label": "Game Audio", "gain_db": -28.0, "pan": 0.0, "mute": False, "solo": False, "eq": {"low_db": 0.0, "mid_db": 0.0, "high_db": -2.0}, "duck": {"enabled": False, "source": "vo", "amount_db": -6.0, "threshold_db": -34.0}, "keyframes": []},
        "cutins": {"id": "cutins", "label": "Cut-Ins", "gain_db": -2.5, "pan": 0.0, "mute": False, "solo": False, "eq": {"low_db": 0.0, "mid_db": 0.0, "high_db": 0.0}, "duck": {"enabled": False, "source": "vo", "amount_db": 0.0, "threshold_db": -34.0}, "keyframes": []},
        "music": {"id": "music", "label": "Music", "gain_db": -22.0, "pan": 0.0, "mute": False, "solo": False, "eq": {"low_db": 0.0, "mid_db": -3.0, "high_db": -2.0}, "duck": {"enabled": False, "source": "vo", "amount_db": -8.0, "threshold_db": -34.0}, "keyframes": []},
        "sfx": {"id": "sfx", "label": "SFX", "gain_db": -6.0, "pan": 0.0, "mute": False, "solo": False, "eq": {"low_db": 0.0, "mid_db": 0.0, "high_db": 0.0}, "duck": {"enabled": False, "source": "vo", "amount_db": 0.0, "threshold_db": -34.0}, "keyframes": []},
    }

def ensure_v2_fields(proj):
    """Backfill new V2 fields seamlessly on older project.json files."""
    proj.setdefault("markers", [])
    proj.setdefault("texts", [])
    proj.setdefault("graphics", [])
    proj.setdefault("compound_groups", [])
    proj.setdefault("locked_tracks", {})
    proj.setdefault("proposals", [])
    proj.setdefault("sfx_clips", [])
    proj.setdefault("music_clips", [])
    proj.setdefault("mixer", {"master_gain_db": 0.0, "tracks": default_mixer_tracks()})
    tracks = proj["mixer"].setdefault("tracks", {})
    for tid, dflt in default_mixer_tracks().items():
        tracks.setdefault(tid, dflt)
    return proj

def list_projects():
    out = []
    for d in sorted(PROJECTS_DIR.iterdir()):
        if not d.is_dir() or d.name.startswith("_"):
            continue
        p = d / "project.json"
        if p.exists():
            try:
                j = json.loads(p.read_text(encoding="utf-8"))
                meta = j.get("meta", {})
                out.append({
                    "id": d.name,
                    "title": meta.get("title", d.name),
                    "client": meta.get("client", ""),
                    "aspect_ratio": meta.get("aspect_ratio", ""),
                    "width": meta.get("width", 1920),
                    "height": meta.get("height", 1080),
                    "fps": meta.get("fps", 60),
                    "rev": j.get("rev", 1),
                    "path": str(p),
                })
            except Exception:
                pass
    return out


def _resolve_existing_project_dir(proj_id):
    pid = str(proj_id or "").strip()
    safe = _sanitize_project_id(pid)
    if not safe or safe != pid.lower() or safe.startswith("_"):
        return None
    # Allow exact case match on disk as long as it resolves inside PROJECTS_DIR
    cand = (PROJECTS_DIR / pid).resolve()
    if not _is_within(cand, PROJECTS_DIR) or cand == PROJECTS_DIR.resolve():
        return None
    if not cand.exists() or not (cand / "project.json").exists():
        return None
    return cand


def _resolve_dimensions(aspect_ratio="16:9", width=None, height=None):
    ar = str(aspect_ratio or "16:9").strip()
    dw, dh = ASPECT_PRESETS.get(ar, (1920, 1080))
    try:
        w = int(width) if width not in (None, "") else dw
    except (TypeError, ValueError):
        w = dw
    try:
        h = int(height) if height not in (None, "") else dh
    except (TypeError, ValueError):
        h = dh
    w = max(64, (w // 2) * 2)
    h = max(64, (h // 2) * 2)
    return ar, w, h


def create_project(
    proj_id,
    title,
    media_root="",
    raw_cam="",
    vo_wav="",
    srt_path="",
    client="",
    aspect_ratio="16:9",
    width=None,
    height=None,
    fps=60,
    no_vo=False,
):
    safe_id = _sanitize_project_id(proj_id) or f"video-{int(time.time())}"
    proj_dir = PROJECTS_DIR / safe_id
    proj_dir.mkdir(parents=True, exist_ok=True)
    proj_path = proj_dir / "project.json"

    ar, out_w, out_h = _resolve_dimensions(aspect_ratio, width, height)
    try:
        out_fps = max(1, min(240, int(fps or 60)))
    except (TypeError, ValueError):
        out_fps = 60

    eff_vo = "" if no_vo else (vo_wav or "")
    vo_len = 0.0
    if eff_vo and pathlib.Path(eff_vo).exists():
        try:
            vo_len = float(
                subprocess.check_output(
                    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", eff_vo],
                    text=True,
                    timeout=30,
                ).strip()
            )
        except Exception:
            vo_len = 0.0

    catalog = scan_media_catalog(media_root)
    shots = []
    if not no_vo and raw_cam:
        first_vid = next((c for c in catalog if c["kind"] == "video"), None)
        if first_vid:
            shots.append({
                "id": "shot_000",
                "at": 0.0,
                "kind": "video",
                "src": first_vid["src"],
                "in": 0.0,
                "speed": 1.0,
                "audio_bed": True,
                "transition": "none",
                "fade_in_s": 0.0,
                "fade_out_s": 0.0,
                "note": "",
            })
        else:
            shots.append({"id": "shot_000", "at": 0.0, "kind": "cam", "note": ""})

    export_out = str(PROJECTS_DIR / safe_id / "exports" / f"{safe_id}_FINAL.mp4")

    proj = {
        "schema": "cocut-v2",
        "rev": 1,
        "updated_by": "create",
        "updated_at": time.time(),
        "id": safe_id,
        "meta": {
            "title": title or safe_id,
            "client": str(client or "").strip(),
            "aspect_ratio": ar,
            "media_root": media_root or "",
            "raw_cam": raw_cam or "",
            "vo_wav": eff_vo,
            "pieces_json": "",
            "srt_path": srt_path or "",
            "vo_len_s": round(vo_len, 3),
            "outro_tail_s": 0.0,
            "width": out_w,
            "height": out_h,
            "fps": out_fps,
            "loudnorm_lufs": -14.0,
            "loudnorm_enabled": True,
            "export_out": export_out,
            "server_copy_dir": "",
        },
        "pip_style": {"x_pct": 0.749, "y_pct": 0.031, "w_pct": 0.233, "h_pct": 0.233, "border_px": 0, "border_color": "#f6f4ee", "crop": "1600:900:160:40"},
        "outro": {"enabled": False, "path": "", "tail_s": 0.0},
        "mixer": {"master_gain_db": 0.0, "tracks": default_mixer_tracks()},
        "music_clips": [],
        "sfx_clips": [],
        "texts": [],
        "markers": [],
        "shots": shots,
        "pip_windows": [],
        "inserts": [],
        "transcript": parse_srt(srt_path),
        "catalog": catalog,
    }
    _atomic_write_text(proj_path, json.dumps(proj, indent=2, ensure_ascii=False))
    return proj_path


def rename_project(pid, new_title):
    proj_dir = _resolve_existing_project_dir(pid)
    if not proj_dir:
        raise FileNotFoundError(f"Project not found: {pid}")
    title = str(new_title or "").strip()
    if not title:
        raise ValueError("New title cannot be empty")
    proj_path = proj_dir / "project.json"
    proj = ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
    proj.setdefault("meta", {})["title"] = title
    proj["rev"] = int(proj.get("rev", 1)) + 1
    proj["updated_by"] = "rename"
    proj["updated_at"] = time.time()
    _atomic_write_text(proj_path, json.dumps(proj, indent=2, ensure_ascii=False))
    return proj_path


def duplicate_project(pid, new_id, new_title=None):
    src_dir = _resolve_existing_project_dir(pid)
    if not src_dir:
        raise FileNotFoundError(f"Project not found: {pid}")
    safe_new = _sanitize_project_id(new_id)
    if not safe_new or safe_new.startswith("_"):
        raise ValueError(f"Invalid target project id: {new_id}")
    dst_dir = (PROJECTS_DIR / safe_new).resolve()
    if not _is_within(dst_dir, PROJECTS_DIR) or dst_dir.exists():
        raise FileExistsError(f"Target project already exists or invalid: {safe_new}")

    shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("exports", "*.tmp*"))
    proj_path = dst_dir / "project.json"
    proj = ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
    proj["id"] = safe_new
    proj["rev"] = 1
    proj["updated_by"] = "duplicate"
    proj["updated_at"] = time.time()
    meta = proj.setdefault("meta", {})
    if new_title and str(new_title).strip():
        meta["title"] = str(new_title).strip()
    else:
        meta["title"] = f"{meta.get('title', pid)} (Copy)"
    meta["export_out"] = str(PROJECTS_DIR / safe_new / "exports" / f"{safe_new}_FINAL.mp4")
    _atomic_write_text(proj_path, json.dumps(proj, indent=2, ensure_ascii=False))
    return proj_path


def delete_project(pid):
    """Safely archive a project into PROJECTS_DIR/_archived instead of permanently deleting it."""
    src_dir = _resolve_existing_project_dir(pid)
    if not src_dir:
        raise FileNotFoundError(f"Project not found: {pid}")
    ARCHIVED_DIR.mkdir(parents=True, exist_ok=True)
    dst_name = src_dir.name
    dst_dir = ARCHIVED_DIR / dst_name
    if dst_dir.exists():
        dst_dir = ARCHIVED_DIR / f"{dst_name}_{int(time.time())}"
    shutil.move(str(src_dir), str(dst_dir))
    return dst_dir


def bootstrap_video05(force=False):
    """Legacy no-op kept for backward compatibility; projects are created via the UI or API."""
    return None


def vo_waveform_cache_key(vo_wav_path, bins=2400):
    p = pathlib.Path(vo_wav_path)
    st = p.stat()
    return hashlib.md5(f"{p}|{st.st_mtime_ns}|{st.st_size}|{bins}".encode("utf-8")).hexdigest()[:14]


def clip_waveform_cache_key(abs_path, bins=180):
    p = pathlib.Path(abs_path)
    st = p.stat()
    return hashlib.md5(f"{p}|{st.st_mtime_ns}|{st.st_size}|{bins}".encode("utf-8")).hexdigest()[:14]


def load_vo_waveform(vo_wav_path, bins=2400):
    if not vo_wav_path or not pathlib.Path(vo_wav_path).exists():
        return {"duration": 0, "bins": 0, "peaks": []}
    key = vo_waveform_cache_key(vo_wav_path, bins=bins)
    cache_p = CACHE_DIR / f"wave_{key}.json"
    if cache_p.exists():
        return json.loads(cache_p.read_text(encoding="utf-8"))
    import numpy as np, soundfile as sf
    y, sr = sf.read(vo_wav_path, dtype="float32")
    y = np.mean(np.abs(y), axis=1) if y.ndim == 2 else np.abs(y)
    n = len(y); step = max(1, n // bins)
    peaks = [round(float(np.max(y[i*step:min(n,(i+1)*step)])), 3) if i*step < n else 0.0 for i in range(bins)]
    mx = max(peaks) or 1.0
    res = {"duration": round(n / sr, 3), "bins": len(peaks), "peaks": [round(v / mx, 3) for v in peaks]}
    _atomic_write_text(cache_p, json.dumps(res))
    return res


def load_clip_waveform(abs_path, bins=180):
    """Fast cached peak waveform for any music/SFX/video clip (via ffmpeg -> 4kHz mono PCM)."""
    p = pathlib.Path(abs_path)
    if not p.exists():
        return {"duration": 0, "peaks": []}
    key = clip_waveform_cache_key(p, bins=bins)
    cache_p = CACHE_DIR / f"cwave_{key}.json"
    if cache_p.exists():
        return json.loads(cache_p.read_text(encoding="utf-8"))
    import numpy as np
    tmp_w = CACHE_DIR / f"_cw_{key}_{os.getpid()}_{threading.get_ident()}.wav"
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(p), "-vn", "-ar", "4000", "-ac", "1", "-c:a", "pcm_s16le", str(tmp_w)],
            capture_output=True,
            timeout=60,
        )
        if not tmp_w.exists():
            return {"duration": 0, "peaks": []}
        import soundfile as sf
        y, sr = sf.read(str(tmp_w), dtype="float32")
    finally:
        tmp_w.unlink(missing_ok=True)
    y = np.abs(y)
    n = len(y)
    if n == 0:
        return {"duration": 0, "peaks": []}
    step = max(1, n // bins)
    peaks = [round(float(np.max(y[i*step:min(n,(i+1)*step)])), 3) if i*step < n else 0.0 for i in range(bins)]
    mx = max(peaks) or 1.0
    res = {"duration": round(n / sr, 3), "peaks": [round(v / mx, 3) for v in peaks]}
    _atomic_write_text(cache_p, json.dumps(res))
    return res


def measure_normalize_gain_db(audio_abs, target_rms_db=-20.0):
    """Measure clip active RMS and return recommended gain_db to match VO loudness."""
    import numpy as np, soundfile as sf
    tmp_w = CACHE_DIR / f"_norm_{int(time.time()*1000)}_{os.getpid()}_{threading.get_ident()}.wav"
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(audio_abs), "-vn", "-t", "180", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(tmp_w)],
            capture_output=True,
            timeout=60,
        )
        if not tmp_w.exists():
            return 0.0
        y, _ = sf.read(str(tmp_w), dtype="float32")
    finally:
        tmp_w.unlink(missing_ok=True)
    rms = float(np.sqrt(np.mean(y ** 2) + 1e-12))
    rms_db = 20.0 * np.log10(rms)
    return round(max(-24.0, min(18.0, target_rms_db - rms_db)), 1)

