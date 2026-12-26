"""Thread-safe sequential batch export queue for CoCut multi-aspect rendering.

Runs queued export jobs one at a time on a single background worker thread so
FFmpeg never thrashes CPU/disk, while streaming live `queue_progress` events
through an optional `broadcast_fn(event_name, payload)` callback.
"""

from __future__ import annotations

import inspect
import threading
import time
import uuid
from typing import Any, Callable

_FINISHED_STATES = {"done", "error", "cancelled"}


class _JobCancelled(Exception):
    """Internal sentinel raised from progress callback when a running job is cancelled."""


class RenderQueue:
    """Sequential background render queue with cancel, clear, and SSE snapshot support."""

    def __init__(
        self,
        export_fn: Callable[..., Any],
        broadcast_fn: Callable[[str, dict[str, Any]], Any] | None = None,
    ) -> None:
        self._export_fn = export_fn
        self._broadcast_fn = broadcast_fn
        self._lock = threading.Lock()
        self._jobs: list[dict[str, Any]] = []
        self._cancel_flags: dict[str, threading.Event] = {}
        self._worker: threading.Thread | None = None
        self._accepts_cancel_event = self._detect_cancel_param(export_fn)

    @staticmethod
    def _detect_cancel_param(fn: Callable[..., Any]) -> bool:
        try:
            sig = inspect.signature(fn)
            return "cancel_event" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            return False

    def _emit_snapshot(self) -> None:
        if self._broadcast_fn is None:
            return
        snap = self.snapshot()
        try:
            self._broadcast_fn("queue_progress", {"jobs": snap})
        except Exception:
            pass

    @staticmethod
    def _public_job(job: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": job["id"],
            "proj_path": job["proj_path"],
            "label": job["label"],
            "aspect_ratio": job["aspect_ratio"],
            "width": job["width"],
            "height": job["height"],
            "fps": job["fps"],
            "codec": job["codec"],
            "crf": job["crf"],
            "format": job["format"],
            "outro_enabled": job["outro_enabled"],
            "audio_only": job["audio_only"],
            "out_path": job["out_path"],
            "status": job["status"],
            "pct": job["pct"],
            "msg": job["msg"],
            "error": job["error"],
            "created_at": job["created_at"],
            "finished_at": job["finished_at"],
        }

    def snapshot(self) -> list[dict[str, Any]]:
        """Return a JSON-safe snapshot list of all jobs in queue order."""
        with self._lock:
            return [self._public_job(j) for j in self._jobs]

    def enqueue(self, proj_path: str, jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Enqueue one or more export job specs and ensure the worker thread is running."""
        now = time.time()
        created: list[dict[str, Any]] = []

        with self._lock:
            for spec in jobs or []:
                if not isinstance(spec, dict):
                    continue
                job_id = f"job_{uuid.uuid4().hex[:8]}"
                width = spec.get("width")
                height = spec.get("height")
                ar = str(spec.get("aspect_ratio") or "")
                fmt = str(spec.get("format") or "mp4").strip().lower() or "mp4"
                audio_only = bool(spec.get("audio_only", False)) or fmt in ("mp3", "wav")
                default_label = (
                    f"Audio ({fmt.upper()})"
                    if audio_only
                    else (ar or (f"{width}x{height}" if width and height else "Export"))
                )
                job = {
                    "id": job_id,
                    "proj_path": str(proj_path),
                    "label": str(spec.get("label") or default_label).strip() or default_label,
                    "aspect_ratio": ar,
                    "width": width,
                    "height": height,
                    "fps": spec.get("fps"),
                    "codec": spec.get("codec"),
                    "crf": spec.get("crf"),
                    "format": fmt,
                    "outro_enabled": spec.get("outro_enabled"),
                    "audio_only": audio_only,
                    "out_path": str(spec.get("out_path") or ""),
                    "status": "queued",
                    "pct": 0.0,
                    "msg": "Queued",
                    "error": "",
                    "created_at": now,
                    "finished_at": None,
                }
                self._jobs.append(job)
                self._cancel_flags[job_id] = threading.Event()
                created.append(self._public_job(job))

            if created and (self._worker is None or not self._worker.is_alive()):
                self._worker = threading.Thread(
                    target=self._run_loop,
                    name="cocut-render-queue",
                    daemon=True,
                )
                self._worker.start()

        if created:
            self._emit_snapshot()
        return created

    def cancel(self, job_id: str) -> bool:
        """Cancel a queued job immediately, or flag a running job for cancellation."""
        changed = False
        with self._lock:
            flag = self._cancel_flags.get(job_id)
            if flag is not None:
                flag.set()
            for job in self._jobs:
                if job["id"] != job_id:
                    continue
                if job["status"] == "queued":
                    job["status"] = "cancelled"
                    job["msg"] = "Cancelled"
                    job["finished_at"] = time.time()
                    changed = True
                elif job["status"] == "running":
                    job["msg"] = "Cancelling..."
                    changed = True
                break
        if changed:
            self._emit_snapshot()
        return changed

    def clear_finished(self) -> int:
        """Remove all `done`, `error`, and `cancelled` jobs from the queue."""
        with self._lock:
            before = len(self._jobs)
            kept: list[dict[str, Any]] = []
            for job in self._jobs:
                if job["status"] in _FINISHED_STATES:
                    self._cancel_flags.pop(job["id"], None)
                else:
                    kept.append(job)
            self._jobs = kept
            removed = before - len(kept)
        if removed:
            self._emit_snapshot()
        return removed

    def _build_overrides(self, job: dict[str, Any]) -> dict[str, Any]:
        overrides: dict[str, Any] = {}
        for key in ("width", "height", "fps", "codec", "crf", "outro_enabled", "aspect_ratio"):
            if job.get(key) is not None and job.get(key) != "":
                overrides[key] = job[key]
        if job.get("format"):
            overrides["format"] = job["format"]
        if job.get("audio_only"):
            overrides["audio_only"] = True
        if job.get("out_path"):
            overrides["export_out"] = job["out_path"]
            overrides["out_path"] = job["out_path"]
        return overrides

    def _pick_next_queued(self) -> tuple[dict[str, Any], threading.Event] | None:
        with self._lock:
            for job in self._jobs:
                if job["status"] != "queued":
                    continue
                flag = self._cancel_flags.setdefault(job["id"], threading.Event())
                if flag.is_set():
                    job["status"] = "cancelled"
                    job["msg"] = "Cancelled"
                    job["finished_at"] = time.time()
                    continue
                job["status"] = "running"
                job["pct"] = 0.0
                job["msg"] = "Starting..."
                return dict(job), flag
            return None

    def _run_loop(self) -> None:
        while True:
            picked = self._pick_next_queued()
            if picked is None:
                # Re-check under lock right before exiting so an enqueue can't be stranded.
                with self._lock:
                    has_more = any(j["status"] == "queued" for j in self._jobs)
                    if not has_more:
                        self._worker = None
                        break
                continue

            job_snap, cancel_flag = picked
            job_id = job_snap["id"]
            self._emit_snapshot()

            last_emit = [0.0]
            last_pct = [-1.0]

            def progress_cb(pct: float, msg: str = "") -> None:
                if cancel_flag.is_set():
                    raise _JobCancelled()
                try:
                    p = round(max(0.0, min(100.0, float(pct))), 1)
                except (TypeError, ValueError):
                    p = 0.0
                now = time.monotonic()
                with self._lock:
                    for j in self._jobs:
                        if j["id"] == job_id:
                            j["pct"] = p
                            if msg:
                                j["msg"] = str(msg)
                            break
                if (now - last_emit[0]) >= 0.15 or abs(p - last_pct[0]) >= 1.0 or p >= 100.0:
                    last_emit[0] = now
                    last_pct[0] = p
                    self._emit_snapshot()

            overrides = self._build_overrides(job_snap)
            try:
                kwargs: dict[str, Any] = {"progress_cb": progress_cb, "overrides": overrides}
                if self._accepts_cancel_event:
                    kwargs["cancel_event"] = cancel_flag
                result = self._export_fn(job_snap["proj_path"], **kwargs)
                if cancel_flag.is_set():
                    raise _JobCancelled()
                with self._lock:
                    for j in self._jobs:
                        if j["id"] == job_id:
                            j["status"] = "done"
                            j["pct"] = 100.0
                            j["msg"] = "Export complete"
                            if isinstance(result, str) and result:
                                j["out_path"] = result
                            j["finished_at"] = time.time()
                            break
            except _JobCancelled:
                with self._lock:
                    for j in self._jobs:
                        if j["id"] == job_id:
                            j["status"] = "cancelled"
                            j["msg"] = "Cancelled"
                            j["finished_at"] = time.time()
                            break
            except Exception as exc:
                with self._lock:
                    for j in self._jobs:
                        if j["id"] == job_id:
                            j["status"] = "error"
                            j["msg"] = f"Failed: {exc}"
                            j["error"] = str(exc)
                            j["finished_at"] = time.time()
                            break

            self._emit_snapshot()
