"""Multi-client Brand Kits manager for CoCut (Fanward Edition).

Persists brand kits atomically in `<editor>/brand_kits.json` and stores
validated logo assets strictly inside `<editor>/brand_assets/`.
"""

from __future__ import annotations

import copy
import json
import os
import pathlib
import re
import threading
import time
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
KITS_FILE = HERE / "brand_kits.json"
ASSETS_DIR = HERE / "brand_assets"
ASSETS_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_LOGO_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
MAX_LOGO_BYTES = 10 * 1024 * 1024  # 10 MB
VALID_POSITIONS = {"top-left", "top-right", "bottom-left", "bottom-right", "center"}

_HEX_RE = re.compile(r"^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_FONT_RE = re.compile(r"[^a-zA-Z0-9 ,._'-]")
_lock = threading.RLock()


def _is_within(path: pathlib.Path, root: pathlib.Path) -> bool:
    try:
        p_res = os.path.normcase(str(pathlib.Path(path).resolve()))
        r_res = os.path.normcase(str(pathlib.Path(root).resolve()))
        return os.path.commonpath([p_res, r_res]) == r_res
    except (ValueError, OSError):
        return False


def _atomic_write_text(path: pathlib.Path, text: str) -> None:
    dest = pathlib.Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_p = dest.with_name(f"{dest.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    with open(tmp_p, "w", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    last_err: Exception | None = None
    for attempt in range(7):
        try:
            os.replace(tmp_p, dest)
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.03 * (2 ** attempt))
    try:
        tmp_p.unlink(missing_ok=True)
    except OSError:
        pass
    if last_err is not None:
        raise last_err


def _atomic_write_bytes(path: pathlib.Path, data: bytes) -> None:
    dest = pathlib.Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_p = dest.with_name(f"{dest.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    with open(tmp_p, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    last_err: Exception | None = None
    for attempt in range(7):
        try:
            os.replace(tmp_p, dest)
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.03 * (2 ** attempt))
    try:
        tmp_p.unlink(missing_ok=True)
    except OSError:
        pass
    if last_err is not None:
        raise last_err


def _sanitize_id(raw: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]+", "_", str(raw or "").strip().lower()).strip("_-")[:64]


def _sanitize_hex(raw: Any, fallback: str) -> str:
    m = _HEX_RE.match(str(raw or "").strip())
    if not m:
        return fallback
    val = m.group(1).lower()
    if len(val) == 3:
        val = "".join(ch * 2 for ch in val)
    return f"#{val}"


def _sanitize_font(raw: Any, fallback: str = "Inter, Segoe UI, sans-serif") -> str:
    cleaned = _FONT_RE.sub("", str(raw or "")).strip()[:80]
    return cleaned or fallback


def _clamp_float(raw: Any, lo: float, hi: float, fallback: float) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return fallback
    if val != val:  # NaN
        return fallback
    return round(max(lo, min(hi, val)), 4)


def _starter_kits() -> list[dict[str, Any]]:
    return [
        {
            "id": "fanward_default",
            "name": "Fanward Default",
            "primary": "#00c1cd",
            "secondary": "#111114",
            "text": "#f1f1f4",
            "accent": "#00c1cd",
            "font": "Inter, Segoe UI, sans-serif",
            "logo_src": "",
            "watermark": {
                "position": "top-right",
                "opacity": 0.72,
                "scale": 0.14,
                "margin": 28,
            },
            "caption_style": {
                "font": "Inter, Segoe UI, sans-serif",
                "font_size": 46,
                "color": "#f1f1f4",
                "highlight_color": "#00c1cd",
                "outline_color": "#111114",
                "bg_color": "#111114",
                "bg_opacity": 0.65,
                "bold": True,
                "uppercase": False,
                "position": "bottom",
            },
            "builtin": True,
        },
        {
            "id": "creator_clean",
            "name": "Creator Clean",
            "primary": "#f59e0b",
            "secondary": "#18181b",
            "text": "#ffffff",
            "accent": "#fbbf24",
            "font": "Inter, Segoe UI, sans-serif",
            "logo_src": "",
            "watermark": {
                "position": "bottom-right",
                "opacity": 0.68,
                "scale": 0.12,
                "margin": 24,
            },
            "caption_style": {
                "font": "Inter, Segoe UI, sans-serif",
                "font_size": 48,
                "color": "#ffffff",
                "highlight_color": "#f59e0b",
                "outline_color": "#18181b",
                "bg_color": "#18181b",
                "bg_opacity": 0.55,
                "bold": True,
                "uppercase": False,
                "position": "bottom",
            },
            "builtin": True,
        },
    ]


def _load_unlocked() -> list[dict[str, Any]]:
    if not KITS_FILE.exists():
        kits = _starter_kits()
        _save_unlocked(kits)
        return kits
    try:
        raw = json.loads(KITS_FILE.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            return raw
        if isinstance(raw, dict) and isinstance(raw.get("kits"), list):
            return raw["kits"]
    except Exception:
        pass
    kits = _starter_kits()
    _save_unlocked(kits)
    return kits


def _save_unlocked(kits: list[dict[str, Any]]) -> None:
    _atomic_write_text(KITS_FILE, json.dumps(kits, indent=2, ensure_ascii=False))


def _sanitize_kit(raw: dict[str, Any], existing: dict[str, Any] | None = None) -> dict[str, Any]:
    base = copy.deepcopy(existing) if existing else {}
    kit_id = _sanitize_id(raw.get("id") or base.get("id") or raw.get("name") or "")
    if not kit_id:
        raise ValueError("Brand kit requires a valid id or name")

    name = str(raw.get("name") or base.get("name") or kit_id.replace("_", " ").title()).strip()[:80]
    primary = _sanitize_hex(raw.get("primary", base.get("primary")), "#00c1cd")
    secondary = _sanitize_hex(raw.get("secondary", base.get("secondary")), "#111114")
    text = _sanitize_hex(raw.get("text", base.get("text")), "#f1f1f4")
    accent = _sanitize_hex(raw.get("accent", base.get("accent")), primary)
    font = _sanitize_font(raw.get("font", base.get("font")), "Inter, Segoe UI, sans-serif")

    raw_wm = raw.get("watermark") if isinstance(raw.get("watermark"), dict) else {}
    base_wm = base.get("watermark") if isinstance(base.get("watermark"), dict) else {}
    pos = str(raw_wm.get("position") or base_wm.get("position") or "top-right").strip().lower()
    if pos not in VALID_POSITIONS:
        pos = "top-right"
    wm = {
        "position": pos,
        "opacity": _clamp_float(raw_wm.get("opacity", base_wm.get("opacity")), 0.0, 1.0, 0.72),
        "scale": _clamp_float(raw_wm.get("scale", base_wm.get("scale")), 0.02, 0.5, 0.14),
        "margin": int(round(_clamp_float(raw_wm.get("margin", base_wm.get("margin")), 0.0, 200.0, 28.0))),
    }

    raw_cs = raw.get("caption_style") if isinstance(raw.get("caption_style"), dict) else {}
    base_cs = base.get("caption_style") if isinstance(base.get("caption_style"), dict) else {}
    cs_pos = str(raw_cs.get("position") or base_cs.get("position") or "bottom").strip().lower()
    if cs_pos not in ("top", "center", "bottom"):
        cs_pos = "bottom"
    caption_style = {
        "font": _sanitize_font(raw_cs.get("font", base_cs.get("font", font)), font),
        "font_size": int(round(_clamp_float(raw_cs.get("font_size", base_cs.get("font_size")), 14.0, 160.0, 46.0))),
        "color": _sanitize_hex(raw_cs.get("color", base_cs.get("color", text)), text),
        "highlight_color": _sanitize_hex(raw_cs.get("highlight_color", base_cs.get("highlight_color", primary)), primary),
        "outline_color": _sanitize_hex(raw_cs.get("outline_color", base_cs.get("outline_color", secondary)), secondary),
        "bg_color": _sanitize_hex(raw_cs.get("bg_color", base_cs.get("bg_color", secondary)), secondary),
        "bg_opacity": _clamp_float(raw_cs.get("bg_opacity", base_cs.get("bg_opacity")), 0.0, 1.0, 0.65),
        "bold": bool(raw_cs.get("bold", base_cs.get("bold", True))),
        "uppercase": bool(raw_cs.get("uppercase", base_cs.get("uppercase", False))),
        "position": cs_pos,
    }

    raw_logo = raw.get("logo_src", base.get("logo_src", ""))
    logo_src = os.path.basename(str(raw_logo or "").replace("\\", "/")).strip()
    if logo_src and pathlib.Path(logo_src).suffix.lower() not in ALLOWED_LOGO_EXTS:
        logo_src = ""

    return {
        "id": kit_id,
        "name": name,
        "primary": primary,
        "secondary": secondary,
        "text": text,
        "accent": accent,
        "font": font,
        "logo_src": logo_src,
        "watermark": wm,
        "caption_style": caption_style,
        "builtin": bool(base.get("builtin", False)),
    }


def list_kits() -> list[dict[str, Any]]:
    """Return all saved brand kits (seeds defaults if storage does not yet exist)."""
    with _lock:
        return copy.deepcopy(_load_unlocked())


def get_kit(kit_id: str) -> dict[str, Any] | None:
    """Return a single brand kit by ID, or None if not found."""
    target = _sanitize_id(kit_id)
    if not target:
        return None
    with _lock:
        for k in _load_unlocked():
            if _sanitize_id(k.get("id", "")) == target:
                return copy.deepcopy(k)
    return None


def upsert_kit(kit: dict[str, Any]) -> dict[str, Any]:
    """Validate, sanitize, and insert or update a brand kit atomically."""
    if not isinstance(kit, dict):
        raise ValueError("Brand kit payload must be a JSON object")
    with _lock:
        kits = _load_unlocked()
        incoming_id = _sanitize_id(kit.get("id") or kit.get("name") or "")
        idx = -1
        existing = None
        for i, item in enumerate(kits):
            if _sanitize_id(item.get("id", "")) == incoming_id:
                idx = i
                existing = item
                break
        cleaned = _sanitize_kit(kit, existing=existing)
        if idx >= 0:
            kits[idx] = cleaned
        else:
            kits.append(cleaned)
        _save_unlocked(kits)
        return copy.deepcopy(cleaned)


def delete_kit(kit_id: str) -> dict[str, Any]:
    """Delete a brand kit safely by ID."""
    target = _sanitize_id(kit_id)
    if not target:
        return {"ok": False, "error": "Invalid brand kit ID"}
    with _lock:
        kits = _load_unlocked()
        found = None
        for k in kits:
            if _sanitize_id(k.get("id", "")) == target:
                found = k
                break
        if found is None:
            return {"ok": False, "error": "Brand kit not found"}
        if found.get("builtin"):
            return {"ok": False, "error": "Built-in starter kits cannot be deleted"}
        remaining = [k for k in kits if _sanitize_id(k.get("id", "")) != target]
        _save_unlocked(remaining)
    return {"ok": True, "id": target}


def save_logo(kit_id: str, filename: str, raw_bytes: bytes) -> dict[str, Any]:
    """Validate and atomically store a brand kit logo under `brand_assets/`."""
    safe_kit = _sanitize_id(kit_id)
    if not safe_kit:
        raise ValueError("Invalid brand kit ID")
    if not raw_bytes:
        raise ValueError("Uploaded logo file is empty")
    if len(raw_bytes) > MAX_LOGO_BYTES:
        raise ValueError(f"Logo exceeds {MAX_LOGO_BYTES // (1024 * 1024)} MB limit")

    base = os.path.basename(str(filename or "").replace("\\", "/")).strip()
    ext = pathlib.Path(base).suffix.lower()
    if ext not in ALLOWED_LOGO_EXTS:
        raise ValueError(
            f"Unsupported logo type '{ext}'. Allowed: {', '.join(sorted(ALLOWED_LOGO_EXTS))}"
        )

    stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", pathlib.Path(base).stem).strip("_-")[:48] or "logo"
    with _lock:
        kits = _load_unlocked()
        kit_idx = -1
        for i, item in enumerate(kits):
            if _sanitize_id(item.get("id", "")) == safe_kit:
                kit_idx = i
                break
        if kit_idx < 0:
            raise KeyError(f"Brand kit not found: {safe_kit}")

        ASSETS_DIR.mkdir(parents=True, exist_ok=True)
        dest_name = f"{safe_kit}_{stem}{ext}"
        n = 2
        while (ASSETS_DIR / dest_name).exists():
            dest_name = f"{safe_kit}_{stem}_{n}{ext}"
            n += 1
        dest = (ASSETS_DIR / dest_name).resolve()
        if not _is_within(dest, ASSETS_DIR):
            raise ValueError("Invalid asset destination path")

        _atomic_write_bytes(dest, raw_bytes)
        kits[kit_idx]["logo_src"] = dest_name
        _save_unlocked(kits)

    return {
        "ok": True,
        "logo_src": dest_name,
        "url": f"/api/brand_assets/{dest_name}",
    }


def resolve_asset(filename: str) -> pathlib.Path | None:
    """Resolve a brand asset filename strictly inside `ASSETS_DIR`."""
    raw = str(filename or "").replace("\\", "/")
    if "/" in raw or raw in ("", ".", ".."):
        return None
    cand = (ASSETS_DIR / raw).resolve()
    if not _is_within(cand, ASSETS_DIR) or cand == ASSETS_DIR.resolve():
        return None
    if not cand.exists() or not cand.is_file():
        return None
    return cand


def apply_kit_to_project(
    proj: dict[str, Any],
    kit: dict[str, Any],
    add_logo: bool = False,
    update_captions: bool = True,
) -> dict[str, Any]:
    """Apply a brand kit to a CoCut project dict in place and return it."""
    if not isinstance(proj, dict) or not isinstance(kit, dict):
        raise ValueError("Both proj and kit must be dicts")

    proj["brand_kit_id"] = str(kit.get("id") or "")
    meta = proj.setdefault("meta", {})
    if not str(meta.get("client") or "").strip() and kit.get("name"):
        meta["client"] = str(kit["name"])

    meta["brand_colors"] = {
        "primary": str(kit.get("primary") or "#00c1cd"),
        "secondary": str(kit.get("secondary") or "#111114"),
        "text": str(kit.get("text") or "#f1f1f4"),
        "accent": str(kit.get("accent") or kit.get("primary") or "#00c1cd"),
    }

    if update_captions and isinstance(kit.get("caption_style"), dict):
        proj["caption_style"] = copy.deepcopy(kit["caption_style"])

    logo_src = str(kit.get("logo_src") or "").strip()
    if add_logo and logo_src:
        wm = kit.get("watermark") if isinstance(kit.get("watermark"), dict) else {}
        dur = 0.0
        try:
            dur = max(0.0, float(meta.get("vo_len_s") or 0.0))
        except (TypeError, ValueError):
            dur = 0.0
        watermark_item = {
            "id": "brand_watermark",
            "kind": "watermark",
            "label": f"{kit.get('name', 'Brand')} Watermark",
            "src": logo_src,
            "url": f"/api/brand_assets/{logo_src}",
            "position": str(wm.get("position") or "top-right"),
            "opacity": _clamp_float(wm.get("opacity"), 0.0, 1.0, 0.72),
            "scale": _clamp_float(wm.get("scale"), 0.02, 0.5, 0.14),
            "margin": int(round(_clamp_float(wm.get("margin"), 0.0, 200.0, 28.0))),
            "start": 0.0,
            "end": dur,
            "brand_kit_watermark": True,
            "brand_kit_id": str(kit.get("id") or ""),
            "disabled": False,
        }
        graphics = proj.setdefault("graphics", [])
        updated = False
        for i, item in enumerate(graphics):
            if isinstance(item, dict) and (
                item.get("brand_kit_watermark") or item.get("id") == "brand_watermark"
            ):
                graphics[i] = watermark_item
                updated = True
                break
        if not updated:
            graphics.append(watermark_item)

    return proj
