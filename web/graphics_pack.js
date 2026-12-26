// CoCut Graphics Pack — Pure-SVG Vector Graphics Gallery, Lower-Thirds, Brand Logos,
// Adjustment Layers, Live Preview Overlay Renderer & Compact Inspector
// Theme: CapCut Desktop dark neutral + electric cyan (#00c1cd)
window.GraphicsPack = (() => {
  'use strict';

  const getS = () => window.EditorState;

  // ---------- Safe Escaping & Helpers ----------
  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function clamp(v, lo, hi) {
    const n = Number(v);
    if (!Number.isFinite(n)) return lo;
    return n < lo ? lo : (n > hi ? hi : n);
  }

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function round3(n) {
    return Math.round((Number(n) || 0) * 1000) / 1000;
  }

  function safeId(raw) {
    return String(raw || 'g').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function safeColor(val, fallback) {
    const s = String(val ?? '').trim();
    if (!s) return fallback;
    if (s === 'transparent' || s === 'none') return s;
    if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) return s;
    if (/^rgba?\(\s*[\d.\s,%]+\)$/i.test(s)) return s;
    return fallback;
  }

  function toHexInput(val, fallback = '#00c1cd') {
    const s = String(val ?? '').trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
    if (short) {
      return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
    }
    return fallback;
  }

  function hexToRgba(hex, alpha = 1) {
    const h = toHexInput(hex, '');
    if (!h) return safeColor(hex, `rgba(17,19,24,${clamp(alpha, 0, 1).toFixed(3)})`);
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${clamp(alpha, 0, 1).toFixed(3)})`;
  }

  function isLightHex(hex) {
    const h = toHexInput(hex, '#17171a');
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 155;
  }

  function resolveLogoSrc(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^(javascript|vbscript|data:text\/html)/i.test(s)) return '';
    if (/^(https?:\/\/|\/api\/|data:image\/)/i.test(s)) return s;
    const parts = s
      .replace(/^\/+/, '')
      .split(/[\\/]+/)
      .filter(seg => seg && seg !== '.' && seg !== '..')
      .map(encodeURIComponent);
    return parts.length ? `/api/brand_assets/${parts.join('/')}` : '';
  }

  function readBrandColors(proj) {
    const bc = proj?.meta?.brand_colors;
    if (!bc || typeof bc !== 'object') return null;
    if (Array.isArray(bc)) {
      const out = {
        primary: safeColor(bc[0], ''),
        accent: safeColor(bc[1], ''),
        text: safeColor(bc[2], ''),
      };
      return (out.primary || out.accent || out.text) ? out : null;
    }
    const out = {
      primary: safeColor(bc.primary || bc.bg || bc.main || '', ''),
      accent: safeColor(bc.accent || bc.secondary || bc.highlight || '', ''),
      text: safeColor(bc.text || bc.fg || bc.ink || '', ''),
    };
    return (out.primary || out.accent || out.text) ? out : null;
  }

  function genId(prefix = 'gfx') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function truncText(str, maxLen) {
    const s = String(str ?? '');
    return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)) + '…' : s;
  }

  function syncSliderFills(root) {
    if (!root) return;
    root.querySelectorAll('input[type="range"]').forEach(el => {
      const min = Number(el.min || 0);
      const max = Number(el.max || 100);
      const val = Number(el.value || 0);
      const pct = max > min ? clamp(((val - min) / (max - min)) * 100, 0, 100) : 0;
      el.style.setProperty('--fill', `${pct.toFixed(1)}%`);
    });
  }

  // ---------- Scoped Styles (injected once) ----------
  let stylesInjected = false;
  function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    if (document.getElementById('graphics-pack-styles')) {
      stylesInjected = true;
      return;
    }
    const style = document.createElement('style');
    style.id = 'graphics-pack-styles';
    style.textContent = `
      .gp-root {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        color: var(--text, #f1f1f4);
      }
      .gp-top-bar {
        padding: 10px 9px 7px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        border-bottom: 1px solid var(--line, rgba(255,255,255,0.08));
        flex: 0 0 auto;
      }
      .gp-adj-btn {
        width: 100%;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        padding: 7px 10px;
        border-radius: var(--radius-md, 4px);
        background: linear-gradient(135deg, rgba(0,193,205,0.20), rgba(0,193,205,0.08));
        color: var(--accent-hi, #24d5e0);
        border: 1px solid rgba(0,193,205,0.38);
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.01em;
        cursor: pointer;
        transition: background-color 90ms ease, border-color 90ms ease, transform 90ms ease;
      }
      .gp-adj-btn:hover {
        background: linear-gradient(135deg, rgba(0,193,205,0.28), rgba(0,193,205,0.13));
        border-color: var(--accent, #00c1cd);
      }
      .gp-adj-btn:active {
        transform: translateY(0.5px);
      }
      .gp-adj-hint {
        font-size: 9.5px;
        color: var(--ink-3, #6e6e79);
        text-align: center;
        line-height: 1.2;
      }
      .gp-cats {
        display: flex;
        flex-wrap: wrap;
        gap: 3px;
        padding: 7px 9px 6px;
        flex: 0 0 auto;
      }
      .gp-cats .pill.active {
        background: var(--accent-soft, rgba(0,193,205,0.16));
        color: var(--accent-hi, #24d5e0);
        font-weight: 600;
      }
      .gp-grid {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 2px 9px 14px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        grid-auto-rows: max-content;
        gap: 6px;
      }
      .gp-card {
        display: flex;
        flex-direction: column;
        gap: 0;
        padding: 0;
        margin: 0;
        border-radius: var(--radius-md, 4px);
        overflow: hidden;
        background: var(--bg-deep, #09090b);
        border: 1px solid var(--line, rgba(255,255,255,0.08));
        cursor: pointer;
        text-align: left;
        transition: border-color 90ms ease, background-color 90ms ease, transform 90ms ease;
      }
      .gp-card:hover {
        border-color: var(--accent, #00c1cd);
        background: #121216;
      }
      .gp-card:focus-visible {
        outline: 1.5px solid var(--accent-hi, #24d5e0);
        outline-offset: 1px;
      }
      .gp-card-stage {
        position: relative;
        width: 100%;
        aspect-ratio: 16 / 10;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 7px;
        overflow: hidden;
        background:
          radial-gradient(circle at 50% 35%, rgba(0,193,205,0.07), transparent 68%),
          repeating-conic-gradient(rgba(255,255,255,0.025) 0% 25%, transparent 0% 50%) 0 0 / 12px 12px,
          #0c0c0f;
      }
      .gp-card-stage svg {
        width: 100%;
        height: 100%;
        display: block;
        overflow: visible;
      }
      .gp-card-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
        padding: 4px 6px;
        background: var(--panel, #17171a);
        border-top: 1px solid var(--line, rgba(255,255,255,0.08));
      }
      .gp-card-name {
        font-size: 9.5px;
        font-weight: 500;
        color: var(--text, #f1f1f4);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .gp-card-cat {
        font-size: 8.5px;
        color: var(--ink-3, #6e6e79);
        flex: 0 0 auto;
        text-transform: uppercase;
        letter-spacing: 0.03em;
      }
      .gp-sec-label {
        grid-column: 1 / -1;
        padding: 6px 2px 1px;
        font-size: 9.5px;
        font-weight: 600;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: var(--ink-3, #6e6e79);
      }

      /* Live preview overlay nodes */
      .gp-ov-item {
        position: absolute;
        transform: translate(-50%, -50%);
        transform-origin: center center;
        pointer-events: auto;
        cursor: move;
        user-select: none;
        -webkit-user-select: none;
        touch-action: none;
        will-change: transform, opacity;
        line-height: 0;
        border-radius: 4px;
        transition: outline-color 80ms ease;
        outline: 1px dashed transparent;
        outline-offset: 2px;
      }
      .gp-ov-item:hover {
        outline-color: rgba(0, 193, 205, 0.7);
      }
      .gp-ov-item.is-selected {
        outline: 1.5px solid var(--accent, #00c1cd);
        box-shadow: 0 0 0 1px rgba(5, 19, 22, 0.65);
      }
      .gp-ov-item.is-locked {
        cursor: default;
      }
      .gp-ov-item svg {
        display: block;
        width: 100%;
        height: auto;
        overflow: visible;
        pointer-events: none;
      }
      .gp-logo-img {
        display: block;
        width: 100%;
        height: auto;
        object-fit: contain;
        pointer-events: none;
        user-select: none;
        filter: drop-shadow(0 2px 8px rgba(0, 0, 0, 0.45));
      }
      .gp-logo-fallback {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 6px 10px;
        border-radius: 4px;
        background: rgba(14,14,16,0.78);
        border: 1px solid rgba(0,193,205,0.45);
        color: #f1f1f4;
        font-size: 10px;
        font-weight: 600;
        line-height: 1.2;
        white-space: nowrap;
        pointer-events: none;
      }

      /* Compact Graphic Inspector */
      .gp-insp-preview {
        display: flex;
        align-items: center;
        justify-content: center;
        min-height: 76px;
        padding: 10px;
        border-radius: var(--radius-md, 4px);
        background:
          repeating-conic-gradient(rgba(255,255,255,0.03) 0% 25%, transparent 0% 50%) 0 0 / 12px 12px,
          var(--bg-deep, #09090b);
        border: 1px solid var(--line, rgba(255,255,255,0.08));
        overflow: hidden;
      }
      .gp-insp-preview svg {
        max-width: 100%;
        max-height: 78px;
        width: auto;
        height: auto;
        display: block;
      }
      .gp-insp-preview img {
        max-width: 100%;
        max-height: 68px;
        object-fit: contain;
        display: block;
      }
      .gp-col-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 6px;
      }
      .gp-col-item {
        display: flex;
        flex-direction: column;
        gap: 3px;
        font-size: 9.5px;
        color: var(--ink-3, #6e6e79);
      }
      .gp-col-item .cap-swatch {
        width: 100%;
        height: 24px;
      }
      .gp-col-hex {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 9px;
        color: var(--ink-2, #a2a2ad);
        text-align: center;
      }
      .gp-insp-actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
        margin-top: 2px;
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- Categories & Presets Catalog (19 pure-SVG vector presets) ----------
  const CATEGORIES = [
    { id: 'all',          label: 'All' },
    { id: 'lower_thirds', label: 'Lower-Thirds' },
    { id: 'callouts',     label: 'Callouts' },
    { id: 'shapes',       label: 'Shapes' },
    { id: 'arrows',       label: 'Arrows' },
    { id: 'badges',       label: 'Badges' },
  ];

  const ANIM_OPTIONS = [
    ['none',       'None'],
    ['fade',       'Fade'],
    ['slide_left', 'Slide Left'],
    ['slide_up',   'Slide Up'],
    ['pop',        'Pop'],
  ];

  const PRESETS = [
    // --- Lower-Thirds (4) ---
    {
      id: 'lt_fanward',
      name: 'Fanward Glass',
      cat: 'lower_thirds',
      catLabel: 'LT',
      vbW: 420,
      vbH: 96,
      x_pct: 0.27,
      y_pct: 0.82,
      w_pct: 0.42,
      text: 'Alex Morgan',
      subtext: 'Creative Director · Studio',
      primary_color: '#121318',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_left',
      anim_out: 'fade',
    },
    {
      id: 'lt_bold',
      name: 'Bold Block',
      cat: 'lower_thirds',
      catLabel: 'LT',
      vbW: 420,
      vbH: 96,
      x_pct: 0.27,
      y_pct: 0.82,
      w_pct: 0.42,
      text: 'KEY TAKEAWAY',
      subtext: 'How retention jumped 2.4× in one edit',
      primary_color: '#14151a',
      accent_color: '#00c1cd',
      text_color: '#071417',
      anim_in: 'slide_left',
      anim_out: 'fade',
    },
    {
      id: 'lt_minimal',
      name: 'Minimal Hairline',
      cat: 'lower_thirds',
      catLabel: 'LT',
      vbW: 400,
      vbH: 88,
      x_pct: 0.26,
      y_pct: 0.82,
      w_pct: 0.38,
      text: 'Jordan Rivera',
      subtext: 'LEAD ENGINEER',
      primary_color: '#0d0e12',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'fade',
      anim_out: 'fade',
    },
    {
      id: 'lt_gradient',
      name: 'Gradient Strip',
      cat: 'lower_thirds',
      catLabel: 'LT',
      vbW: 420,
      vbH: 90,
      x_pct: 0.27,
      y_pct: 0.82,
      w_pct: 0.40,
      text: 'Chapter One',
      subtext: 'Building clarity on the timeline',
      primary_color: '#101217',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_up',
      anim_out: 'fade',
    },

    // --- Callouts (4) ---
    {
      id: 'co_cta',
      name: 'CTA Pill',
      cat: 'callouts',
      catLabel: 'Call',
      vbW: 280,
      vbH: 76,
      x_pct: 0.50,
      y_pct: 0.84,
      w_pct: 0.28,
      text: 'FOLLOW',
      subtext: 'LEARN MORE',
      primary_color: '#101419',
      accent_color: '#00c1cd',
      text_color: '#051316',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'co_stat',
      name: 'KPI Stat Card',
      cat: 'callouts',
      catLabel: 'Call',
      vbW: 256,
      vbH: 118,
      x_pct: 0.80,
      y_pct: 0.22,
      w_pct: 0.25,
      text: '3.4×',
      subtext: 'GROWTH',
      primary_color: '#121318',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'co_quote',
      name: 'Quote Card',
      cat: 'callouts',
      catLabel: 'Call',
      vbW: 360,
      vbH: 128,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.40,
      text: 'Clarity beats hype every single time.',
      subtext: 'STUDIO NOTES',
      primary_color: '#13141a',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_up',
      anim_out: 'fade',
    },
    {
      id: 'co_note',
      name: 'Pinned Tip',
      cat: 'callouts',
      catLabel: 'Call',
      vbW: 310,
      vbH: 80,
      x_pct: 0.25,
      y_pct: 0.18,
      w_pct: 0.31,
      text: 'Cut right on the motion peak',
      subtext: 'PRO TIP',
      primary_color: '#14151b',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_left',
      anim_out: 'fade',
    },

    // --- Shapes (5) ---
    {
      id: 'sh_rect',
      name: 'Frame Rect',
      cat: 'shapes',
      catLabel: 'Shp',
      vbW: 320,
      vbH: 180,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.34,
      text: '',
      subtext: '',
      primary_color: '#00c1cd',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'fade',
      anim_out: 'fade',
    },
    {
      id: 'sh_circle',
      name: 'Highlight Ring',
      cat: 'shapes',
      catLabel: 'Shp',
      vbW: 180,
      vbH: 180,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.19,
      text: '',
      subtext: '',
      primary_color: '#00c1cd',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'sh_pill',
      name: 'Highlight Pill',
      cat: 'shapes',
      catLabel: 'Shp',
      vbW: 256,
      vbH: 68,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.26,
      text: 'HIGHLIGHT',
      subtext: '',
      primary_color: '#121318',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'sh_line',
      name: 'Accent Divider',
      cat: 'shapes',
      catLabel: 'Shp',
      vbW: 360,
      vbH: 34,
      x_pct: 0.50,
      y_pct: 0.72,
      w_pct: 0.42,
      text: '',
      subtext: '',
      primary_color: '#24d5e0',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'fade',
      anim_out: 'fade',
    },
    {
      id: 'sh_progress',
      name: 'Progress Bar',
      cat: 'shapes',
      catLabel: 'Shp',
      vbW: 420,
      vbH: 34,
      x_pct: 0.50,
      y_pct: 0.94,
      w_pct: 0.78,
      text: '',
      subtext: '',
      primary_color: '#16181f',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'fade',
      anim_out: 'fade',
    },

    // --- Arrows (3) ---
    {
      id: 'ar_right',
      name: 'Bold Pointer',
      cat: 'arrows',
      catLabel: 'Arr',
      vbW: 190,
      vbH: 82,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.19,
      text: '',
      subtext: '',
      primary_color: '#0f1217',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_left',
      anim_out: 'fade',
    },
    {
      id: 'ar_curved',
      name: 'Curved Callout',
      cat: 'arrows',
      catLabel: 'Arr',
      vbW: 224,
      vbH: 132,
      x_pct: 0.56,
      y_pct: 0.44,
      w_pct: 0.24,
      text: 'Look here',
      subtext: '',
      primary_color: '#101218',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'fade',
      anim_out: 'fade',
    },
    {
      id: 'ar_burst',
      name: 'Focus Brackets',
      cat: 'arrows',
      catLabel: 'Arr',
      vbW: 220,
      vbH: 150,
      x_pct: 0.50,
      y_pct: 0.50,
      w_pct: 0.26,
      text: '',
      subtext: '',
      primary_color: '#00c1cd',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'pop',
      anim_out: 'fade',
    },

    // --- Badges (3) ---
    {
      id: 'bg_live',
      name: 'LIVE / NEW Pill',
      cat: 'badges',
      catLabel: 'Bdg',
      vbW: 146,
      vbH: 50,
      x_pct: 0.14,
      y_pct: 0.12,
      w_pct: 0.14,
      text: 'LIVE',
      subtext: '',
      primary_color: '#191013',
      accent_color: '#ef4444',
      text_color: '#ffffff',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'bg_verified',
      name: 'Verified Badge',
      cat: 'badges',
      catLabel: 'Bdg',
      vbW: 186,
      vbH: 56,
      x_pct: 0.84,
      y_pct: 0.12,
      w_pct: 0.19,
      text: 'VERIFIED',
      subtext: '',
      primary_color: '#101619',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'pop',
      anim_out: 'fade',
    },
    {
      id: 'bg_timer',
      name: 'Chapter / Timer',
      cat: 'badges',
      catLabel: 'Bdg',
      vbW: 196,
      vbH: 56,
      x_pct: 0.15,
      y_pct: 0.12,
      w_pct: 0.20,
      text: '01',
      subtext: 'INTRO',
      primary_color: '#121318',
      accent_color: '#00c1cd',
      text_color: '#f4f6f8',
      anim_in: 'slide_left',
      anim_out: 'fade',
    },
  ];

  const PRESET_MAP = new Map(PRESETS.map(p => [p.id, p]));
  function getPreset(presetId) {
    return PRESET_MAP.get(presetId) || PRESETS[0];
  }

  // ---------- Pure-SVG Vector Builder ----------
  function buildSvgMarkup(g, opts = {}) {
    const preset = PRESET_MAP.get(g?.preset_id) || PRESETS[0];
    const isThumb = !!opts.thumb;
    const prog = clamp(opts.progress !== undefined ? opts.progress : (isThumb ? 0.68 : 0), 0, 1);
    const idP = safeId(opts.idPrefix || (isThumb ? `gp_th_${preset.id}` : `gp_${g?.id || preset.id}`));

    const primary = safeColor(g?.primary_color, preset.primary_color);
    const accent = safeColor(g?.accent_color, preset.accent_color);
    const textCol = safeColor(g?.text_color, preset.text_color);
    const rawText = g?.text !== undefined && g?.text !== null ? String(g.text) : preset.text;
    const rawSub = g?.subtext !== undefined && g?.subtext !== null ? String(g.subtext) : preset.subtext;

    const fontSans = `Inter, 'Segoe UI', system-ui, -apple-system, sans-serif`;
    const fontMono = `'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace`;
    const W = preset.vbW;
    const H = preset.vbH;

    let defs = '';
    let body = '';

    switch (preset.id) {
      /* ---------------- LOWER-THIRDS ---------------- */
      case 'lt_fanward': {
        const title = escHtml(truncText(rawText || 'Speaker Name', 28));
        const sub = escHtml(truncText(rawSub || '', 38));
        defs = `
          <linearGradient id="${idP}_bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="${hexToRgba(primary, 0.90)}"/>
            <stop offset="100%" stop-color="${hexToRgba(primary, 0.72)}"/>
          </linearGradient>
          <linearGradient id="${idP}_bar" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${accent}"/>
            <stop offset="100%" stop-color="${hexToRgba(accent, 0.55)}"/>
          </linearGradient>
          <linearGradient id="${idP}_sheen" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="rgba(255,255,255,0.10)"/>
            <stop offset="42%" stop-color="rgba(255,255,255,0.02)"/>
            <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
          </linearGradient>`;
        body = `
          <rect x="6" y="10" width="408" height="76" rx="10" fill="url(#${idP}_bg)" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>
          <rect x="6" y="10" width="408" height="76" rx="10" fill="url(#${idP}_sheen)"/>
          <rect x="16" y="20" width="5" height="56" rx="2.5" fill="url(#${idP}_bar)"/>
          <rect x="34" y="22" width="16" height="2.5" rx="1.25" fill="${accent}" opacity="0.85"/>
          <circle cx="56" cy="23.25" r="2" fill="${accent}" opacity="0.6"/>
          <text x="34" y="${sub ? 50 : 55}" fill="${textCol}" font-family="${fontSans}" font-size="23" font-weight="700" letter-spacing="-0.3">${title}</text>
          ${sub ? `<text x="34" y="70" fill="${hexToRgba(textCol, 0.72)}" font-family="${fontSans}" font-size="13" font-weight="500" letter-spacing="0.25">${sub}</text>` : ''}`;
        break;
      }

      case 'lt_bold': {
        const title = escHtml(truncText(rawText || 'HEADLINE', 24));
        const sub = escHtml(truncText(rawSub || '', 40));
        const fgOnAccent = safeColor(g?.text_color, isLightHex(accent) ? '#071417' : '#ffffff');
        body = `
          <polygon points="10,12 396,12 384,52 10,52" fill="${accent}"/>
          <polygon points="10,12 18,12 18,52 10,52" fill="rgba(255,255,255,0.32)"/>
          <text x="28" y="39" fill="${fgOnAccent}" font-family="${fontSans}" font-size="21" font-weight="800" letter-spacing="0.8">${title}</text>
          ${sub ? `
            <polygon points="22,55 408,55 398,84 22,84" fill="${hexToRgba(primary, 0.94)}" stroke="rgba(255,255,255,0.10)" stroke-width="1"/>
            <rect x="22" y="55" width="4" height="29" fill="${accent}"/>
            <text x="36" y="74" fill="#f1f3f5" font-family="${fontSans}" font-size="13" font-weight="500" letter-spacing="0.2">${sub}</text>` : ''}`;
        break;
      }

      case 'lt_minimal': {
        const title = escHtml(truncText(rawText || 'Name', 28));
        const sub = escHtml(truncText((rawSub || '').toUpperCase(), 32));
        defs = `
          <linearGradient id="${idP}_fade" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${hexToRgba(primary, 0.72)}"/>
            <stop offset="78%" stop-color="${hexToRgba(primary, 0.18)}"/>
            <stop offset="100%" stop-color="${hexToRgba(primary, 0)}"/>
          </linearGradient>`;
        body = `
          <rect x="4" y="10" width="388" height="68" rx="4" fill="url(#${idP}_fade)"/>
          <line x1="16" y1="16" x2="16" y2="72" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          <polygon points="16,40 20,44 16,48 12,44" fill="${accent}"/>
          <text x="32" y="${sub ? 44 : 50}" fill="${textCol}" font-family="${fontSans}" font-size="24" font-weight="600" letter-spacing="-0.2">${title}</text>
          ${sub ? `<text x="33" y="64" fill="${hexToRgba(textCol, 0.75)}" font-family="${fontMono}" font-size="11" font-weight="500" letter-spacing="2.2">${sub}</text>` : ''}`;
        break;
      }

      case 'lt_gradient': {
        const title = escHtml(truncText(rawText || 'Chapter Title', 28));
        const sub = escHtml(truncText(rawSub || '', 40));
        defs = `
          <linearGradient id="${idP}_strip" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${accent}"/>
            <stop offset="65%" stop-color="${hexToRgba(accent, 0.55)}"/>
            <stop offset="100%" stop-color="${hexToRgba(accent, 0)}"/>
          </linearGradient>
          <linearGradient id="${idP}_soft" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${hexToRgba(primary, 0.68)}"/>
            <stop offset="100%" stop-color="${hexToRgba(primary, 0)}"/>
          </linearGradient>`;
        body = `
          <rect x="6" y="10" width="408" height="62" rx="6" fill="url(#${idP}_soft)"/>
          <text x="20" y="${sub ? 41 : 47}" fill="${textCol}" font-family="${fontSans}" font-size="24" font-weight="700" letter-spacing="-0.3">${title}</text>
          ${sub ? `<text x="21" y="60" fill="${hexToRgba(textCol, 0.76)}" font-family="${fontSans}" font-size="13" font-weight="400">${sub}</text>` : ''}
          <rect x="10" y="74" width="398" height="5" rx="2.5" fill="url(#${idP}_strip)"/>
          <circle cx="13" cy="76.5" r="4" fill="${textCol}" opacity="0.9"/>`;
        break;
      }

      /* ---------------- CALLOUTS ---------------- */
      case 'co_cta': {
        const title = escHtml(truncText((rawText || 'FOLLOW').toUpperCase(), 16));
        const sub = escHtml(truncText((rawSub || '').toUpperCase(), 18));
        const fgOnAccent = safeColor(g?.text_color, isLightHex(accent) ? '#051316' : '#ffffff');
        defs = `
          <linearGradient id="${idP}_cta" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="${accent}"/>
            <stop offset="100%" stop-color="${hexToRgba(accent, 0.78)}"/>
          </linearGradient>`;
        body = `
          <rect x="8" y="8" width="264" height="60" rx="30" fill="${hexToRgba(primary, 0.90)}" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>
          <rect x="12" y="12" width="256" height="52" rx="26" fill="url(#${idP}_cta)"/>
          <circle cx="42" cy="38" r="10" fill="rgba(255,255,255,0.22)"/>
          <circle cx="42" cy="38" r="4.5" fill="${fgOnAccent}"/>
          <text x="${sub ? 132 : 134}" y="${sub ? 35 : 44}" text-anchor="middle" fill="${fgOnAccent}" font-family="${fontSans}" font-size="${sub ? 19 : 20}" font-weight="800" letter-spacing="1.4">${title}</text>
          ${sub ? `<text x="132" y="51" text-anchor="middle" fill="${hexToRgba(fgOnAccent, 0.78)}" font-family="${fontMono}" font-size="9.5" font-weight="600" letter-spacing="1.6">${sub}</text>` : ''}
          <circle cx="238" cy="38" r="14" fill="rgba(0,0,0,0.16)"/>
          <path d="M235 32.5L241.5 38L235 43.5" fill="none" stroke="${fgOnAccent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`;
        break;
      }

      case 'co_stat': {
        const kpi = escHtml(truncText(rawText || '3.4×', 10));
        const label = escHtml(truncText((rawSub || 'GROWTH').toUpperCase(), 20));
        defs = `
          <linearGradient id="${idP}_sbg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${hexToRgba(primary, 0.94)}"/>
            <stop offset="100%" stop-color="${hexToRgba(primary, 0.80)}"/>
          </linearGradient>
          <linearGradient id="${idP}_spk" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${hexToRgba(accent, 0.34)}"/>
            <stop offset="100%" stop-color="${hexToRgba(accent, 0)}"/>
          </linearGradient>`;
        body = `
          <rect x="6" y="6" width="244" height="106" rx="12" fill="url(#${idP}_sbg)" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>
          <rect x="20" y="6" width="76" height="3.5" rx="1.75" fill="${accent}"/>
          <path d="M150 86 L172 72 L192 78 L216 50 L236 38 L236 96 L150 96 Z" fill="url(#${idP}_spk)"/>
          <path d="M150 86 L172 72 L192 78 L216 50 L236 38" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="236" cy="38" r="3.6" fill="${accent}"/>
          <text x="22" y="64" fill="${textCol}" font-family="${fontSans}" font-size="44" font-weight="800" letter-spacing="-1.2">${kpi}</text>
          <text x="24" y="92" fill="${accent}" font-family="${fontMono}" font-size="11.5" font-weight="600" letter-spacing="1.8">${label}</text>`;
        break;
      }

      case 'co_quote': {
        const quote = escHtml(truncText(rawText || 'Clarity beats hype.', 42));
        const author = escHtml(truncText((rawSub || '').toUpperCase(), 26));
        defs = `
          <linearGradient id="${idP}_qbg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="${hexToRgba(primary, 0.92)}"/>
            <stop offset="100%" stop-color="${hexToRgba(primary, 0.78)}"/>
          </linearGradient>`;
        body = `
          <rect x="8" y="8" width="344" height="112" rx="12" fill="url(#${idP}_qbg)" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>
          <path d="M8 38 L8 20 A12 12 0 0 1 20 8 L64 8" fill="none" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          <text x="24" y="54" fill="${hexToRgba(accent, 0.45)}" font-family="Georgia, serif" font-size="58" font-weight="700">“</text>
          <text x="58" y="62" fill="${textCol}" font-family="${fontSans}" font-size="17" font-weight="600" letter-spacing="-0.15">${quote}</text>
          <line x1="58" y1="80" x2="108" y2="80" stroke="${accent}" stroke-width="2" stroke-linecap="round"/>
          ${author ? `<text x="58" y="99" fill="${hexToRgba(textCol, 0.70)}" font-family="${fontMono}" font-size="10.5" font-weight="500" letter-spacing="1.6">${author}</text>` : ''}`;
        break;
      }

      case 'co_note': {
        const note = escHtml(truncText(rawText || 'Quick tip goes here', 30));
        const tag = escHtml(truncText((rawSub || 'NOTE').toUpperCase(), 14));
        const fgOnAccent = isLightHex(accent) ? '#051316' : '#ffffff';
        body = `
          <rect x="6" y="8" width="298" height="64" rx="10" fill="${hexToRgba(primary, 0.92)}" stroke="${hexToRgba(accent, 0.45)}" stroke-width="1.2"/>
          <circle cx="38" cy="40" r="18" fill="${accent}"/>
          <path d="M38 29 L43 37 L40 37 L40 43 L42 46 L38 44 L34 46 L36 43 L36 37 L33 37 Z" fill="${fgOnAccent}"/>
          <text x="68" y="33" fill="${accent}" font-family="${fontMono}" font-size="10" font-weight="700" letter-spacing="1.8">${tag}</text>
          <text x="68" y="54" fill="${textCol}" font-family="${fontSans}" font-size="15.5" font-weight="600">${note}</text>`;
        break;
      }

      /* ---------------- SHAPES ---------------- */
      case 'sh_rect': {
        const label = escHtml(truncText(rawText || '', 22));
        body = `
          <rect x="10" y="10" width="300" height="160" rx="16" fill="${hexToRgba(accent, 0.06)}" stroke="${hexToRgba(primary, 0.65)}" stroke-width="2.5"/>
          <path d="M10 42 L10 26 A16 16 0 0 1 26 10 L46 10" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
          <path d="M274 10 L294 10 A16 16 0 0 1 310 26 L310 42" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
          <path d="M310 138 L310 154 A16 16 0 0 1 294 170 L274 170" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
          <path d="M46 170 L26 170 A16 16 0 0 1 10 154 L10 138" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
          ${label ? `
            <rect x="24" y="22" width="${Math.min(268, 28 + label.length * 8.2)}" height="24" rx="12" fill="${hexToRgba('#0e0e10', 0.85)}" stroke="${accent}" stroke-width="1"/>
            <text x="36" y="38" fill="${textCol}" font-family="${fontSans}" font-size="11.5" font-weight="600" letter-spacing="0.4">${label}</text>` : ''}`;
        break;
      }

      case 'sh_circle': {
        const label = escHtml(truncText(rawText || '', 12));
        body = `
          <circle cx="90" cy="90" r="78" fill="${hexToRgba(accent, 0.05)}" stroke="${hexToRgba(primary, 0.45)}" stroke-width="2" stroke-dasharray="8 6"/>
          <circle cx="90" cy="90" r="64" fill="none" stroke="${accent}" stroke-width="5"/>
          <line x1="90" y1="6" x2="90" y2="20" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          <line x1="90" y1="160" x2="90" y2="174" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          <line x1="6" y1="90" x2="20" y2="90" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          <line x1="160" y1="90" x2="174" y2="90" stroke="${accent}" stroke-width="3" stroke-linecap="round"/>
          ${label ? `<text x="90" y="96" text-anchor="middle" fill="${textCol}" font-family="${fontSans}" font-size="18" font-weight="700">${label}</text>` : ''}`;
        break;
      }

      case 'sh_pill': {
        const label = escHtml(truncText(rawText || '', 18));
        body = `
          <rect x="8" y="8" width="240" height="52" rx="26" fill="${hexToRgba(primary, 0.80)}" stroke="${accent}" stroke-width="2.5"/>
          <circle cx="36" cy="34" r="6" fill="${accent}"/>
          ${label ? `<text x="136" y="40" text-anchor="middle" fill="${textCol}" font-family="${fontSans}" font-size="18" font-weight="700" letter-spacing="1.0">${label}</text>` : ''}`;
        break;
      }

      case 'sh_line': {
        defs = `
          <linearGradient id="${idP}_ln" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${hexToRgba(accent, 0)}"/>
            <stop offset="18%" stop-color="${accent}"/>
            <stop offset="50%" stop-color="${primary}"/>
            <stop offset="82%" stop-color="${accent}"/>
            <stop offset="100%" stop-color="${hexToRgba(accent, 0)}"/>
          </linearGradient>`;
        body = `
          <line x1="12" y1="17" x2="348" y2="17" stroke="url(#${idP}_ln)" stroke-width="4" stroke-linecap="round"/>
          <polygon points="180,9 188,17 180,25 172,17" fill="${accent}" stroke="rgba(0,0,0,0.4)" stroke-width="1"/>
          <circle cx="66" cy="17" r="3" fill="${accent}"/>
          <circle cx="294" cy="17" r="3" fill="${accent}"/>`;
        break;
      }

      case 'sh_progress': {
        const trackX = 8, trackY = 10, trackW = 404, trackH = 14;
        const fillW = Math.max(0, Math.min(trackW, trackW * prog));
        const dotCx = Math.max(trackX + 6, Math.min(trackX + trackW, trackX + fillW));
        defs = `
          <linearGradient id="${idP}_prg" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="${hexToRgba(accent, 0.72)}"/>
            <stop offset="100%" stop-color="${accent}"/>
          </linearGradient>`;
        body = `
          <rect x="${trackX}" y="${trackY}" width="${trackW}" height="${trackH}" rx="7" fill="${hexToRgba(primary, 0.82)}" stroke="rgba(255,255,255,0.16)" stroke-width="1"/>
          <rect data-gp-progress-fill="1" data-max-w="${trackW}" x="${trackX}" y="${trackY}" width="${fillW.toFixed(1)}" height="${trackH}" rx="7" fill="url(#${idP}_prg)"/>
          <circle data-gp-progress-dot="1" data-min-x="${trackX}" data-max-w="${trackW}" cx="${dotCx.toFixed(1)}" cy="${trackY + trackH / 2}" r="6" fill="#ffffff" stroke="${accent}" stroke-width="2.5"/>`;
        break;
      }

      /* ---------------- ARROWS ---------------- */
      case 'ar_right': {
        const label = escHtml(truncText(rawText || '', 14));
        body = `
          ${label ? `<text x="16" y="20" fill="${textCol}" font-family="${fontSans}" font-size="13" font-weight="700" letter-spacing="0.4">${label}</text>` : ''}
          <path d="M12 43 H118 V24 L176 50 L118 76 V57 H12 Q8 57 8 50 Q8 43 12 43 Z" fill="${accent}" stroke="${hexToRgba(primary, 0.65)}" stroke-width="2" stroke-linejoin="round"/>
          <line x1="20" y1="47.5" x2="116" y2="47.5" stroke="rgba(255,255,255,0.38)" stroke-width="2" stroke-linecap="round"/>`;
        break;
      }

      case 'ar_curved': {
        const label = escHtml(truncText(rawText || '', 16));
        body = `
          ${label ? `
            <rect x="6" y="8" width="${Math.min(130, 22 + label.length * 7.6)}" height="28" rx="14" fill="${hexToRgba(primary, 0.88)}" stroke="${accent}" stroke-width="1.2"/>
            <text x="18" y="26" fill="${textCol}" font-family="${fontSans}" font-size="12.5" font-weight="600">${label}</text>` : ''}
          <circle cx="28" cy="108" r="6" fill="${accent}" stroke="${hexToRgba(primary, 0.85)}" stroke-width="2"/>
          <path d="M34 106 C84 108, 128 76, 176 42" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round"/>
          <path d="M158 34 L190 32 L176 62" fill="none" stroke="${accent}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`;
        break;
      }

      case 'ar_burst': {
        const label = escHtml(truncText(rawText || '', 12));
        body = `
          <rect x="20" y="16" width="180" height="118" rx="6" fill="${hexToRgba(accent, 0.04)}"/>
          <path d="M16 48 V14 H52" fill="none" stroke="${accent}" stroke-width="5.5" stroke-linecap="square" stroke-linejoin="miter"/>
          <path d="M168 14 H204 V48" fill="none" stroke="${accent}" stroke-width="5.5" stroke-linecap="square" stroke-linejoin="miter"/>
          <path d="M204 102 V136 H168" fill="none" stroke="${accent}" stroke-width="5.5" stroke-linecap="square" stroke-linejoin="miter"/>
          <path d="M52 136 H16 V102" fill="none" stroke="${accent}" stroke-width="5.5" stroke-linecap="square" stroke-linejoin="miter"/>
          <line x1="100" y1="75" x2="120" y2="75" stroke="${hexToRgba(accent, 0.8)}" stroke-width="2"/>
          <line x1="110" y1="65" x2="110" y2="85" stroke="${hexToRgba(accent, 0.8)}" stroke-width="2"/>
          ${label ? `<text x="110" y="124" text-anchor="middle" fill="${textCol}" font-family="${fontMono}" font-size="11" font-weight="600" letter-spacing="1.4">${label}</text>` : ''}`;
        break;
      }

      /* ---------------- BADGES ---------------- */
      case 'bg_live': {
        const label = escHtml(truncText((rawText || 'LIVE').toUpperCase(), 10));
        body = `
          <rect x="6" y="6" width="134" height="38" rx="19" fill="${hexToRgba(primary, 0.90)}" stroke="${hexToRgba(accent, 0.72)}" stroke-width="1.5"/>
          <circle cx="30" cy="25" r="10" fill="${hexToRgba(accent, 0.25)}"/>
          <circle cx="30" cy="25" r="5.5" fill="${accent}"/>
          <text x="82" y="31" text-anchor="middle" fill="${textCol}" font-family="${fontSans}" font-size="16" font-weight="800" letter-spacing="2.2">${label}</text>`;
        break;
      }

      case 'bg_verified': {
        const label = escHtml(truncText((rawText || 'VERIFIED').toUpperCase(), 11));
        const fgCheck = isLightHex(accent) ? '#051316' : '#ffffff';
        body = `
          <rect x="18" y="10" width="160" height="36" rx="18" fill="${hexToRgba(primary, 0.92)}" stroke="${hexToRgba(accent, 0.55)}" stroke-width="1.4"/>
          <circle cx="30" cy="28" r="20" fill="${accent}" stroke="${hexToRgba(primary, 0.95)}" stroke-width="3"/>
          <path d="M21 28.5 L27 34.5 L39.5 21.5" fill="none" stroke="${fgCheck}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
          <text x="112" y="33" text-anchor="middle" fill="${textCol}" font-family="${fontMono}" font-size="13" font-weight="700" letter-spacing="1.4">${label}</text>`;
        break;
      }

      case 'bg_timer': {
        const num = escHtml(truncText(rawText || '01', 6));
        const sub = escHtml(truncText((rawSub || 'INTRO').toUpperCase(), 10));
        const r = 13;
        const circ = 2 * Math.PI * r;
        const dashOff = circ * (1 - prog);
        body = `
          <rect x="6" y="6" width="184" height="44" rx="22" fill="${hexToRgba(primary, 0.92)}" stroke="rgba(255,255,255,0.14)" stroke-width="1.2"/>
          <circle cx="31" cy="28" r="${r}" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="3"/>
          <circle data-gp-ring-progress="1" data-circ="${circ.toFixed(2)}" cx="31" cy="28" r="${r}" fill="none" stroke="${accent}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOff.toFixed(2)}" transform="rotate(-90 31 28)"/>
          <circle cx="31" cy="28" r="2.2" fill="${accent}"/>
          <line x1="31" y1="28" x2="31" y2="21" stroke="${textCol}" stroke-width="1.8" stroke-linecap="round"/>
          <line x1="31" y1="28" x2="36" y2="30" stroke="${textCol}" stroke-width="1.5" stroke-linecap="round"/>
          <text x="54" y="34" fill="${accent}" font-family="${fontMono}" font-size="18" font-weight="700">${num}</text>
          ${sub ? `
            <line x1="88" y1="18" x2="88" y2="38" stroke="rgba(255,255,255,0.18)" stroke-width="1"/>
            <text x="98" y="33" fill="${textCol}" font-family="${fontMono}" font-size="12" font-weight="600" letter-spacing="1.5">${sub}</text>` : ''}`;
        break;
      }

      default:
        body = `<rect x="8" y="8" width="${W - 16}" height="${H - 16}" rx="10" fill="${hexToRgba(primary, 0.85)}" stroke="${accent}" stroke-width="2"/>`;
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${escHtml(rawText || preset.name)}">${defs ? `<defs>${defs}</defs>` : ''}${body}</svg>`;
  }

  // ---------- Add Graphic / Adjustment Layer ----------
  function addGraphic(presetId, opts = {}) {
    const S = getS();
    if (!S || !S.state?.project) return null;
    const preset = getPreset(presetId);
    const brand = readBrandColors(S.state.project);
    const t0 = round2(Math.max(0, opts.start !== undefined ? Number(opts.start) : (S.state.playhead || 0)));
    const dur = Math.max(0.2, Number(opts.dur || 4.0));
    const end = round2(opts.end !== undefined ? Number(opts.end) : (t0 + dur));
    const id = genId('gfx');

    const record = {
      id,
      kind: opts.kind || 'vector',
      preset_id: preset.id,
      name: opts.name || preset.name,
      lane: opts.lane || 'ov_graphics',
      start: t0,
      end,
      x_pct: opts.x_pct !== undefined ? Number(opts.x_pct) : preset.x_pct,
      y_pct: opts.y_pct !== undefined ? Number(opts.y_pct) : preset.y_pct,
      w_pct: opts.w_pct !== undefined ? Number(opts.w_pct) : preset.w_pct,
      scale: opts.scale !== undefined ? Number(opts.scale) : 1,
      rotate_deg: opts.rotate_deg !== undefined ? Number(opts.rotate_deg) : 0,
      opacity: opts.opacity !== undefined ? Number(opts.opacity) : 1,
      text: opts.text !== undefined ? String(opts.text) : preset.text,
      subtext: opts.subtext !== undefined ? String(opts.subtext) : preset.subtext,
      primary_color: opts.primary_color || (brand?.primary || preset.primary_color),
      accent_color: opts.accent_color || (brand?.accent || preset.accent_color),
      text_color: opts.text_color || (brand?.text || preset.text_color),
      anim_in: opts.anim_in || preset.anim_in || 'fade',
      anim_out: opts.anim_out || preset.anim_out || 'fade',
      anim_in_dur: opts.anim_in_dur !== undefined ? Number(opts.anim_in_dur) : 0.35,
      anim_out_dur: opts.anim_out_dur !== undefined ? Number(opts.anim_out_dur) : 0.30,
      disabled: false,
    };
    if (opts.src) record.src = String(opts.src);

    S.mutate(p => {
      if (!Array.isArray(p.graphics)) p.graphics = [];
      p.graphics.push(record);
      p.graphics.sort((a, b) => (a.start || 0) - (b.start || 0));
    }, 'edit', true);

    S.selectSingle?.('graphic', id);
    S.showToast?.(`Added "${record.name}" @ ${S.fmtTime ? S.fmtTime(t0) : t0.toFixed(2) + 's'}`);
    return record;
  }

  function addAdjustmentLayer(opts = {}) {
    const S = getS();
    if (!S || !S.state?.project) return null;
    const t0 = round2(Math.max(0, opts.at !== undefined ? Number(opts.at) : (S.state.playhead || 0)));
    const dur = Math.max(0.2, Number(opts.dur || 5.0));
    const end = round2(opts.end !== undefined ? Number(opts.end) : (t0 + dur));
    const id = genId('adj');

    const record = {
      id,
      kind: 'adjustment',
      name: opts.name || 'Adjustment Layer',
      lane: opts.lane || 'ov_adj',
      at: t0,
      end,
      dur: round2(end - t0),
      adjust: opts.adjust ? { ...opts.adjust } : {},
      filter_preset: opts.filter_preset || 'none',
      color_wheels: opts.color_wheels || null,
      lut_id: opts.lut_id || '',
      lut_intensity: opts.lut_intensity !== undefined ? Number(opts.lut_intensity) : 1,
      effect_preset: opts.effect_preset || 'none',
      disabled: false,
    };

    S.mutate(p => {
      if (!Array.isArray(p.shots)) p.shots = [];
      p.shots.push(record);
    }, 'edit', true);

    S.selectSingle?.('shot', id);
    S.showToast?.(`Added Adjustment Layer @ ${S.fmtTime ? S.fmtTime(t0) : t0.toFixed(2) + 's'}`);
    return record;
  }

  // ---------- Adjustment Layer Evaluator ----------
  function getActiveAdjustment(t, stateArg) {
    const S = getS();
    const st = stateArg || S?.state;
    const proj = st?.project;
    if (!proj || !Array.isArray(proj.shots) || !proj.shots.length) return null;
    const hidden = st.hiddenLanes instanceof Set ? st.hiddenLanes : new Set(st.hiddenLanes || []);
    const shots = proj.shots;

    // Build top-to-bottom lane priority stack (matching EditorState.shotAt semantics)
    const ovLanes = typeof S?.getOverlayLanes === 'function' ? S.getOverlayLanes() : [];
    const seen = new Set(ovLanes);
    const extraOv = [];
    for (const s of shots) {
      if (s?.kind === 'adjustment' && s.lane && s.lane !== 'main' && !seen.has(s.lane)) {
        seen.add(s.lane);
        extraOv.push(s.lane);
      }
    }
    const stack = ['ov_adj', ...ovLanes.filter(l => l !== 'ov_adj'), ...extraOv.filter(l => l !== 'ov_adj'), 'main'];

    for (const laneId of stack) {
      if (hidden.has(laneId)) continue;
      for (let i = shots.length - 1; i >= 0; i--) {
        const s = shots[i];
        if (!s || s.kind !== 'adjustment' || s.disabled) continue;
        const sl = s.lane || 'main';
        if (sl !== laneId) continue;
        const start = Number(s.at) || 0;
        const end = (s.end !== undefined && s.end !== null) ? Number(s.end) : (start + (Number(s.dur) || 5));
        if (t >= start - 0.001 && t < end) {
          return {
            shot: s,
            adjust: (s.adjust && typeof s.adjust === 'object') ? { ...s.adjust } : {},
            filter_preset: s.filter_preset || 'none',
            color_wheels: s.color_wheels || null,
            lut_id: s.lut_id || '',
            lut_intensity: s.lut_intensity !== undefined ? Number(s.lut_intensity) : 1,
            effect_preset: s.effect_preset || 'none',
          };
        }
      }
    }
    return null;
  }

  // ---------- Pure-SVG Gallery Renderer ----------
  let activeCategory = 'all';

  function renderGallery(container) {
    if (!container) return;
    ensureStyles();

    const draw = () => {
      const filtered = activeCategory === 'all'
        ? PRESETS
        : PRESETS.filter(p => p.cat === activeCategory);

      const catPillsHtml = CATEGORIES.map(c =>
        `<button type="button" class="pill ${activeCategory === c.id ? 'active' : ''}" data-gp-cat="${escHtml(c.id)}">${escHtml(c.label)}</button>`
      ).join('');

      let cardsHtml = '';
      if (activeCategory === 'all') {
        for (const cat of CATEGORIES) {
          if (cat.id === 'all') continue;
          const items = PRESETS.filter(p => p.cat === cat.id);
          if (!items.length) continue;
          cardsHtml += `<div class="gp-sec-label">${escHtml(cat.label)} (${items.length})</div>`;
          cardsHtml += items.map(p => cardMarkup(p)).join('');
        }
      } else {
        cardsHtml = filtered.map(p => cardMarkup(p)).join('');
      }

      container.innerHTML = `
        <div class="gp-root">
          <div class="gp-top-bar">
            <button type="button" class="gp-adj-btn" data-gp-add-adj="1" title="Add an Adjustment Layer clip covering 5s from the playhead">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <line x1="2" y1="4.5" x2="14" y2="4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
                <circle cx="5.5" cy="4.5" r="1.9" fill="#0e0e10" stroke="currentColor" stroke-width="1.4"/>
                <line x1="2" y1="8.5" x2="14" y2="8.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
                <circle cx="10.5" cy="8.5" r="1.9" fill="#0e0e10" stroke="currentColor" stroke-width="1.4"/>
                <line x1="2" y1="12.5" x2="14" y2="12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
                <circle cx="6.5" cy="12.5" r="1.9" fill="#0e0e10" stroke="currentColor" stroke-width="1.4"/>
              </svg>
              <span>+ Adjustment Layer</span>
            </button>
            <div class="gp-adj-hint">Vector graphics drop at playhead (4s · ov_graphics)</div>
          </div>
          <div class="gp-cats" role="tablist" aria-label="Graphics categories">
            ${catPillsHtml}
          </div>
          <div class="gp-grid">
            ${cardsHtml}
          </div>
        </div>`;

      container.querySelector('[data-gp-add-adj]')?.addEventListener('click', () => {
        addAdjustmentLayer();
      });

      container.querySelectorAll('[data-gp-cat]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeCategory = btn.dataset.gpCat || 'all';
          draw();
        });
      });

      container.querySelectorAll('[data-gp-preset]').forEach(card => {
        card.addEventListener('click', () => {
          const pid = card.dataset.gpPreset;
          if (pid) addGraphic(pid);
        });
      });
    };

    draw();
  }

  function cardMarkup(preset) {
    const svg = buildSvgMarkup({ preset_id: preset.id }, { thumb: true, idPrefix: `gp_th_${preset.id}` });
    return `
      <button type="button" class="gp-card" data-gp-preset="${escHtml(preset.id)}" title="Add ${escHtml(preset.name)} at playhead">
        <div class="gp-card-stage">${svg}</div>
        <div class="gp-card-meta">
          <span class="gp-card-name">${escHtml(preset.name)}</span>
          <span class="gp-card-cat">${escHtml(preset.catLabel)}</span>
        </div>
      </button>`;
  }

  // ---------- Live Preview Overlay Renderer (Signature-Cached) ----------
  let lastOverlaySig = '';
  let lastOverlayLayerEl = null;
  let overlayNodes = new Map();
  let draggingId = null;

  function invalidateCache() {
    lastOverlaySig = '';
    overlayNodes.clear();
  }

  function easeOutCubic(p) {
    const c = clamp(p, 0, 1);
    return 1 - Math.pow(1 - c, 3);
  }

  function easeOutBack(p) {
    const t = clamp(p, 0, 1);
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }

  function applyGraphicAnim(type, p, acc, isOut) {
    if (!type || type === 'none') return;
    const e = easeOutCubic(p);
    const inv = 1 - e;
    const sign = isOut ? -1 : 1;
    switch (type) {
      case 'fade':
        acc.opacity *= clamp(p, 0, 1);
        break;
      case 'slide_left':
        acc.tx += inv * 54 * sign;
        acc.opacity *= clamp(p * 1.5, 0, 1);
        break;
      case 'slide_right':
        acc.tx -= inv * 54 * sign;
        acc.opacity *= clamp(p * 1.5, 0, 1);
        break;
      case 'slide_up':
        acc.ty += inv * 44 * sign;
        acc.opacity *= clamp(p * 1.5, 0, 1);
        break;
      case 'slide_down':
        acc.ty -= inv * 44 * sign;
        acc.opacity *= clamp(p * 1.5, 0, 1);
        break;
      case 'pop':
        acc.scale *= Math.max(0.05, easeOutBack(p));
        acc.opacity *= clamp(p * 2.2, 0, 1);
        break;
      default:
        break;
    }
  }

  function isGraphicSelected(st, id) {
    if (!st || !id) return false;
    if (Array.isArray(st.selectedItems) && st.selectedItems.some(it => it?.type === 'graphic' && it?.id === id)) {
      return true;
    }
    return !!(st.selected && st.selected.type === 'graphic' && st.selected.id === id);
  }

  function renderOverlays(stageLayerEl, t, stateArg) {
    if (!stageLayerEl) return;
    ensureStyles();

    const S = getS();
    const st = stateArg || S?.state;
    const proj = st?.project;
    const hidden = st?.hiddenLanes instanceof Set ? st.hiddenLanes : new Set(st?.hiddenLanes || []);
    const locked = st?.lockedLanes instanceof Set ? st.lockedLanes : new Set(st?.lockedLanes || []);

    const rawList = Array.isArray(proj?.graphics) ? proj.graphics : [];
    const active = rawList.filter(g => {
      if (!g || g.disabled) return false;
      const lane = g.lane || 'ov_graphics';
      if (hidden.has(lane)) return false;
      const start = Number(g.start) || 0;
      const end = g.end !== undefined && g.end !== null ? Number(g.end) : (start + 4);
      return t >= start - 0.001 && t <= end;
    });

    if (!active.length) {
      if (lastOverlaySig !== '' || stageLayerEl !== lastOverlayLayerEl) {
        stageLayerEl.innerHTML = '';
        overlayNodes.clear();
        lastOverlaySig = '';
        lastOverlayLayerEl = stageLayerEl;
      }
      return;
    }

    const sig = active.map(g => {
      const sel = isGraphicSelected(st, g.id) ? 1 : 0;
      const lck = locked.has(g.lane || 'ov_graphics') ? 1 : 0;
      return [
        g.id, g.kind || 'vector', g.preset_id || '', g.src || '', g.lane || 'ov_graphics',
        g.start, g.end, g.x_pct, g.y_pct, g.w_pct, g.scale, g.rotate_deg, g.opacity,
        g.text ?? '', g.subtext ?? '', g.primary_color || '', g.accent_color || '', g.text_color || '',
        g.anim_in || '', g.anim_out || '', sel, lck,
      ].join('|');
    }).join(';;');

    if (sig !== lastOverlaySig || stageLayerEl !== lastOverlayLayerEl) {
      if (!draggingId) {
        lastOverlaySig = sig;
        lastOverlayLayerEl = stageLayerEl;
        stageLayerEl.innerHTML = '';
        overlayNodes.clear();

        for (const g of active) {
          const isLogo = g.kind === 'logo' || g.preset_id === 'brand_logo';
          const preset = PRESET_MAP.get(g.preset_id) || PRESETS[0];
          const lane = g.lane || 'ov_graphics';
          const isLocked = locked.has(lane);
          const isSel = isGraphicSelected(st, g.id);

          const defX = isLogo ? 0.90 : preset.x_pct;
          const defY = isLogo ? 0.88 : preset.y_pct;
          const defW = isLogo ? 0.14 : preset.w_pct;

          const el = document.createElement('div');
          el.className = `gp-ov-item${isSel ? ' is-selected' : ''}${isLocked ? ' is-locked' : ''}`;
          el.dataset.gpId = g.id;
          el.style.left = `${(Number(g.x_pct ?? defX) * 100).toFixed(2)}%`;
          el.style.top = `${(Number(g.y_pct ?? defY) * 100).toFixed(2)}%`;
          el.style.width = `${(clamp(g.w_pct ?? defW, 0.04, 1.0) * 100).toFixed(2)}%`;

          if (isLogo) {
            const srcUrl = resolveLogoSrc(g.src);
            if (srcUrl) {
              const img = document.createElement('img');
              img.className = 'gp-logo-img';
              img.src = srcUrl;
              img.alt = g.text || g.name || 'Logo';
              img.draggable = false;
              el.appendChild(img);
            } else {
              el.innerHTML = `<div class="gp-logo-fallback">${escHtml(g.text || g.name || 'LOGO')}</div>`;
            }
          } else {
            const dur = Math.max(0.1, (Number(g.end) || 0) - (Number(g.start) || 0));
            const prog = clamp((t - (Number(g.start) || 0)) / dur, 0, 1);
            el.innerHTML = buildSvgMarkup(g, { progress: prog, idPrefix: `gp_lv_${safeId(g.id)}` });
          }

          el.addEventListener('mousedown', e => {
            if (e.button !== 0) return;
            e.stopPropagation();
            const liveS = getS();
            liveS?.selectSingle?.('graphic', g.id);

            const curLane = g.lane || 'ov_graphics';
            const curLocked = liveS?.state?.lockedLanes?.has?.(curLane);
            if (curLocked) {
              liveS?.showToast?.('Graphics lane is locked');
              return;
            }

            const rect = stageLayerEl.getBoundingClientRect();
            const sx = e.clientX;
            const sy = e.clientY;
            const ox = Number(g.x_pct ?? defX);
            const oy = Number(g.y_pct ?? defY);
            let nextX = ox;
            let nextY = oy;
            let moved = false;
            draggingId = g.id;
            liveS?.acquireDragLease?.();

            const onMove = ev => {
              const dx = ev.clientX - sx;
              const dy = ev.clientY - sy;
              if (!moved && Math.hypot(dx, dy) < 2) return;
              moved = true;
              nextX = round3(clamp(ox + dx / Math.max(1, rect.width), 0.03, 0.97));
              nextY = round3(clamp(oy + dy / Math.max(1, rect.height), 0.03, 0.97));
              el.style.left = `${(nextX * 100).toFixed(2)}%`;
              el.style.top = `${(nextY * 100).toFixed(2)}%`;
            };

            const onUp = () => {
              window.removeEventListener('mousemove', onMove);
              window.removeEventListener('mouseup', onUp);
              draggingId = null;
              liveS?.releaseDragLease?.();
              if (!moved) return;
              // Restore exact original position on the live record before S.mutate snapshots undo history
              const liveRec = (liveS?.state?.project?.graphics || []).find(item => item.id === g.id);
              if (liveRec) {
                liveRec.x_pct = ox;
                liveRec.y_pct = oy;
              }
              liveS?.mutate?.(p => {
                const target = (p.graphics || []).find(item => item.id === g.id);
                if (target) {
                  target.x_pct = nextX;
                  target.y_pct = nextY;
                }
              }, 'edit', true);
            };

            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
          });

          stageLayerEl.appendChild(el);
          overlayNodes.set(g.id, el);
        }
      }
    }

    // Per-frame lightweight updates (animations + live progress bar/ring sync)
    for (const g of active) {
      const el = overlayNodes.get(g.id);
      if (!el) continue;

      const start = Number(g.start) || 0;
      const end = g.end !== undefined && g.end !== null ? Number(g.end) : (start + 4);
      const dur = Math.max(0.1, end - start);
      const localT = clamp(t - start, 0, dur);
      const prog = clamp(localT / dur, 0, 1);

      const baseOp = clamp(g.opacity ?? 1, 0, 1);
      const baseScale = clamp(g.scale ?? 1, 0.1, 5);
      const baseRot = Number(g.rotate_deg || 0);
      const acc = { tx: 0, ty: 0, scale: baseScale, rot: baseRot, opacity: baseOp };

      const aIn = String(g.anim_in || 'none').toLowerCase();
      const aOut = String(g.anim_out || 'none').toLowerCase();
      if (aIn !== 'none') {
        const dIn = clamp(Number(g.anim_in_dur ?? 0.35), 0.05, dur);
        if (localT < dIn) applyGraphicAnim(aIn, clamp(localT / dIn, 0, 1), acc, false);
      }
      if (aOut !== 'none') {
        const dOut = clamp(Number(g.anim_out_dur ?? 0.30), 0.05, dur);
        const rem = dur - localT;
        if (rem < dOut) applyGraphicAnim(aOut, clamp(rem / dOut, 0, 1), acc, true);
      }

      const nextOp = clamp(acc.opacity, 0, 1).toFixed(3);
      if (el.style.opacity !== nextOp) el.style.opacity = nextOp;

      const rotTf = Math.abs(acc.rot) > 0.05 ? ` rotate(${acc.rot.toFixed(2)}deg)` : '';
      const scTf = Math.abs(acc.scale - 1) > 0.002 ? ` scale(${acc.scale.toFixed(3)})` : '';
      const nextTf = (Math.abs(acc.tx) < 0.05 && Math.abs(acc.ty) < 0.05)
        ? `translate(-50%, -50%)${rotTf}${scTf}`
        : `translate(calc(-50% + ${acc.tx.toFixed(1)}px), calc(-50% + ${acc.ty.toFixed(1)}px))${rotTf}${scTf}`;
      if (el.style.transform !== nextTf) el.style.transform = nextTf;

      // Sync animated horizontal progress bar fill & leading indicator dot
      const fillRect = el.querySelector('[data-gp-progress-fill]');
      if (fillRect) {
        const maxW = Number(fillRect.dataset.maxW || 404);
        const w = (maxW * prog).toFixed(1);
        fillRect.setAttribute('width', w);
        const dot = el.querySelector('[data-gp-progress-dot]');
        if (dot) {
          const minX = Number(dot.dataset.minX || 8);
          const cx = clamp(minX + maxW * prog, minX + 6, minX + maxW);
          dot.setAttribute('cx', cx.toFixed(1));
        }
      }

      // Sync timer/chapter badge circular ring progress
      const ringEl = el.querySelector('[data-gp-ring-progress]');
      if (ringEl) {
        const circ = Number(ringEl.dataset.circ || 81.68);
        ringEl.setAttribute('stroke-dashoffset', (circ * (1 - prog)).toFixed(2));
      }
    }
  }

  // ---------- Compact CapCut-Styled Graphic Inspector ----------
  function renderInspector(container, g) {
    if (!container || !g) return;
    ensureStyles();

    const S = getS();
    const isLogo = g.kind === 'logo' || g.preset_id === 'brand_logo';
    const preset = PRESET_MAP.get(g.preset_id) || PRESETS[0];

    const start = round2(Number(g.start) || 0);
    const end = round2(g.end !== undefined && g.end !== null ? Number(g.end) : (start + 4));
    const dur = Math.max(0.1, end - start);
    const posX = Math.round(Number(g.x_pct ?? (isLogo ? 0.90 : preset.x_pct)) * 100);
    const posY = Math.round(Number(g.y_pct ?? (isLogo ? 0.88 : preset.y_pct)) * 100);
    const scalePct = Math.round(clamp(g.scale ?? 1, 0.2, 3.0) * 100);
    const rotDeg = Math.round(clamp(g.rotate_deg ?? 0, -180, 180));
    const opPct = Math.round(clamp(g.opacity ?? 1, 0, 1) * 100);
    const primaryCol = toHexInput(g.primary_color, toHexInput(preset.primary_color, '#121318'));
    const accentCol = toHexInput(g.accent_color, toHexInput(preset.accent_color, '#00c1cd'));
    const textCol = toHexInput(g.text_color, toHexInput(preset.text_color, '#f4f6f8'));
    const animIn = String(g.anim_in || 'fade');
    const animOut = String(g.anim_out || 'fade');

    const thumbHtml = isLogo
      ? (resolveLogoSrc(g.src)
          ? `<img src="${escHtml(resolveLogoSrc(g.src))}" alt="${escHtml(g.text || g.name || 'Logo')}">`
          : `<div class="gp-logo-fallback">${escHtml(g.text || g.name || 'LOGO')}</div>`)
      : buildSvgMarkup(g, { thumb: true, idPrefix: `gp_ins_${safeId(g.id)}` });

    container.innerHTML = `
      <div class="cap-sec">
        <div class="cap-hdr">
          <span class="cap-hdr-lbl">${escHtml(g.name || (isLogo ? 'Brand Logo' : preset.name))}</span>
          <span class="cap-tc">${dur.toFixed(1)}s</span>
        </div>
        <div class="gp-insp-preview" id="gp-ins-prev">${thumbHtml}</div>
      </div>

      ${isLogo ? `
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Logo Label</span></div>
        <input id="gp-text" type="text" value="${escHtml(g.text || '')}" placeholder="Alt label / watermark name" style="width:100%">
      </div>` : `
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Content</span></div>
        <label class="cap-mini-field"><span>Text</span>
          <input id="gp-text" type="text" value="${escHtml(g.text ?? '')}" placeholder="Primary text…" style="width:100%">
        </label>
        <label class="cap-mini-field"><span>Subtext</span>
          <input id="gp-subtext" type="text" value="${escHtml(g.subtext ?? '')}" placeholder="Subtitle / tag…" style="width:100%">
        </label>
      </div>`}

      <div class="cap-sec">
        <div class="cap-hdr">
          <span class="cap-hdr-lbl">Transform</span>
          <button type="button" class="cap-ico-btn" id="gp-tf-reset" title="Reset Transform">↺</button>
        </div>
        <div class="cap-row-xy">
          <span class="cap-lbl">Position</span>
          <div class="cap-xy-pair">
            <label class="cap-axis"><span>X</span><input id="gp-px" class="cap-num" type="number" min="0" max="100" step="1" value="${posX}"></label>
            <label class="cap-axis"><span>Y</span><input id="gp-py" class="cap-num" type="number" min="0" max="100" step="1" value="${posY}"></label>
          </div>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Scale</span>
          <input id="gp-scale" class="cap-rng" type="range" min="20" max="300" step="1" value="${scalePct}">
          <span class="val cap-val">${scalePct}%</span>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Rotate</span>
          <input id="gp-rot" class="cap-rng" type="range" min="-180" max="180" step="1" value="${rotDeg}">
          <span class="val cap-val">${rotDeg}°</span>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Opacity</span>
          <input id="gp-op" class="cap-rng" type="range" min="0" max="100" step="1" value="${opPct}">
          <span class="val cap-val">${opPct}%</span>
        </div>
      </div>

      ${isLogo ? '' : `
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Colors</span></div>
        <div class="gp-col-grid">
          <label class="gp-col-item">
            <span>Primary</span>
            <input id="gp-col-pri" class="cap-swatch" type="color" value="${escHtml(primaryCol)}">
            <span class="gp-col-hex" id="gp-hex-pri">${escHtml(primaryCol)}</span>
          </label>
          <label class="gp-col-item">
            <span>Accent</span>
            <input id="gp-col-acc" class="cap-swatch" type="color" value="${escHtml(accentCol)}">
            <span class="gp-col-hex" id="gp-hex-acc">${escHtml(accentCol)}</span>
          </label>
          <label class="gp-col-item">
            <span>Text</span>
            <input id="gp-col-txt" class="cap-swatch" type="color" value="${escHtml(textCol)}">
            <span class="gp-col-hex" id="gp-hex-txt">${escHtml(textCol)}</span>
          </label>
        </div>
      </div>`}

      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Animation &amp; Timing</span></div>
        <div class="cap-grid-2">
          <label class="cap-mini-field"><span>Anim In</span>
            <select id="gp-anin" class="clean-sel cap-sel">
              ${ANIM_OPTIONS.map(([k, l]) => `<option value="${escHtml(k)}" ${animIn === k ? 'selected' : ''}>${escHtml(l)}</option>`).join('')}
            </select>
          </label>
          <label class="cap-mini-field"><span>Anim Out</span>
            <select id="gp-anout" class="clean-sel cap-sel">
              ${ANIM_OPTIONS.map(([k, l]) => `<option value="${escHtml(k)}" ${animOut === k ? 'selected' : ''}>${escHtml(l)}</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="cap-grid-2">
          <label class="cap-mini-field"><span>Start (s)</span><input id="gp-start" class="cap-num full" type="number" step="0.1" min="0" value="${start.toFixed(1)}"></label>
          <label class="cap-mini-field"><span>End (s)</span><input id="gp-end" class="cap-num full" type="number" step="0.1" min="0.1" value="${end.toFixed(1)}"></label>
        </div>
        <div class="gp-insp-actions">
          <button type="button" class="btn-soft" id="gp-dup">Duplicate</button>
          <button type="button" class="btn-danger" id="gp-del">Delete</button>
        </div>
      </div>`;

    syncSliderFills(container);

    const findG = p => (p?.graphics || []).find(item => item.id === g.id);
    const refreshThumb = () => {
      if (isLogo) return;
      const box = container.querySelector('#gp-ins-prev');
      const live = findG(S?.state?.project);
      if (box && live) {
        box.innerHTML = buildSvgMarkup(live, { thumb: true, idPrefix: `gp_ins_${safeId(live.id)}` });
      }
    };

    // Undo-safe live field helper: restores exact original value before committing undo snapshot
    const wireUndoSafeText = (elId, key) => {
      const el = container.querySelector(`#${elId}`);
      if (!el) return;
      let origVal = null;
      el.addEventListener('focus', () => {
        const rec = findG(S?.state?.project);
        origVal = rec ? rec[key] : '';
      });
      el.addEventListener('input', e => {
        const val = e.target.value;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = val;
        }, 'edit', false);
        refreshThumb();
      });
      el.addEventListener('change', e => {
        const val = e.target.value;
        const recLive = findG(S?.state?.project);
        if (recLive && origVal !== null) recLive[key] = origVal;
        origVal = val;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = val;
        }, 'edit', true);
        refreshThumb();
      });
    };

    wireUndoSafeText('gp-text', 'text');
    wireUndoSafeText('gp-subtext', 'subtext');

    const wireUndoSafePctNum = (elId, key) => {
      const el = container.querySelector(`#${elId}`);
      if (!el) return;
      let origVal = null;
      el.addEventListener('focus', () => {
        const rec = findG(S?.state?.project);
        origVal = rec ? rec[key] : undefined;
      });
      el.addEventListener('input', e => {
        if (e.target.value === '') return;
        const v = round3(clamp(Number(e.target.value) / 100, 0, 1));
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = v;
        }, 'edit', false);
      });
      el.addEventListener('change', e => {
        const pct = clamp(Number(e.target.value) || 0, 0, 100);
        el.value = Math.round(pct);
        const v = round3(pct / 100);
        const recLive = findG(S?.state?.project);
        if (recLive && origVal !== null && origVal !== undefined) recLive[key] = origVal;
        origVal = v;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = v;
        }, 'edit', true);
      });
    };

    wireUndoSafePctNum('gp-px', 'x_pct');
    wireUndoSafePctNum('gp-py', 'y_pct');

    const wireUndoSafeRange = (elId, key, fmtFn, toStored) => {
      const el = container.querySelector(`#${elId}`);
      if (!el) return;
      let origVal = null;
      const captureOrig = () => {
        const rec = findG(S?.state?.project);
        origVal = rec ? rec[key] : undefined;
      };
      el.addEventListener('pointerdown', captureOrig);
      el.addEventListener('focus', captureOrig);
      el.addEventListener('input', e => {
        const raw = Number(e.target.value);
        if (el.nextElementSibling) el.nextElementSibling.textContent = fmtFn(raw);
        syncSliderFills(container);
        const v = toStored(raw);
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = v;
        }, 'edit', false);
      });
      el.addEventListener('change', e => {
        const raw = Number(e.target.value);
        const v = toStored(raw);
        const recLive = findG(S?.state?.project);
        if (recLive && origVal !== null && origVal !== undefined) recLive[key] = origVal;
        origVal = v;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = v;
        }, 'edit', true);
      });
    };

    wireUndoSafeRange('gp-scale', 'scale', v => `${Math.round(v)}%`, v => round2(v / 100));
    wireUndoSafeRange('gp-rot', 'rotate_deg', v => `${Math.round(v)}°`, v => Math.round(v));
    wireUndoSafeRange('gp-op', 'opacity', v => `${Math.round(v)}%`, v => round2(v / 100));

    const wireUndoSafeColor = (elId, hexId, key) => {
      const el = container.querySelector(`#${elId}`);
      const hexEl = container.querySelector(`#${hexId}`);
      if (!el) return;
      let origVal = null;
      const captureOrig = () => {
        const rec = findG(S?.state?.project);
        origVal = rec ? rec[key] : undefined;
      };
      el.addEventListener('pointerdown', captureOrig);
      el.addEventListener('focus', captureOrig);
      el.addEventListener('input', e => {
        const val = e.target.value;
        if (hexEl) hexEl.textContent = val;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = val;
        }, 'edit', false);
        refreshThumb();
      });
      el.addEventListener('change', e => {
        const val = e.target.value;
        const recLive = findG(S?.state?.project);
        if (recLive && origVal !== null && origVal !== undefined) recLive[key] = origVal;
        origVal = val;
        S?.mutate?.(p => {
          const rec = findG(p);
          if (rec) rec[key] = val;
        }, 'edit', true);
        refreshThumb();
      });
    };

    wireUndoSafeColor('gp-col-pri', 'gp-hex-pri', 'primary_color');
    wireUndoSafeColor('gp-col-acc', 'gp-hex-acc', 'accent_color');
    wireUndoSafeColor('gp-col-txt', 'gp-hex-txt', 'text_color');

    container.querySelector('#gp-tf-reset')?.addEventListener('click', () => {
      S?.mutate?.(p => {
        const rec = findG(p);
        if (!rec) return;
        rec.x_pct = isLogo ? 0.90 : preset.x_pct;
        rec.y_pct = isLogo ? 0.88 : preset.y_pct;
        rec.scale = 1;
        rec.rotate_deg = 0;
        rec.opacity = 1;
      }, 'edit', true);
      S?.showToast?.('Reset graphic transform');
    });

    container.querySelector('#gp-anin')?.addEventListener('change', e => {
      S?.mutate?.(p => {
        const rec = findG(p);
        if (rec) rec.anim_in = e.target.value;
      }, 'edit', true);
    });
    container.querySelector('#gp-anout')?.addEventListener('change', e => {
      S?.mutate?.(p => {
        const rec = findG(p);
        if (rec) rec.anim_out = e.target.value;
      }, 'edit', true);
    });

    container.querySelector('#gp-start')?.addEventListener('change', e => {
      const nextS = round2(Math.max(0, Number(e.target.value) || 0));
      S?.mutate?.(p => {
        const rec = findG(p);
        if (!rec) return;
        rec.start = nextS;
        if ((Number(rec.end) || 0) <= nextS + 0.1) rec.end = round2(nextS + 0.5);
        p.graphics?.sort((a, b) => (a.start || 0) - (b.start || 0));
      }, 'edit', true);
    });

    container.querySelector('#gp-end')?.addEventListener('change', e => {
      const rawE = round2(Math.max(0.1, Number(e.target.value) || 0.5));
      S?.mutate?.(p => {
        const rec = findG(p);
        if (!rec) return;
        rec.end = Math.max(round2((Number(rec.start) || 0) + 0.1), rawE);
      }, 'edit', true);
    });

    container.querySelector('#gp-dup')?.addEventListener('click', () => {
      const src = findG(S?.state?.project);
      if (!src) return;
      const clone = JSON.parse(JSON.stringify(src));
      const span = Math.max(0.2, (Number(src.end) || 0) - (Number(src.start) || 0));
      clone.id = genId('gfx');
      clone.start = round2((Number(src.start) || 0) + 0.4);
      clone.end = round2(clone.start + span);
      clone.x_pct = round3(clamp((Number(src.x_pct) || 0.5) + 0.03, 0.05, 0.95));
      clone.y_pct = round3(clamp((Number(src.y_pct) || 0.5) + 0.03, 0.05, 0.95));
      S?.mutate?.(p => {
        if (!Array.isArray(p.graphics)) p.graphics = [];
        p.graphics.push(clone);
        p.graphics.sort((a, b) => (a.start || 0) - (b.start || 0));
      }, 'edit', true);
      S?.selectSingle?.('graphic', clone.id);
      S?.showToast?.('Duplicated graphic');
    });

    container.querySelector('#gp-del')?.addEventListener('click', () => {
      const lane = g.lane || 'ov_graphics';
      S?.mutate?.(p => {
        p.graphics = (p.graphics || []).filter(item => item.id !== g.id);
        if (typeof S?.pruneEmptyCustomLane === 'function') {
          S.pruneEmptyCustomLane(p, lane);
        }
      }, 'edit', true);
      S?.clearSelection?.();
      S?.showToast?.('Deleted graphic');
    });
  }

  return {
    CATEGORIES,
    PRESETS,
    getPreset,
    buildSvgMarkup,
    renderGallery,
    renderOverlays,
    getActiveAdjustment,
    renderInspector,
    addGraphic,
    addAdjustmentLayer,
    invalidateCache,
  };
})();
