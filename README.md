# CoCut

**CoCut** is a lightweight, local-first **Human + AI hybrid desktop video editor** built with Python (stdlib HTTP + SSE), FFmpeg, and vanilla HTML/CSS/JS — wrapped in a native desktop window via `pywebview` (WebView2 on Windows) or runnable directly in any browser.

No Electron bloat, no cloud lock-in, and no proprietary project binary: every timeline is a clean JSON file that updates live in real time over Server-Sent Events (SSE) while you and your AI assistant edit side by side.

---

## Key Features

- **Real-time Human + AI Hybrid Editing**
  - Dedicated **AI Notes** panel: select one or more clips on the timeline, leave a timestamped note, and share exact clip context (`id`, time range, targets) with any AI agent.
  - Revision-checked JSON API (`GET`/`POST /api/project` with `base_rev`) + live SSE hot-sync and automatic checkpoint backups.
- **Smooth Preview Engine**
  - A/B double-buffered `<video>` preloading, decoded image preloading, and hidden underlay preloading for crisp cuts.
  - Optional local short-GOP proxy streaming (`/api/media?proxy=1`).
  - CapCut-style white Transform Box with circular corner resize handles, bottom-center rotation handle (`Shift`: `15°` snap), and magnetic `1px` cyan snap guides for **X/Y center, edges, and corners** (`Shift`: axis lock, `Alt`: bypass).
- **Multi-Track Timeline**
  - Layered video (`V1` base + `V2+` overlays, adjustments, graphics, text) and multi-lane audio (`VO`, `A1`, `A2+` music/SFX).
  - Cross-lane drag & drop with collision clamping, blade split, dual-edge snapping, beat markers, undo/redo, lock/mute/hide controls, and smooth vertical/horizontal scrolling.
  - Overscanned cached ruler and audio waveforms.
- **Keyframes, Fades & Motion**
  - Keyframes for **Scale, Position, Rotate, and Opacity** with easing curves (`Linear`, `Ease`, `In`, `Out`, `Smooth`, `Hold`) and draggable timeline diamonds with live preview seeking.
  - Smooth S-curve fades (`Smooth`, `Linear`, `Ease In`, `Ease Out`) with curved SVG ramps on clips, drag duration pills, and overlay-aware opacity fading over video backgrounds.
- **Color, FX, Audio & Graphics**
  - Built-in filters, transitions (`A | B` animated previews), effects, speed ramps, chroma key, masks, blend modes, and **6 built-in `.cube` LUTs** (plus custom LUT upload).
  - Color wheels, live video scopes, stereo VU/peak meter, EQ/pan/auto-ducking/voice isolation, and 19 pure-SVG lower-thirds, callouts, shapes, arrows, and badges.
- **Captions, Brand Kits & Multi-Aspect Export**
  - Optional local **`faster-whisper`** transcription, SRT import/export, and word-by-word karaoke captions.
  - Persistent **Brand Kits** and **Pinned Local Folders** inside the Media tab.
  - Multi-aspect-ratio (`16:9`, `9:16`, `1:1`, `4:5`) FFmpeg render queue with automatic `h264_nvenc` → `libx264` fallback.

---

## Requirements

- **Python 3.10+**
- **FFmpeg** & **ffprobe** available on `PATH`
- **Optional:** `pywebview` for the native desktop window, plus `faster-whisper`, `numpy`, `scipy`, `Pillow`, `soundfile`, `opencv-python`, and `rembg` for transcription, beat detection, waveforms, and AI background removal.

---

## Quick Start

```bash
git clone https://github.com/PythonLuvr/cocut.git
cd cocut

# Optional: install desktop wrapper & AI/media extras
pip install -r requirements.txt

# Start the local server (http://127.0.0.1:8787)
python server.py
```

Or launch the native desktop window directly (requires `pywebview`):

```bash
python launch_app.pyw
```

On Windows, you can also run `start.bat`.

---

## Architecture

| File | Purpose |
| --- | --- |
| `server.py` | Local HTTP/1.1 + Range media server, SSE hot-reload & project sync, REST API |
| `projects.py` | Project CRUD, media scanning, waveforms, checkpoints |
| `exporter.py` | Layered FFmpeg export engine (`V1`–`V4`, overlays, LUTs, audio mix, speed curves) |
| `captions_ops.py` | `faster-whisper` transcription, SRT I/O, karaoke word alignment |
| `luts_ops.py` | Built-in `.cube` LUT generation, upload, and filter chain helpers |
| `brand_kits.py` | Brand kit storage and logo assets |
| `render_queue.py` | Thread-safe sequential export queue with SSE progress events |
| `media_ops.py` | Freeze frames, background removal (`rembg`), beat detection |
| `web/state.js` | Central editor state, undo/redo, presets, keyframe/fade easing |
| `web/preview.js` | Double-buffered preview engine, live FX, Transform Box & grid snapping |
| `web/timeline.js` | Multi-lane timeline, waveforms, dragging, snapping, fade & keyframe handles |
| `web/inspector.js` | Right-hand clip inspector, speed ramp, transitions, audio & AI Notes |
| `web/pro_ui.js` | Video scopes, stereo VU meter, color wheels, LUTs, brand kits, render queue |
| `web/graphics_pack.js` | Pure-SVG lower-thirds, callouts, shapes & adjustment layers |
| `web/app.js` | App shell, SSE sync, projects dashboard, modals, shortcuts, tooltips |

---

## License

[MIT](LICENSE)
