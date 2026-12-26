"""3D `.cube` LUT library, procedural starter LUTs, and FFmpeg color balance builder.

Stores `.cube` files under `<editor>/luts/`. All six starter LUTs are generated
procedurally at 17x17x17 with vectorized numpy transforms and atomic writes.
Full-resolution user `.cube` files (up to 15 MB) are preserved on disk for
FFmpeg `lut3d=`, while browser previews downsample grids larger than 17^3.
"""

from __future__ import annotations

import math
import os
import pathlib
import re
import threading
import time
from typing import Any

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
LUTS_DIR = HERE / "luts"
LUTS_DIR.mkdir(parents=True, exist_ok=True)

MAX_LUT_BYTES = 15 * 1024 * 1024  # 15 MB
BUILTIN_SIZE = 17
PREVIEW_MAX_SIZE = 17

_lock = threading.RLock()

BUILTIN_LUTS: dict[str, str] = {
    "teal_orange": "Teal & Orange",
    "warm_film": "Warm Film",
    "clean_contrast": "Clean Contrast",
    "cool_editorial": "Cool Editorial",
    "vintage_fade": "Vintage Fade",
    "bw_punch": "B&W Punch",
}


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


def _sanitize_lut_id(raw: str) -> str:
    stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(raw or "").strip().lower()).strip("_-")
    return stem[:64]


def _luma(rgb: np.ndarray) -> np.ndarray:
    """Perceptual Rec.709 luminance preserving trailing channel dim."""
    return (0.2126 * rgb[..., 0:1] + 0.7152 * rgb[..., 1:2] + 0.0722 * rgb[..., 2:3])


def _s_curve(x: np.ndarray, strength: float = 0.25) -> np.ndarray:
    """Smooth filmic S-curve anchored at 0 and 1."""
    c = np.clip(x, 0.0, 1.0)
    smooth = c * c * (3.0 - 2.0 * c)
    return np.clip(c * (1.0 - strength) + smooth * strength, 0.0, 1.0)


def _saturate(rgb: np.ndarray, factor: float) -> np.ndarray:
    lum = _luma(rgb)
    return np.clip(lum + (rgb - lum) * factor, 0.0, 1.0)


def _build_identity_grid(size: int) -> np.ndarray:
    """Return (N, N, N, 3) grid in Adobe `.cube` order: outer B, middle G, inner R."""
    axis = np.linspace(0.0, 1.0, size, dtype=np.float64)
    bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
    return np.stack([rr, gg, bb], axis=-1)


def _transform_teal_orange(rgb: np.ndarray) -> np.ndarray:
    c = _s_curve(rgb, 0.36)
    lum = _luma(c)
    # Shadow teal mask peaks in deep-to-mid shadows; highlight orange peaks in skin/highs.
    sh_mask = np.clip(1.0 - lum * 1.45, 0.0, 1.0) ** 1.35
    hi_mask = np.clip((lum - 0.32) / 0.68, 0.0, 1.0) ** 1.15
    out = c.copy()
    out += sh_mask * np.array([-0.085, 0.025, 0.095])
    out += hi_mask * np.array([0.095, 0.022, -0.075])
    # Gentle filmic toe & roll-off.
    out = out * 0.985 + 0.008
    out = _saturate(out, 1.14)
    return np.clip(out, 0.0, 1.0)


def _transform_warm_film(rgb: np.ndarray) -> np.ndarray:
    c = _s_curve(rgb, 0.28)
    lum = _luma(c)
    sh_mask = np.clip(1.0 - lum * 1.3, 0.0, 1.0)
    hi_mask = np.clip(lum, 0.0, 1.0) ** 0.85
    out = c.copy()
    out += sh_mask * np.array([0.022, 0.012, -0.018])
    out += hi_mask * np.array([0.068, 0.026, -0.052])
    # Creamy lifted blacks and gentle shoulder compression.
    out = 0.028 + 0.945 * out
    out = _saturate(out, 1.08)
    return np.clip(out, 0.0, 1.0)


def _transform_clean_contrast(rgb: np.ndarray) -> np.ndarray:
    c = _s_curve(rgb, 0.42)
    # Slight neutral micro-contrast around midpoint without hue shift.
    c = (c - 0.5) * 1.04 + 0.5
    out = _saturate(np.clip(c, 0.0, 1.0), 1.07)
    return np.clip(out, 0.0, 1.0)


def _transform_cool_editorial(rgb: np.ndarray) -> np.ndarray:
    c = _s_curve(rgb, 0.26)
    lum = _luma(c)
    sh_mask = np.clip(1.0 - lum * 1.25, 0.0, 1.0)
    hi_mask = np.clip((lum - 0.45) / 0.55, 0.0, 1.0)
    out = c.copy()
    out += sh_mask * np.array([-0.048, -0.008, 0.065])
    out += hi_mask * np.array([-0.022, 0.005, 0.032])
    out = 0.012 + 0.972 * out
    out = _saturate(out, 0.86)
    return np.clip(out, 0.0, 1.0)


def _transform_vintage_fade(rgb: np.ndarray) -> np.ndarray:
    c = _s_curve(rgb, 0.16)
    lum = _luma(c)
    sh_mask = np.clip(1.0 - lum * 1.4, 0.0, 1.0)
    hi_mask = np.clip((lum - 0.35) / 0.65, 0.0, 1.0)
    out = c.copy()
    # Slight olive-teal shadow tint and faded warm cream highlights.
    out += sh_mask * np.array([0.012, 0.026, -0.008])
    out += hi_mask * np.array([0.055, 0.028, -0.045])
    out = _saturate(out, 0.72)
    # Matte lifted black floor & soft ceiling.
    out = 0.065 + 0.865 * out
    return np.clip(out, 0.0, 1.0)


def _transform_bw_punch(rgb: np.ndarray) -> np.ndarray:
    # Weighted slightly toward red/green for flattering skin and crisp skies.
    lum = 0.29 * rgb[..., 0:1] + 0.59 * rgb[..., 1:2] + 0.12 * rgb[..., 2:3]
    punched = _s_curve(lum, 0.58)
    punched = np.clip((punched - 0.5) * 1.12 + 0.5, 0.0, 1.0)
    # Subtle deep-black anchor with crisp bright highlights.
    punched = np.power(punched, 1.04)
    return np.repeat(np.clip(punched, 0.0, 1.0), 3, axis=-1)


_BUILTIN_TRANSFORMS = {
    "teal_orange": _transform_teal_orange,
    "warm_film": _transform_warm_film,
    "clean_contrast": _transform_clean_contrast,
    "cool_editorial": _transform_cool_editorial,
    "vintage_fade": _transform_vintage_fade,
    "bw_punch": _transform_bw_punch,
}


def _format_cube(title: str, size: int, grid_rgb: np.ndarray) -> str:
    flat = np.clip(grid_rgb, 0.0, 1.0).reshape(-1, 3)
    lines = [
        f'TITLE "{title}"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
        "",
    ]
    lines.extend(f"{r:.6f} {g:.6f} {b:.6f}" for r, g, b in flat)
    return "\n".join(lines) + "\n"


def _read_cube_header(path: pathlib.Path) -> tuple[str, int]:
    """Read TITLE and LUT_3D_SIZE cheaply without parsing all table triplets."""
    title = path.stem.replace("_", " ").title()
    size = 0
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for _ in range(64):
            line = f.readline()
            if not line:
                break
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            upper = s.upper()
            if upper.startswith("TITLE"):
                rest = s[5:].strip().strip('"').strip("'")
                if rest:
                    title = rest
            elif upper.startswith("LUT_3D_SIZE"):
                parts = s.split()
                if len(parts) >= 2:
                    try:
                        size = int(parts[1])
                    except ValueError:
                        size = 0
                break
    return title, size


def _parse_cube_text(text: str) -> tuple[str, int, np.ndarray]:
    """Validate and parse a `.cube` file text into (title, size, (N,N,N,3) array)."""
    title = ""
    size = 0
    domain_min = np.array([0.0, 0.0, 0.0], dtype=np.float64)
    domain_max = np.array([1.0, 1.0, 1.0], dtype=np.float64)
    values: list[float] = []

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        upper = line.upper()
        if upper.startswith("TITLE"):
            title = line[5:].strip().strip('"').strip("'")
            continue
        if upper.startswith("LUT_3D_SIZE"):
            parts = line.split()
            if len(parts) < 2:
                raise ValueError("Invalid LUT_3D_SIZE header")
            size = int(parts[1])
            if size < 2 or size > 129:
                raise ValueError(f"Unsupported LUT_3D_SIZE: {size}")
            continue
        if upper.startswith("LUT_1D_SIZE"):
            raise ValueError("Only 3D .cube LUTs (LUT_3D_SIZE) are supported")
        if upper.startswith("DOMAIN_MIN"):
            parts = line.split()
            if len(parts) != 4:
                raise ValueError("Invalid DOMAIN_MIN header")
            domain_min = np.array([float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float64)
            continue
        if upper.startswith("DOMAIN_MAX"):
            parts = line.split()
            if len(parts) != 4:
                raise ValueError("Invalid DOMAIN_MAX header")
            domain_max = np.array([float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float64)
            continue

        parts = line.split()
        if len(parts) != 3:
            raise ValueError(f"Invalid LUT triplet line: {line[:80]}")
        r, g, b = float(parts[0]), float(parts[1]), float(parts[2])
        if not (math.isfinite(r) and math.isfinite(g) and math.isfinite(b)):
            raise ValueError("LUT contains non-finite float values")
        values.extend((r, g, b))

    if size <= 0:
        raise ValueError("Missing LUT_3D_SIZE header")
    expected = size * size * size * 3
    if len(values) != expected:
        raise ValueError(
            f"Expected {size**3} RGB triplets ({expected} values), got {len(values) // 3}"
        )

    arr = np.asarray(values, dtype=np.float64).reshape(size, size, size, 3)
    span = domain_max - domain_min
    if np.all(span > 1e-6) and (
        not np.allclose(domain_min, 0.0) or not np.allclose(domain_max, 1.0)
    ):
        arr = (arr - domain_min) / span
    arr = np.clip(arr, 0.0, 1.0)
    return title, size, arr


def _downsample_lut_trilinear(grid: np.ndarray, target_size: int) -> np.ndarray:
    """Downsample a (N, N, N, 3) cube (B, G, R order) to target_size^3 via trilinear interp."""
    n = grid.shape[0]
    if n <= target_size:
        return grid
    coords = np.linspace(0.0, float(n - 1), target_size, dtype=np.float64)
    cb, cg, cr = np.meshgrid(coords, coords, coords, indexing="ij")

    b0 = np.floor(cb).astype(np.int32)
    g0 = np.floor(cg).astype(np.int32)
    r0 = np.floor(cr).astype(np.int32)
    b1 = np.minimum(b0 + 1, n - 1)
    g1 = np.minimum(g0 + 1, n - 1)
    r1 = np.minimum(r0 + 1, n - 1)

    fb = (cb - b0)[..., None]
    fg = (cg - g0)[..., None]
    fr = (cr - r0)[..., None]

    c000 = grid[b0, g0, r0]
    c001 = grid[b0, g0, r1]
    c010 = grid[b0, g1, r0]
    c011 = grid[b0, g1, r1]
    c100 = grid[b1, g0, r0]
    c101 = grid[b1, g0, r1]
    c110 = grid[b1, g1, r0]
    c111 = grid[b1, g1, r1]

    c00 = c000 * (1.0 - fr) + c001 * fr
    c01 = c010 * (1.0 - fr) + c011 * fr
    c10 = c100 * (1.0 - fr) + c101 * fr
    c11 = c110 * (1.0 - fr) + c111 * fr

    c0 = c00 * (1.0 - fg) + c01 * fg
    c1 = c10 * (1.0 - fg) + c11 * fg
    return np.clip(c0 * (1.0 - fb) + c1 * fb, 0.0, 1.0)


def ensure_builtin_luts() -> list[dict[str, Any]]:
    """Generate any missing built-in 17x17x17 starter `.cube` LUT files."""
    with _lock:
        LUTS_DIR.mkdir(parents=True, exist_ok=True)
        base_grid = None
        for lut_id, name in BUILTIN_LUTS.items():
            dest = LUTS_DIR / f"{lut_id}.cube"
            if dest.exists() and dest.stat().st_size > 0:
                continue
            if base_grid is None:
                base_grid = _build_identity_grid(BUILTIN_SIZE)
            transformed = _BUILTIN_TRANSFORMS[lut_id](base_grid)
            _atomic_write_text(dest, _format_cube(name, BUILTIN_SIZE, transformed))
    return list_luts()


def list_luts() -> list[dict[str, Any]]:
    """List built-in and uploaded `.cube` LUT metadata."""
    with _lock:
        LUTS_DIR.mkdir(parents=True, exist_ok=True)
        for lut_id, name in BUILTIN_LUTS.items():
            dest = LUTS_DIR / f"{lut_id}.cube"
            if not dest.exists() or dest.stat().st_size == 0:
                base_grid = _build_identity_grid(BUILTIN_SIZE)
                transformed = _BUILTIN_TRANSFORMS[lut_id](base_grid)
                _atomic_write_text(dest, _format_cube(name, BUILTIN_SIZE, transformed))

        builtins_out: list[dict[str, Any]] = []
        custom_out: list[dict[str, Any]] = []

        files = sorted(LUTS_DIR.glob("*.cube"), key=lambda p: p.name.lower())
        by_id = {p.stem: p for p in files}

        for lut_id, label in BUILTIN_LUTS.items():
            p = by_id.pop(lut_id, None)
            if p is None:
                continue
            title, size = _read_cube_header(p)
            builtins_out.append(
                {
                    "id": lut_id,
                    "name": label or title,
                    "size": size or BUILTIN_SIZE,
                    "path": str(p.resolve()),
                    "builtin": True,
                }
            )

        for lut_id, p in sorted(by_id.items(), key=lambda kv: kv[0].lower()):
            title, size = _read_cube_header(p)
            custom_out.append(
                {
                    "id": lut_id,
                    "name": title or lut_id.replace("_", " ").title(),
                    "size": size,
                    "path": str(p.resolve()),
                    "builtin": False,
                }
            )
        return builtins_out + custom_out


def get_lut_path(lut_id: str) -> pathlib.Path | None:
    """Resolve a LUT ID safely to an existing `.cube` Path strictly inside `LUTS_DIR`."""
    safe = _sanitize_lut_id(lut_id)
    if not safe or safe != str(lut_id or "").strip().lower():
        # Reject traversal or unexpected characters cleanly.
        return None
    cand = (LUTS_DIR / f"{safe}.cube").resolve()
    if not _is_within(cand, LUTS_DIR) or cand == LUTS_DIR.resolve():
        return None
    if not cand.exists() or not cand.is_file():
        return None
    return cand


def parse_cube_lut(path: str | pathlib.Path) -> dict[str, Any]:
    """Validate and parse a `.cube` LUT into compact preview JSON data.

    Grids larger than 17^3 are trilinearly downsampled to 17^3 for fast browser
    preview while keeping the full `.cube` file on disk for FFmpeg `lut3d=`.
    """
    p = pathlib.Path(path)
    if not p.exists() or not p.is_file():
        raise FileNotFoundError(f"LUT file not found: {p}")
    text = p.read_text(encoding="utf-8", errors="strict")
    title, _orig_size, grid = _parse_cube_text(text)
    preview = _downsample_lut_trilinear(grid, PREVIEW_MAX_SIZE)
    preview_size = int(preview.shape[0])
    flat = np.round(preview.reshape(-1), 4).tolist()
    lut_id = p.stem
    name = BUILTIN_LUTS.get(lut_id) or title or lut_id.replace("_", " ").title()
    return {
        "id": lut_id,
        "name": name,
        "size": preview_size,
        "data": flat,
    }


def save_uploaded_lut(filename: str, raw_bytes: bytes) -> dict[str, Any]:
    """Validate and atomically save an uploaded `.cube` 3D LUT file."""
    base = os.path.basename(str(filename or "").replace("\\", "/")).strip()
    ext = pathlib.Path(base).suffix.lower()
    if ext != ".cube":
        raise ValueError("Only .cube 3D LUT files are supported")
    if not raw_bytes:
        raise ValueError("Uploaded LUT file is empty")
    if len(raw_bytes) > MAX_LUT_BYTES:
        raise ValueError(f"LUT file exceeds {MAX_LUT_BYTES // (1024 * 1024)} MB limit")

    text = raw_bytes.decode("utf-8", errors="strict")
    title, size, _grid = _parse_cube_text(text)

    stem_id = _sanitize_lut_id(pathlib.Path(base).stem) or "custom_lut"
    with _lock:
        LUTS_DIR.mkdir(parents=True, exist_ok=True)
        lut_id = stem_id
        n = 2
        while lut_id in BUILTIN_LUTS or (LUTS_DIR / f"{lut_id}.cube").exists():
            lut_id = f"{stem_id}_{n}"
            n += 1
        dest = (LUTS_DIR / f"{lut_id}.cube").resolve()
        if not _is_within(dest, LUTS_DIR):
            raise ValueError("Invalid destination path")
        _atomic_write_text(dest, text)

    return {
        "id": lut_id,
        "name": title or pathlib.Path(base).stem.replace("_", " ").strip() or lut_id,
        "size": size,
        "path": str(dest),
        "builtin": False,
    }


def delete_lut(lut_id: str) -> dict[str, Any]:
    """Delete a user-uploaded LUT safely while protecting built-in LUTs."""
    safe = _sanitize_lut_id(lut_id)
    if not safe or safe != str(lut_id or "").strip().lower():
        return {"ok": False, "error": "Invalid LUT ID"}
    if safe in BUILTIN_LUTS:
        return {"ok": False, "error": "Built-in starter LUTs cannot be deleted"}
    with _lock:
        target = get_lut_path(safe)
        if target is None:
            return {"ok": False, "error": "LUT not found"}
        target.unlink()
    return {"ok": True, "id": safe}


def build_colorbalance_filter(wheels: dict[str, Any] | None) -> str:
    """Convert lift/gamma/gain color wheels (-1..1 RGB) to FFmpeg `colorbalance=`."""
    if not isinstance(wheels, dict):
        return ""
    mapping = (
        ("lift", ("rs", "gs", "bs")),
        ("gamma", ("rm", "gm", "bm")),
        ("gain", ("rh", "gh", "bh")),
    )
    parts: list[str] = []
    for wheel_key, channels in mapping:
        triplet = wheels.get(wheel_key)
        if not isinstance(triplet, (list, tuple)) or len(triplet) != 3:
            continue
        for ch_name, raw_val in zip(channels, triplet):
            try:
                val = float(raw_val)
            except (TypeError, ValueError):
                continue
            if not math.isfinite(val):
                continue
            val = max(-1.0, min(1.0, val))
            if abs(val) > 1e-4:
                parts.append(f"{ch_name}={val:.4f}")
    if not parts:
        return ""
    return "colorbalance=" + ":".join(parts)
