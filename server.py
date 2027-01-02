"""CoCut (Shared Editor V2) server — zero deps beyond Python stdlib + numpy/soundfile/ffmpeg.

Endpoints:
- GET  /api/health              health + nvenc/ffmpeg/version info
- GET  /api/projects            list all projects + active id
- POST /api/projects/open       switch active project
- POST /api/projects/create     create new project (supports client, aspect_ratio, width/height, fps, no_vo)
- POST /api/projects/rename     rename project title
- POST /api/projects/duplicate  duplicate project safely
- POST /api/projects/delete     archive project safely into projects/_archived
- GET  /api/project             project.json (supports ?project_id=) + pieces + export status
- POST /api/project             atomic save + lock check + rolling backups (supports project_id)
- GET  /api/library             library scanner (MUSIC moods, SFX, MEMES) + SFX pack
- GET  /api/waveform            VO waveform peaks
- GET  /api/clip_wave?src=...   per-clip cached waveform peaks (Music / SFX / Game)
- POST /api/audio/normalize     auto-calculate gain_db to match VO loudness
- POST /api/upload_audio        safe validated binary upload (returns relative audio/... + abs_path)
- POST /api/upload_media        safe validated binary media upload
- POST /api/music/add_path      register local MP3/WAV/M4A path
- GET  /api/media               HTTP 206 Partial Content Range streaming
- GET  /api/thumb               cached thumbnail frame at any timestamp (wraps looped clips!)
- GET  /api/events              live SSE push (external project.json edits + export progress)
- POST /api/export              background NVENC/x264 export with overrides
"""
import base64
from email import policy as email_policy
from email.parser import BytesParser
import hashlib
import json
import math
import mimetypes
import os
import pathlib
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlparse

import brand_kits
import captions_ops
import exporter
import luts_ops
import media_ops
import projects
import render_queue

VERSION = "2.0.0"
HOST = "127.0.0.1"
PORT = 8787
EDITOR_ROOT = pathlib.Path(__file__).resolve().parent
WEB_DIR = EDITOR_ROOT / "web"
THUMB_DIR = EDITOR_ROOT / "cache" / "thumbs"
HIST_DIR = EDITOR_ROOT / "cache" / "history"
THUMB_DIR.mkdir(parents=True, exist_ok=True)
HIST_DIR.mkdir(parents=True, exist_ok=True)

MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GB
MAX_JSON_BYTES = 64 * 1024 * 1024          # 64 MB
UPLOAD_AUDIO_EXTS = set(projects.AUDIO_EXTS)
UPLOAD_MEDIA_EXTS = set(projects.VIDEO_EXTS) | set(projects.PHOTO_EXTS) | set(projects.AUDIO_EXTS)
BLOCKED_UPLOAD_EXTS = {".exe", ".py", ".pyw", ".html", ".htm", ".js", ".mjs", ".cjs", ".bat", ".cmd", ".ps1", ".sh", ".vbs", ".msi", ".dll", ".php", ".svg"}

try:
    luts_ops.ensure_builtin_luts()
except Exception as _lut_init_err:
    print(f"[WARN] Failed to ensure built-in LUTs: {_lut_init_err}", flush=True)


def _pick_initial_project():
    p = projects.bootstrap_video05(force=False)
    if p and pathlib.Path(p).exists():
        return pathlib.Path(p)
    existing = projects.list_projects()
    if existing:
        return pathlib.Path(existing[0]["path"])
    return None


_active_project_path = _pick_initial_project()
_subs_lock = threading.Lock()
_subs = []
_state_lock = threading.Lock()
_export_lock = threading.Lock()
_last_written_rev = 0
_last_mtime = 0.0
_export_status = {"running": False, "pct": 0.0, "msg": "Idle", "out": "", "error": ""}
_captions_lock = threading.Lock()
_captions_status = {"running": False, "pct": 0.0, "msg": "Idle", "segments": [], "error": ""}
_lib_cache = None
_drag_lock = {"owner": "", "expires_at": 0.0}


def _get_active_project_path():
    with _state_lock:
        return _active_project_path


def _set_active_project_path(new_path):
    global _active_project_path, _last_written_rev, _last_mtime
    with _state_lock:
        _active_project_path = pathlib.Path(new_path) if new_path else None
        _last_written_rev = 0
        try:
            _last_mtime = _active_project_path.stat().st_mtime if (_active_project_path and _active_project_path.exists()) else 0.0
        except OSError:
            _last_mtime = 0.0


def _atomic_write_json(path, obj):
    """Write formatted UTF-8 JSON atomically on Windows with fsync and 7-attempt backoff."""
    projects._atomic_write_text(path, json.dumps(obj, indent=2, ensure_ascii=False))


def _sanitize_upload_filename(raw_name, fallback="upload.bin"):
    base = os.path.basename(unquote(str(raw_name or "")).replace("\\", "/")).strip()
    base = re.sub(r"[^a-zA-Z0-9._ -]", "_", base).strip(" .")
    if not base:
        base = fallback
    return base


def _validate_upload_ext(filename, allowed_exts):
    ext = pathlib.Path(filename).suffix.lower()
    if not ext or ext in BLOCKED_UPLOAD_EXTS or ext not in allowed_exts:
        return False, ext
    return True, ext


def _unique_dest_path(directory, filename):
    directory = pathlib.Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    stem = pathlib.Path(filename).stem
    ext = pathlib.Path(filename).suffix
    cand = directory / filename
    if not cand.exists():
        return cand
    i = 1
    while True:
        cand = directory / f"{stem}_{i}{ext}"
        if not cand.exists():
            return cand
        i += 1


def _detect_pauses(audio_path, preset="home"):
    """Run FFmpeg silencedetect (-vn) and return non-destructive dead-air spans."""
    presets = {
        "studio": (-45.0, 0.5, 0.08),
        "home": (-32.0, 0.4, 0.10),
        "remote": (-28.0, 0.5, 0.15),
    }
    noise_db, min_d, pad_s = presets.get(preset, presets["home"])
    cmd = [
        "ffmpeg", "-hide_banner", "-nostats", "-vn",
        "-i", str(audio_path),
        "-af", f"highpass=f=120,silencedetect=noise={noise_db:.1f}dB:d={min_d:.2f}",
        "-f", "null", "-"
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    pauses = []
    cur_start = None
    for line in (r.stderr or "").splitlines():
        ms = re.search(r"silence_start:\s*([0-9.]+)", line)
        if ms:
            cur_start = float(ms.group(1))
            continue
        me = re.search(r"silence_end:\s*([0-9.]+)", line)
        if me and cur_start is not None:
            end_t = float(me.group(1))
            a = round(cur_start + pad_s, 2)
            b = round(end_t - pad_s, 2)
            if b - a >= 0.25:
                pauses.append({"start": a, "end": b, "dur": round(b - a, 2)})
            cur_start = None
    # Guard trailing unclosed silence_start
    if cur_start is not None:
        try:
            dur = float(
                subprocess.check_output(
                    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)],
                    text=True,
                    timeout=30,
                ).strip()
            )
            a = round(cur_start + pad_s, 2)
            b = round(dur - 0.05, 2)
            if b - a >= 0.25:
                pauses.append({"start": a, "end": b, "dur": round(b - a, 2)})
        except Exception:
            pass
    return pauses


def broadcast(event_name, payload):
    msg = f"event: {event_name}\ndata: {json.dumps(payload)}\n\n".encode("utf-8")
    with _subs_lock:
        dead = []
        for q in _subs:
            try:
                q.put_nowait(msg)
            except queue.Full:
                dead.append(q)
        for q in dead:
            if q in _subs:
                _subs.remove(q)


_QUALITY_CRF_MAP = {"draft": 26, "standard": 19, "high": 15}


def _run_queue_export_job(proj_path, progress_cb=None, overrides=None, cancel_event=None):
    """Adapter called by RenderQueue worker thread for each queued export job."""
    ov = dict(overrides or {})
    fmt = str(ov.get("format") or "mp4").strip().lower() or "mp4"
    audio_only = bool(ov.get("audio_only", False)) or fmt in ("mp3", "wav")
    eff_overrides = {}
    for k in ("width", "height", "fps", "codec", "crf", "format", "outro_enabled", "audio_only", "aspect_ratio"):
        if ov.get(k) is not None and ov.get(k) != "":
            eff_overrides[k] = ov[k]
    out_p = ov.get("export_out") or ov.get("out_path")
    if out_p:
        eff_overrides["export_out"] = str(out_p)
    elif ov.get("aspect_ratio") and not audio_only:
        ar_tag = re.sub(r"[^a-zA-Z0-9]+", "x", str(ov["aspect_ratio"])).strip("x")
        p_obj = pathlib.Path(proj_path)
        proj_id = p_obj.parent.name
        eff_overrides["export_out"] = str(p_obj.parent / "exports" / f"{proj_id}_{ar_tag}.mp4")

    def _cb(pct, msg=""):
        if cancel_event is not None and cancel_event.is_set():
            raise render_queue._JobCancelled()
        if progress_cb is not None:
            progress_cb(pct, msg)

    if audio_only:
        aud_fmt = fmt if fmt in ("mp3", "wav") else "mp3"
        return exporter.export_audio_only(proj_path, fmt=aud_fmt, progress_cb=_cb, overrides=eff_overrides)
    return exporter.export_project(proj_path, progress_cb=_cb, overrides=eff_overrides)


_render_queue = render_queue.RenderQueue(_run_queue_export_job, broadcast_fn=broadcast)


def _decode_b64_payload(raw_b64):
    s = str(raw_b64 or "").strip()
    if not s:
        return b""
    if "," in s and s.lower().startswith("data:"):
        s = s.split(",", 1)[1]
    return base64.b64decode(s, validate=False)


def _parse_multipart_form(content_type, raw_bytes):
    """Parse multipart/form-data via stdlib email.parser (no deprecated cgi module)."""
    fields = {}
    files = {}
    hdr = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1", errors="replace")
    msg = BytesParser(policy=email_policy.default).parsebytes(hdr + (raw_bytes or b""))
    if not msg.is_multipart():
        return fields, files
    for part in msg.iter_parts():
        name = part.get_param("name", header="Content-Disposition")
        if not name:
            continue
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if filename:
            files[name] = (filename, payload)
        else:
            charset = part.get_content_charset() or "utf-8"
            fields[name] = payload.decode(charset, errors="replace")
    return fields, files


def _adapt_incoming_kit(raw):
    """Accept either flat brand_kits.py dicts or nested pro_ui.js kit dicts."""
    if not isinstance(raw, dict):
        return raw
    if "colors" not in raw and "fonts" not in raw and "logo" not in raw:
        return raw
    out = dict(raw)
    colors = raw.get("colors") if isinstance(raw.get("colors"), dict) else {}
    fonts = raw.get("fonts") if isinstance(raw.get("fonts"), dict) else {}
    logo = raw.get("logo") if isinstance(raw.get("logo"), dict) else {}
    if colors:
        if colors.get("primary") and not out.get("primary"):
            out["primary"] = colors["primary"]
        if colors.get("secondary") and not out.get("secondary"):
            out["secondary"] = colors["secondary"]
        if colors.get("text") and not out.get("text"):
            out["text"] = colors["text"]
        if colors.get("accent") and not out.get("accent"):
            out["accent"] = colors["accent"]
    if fonts and not out.get("font"):
        out["font"] = fonts.get("body") or fonts.get("heading") or ""
    if logo:
        if logo.get("path") and not out.get("logo_src"):
            out["logo_src"] = logo["path"]
        wm = dict(out.get("watermark") or {}) if isinstance(out.get("watermark"), dict) else {}
        if logo.get("position") and "position" not in wm:
            wm["position"] = str(logo["position"]).replace("_", "-")
        if logo.get("opacity") is not None and "opacity" not in wm:
            wm["opacity"] = logo["opacity"]
        if logo.get("scale") is not None and "scale" not in wm:
            wm["scale"] = logo["scale"]
        if wm:
            out["watermark"] = wm
    return out


def _segments_to_texts(segments):
    """Convert parsed caption segments into CoCut texts[] entries."""
    out = []
    for i, seg in enumerate(segments or []):
        if not isinstance(seg, dict):
            continue
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        st = round(float(seg.get("start", 0.0) or 0.0), 3)
        en = round(max(st + 0.05, float(seg.get("end", st + 2.0) or (st + 2.0))), 3)
        out.append({
            "id": seg.get("id") or f"cap_{i:04d}",
            "start": st,
            "end": en,
            "text": text,
            "words": list(seg.get("words") or []),
            "x_pct": 0.5,
            "y_pct": 0.85,
            "size": 46,
            "color": "#f6f4ee",
            "bg_opacity": 0.52,
            "karaoke": True,
        })
    return out


def watch_project_loop():
    global _last_mtime
    init_p = _get_active_project_path()
    if init_p and init_p.exists():
        _last_mtime = init_p.stat().st_mtime
    web_mtimes = {}
    for fp in WEB_DIR.iterdir():
        if fp.is_file() and fp.suffix.lower() in (".css", ".js", ".html"):
            try: web_mtimes[fp.name] = fp.stat().st_mtime
            except OSError: pass
    pending_kind = None
    pending_at = 0.0
    while True:
        time.sleep(0.35)
        try:
            active_p = _get_active_project_path()
            if active_p and active_p.exists():
                mt = active_p.stat().st_mtime_ns
                with _state_lock:
                    same_path = (_active_project_path == active_p)
                    changed = same_path and (mt != _last_mtime)
                if changed:
                    data = json.loads(active_p.read_text(encoding="utf-8"))
                    with _state_lock:
                        _last_mtime = mt
                        skip = (data.get("rev") == _last_written_rev and data.get("updated_by") == "browser")
                    if not skip:
                        print(f"[SYNC] External update {active_p.parent.name} rev={data.get('rev')} by={data.get('updated_by')}", flush=True)
                        broadcast("project_updated", {"rev": data.get("rev", 0), "id": data.get("id", ""), "updated_by": data.get("updated_by", "external")})
        except Exception:
            pass
        # Hot-reload UI assets (.css without page refresh; .js/.html cleanly in place) with 1.2s debounce
        try:
            changed_css = False
            changed_code = False
            for fp in WEB_DIR.iterdir():
                if not fp.is_file(): continue
                ext = fp.suffix.lower()
                if ext not in (".css", ".js", ".html"): continue
                mt = fp.stat().st_mtime
                prev = web_mtimes.get(fp.name)
                if prev is not None and mt != prev:
                    if ext == ".css": changed_css = True
                    else: changed_code = True
                web_mtimes[fp.name] = mt
            now_t = time.monotonic()
            if changed_code:
                pending_kind = "full"
                pending_at = now_t + 2.0
            elif changed_css and pending_kind != "full":
                pending_kind = "css"
                pending_at = now_t + 0.7
            if pending_kind and now_t >= pending_at:
                kind = pending_kind
                pending_kind = None
                if kind == "full":
                    print("[HOT] UI code changed -> broadcasting full reload", flush=True)
                    broadcast("ui_reload", {"kind": "full", "ts": int(time.time() * 1000)})
                else:
                    print("[HOT] CSS changed -> broadcasting live swap", flush=True)
                    broadcast("ui_reload", {"kind": "css", "ts": int(time.time() * 1000)})
        except Exception:
            pass


def _is_within(path, root):
    """Return True if path resolves strictly within root (Windows case-insensitive)."""
    try:
        p_res = os.path.normcase(str(pathlib.Path(path).resolve()))
        r_res = os.path.normcase(str(pathlib.Path(root).resolve()))
        return os.path.commonpath([p_res, r_res]) == r_res
    except (ValueError, OSError):
        return False


def _resolve_project_path(project_id=None):
    """Resolve a project.json path safely from project_id, defaulting to active project."""
    pid = str(project_id or "").strip()
    if not pid:
        return _get_active_project_path()
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "", pid)
    if not safe_id or safe_id != pid or safe_id.startswith("_"):
        return None
    cand = (projects.PROJECTS_DIR / safe_id / "project.json").resolve()
    if not _is_within(cand, projects.PROJECTS_DIR) or not cand.exists():
        return None
    return cand


def _outro_src_of(proj):
    o = proj.get("outro") or {}
    return str(o.get("src") or o.get("path") or "").strip()


PINNED_FOLDERS_FILE = pathlib.Path(__file__).resolve().parent / "pinned_folders.json"

def _load_pinned_folders():
    if not PINNED_FOLDERS_FILE.exists():
        return []
    try:
        data = json.loads(PINNED_FOLDERS_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []

def _save_pinned_folders(folders):
    projects._atomic_write_text(PINNED_FOLDERS_FILE, json.dumps(folders, indent=2, ensure_ascii=False))

def _scan_pinned_folder(entry):
    fp = pathlib.Path(entry.get("path", ""))
    exists = fp.exists() and fp.is_dir()
    items = []
    if exists:
        raw_items = projects.scan_media_catalog(str(fp))
        for it in raw_items:
            abs_p = str((fp / it["src"].replace("/", os.sep)).resolve())
            items.append({**it, "src": abs_p, "rel": it["src"], "pinned_id": entry.get("id", "")})
    return {
        "id": entry.get("id", ""),
        "label": entry.get("label", fp.name or "Folder"),
        "path": str(fp),
        "exists": exists,
        "count": len(items),
        "items": items,
    }

def _allowed_roots(proj, proj_dir=None):
    meta = proj.get("meta", {})
    outro_raw = _outro_src_of(proj)
    roots = [
        projects.PROJECTS_DIR,
        projects.EDIT_LIBRARY if projects.EDIT_LIBRARY.exists() else None,
        projects.PACK_SFX if projects.PACK_SFX.exists() else None,
        proj_dir,
        pathlib.Path(meta["media_root"]) if meta.get("media_root") else None,
        pathlib.Path(meta["raw_cam"]).parent if meta.get("raw_cam") else None,
        pathlib.Path(meta["vo_wav"]).parent if meta.get("vo_wav") else None,
        pathlib.Path(outro_raw).parent if outro_raw else None,
    ]
    for pf in _load_pinned_folders():
        try:
            p = pathlib.Path(pf.get("path", ""))
            if p.exists():
                roots.append(p)
        except Exception:
            pass
    return [r for r in roots if r and str(r)]


_PROJ_LOCAL_PREFIXES = ("cache/freeze/", "freeze/", "cutouts/", "cache/cutout/", "audio/", "imports/")


def _resolve_src_for_project(src, proj, proj_dir, kind=""):
    """Resolve a media src/kind safely inside project dir or allowed roots."""
    meta = proj.get("meta", {})
    if kind == "vo":
        p = pathlib.Path(meta["vo_wav"]) if meta.get("vo_wav") else None
        return p if (p and p.exists()) else None
    if kind in ("raw_cam", "cam"):
        p = pathlib.Path(meta["raw_cam"]) if meta.get("raw_cam") else None
        return p if (p and p.exists()) else None
    if kind == "outro":
        raw_o = _outro_src_of(proj)
        return pathlib.Path(raw_o) if raw_o else None

    src = unquote(str(src or "")).strip()
    if not src:
        return None
    if src == "__vo__":
        return pathlib.Path(meta["vo_wav"]) if meta.get("vo_wav") else None
    if src == "raw_cam":
        return pathlib.Path(meta["raw_cam"]) if meta.get("raw_cam") else None

    p = pathlib.Path(src)
    if p.is_absolute():
        if any(_is_within(p, a) for a in _allowed_roots(proj, proj_dir)):
            return p.resolve()
        return None

    rel_norm = src.replace("\\", "/").lstrip("/")
    rel_parts = rel_norm.split("/")
    if ".." in rel_parts:
        return None
    for prefix in _PROJ_LOCAL_PREFIXES:
        if rel_norm.startswith(prefix):
            sub_root = proj_dir / prefix.rstrip("/").replace("/", os.sep)
            cand = (proj_dir / rel_norm.replace("/", os.sep)).resolve()
            if _is_within(cand, sub_root):
                return cand
            return None

    if meta.get("media_root"):
        mroot = pathlib.Path(meta["media_root"])
        cand = (mroot / rel_norm.replace("/", os.sep)).resolve()
        if _is_within(cand, mroot):
            return cand
    return None


def resolve_media_path(query):
    proj_id = query.get("project_id", [""])[0]
    proj_path = _resolve_project_path(proj_id)
    if not proj_path or not proj_path.exists():
        return None
    proj = json.loads(proj_path.read_text(encoding="utf-8"))
    kind = query.get("kind", [""])[0]
    src = query.get("src", [""])[0]
    return _resolve_src_for_project(src, proj, proj_path.parent, kind=kind)


_LOCK_CHECKS = [
    ("main", "shots"),
    ("ov_cam", "pip_windows"),
    ("ov_text", "texts"),
    ("ov_clips", "inserts"),
    ("aud_1", "music_clips"),
    ("aud_2", "sfx_clips"),
]


def _save_project(proj, updated_by="browser", base_rev=None, project_path=None, enforce_locks=False):
    """Atomically read, validate drag/track locks & base_rev, backup, and persist project.json.

    Returns (status_code, payload_dict).
    """
    global _last_written_rev, _last_mtime
    with _state_lock:
        target_p = pathlib.Path(project_path) if project_path else _active_project_path
        if not target_p:
            return 404, {"ok": False, "error": "No active project"}
        if enforce_locks and updated_by != "browser" and _drag_lock["expires_at"] > time.time():
            return 423, {"ok": False, "error": "Human drag in progress — retry after pointerup"}
        cur = json.loads(target_p.read_text(encoding="utf-8")) if target_p.exists() else {}
        if enforce_locks and updated_by != "browser" and cur:
            lt = cur.get("locked_tracks") or {}
            for tid, arr_key in _LOCK_CHECKS:
                if lt.get(tid) in ("ai", "full") and json.dumps(cur.get(arr_key, []), sort_keys=True) != json.dumps(proj.get(arr_key, []), sort_keys=True):
                    return 423, {"ok": False, "error": f"Track '{tid}' is {lt.get(tid)}-locked — AI write blocked"}
        cur_rev = int(cur.get("rev", 1))
        if base_rev is not None and int(base_rev) != cur_rev:
            return 409, {"ok": False, "error": "Conflict", "current_rev": cur_rev, "project": cur}
        new_rev = cur_rev + 1
        proj["rev"] = new_rev
        proj["updated_by"] = updated_by
        proj["updated_at"] = time.time()
        if cur:
            bak = HIST_DIR / f"{target_p.parent.name}_rev_{cur_rev % 25:02d}.json"
            projects._atomic_write_text(bak, json.dumps(cur))
        _atomic_write_json(target_p, proj)
        if _active_project_path and target_p.resolve() == _active_project_path.resolve():
            _last_written_rev = new_rev
            _last_mtime = target_p.stat().st_mtime
        return 200, {"ok": True, "rev": new_rev}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if any(x in fmt for x in ("/api/events", "/api/thumb", "/api/media", "/api/clip_wave")):
            return
        super().log_message(fmt, *args)

    def send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_range_file(self, path, content_type=None):
        if not path or not path.exists() or not path.is_file():
            self.send_error(404, "File not found")
            return
        fsize = path.stat().st_size
        if not content_type:
            content_type = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                start = int(m.group(1)) if m.group(1) else 0
                end = min(int(m.group(2)) if m.group(2) else fsize - 1, fsize - 1)
                if start >= fsize or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{fsize}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                length = end - start + 1
                self.send_response(206)
                self.send_header("Content-Type", content_type)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {start}-{end}/{fsize}")
                self.send_header("Content-Length", str(length))
                self.end_headers()
                try:
                    with open(path, "rb") as f:
                        f.seek(start)
                        rem = length
                        while rem > 0:
                            chunk = f.read(min(131072, rem))
                            if not chunk: break
                            self.wfile.write(chunk)
                            rem -= len(chunk)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
                return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(fsize))
        self.end_headers()
        try:
            with open(path, "rb") as f:
                while True:
                    chunk = f.read(131072)
                    if not chunk: break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            active_p = _get_active_project_path()
            self.send_json(200, {
                "ok": True,
                "nvenc": exporter.has_nvenc(),
                "active_project": active_p.parent.name if active_p else "",
                "ffmpeg": shutil.which("ffmpeg") is not None,
                "version": VERSION,
            })
            return

        if path == "/api/projects":
            active_p = _get_active_project_path()
            self.send_json(200, {"active": active_p.parent.name if active_p else "", "projects": projects.list_projects()})
            return

        if path == "/api/project":
            proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
            if not proj_path or not proj_path.exists():
                self.send_json(404, {"ok": False, "error": "Project not found"})
                return
            proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
            pieces_p = pathlib.Path(proj["meta"]["pieces_json"]) if proj["meta"].get("pieces_json") else None
            pieces = json.loads(pieces_p.read_text(encoding="utf-8")) if (pieces_p and pieces_p.exists()) else []
            with _export_lock:
                exp_snap = dict(_export_status)
            self.send_json(200, {"project": proj, "pieces": pieces, "export": exp_snap})
            return

        if path == "/api/openverse/search":
            import sfx_align
            q = (qs.get("q", [""])[0] or "").strip()
            try:
                limit = int(qs.get("limit", ["12"])[0])
            except Exception:
                limit = 12
            cc0 = qs.get("cc0", ["0"])[0] in ("1", "true", "yes")
            res = sfx_align.search_openverse(q, limit=limit, cc0_only=cc0)
            self.send_json(200 if res.get("ok") else 502, res)
            return

        if path == "/api/library":
            global _lib_cache
            if _lib_cache is None or qs.get("refresh", ["0"])[0] == "1":
                _lib_cache = projects.scan_library()
            self.send_json(200, _lib_cache)
            return

        if path == "/api/waveform":
            proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
            if not proj_path or not proj_path.exists():
                self.send_json(200, {"duration": 0, "bins": 0, "peaks": []})
                return
            proj = json.loads(proj_path.read_text(encoding="utf-8"))
            vo_wav = proj.get("meta", {}).get("vo_wav", "")
            try:
                bins = max(64, min(16000, int(qs.get("bins", ["2400"])[0])))
            except (TypeError, ValueError):
                bins = 2400
            force = qs.get("force", ["0"])[0] == "1"
            if force and vo_wav and pathlib.Path(vo_wav).exists():
                key = projects.vo_waveform_cache_key(vo_wav, bins=bins)
                (projects.CACHE_DIR / f"wave_{key}.json").unlink(missing_ok=True)
            self.send_json(200, projects.load_vo_waveform(vo_wav, bins=bins))
            return

        if path == "/api/clip_wave":
            target = resolve_media_path(qs)
            try:
                bins = max(32, min(4000, int(qs.get("bins", ["160"])[0])))
            except (TypeError, ValueError):
                bins = 160
            force = qs.get("force", ["0"])[0] == "1"
            if not target or not target.exists():
                self.send_json(200, {"duration": 0, "peaks": []})
                return
            if force:
                key = projects.clip_waveform_cache_key(target, bins=bins)
                (projects.CACHE_DIR / f"cwave_{key}.json").unlink(missing_ok=True)
            self.send_json(200, projects.load_clip_waveform(str(target), bins=bins))
            return

        if path == "/api/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            q = queue.Queue(maxsize=64)
            with _subs_lock:
                _subs.append(q)
            try:
                self.wfile.write(b"event: hello\ndata: {\"ok\":true}\n\n")
                self.wfile.flush()
                while True:
                    try:
                        msg = q.get(timeout=15)
                        self.wfile.write(msg)
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            finally:
                with _subs_lock:
                    if q in _subs:
                        _subs.remove(q)
            return

        if path == "/api/media":
            target = resolve_media_path(qs)
            use_proxy = qs.get("proxy", ["0"])[0] == "1"
            if use_proxy and target and target.exists() and target.suffix.lower() in projects.VIDEO_EXTS:
                pkey = hashlib.md5(str(target).encode("utf-8")).hexdigest()[:16]
                pp = EDITOR_ROOT / "cache" / "proxies" / f"{pkey}.mp4"
                if pp.exists() and pp.stat().st_size > 10000:
                    self.serve_range_file(pp, content_type="video/mp4")
                    return
            self.serve_range_file(target)
            return

        if path == "/api/thumb":
            target = resolve_media_path(qs)
            if not target or not target.exists():
                self.send_error(404, "Media not found")
                return
            try:
                t_s = float(qs.get("t", ["0"])[0])
                if not math.isfinite(t_s) or t_s < 0.0:
                    t_s = 0.0
            except (TypeError, ValueError):
                self.send_error(400, "Invalid t parameter")
                return
            try:
                w = max(32, min(1280, int(qs.get("w", ["160"])[0])))
            except (TypeError, ValueError):
                self.send_error(400, "Invalid w parameter")
                return
            wrap = qs.get("wrap", ["1"])[0] != "0"
            is_img = target.suffix.lower() in projects.PHOTO_EXTS
            try:
                st = target.stat()
                mt_ns, sz = st.st_mtime_ns, st.st_size
            except OSError:
                self.send_error(404, "Media unreadable")
                return
            if not is_img:
                dur = exporter.probe_media_duration(target)
                if dur > 0.1 and t_s >= dur:
                    t_s = (t_s % dur) if wrap else max(0.0, dur - 0.05)
            key = hashlib.md5(f"{target}|{mt_ns}|{sz}|{t_s:.2f}|{w}".encode("utf-8")).hexdigest()[:16]
            tp = THUMB_DIR / f"{key}.jpg"
            if not tp.exists() or tp.stat().st_size == 0:
                tmp_tp = THUMB_DIR / f"{key}.tmp.{os.getpid()}.{threading.get_ident()}.jpg"
                cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
                if not is_img:
                    cmd += ["-ss", f"{max(0.0, t_s):.2f}"]
                cmd += ["-i", str(target), "-frames:v", "1", "-vf", f"scale={w}:-1:force_original_aspect_ratio=decrease,format=yuvj420p", "-q:v", "6", str(tmp_tp)]
                try:
                    r = subprocess.run(cmd, capture_output=True, timeout=20)
                    if r.returncode == 0 and tmp_tp.exists() and tmp_tp.stat().st_size > 0:
                        os.replace(tmp_tp, tp)
                    else:
                        tmp_tp.unlink(missing_ok=True)
                        # Fallback to frame 0 if seek missed near end of clip
                        if not is_img and t_s > 0.05:
                            cmd0 = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(target), "-frames:v", "1", "-vf", f"scale={w}:-1:force_original_aspect_ratio=decrease,format=yuvj420p", "-q:v", "6", str(tmp_tp)]
                            r0 = subprocess.run(cmd0, capture_output=True, timeout=20)
                            if r0.returncode == 0 and tmp_tp.exists() and tmp_tp.stat().st_size > 0:
                                os.replace(tmp_tp, tp)
                            else:
                                tmp_tp.unlink(missing_ok=True)
                except subprocess.TimeoutExpired:
                    tmp_tp.unlink(missing_ok=True)
                    self.send_error(504, "Thumbnail generation timed out")
                    return
                except Exception:
                    tmp_tp.unlink(missing_ok=True)
            self.serve_range_file(tp, content_type="image/jpeg")
            return

        if path == "/api/lock":
            now = time.time()
            with _state_lock:
                active = _drag_lock["expires_at"] > now
                owner = _drag_lock["owner"] if active else ""
                exp_in = round(max(0.0, _drag_lock["expires_at"] - now), 2)
            self.send_json(200, {"locked": active, "owner": owner, "expires_in": exp_in})
            return

        if path == "/api/export/status":
            with _export_lock:
                exp_snap = dict(_export_status)
            self.send_json(200, exp_snap)
            return

        if path == "/api/export/locations":
            proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
            home = pathlib.Path.home()
            locs = []
            for label, cand in [
                ("Videos", home / "Videos"),
                ("Desktop", home / "Desktop"),
                ("Downloads", home / "Downloads"),
            ]:
                if cand.exists():
                    locs.append({"label": label, "dir": str(cand)})
            if proj_path and proj_path.parent.exists():
                proj_exp = proj_path.parent / "exports"
                locs.append({"label": "Project", "dir": str(proj_exp)})
            self.send_json(200, {"ok": True, "locations": locs, "sep": os.sep})
            return

        if path == "/api/captions/status":
            st = dict(captions_ops.get_status())
            eng = st.get("engines") or {}
            st["whisper"] = bool(eng.get("faster_whisper") or eng.get("openai_whisper"))
            st["aligner"] = bool(eng.get("energy_align", True))
            self.send_json(200, st)
            return

        if path == "/api/captions/export_srt":
            try:
                proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                source = str(qs.get("source", ["texts"])[0] or "texts").strip().lower()
                if source not in ("texts", "transcript"):
                    source = "texts"
                items = proj.get(source) or []
                if not items and source == "texts":
                    items = proj.get("transcript") or []
                srt_text = captions_ops.format_srt(items)
                pid = proj.get("id") or proj_path.parent.name
                self.send_json(200, {"ok": True, "srt": srt_text, "filename": f"{pid}.srt"})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/luts":
            try:
                self.send_json(200, {"ok": True, "luts": luts_ops.list_luts()})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        m_lut = re.match(r"^/api/luts/([^/]+)/data$", path)
        if m_lut:
            lut_id = unquote(m_lut.group(1))
            lut_p = luts_ops.get_lut_path(lut_id)
            if not lut_p:
                self.send_json(404, {"ok": False, "error": "LUT not found"})
                return
            try:
                self.send_json(200, luts_ops.parse_cube_lut(lut_p))
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/brand_kits":
            try:
                self.send_json(200, {"ok": True, "kits": brand_kits.list_kits()})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        if path == "/api/pinned_folders":
            try:
                scan = qs.get("scan", ["1"])[0] != "0"
                raw_list = _load_pinned_folders()
                folders = [_scan_pinned_folder(e) if scan else e for e in raw_list]
                self.send_json(200, {"ok": True, "folders": folders})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        m_asset = re.match(r"^/api/brand_assets/([^/]+)$", path)
        if m_asset:
            fname = unquote(m_asset.group(1))
            asset_p = brand_kits.resolve_asset(fname)
            if not asset_p or not asset_p.exists() or not asset_p.is_file():
                self.send_error(404, "Asset not found")
                return
            ct = mimetypes.guess_type(str(asset_p))[0] or "application/octet-stream"
            data = asset_p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", ct)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return

        if path in ("/api/queue", "/api/export/queue"):
            self.send_json(200, {"ok": True, "jobs": _render_queue.snapshot()})
            return

        rel = "index.html" if path == "/" else path.lstrip("/")
        fp = (WEB_DIR / rel).resolve()
        if not _is_within(fp, WEB_DIR) or not fp.exists() or not fp.is_file():
            self.send_error(404, "Not found")
            return
        ct = mimetypes.guess_type(str(fp))[0] or "application/octet-stream"
        data = fp.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ct)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


    def _stream_upload_to_file(self, dest_dir, raw_filename, allowed_exts, length, fallback):
        fname = _sanitize_upload_filename(raw_filename, fallback=fallback)
        ok, ext = _validate_upload_ext(fname, allowed_exts)
        if not ok:
            # Drain small bodies cleanly isn't required on reject with Connection: close
            return None, 400, f"Disallowed file extension: {ext or '(none)'}"
        if length < 0:
            return None, 400, "Invalid Content-Length"
        if length > MAX_UPLOAD_BYTES:
            return None, 413, f"Upload exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MB limit"
        dest_dir = pathlib.Path(dest_dir)
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = _unique_dest_path(dest_dir, fname)
        tmp_p = dest.with_name(f"{dest.name}.tmp.{os.getpid()}.{threading.get_ident()}")
        written = 0
        try:
            with open(tmp_p, "wb") as f:
                rem = length
                while rem > 0:
                    chunk = self.rfile.read(min(1024 * 1024, rem))
                    if not chunk:
                        break
                    f.write(chunk)
                    rem -= len(chunk)
                    written += len(chunk)
                f.flush()
                os.fsync(f.fileno())
            if written != length:
                tmp_p.unlink(missing_ok=True)
                return None, 400, "Incomplete upload"
            os.replace(tmp_p, dest)
            return dest, 200, ""
        except Exception as exc:
            tmp_p.unlink(missing_ok=True)
            return None, 400, str(exc)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        raw_cl = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_cl)
        except (TypeError, ValueError):
            self.send_json(400, {"ok": False, "error": "Invalid Content-Length header"})
            return
        if length < 0:
            self.send_json(400, {"ok": False, "error": "Negative Content-Length"})
            return

        if path == "/api/upload_audio":
            try:
                proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
                if not proj_path:
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                aud_dir = proj_path.parent / "audio"
                dest, code, err = self._stream_upload_to_file(
                    aud_dir, qs.get("filename", ["audio.mp3"])[0], UPLOAD_AUDIO_EXTS, length, "audio.mp3"
                )
                if code != 200:
                    self.send_json(code, {"ok": False, "error": err})
                    return
                dur = float(
                    subprocess.check_output(
                        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(dest)],
                        text=True,
                        timeout=30,
                    ).strip()
                )
                rel_src = f"audio/{dest.name}"
                self.send_json(200, {"ok": True, "src": rel_src, "abs_path": str(dest), "name": dest.name, "duration": round(dur, 2)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/upload_media":
            try:
                proj_path = _resolve_project_path(qs.get("project_id", [""])[0])
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                mroot = pathlib.Path(proj["meta"]["media_root"]) if proj.get("meta", {}).get("media_root") else None
                imp_dir = (mroot / "imports") if (mroot and mroot.exists()) else (proj_path.parent / "imports")
                dest, code, err = self._stream_upload_to_file(
                    imp_dir, qs.get("filename", ["clip.mp4"])[0], UPLOAD_MEDIA_EXTS, length, "clip.mp4"
                )
                if code != 200:
                    self.send_json(code, {"ok": False, "error": err})
                    return
                ext = dest.suffix.lower()
                kind = "video" if ext in projects.VIDEO_EXTS else ("photo" if ext in projects.PHOTO_EXTS else "audio")
                rel_src = dest.relative_to(mroot).as_posix() if (mroot and mroot.exists() and _is_within(dest, mroot)) else f"imports/{dest.name}"
                proj["catalog"] = projects.scan_media_catalog(proj.get("meta", {}).get("media_root", ""))
                if not any(c["src"] == rel_src for c in proj["catalog"]):
                    proj["catalog"].append({"src": rel_src, "name": dest.name, "group": "imports", "group_label": "Imports", "kind": kind, "size": dest.stat().st_size})
                _save_project(proj, "browser", project_path=proj_path)
                self.send_json(200, {"ok": True, "item": {"src": rel_src, "name": dest.name, "group": "imports", "group_label": "Imports", "kind": kind}, "catalog": proj["catalog"]})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if length > MAX_JSON_BYTES:
            self.send_json(413, {"ok": False, "error": "Request body too large"})
            return
        raw = self.rfile.read(length) if length > 0 else b""

        if path == "/api/lock":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                action = body.get("action", "acquire")
                with _state_lock:
                    if action == "release":
                        _drag_lock.update({"owner": "", "expires_at": 0.0})
                    else:
                        ttl = min(10.0, max(0.5, float(body.get("ttl_s", 3.0))))
                        _drag_lock.update({"owner": str(body.get("owner", "human")), "expires_at": time.time() + ttl})
                    locked = _drag_lock["expires_at"] > time.time()
                self.send_json(200, {"ok": True, "locked": locked})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/project":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                proj = body.get("project", body)
                base_rev = body.get("base_rev", None)
                updated_by = body.get("updated_by") or "external"
                pid = body.get("project_id") or qs.get("project_id", [""])[0]
                proj_path = _resolve_project_path(pid)
                if not proj_path:
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                code, payload = _save_project(proj, updated_by, base_rev=base_rev, project_path=proj_path, enforce_locks=True)
                active_p = _get_active_project_path()
                is_active = bool(active_p and proj_path.resolve() == active_p.resolve())
                if code == 200 and updated_by != "browser" and is_active:
                    new_rev = payload["rev"]
                    print(f"[SYNC] API update {proj_path.parent.name} rev={new_rev} by={updated_by}", flush=True)
                    broadcast("project_updated", {"rev": new_rev, "id": proj.get("id", proj_path.parent.name), "updated_by": updated_by})
                self.send_json(code, payload)
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/checkpoints":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                action = body.get("action", "create")
                cp_dir = EDITOR_ROOT / "cache" / "checkpoints" / proj_path.parent.name
                cp_dir.mkdir(parents=True, exist_ok=True)
                if action == "list":
                    items = []
                    for f in sorted(cp_dir.glob("*.json"), reverse=True):
                        try:
                            d = json.loads(f.read_text(encoding="utf-8"))
                            items.append({"id": f.stem, "label": d.get("_cp_label", f.stem), "ts": d.get("_cp_ts", 0), "rev": d.get("rev", 1)})
                        except Exception:
                            pass
                    self.send_json(200, {"ok": True, "checkpoints": items})
                    return
                if action == "restore":
                    cid = re.sub(r"[^a-zA-Z0-9_-]", "", str(body.get("id", "")))
                    fp = cp_dir / f"{cid}.json"
                    if not fp.exists():
                        self.send_json(404, {"ok": False, "error": "Checkpoint not found"})
                        return
                    snap = json.loads(fp.read_text(encoding="utf-8"))
                    snap.pop("_cp_label", None); snap.pop("_cp_ts", None)
                    code, payload = _save_project(snap, "browser", project_path=proj_path)
                    if code != 200:
                        self.send_json(code, payload)
                        return
                    new_rev = payload["rev"]
                    broadcast("project_updated", {"rev": new_rev, "id": snap.get("id", proj_path.parent.name), "updated_by": "checkpoint"})
                    self.send_json(200, {"ok": True, "rev": new_rev, "project": snap})
                    return
                label = str(body.get("label", "")).strip() or "Checkpoint"
                cur = json.loads(proj_path.read_text(encoding="utf-8"))
                cid = f"cp_{int(time.time() * 1000)}"
                cur["_cp_label"] = label
                cur["_cp_ts"] = time.time()
                _atomic_write_json(cp_dir / f"{cid}.json", cur)
                self.send_json(200, {"ok": True, "id": cid, "label": label, "rev": cur.get("rev", 1)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/proxy/build":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                force = bool(body.get("force", False))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                px_dir = EDITOR_ROOT / "cache" / "proxies"
                px_dir.mkdir(parents=True, exist_ok=True)
                proxy_ai_marker = "all_intra_720p_v2"
                def _is_all_intra(out_path, marker_path):
                    if not (out_path.exists() and out_path.stat().st_size > 10000 and marker_path.exists()):
                        return False
                    try:
                        return marker_path.read_text(encoding="utf-8", errors="ignore").strip() == proxy_ai_marker
                    except OSError:
                        return False
                targets = set()
                if proj.get("meta", {}).get("raw_cam"):
                    targets.add(pathlib.Path(proj["meta"]["raw_cam"]))
                mroot = pathlib.Path(proj["meta"]["media_root"]) if proj.get("meta", {}).get("media_root") else None
                for s in proj.get("shots", []):
                    if s.get("kind") == "video" and s.get("src"):
                        p = pathlib.Path(s["src"])
                        targets.add(p if p.is_absolute() else (mroot / s["src"].replace("/", os.sep) if mroot else p))
                valid = [p for p in sorted(targets) if p and p.exists() and p.suffix.lower() in projects.VIDEO_EXTS]
                already_ai = 0
                for src_p in valid:
                    pkey = hashlib.md5(str(src_p).encode("utf-8")).hexdigest()[:16]
                    if _is_all_intra(px_dir / f"{pkey}.mp4", px_dir / f"{pkey}.ai"):
                        already_ai += 1
                use_nvenc = exporter.has_nvenc()
                def _build_all():
                    done = 0
                    for src_p in valid:
                        pkey = hashlib.md5(str(src_p).encode("utf-8")).hexdigest()[:16]
                        out_p = px_dir / f"{pkey}.mp4"
                        marker_p = px_dir / f"{pkey}.ai"
                        if not force and _is_all_intra(out_p, marker_p):
                            done += 1
                            broadcast("proxy_progress", {"done": done, "total": len(valid), "all_intra": True})
                            continue
                        tmp_p = px_dir / f"{pkey}.tmp.mp4"
                        r = None
                        try:
                            if use_nvenc:
                                cmd = [
                                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                                    "-i", str(src_p),
                                    "-vf", "scale='min(1280,iw)':-2:flags=lanczos",
                                    "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", "20",
                                    "-g", "1", "-bf", "0", "-pix_fmt", "yuv420p",
                                    "-an", "-movflags", "+faststart", str(tmp_p),
                                ]
                                r = subprocess.run(cmd, capture_output=True, timeout=600)
                            if r is None or r.returncode != 0:
                                cmd_cpu = [
                                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                                    "-i", str(src_p),
                                    "-vf", "scale='min(1280,iw)':-2:flags=lanczos",
                                    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "fastdecode",
                                    "-profile:v", "high", "-crf", "19",
                                    "-g", "1", "-bf", "0", "-pix_fmt", "yuv420p",
                                    "-an", "-movflags", "+faststart", str(tmp_p),
                                ]
                                r = subprocess.run(cmd_cpu, capture_output=True, timeout=600)
                        except subprocess.TimeoutExpired:
                            tmp_p.unlink(missing_ok=True)
                            r = None
                        if r is not None and r.returncode == 0 and tmp_p.exists() and tmp_p.stat().st_size > 0:
                            os.replace(tmp_p, out_p)
                            projects._atomic_write_text(marker_p, proxy_ai_marker)
                            done += 1
                        else:
                            tmp_p.unlink(missing_ok=True)
                        broadcast("proxy_progress", {"done": done, "total": len(valid), "all_intra": True})
                    broadcast("proxy_progress", {"done": done, "total": len(valid), "finished": True, "all_intra": True})
                threading.Thread(target=_build_all, daemon=True).start()
                self.send_json(200, {"ok": True, "total": len(valid), "already_all_intra": already_ai, "all_intra": True, "force": force})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/waveform/rebuild":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                bins = max(64, min(16000, int(body.get("bins", 2400))))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                vo_wav = proj.get("meta", {}).get("vo_wav", "")
                if not vo_wav or not pathlib.Path(vo_wav).exists():
                    self.send_json(404, {"ok": False, "error": "No voiceover WAV found"})
                    return
                key = projects.vo_waveform_cache_key(vo_wav, bins=bins)
                (projects.CACHE_DIR / f"wave_{key}.json").unlink(missing_ok=True)
                res = projects.load_vo_waveform(vo_wav, bins=bins)
                self.send_json(200, {
                    "ok": True,
                    "duration": res.get("duration", 0),
                    "peaks_count": len(res.get("peaks", [])),
                })
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/audio/find_pauses":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                preset = str(body.get("preset", "home"))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                vo_wav = proj.get("meta", {}).get("vo_wav", "")
                if not vo_wav or not pathlib.Path(vo_wav).exists():
                    self.send_json(404, {"ok": False, "error": "No voiceover WAV found"})
                    return
                pauses = _detect_pauses(vo_wav, preset=preset)
                total_dead = round(sum(p["dur"] for p in pauses), 2)
                self.send_json(200, {"ok": True, "preset": preset, "pauses": pauses, "total_sec": total_dead})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/projects/open":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                pid = str(body.get("id", "")).strip()
                if not pid:
                    self.send_json(400, {"ok": False, "error": "Missing project id"})
                    return
                cand = _resolve_project_path(pid)
                if not cand or not cand.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                _set_active_project_path(cand)
                broadcast("project_updated", {"rev": 0, "id": cand.parent.name, "updated_by": "switch"})
                self.send_json(200, {"ok": True, "id": cand.parent.name})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/projects/create":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                p = projects.create_project(
                    body.get("id", ""),
                    body.get("title", ""),
                    body.get("media_root", ""),
                    body.get("raw_cam", ""),
                    body.get("vo_wav", ""),
                    body.get("srt_path", ""),
                    client=body.get("client", ""),
                    aspect_ratio=body.get("aspect_ratio", "16:9"),
                    width=body.get("width"),
                    height=body.get("height"),
                    fps=body.get("fps", 60),
                    no_vo=bool(body.get("no_vo", False)),
                )
                _set_active_project_path(p)
                broadcast("project_updated", {"rev": 1, "id": p.parent.name, "updated_by": "create"})
                self.send_json(200, {"ok": True, "id": p.parent.name})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/projects/rename":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                pid = str(body.get("id", "")).strip()
                new_title = str(body.get("title", "")).strip()
                p = projects.rename_project(pid, new_title)
                active_p = _get_active_project_path()
                if active_p and p.resolve() == active_p.resolve():
                    with _state_lock:
                        _last_mtime_local = p.stat().st_mtime
                        globals()["_last_mtime"] = _last_mtime_local
                broadcast("project_updated", {"rev": 0, "id": p.parent.name, "updated_by": "rename"})
                self.send_json(200, {"ok": True, "id": p.parent.name, "title": new_title})
            except FileNotFoundError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/projects/duplicate":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                pid = str(body.get("id", "")).strip()
                new_id = str(body.get("new_id", "")).strip()
                new_title = body.get("title")
                p = projects.duplicate_project(pid, new_id, new_title=new_title)
                self.send_json(200, {"ok": True, "id": p.parent.name})
            except FileNotFoundError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
            except FileExistsError as e:
                self.send_json(409, {"ok": False, "error": str(e)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/projects/delete":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                pid = str(body.get("id", "")).strip()
                active_p = _get_active_project_path()
                was_active = bool(active_p and active_p.parent.name == pid)
                archived_p = projects.delete_project(pid)
                next_active = active_p.parent.name if (active_p and not was_active) else ""
                if was_active:
                    remaining = projects.list_projects()
                    if remaining:
                        _set_active_project_path(remaining[0]["path"])
                        next_active = remaining[0]["id"]
                    else:
                        _set_active_project_path(None)
                        next_active = ""
                    broadcast("project_updated", {"rev": 0, "id": next_active, "updated_by": "switch"})
                self.send_json(200, {"ok": True, "archived_to": str(archived_p), "active": next_active})
            except FileNotFoundError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/catalog/refresh":
            proj_path = _get_active_project_path()
            if not proj_path or not proj_path.exists():
                self.send_json(404, {"ok": False, "error": "No active project"})
                return
            proj = json.loads(proj_path.read_text(encoding="utf-8"))
            proj["catalog"] = projects.scan_media_catalog(proj.get("meta", {}).get("media_root", ""))
            _save_project(proj, "browser", project_path=proj_path)
            self.send_json(200, {"ok": True, "catalog": proj["catalog"]})
            return

        if path == "/api/music/add_path":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                src = str(body.get("src", "")).strip().strip('"')
                if not src:
                    self.send_json(400, {"ok": False, "error": "Missing file path"})
                    return
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                p = pathlib.Path(src)
                if not p.is_absolute():
                    mroot = proj.get("meta", {}).get("media_root", "")
                    if not mroot:
                        self.send_json(400, {"ok": False, "error": "Relative path without media_root"})
                        return
                    p = (pathlib.Path(mroot) / src.replace("/", os.sep)).resolve()
                    if not _is_within(p, mroot):
                        self.send_json(403, {"ok": False, "error": "Path outside media_root"})
                        return
                else:
                    p = p.resolve()
                ok_ext, ext = _validate_upload_ext(p.name, UPLOAD_AUDIO_EXTS)
                if not ok_ext:
                    self.send_json(400, {"ok": False, "error": f"Disallowed audio extension: {ext or '(none)'}"})
                    return
                if not p.exists():
                    self.send_json(404, {"ok": False, "error": f"Not found: {p}"})
                    return
                dur = float(
                    subprocess.check_output(
                        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(p)],
                        text=True,
                        timeout=30,
                    ).strip()
                )
                allowed_direct = [r for r in (projects.EDIT_LIBRARY, projects.PACK_SFX, projects.PROJECTS_DIR) if r.exists()]
                if any(_is_within(p, r) for r in allowed_direct):
                    saved_p = p
                else:
                    audio_dir = proj_path.parent / "audio"
                    audio_dir.mkdir(parents=True, exist_ok=True)
                    saved_p = _unique_dest_path(audio_dir, _sanitize_upload_filename(p.name, "audio.mp3"))
                    tmp_copy = saved_p.with_name(f"{saved_p.name}.tmp.{os.getpid()}.{threading.get_ident()}")
                    shutil.copy2(str(p), str(tmp_copy))
                    os.replace(tmp_copy, saved_p)
                self.send_json(200, {"ok": True, "src": str(saved_p), "name": saved_p.stem, "duration": round(dur, 2)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/sfx/peak":
            try:
                import sfx_align
                body = json.loads((raw or b"{}").decode("utf-8"))
                src = str(body.get("src", "")).strip()
                target_cut = body.get("target_cut_s")
                target_cut_f = float(target_cut) if target_cut is not None else None
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                p = _resolve_src_for_project(src, proj, proj_path.parent)
                if not p or not p.exists():
                    self.send_json(404, {"ok": False, "error": "Audio file not found or outside allowed roots"})
                    return
                res = sfx_align.analyze_sfx(str(p), target_cut_s=target_cut_f)
                self.send_json(200 if res.get("ok") else 400, res)
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/audio/normalize":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                src = str(body.get("src", "")).strip()
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                p = _resolve_src_for_project(src, proj, proj_path.parent)
                if not p or not p.exists():
                    self.send_json(404, {"ok": False, "error": "Audio file not found or outside allowed roots"})
                    return
                g_db = projects.measure_normalize_gain_db(str(p), target_rms_db=float(body.get("target_db", -20.0)))
                self.send_json(200, {"ok": True, "gain_db": g_db})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/export_still":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                t = max(0.0, float(body.get("t", 0.0)))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                meta = proj.get("meta", {})
                active_shots = [s for s in proj.get("shots", []) if not s.get("disabled") and s.get("kind") != "adjustment"]
                resolved = exporter._resolve_shots_with_ends(active_shots, max(t + 1.0, float(meta.get("vo_len_s", 0.0) or 0.0)))
                covering = [rs for rs in resolved if rs["at"] <= t + 0.01 and t < rs["end"] + 0.01]
                covering.sort(key=lambda rs: (rs["lane_rank"], rs["orig_idx"]))
                cur_rs = covering[-1] if covering else (resolved[0] if resolved else None)
                if not cur_rs:
                    self.send_json(404, {"ok": False, "error": "No shot at playhead"})
                    return
                cur = cur_rs["shot"]
                if cur.get("kind") == "cam":
                    src_abs = meta.get("raw_cam", "")
                else:
                    src_abs = exporter._resolve(cur.get("src", ""), meta.get("media_root", ""), proj_dir=proj_path.parent)
                if not src_abs or not pathlib.Path(src_abs).exists():
                    self.send_json(404, {"ok": False, "error": "Source media not found"})
                    return
                exp_out = meta.get("export_out", "")
                out_dir = (pathlib.Path(exp_out).parent / "stills") if exp_out else (proj_path.parent / "exports" / "stills")
                out_dir.mkdir(parents=True, exist_ok=True)
                mm, ss = int(t // 60), int(t % 60)
                out_p = out_dir / f"still_{mm:02d}m{ss:02d}s.png"
                local_t = max(0.0, float(cur.get("in", 0.0)) + max(0.0, t - float(cur_rs["at"])) * float(cur.get("speed", 1.0)))
                if cur.get("kind") != "photo" and cur.get("loop"):
                    dur = exporter.probe_media_duration(src_abs)
                    if dur > 0.1:
                        local_t = local_t % dur
                cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
                if cur.get("kind") != "photo":
                    cmd += ["-ss", f"{local_t:.3f}"]
                cmd += ["-i", str(src_abs), "-frames:v", "1", str(out_p)]
                subprocess.run(cmd, check=True, timeout=30)
                self.send_json(200, {"ok": True, "path": str(out_p), "name": out_p.name})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/export_capcut":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "No active project"})
                    return
                out_dir = exporter.export_capcut_draft(proj_path)
                self.send_json(200, {"ok": True, "dir": out_dir})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/export/pick_path":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
            except Exception:
                body = {}
            mode = str(body.get("mode", "folder")).lower()
            init_dir = str(body.get("initial_dir") or "").strip()
            init_file = str(body.get("initial_file") or "export.mp4").strip()
            fmt = str(body.get("format") or "mp4").lower().lstrip(".")
            if not init_dir or not Path(init_dir).exists():
                vid_dir = Path.home() / "Videos"
                init_dir = str(vid_dir if vid_dir.exists() else Path.home())
            helper = (
                "import json, sys, tkinter as tk\n"
                "from tkinter import filedialog\n"
                "cfg = json.loads(sys.argv[1])\n"
                "root = tk.Tk()\n"
                "root.withdraw()\n"
                "try:\n"
                "    root.attributes('-topmost', True)\n"
                "    root.focus_force()\n"
                "except Exception:\n"
                "    pass\n"
                "if cfg['mode'] == 'save_file':\n"
                "    ext = cfg['fmt']\n"
                "    ftypes = {\n"
                "        'mp4': [('MP4 Video', '*.mp4'), ('All Files', '*.*')],\n"
                "        'mp3': [('MP3 Audio', '*.mp3'), ('All Files', '*.*')],\n"
                "        'wav': [('WAV Audio', '*.wav'), ('All Files', '*.*')],\n"
                "    }.get(ext, [('All Files', '*.*')])\n"
                "    res = filedialog.asksaveasfilename(\n"
                "        parent=root, title='Save Export As',\n"
                "        initialdir=cfg['init_dir'], initialfile=cfg['init_file'],\n"
                "        defaultextension='.' + ext, filetypes=ftypes,\n"
                "    )\n"
                "else:\n"
                "    res = filedialog.askdirectory(\n"
                "        parent=root, title='Choose Export Folder',\n"
                "        initialdir=cfg['init_dir'], mustexist=False,\n"
                "    )\n"
                "root.destroy()\n"
                "print(res or '', end='')\n"
            )
            try:
                cfg_arg = json.dumps({"mode": mode, "init_dir": init_dir, "init_file": init_file, "fmt": fmt})
                r = subprocess.run([sys.executable, "-c", helper, cfg_arg], capture_output=True, text=True, timeout=180)
                chosen = (r.stdout or "").strip()
                if not chosen:
                    self.send_json(200, {"ok": True, "cancelled": True})
                    return
                cp = Path(chosen)
                if mode == "save_file":
                    self.send_json(200, {
                        "ok": True, "cancelled": False,
                        "path": str(cp), "dir": str(cp.parent), "filename": cp.name,
                    })
                else:
                    self.send_json(200, {
                        "ok": True, "cancelled": False,
                        "dir": str(cp), "path": str(cp / init_file), "filename": init_file,
                    })
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        if path == "/api/export/reveal":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                target = str(body.get("path") or "").strip()
                if not target:
                    self.send_json(400, {"ok": False, "error": "No path provided"})
                    return
                tp = Path(target)
                if os.name == "nt":
                    if tp.is_file():
                        subprocess.Popen(["explorer", "/select,", str(tp)])
                    else:
                        folder = tp if tp.is_dir() else tp.parent
                        folder.mkdir(parents=True, exist_ok=True)
                        subprocess.Popen(["explorer", str(folder)])
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", "-R", str(tp)] if tp.exists() else ["open", str(tp.parent)])
                else:
                    subprocess.Popen(["xdg-open", str(tp if tp.is_dir() else tp.parent)])
                self.send_json(200, {"ok": True})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        if path == "/api/export":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
            except Exception:
                body = {}
            proj_path_snapshot = _resolve_project_path(body.get("project_id"))
            if not proj_path_snapshot or not proj_path_snapshot.exists():
                self.send_json(404, {"ok": False, "error": "No active project"})
                return
            fmt = str(body.get("format", "mp4")).lower()
            audio_only = bool(body.get("audio_only", False)) or fmt in ("mp3", "wav")
            overrides = {}
            for k in ("width", "height", "fps", "codec", "crf", "export_out", "outro_enabled"):
                if k in body and body[k] is not None:
                    overrides[k] = body[k]
            if body.get("out_path") and "export_out" not in overrides:
                overrides["export_out"] = str(body["out_path"])
            if overrides.get("export_out"):
                try:
                    Path(overrides["export_out"]).parent.mkdir(parents=True, exist_ok=True)
                except Exception:
                    pass
            if "loudnorm" in body and body["loudnorm"] is not None:
                overrides["loudnorm_enabled"] = bool(body["loudnorm"])
            if "include_outro" in body and "outro_enabled" not in overrides:
                overrides["outro_enabled"] = bool(body["include_outro"])
            if "quality" in body and "crf" not in overrides:
                q_map = {"draft": 26, "standard": 19, "high": 15}
                q_val = str(body["quality"]).lower()
                if q_val in q_map:
                    overrides["crf"] = q_map[q_val]
            with _export_lock:
                if _export_status["running"]:
                    self.send_json(409, {"ok": False, "error": "Export already running"})
                    return
                _export_status.update({"running": True, "pct": 0.0, "msg": "Starting...", "out": "", "error": ""})
                init_snap = dict(_export_status)
            broadcast("export_progress", init_snap)

            def runner():
                def cb(pct, msg):
                    with _export_lock:
                        _export_status.update({"pct": round(pct, 1), "msg": msg})
                        snap = dict(_export_status)
                    broadcast("export_progress", snap)
                try:
                    if audio_only:
                        aud_fmt = fmt if fmt in ("mp3", "wav") else "mp3"
                        out_p = exporter.export_audio_only(proj_path_snapshot, fmt=aud_fmt, progress_cb=cb, overrides=overrides)
                    else:
                        out_p = exporter.export_project(proj_path_snapshot, progress_cb=cb, overrides=overrides)
                    with _export_lock:
                        _export_status.update({"running": False, "pct": 100.0, "msg": "Export complete!", "out": out_p, "error": ""})
                        snap = dict(_export_status)
                except Exception as e:
                    with _export_lock:
                        _export_status.update({"running": False, "msg": f"Failed: {e}", "error": str(e)})
                        snap = dict(_export_status)
                broadcast("export_progress", snap)
            threading.Thread(target=runner, daemon=True).start()
            self.send_json(200, {"ok": True})
            return

        if path == "/api/freeze_frame":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path:
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                proj_dir = proj_path.parent
                pid = proj_dir.name
                kind = str(body.get("kind", ""))
                src_p = _resolve_src_for_project(body.get("src", ""), proj, proj_dir, kind=kind)
                if not src_p or not src_p.exists():
                    self.send_json(404, {"ok": False, "error": "Source media not found or outside allowed roots"})
                    return
                time_s = max(0.0, float(body.get("time_s", 0.0) or 0.0))
                digest = hashlib.md5(f"{src_p}|{time_s:.3f}".encode("utf-8")).hexdigest()[:14]
                rel_src = f"cache/freeze/freeze_{digest}.png"
                out_p = proj_dir / "cache" / "freeze" / f"freeze_{digest}.png"
                media_ops.extract_freeze_frame(str(src_p), time_s, str(out_p))
                abs_url = f"/api/media?project_id={quote(pid, safe='')}&src={quote(rel_src, safe='')}"
                self.send_json(200, {"ok": True, "src": rel_src, "abs_url": abs_url})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        if path == "/api/bg_remove":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path:
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                proj_dir = proj_path.parent
                pid = proj_dir.name
                kind = str(body.get("kind", ""))
                src_p = _resolve_src_for_project(body.get("src", ""), proj, proj_dir, kind=kind)
                if not src_p or not src_p.exists():
                    self.send_json(404, {"ok": False, "error": "Source media not found or outside allowed roots"})
                    return
                if "is_photo" in body and body["is_photo"] is not None:
                    is_photo = bool(body["is_photo"])
                else:
                    is_photo = src_p.suffix.lower() in projects.PHOTO_EXTS
                if is_photo:
                    digest = hashlib.md5(f"img|{src_p}".encode("utf-8")).hexdigest()[:14]
                    rel_src = f"cutouts/cutout_{digest}.png"
                    out_p = proj_dir / "cutouts" / f"cutout_{digest}.png"
                    media_ops.remove_bg_image(str(src_p), str(out_p))
                else:
                    in_s = max(0.0, float(body.get("in_s", 0.0) or 0.0))
                    dur_s = float(body.get("dur_s", 12.0) or 12.0)
                    digest = hashlib.md5(f"vid|{src_p}|{in_s:.3f}|{dur_s:.3f}".encode("utf-8")).hexdigest()[:14]
                    rel_src = f"cutouts/cutout_{digest}.webm"
                    out_p = proj_dir / "cutouts" / f"cutout_{digest}.webm"
                    media_ops.remove_bg_video(str(src_p), in_s, dur_s, str(out_p))
                url = f"/api/media?project_id={quote(pid, safe='')}&src={quote(rel_src, safe='')}"
                self.send_json(200, {"ok": True, "cutout_src": rel_src, "url": url})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        if path == "/api/audio/detect_beats":
            try:
                body = json.loads((raw or b"{}").decode("utf-8"))
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path:
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = json.loads(proj_path.read_text(encoding="utf-8"))
                proj_dir = proj_path.parent
                kind = str(body.get("kind", ""))
                src_p = _resolve_src_for_project(body.get("src", ""), proj, proj_dir, kind=kind)
                if not src_p or not src_p.exists():
                    self.send_json(404, {"ok": False, "error": "Audio/media source not found or outside allowed roots"})
                    return
                beats = media_ops.detect_beats(str(src_p))
                self.send_json(200, {"ok": True, "beats": beats})
            except Exception as e:
                self.send_json(500, {"ok": False, "error": str(e)})
            return

        # ---------- Captions ----------
        if path == "/api/captions/transcribe":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                st = captions_ops.get_status()
                eng = st.get("engines") or {}
                if not eng.get("faster_whisper") and not eng.get("openai_whisper"):
                    res = captions_ops.start_transcribe_job(None)
                    self.send_json(200, res)
                    return

                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                source = str(body.get("source") or "vo").strip().lower()
                if source == "clip":
                    audio_p = _resolve_src_for_project(body.get("src", ""), proj, proj_path.parent)
                else:
                    vo_wav = proj.get("meta", {}).get("vo_wav", "")
                    audio_p = pathlib.Path(vo_wav) if vo_wav else None
                if not audio_p or not pathlib.Path(audio_p).exists():
                    self.send_json(404, {"ok": False, "error": "Audio source not found"})
                    return

                model_name = str(body.get("model") or "base").strip() or "base"
                language = str(body.get("language") or "en").strip() or "en"
                in_s = body.get("in_s")
                dur_s = body.get("dur_s")

                with _captions_lock:
                    if _captions_status["running"]:
                        self.send_json(409, {"ok": False, "error": "Transcription already running"})
                        return
                    _captions_status.update({"running": True, "pct": 0.0, "msg": "Starting...", "segments": [], "error": ""})
                    init_snap = dict(_captions_status)
                broadcast("captions_progress", init_snap)

                def _run_tx():
                    tmp_wav = None
                    try:
                        target_audio = pathlib.Path(audio_p)
                        if source == "clip" and (in_s is not None or dur_s is not None):
                            fd, tmp_name = tempfile.mkstemp(prefix="cocut_cap_", suffix=".wav")
                            os.close(fd)
                            tmp_wav = pathlib.Path(tmp_name)
                            cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
                            if in_s is not None:
                                cmd += ["-ss", f"{max(0.0, float(in_s)):.3f}"]
                            if dur_s is not None and float(dur_s) > 0:
                                cmd += ["-t", f"{float(dur_s):.3f}"]
                            cmd += ["-i", str(audio_p), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(tmp_wav)]
                            subprocess.run(cmd, check=True, timeout=180)
                            target_audio = tmp_wav

                        def _cb(pct, msg):
                            with _captions_lock:
                                _captions_status.update({"pct": round(float(pct), 1), "msg": str(msg)})
                                snap = dict(_captions_status)
                            broadcast("captions_progress", snap)

                        res = captions_ops.start_transcribe_job(str(target_audio), model=model_name, language=language, progress_cb=_cb)
                        if res.get("ok"):
                            segs = res.get("segments") or []
                            with _captions_lock:
                                _captions_status.update({"running": False, "pct": 100.0, "msg": f"Done ({len(segs)} captions)", "segments": segs, "error": ""})
                                snap = dict(_captions_status)
                        else:
                            err = str(res.get("error") or "Transcription failed")
                            with _captions_lock:
                                _captions_status.update({"running": False, "msg": err, "segments": [], "error": err})
                                snap = dict(_captions_status)
                    except Exception as exc:
                        with _captions_lock:
                            _captions_status.update({"running": False, "msg": f"Failed: {exc}", "segments": [], "error": str(exc)})
                            snap = dict(_captions_status)
                    finally:
                        if tmp_wav is not None:
                            try:
                                tmp_wav.unlink(missing_ok=True)
                            except OSError:
                                pass
                    broadcast("captions_progress", snap)

                threading.Thread(target=_run_tx, daemon=True).start()
                self.send_json(200, {"ok": True, "started": True})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/captions/align_karaoke":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                source = str(body.get("source") or "texts").strip().lower()
                if source not in ("texts", "transcript"):
                    source = "texts"
                items = proj.get(source) or []
                vo_wav = proj.get("meta", {}).get("vo_wav", "") or None
                aligned = captions_ops.align_karaoke_words(vo_wav, items)
                if body.get("save"):
                    proj[source] = aligned
                    code, payload = _save_project(proj, "captions", project_path=proj_path)
                    if code != 200:
                        self.send_json(code, payload)
                        return
                    broadcast("project_updated", {"rev": payload["rev"], "id": proj.get("id", proj_path.parent.name), "updated_by": "captions"})
                self.send_json(200, {"ok": True, "items": aligned, "source": source})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/captions/import_srt":
            try:
                ct = self.headers.get("Content-Type", "")
                if ct.lower().startswith("multipart/form-data"):
                    fields, files = _parse_multipart_form(ct, raw)
                    pid = fields.get("project_id", "")
                    replace = str(fields.get("replace", "true")).lower() not in ("0", "false", "no")
                    do_save = str(fields.get("save", "false")).lower() in ("1", "true", "yes")
                    if "file" in files:
                        srt_text = files["file"][1].decode("utf-8", errors="replace")
                    else:
                        srt_text = fields.get("srt_text", "")
                else:
                    body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                    pid = body.get("project_id", "")
                    replace = bool(body.get("replace", True))
                    do_save = bool(body.get("save", False))
                    srt_text = str(body.get("srt_text") or "")
                if not srt_text.strip():
                    self.send_json(400, {"ok": False, "error": "SRT content is empty"})
                    return
                segments = captions_ops.parse_srt(srt_text)
                texts = _segments_to_texts(segments)
                if do_save:
                    proj_path = _resolve_project_path(pid)
                    if not proj_path or not proj_path.exists():
                        self.send_json(404, {"ok": False, "error": "Project not found"})
                        return
                    proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                    proj["texts"] = texts if replace else (list(proj.get("texts") or []) + texts)
                    code, payload = _save_project(proj, "captions", project_path=proj_path)
                    if code != 200:
                        self.send_json(code, payload)
                        return
                    broadcast("project_updated", {"rev": payload["rev"], "id": proj.get("id", proj_path.parent.name), "updated_by": "captions"})
                self.send_json(200, {"ok": True, "segments": segments, "texts": texts, "count": len(segments)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/captions/export_srt":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                source = str(body.get("source") or "texts").strip().lower()
                if source not in ("texts", "transcript"):
                    source = "texts"
                items = proj.get(source) or []
                if not items and source == "texts":
                    items = proj.get("transcript") or []
                srt_text = captions_ops.format_srt(items)
                pid = proj.get("id") or proj_path.parent.name
                self.send_json(200, {"ok": True, "srt": srt_text, "filename": f"{pid}.srt"})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        # ---------- LUTs ----------
        if path == "/api/luts/upload":
            try:
                ct = self.headers.get("Content-Type", "")
                if ct.lower().startswith("multipart/form-data"):
                    fields, files = _parse_multipart_form(ct, raw)
                    if "file" not in files:
                        self.send_json(400, {"ok": False, "error": "Missing .cube file field"})
                        return
                    filename, raw_bytes = files["file"]
                    if not filename.lower().endswith(".cube") and fields.get("name"):
                        filename = f"{fields['name']}.cube"
                else:
                    body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                    filename = str(body.get("filename") or "").strip()
                    b64 = body.get("content_base64") or ""
                    if not filename or not b64:
                        self.send_json(400, {"ok": False, "error": "Missing filename or content_base64"})
                        return
                    try:
                        raw_bytes = _decode_b64_payload(b64)
                    except Exception:
                        self.send_json(400, {"ok": False, "error": "Invalid base64 payload"})
                        return
                saved = luts_ops.save_uploaded_lut(filename, raw_bytes)
                self.send_json(200, {"ok": True, "lut": saved, **saved})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        # ---------- Brand Kits ----------
        if path == "/api/brand_kits":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                kit_in = body.get("kit") if isinstance(body.get("kit"), dict) else body
                saved = brand_kits.upsert_kit(_adapt_incoming_kit(kit_in))
                self.send_json(200, {"ok": True, "kit": saved})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/pinned_folders":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                raw_p = str(body.get("path", "")).strip().strip('"')
                if not raw_p:
                    self.send_json(400, {"ok": False, "error": "Folder path required"})
                    return
                fp = pathlib.Path(raw_p).expanduser().resolve()
                if not fp.exists() or not fp.is_dir():
                    self.send_json(400, {"ok": False, "error": f"Folder not found: {fp}"})
                    return
                label = str(body.get("label", "")).strip() or fp.name or str(fp)
                folders = _load_pinned_folders()
                norm = os.path.normcase(str(fp))
                existing = next((f for f in folders if os.path.normcase(str(pathlib.Path(f.get("path", "")).resolve())) == norm), None) if folders else None
                if existing:
                    existing["label"] = label
                    existing["path"] = str(fp)
                    entry = existing
                else:
                    slug = re.sub(r"[^a-zA-Z0-9]+", "_", fp.name.lower()).strip("_")[:24] or "folder"
                    entry = {"id": f"pin_{slug}_{int(time.time()*1000)%100000}", "label": label, "path": str(fp)}
                    folders.append(entry)
                _save_pinned_folders(folders)
                scanned = [_scan_pinned_folder(e) for e in folders]
                self.send_json(200, {"ok": True, "folder": _scan_pinned_folder(entry), "folders": scanned})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/brand_kits/upload_logo":
            try:
                ct = self.headers.get("Content-Type", "")
                if ct.lower().startswith("multipart/form-data"):
                    fields, files = _parse_multipart_form(ct, raw)
                    kit_id = str(fields.get("kit_id") or "").strip()
                    if "file" not in files:
                        self.send_json(400, {"ok": False, "error": "Missing logo file field"})
                        return
                    filename, raw_bytes = files["file"]
                else:
                    body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                    kit_id = str(body.get("kit_id") or "").strip()
                    filename = str(body.get("filename") or "").strip()
                    b64 = body.get("content_base64") or ""
                    if not kit_id or not filename or not b64:
                        self.send_json(400, {"ok": False, "error": "Missing kit_id, filename, or content_base64"})
                        return
                    try:
                        raw_bytes = _decode_b64_payload(b64)
                    except Exception:
                        self.send_json(400, {"ok": False, "error": "Invalid base64 payload"})
                        return
                res = brand_kits.save_logo(kit_id, filename, raw_bytes)
                res["path"] = res.get("logo_src", "")
                self.send_json(200, res)
            except KeyError as e:
                self.send_json(404, {"ok": False, "error": str(e)})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/brand_kits/apply":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                kit_id = str(body.get("kit_id") or body.get("id") or "").strip()
                kit = brand_kits.get_kit(kit_id)
                if not kit:
                    self.send_json(404, {"ok": False, "error": f"Brand kit not found: {kit_id}"})
                    return
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                proj = projects.ensure_v2_fields(json.loads(proj_path.read_text(encoding="utf-8")))
                if "add_logo" in body:
                    add_logo = bool(body.get("add_logo"))
                else:
                    add_logo = bool(body.get("apply_logo", False))
                if "update_captions" in body:
                    update_captions = bool(body.get("update_captions"))
                elif "apply_captions" in body:
                    update_captions = bool(body.get("apply_captions"))
                elif "apply_caption_style" in body:
                    update_captions = bool(body.get("apply_caption_style"))
                else:
                    update_captions = True
                brand_kits.apply_kit_to_project(proj, kit, add_logo=add_logo, update_captions=update_captions)
                code, payload = _save_project(proj, "brand_kit", project_path=proj_path)
                if code != 200:
                    self.send_json(code, payload)
                    return
                broadcast("project_updated", {"rev": payload["rev"], "id": proj.get("id", proj_path.parent.name), "updated_by": "brand_kit"})
                self.send_json(200, {"ok": True, "project": proj})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        # ---------- Render Queue ----------
        if path in ("/api/queue/enqueue", "/api/queue/batch", "/api/queue/add"):
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                proj_path = _resolve_project_path(body.get("project_id"))
                if not proj_path or not proj_path.exists():
                    self.send_json(404, {"ok": False, "error": "Project not found"})
                    return
                raw_jobs = body.get("jobs") if isinstance(body.get("jobs"), list) else [body]
                norm_jobs = []
                for j in raw_jobs:
                    if not isinstance(j, dict):
                        continue
                    jc = dict(j)
                    if "quality" in jc and jc.get("crf") in (None, ""):
                        qv = str(jc.get("quality") or "").strip().lower()
                        if qv in _QUALITY_CRF_MAP:
                            jc["crf"] = _QUALITY_CRF_MAP[qv]
                    norm_jobs.append(jc)
                added = _render_queue.enqueue(str(proj_path), norm_jobs)
                self.send_json(200, {"ok": True, "added": added, "jobs": _render_queue.snapshot()})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/queue/cancel":
            try:
                body = json.loads((raw or b"{}").decode("utf-8")) if raw else {}
                job_id = str(body.get("job_id") or body.get("id") or "").strip()
                if not job_id:
                    self.send_json(400, {"ok": False, "error": "Missing job_id"})
                    return
                _render_queue.cancel(job_id)
                self.send_json(200, {"ok": True, "jobs": _render_queue.snapshot()})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        if path == "/api/queue/clear":
            try:
                _render_queue.clear_finished()
                self.send_json(200, {"ok": True, "jobs": _render_queue.snapshot()})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        self.send_error(404, "Unknown endpoint")

    def do_DELETE(self):
        parsed = urlparse(self.path)
        path = parsed.path

        m_lut = re.match(r"^/api/luts/([^/]+)$", path)
        if m_lut:
            lut_id = unquote(m_lut.group(1))
            try:
                res = luts_ops.delete_lut(lut_id)
                code = 200 if res.get("ok") else (404 if "not found" in str(res.get("error", "")).lower() else 400)
                self.send_json(code, res)
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        m_kit = re.match(r"^/api/brand_kits/([^/]+)$", path)
        if m_kit:
            kit_id = unquote(m_kit.group(1))
            try:
                res = brand_kits.delete_kit(kit_id)
                code = 200 if res.get("ok") else (404 if "not found" in str(res.get("error", "")).lower() else 400)
                self.send_json(code, res)
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        m_pin = re.match(r"^/api/pinned_folders/([^/]+)$", path)
        if m_pin:
            pin_id = unquote(m_pin.group(1))
            try:
                folders = _load_pinned_folders()
                next_f = [f for f in folders if f.get("id") != pin_id]
                if len(next_f) == len(folders):
                    self.send_json(404, {"ok": False, "error": "Pinned folder not found"})
                    return
                _save_pinned_folders(next_f)
                self.send_json(200, {"ok": True, "folders": [_scan_pinned_folder(e) for e in next_f]})
            except Exception as e:
                self.send_json(400, {"ok": False, "error": str(e)})
            return

        self.send_json(404, {"ok": False, "error": "Unknown endpoint"})


class CoCutHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def main():
    threading.Thread(target=watch_project_loop, daemon=True).start()
    srv = CoCutHTTPServer((HOST, PORT), Handler)
    print(f"CoCut v{VERSION} running at http://{HOST}:{PORT}", flush=True)
    active_p = _get_active_project_path()
    print(f"Active project: {active_p if active_p else '(none)'}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        srv.server_close()


if __name__ == "__main__":
    main()

