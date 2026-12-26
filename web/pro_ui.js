// CoCut Pro UI Modules: Live Video Scopes, Stereo VU/Peak Meter, Color Wheels & 3D LUTs,
// Brand Kits Manager, Render Queue & Multi-Aspect Batch Pack, Enhanced Captions Client.
// Self-contained module matching CoCut's CapCut Desktop dark neutral + electric cyan theme.
window.ProUI = (() => {
  'use strict';

  const CSS_ID = 'cocut-pro-ui-css';
  const S = () => window.EditorState;

  function escHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function toast(msg) {
    try {
      if (S()?.showToast) S().showToast(msg);
      else console.info('[ProUI]', msg);
    } catch {
      console.info('[ProUI]', msg);
    }
  }

  function getProjectId() {
    const st = S()?.state;
    return st?.project?.id || st?.activeProjectId || st?.project?.meta?.id || '';
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function round3(v) {
    return Math.round(v * 1000) / 1000;
  }

  function isTypingTarget(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, opts);
    let data = {};
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      try { data = await res.json(); } catch {}
    } else {
      const text = await res.text().catch(() => '');
      if (text) {
        try { data = JSON.parse(text); } catch { data = { text }; }
      }
    }
    return { ok: res.ok && data.ok !== false, status: res.status, data };
  }

  function isMissingEndpoint(status) {
    return status === 404 || status === 405 || status === 501;
  }

  // ---------------------------------------------------------------------------
  // Scoped CSS injection (runs once)
  // ---------------------------------------------------------------------------
  function injectStyles() {
    if (document.getElementById(CSS_ID)) return;
    const style = document.createElement('style');
    style.id = CSS_ID;
    style.textContent = `
/* CoCut Pro UI scoped styles */
.pui-scopes {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 268px;
  z-index: 42;
  background: rgba(14, 14, 16, 0.92);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 6px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
  color: var(--text, #f1f1f4);
  font-family: "Inter", "Segoe UI", system-ui, sans-serif;
  user-select: none;
  overflow: hidden;
}
.pui-scopes-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  background: var(--panel, #17171a);
  border-bottom: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  cursor: move;
}
.pui-scopes-title {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--ink-2, #a2a2ad);
}
.pui-scopes-actions { display: inline-flex; align-items: center; gap: 3px; }
.pui-ico-btn {
  width: 20px; height: 18px;
  display: inline-flex; align-items: center; justify-content: center;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 3px;
  color: var(--ink-2, #a2a2ad);
  font-size: 10.5px;
  cursor: pointer;
  padding: 0;
}
.pui-ico-btn:hover { background: var(--surface, #1f1f24); color: var(--text, #f1f1f4); border-color: var(--line, rgba(255,255,255,0.08)); }
.pui-scopes-modes {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
  padding: 5px 6px 4px;
  background: var(--panel, #17171a);
}
.pui-mode-btn {
  background: var(--surface, #1f1f24);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  color: var(--ink-2, #a2a2ad);
  border-radius: 3px;
  padding: 3px 4px;
  font-size: 9.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 80ms, color 80ms, border-color 80ms;
}
.pui-mode-btn:hover { color: var(--text, #f1f1f4); }
.pui-mode-btn.active {
  background: rgba(0, 193, 205, 0.16);
  border-color: var(--accent, #00c1cd);
  color: var(--accent-hi, #24d5e0);
  font-weight: 600;
}
.pui-scopes-body {
  position: relative;
  padding: 5px 6px 6px;
  background: #0a0a0c;
}
.pui-scopes.is-collapsed .pui-scopes-modes,
.pui-scopes.is-collapsed .pui-scopes-body { display: none; }
.pui-scope-canvas {
  display: block;
  width: 100%;
  height: 128px;
  border-radius: 3px;
  background: #070709;
}
.pui-scope-empty {
  position: absolute;
  inset: 5px 6px 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  color: rgba(241, 241, 244, 0.45);
  pointer-events: none;
  letter-spacing: 0.02em;
}

/* Stereo VU / Peak Meter */
.pui-vu {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 5px 4px;
  background: var(--bg, #0e0e10);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 4px;
  user-select: none;
  width: 38px;
  flex: 0 0 38px;
}
.pui-vu.is-hidden { display: none !important; }
.pui-vu-clips {
  display: flex;
  gap: 3px;
  width: 100%;
  justify-content: center;
}
.pui-vu-clip {
  width: 9px;
  height: 5px;
  border-radius: 1.5px;
  background: #232328;
  border: 1px solid rgba(255, 255, 255, 0.08);
  cursor: pointer;
  transition: background-color 60ms, box-shadow 60ms;
}
.pui-vu-clip.lit {
  background: #ef4444;
  border-color: #f87171;
  box-shadow: 0 0 6px rgba(239, 68, 68, 0.75);
}
.pui-vu-canvas {
  display: block;
  width: 28px;
  height: 112px;
}
.pui-vu-lbls {
  display: flex;
  justify-content: space-around;
  width: 100%;
  font-size: 8px;
  font-weight: 600;
  color: var(--ink-2, #a2a2ad);
  font-variant-numeric: tabular-nums;
}

/* Color Wheels + LUT Picker */
.pui-grade-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 0;
}
.pui-cw-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.pui-sec-lbl {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--ink-2, #a2a2ad);
}
.pui-link-btn {
  background: transparent;
  border: none;
  color: var(--accent-hi, #24d5e0);
  font-size: 10px;
  font-weight: 500;
  cursor: pointer;
  padding: 0;
}
.pui-link-btn:hover { text-decoration: underline; }
.pui-cw-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  align-items: start;
}
.pui-cw-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.pui-cw-title {
  font-size: 9.5px;
  font-weight: 600;
  color: var(--text, #f1f1f4);
}
.pui-cw-canvas {
  width: 86px;
  height: 86px;
  border-radius: 50%;
  cursor: crosshair;
  touch-action: none;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14), 0 2px 8px rgba(0, 0, 0, 0.35);
}
.pui-cw-readout {
  font-size: 8.5px;
  color: var(--ink-2, #a2a2ad);
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  letter-spacing: -0.02em;
}
.pui-lut-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 8px;
  border-top: 1px solid var(--line, rgba(255, 255, 255, 0.08));
}
.pui-lut-row {
  display: flex;
  align-items: center;
  gap: 5px;
}
.pui-lut-sel {
  flex: 1;
  min-width: 0;
  background: var(--input-bg, #232329);
  color: var(--text, #f1f1f4);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 4px;
  padding: 5px 7px;
  font-size: 11px;
  outline: none;
}
.pui-lut-sel:focus { border-color: var(--accent, #00c1cd); }
.pui-lut-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-height: 76px;
  overflow-y: auto;
}
.pui-lut-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 3px 6px;
  background: var(--surface, #1f1f24);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 3px;
  color: var(--ink-2, #a2a2ad);
  font-size: 9.5px;
  cursor: pointer;
}
.pui-lut-chip:hover { color: var(--text, #f1f1f4); border-color: rgba(255, 255, 255, 0.2); }
.pui-lut-chip.active {
  background: rgba(0, 193, 205, 0.16);
  border-color: var(--accent, #00c1cd);
  color: var(--accent-hi, #24d5e0);
  font-weight: 600;
}
.pui-lut-chip-del {
  background: transparent;
  border: none;
  color: rgba(241, 241, 244, 0.45);
  font-size: 10px;
  line-height: 1;
  padding: 0 1px;
  cursor: pointer;
}
.pui-lut-chip-del:hover { color: #ef4444; }
.pui-slider-row {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr) 36px;
  align-items: center;
  gap: 7px;
  font-size: 10.5px;
  color: var(--ink-2, #a2a2ad);
}
.pui-range {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 3px;
  border-radius: 99px;
  background: linear-gradient(90deg, var(--accent, #00c1cd) var(--fill, 100%), rgba(255,255,255,0.14) var(--fill, 100%));
  outline: none;
  cursor: pointer;
}
.pui-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 11px; height: 11px;
  border-radius: 50%;
  background: #f1f1f4;
  border: 1.5px solid var(--accent, #00c1cd);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.45);
}
.pui-val {
  text-align: right;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--text, #f1f1f4);
}
.pui-hint {
  font-size: 9.5px;
  color: var(--ink-2, #a2a2ad);
  opacity: 0.78;
}

/* Shared Modal Shell */
.pui-modal-bg {
  position: fixed;
  inset: 0;
  z-index: 140;
  background: rgba(0, 0, 0, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
}
.pui-modal {
  width: min(820px, 95vw);
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: var(--panel, #17171a);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.65);
  overflow: hidden;
  color: var(--text, #f1f1f4);
}
.pui-modal.narrow { width: min(680px, 95vw); }
.pui-modal.sm { width: min(440px, 92vw); }
.pui-modal-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 15px;
  border-bottom: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  font-size: 13px;
  font-weight: 600;
}
.pui-modal-body {
  padding: 14px 15px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
}
.pui-modal-ftr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 15px;
  border-top: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  background: rgba(14, 14, 16, 0.45);
}
.pui-btn-row { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pui-btn {
  padding: 5px 10px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--line, rgba(255, 255, 255, 0.1));
  background: var(--surface, #1f1f24);
  color: var(--text, #f1f1f4);
  transition: background-color 80ms, border-color 80ms;
}
.pui-btn:hover { background: #27272e; border-color: rgba(255, 255, 255, 0.18); }
.pui-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.pui-btn.primary {
  background: var(--accent, #00c1cd);
  border-color: var(--accent, #00c1cd);
  color: #061416;
  font-weight: 600;
}
.pui-btn.primary:hover { background: var(--accent-hi, #24d5e0); border-color: var(--accent-hi, #24d5e0); }
.pui-btn.cyan {
  background: rgba(0, 193, 205, 0.16);
  border-color: rgba(0, 193, 205, 0.45);
  color: var(--accent-hi, #24d5e0);
}
.pui-btn.cyan:hover { background: rgba(0, 193, 205, 0.25); }
.pui-btn.danger {
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.35);
  color: #f87171;
}
.pui-btn.danger:hover { background: rgba(239, 68, 68, 0.22); }
.pui-btn.sm { padding: 3px 7px; font-size: 10px; }

.pui-input, .pui-select, .pui-textarea {
  width: 100%;
  background: var(--input-bg, #232329);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.1));
  border-radius: 4px;
  color: var(--text, #f1f1f4);
  padding: 5px 8px;
  font-size: 11px;
  font-family: inherit;
  outline: none;
}
.pui-input:focus, .pui-select:focus, .pui-textarea:focus { border-color: var(--accent, #00c1cd); }
.pui-textarea { min-height: 54px; resize: vertical; }
.pui-field { display: flex; flex-direction: column; gap: 4px; font-size: 10px; color: var(--ink-2, #a2a2ad); min-width: 0; }
.pui-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
.pui-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.pui-check { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--text, #f1f1f4); cursor: pointer; }
.pui-check input { accent-color: var(--accent, #00c1cd); }

/* Brand Kits layout */
.pui-bk-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 14px;
  min-height: 360px;
}
.pui-bk-sidebar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-right: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  padding-right: 12px;
}
.pui-bk-list { display: flex; flex-direction: column; gap: 4px; overflow-y: auto; max-height: 370px; }
.pui-bk-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 8px;
  border-radius: 5px;
  background: var(--surface, #1f1f24);
  border: 1px solid transparent;
  cursor: pointer;
  text-align: left;
  color: var(--text, #f1f1f4);
}
.pui-bk-item:hover { background: #27272e; }
.pui-bk-item.active { border-color: var(--accent, #00c1cd); background: rgba(0, 193, 205, 0.12); }
.pui-bk-item-name { font-size: 11.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pui-bk-item-sub { font-size: 9.5px; color: var(--ink-2, #a2a2ad); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pui-swatch-dots { display: flex; gap: 4px; }
.pui-sdot { width: 10px; height: 10px; border-radius: 50%; border: 1px solid rgba(255,255,255,0.2); }
.pui-bk-editor { display: flex; flex-direction: column; gap: 11px; }
.pui-color-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
.pui-color-cell {
  display: flex; flex-direction: column; gap: 3px; align-items: stretch;
  font-size: 9.5px; color: var(--ink-2, #a2a2ad);
}
.pui-color-input {
  -webkit-appearance: none; appearance: none;
  width: 100%; height: 28px;
  padding: 2px;
  background: var(--input-bg, #232329);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.12));
  border-radius: 4px;
  cursor: pointer;
}
.pui-color-input::-webkit-color-swatch-wrapper { padding: 0; }
.pui-color-input::-webkit-color-swatch { border: none; border-radius: 2px; }
.pui-logo-box {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 10px;
  padding: 9px;
  background: var(--bg, #0e0e10);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 5px;
  align-items: center;
}
.pui-logo-prev {
  width: 92px; height: 64px;
  border-radius: 4px;
  background: repeating-conic-gradient(#1b1b1f 0% 25%, #141417 0% 50%) 50% / 12px 12px;
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  font-size: 9.5px;
  color: var(--ink-2, #a2a2ad);
}
.pui-logo-prev img { max-width: 100%; max-height: 100%; object-fit: contain; }

/* Render Queue Modal */
.pui-pack-card {
  padding: 11px;
  background: var(--bg, #0e0e10);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 6px;
  margin-bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.pui-pack-aspects {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}
.pui-aspect-opt {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 8px;
  background: var(--surface, #1f1f24);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 4px;
  cursor: pointer;
}
.pui-aspect-opt:hover { border-color: rgba(0, 193, 205, 0.45); }
.pui-aspect-opt input { accent-color: var(--accent, #00c1cd); margin-top: 2px; }
.pui-aspect-opt strong { display: block; font-size: 11px; color: var(--text, #f1f1f4); }
.pui-aspect-opt span { display: block; font-size: 9.5px; color: var(--ink-2, #a2a2ad); }
.pui-queue-list { display: flex; flex-direction: column; gap: 7px; }
.pui-job-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  background: var(--surface, #1f1f24);
  border: 1px solid var(--line, rgba(255, 255, 255, 0.08));
  border-radius: 5px;
}
.pui-job-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pui-job-title { font-size: 11.5px; font-weight: 600; color: var(--text, #f1f1f4); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pui-job-sub { font-size: 10px; color: var(--ink-2, #a2a2ad); }
.pui-badge {
  font-size: 9.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 2px 6px;
  border-radius: 99px;
  white-space: nowrap;
}
.pui-badge.queued { background: rgba(255,255,255,0.08); color: var(--ink-2, #a2a2ad); }
.pui-badge.running { background: rgba(0, 193, 205, 0.18); color: var(--accent-hi, #24d5e0); }
.pui-badge.done { background: rgba(34, 197, 94, 0.18); color: #4ade80; }
.pui-badge.error { background: rgba(239, 68, 68, 0.18); color: #f87171; }
.pui-badge.cancelled { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
.pui-pbar { width: 100%; height: 4px; background: rgba(255,255,255,0.08); border-radius: 99px; overflow: hidden; }
.pui-pfill { height: 100%; background: var(--accent, #00c1cd); transition: width 140ms ease; }
.pui-pfill.done { background: #22c55e; }
.pui-pfill.error { background: #ef4444; }
.pui-pfill.cancelled { background: #f59e0b; }
.pui-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 11px;
  color: var(--ink-2, #a2a2ad);
  border: 1px dashed var(--line, rgba(255, 255, 255, 0.12));
  border-radius: 5px;
}

@media (max-width: 720px) {
  .pui-bk-layout { grid-template-columns: 1fr; }
  .pui-bk-sidebar { border-right: none; border-bottom: 1px solid var(--line, rgba(255,255,255,0.08)); padding-right: 0; padding-bottom: 10px; }
  .pui-color-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .pui-pack-aspects { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`;
    document.head.appendChild(style);
  }

  // ===========================================================================
  // 1. LIVE VIDEO SCOPES (Luma Waveform, RGB Histogram, RGB Parade)
  // ===========================================================================
  const SCOPE_W = 160;
  const SCOPE_H = 90;
  const SCOPE_INTERVAL_MS = 72; // ~13.9 fps only while open; 0 overhead when closed

  const scopeState = {
    el: null,
    canvas: null,
    ctx: null,
    emptyEl: null,
    sampleCanvas: null,
    sampleCtx: null,
    mode: 'waveform', // 'waveform' | 'histogram' | 'parade'
    open: false,
    collapsed: false,
    rafId: null,
    lastSampleTs: 0,
    host: null,
  };

  function getActiveFrameSource() {
    const isVisible = el => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.02) return false;
      return true;
    };
    const vidReady = v => isVisible(v) && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0;

    const vidIns = document.getElementById('vid-ins');
    if (vidReady(vidIns)) return { el: vidIns, w: vidIns.videoWidth, h: vidIns.videoHeight };

    const imgStage = document.getElementById('img-stage');
    if (isVisible(imgStage) && imgStage.complete && imgStage.naturalWidth > 0) {
      return { el: imgStage, w: imgStage.naturalWidth, h: imgStage.naturalHeight };
    }

    const vidA = document.getElementById('vid-a');
    const vidB = document.getElementById('vid-b');
    const readyA = vidReady(vidA);
    const readyB = vidReady(vidB);
    if (readyA && readyB) {
      const opA = parseFloat(getComputedStyle(vidA).opacity || '1');
      const opB = parseFloat(getComputedStyle(vidB).opacity || '1');
      return opB >= opA ? { el: vidB, w: vidB.videoWidth, h: vidB.videoHeight } : { el: vidA, w: vidA.videoWidth, h: vidA.videoHeight };
    }
    if (readyA) return { el: vidA, w: vidA.videoWidth, h: vidA.videoHeight };
    if (readyB) return { el: vidB, w: vidB.videoWidth, h: vidB.videoHeight };
    return null;
  }

  function ensureSampleCanvas() {
    if (!scopeState.sampleCanvas) {
      scopeState.sampleCanvas = document.createElement('canvas');
      scopeState.sampleCanvas.width = SCOPE_W;
      scopeState.sampleCanvas.height = SCOPE_H;
      scopeState.sampleCtx = scopeState.sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
  }

  function drawScopeGraticule(ctx, w, h, parade = false) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.font = '8px ui-monospace, Consolas, monospace';
    ctx.fillStyle = 'rgba(241,241,244,0.34)';
    const levels = [0, 0.25, 0.5, 0.75, 1];
    const labels = ['100', '75', '50', '25', '0'];
    for (let i = 0; i < levels.length; i++) {
      const y = Math.round(4 + levels[i] * (h - 8)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      if (i > 0 && i < levels.length - 1) {
        ctx.fillText(labels[i], 3, y - 2);
      }
    }
    if (parade) {
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      const t1 = Math.floor(w / 3) + 0.5;
      const t2 = Math.floor((w * 2) / 3) + 0.5;
      ctx.beginPath();
      ctx.moveTo(t1, 0); ctx.lineTo(t1, h);
      ctx.moveTo(t2, 0); ctx.lineTo(t2, h);
      ctx.stroke();
    }
    ctx.restore();
  }

  function renderLumaWaveform(ctx, w, h, data) {
    ctx.fillStyle = '#070709';
    ctx.fillRect(0, 0, w, h);
    const img = ctx.createImageData(w, h);
    const out = img.data;
    // Accumulation intensity buffer
    const counts = new Uint16Array(w * h);
    const scaleX = w / SCOPE_W;
    const usableH = h - 8;

    for (let x = 0; x < SCOPE_W; x++) {
      const dx = Math.min(w - 1, Math.floor(x * scaleX));
      for (let y = 0; y < SCOPE_H; y++) {
        const idx = (y * SCOPE_W + x) * 4;
        const luma = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
        const dy = Math.min(h - 1, Math.max(0, Math.round(4 + (1 - luma / 255) * usableH)));
        counts[dy * w + dx]++;
      }
    }
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i];
      if (!c) continue;
      const k = Math.min(1, c / 11);
      const o = i * 4;
      // Phosphor-cyan (#00d2de) ramp brightening to near-white at high density
      out[o] = Math.round(k > 0.65 ? (k - 0.65) * 420 : 0);
      out[o + 1] = Math.round(72 + k * 183);
      out[o + 2] = Math.round(90 + k * 165);
      out[o + 3] = Math.min(255, Math.round(75 + k * 180));
    }
    ctx.putImageData(img, 0, 0);
    drawScopeGraticule(ctx, w, h, false);
  }

  function renderRgbHistogram(ctx, w, h, data) {
    ctx.fillStyle = '#070709';
    ctx.fillRect(0, 0, w, h);
    drawScopeGraticule(ctx, w, h, false);

    const binsR = new Uint32Array(256);
    const binsG = new Uint32Array(256);
    const binsB = new Uint32Array(256);
    const binsL = new Uint32Array(256);
    const n = SCOPE_W * SCOPE_H;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const l = Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b));
      binsR[r]++; binsG[g]++; binsB[b]++; binsL[l]++;
    }
    let maxV = 1;
    for (let i = 2; i < 254; i++) {
      if (binsR[i] > maxV) maxV = binsR[i];
      if (binsG[i] > maxV) maxV = binsG[i];
      if (binsB[i] > maxV) maxV = binsB[i];
      if (binsL[i] > maxV) maxV = binsL[i];
    }
    maxV = Math.max(maxV, n * 0.015);

    const drawCurve = (bins, stroke, fill) => {
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * w;
        const norm = Math.sqrt(Math.min(1, bins[i] / maxV));
        const y = h - 3 - norm * (h - 10);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.1;
      ctx.stroke();
    };

    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    drawCurve(binsR, 'rgba(248,113,113,0.9)', 'rgba(239,68,68,0.22)');
    drawCurve(binsG, 'rgba(74,222,128,0.9)', 'rgba(34,197,94,0.22)');
    drawCurve(binsB, 'rgba(96,165,250,0.95)', 'rgba(59,130,246,0.24)');
    ctx.globalCompositeOperation = 'source-over';
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * w;
      const norm = Math.sqrt(Math.min(1, binsL[i] / maxV));
      const y = h - 3 - norm * (h - 10);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = 'rgba(241,241,244,0.75)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  function renderRgbParade(ctx, w, h, data) {
    ctx.fillStyle = '#070709';
    ctx.fillRect(0, 0, w, h);
    const img = ctx.createImageData(w, h);
    const out = img.data;
    const third = Math.floor(w / 3);
    const usableH = h - 8;
    const countsR = new Uint16Array(third * h);
    const countsG = new Uint16Array(third * h);
    const countsB = new Uint16Array(third * h);

    for (let x = 0; x < SCOPE_W; x++) {
      const dx = Math.min(third - 1, Math.floor((x / SCOPE_W) * third));
      for (let y = 0; y < SCOPE_H; y++) {
        const o = (y * SCOPE_W + x) * 4;
        const yr = Math.min(h - 1, Math.max(0, Math.round(4 + (1 - data[o] / 255) * usableH)));
        const yg = Math.min(h - 1, Math.max(0, Math.round(4 + (1 - data[o + 1] / 255) * usableH)));
        const yb = Math.min(h - 1, Math.max(0, Math.round(4 + (1 - data[o + 2] / 255) * usableH)));
        countsR[yr * third + dx]++;
        countsG[yg * third + dx]++;
        countsB[yb * third + dx]++;
      }
    }

    const paint = (counts, offsetX, cr, cg, cb) => {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < third; x++) {
          const c = counts[y * third + x];
          if (!c) continue;
          const k = Math.min(1, c / 8);
          const oo = (y * w + (offsetX + x)) * 4;
          out[oo] = Math.round(cr * (0.35 + 0.65 * k));
          out[oo + 1] = Math.round(cg * (0.35 + 0.65 * k));
          out[oo + 2] = Math.round(cb * (0.35 + 0.65 * k));
          out[oo + 3] = Math.min(255, Math.round(90 + 165 * k));
        }
      }
    };
    paint(countsR, 0, 255, 76, 76);
    paint(countsG, third, 68, 232, 128);
    paint(countsB, third * 2, 74, 158, 255);
    ctx.putImageData(img, 0, 0);
    drawScopeGraticule(ctx, w, h, true);
  }

  function showScopeEmpty(label) {
    if (scopeState.ctx && scopeState.canvas) {
      scopeState.ctx.fillStyle = '#070709';
      scopeState.ctx.fillRect(0, 0, scopeState.canvas.width, scopeState.canvas.height);
      drawScopeGraticule(scopeState.ctx, scopeState.canvas.width, scopeState.canvas.height, scopeState.mode === 'parade');
    }
    if (scopeState.emptyEl) {
      scopeState.emptyEl.textContent = label || 'No frame';
      scopeState.emptyEl.style.display = 'flex';
    }
  }

  function sampleAndDrawScope() {
    if (!scopeState.open || scopeState.collapsed || !scopeState.canvas || !scopeState.ctx) return;
    const src = getActiveFrameSource();
    if (!src) {
      showScopeEmpty('No frame');
      return;
    }
    ensureSampleCanvas();
    let imgData;
    try {
      scopeState.sampleCtx.clearRect(0, 0, SCOPE_W, SCOPE_H);
      scopeState.sampleCtx.drawImage(src.el, 0, 0, SCOPE_W, SCOPE_H);
      imgData = scopeState.sampleCtx.getImageData(0, 0, SCOPE_W, SCOPE_H).data;
    } catch {
      showScopeEmpty('No frame (protected)');
      return;
    }
    if (scopeState.emptyEl) scopeState.emptyEl.style.display = 'none';
    const w = scopeState.canvas.width;
    const h = scopeState.canvas.height;
    if (scopeState.mode === 'histogram') renderRgbHistogram(scopeState.ctx, w, h, imgData);
    else if (scopeState.mode === 'parade') renderRgbParade(scopeState.ctx, w, h, imgData);
    else renderLumaWaveform(scopeState.ctx, w, h, imgData);
  }

  function scopeTick(ts) {
    if (!scopeState.open || scopeState.collapsed) {
      scopeState.rafId = null;
      return;
    }
    if (ts - scopeState.lastSampleTs >= SCOPE_INTERVAL_MS) {
      scopeState.lastSampleTs = ts;
      sampleAndDrawScope();
    }
    scopeState.rafId = requestAnimationFrame(scopeTick);
  }

  function startScopeLoop() {
    if (!scopeState.open || scopeState.collapsed) return;
    if (scopeState.rafId !== null) return;
    scopeState.lastSampleTs = 0;
    scopeState.rafId = requestAnimationFrame(scopeTick);
  }

  function stopScopeLoop() {
    if (scopeState.rafId !== null) {
      cancelAnimationFrame(scopeState.rafId);
      scopeState.rafId = null;
    }
  }

  function makeDraggable(panel, handle, host) {
    let dragging = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    handle.addEventListener('pointerdown', ev => {
      if (ev.target.closest('button')) return;
      dragging = true;
      const hostRect = host.getBoundingClientRect();
      const rect = panel.getBoundingClientRect();
      startX = ev.clientX;
      startY = ev.clientY;
      origLeft = rect.left - hostRect.left;
      origTop = rect.top - hostRect.top;
      panel.style.right = 'auto';
      panel.style.left = `${origLeft}px`;
      panel.style.top = `${origTop}px`;
      handle.setPointerCapture?.(ev.pointerId);
      ev.preventDefault();
    });

    const onMove = ev => {
      if (!dragging) return;
      const hostRect = host.getBoundingClientRect();
      const maxL = Math.max(0, hostRect.width - panel.offsetWidth);
      const maxT = Math.max(0, hostRect.height - panel.offsetHeight);
      const nx = clamp(origLeft + (ev.clientX - startX), 0, maxL);
      const ny = clamp(origTop + (ev.clientY - startY), 0, maxT);
      panel.style.left = `${Math.round(nx)}px`;
      panel.style.top = `${Math.round(ny)}px`;
    };
    const onUp = () => { dragging = false; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function mountScopes(stageContainer) {
    injectStyles();
    const host = stageContainer || document.querySelector('.stage-canvas') || document.getElementById('preview-stage') || document.body;
    if (scopeState.el && scopeState.host === host) return scopeState.el;
    if (scopeState.el) scopeState.el.remove();

    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }

    const panel = document.createElement('div');
    panel.className = 'pui-scopes';
    panel.id = 'pui-scopes-overlay';
    panel.style.display = scopeState.open ? 'block' : 'none';
    panel.innerHTML = `
      <div class="pui-scopes-hdr" data-role="drag">
        <span class="pui-scopes-title">Scopes</span>
        <div class="pui-scopes-actions">
          <button class="pui-ico-btn" data-role="collapse" type="button" title="Collapse / Expand">▾</button>
          <button class="pui-ico-btn" data-role="close" type="button" title="Close scopes">✕</button>
        </div>
      </div>
      <div class="pui-scopes-modes">
        <button class="pui-mode-btn${scopeState.mode === 'waveform' ? ' active' : ''}" data-mode="waveform" type="button">Waveform</button>
        <button class="pui-mode-btn${scopeState.mode === 'histogram' ? ' active' : ''}" data-mode="histogram" type="button">Histogram</button>
        <button class="pui-mode-btn${scopeState.mode === 'parade' ? ' active' : ''}" data-mode="parade" type="button">Parade</button>
      </div>
      <div class="pui-scopes-body">
        <canvas class="pui-scope-canvas" width="256" height="128"></canvas>
        <div class="pui-scope-empty">No frame</div>
      </div>
    `;

    host.appendChild(panel);
    scopeState.host = host;
    scopeState.el = panel;
    scopeState.canvas = panel.querySelector('.pui-scope-canvas');
    scopeState.ctx = scopeState.canvas.getContext('2d');
    scopeState.emptyEl = panel.querySelector('.pui-scope-empty');

    panel.querySelectorAll('[data-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        scopeState.mode = btn.dataset.mode;
        panel.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('active', b === btn));
        sampleAndDrawScope();
      });
    });

    const collapseBtn = panel.querySelector('[data-role="collapse"]');
    collapseBtn.addEventListener('click', () => {
      scopeState.collapsed = !scopeState.collapsed;
      panel.classList.toggle('is-collapsed', scopeState.collapsed);
      collapseBtn.textContent = scopeState.collapsed ? '▸' : '▾';
      if (scopeState.collapsed) stopScopeLoop();
      else startScopeLoop();
    });

    panel.querySelector('[data-role="close"]').addEventListener('click', () => {
      setScopesVisible(false);
    });

    makeDraggable(panel, panel.querySelector('[data-role="drag"]'), host);
    if (scopeState.open && !scopeState.collapsed) startScopeLoop();
    return panel;
  }

  function setScopesVisible(on) {
    injectStyles();
    if (!scopeState.el) mountScopes();
    scopeState.open = !!on;
    if (scopeState.el) scopeState.el.style.display = scopeState.open ? 'block' : 'none';
    if (scopeState.open && !scopeState.collapsed) startScopeLoop();
    else stopScopeLoop();
    return scopeState.open;
  }

  function toggleScopes(stageContainer) {
    if (stageContainer && scopeState.host !== stageContainer) mountScopes(stageContainer);
    return setScopesVisible(!scopeState.open);
  }

  function isScopesOpen() {
    return scopeState.open;
  }

  // ===========================================================================
  // 2. LIVE STEREO VU / PEAK AUDIO METER
  // ===========================================================================
  const vuState = {
    el: null,
    canvas: null,
    ctx: null,
    clipL: null,
    clipR: null,
    visible: false,
    rafId: null,
    audioCtx: null,
    masterGain: null,
    splitter: null,
    analyserL: null,
    analyserR: null,
    bufL: null,
    bufR: null,
    lastTryAttachTs: 0,
    levelDbL: -48,
    levelDbR: -48,
    peakDbL: -48,
    peakDbR: -48,
    peakTimeL: 0,
    peakTimeR: 0,
    clipLitL: false,
    clipLitR: false,
    lastFrameTs: 0,
  };

  function linToDb(v) {
    if (!v || v < 1e-5) return -60;
    return 20 * Math.log10(v);
  }

  function dbToNorm(db) {
    return clamp((db + 48) / 48, 0, 1);
  }

  function attachAudioContext(ctx, masterGain) {
    if (!ctx || !masterGain) return false;
    if (vuState.audioCtx === ctx && vuState.masterGain === masterGain && vuState.splitter) return true;
    try {
      // Disconnect any previous tap cleanly
      if (vuState.splitter) {
        try { vuState.splitter.disconnect(); } catch {}
      }
      const splitter = ctx.createChannelSplitter(2);
      const analyserL = ctx.createAnalyser();
      const analyserR = ctx.createAnalyser();
      analyserL.fftSize = 512;
      analyserR.fftSize = 512;
      analyserL.smoothingTimeConstant = 0;
      analyserR.smoothingTimeConstant = 0;

      masterGain.connect(splitter);
      splitter.connect(analyserL, 0);
      splitter.connect(analyserR, 1);

      vuState.audioCtx = ctx;
      vuState.masterGain = masterGain;
      vuState.splitter = splitter;
      vuState.analyserL = analyserL;
      vuState.analyserR = analyserR;
      vuState.bufL = new Float32Array(analyserL.fftSize);
      vuState.bufR = new Float32Array(analyserR.fftSize);
      return true;
    } catch {
      return false;
    }
  }

  function tryAttachFromPreview(now) {
    if (vuState.analyserL && vuState.audioCtx?.state !== 'closed') return;
    if (now - vuState.lastTryAttachTs < 800) return;
    vuState.lastTryAttachTs = now;
    const res = window.PreviewEngine?.getMasterAudio?.();
    if (!res) return;
    const ctx = res.audioCtx || res.ctx || res.context;
    const gain = res.masterGain || res.gain || res.node;
    if (ctx && gain) attachAudioContext(ctx, gain);
  }

  function sampleChannelDb(analyser, buf) {
    if (!analyser || !buf) return { rmsDb: -60, peakDb: -60 };
    if (typeof analyser.getFloatTimeDomainData === 'function') {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < buf.length; i++) {
        const s = buf[i];
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / buf.length);
      return { rmsDb: linToDb(rms), peakDb: linToDb(peak) };
    }
    return { rmsDb: -60, peakDb: -60 };
  }

  function buildVuGradient(ctx, h) {
    const g = ctx.createLinearGradient(0, h, 0, 0);
    g.addColorStop(0.0, '#22c55e');   // -48 dB
    g.addColorStop(0.55, '#00c1cd');  // ~-21 dB
    g.addColorStop(0.83, '#f59e0b');  // ~-8 dB
    g.addColorStop(0.95, '#ef4444');  // ~-2 dB
    g.addColorStop(1.0, '#ef4444');   // 0 dB
    return g;
  }

  function drawVu(now) {
    if (!vuState.visible || !vuState.canvas || !vuState.ctx) {
      vuState.rafId = null;
      return;
    }
    const dt = vuState.lastFrameTs ? Math.min(0.1, (now - vuState.lastFrameTs) / 1000) : 0.016;
    vuState.lastFrameTs = now;

    tryAttachFromPreview(now);

    let targetL = -48, targetR = -48;
    let peakSampleL = -48, peakSampleR = -48;
    if (vuState.analyserL && vuState.audioCtx?.state === 'running') {
      const l = sampleChannelDb(vuState.analyserL, vuState.bufL);
      const r = sampleChannelDb(vuState.analyserR, vuState.bufR);
      targetL = Math.max(-48, l.rmsDb);
      targetR = Math.max(-48, r.rmsDb);
      peakSampleL = l.peakDb;
      peakSampleR = r.peakDb;
    }

    // Smooth ballistic attack / falloff (fast attack, ~24 dB/s release)
    const fall = 26 * dt;
    vuState.levelDbL = targetL > vuState.levelDbL ? vuState.levelDbL + (targetL - vuState.levelDbL) * 0.65 : Math.max(-48, vuState.levelDbL - fall);
    vuState.levelDbR = targetR > vuState.levelDbR ? vuState.levelDbR + (targetR - vuState.levelDbR) * 0.65 : Math.max(-48, vuState.levelDbR - fall);

    // 1.2s peak-hold tick line
    const HOLD_MS = 1200;
    const instantL = Math.max(targetL, peakSampleL);
    const instantR = Math.max(targetR, peakSampleR);
    if (instantL >= vuState.peakDbL) {
      vuState.peakDbL = clamp(instantL, -48, 0);
      vuState.peakTimeL = now;
    } else if (now - vuState.peakTimeL > HOLD_MS) {
      vuState.peakDbL = Math.max(vuState.levelDbL, vuState.peakDbL - 18 * dt);
    }
    if (instantR >= vuState.peakDbR) {
      vuState.peakDbR = clamp(instantR, -48, 0);
      vuState.peakTimeR = now;
    } else if (now - vuState.peakTimeR > HOLD_MS) {
      vuState.peakDbR = Math.max(vuState.levelDbR, vuState.peakDbR - 18 * dt);
    }

    if (peakSampleL >= -0.3) {
      vuState.clipLitL = true;
      vuState.clipL?.classList.add('lit');
    }
    if (peakSampleR >= -0.3) {
      vuState.clipLitR = true;
      vuState.clipR?.classList.add('lit');
    }

    const ctx = vuState.ctx;
    const w = vuState.canvas.width;
    const h = vuState.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle track wells
    const barW = 7;
    const xL = 3;
    const xR = w - 3 - barW;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fillRect(xL, 0, barW, h);
    ctx.fillRect(xR, 0, barW, h);

    // dB scale ticks (0, -6, -12, -24, -36)
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    for (const db of [-6, -12, -24, -36]) {
      const y = Math.round((1 - dbToNorm(db)) * (h - 1));
      ctx.fillRect(xL + barW + 1, y, 4, 1);
    }

    const grad = buildVuGradient(ctx, h);
    const hL = Math.round(dbToNorm(vuState.levelDbL) * h);
    const hR = Math.round(dbToNorm(vuState.levelDbR) * h);
    if (hL > 0) {
      ctx.fillStyle = grad;
      ctx.fillRect(xL, h - hL, barW, hL);
    }
    if (hR > 0) {
      ctx.fillStyle = grad;
      ctx.fillRect(xR, h - hR, barW, hR);
    }

    // Peak-hold white ticks
    ctx.fillStyle = '#f1f1f4';
    if (vuState.peakDbL > -47.5) {
      const pyL = Math.max(0, Math.min(h - 2, Math.round((1 - dbToNorm(vuState.peakDbL)) * h)));
      ctx.fillRect(xL, pyL, barW, 2);
    }
    if (vuState.peakDbR > -47.5) {
      const pyR = Math.max(0, Math.min(h - 2, Math.round((1 - dbToNorm(vuState.peakDbR)) * h)));
      ctx.fillRect(xR, pyR, barW, 2);
    }

    vuState.rafId = requestAnimationFrame(drawVu);
  }

  function startVuLoop() {
    if (!vuState.visible || !vuState.canvas || vuState.rafId !== null) return;
    vuState.lastFrameTs = 0;
    vuState.rafId = requestAnimationFrame(drawVu);
  }

  function stopVuLoop() {
    if (vuState.rafId !== null) {
      cancelAnimationFrame(vuState.rafId);
      vuState.rafId = null;
    }
  }

  function mountVuMeter(container) {
    injectStyles();
    if (!container) return null;
    if (vuState.el && vuState.el.parentElement === container) return vuState.el;
    if (vuState.el) vuState.el.remove();

    const wrap = document.createElement('div');
    wrap.className = 'pui-vu' + (vuState.visible ? '' : ' is-hidden');
    wrap.title = 'Stereo VU / Peak Meter (-48 to 0 dB). Click red clip LED to reset.';
    wrap.innerHTML = `
      <div class="pui-vu-clips">
        <span class="pui-vu-clip" data-ch="L" title="Left clip indicator"></span>
        <span class="pui-vu-clip" data-ch="R" title="Right clip indicator"></span>
      </div>
      <canvas class="pui-vu-canvas" width="28" height="112"></canvas>
      <div class="pui-vu-lbls"><span>L</span><span>R</span></div>
    `;
    container.appendChild(wrap);

    vuState.el = wrap;
    vuState.canvas = wrap.querySelector('.pui-vu-canvas');
    vuState.ctx = vuState.canvas.getContext('2d');
    vuState.clipL = wrap.querySelector('[data-ch="L"]');
    vuState.clipR = wrap.querySelector('[data-ch="R"]');

    const resetClips = () => {
      vuState.clipLitL = false;
      vuState.clipLitR = false;
      vuState.clipL?.classList.remove('lit');
      vuState.clipR?.classList.remove('lit');
    };
    vuState.clipL?.addEventListener('click', resetClips);
    vuState.clipR?.addEventListener('click', resetClips);

    if (vuState.visible) startVuLoop();
    return wrap;
  }

  function setVuVisible(on) {
    vuState.visible = !!on;
    if (vuState.el) vuState.el.classList.toggle('is-hidden', !vuState.visible);
    if (vuState.visible) startVuLoop();
    else stopVuLoop();
    return vuState.visible;
  }

  function toggleVu() {
    return setVuVisible(!vuState.visible);
  }

  // ===========================================================================
  // 3. COLOR WHEELS (Lift / Gamma / Gain) & .cube 3D LUT LIBRARY
  // ===========================================================================
  const SQRT3 = Math.sqrt(3);
  const lutListCache = { items: null, loadedAt: 0 };
  const lutDataCache = new Map();
  const lutInflight = new Map();

  function hsvToRgb(h, s, v) {
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    switch (i % 6) {
      case 0: return [v, t, p];
      case 1: return [q, v, p];
      case 2: return [p, v, t];
      case 3: return [p, q, v];
      case 4: return [t, p, v];
      default: return [v, p, q];
    }
  }

  // Exact invertible mapping between unit-disk vector (dx, dy) and zero-sum RGB [-1..1]
  function diskToRgb(dx, dy) {
    return [
      round3(clamp(dx, -1, 1)),
      round3(clamp(-0.5 * dx + (SQRT3 / 2) * dy, -1, 1)),
      round3(clamp(-0.5 * dx - (SQRT3 / 2) * dy, -1, 1)),
    ];
  }

  function rgbToDisk(rgb) {
    const r = Number(rgb?.[0] || 0);
    const g = Number(rgb?.[1] || 0);
    const b = Number(rgb?.[2] || 0);
    let dx = (2 / 3) * (r - 0.5 * g - 0.5 * b);
    let dy = (g - b) / SQRT3;
    const mag = Math.hypot(dx, dy);
    if (mag > 1) { dx /= mag; dy /= mag; }
    return [dx, dy];
  }

  function paintWheelCanvas(canvas, rgbVec) {
    const cssSize = 86;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.round(cssSize * dpr);
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    const ctx = canvas.getContext('2d');
    const c = px / 2;
    const rad = px / 2 - 2 * dpr;

    // Cache static HSV disc bitmap per size
    if (!canvas._discImg || canvas._discPx !== px) {
      const off = document.createElement('canvas');
      off.width = px;
      off.height = px;
      const octx = off.getContext('2d');
      const img = octx.createImageData(px, px);
      const d = img.data;
      for (let y = 0; y < px; y++) {
        for (let x = 0; x < px; x++) {
          const dx = (x - c) / rad;
          const dy = -(y - c) / rad;
          const r2 = dx * dx + dy * dy;
          if (r2 > 1.03) continue;
          const sat = Math.min(1, Math.sqrt(r2));
          let hue = Math.atan2(dy, dx) / (Math.PI * 2);
          if (hue < 0) hue += 1;
          const [rr, gg, bb] = hsvToRgb(hue, sat * 0.88, 0.92);
          // Darken slightly toward center for neutral CapCut dark-wheel feel
          const val = 0.22 + 0.78 * Math.pow(sat, 0.85);
          const aa = r2 <= 1 ? 255 : Math.max(0, Math.round((1.03 - r2) / 0.03 * 255));
          const o = (y * px + x) * 4;
          d[o] = Math.round(rr * 255 * val);
          d[o + 1] = Math.round(gg * 255 * val);
          d[o + 2] = Math.round(bb * 255 * val);
          d[o + 3] = aa;
        }
      }
      octx.putImageData(img, 0, 0);
      // Crosshair axes
      octx.strokeStyle = 'rgba(255,255,255,0.16)';
      octx.lineWidth = Math.max(1, dpr * 0.7);
      octx.beginPath();
      octx.moveTo(c - rad, c); octx.lineTo(c + rad, c);
      octx.moveTo(c, c - rad); octx.lineTo(c, c + rad);
      octx.stroke();
      canvas._discImg = off;
      canvas._discPx = px;
    }

    ctx.clearRect(0, 0, px, px);
    ctx.drawImage(canvas._discImg, 0, 0);

    // Draw puck reticle
    const [dx, dy] = rgbToDisk(rgbVec);
    const rx = c + dx * (rad - 4 * dpr);
    const ry = c - dy * (rad - 4 * dpr);

    // Line from center to puck when offset
    if (Math.hypot(dx, dy) > 0.04) {
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = Math.max(1, dpr * 0.85);
      ctx.beginPath();
      ctx.moveTo(c, c);
      ctx.lineTo(rx, ry);
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(rx, ry, 5 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = '#0e0e10';
    ctx.fill();
    ctx.lineWidth = 1.8 * dpr;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }

  function formatWheelReadout(rgb) {
    const f = v => {
      const n = Number(v || 0);
      const s = (n >= 0 ? '+' : '') + n.toFixed(2);
      return s;
    };
    return `${f(rgb[0])} ${f(rgb[1])} ${f(rgb[2])}`;
  }

  function normalizeWheels(raw) {
    const fix = arr => (Array.isArray(arr) && arr.length >= 3)
      ? [round3(clamp(Number(arr[0]) || 0, -1, 1)), round3(clamp(Number(arr[1]) || 0, -1, 1)), round3(clamp(Number(arr[2]) || 0, -1, 1))]
      : [0, 0, 0];
    return {
      lift: fix(raw?.lift),
      gamma: fix(raw?.gamma),
      gain: fix(raw?.gain),
    };
  }

  function cloneWheels(w) {
    return { lift: [...w.lift], gamma: [...w.gamma], gain: [...w.gain] };
  }

  // Locate a clip inside the live project by ID so undo-safe S.mutate() edits the canonical copy
  function findProjectClip(p, clipId) {
    if (!p || !clipId) return null;
    for (const k of ['shots', 'pip_windows', 'inserts']) {
      const found = (p[k] || []).find(c => c.id === clipId);
      if (found) return found;
    }
    return null;
  }

  function commitWheels(clip, prevWheels, nextWheels, onChange) {
    const st = S();
    if (st?.mutate && clip?.id) {
      // Restore pre-drag state right before mutate so undo stack snapshots the original values
      clip.color_wheels = cloneWheels(prevWheels);
      st.mutate(p => {
        const target = findProjectClip(p, clip.id) || clip;
        target.color_wheels = cloneWheels(nextWheels);
      }, 'edit', true);
      clip.color_wheels = cloneWheels(nextWheels);
    } else {
      clip.color_wheels = cloneWheels(nextWheels);
    }
    if (typeof onChange === 'function') onChange(cloneWheels(nextWheels));
  }

  function parseCubeText(text) {
    const lines = String(text || '').split(/\r?\n/);
    let size = 0;
    let domainMin = [0, 0, 0];
    let domainMax = [1, 1, 1];
    const values = [];
    for (let raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('TITLE')) continue;
      if (line.startsWith('LUT_3D_SIZE')) {
        size = parseInt(line.split(/\s+/)[1], 10) || 0;
        continue;
      }
      if (line.startsWith('DOMAIN_MIN')) {
        const parts = line.split(/\s+/).slice(1).map(Number);
        if (parts.length === 3 && parts.every(Number.isFinite)) domainMin = parts;
        continue;
      }
      if (line.startsWith('DOMAIN_MAX')) {
        const parts = line.split(/\s+/).slice(1).map(Number);
        if (parts.length === 3 && parts.every(Number.isFinite)) domainMax = parts;
        continue;
      }
      const parts = line.split(/\s+/);
      if (parts.length >= 3) {
        const r = parseFloat(parts[0]);
        const g = parseFloat(parts[1]);
        const b = parseFloat(parts[2]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          values.push(r, g, b);
        }
      }
    }
    if (!size) {
      const cube = Math.round(Math.cbrt(values.length / 3));
      if (cube >= 2 && cube * cube * cube * 3 === values.length) size = cube;
    }
    if (size < 2 || values.length < size * size * size * 3) return null;
    return {
      size,
      domainMin,
      domainMax,
      data: new Float32Array(values.slice(0, size * size * size * 3)),
    };
  }

  async function getLutsList(force = false) {
    if (!force && lutListCache.items && Date.now() - lutListCache.loadedAt < 30000) {
      return { items: lutListCache.items, unavailable: false };
    }
    try {
      const { ok, status, data } = await apiJson('/api/luts');
      if (!ok) {
        return { items: [], unavailable: isMissingEndpoint(status), error: data.error || `HTTP ${status}` };
      }
      const raw = Array.isArray(data) ? data : (data.luts || data.items || []);
      const items = raw.map(it => (typeof it === 'string' ? { id: it, name: it, builtin: false } : {
        id: it.id || it.lut_id || it.name,
        name: it.name || it.label || it.title || it.id,
        builtin: !!(it.builtin || it.is_builtin || it.source === 'builtin'),
        url: it.url || it.file_url || '',
        size: it.size || 0,
      })).filter(it => it.id);
      lutListCache.items = items;
      lutListCache.loadedAt = Date.now();
      return { items, unavailable: false };
    } catch (err) {
      return { items: [], unavailable: true, error: err.message };
    }
  }

  function invalidateLutCache(lutId) {
    if (lutId) {
      lutDataCache.delete(lutId);
      lutInflight.delete(lutId);
    } else {
      lutDataCache.clear();
      lutInflight.clear();
    }
    lutListCache.items = null;
  }

  async function loadLutData(lutId) {
    if (!lutId || lutId === 'none') return null;
    if (lutDataCache.has(lutId)) return lutDataCache.get(lutId);
    if (lutInflight.has(lutId)) return lutInflight.get(lutId);

    const p = (async () => {
      const enc = encodeURIComponent(lutId);
      const urls = [`/api/luts/${enc}/data`, `/api/luts/${enc}`];
      for (const u of urls) {
        try {
          const res = await fetch(u);
          if (!res.ok) continue;
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const j = await res.json();
            if (j.data && j.size) {
              const parsed = {
                size: Number(j.size),
                domainMin: Array.isArray(j.domain_min) ? j.domain_min : (Array.isArray(j.domainMin) ? j.domainMin : [0, 0, 0]),
                domainMax: Array.isArray(j.domain_max) ? j.domain_max : (Array.isArray(j.domainMax) ? j.domainMax : [1, 1, 1]),
                data: j.data instanceof Float32Array ? j.data : new Float32Array(j.data),
              };
              lutDataCache.set(lutId, parsed);
              return parsed;
            }
            if (typeof j.cube === 'string' || typeof j.content === 'string') {
              const parsed = parseCubeText(j.cube || j.content);
              if (parsed) { lutDataCache.set(lutId, parsed); return parsed; }
            }
          } else {
            const text = await res.text();
            const parsed = parseCubeText(text);
            if (parsed) { lutDataCache.set(lutId, parsed); return parsed; }
          }
        } catch {}
      }
      return null;
    })();

    lutInflight.set(lutId, p);
    try {
      return await p;
    } finally {
      lutInflight.delete(lutId);
    }
  }

  // Trilinear 3D LUT interpolation applied directly to a Canvas ImageData buffer
  function applyLutToImageData(imgData, lut, intensity = 1) {
    if (!imgData || !imgData.data || !lut || !lut.data || !lut.size) return imgData;
    const amt = clamp(Number(intensity), 0, 1);
    if (amt <= 0.001) return imgData;

    const px = imgData.data;
    const N = lut.size;
    const N1 = N - 1;
    const table = lut.data;
    const dMin = lut.domainMin || [0, 0, 0];
    const dMax = lut.domainMax || [1, 1, 1];
    const spanR = (dMax[0] - dMin[0]) || 1;
    const spanG = (dMax[1] - dMin[1]) || 1;
    const spanB = (dMax[2] - dMin[2]) || 1;
    const inv255 = 1 / 255;
    const invAmt = 1 - amt;
    const strideG = N * 3;
    const strideB = N * N * 3;

    for (let i = 0; i < px.length; i += 4) {
      const rf = px[i] * inv255;
      const gf = px[i + 1] * inv255;
      const bf = px[i + 2] * inv255;

      const x = clamp((rf - dMin[0]) / spanR, 0, 1) * N1;
      const y = clamp((gf - dMin[1]) / spanG, 0, 1) * N1;
      const z = clamp((bf - dMin[2]) / spanB, 0, 1) * N1;

      const x0 = Math.floor(x); const x1 = x0 < N1 ? x0 + 1 : N1; const fx = x - x0;
      const y0 = Math.floor(y); const y1 = y0 < N1 ? y0 + 1 : N1; const fy = y - y0;
      const z0 = Math.floor(z); const z1 = z0 < N1 ? z0 + 1 : N1; const fz = z - z0;

      const i000 = z0 * strideB + y0 * strideG + x0 * 3;
      const i100 = z0 * strideB + y0 * strideG + x1 * 3;
      const i010 = z0 * strideB + y1 * strideG + x0 * 3;
      const i110 = z0 * strideB + y1 * strideG + x1 * 3;
      const i001 = z1 * strideB + y0 * strideG + x0 * 3;
      const i101 = z1 * strideB + y0 * strideG + x1 * 3;
      const i011 = z1 * strideB + y1 * strideG + x0 * 3;
      const i111 = z1 * strideB + y1 * strideG + x1 * 3;

      // Trilinear interpolation for R, G, B
      const ifx = 1 - fx, ify = 1 - fy, ifz = 1 - fz;
      const w000 = ifx * ify * ifz, w100 = fx * ify * ifz;
      const w010 = ifx * fy * ifz,  w110 = fx * fy * ifz;
      const w001 = ifx * ify * fz,  w101 = fx * ify * fz;
      const w011 = ifx * fy * fz,   w111 = fx * fy * fz;

      const lr = table[i000] * w000 + table[i100] * w100 + table[i010] * w010 + table[i110] * w110
               + table[i001] * w001 + table[i101] * w101 + table[i011] * w011 + table[i111] * w111;
      const lg = table[i000 + 1] * w000 + table[i100 + 1] * w100 + table[i010 + 1] * w010 + table[i110 + 1] * w110
               + table[i001 + 1] * w001 + table[i101 + 1] * w101 + table[i011 + 1] * w011 + table[i111 + 1] * w111;
      const lb = table[i000 + 2] * w000 + table[i100 + 2] * w100 + table[i010 + 2] * w010 + table[i110 + 2] * w110
               + table[i001 + 2] * w001 + table[i101 + 2] * w101 + table[i011 + 2] * w011 + table[i111 + 2] * w111;

      px[i]     = Math.round(clamp(rf * invAmt + lr * amt, 0, 1) * 255);
      px[i + 1] = Math.round(clamp(gf * invAmt + lg * amt, 0, 1) * 255);
      px[i + 2] = Math.round(clamp(bf * invAmt + lb * amt, 0, 1) * 255);
    }
    return imgData;
  }

  function renderColorWheelsAndLut(container, clip, onChange) {
    injectStyles();
    if (!container) return;
    if (!clip) {
      container.innerHTML = '<div class="pui-hint">Select a clip to adjust Color Wheels &amp; LUT.</div>';
      return;
    }

    const wheels = normalizeWheels(clip.color_wheels);
    const curLutId = clip.lut_id || '';
    const curLutInt = Number.isFinite(Number(clip.lut_intensity)) ? clamp(Number(clip.lut_intensity), 0, 1) : 1;
    const pctInt = Math.round(curLutInt * 100);

    container.innerHTML = `
      <div class="pui-grade-wrap">
        <div class="pui-cw-hdr">
          <span class="pui-sec-lbl">Color Wheels</span>
          <button class="pui-link-btn" data-role="cw-reset-all" type="button">Reset All</button>
        </div>
        <div class="pui-cw-grid">
          ${[
            { key: 'lift', label: 'Lift' },
            { key: 'gamma', label: 'Gamma' },
            { key: 'gain', label: 'Gain' },
          ].map(w => `
            <div class="pui-cw-cell" data-wheel="${w.key}">
              <span class="pui-cw-title">${w.label}</span>
              <canvas class="pui-cw-canvas" width="86" height="86" title="Drag to shift ${w.label.toLowerCase()} color. Double-click to reset."></canvas>
              <span class="pui-cw-readout" data-role="readout">${formatWheelReadout(wheels[w.key])}</span>
            </div>
          `).join('')}
        </div>

        <div class="pui-lut-box">
          <div class="pui-cw-hdr">
            <span class="pui-sec-lbl">3D LUT (.cube)</span>
            <button class="pui-btn cyan sm" data-role="lut-import-btn" type="button">+ Import .cube</button>
            <input data-role="lut-file-input" type="file" accept=".cube" style="display:none" />
          </div>
          <div class="pui-lut-row">
            <select class="pui-lut-sel" data-role="lut-sel">
              <option value="">None</option>
            </select>
          </div>
          <div class="pui-lut-chips" data-role="lut-chips"></div>
          <div class="pui-slider-row">
            <span>Intensity</span>
            <input class="pui-range" data-role="lut-intensity" type="range" min="0" max="100" step="1" value="${pctInt}" style="--fill:${pctInt}%" />
            <span class="pui-val" data-role="lut-int-val">${pctInt}%</span>
          </div>
          <div class="pui-hint" data-role="lut-status">Loading LUT library…</div>
        </div>
      </div>
    `;

    // Wire the 3 Color Wheels
    const cellRefs = {};
    container.querySelectorAll('[data-wheel]').forEach(cell => {
      const key = cell.dataset.wheel;
      const canvas = cell.querySelector('canvas');
      const readout = cell.querySelector('[data-role="readout"]');
      cellRefs[key] = { canvas, readout };
      paintWheelCanvas(canvas, wheels[key]);

      let dragging = false;
      let startSnapshot = null;

      const updateFromPointer = ev => {
        const rect = canvas.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const rad = Math.max(1, rect.width / 2 - 4);
        let dx = (ev.clientX - cx) / rad;
        let dy = -(ev.clientY - cy) / rad;
        const mag = Math.hypot(dx, dy);
        if (mag > 1) { dx /= mag; dy /= mag; }
        wheels[key] = diskToRgb(dx, dy);
        clip.color_wheels = cloneWheels(wheels);
        paintWheelCanvas(canvas, wheels[key]);
        readout.textContent = formatWheelReadout(wheels[key]);
        if (typeof onChange === 'function') onChange(cloneWheels(wheels));
      };

      canvas.addEventListener('pointerdown', ev => {
        if (ev.button !== 0) return;
        dragging = true;
        startSnapshot = cloneWheels(wheels);
        canvas.setPointerCapture?.(ev.pointerId);
        updateFromPointer(ev);
        ev.preventDefault();
      });
      canvas.addEventListener('pointermove', ev => {
        if (!dragging) return;
        updateFromPointer(ev);
      });
      const finishDrag = () => {
        if (!dragging) return;
        dragging = false;
        commitWheels(clip, startSnapshot || wheels, wheels, onChange);
      };
      canvas.addEventListener('pointerup', finishDrag);
      canvas.addEventListener('pointercancel', finishDrag);

      canvas.addEventListener('dblclick', () => {
        const prev = cloneWheels(wheels);
        wheels[key] = [0, 0, 0];
        paintWheelCanvas(canvas, wheels[key]);
        readout.textContent = formatWheelReadout(wheels[key]);
        commitWheels(clip, prev, wheels, onChange);
      });
    });

    container.querySelector('[data-role="cw-reset-all"]')?.addEventListener('click', () => {
      const prev = cloneWheels(wheels);
      wheels.lift = [0, 0, 0];
      wheels.gamma = [0, 0, 0];
      wheels.gain = [0, 0, 0];
      for (const k of ['lift', 'gamma', 'gain']) {
        paintWheelCanvas(cellRefs[k].canvas, wheels[k]);
        cellRefs[k].readout.textContent = formatWheelReadout(wheels[k]);
      }
      commitWheels(clip, prev, wheels, onChange);
    });

    // Wire LUT library UI
    const lutSel = container.querySelector('[data-role="lut-sel"]');
    const lutChips = container.querySelector('[data-role="lut-chips"]');
    const lutStatus = container.querySelector('[data-role="lut-status"]');
    const lutFileInput = container.querySelector('[data-role="lut-file-input"]');
    const lutImportBtn = container.querySelector('[data-role="lut-import-btn"]');
    const lutIntSlider = container.querySelector('[data-role="lut-intensity"]');
    const lutIntVal = container.querySelector('[data-role="lut-int-val"]');

    let currentLut = curLutId;

    const applyLutSelection = lutId => {
      currentLut = lutId || '';
      const st = S();
      if (st?.mutate && clip?.id) {
        st.mutate(p => {
          const target = findProjectClip(p, clip.id) || clip;
          target.lut_id = currentLut;
          if (!Number.isFinite(Number(target.lut_intensity))) target.lut_intensity = curLutInt;
        }, 'edit', true);
      }
      clip.lut_id = currentLut;
      if (lutSel) lutSel.value = currentLut;
      lutChips?.querySelectorAll('.pui-lut-chip').forEach(ch => {
        ch.classList.toggle('active', (ch.dataset.lutId || '') === currentLut);
      });
      if (currentLut) loadLutData(currentLut).catch(() => {});
      if (typeof onChange === 'function') onChange(cloneWheels(wheels));
    };

    const renderLutControls = items => {
      if (lutSel) {
        lutSel.innerHTML = `<option value="">None</option>` + items.map(it =>
          `<option value="${escHtml(it.id)}"${it.id === currentLut ? ' selected' : ''}>${escHtml(it.name)}${it.builtin ? '' : ' (User)'}</option>`
        ).join('');
      }
      if (lutChips) {
        const chipHtml = [`<button type="button" class="pui-lut-chip${!currentLut ? ' active' : ''}" data-lut-id="">None</button>`];
        for (const it of items) {
          chipHtml.push(
            `<span class="pui-lut-chip${it.id === currentLut ? ' active' : ''}" data-lut-id="${escHtml(it.id)}">`
            + `<span>${escHtml(it.name)}</span>`
            + (!it.builtin ? `<button type="button" class="pui-lut-chip-del" data-del-lut="${escHtml(it.id)}" title="Delete LUT">✕</button>` : '')
            + `</span>`
          );
        }
        lutChips.innerHTML = chipHtml.join('');
        lutChips.querySelectorAll('.pui-lut-chip').forEach(el => {
          el.addEventListener('click', ev => {
            if (ev.target.closest('[data-del-lut]')) return;
            applyLutSelection(el.dataset.lutId || '');
          });
        });
        lutChips.querySelectorAll('[data-del-lut]').forEach(btn => {
          btn.addEventListener('click', async ev => {
            ev.stopPropagation();
            const delId = btn.dataset.delLut;
            try {
              const { ok, data } = await apiJson(`/api/luts/${encodeURIComponent(delId)}`, { method: 'DELETE' });
              if (!ok) { toast(data.error || 'Failed to delete LUT'); return; }
              invalidateLutCache(delId);
              if (currentLut === delId) applyLutSelection('');
              toast('LUT deleted');
              const refreshed = await getLutsList(true);
              renderLutControls(refreshed.items);
            } catch (err) {
              toast('Delete LUT failed: ' + err.message);
            }
          });
        });
      }
    };

    lutSel?.addEventListener('change', () => applyLutSelection(lutSel.value));

    let intStartVal = curLutInt;
    lutIntSlider?.addEventListener('pointerdown', () => {
      intStartVal = Number.isFinite(Number(clip.lut_intensity)) ? clamp(Number(clip.lut_intensity), 0, 1) : 1;
    });
    lutIntSlider?.addEventListener('input', () => {
      const pct = clamp(Number(lutIntSlider.value) || 0, 0, 100);
      lutIntSlider.style.setProperty('--fill', `${pct}%`);
      if (lutIntVal) lutIntVal.textContent = `${pct}%`;
      clip.lut_intensity = round3(pct / 100);
      if (typeof onChange === 'function') onChange(cloneWheels(wheels));
    });
    lutIntSlider?.addEventListener('change', () => {
      const nextVal = round3(clamp(Number(lutIntSlider.value) || 0, 0, 100) / 100);
      const st = S();
      if (st?.mutate && clip?.id) {
        clip.lut_intensity = intStartVal;
        st.mutate(p => {
          const target = findProjectClip(p, clip.id) || clip;
          target.lut_intensity = nextVal;
        }, 'edit', true);
      }
      clip.lut_intensity = nextVal;
      intStartVal = nextVal;
      if (typeof onChange === 'function') onChange(cloneWheels(wheels));
    });

    lutImportBtn?.addEventListener('click', () => lutFileInput?.click());
    lutFileInput?.addEventListener('change', async () => {
      const file = lutFileInput.files?.[0];
      lutFileInput.value = '';
      if (!file) return;
      try {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('name', file.name.replace(/\.cube$/i, ''));
        const { ok, status, data } = await apiJson('/api/luts/upload', { method: 'POST', body: fd });
        if (!ok) {
          toast(isMissingEndpoint(status) ? 'Restart CoCut server to enable LUT uploads' : (data.error || 'LUT upload failed'));
          return;
        }
        invalidateLutCache();
        toast(`Imported LUT: ${file.name}`);
        const refreshed = await getLutsList(true);
        renderLutControls(refreshed.items);
        const newId = data.id || data.lut?.id || data.lut_id || '';
        if (newId) applyLutSelection(newId);
      } catch (err) {
        toast('LUT upload failed: ' + err.message);
      }
    });

    getLutsList(false).then(({ items, unavailable }) => {
      if (!container.isConnected) return;
      renderLutControls(items);
      if (lutStatus) {
        if (unavailable) lutStatus.textContent = 'LUT backend offline — restart server to load/upload .cube LUTs.';
        else lutStatus.textContent = items.length ? `${items.length} LUT${items.length === 1 ? '' : 's'} available` : 'No LUTs yet — import a .cube file.';
      }
    });
  }

  // ===========================================================================
  // 4. BRAND KITS MANAGER MODAL
  // ===========================================================================
  const FONT_OPTIONS = [
    'Inter', 'Arial', 'Helvetica', 'Segoe UI', 'Roboto', 'Montserrat',
    'Poppins', 'Oswald', 'Bebas Neue', 'Playfair Display', 'Georgia', 'IBM Plex Mono',
  ];

  function createModalShell(title, cls = '') {
    injectStyles();
    const bg = document.createElement('div');
    bg.className = 'pui-modal-bg';
    bg.innerHTML = `
      <div class="pui-modal ${escHtml(cls)}" role="dialog" aria-modal="true">
        <div class="pui-modal-hdr">
          <span>${escHtml(title)}</span>
          <button class="pui-ico-btn" data-role="modal-close" type="button" title="Close">✕</button>
        </div>
        <div class="pui-modal-body" data-role="modal-body"></div>
        <div class="pui-modal-ftr" data-role="modal-ftr"></div>
      </div>
    `;
    const close = () => {
      document.removeEventListener('keydown', onKey);
      bg.remove();
    };
    const onKey = ev => {
      if (ev.key === 'Escape') close();
    };
    bg.addEventListener('click', ev => { if (ev.target === bg) close(); });
    bg.querySelector('[data-role="modal-close"]').addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(bg);
    return {
      bg,
      body: bg.querySelector('[data-role="modal-body"]'),
      footer: bg.querySelector('[data-role="modal-ftr"]'),
      close,
    };
  }

  function makeEmptyKit() {
    return {
      id: '',
      name: 'New Brand Kit',
      client: '',
      colors: {
        primary: '#00c1cd',
        secondary: '#1f1f24',
        accent: '#24d5e0',
        bg: '#0e0e10',
        text: '#f1f1f4',
      },
      fonts: {
        heading: 'Inter',
        body: 'Inter',
      },
      logo: {
        path: '',
        url: '',
        position: 'top_right',
        scale: 0.14,
        opacity: 0.85,
      },
      notes: '',
    };
  }

  function normalizeKit(raw) {
    const base = makeEmptyKit();
    if (!raw || typeof raw !== 'object') return base;
    const col = raw.colors || {};
    const fnt = raw.fonts || {};
    const lg = raw.logo || {};
    return {
      id: raw.id || '',
      name: raw.name || 'Untitled Kit',
      client: raw.client || '',
      colors: {
        primary: col.primary || raw.primary_color || base.colors.primary,
        secondary: col.secondary || raw.secondary_color || base.colors.secondary,
        accent: col.accent || raw.accent_color || base.colors.accent,
        bg: col.bg || col.background || raw.bg_color || base.colors.bg,
        text: col.text || raw.text_color || base.colors.text,
      },
      fonts: {
        heading: fnt.heading || raw.heading_font || base.fonts.heading,
        body: fnt.body || raw.body_font || base.fonts.body,
      },
      logo: {
        path: lg.path || raw.logo_path || '',
        url: lg.url || raw.logo_url || '',
        position: lg.position || raw.logo_position || 'top_right',
        scale: Number.isFinite(Number(lg.scale ?? raw.logo_scale)) ? Number(lg.scale ?? raw.logo_scale) : 0.14,
        opacity: Number.isFinite(Number(lg.opacity ?? raw.logo_opacity)) ? Number(lg.opacity ?? raw.logo_opacity) : 0.85,
      },
      notes: raw.notes || '',
    };
  }

  async function openBrandKitsModal() {
    const modal = createModalShell('Brand Kits Manager');
    let kits = [];
    let selectedId = null;
    let draft = makeEmptyKit();

    modal.footer.innerHTML = `
      <span class="pui-hint" data-role="bk-status">Manage client colors, fonts &amp; watermark logos.</span>
      <div class="pui-btn-row">
        <label class="pui-check" style="font-size:10.5px"><input type="checkbox" data-role="bk-apply-logo" checked /><span>Logo watermark</span></label>
        <label class="pui-check" style="font-size:10.5px"><input type="checkbox" data-role="bk-apply-cap" checked /><span>Caption style</span></label>
        <button class="pui-btn danger" data-role="bk-delete" type="button">Delete</button>
        <button class="pui-btn cyan" data-role="bk-apply" type="button">Apply to Project</button>
        <button class="pui-btn primary" data-role="bk-save" type="button">Save Kit</button>
      </div>
    `;

    const setStatus = txt => {
      const el = modal.footer.querySelector('[data-role="bk-status"]');
      if (el) el.textContent = txt;
    };

    const renderBody = () => {
      const fontOpts = sel => FONT_OPTIONS.map(f =>
        `<option value="${escHtml(f)}"${f === sel ? ' selected' : ''}>${escHtml(f)}</option>`
      ).join('');
      const logoPreviewSrc = draft.logo.url || (draft.logo.path ? `/api/media?src=${encodeURIComponent(draft.logo.path)}` : '');

      modal.body.innerHTML = `
        <div class="pui-bk-layout">
          <div class="pui-bk-sidebar">
            <button class="pui-btn cyan" data-role="bk-new" type="button" style="width:100%">+ New Kit</button>
            <div class="pui-bk-list">
              ${kits.length ? kits.map(k => `
                <button type="button" class="pui-bk-item${k.id === selectedId ? ' active' : ''}" data-kit-id="${escHtml(k.id)}">
                  <span class="pui-bk-item-name">${escHtml(k.name)}</span>
                  <span class="pui-bk-item-sub">${escHtml(k.client || 'No client')}</span>
                  <span class="pui-swatch-dots">
                    ${['primary', 'secondary', 'accent', 'bg', 'text'].map(c => `<span class="pui-sdot" style="background:${escHtml(k.colors[c])}"></span>`).join('')}
                  </span>
                </button>
              `).join('') : '<div class="pui-empty" style="padding:14px 8px">No brand kits yet</div>'}
            </div>
          </div>
          <div class="pui-bk-editor">
            <div class="pui-grid-2">
              <label class="pui-field"><span>Kit Name</span><input class="pui-input" data-f="name" type="text" value="${escHtml(draft.name)}" /></label>
              <label class="pui-field"><span>Client</span><input class="pui-input" data-f="client" type="text" value="${escHtml(draft.client)}" placeholder="Optional client" /></label>
            </div>
            <div>
              <div class="pui-sec-lbl" style="margin-bottom:5px">Brand Colors</div>
              <div class="pui-color-grid">
                ${[
                  ['primary', 'Primary'],
                  ['secondary', 'Secondary'],
                  ['accent', 'Accent'],
                  ['bg', 'BG'],
                  ['text', 'Text'],
                ].map(([k, lbl]) => `
                  <label class="pui-color-cell">
                    <span>${lbl}</span>
                    <input class="pui-color-input" data-color="${k}" type="color" value="${escHtml(draft.colors[k])}" />
                  </label>
                `).join('')}
              </div>
            </div>
            <div class="pui-grid-2">
              <label class="pui-field"><span>Heading Font</span><select class="pui-select" data-f="font_heading">${fontOpts(draft.fonts.heading)}</select></label>
              <label class="pui-field"><span>Body Font</span><select class="pui-select" data-f="font_body">${fontOpts(draft.fonts.body)}</select></label>
            </div>
            <div class="pui-logo-box">
              <div class="pui-logo-prev">${logoPreviewSrc ? `<img src="${escHtml(logoPreviewSrc)}" alt="Logo" />` : 'No logo'}</div>
              <div style="display:flex;flex-direction:column;gap:7px">
                <div class="pui-btn-row">
                  <button class="pui-btn sm cyan" data-role="bk-upload-logo" type="button">Upload Logo</button>
                  <input data-role="bk-logo-file" type="file" accept="image/*" style="display:none" />
                  ${draft.logo.path || draft.logo.url ? '<button class="pui-btn sm" data-role="bk-clear-logo" type="button">Clear</button>' : ''}
                </div>
                <div class="pui-grid-3">
                  <label class="pui-field"><span>Position</span>
                    <select class="pui-select" data-f="logo_pos">
                      ${[
                        ['top_left', 'Top Left'],
                        ['top_right', 'Top Right'],
                        ['bottom_left', 'Bottom Left'],
                        ['bottom_right', 'Bottom Right'],
                      ].map(([v, l]) => `<option value="${v}"${draft.logo.position === v ? ' selected' : ''}>${l}</option>`).join('')}
                    </select>
                  </label>
                  <label class="pui-field"><span>Scale (${Math.round(draft.logo.scale * 100)}%)</span>
                    <input class="pui-input" data-f="logo_scale" type="number" min="4" max="50" step="1" value="${Math.round(draft.logo.scale * 100)}" />
                  </label>
                  <label class="pui-field"><span>Opacity (${Math.round(draft.logo.opacity * 100)}%)</span>
                    <input class="pui-input" data-f="logo_opacity" type="number" min="5" max="100" step="5" value="${Math.round(draft.logo.opacity * 100)}" />
                  </label>
                </div>
              </div>
            </div>
            <label class="pui-field"><span>Notes</span><textarea class="pui-textarea" data-f="notes" placeholder="Brand tone, usage rules, lower-third notes…">${escHtml(draft.notes)}</textarea></label>
          </div>
        </div>
      `;

      // Disable delete when unsaved
      const delBtn = modal.footer.querySelector('[data-role="bk-delete"]');
      if (delBtn) delBtn.disabled = !draft.id;

      // Sidebar events
      modal.body.querySelector('[data-role="bk-new"]')?.addEventListener('click', () => {
        selectedId = null;
        draft = makeEmptyKit();
        renderBody();
      });
      modal.body.querySelectorAll('[data-kit-id]').forEach(btn => {
        btn.addEventListener('click', () => {
          const found = kits.find(k => k.id === btn.dataset.kitId);
          if (found) {
            selectedId = found.id;
            draft = JSON.parse(JSON.stringify(found));
            renderBody();
          }
        });
      });

      // Editor field bindings
      modal.body.querySelector('[data-f="name"]')?.addEventListener('input', e => { draft.name = e.target.value; });
      modal.body.querySelector('[data-f="client"]')?.addEventListener('input', e => { draft.client = e.target.value; });
      modal.body.querySelector('[data-f="font_heading"]')?.addEventListener('change', e => { draft.fonts.heading = e.target.value; });
      modal.body.querySelector('[data-f="font_body"]')?.addEventListener('change', e => { draft.fonts.body = e.target.value; });
      modal.body.querySelector('[data-f="logo_pos"]')?.addEventListener('change', e => { draft.logo.position = e.target.value; });
      modal.body.querySelector('[data-f="logo_scale"]')?.addEventListener('change', e => {
        draft.logo.scale = clamp((Number(e.target.value) || 14) / 100, 0.04, 0.5);
      });
      modal.body.querySelector('[data-f="logo_opacity"]')?.addEventListener('change', e => {
        draft.logo.opacity = clamp((Number(e.target.value) || 85) / 100, 0.05, 1);
      });
      modal.body.querySelector('[data-f="notes"]')?.addEventListener('input', e => { draft.notes = e.target.value; });
      modal.body.querySelectorAll('[data-color]').forEach(inp => {
        inp.addEventListener('input', () => { draft.colors[inp.dataset.color] = inp.value; });
      });

      const fileInp = modal.body.querySelector('[data-role="bk-logo-file"]');
      modal.body.querySelector('[data-role="bk-upload-logo"]')?.addEventListener('click', () => fileInp?.click());
      modal.body.querySelector('[data-role="bk-clear-logo"]')?.addEventListener('click', () => {
        draft.logo.path = '';
        draft.logo.url = '';
        renderBody();
      });
      fileInp?.addEventListener('change', async () => {
        const f = fileInp.files?.[0];
        fileInp.value = '';
        if (!f) return;
        const fd = new FormData();
        fd.append('file', f);
        if (draft.id) fd.append('kit_id', draft.id);
        setStatus('Uploading logo…');
        try {
          const { ok, status, data } = await apiJson('/api/brand_kits/upload_logo', { method: 'POST', body: fd });
          if (!ok) {
            setStatus(isMissingEndpoint(status) ? 'Restart server to enable brand kit logo uploads.' : (data.error || 'Logo upload failed'));
            return;
          }
          draft.logo.path = data.path || data.logo_path || draft.logo.path;
          draft.logo.url = data.url || data.logo_url || draft.logo.url;
          setStatus('Logo uploaded — click Save Kit to persist.');
          toast('Brand logo uploaded');
          renderBody();
        } catch (err) {
          setStatus('Upload failed: ' + err.message);
        }
      });
    };

    const loadKits = async (keepId) => {
      try {
        const { ok, status, data } = await apiJson('/api/brand_kits');
        if (!ok) {
          setStatus(isMissingEndpoint(status) ? 'Brand Kits endpoint unavailable — restart CoCut server.' : (data.error || 'Could not load brand kits'));
          renderBody();
          return;
        }
        const rawList = Array.isArray(data) ? data : (data.kits || data.brand_kits || data.items || []);
        kits = rawList.map(normalizeKit);
        const pick = (keepId && kits.find(k => k.id === keepId)) || kits[0];
        if (pick) {
          selectedId = pick.id;
          draft = JSON.parse(JSON.stringify(pick));
        } else {
          selectedId = null;
          draft = makeEmptyKit();
        }
        setStatus(`${kits.length} brand kit${kits.length === 1 ? '' : 's'} loaded`);
      } catch (err) {
        setStatus('Could not reach server: ' + err.message);
      }
      renderBody();
    };

    modal.footer.querySelector('[data-role="bk-save"]')?.addEventListener('click', async () => {
      if (!draft.name.trim()) { toast('Enter a kit name'); return; }
      setStatus('Saving kit…');
      try {
        const { ok, status, data } = await apiJson('/api/brand_kits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draft),
        });
        if (!ok) {
          setStatus(isMissingEndpoint(status) ? 'Restart server to save brand kits.' : (data.error || 'Save failed'));
          toast(data.error || 'Save kit failed');
          return;
        }
        const saved = normalizeKit(data.kit || data);
        toast(`Saved kit: ${saved.name}`);
        await loadKits(saved.id || draft.id);
      } catch (err) {
        setStatus('Save error: ' + err.message);
      }
    });

    modal.footer.querySelector('[data-role="bk-apply"]')?.addEventListener('click', async () => {
      if (!draft.id) { toast('Save the kit first before applying'); return; }
      const applyLogo = !!modal.footer.querySelector('[data-role="bk-apply-logo"]')?.checked;
      const applyCaption = !!modal.footer.querySelector('[data-role="bk-apply-cap"]')?.checked;
      setStatus('Applying brand kit…');
      try {
        const { ok, status, data } = await apiJson('/api/brand_kits/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kit_id: draft.id,
            id: draft.id,
            project_id: getProjectId(),
            apply_logo: applyLogo,
            apply_captions: applyCaption,
            apply_caption_style: applyCaption,
          }),
        });
        if (!ok) {
          setStatus(isMissingEndpoint(status) ? 'Restart server to apply brand kits.' : (data.error || 'Apply failed'));
          toast(data.error || 'Apply kit failed');
          return;
        }
        toast(`Applied "${draft.name}" to project`);
        setStatus(`Applied "${draft.name}"`);
        if (S()?.loadProject) await S().loadProject(true);
      } catch (err) {
        setStatus('Apply error: ' + err.message);
      }
    });

    modal.footer.querySelector('[data-role="bk-delete"]')?.addEventListener('click', async () => {
      if (!draft.id) return;
      try {
        const { ok, data } = await apiJson(`/api/brand_kits/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
        if (!ok) { toast(data.error || 'Delete failed'); return; }
        toast(`Deleted kit: ${draft.name}`);
        await loadKits(null);
      } catch (err) {
        toast('Delete failed: ' + err.message);
      }
    });

    await loadKits(null);
    return modal;
  }

  // ===========================================================================
  // 5. RENDER QUEUE DRAWER / MODAL & MULTI-ASPECT BATCH PACK
  // ===========================================================================
  const ASPECT_PACK_PRESETS = [
    { key: '16:9', width: 1920, height: 1080, label: '16:9', desc: '1920×1080' },
    { key: '9:16', width: 1080, height: 1920, label: '9:16', desc: '1080×1920' },
    { key: '1:1',  width: 1080, height: 1080, label: '1:1',  desc: '1080×1080' },
    { key: '4:5',  width: 1080, height: 1350, label: '4:5',  desc: '1080×1350' },
  ];

  const queueState = {
    jobs: [],
    modal: null,
    listEl: null,
    statusEl: null,
  };

  function normalizeJob(raw) {
    return {
      id: raw.id || raw.job_id || '',
      label: raw.label || raw.title || raw.name || (raw.aspect_ratio ? `Export ${raw.aspect_ratio}` : raw.out || 'Render job'),
      status: String(raw.status || raw.state || 'queued').toLowerCase(),
      pct: clamp(Number(raw.pct ?? raw.progress ?? 0) || 0, 0, 100),
      msg: raw.msg || raw.message || '',
      error: raw.error || '',
      out: raw.out || raw.output || '',
      aspect_ratio: raw.aspect_ratio || '',
      width: raw.width || 0,
      height: raw.height || 0,
    };
  }

  function renderQueueList() {
    if (!queueState.listEl) return;
    if (!queueState.jobs.length) {
      queueState.listEl.innerHTML = '<div class="pui-empty">No queued render jobs. Launch a Multi-Aspect Pack above.</div>';
      if (queueState.statusEl) queueState.statusEl.textContent = 'Queue idle';
      return;
    }
    const activeCount = queueState.jobs.filter(j => j.status === 'queued' || j.status === 'running').length;
    if (queueState.statusEl) {
      queueState.statusEl.textContent = `${queueState.jobs.length} job${queueState.jobs.length === 1 ? '' : 's'} · ${activeCount} active`;
    }
    queueState.listEl.innerHTML = queueState.jobs.map(j => {
      const canCancel = j.status === 'queued' || j.status === 'running';
      const fillCls = ['done', 'error', 'cancelled'].includes(j.status) ? ` ${j.status}` : '';
      const pct = j.status === 'done' ? 100 : j.pct;
      const meta = [j.aspect_ratio, j.width && j.height ? `${j.width}×${j.height}` : '', j.out].filter(Boolean).join(' · ');
      return `
        <div class="pui-job-card" data-job-id="${escHtml(j.id)}">
          <div class="pui-job-top">
            <div style="min-width:0;flex:1">
              <div class="pui-job-title">${escHtml(j.label)}</div>
              ${meta ? `<div class="pui-job-sub">${escHtml(meta)}</div>` : ''}
            </div>
            <span class="pui-badge ${escHtml(j.status)}">${escHtml(j.status === 'done' ? '✓ Done' : j.status)}</span>
            ${canCancel ? `<button class="pui-btn sm danger" data-cancel-job="${escHtml(j.id)}" type="button">Cancel</button>` : ''}
          </div>
          ${j.status === 'running' || j.status === 'done' || j.pct > 0 ? `
            <div class="pui-pbar"><div class="pui-pfill${fillCls}" style="width:${pct.toFixed(1)}%"></div></div>
          ` : ''}
          ${j.error ? `<div class="pui-job-sub" style="color:#f87171">${escHtml(j.error)}</div>` : (j.msg ? `<div class="pui-job-sub">${escHtml(j.msg)}</div>` : '')}
        </div>
      `;
    }).join('');

    queueState.listEl.querySelectorAll('[data-cancel-job]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const jid = btn.dataset.cancelJob;
        btn.disabled = true;
        try {
          const { ok, data } = await apiJson('/api/queue/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: jid, job_id: jid }),
          });
          if (!ok) toast(data.error || 'Could not cancel job');
          else toast('Cancelled job');
          await refreshQueueJobs();
        } catch (err) {
          toast('Cancel failed: ' + err.message);
        }
      });
    });
  }

  function onQueueProgress(data) {
    if (!data) return;
    if (Array.isArray(data.jobs || data.queue)) {
      queueState.jobs = (data.jobs || data.queue).map(normalizeJob);
    } else if (data.job) {
      const nj = normalizeJob(data.job);
      const idx = queueState.jobs.findIndex(j => j.id && j.id === nj.id);
      if (idx >= 0) queueState.jobs[idx] = nj;
      else queueState.jobs.unshift(nj);
    } else if (data.id || data.job_id) {
      const nj = normalizeJob(data);
      const idx = queueState.jobs.findIndex(j => j.id === nj.id);
      if (idx >= 0) queueState.jobs[idx] = { ...queueState.jobs[idx], ...nj };
      else queueState.jobs.unshift(nj);
    }
    renderQueueList();
  }

  async function refreshQueueJobs() {
    for (const url of ['/api/queue', '/api/export/queue']) {
      try {
        const { ok, status, data } = await apiJson(url);
        if (ok) {
          const raw = Array.isArray(data) ? data : (data.jobs || data.queue || data.items || []);
          queueState.jobs = raw.map(normalizeJob);
          renderQueueList();
          return true;
        }
        if (!isMissingEndpoint(status)) break;
      } catch {}
    }
    renderQueueList();
    return false;
  }

  async function enqueueBatchPack(opts = {}) {
    const aspects = Array.isArray(opts.aspects) && opts.aspects.length
      ? opts.aspects
      : ['16:9', '9:16', '1:1', '4:5'];
    const fps = Number(opts.fps || S()?.state?.project?.meta?.fps || 30);
    const quality = opts.quality || 'standard';
    const projectId = opts.project_id || getProjectId();
    const specs = aspects.map(key => ASPECT_PACK_PRESETS.find(p => p.key === key)).filter(Boolean);
    if (!specs.length) {
      toast('Select at least one aspect ratio');
      return { ok: false, count: 0 };
    }

    const jobsPayload = specs.map(sp => ({
      project_id: projectId,
      aspect_ratio: sp.key,
      width: sp.width,
      height: sp.height,
      fps,
      quality,
      label: `${projectId || 'Project'} · ${sp.key} (${sp.width}×${sp.height})`,
    }));

    // Try batch endpoint first, then individual /api/queue/add fallback
    try {
      const batch = await apiJson('/api/queue/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projectId, fps, quality, aspects: specs, jobs: jobsPayload }),
      });
      if (batch.ok) {
        toast(`Queued ${specs.length} export job${specs.length === 1 ? '' : 's'}`);
        await refreshQueueJobs();
        return { ok: true, count: specs.length, data: batch.data };
      }
      if (!isMissingEndpoint(batch.status)) {
        toast(batch.data.error || 'Failed to queue batch pack');
        return { ok: false, count: 0 };
      }
    } catch {}

    let added = 0;
    for (const jp of jobsPayload) {
      try {
        const res = await apiJson('/api/queue/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(jp),
        });
        if (res.ok) added++;
      } catch {}
    }
    if (added > 0) {
      toast(`Queued ${added} export job${added === 1 ? '' : 's'}`);
      await refreshQueueJobs();
      return { ok: true, count: added };
    }
    toast('Render queue backend unavailable — restart CoCut server.');
    return { ok: false, count: 0 };
  }

  async function openRenderQueueModal() {
    if (queueState.modal) {
      queueState.modal.close();
      queueState.modal = null;
    }
    const modal = createModalShell('Render Queue & Multi-Aspect Pack', 'narrow');
    queueState.modal = modal;
    const origClose = modal.close;
    modal.close = () => {
      queueState.modal = null;
      queueState.listEl = null;
      queueState.statusEl = null;
      origClose();
    };
    modal.bg.querySelector('[data-role="modal-close"]').onclick = modal.close;

    modal.body.innerHTML = `
      <div class="pui-pack-card">
        <div class="pui-cw-hdr">
          <span class="pui-sec-lbl">Quick Multi-Aspect Pack</span>
          <span class="pui-hint">Queue multiple platform ratios in 1 click</span>
        </div>
        <div class="pui-pack-aspects">
          ${ASPECT_PACK_PRESETS.map(p => `
            <label class="pui-aspect-opt">
              <input type="checkbox" data-pack-aspect="${p.key}" checked />
              <div><strong>${p.label}</strong><span>${p.desc}</span></div>
            </label>
          `).join('')}
        </div>
        <div style="display:flex;align-items:end;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div class="pui-btn-row">
            <label class="pui-field" style="width:92px"><span>FPS</span>
              <select class="pui-select" data-role="pack-fps">
                <option value="24">24 fps</option>
                <option value="30" selected>30 fps</option>
                <option value="60">60 fps</option>
              </select>
            </label>
            <label class="pui-field" style="width:116px"><span>Quality</span>
              <select class="pui-select" data-role="pack-quality">
                <option value="draft">Draft</option>
                <option value="standard" selected>Standard</option>
                <option value="high">High</option>
              </select>
            </label>
          </div>
          <button class="pui-btn primary" data-role="pack-launch" type="button">Queue Selected</button>
        </div>
      </div>
      <div class="pui-cw-hdr" style="margin-bottom:7px">
        <span class="pui-sec-lbl">Jobs</span>
        <span class="pui-hint" data-role="rq-status">Loading…</span>
      </div>
      <div class="pui-queue-list" data-role="rq-list"></div>
    `;

    modal.footer.innerHTML = `
      <span class="pui-hint">Live progress updates via SSE.</span>
      <div class="pui-btn-row">
        <button class="pui-btn" data-role="rq-refresh" type="button">Refresh</button>
        <button class="pui-btn" data-role="rq-clear" type="button">Clear Finished</button>
        <button class="pui-btn primary" data-role="rq-done" type="button">Close</button>
      </div>
    `;

    queueState.listEl = modal.body.querySelector('[data-role="rq-list"]');
    queueState.statusEl = modal.body.querySelector('[data-role="rq-status"]');

    modal.body.querySelector('[data-role="pack-launch"]')?.addEventListener('click', async () => {
      const aspects = [...modal.body.querySelectorAll('[data-pack-aspect]:checked')].map(el => el.dataset.packAspect);
      const fps = Number(modal.body.querySelector('[data-role="pack-fps"]')?.value || 30);
      const quality = modal.body.querySelector('[data-role="pack-quality"]')?.value || 'standard';
      await enqueueBatchPack({ aspects, fps, quality });
    });

    modal.footer.querySelector('[data-role="rq-refresh"]')?.addEventListener('click', () => refreshQueueJobs());
    modal.footer.querySelector('[data-role="rq-clear"]')?.addEventListener('click', async () => {
      try {
        const { ok } = await apiJson('/api/queue/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (!ok) {
          queueState.jobs = queueState.jobs.filter(j => j.status === 'queued' || j.status === 'running');
          renderQueueList();
          return;
        }
        await refreshQueueJobs();
      } catch {
        queueState.jobs = queueState.jobs.filter(j => j.status === 'queued' || j.status === 'running');
        renderQueueList();
      }
    });
    modal.footer.querySelector('[data-role="rq-done"]')?.addEventListener('click', modal.close);

    await refreshQueueJobs();
    return modal;
  }

  // ===========================================================================
  // 6. ENHANCED CAPTIONS OPS CLIENT
  // ===========================================================================
  function showCaptionHintModal(title, message) {
    const modal = createModalShell(title, 'sm');
    modal.body.innerHTML = `<div style="font-size:11.5px;line-height:1.5;color:var(--text,#f1f1f4)">${escHtml(message)}</div>`;
    modal.footer.innerHTML = `
      <span></span>
      <div class="pui-btn-row">
        <button class="pui-btn cyan" data-role="cap-hint-srt" type="button">Import .SRT</button>
        <button class="pui-btn" data-role="cap-hint-align" type="button">Align Karaoke</button>
        <button class="pui-btn primary" data-role="cap-hint-ok" type="button">OK</button>
      </div>
    `;
    modal.footer.querySelector('[data-role="cap-hint-srt"]')?.addEventListener('click', () => {
      modal.close();
      importSrtFile();
    });
    modal.footer.querySelector('[data-role="cap-hint-align"]')?.addEventListener('click', () => {
      modal.close();
      alignKaraokeReal();
    });
    modal.footer.querySelector('[data-role="cap-hint-ok"]')?.addEventListener('click', modal.close);
  }

  async function checkCaptionEngines() {
    try {
      const { ok, status, data } = await apiJson('/api/captions/status');
      if (!ok) {
        return {
          ok: false,
          unavailable: isMissingEndpoint(status),
          whisper: false,
          aligner: false,
          message: isMissingEndpoint(status) ? 'Caption engine API not loaded — restart CoCut server.' : (data.error || `HTTP ${status}`),
        };
      }
      return {
        ok: true,
        unavailable: false,
        whisper: !!(data.whisper || data.has_whisper || data.whisper_available || data.engines?.whisper),
        aligner: !!(data.aligner || data.karaoke || data.has_aligner || data.engines?.aligner),
        raw: data,
      };
    } catch (err) {
      return { ok: false, unavailable: true, whisper: false, aligner: false, message: err.message };
    }
  }

  async function transcribeWithWhisper(opts = {}) {
    const status = await checkCaptionEngines();
    if (status.unavailable) {
      showCaptionHintModal('Whisper Transcription Unavailable', 'The captions backend endpoint isn\'t responding yet. Restart the CoCut server, or use "Import .SRT" or "Align Karaoke" in the meantime.');
      return { ok: false, unavailable: true };
    }
    if (status.ok && !status.whisper) {
      showCaptionHintModal('Whisper Not Installed', 'Whisper is not installed in this Python environment yet. Install faster-whisper or openai-whisper, or use "Import .SRT" / "Align Karaoke" right now.');
      return { ok: false, missingWhisper: true };
    }
    toast('Transcribing with Whisper…');
    try {
      const res = await apiJson('/api/captions/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: opts.project_id || getProjectId(),
          model: opts.model || 'base',
          language: opts.language || 'en',
        }),
      });
      if (!res.ok) {
        toast(res.data.error || 'Whisper transcription failed');
        if (/not installed|no module|whisper/i.test(String(res.data.error || ''))) {
          showCaptionHintModal('Whisper Unavailable', res.data.error || 'Whisper is not installed yet.');
        }
        return { ok: false, error: res.data.error };
      }
      toast(`Transcribed ${res.data.count ?? res.data.captions?.length ?? ''} captions`);
      if (S()?.loadProject) await S().loadProject(true);
      return { ok: true, data: res.data };
    } catch (err) {
      toast('Transcribe failed: ' + err.message);
      return { ok: false, error: err.message };
    }
  }

  async function alignKaraokeReal(opts = {}) {
    toast('Aligning karaoke word timestamps…');
    try {
      const res = await apiJson('/api/captions/align_karaoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: opts.project_id || getProjectId() }),
      });
      if (!res.ok) {
        toast(isMissingEndpoint(res.status) ? 'Restart CoCut server to enable karaoke alignment' : (res.data.error || 'Karaoke alignment failed'));
        return { ok: false, error: res.data.error };
      }
      toast('Karaoke timestamps aligned');
      if (S()?.loadProject) await S().loadProject(true);
      return { ok: true, data: res.data };
    } catch (err) {
      toast('Align failed: ' + err.message);
      return { ok: false, error: err.message };
    }
  }

  async function importSrtFile(fileArg) {
    const pickFile = () => new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.srt,text/plain';
      inp.style.display = 'none';
      inp.addEventListener('change', () => {
        const f = inp.files?.[0] || null;
        inp.remove();
        resolve(f);
      });
      inp.addEventListener('cancel', () => { inp.remove(); resolve(null); });
      document.body.appendChild(inp);
      inp.click();
    });

    const file = fileArg || await pickFile();
    if (!file) return { ok: false, cancelled: true };

    try {
      const fd = new FormData();
      fd.append('file', file);
      const pid = getProjectId();
      if (pid) fd.append('project_id', pid);
      const res = await apiJson('/api/captions/import_srt', { method: 'POST', body: fd });
      if (!res.ok) {
        toast(isMissingEndpoint(res.status) ? 'Restart CoCut server to import .SRT files' : (res.data.error || 'SRT import failed'));
        return { ok: false, error: res.data.error };
      }
      toast(`Imported captions from ${file.name}`);
      if (S()?.loadProject) await S().loadProject(true);
      return { ok: true, data: res.data };
    } catch (err) {
      toast('SRT import failed: ' + err.message);
      return { ok: false, error: err.message };
    }
  }

  function triggerTextDownload(filename, content, mime = 'application/x-subrip;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function exportSrtFile(opts = {}) {
    const pid = opts.project_id || getProjectId();
    const q = pid ? `?project_id=${encodeURIComponent(pid)}` : '';
    try {
      const res = await fetch(`/api/captions/export_srt${q}`);
      if (!res.ok) {
        toast(isMissingEndpoint(res.status) ? 'Restart CoCut server to export .SRT' : `Export SRT failed (HTTP ${res.status})`);
        return { ok: false };
      }
      const ct = res.headers.get('content-type') || '';
      const fallbackName = `${pid || 'captions'}.srt`;
      if (ct.includes('application/json')) {
        const j = await res.json();
        if (j.ok === false) { toast(j.error || 'Export SRT failed'); return { ok: false }; }
        const text = j.srt || j.content || j.text || '';
        triggerTextDownload(j.filename || fallbackName, text);
        toast(`Downloaded ${j.filename || fallbackName}`);
        return { ok: true, filename: j.filename || fallbackName };
      }
      const text = await res.text();
      const disp = res.headers.get('content-disposition') || '';
      const match = /filename="?([^";]+)"?/i.exec(disp);
      const filename = match ? match[1] : fallbackName;
      triggerTextDownload(filename, text);
      toast(`Downloaded ${filename}`);
      return { ok: true, filename };
    } catch (err) {
      toast('Export SRT failed: ' + err.message);
      return { ok: false, error: err.message };
    }
  }

  // Optional keyboard check skipped when typing — keep clean zero side-effects until invoked
  void isTypingTarget;

  return {
    // 1. Live Video Scopes
    toggleScopes,
    mountScopes,
    isScopesOpen,
    setScopesVisible,
    // 2. Live Stereo VU / Peak Meter
    mountVuMeter,
    attachAudioContext,
    setVuVisible,
    toggleVu,
    // 3. Color Wheels & 3D LUTs
    renderColorWheelsAndLut,
    loadLutData,
    applyLutToImageData,
    getLutsList,
    invalidateLutCache,
    // 4. Brand Kits Manager
    openBrandKitsModal,
    // 5. Render Queue & Batch Pack
    openRenderQueueModal,
    enqueueBatchPack,
    onQueueProgress,
    // 6. Enhanced Captions Client
    checkCaptionEngines,
    transcribeWithWhisper,
    alignKaraokeReal,
    importSrtFile,
    exportSrtFile,
  };
})();
