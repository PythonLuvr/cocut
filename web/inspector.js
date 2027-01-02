// CoCut CapCut-Parity Contextual Inspector: Multi-Clip AI Selector & Notes, AI Proposals,
// Tabbed Video/Text/PiP Inspectors with Keyframes, and 5-bus Audio Mixer
window.InspectorView = (() => {
  const S = window.EditorState;
  let inspEl, mixerEl, aiNotesEl;
  const openAdv = {};
  const lastTabByType = { shot: 'basic', adjustment: 'adjust', text: 'text', pip: 'pip' };
  const collapsedSecs = new Set();
  const bgRemovingIds = new Set();
  let detectingBeats = false;
  let freezingFrame = false;
  let rebuildingProxies = false;
  let proxyFallbackTimer = null;
  let rebuildingPeaks = false;
  let suppressRender = false;
  let isInteracting = false;
  let aiNotesFilter = 'open';
  let aiNotesDraft = '';
  let aiNotesEditingId = null;
  let aiNotesLinkOverride = null; // null = follow current selection, array = pinned/cleared targets

  const clean = name => (name || '').split(/[\\/]/).pop()
    .replace(/^\d+[a-z]?_\d+m\d+s_/, '')
    .replace(/^\d+[a-z]?_/, '')
    .replace(/\.[^.]+$/, '')
    .replace(/_/g, ' ');

  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  }[c]));

  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const round3 = n => Math.round(n * 1000) / 1000;
  const FRAME_STEP = 1 / 30;

  const ASPECT_DIMS = {
    '16:9': [1920, 1080],
    '9:16': [1080, 1920],
    '1:1':  [1080, 1080],
    '4:5':  [1080, 1350],
  };

  const EMPTY_ADJUST = { brightness: 0, contrast: 0, saturation: 0, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 };

  // Single source of truth: read presets directly from EditorState with graceful fallbacks
  function getFilterPresetMap() {
    const src = S.FILTER_PRESETS;
    if (src && typeof src === 'object' && Object.keys(src).length) return src;
    return { none: { label: 'None', adjust: { ...EMPTY_ADJUST } } };
  }

  function getFilterPresetAdjust(pk) {
    const map = getFilterPresetMap();
    const entry = map[pk] || map.none;
    return { ...EMPTY_ADJUST, ...(entry?.adjust || {}) };
  }

  function getEffectChips() {
    const src = S.EFFECT_PRESETS;
    if (src && typeof src === 'object' && Object.keys(src).length) {
      return Object.entries(src).map(([k, v]) => [k, v?.label || k]);
    }
    return [['none', 'None']];
  }

  function getTransitionOptions() {
    const src = S.TRANSITION_PRESETS;
    const out = src && typeof src === 'object' && Object.keys(src).length
      ? Object.entries(src).map(([k, v]) => [k, v?.label || k])
      : [['none', 'None'], ['crossfade', 'Crossfade'], ['dip_black', 'Dip Black']];
    return out;
  }

  function ensurePipStyle(proj) {
    if (!proj.pip_style || typeof proj.pip_style !== 'object') {
      proj.pip_style = { x_pct: 0.749, y_pct: 0.031, w_pct: 0.233, h_pct: 0.233, border_px: 0 };
    }
    if (!Number.isFinite(proj.pip_style.w_pct)) proj.pip_style.w_pct = 0.233;
    if (!Number.isFinite(proj.pip_style.h_pct)) proj.pip_style.h_pct = proj.pip_style.w_pct;
    return proj.pip_style;
  }

  function ensureTrackSubfields(tr) {
    if (!tr || typeof tr !== 'object') return tr;
    if (!tr.eq || typeof tr.eq !== 'object') tr.eq = { low_db: 0, mid_db: 0, high_db: 0 };
    if (!tr.duck || typeof tr.duck !== 'object') tr.duck = { enabled: false, amount_db: -12 };
    if (!Array.isArray(tr.keyframes)) tr.keyframes = [];
    return tr;
  }

  function cleanupAfterDelete(p, type, id, lane) {
    if (Array.isArray(p.compound_groups)) {
      p.compound_groups = p.compound_groups
        .map(g => ({ ...g, members: (g.members || []).filter(m => !(m.type === type && m.id === id)) }))
        .filter(g => g.members.length >= 2);
    }
    if (lane && typeof S.pruneEmptyCustomLane === 'function') {
      S.pruneEmptyCustomLane(p, lane);
    }
  }

  function syncSliderFills(root) {
    if (!root) return;
    if (typeof window.AppActions?.syncAllSliderFills === 'function') {
      window.AppActions.syncAllSliderFills(root);
      return;
    }
    root.querySelectorAll('input[type="range"]').forEach(el => {
      const min = Number(el.min || 0), max = Number(el.max || 100), val = Number(el.value || 0);
      const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
      el.style.setProperty('--fill', `${pct.toFixed(1)}%`);
    });
  }

  function onProxyBuildState(running) {
    if (proxyFallbackTimer) { clearTimeout(proxyFallbackTimer); proxyFallbackTimer = null; }
    rebuildingProxies = !!running;
    if (!isInteracting && inspEl) renderInspector();
  }

  const ADJUST_SPECS = [
    { key: 'brightness', label: 'Bright', min: -100, max: 100, step: 1, unit: '' },
    { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1, unit: '' },
    { key: 'saturation', label: 'Saturate', min: -100, max: 100, step: 1, unit: '' },
    { key: 'exposure', label: 'Exposure', min: -100, max: 100, step: 1, unit: '' },
    { key: 'temp', label: 'Temp', min: -100, max: 100, step: 1, unit: '' },
    { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1, unit: '' },
    { key: 'hue', label: 'Hue', min: -180, max: 180, step: 1, unit: '°' },
    { key: 'sharpen', label: 'Sharpen', min: 0, max: 100, step: 1, unit: '' },
    { key: 'vignette', label: 'Vignette', min: 0, max: 100, step: 1, unit: '' },
    { key: 'blur', label: 'Blur', min: 0, max: 100, step: 1, unit: '' },
    { key: 'sepia', label: 'Sepia', min: 0, max: 100, step: 1, unit: '' },
    { key: 'grayscale', label: 'Grayscale', min: 0, max: 100, step: 1, unit: '' },
  ];

  const MASK_SHAPES = [
    ['none', 'None'], ['circle', 'Circle'], ['rect', 'Rect'], ['rounded', 'Rounded'],
    ['split', 'Split'], ['mirror', 'Mirror'], ['star', 'Star']
  ];

  const DEFAULT_CURVE_PTS = [
    { x: 0, y: 1 }, { x: 0.25, y: 1 }, { x: 0.5, y: 1 }, { x: 0.75, y: 1 }, { x: 1, y: 1 }
  ];

  const CURVE_PRESETS = {
    '1':       { label: 'Normal',    fade_in_s: 0,    fade_out_s: 0,    pts: [{ x: 0, y: 1 },   { x: 0.25, y: 1 },    { x: 0.5, y: 1 },   { x: 0.75, y: 1 },    { x: 1, y: 1 }] },
    montage:   { label: 'Montage',   fade_in_s: 0.12, fade_out_s: 0.12, pts: [{ x: 0, y: 0.8 }, { x: 0.25, y: 2.6 },  { x: 0.5, y: 0.7 }, { x: 0.75, y: 2.8 },  { x: 1, y: 0.8 }] },
    hero:      { label: 'Hero',      fade_in_s: 0.25, fade_out_s: 0.25, pts: [{ x: 0, y: 1.2 }, { x: 0.25, y: 2.2 },  { x: 0.5, y: 0.4 }, { x: 0.75, y: 0.45 }, { x: 1, y: 1.5 }] },
    bullet:    { label: 'Bullet',    fade_in_s: 0.18, fade_out_s: 0.18, pts: [{ x: 0, y: 1.8 }, { x: 0.25, y: 0.35 }, { x: 0.5, y: 0.3 }, { x: 0.75, y: 0.35 }, { x: 1, y: 1.8 }] },
    jump:      { label: 'Jump',      fade_in_s: 0,    fade_out_s: 0,    pts: [{ x: 0, y: 0.8 }, { x: 0.25, y: 3.2 },  { x: 0.5, y: 3.2 }, { x: 0.75, y: 0.8 },  { x: 1, y: 0.8 }] },
    flash_in:  { label: 'Flash In',  fade_in_s: 0.22, fade_out_s: 0,    pts: [{ x: 0, y: 3.5 }, { x: 0.25, y: 2.4 },  { x: 0.5, y: 1.1 }, { x: 0.75, y: 1.0 },  { x: 1, y: 1.0 }] },
    flash_out: { label: 'Flash Out', fade_in_s: 0,    fade_out_s: 0.28, pts: [{ x: 0, y: 1.0 }, { x: 0.25, y: 1.0 },  { x: 0.5, y: 1.1 }, { x: 0.75, y: 2.4 },  { x: 1, y: 3.5 }] },
  };

  const ANIM_PRESETS = [
    ['none', 'None'], ['fade', 'Fade'], ['zoom_in', 'Zoom In'], ['zoom_out', 'Zoom Out'],
    ['slide_left', 'Slide L'], ['slide_right', 'Slide R'], ['slide_up', 'Slide U'], ['slide_down', 'Slide D'],
    ['pop', 'Pop'], ['bounce', 'Bounce']
  ];

  const LOOP_PRESETS = [
    ['none', 'None'], ['pulse', 'Pulse'], ['float', 'Float'], ['slow_zoom', 'Slow Zoom']
  ];

  const TEXT_ANIMS = [
    ['none', 'None'], ['fade', 'Fade'], ['pop', 'Pop'], ['slide_up', 'Slide Up'],
    ['slide_down', 'Slide Down'], ['slide_left', 'Slide Left'], ['slide_right', 'Slide Right'],
    ['zoom', 'Zoom'], ['typewriter', 'Typewriter']
  ];

  const ALIGN_SVGS = {
    left: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="2" y="2" width="1.6" height="12" rx=".5" fill="currentColor"/><rect x="5" y="4" width="6" height="3" rx=".7" fill="currentColor"/><rect x="5" y="9" width="9" height="3" rx=".7" fill="currentColor"/></svg>',
    cx: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="7.2" y="2" width="1.6" height="12" rx=".5" fill="currentColor"/><rect x="4" y="4" width="8" height="3" rx=".7" fill="currentColor"/><rect x="2.5" y="9" width="11" height="3" rx=".7" fill="currentColor"/></svg>',
    right: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="12.4" y="2" width="1.6" height="12" rx=".5" fill="currentColor"/><rect x="5" y="4" width="6" height="3" rx=".7" fill="currentColor"/><rect x="2" y="9" width="9" height="3" rx=".7" fill="currentColor"/></svg>',
    top: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="1.6" rx=".5" fill="currentColor"/><rect x="4" y="5" width="3" height="6" rx=".7" fill="currentColor"/><rect x="9" y="5" width="3" height="9" rx=".7" fill="currentColor"/></svg>',
    cy: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="2" y="7.2" width="12" height="1.6" rx=".5" fill="currentColor"/><rect x="4" y="4" width="3" height="8" rx=".7" fill="currentColor"/><rect x="9" y="2.5" width="3" height="11" rx=".7" fill="currentColor"/></svg>',
    bottom: '<svg width="13" height="13" viewBox="0 0 16 16"><rect x="2" y="12.4" width="12" height="1.6" rx=".5" fill="currentColor"/><rect x="4" y="5" width="3" height="6" rx=".7" fill="currentColor"/><rect x="9" y="2" width="3" height="9" rx=".7" fill="currentColor"/></svg>',
    flip_h: '<svg width="13" height="13" viewBox="0 0 16 16"><path d="M8 2v12" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/><path d="M6.2 4.5L2.5 8l3.7 3.5z" fill="currentColor"/><path d="M9.8 4.5L13.5 8l-3.7 3.5z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
    flip_v: '<svg width="13" height="13" viewBox="0 0 16 16"><path d="M2 8h12" stroke="currentColor" stroke-width="1.2" stroke-dasharray="2 1.5"/><path d="M4.5 6.2L8 2.5l3.5 3.7z" fill="currentColor"/><path d="M4.5 9.8L8 13.5l3.5-3.7z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  };

  function secHtml(key, title, innerHtml, actsHtml = '') {
    const collapsed = collapsedSecs.has(key);
    return `
      <div class="cap-sec ${collapsed ? 'collapsed' : ''}" data-sec-key="${esc(key)}">
        <div class="cap-hdr cap-hdr-coll" data-sec-hdr="${esc(key)}">
          <button type="button" class="cap-hdr-toggle" data-sec-toggle="${esc(key)}" aria-expanded="${!collapsed}">
            <span class="cap-hdr-chev">${collapsed ? '▸' : '▾'}</span>
            <span class="cap-hdr-lbl">${title}</span>
          </button>
          ${actsHtml ? `<span class="cap-hdr-acts">${actsHtml}</span>` : ''}
        </div>
        <div class="cap-sec-body">${innerHtml}</div>
      </div>`;
  }

  function wireCollapsible(container) {
    container.querySelectorAll('.cap-hdr-acts').forEach(el => {
      el.addEventListener('click', e => e.stopPropagation());
    });
    container.querySelectorAll('[data-sec-toggle]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const key = btn.dataset.secToggle;
        const sec = btn.closest('.cap-sec');
        if (!key || !sec) return;
        const willCollapse = !collapsedSecs.has(key);
        if (willCollapse) collapsedSecs.add(key);
        else collapsedSecs.delete(key);
        sec.classList.toggle('collapsed', willCollapse);
        btn.setAttribute('aria-expanded', String(!willCollapse));
        const chev = btn.querySelector('.cap-hdr-chev');
        if (chev) chev.textContent = willCollapse ? '▸' : '▾';
      });
    });
    container.querySelectorAll('[data-sec-hdr]').forEach(hdr => {
      hdr.addEventListener('click', e => {
        if (e.target.closest('.cap-hdr-acts') || e.target.closest('[data-sec-toggle]')) return;
        hdr.querySelector('[data-sec-toggle]')?.click();
      });
    });
  }

  const CURVE_GEOM = { w: 260, h: 118, padL: 30, padR: 10, padT: 10, padB: 16 };
  const CURVE_LOG_MIN = Math.log2(0.25); // -2
  const CURVE_LOG_MAX = Math.log2(4.0);  // +2

  function normalizeCurvePts(raw, fallbackSpd = 1) {
    if (!Array.isArray(raw) || raw.length < 2) {
      const sp = clamp(Number(fallbackSpd) || 1, 0.25, 4);
      return DEFAULT_CURVE_PTS.map(pt => ({ x: pt.x, y: +sp.toFixed(2) }));
    }
    const pts = raw
      .map(pt => ({
        x: clamp(Number(pt?.x ?? 0), 0, 1),
        y: clamp(Number(pt?.y ?? 1), 0.25, 4),
      }))
      .sort((a, b) => a.x - b.x);
    pts[0].x = 0;
    pts[pts.length - 1].x = 1;
    return pts.map(pt => ({ x: +pt.x.toFixed(3), y: +pt.y.toFixed(2) }));
  }

  function avgCurveSpeed(pts) {
    if (!pts || pts.length < 2) return 1;
    let area = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = Math.max(0, pts[i + 1].x - pts[i].x);
      area += dx * (pts[i].y + pts[i + 1].y) * 0.5;
    }
    return +clamp(area || 1, 0.25, 4).toFixed(2);
  }

  function curveXToPx(x) {
    const plotW = CURVE_GEOM.w - CURVE_GEOM.padL - CURVE_GEOM.padR;
    return CURVE_GEOM.padL + clamp(x, 0, 1) * plotW;
  }

  function curvePxToX(px) {
    const plotW = CURVE_GEOM.w - CURVE_GEOM.padL - CURVE_GEOM.padR;
    return clamp((px - CURVE_GEOM.padL) / plotW, 0, 1);
  }

  function curveYToPx(spd) {
    const plotH = CURVE_GEOM.h - CURVE_GEOM.padT - CURVE_GEOM.padB;
    const u = (Math.log2(clamp(spd, 0.25, 4)) - CURVE_LOG_MIN) / (CURVE_LOG_MAX - CURVE_LOG_MIN);
    return CURVE_GEOM.padT + (1 - u) * plotH;
  }

  function curvePxToY(py) {
    const plotH = CURVE_GEOM.h - CURVE_GEOM.padT - CURVE_GEOM.padB;
    const u = clamp(1 - (py - CURVE_GEOM.padT) / plotH, 0, 1);
    return +clamp(Math.pow(2, CURVE_LOG_MIN + u * (CURVE_LOG_MAX - CURVE_LOG_MIN)), 0.25, 4).toFixed(2);
  }

  function buildCurvePaths(pts) {
    const coords = pts.map(p => ({ px: curveXToPx(p.x), py: curveYToPx(p.y) }));
    const minY = CURVE_GEOM.padT;
    const maxY = CURVE_GEOM.h - CURVE_GEOM.padB;
    let d = `M ${coords[0].px.toFixed(1)} ${coords[0].py.toFixed(1)}`;
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[Math.max(0, i - 1)];
      const p1 = coords[i];
      const p2 = coords[i + 1];
      const p3 = coords[Math.min(coords.length - 1, i + 2)];
      const cp1x = p1.px + (p2.px - p0.px) / 6;
      const cp1y = clamp(p1.py + (p2.py - p0.py) / 6, minY, maxY);
      const cp2x = p2.px - (p3.px - p1.px) / 6;
      const cp2y = clamp(p2.py - (p3.py - p1.py) / 6, minY, maxY);
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
    }
    const baseLine = maxY.toFixed(1);
    const fill = `${d} L ${coords[coords.length - 1].px.toFixed(1)} ${baseLine} L ${coords[0].px.toFixed(1)} ${baseLine} Z`;
    return { stroke: d, fill, coords };
  }

  function renderSpeedCurveSvg(pts) {
    const { stroke, fill, coords } = buildCurvePaths(pts);
    const { w, h, padL, padR, padB } = CURVE_GEOM;
    const gridLevels = [4, 2, 1, 0.5];
    const gridHtml = gridLevels.map(lv => {
      const y = curveYToPx(lv).toFixed(1);
      const isBase = lv === 1;
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}"
              stroke="${isBase ? 'rgba(255,255,255,0.20)' : 'rgba(255,255,255,0.07)'}"
              stroke-width="1" ${isBase ? 'stroke-dasharray="3 2"' : ''}/>
        <text x="${padL - 5}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end"
              fill="${isBase ? '#8b93a7' : '#565e70'}" font-size="8.5" font-family="ui-monospace,monospace">${lv}×</text>`;
    }).join('');
    const timeLabels = [0, 0.5, 1].map(tx => {
      const x = curveXToPx(tx).toFixed(1);
      const anchor = tx === 0 ? 'start' : (tx === 1 ? 'end' : 'middle');
      return `<text x="${x}" y="${h - 3}" text-anchor="${anchor}" fill="#565e70" font-size="8">${Math.round(tx * 100)}%</text>`;
    }).join('');
    const nodesHtml = coords.map((c, i) => {
      const isEnd = i === 0 || i === coords.length - 1;
      return `<g class="cap-curve-node" data-pt-idx="${i}">
        <circle class="cap-curve-hit" cx="${c.px.toFixed(1)}" cy="${c.py.toFixed(1)}" r="10" fill="transparent" data-pt-idx="${i}" style="cursor:${isEnd ? 'ns-resize' : 'grab'}"/>
        <circle class="cap-curve-pt ${isEnd ? 'end' : 'inner'}" cx="${c.px.toFixed(1)}" cy="${c.py.toFixed(1)}" r="4.5"
                fill="#00c1cd" stroke="#09090b" stroke-width="1.5" data-pt-idx="${i}"/>
      </g>`;
    }).join('');
    return `
      <div class="cap-curve-wrap">
        <svg id="sh-curve-svg" class="cap-curve-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="cocut-curve-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#00c1cd" stop-opacity="0.34"/>
              <stop offset="100%" stop-color="#00c1cd" stop-opacity="0.02"/>
            </linearGradient>
          </defs>
          ${gridHtml}
          ${timeLabels}
          <path id="sh-curve-fill" d="${fill}" fill="url(#cocut-curve-grad)"/>
          <path id="sh-curve-line" d="${stroke}" fill="none" stroke="#24d5e0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          ${nodesHtml}
        </svg>
      </div>`;
  }

  function liveMutate(mutFn, reason = 'edit') {
    suppressRender = true;
    try { S.mutate(mutFn, reason, false); }
    finally { suppressRender = false; }
  }

  function localTimeForShot(s, end) {
    return clamp(S.round2((S.state.playhead || 0) - (s.at || 0)), 0, Math.max(0, (end || 0) - (s.at || 0)));
  }

  function kfButtons(clip, prop, localT) {
    const arr = Array.isArray(clip?.keyframes?.[prop]) ? clip.keyframes[prop] : [];
    const has = arr.length > 0;
    const on = has && arr.some(k => Math.abs((k.t ?? 0) - localT) < 0.08);
    return `<span class="cap-kf" data-kf-prop="${prop}">
      <button type="button" class="cap-kf-nav" data-kf-dir="-1" data-kf-prop="${prop}" title="Previous keyframe" ${has ? '' : 'disabled'}>‹</button>
      <button type="button" class="cap-kf-dia ${on ? 'on' : (has ? 'has' : '')}" data-kf-toggle="${prop}" title="${on ? 'Remove keyframe' : 'Add keyframe'}">◇</button>
      <button type="button" class="cap-kf-nav" data-kf-dir="1" data-kf-prop="${prop}" title="Next keyframe" ${has ? '' : 'disabled'}>›</button>
    </span>`;
  }

  function wireKeyframes(container, clip, type, localT, valGetters, pairedGetters = {}) {
    container.querySelectorAll('[data-kf-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const prop = btn.dataset.kfToggle;
        const val = valGetters[prop] ? valGetters[prop]() : undefined;
        if (typeof S.toggleClipKeyframe === 'function') {
          const action = S.toggleClipKeyframe(clip.id, type, prop, localT, val);
          const pair = pairedGetters[prop];
          if (pair && action) {
            S.toggleClipKeyframe(clip.id, type, pair.prop, localT, pair.get());
          }
        } else {
          S.showToast?.('Keyframes unavailable in current build');
        }
      });
    });
    container.querySelectorAll('[data-kf-dir]').forEach(btn => {
      btn.addEventListener('click', () => {
        const prop = btn.dataset.kfProp;
        const dir = Number(btn.dataset.kfDir) || 1;
        if (typeof S.jumpClipKeyframe === 'function') {
          S.jumpClipKeyframe(clip.id, type, prop, dir);
        } else {
          S.showToast?.('Keyframes unavailable in current build');
        }
      });
    });
  }

  // Bind range input with live preview (recordUndo=false) and undo commit on change (recordUndo=true)
  function bindLiveRange(id, onVal, onCommit, reason = 'edit') {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('pointerdown', () => { isInteracting = true; });
    el.addEventListener('pointerup', () => { isInteracting = false; });
    el.addEventListener('blur', () => { isInteracting = false; });
    el.addEventListener('input', e => {
      const v = Number(e.target.value);
      onVal(v, e.target);
      liveMutate(p => onCommit(p, v), reason);
    });
    el.addEventListener('change', e => {
      isInteracting = false;
      const v = Number(e.target.value);
      onVal(v, e.target);
      S.mutate(p => onCommit(p, v), reason, true);
    });
  }

  // Bind range + paired number input together cleanly
  function bindPaired(rngId, numId, onVal, onCommit, reason = 'edit') {
    const rng = document.getElementById(rngId);
    const num = document.getElementById(numId);
    const sync = (v, src) => {
      if (rng && src !== rng) rng.value = v;
      if (num && src !== num) num.value = v;
      if (onVal) onVal(v);
    };
    if (rng) {
      rng.addEventListener('pointerdown', () => { isInteracting = true; });
      rng.addEventListener('pointerup', () => { isInteracting = false; });
      rng.addEventListener('input', e => {
        const v = Number(e.target.value);
        sync(v, rng);
        liveMutate(p => onCommit(p, v), reason);
      });
      rng.addEventListener('change', e => {
        isInteracting = false;
        const v = Number(e.target.value);
        sync(v, rng);
        S.mutate(p => onCommit(p, v), reason, true);
      });
    }
    if (num) {
      num.addEventListener('focus', () => { isInteracting = true; });
      num.addEventListener('blur', () => { isInteracting = false; });
      num.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); num.blur(); }
      });
      num.addEventListener('input', e => {
        const raw = e.target.value.trim();
        if (raw === '' || raw === '-' || raw === '.' || raw === '-.') return;
        const n = Number(raw);
        if (!Number.isFinite(n)) return;
        const min = Number(num.min), max = Number(num.max);
        // Only live-preview once typed digits fall in range so typing "1" -> "150" doesn't clamp to 10
        if (n >= min && n <= max) {
          sync(n, num);
          liveMutate(p => onCommit(p, n), reason);
        }
      });
      num.addEventListener('change', e => {
        isInteracting = false;
        const raw = e.target.value.trim();
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) {
          num.value = rng ? rng.value : num.defaultValue;
          return;
        }
        const v = clamp(n, Number(num.min), Number(num.max));
        sync(v, null);
        S.mutate(p => onCommit(p, v), reason, true);
      });
    }
  }

  async function copyText(txt) {
    try { await navigator.clipboard.writeText(txt); S.showToast('Copied AI context'); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      S.showToast('Copied AI context');
    }
  }

  function updateAiNotesBadge(proj) {
    if (!proj) return;
    const propCnt = (proj.proposals || []).filter(p => (p.status || 'pending') === 'pending').length;
    const openPins = (proj.markers || []).filter(m => !m.resolved).length;
    const total = propCnt + openPins;

    const pChip = document.getElementById('btn-proposals-chip');
    if (pChip) {
      pChip.style.display = propCnt > 0 ? 'inline-flex' : 'none';
      pChip.textContent = `AI · ${propCnt}`;
    }
    const nChip = document.getElementById('btn-notes-chip');
    if (nChip) {
      nChip.style.display = openPins > 0 ? 'inline-flex' : 'none';
      nChip.textContent = `Notes · ${openPins}`;
    }
    const badge = document.getElementById('ainotes-badge');
    if (badge) {
      badge.style.display = total > 0 ? 'inline-flex' : 'none';
      badge.textContent = String(total);
      badge.classList.toggle('is-amber', openPins > 0);
      badge.classList.toggle('is-cyan', openPins === 0 && propCnt > 0);
      badge.title = `${openPins} open note${openPins === 1 ? '' : 's'}, ${propCnt} pending AI proposal${propCnt === 1 ? '' : 's'}`;
    }
  }

  function applyProposalMutation(p, pr) {
    if (pr.action === 'add_text' && pr.payload) {
      if (!Array.isArray(p.texts)) p.texts = [];
      p.texts.push({ ...pr.payload, author: 'ai', status: 'committed' });
    } else if (pr.action === 'add_pip' && pr.payload) {
      if (!Array.isArray(p.pip_windows)) p.pip_windows = [];
      p.pip_windows.push({ ...pr.payload, author: 'ai', status: 'committed' });
    } else if (pr.action === 'add_graphic' && pr.payload) {
      if (!Array.isArray(p.graphics)) p.graphics = [];
      p.graphics.push({ ...pr.payload, author: 'ai', status: 'committed' });
    } else if (pr.action === 'cut_range' && pr.payload) {
      if (!Array.isArray(p.transcript)) p.transcript = [];
      p.transcript.push({ id: 'ai_cut_' + Date.now() + '_' + Math.floor(Math.random() * 1000), start: pr.payload.start, end: pr.payload.end, text: '[ai cut]', cut: true });
    }
    p.proposals = (p.proposals || []).filter(x => x.id !== pr.id);
  }

  function getComposerLinkedTargets() {
    if (Array.isArray(aiNotesLinkOverride)) return aiNotesLinkOverride;
    return typeof S.buildTargetsFromSelection === 'function' ? S.buildTargetsFromSelection() : [];
  }

  function renderAiNotesSummaryLink(proj) {
    const openPins = (proj.markers || []).filter(m => !m.resolved).length;
    const propCnt = (proj.proposals || []).filter(p => (p.status || 'pending') === 'pending').length;
    if (!openPins && !propCnt) return '';
    const parts = [];
    if (openPins) parts.push(`${openPins} open note${openPins === 1 ? '' : 's'}`);
    if (propCnt) parts.push(`${propCnt} proposal${propCnt === 1 ? '' : 's'}`);
    return `
      <div class="sec">
        <div class="ain-summary-row">
          <span>${esc(parts.join(' · '))}</span>
          <button type="button" class="cap-link-btn" id="btn-jump-ainotes-tab">Open AI Notes →</button>
        </div>
      </div>`;
  }

  function renderAiNotesPanel() {
    const proj = S.state.project;
    if (!proj) return;
    updateAiNotesBadge(proj);
    if (!aiNotesEl) aiNotesEl = document.getElementById('ainotes-content');
    if (!aiNotesEl) return;

    const allMarkers = Array.isArray(proj.markers) ? proj.markers : [];
    const openCount = allMarkers.filter(m => !m.resolved).length;
    const resCount = allMarkers.filter(m => !!m.resolved).length;
    const filtered = allMarkers
      .filter(m => aiNotesFilter === 'all' ? true : (aiNotesFilter === 'resolved' ? !!m.resolved : !m.resolved))
      .slice()
      .sort((a, b) => (a.t || 0) - (b.t || 0));
    const proposals = (proj.proposals || []).filter(p => (p.status || 'pending') === 'pending');

    const linkedTargets = getComposerLinkedTargets();
    const selNow = typeof S.buildTargetsFromSelection === 'function' ? S.buildTargetsFromSelection() : [];
    const playheadT = S.round2(S.state.playhead || 0);
    const tcNow = S.fmtSmpte ? S.fmtSmpte(playheadT) : S.fmtTcShort(playheadT);

    const linkedChipsHtml = linkedTargets.length
      ? linkedTargets.map((tg, i) => `
          <span class="ain-chip" title="${esc(tg.label || tg.id)}">
            <span class="ain-chip-type">${esc(tg.type)}</span>
            <span class="ain-chip-lbl">${esc(tg.label || tg.id)}</span>
            <button type="button" class="ain-chip-x" data-unlink-idx="${i}" title="Unlink clip">×</button>
          </span>`).join('')
      : '<span class="ain-chip-empty">Pinned to playhead timecode</span>';

    const proposalsHtml = proposals.length ? `
      <div class="sec ain-sec">
        <div class="sec-title">
          <span>AI Proposals <span class="ain-count-pill ai">${proposals.length}</span></span>
          <button type="button" class="btn-cyan-soft ain-mini-btn" id="ain-apply-all-props">Apply All</button>
        </div>
        <div class="ain-list">
          ${proposals.map(pr => {
            const stale = pr.base_rev !== undefined && Number(pr.base_rev) !== Number(proj.rev);
            return `<div class="prop-card ain-prop-card">
              <div class="pc-top">
                <span>${esc(pr.title || 'AI Edit')}</span>
                ${stale ? '<span class="pc-stale">Stale rev</span>' : `<span>rev ${pr.base_rev ?? proj.rev}</span>`}
              </div>
              <div class="nc-txt">${esc(pr.summary || '')}</div>
              <div class="row-btns">
                <button type="button" class="btn-cyan-soft ain-mini-btn" data-prop-apply="${esc(pr.id)}">Apply</button>
                <button type="button" class="btn-soft ain-mini-btn" data-prop-dismiss="${esc(pr.id)}">Dismiss</button>
              </div>
            </div>`;
          }).join('')}
        </div>
      </div>` : '';

    const notesHtml = filtered.length
      ? filtered.map(mk => {
          const isEditing = aiNotesEditingId === mk.id;
          const tc = S.fmtSmpte ? S.fmtSmpte(mk.t || 0) : S.fmtTcShort(mk.t || 0);
          const targets = Array.isArray(mk.targets) ? mk.targets : [];
          return `
            <div class="ain-card ${mk.resolved ? 'is-resolved' : ''}" data-mk-id="${esc(mk.id)}">
              <div class="ain-card-top">
                <button type="button" class="ain-tc-pill" data-mk-seek="${esc(mk.id)}" title="Jump playhead to ${esc(tc)}">${esc(tc)}</button>
                <span class="ain-status ${mk.resolved ? 'done' : 'open'}">${mk.resolved ? 'Resolved' : 'Open'}</span>
              </div>
              ${targets.length ? `<div class="ain-card-chips">${targets.map(tg => `<span class="ain-chip sm" title="${esc(tg.label || tg.id)}"><span class="ain-chip-type">${esc(tg.type)}</span><span class="ain-chip-lbl">${esc(tg.label || tg.id)}</span></span>`).join('')}</div>` : ''}
              ${isEditing
                ? `<textarea class="note-box ain-edit-ta" id="ain-edit-ta-${esc(mk.id)}">${esc(mk.note || '')}</textarea>
                   <div class="ain-card-acts">
                     <button type="button" class="btn-cyan-soft ain-mini-btn" data-mk-save="${esc(mk.id)}">Save</button>
                     <button type="button" class="btn-soft ain-mini-btn" data-mk-cancel="${esc(mk.id)}">Cancel</button>
                   </div>`
                : `<div class="ain-card-txt">${esc(mk.note || '')}</div>
                   <div class="ain-card-acts">
                     <button type="button" class="btn-soft ain-mini-btn" data-mk-edit="${esc(mk.id)}">Edit</button>
                     <button type="button" class="btn-soft ain-mini-btn" data-mk-toggle="${esc(mk.id)}">${mk.resolved ? 'Reopen' : 'Resolve'}</button>
                     <button type="button" class="btn-soft ain-mini-btn" data-mk-copy="${esc(mk.id)}">Copy</button>
                     <button type="button" class="btn-danger ain-mini-btn" data-mk-del="${esc(mk.id)}">Delete</button>
                   </div>`
              }
            </div>`;
        }).join('')
      : `<div class="ain-empty">${aiNotesFilter === 'open' ? 'No open notes. Leave an editing note above.' : (aiNotesFilter === 'resolved' ? 'No resolved notes yet.' : 'No notes yet.')}</div>`;

    const activeTa = aiNotesEl.querySelector('#ainote-input');
    const hadFocus = activeTa && document.activeElement === activeTa;
    const selStart = hadFocus ? activeTa.selectionStart : 0;
    const selEnd = hadFocus ? activeTa.selectionEnd : 0;

    aiNotesEl.innerHTML = `
      <div class="ain-composer">
        <div class="ain-comp-hdr">
          <span class="ain-comp-title">New AI Note</span>
          <span class="ain-tc-now" id="ain-comp-tc" title="Current playhead">${esc(tcNow)}</span>
        </div>
        <textarea id="ainote-input" class="note-box ain-textarea" placeholder="Leave an editing note at playhead…">${esc(aiNotesDraft)}</textarea>
        <div class="ain-link-bar">
          <div class="ain-chips-wrap">${linkedChipsHtml}</div>
          <div class="ain-link-btns">
            <button type="button" class="cap-link-btn" id="ain-btn-link-sel" ${selNow.length ? '' : 'disabled'} title="Link currently selected timeline clip(s)">Link Selected</button>
            <button type="button" class="cap-link-btn muted" id="ain-btn-clear-links" ${linkedTargets.length ? '' : 'disabled'}>Clear</button>
          </div>
        </div>
        <button type="button" class="btn-export ain-add-btn" id="ain-btn-add">+ Add Note</button>
      </div>

      <div class="ain-filter-bar">
        <div class="ain-pills">
          <button type="button" class="pill ${aiNotesFilter === 'open' ? 'active' : ''}" data-ain-filter="open">Open (${openCount})</button>
          <button type="button" class="pill ${aiNotesFilter === 'resolved' ? 'active' : ''}" data-ain-filter="resolved">Resolved (${resCount})</button>
          <button type="button" class="pill ${aiNotesFilter === 'all' ? 'active' : ''}" data-ain-filter="all">All (${allMarkers.length})</button>
        </div>
        <button type="button" class="btn-soft ain-mini-btn" id="ain-btn-copy-open" ${openCount ? '' : 'disabled'}>Copy Open</button>
      </div>

      <div class="ain-list">${notesHtml}</div>
      ${proposalsHtml}
    `;

    const noteInput = aiNotesEl.querySelector('#ainote-input');
    if (noteInput) {
      noteInput.addEventListener('input', e => { aiNotesDraft = e.target.value; });
      noteInput.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          aiNotesEl.querySelector('#ain-btn-add')?.click();
        }
      });
      if (hadFocus) {
        noteInput.focus();
        try { noteInput.setSelectionRange(selStart, selEnd); } catch {}
      }
    }

    aiNotesEl.querySelector('#ain-btn-link-sel')?.addEventListener('click', () => {
      const cur = typeof S.buildTargetsFromSelection === 'function' ? S.buildTargetsFromSelection() : [];
      aiNotesLinkOverride = cur.slice();
      renderAiNotesPanel();
    });

    aiNotesEl.querySelector('#ain-btn-clear-links')?.addEventListener('click', () => {
      aiNotesLinkOverride = [];
      renderAiNotesPanel();
    });

    aiNotesEl.querySelectorAll('[data-unlink-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.unlinkIdx);
        const next = getComposerLinkedTargets().slice();
        next.splice(idx, 1);
        aiNotesLinkOverride = next;
        renderAiNotesPanel();
      });
    });

    aiNotesEl.querySelector('#ain-btn-add')?.addEventListener('click', () => {
      const text = (aiNotesEl.querySelector('#ainote-input')?.value ?? aiNotesDraft).trim();
      if (!text) { S.showToast?.('Write a note first'); noteInput?.focus(); return; }
      const targets = getComposerLinkedTargets().map(tg => ({ ...tg }));
      const t = targets.length
        ? S.round2(Math.min(...targets.map(x => Number(x.start) || 0)))
        : S.round2(S.state.playhead || 0);
      const id = 'mk_' + Date.now();
      aiNotesDraft = '';
      aiNotesLinkOverride = null;
      S.mutate(p => {
        if (!Array.isArray(p.markers)) p.markers = [];
        p.markers.push({ id, t, note: text, targets, resolved: false });
      }, 'edit', true);
      S.showToast?.(targets.length ? `Added note on ${targets.length} clip${targets.length > 1 ? 's' : ''}` : 'Added AI note');
      renderAiNotesPanel();
    });

    aiNotesEl.querySelectorAll('[data-ain-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        aiNotesFilter = btn.dataset.ainFilter;
        aiNotesEditingId = null;
        renderAiNotesPanel();
      });
    });

    aiNotesEl.querySelector('#ain-btn-copy-open')?.addEventListener('click', () => {
      const open = (S.state.project?.markers || []).filter(m => !m.resolved).sort((a, b) => (a.t || 0) - (b.t || 0));
      if (!open.length) { S.showToast?.('No open notes to copy'); return; }
      const md = open.map(mk => {
        const tc = S.fmtSmpte ? S.fmtSmpte(mk.t || 0) : S.fmtTcShort(mk.t || 0);
        const body = typeof S.formatAiContext === 'function' ? S.formatAiContext(mk.targets || [], mk.note || '') : (mk.note || '');
        return `### @ ${tc}\n${body}`;
      }).join('\n\n---\n\n');
      copyText(md);
    });

    aiNotesEl.querySelectorAll('[data-mk-seek]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mk = (S.state.project?.markers || []).find(x => x.id === btn.dataset.mkSeek);
        if (!mk) return;
        window.PreviewEngine?.seek?.(mk.t || 0);
        if (mk.targets?.length && typeof S.setSelection === 'function') {
          S.setSelection(mk.targets.map(tg => ({ type: tg.type, id: tg.id })), { type: 'marker', id: mk.id });
        }
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-edit]').forEach(btn => {
      btn.addEventListener('click', () => {
        aiNotesEditingId = btn.dataset.mkEdit;
        renderAiNotesPanel();
        const ta = aiNotesEl.querySelector(`#ain-edit-ta-${aiNotesEditingId}`);
        ta?.focus();
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-cancel]').forEach(btn => {
      btn.addEventListener('click', () => {
        aiNotesEditingId = null;
        renderAiNotesPanel();
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-save]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mid = btn.dataset.mkSave;
        const ta = aiNotesEl.querySelector(`#ain-edit-ta-${mid}`);
        const nextTxt = (ta?.value || '').trim();
        if (!nextTxt) { S.showToast?.('Note cannot be empty'); return; }
        aiNotesEditingId = null;
        S.mutate(p => {
          const mk = (p.markers || []).find(x => x.id === mid);
          if (mk) mk.note = nextTxt;
        }, 'edit', true);
        S.showToast?.('Updated note');
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mid = btn.dataset.mkToggle;
        let resolvedNow = false;
        S.mutate(p => {
          const mk = (p.markers || []).find(x => x.id === mid);
          if (mk) { mk.resolved = !mk.resolved; resolvedNow = mk.resolved; }
        }, 'edit', true);
        S.showToast?.(resolvedNow ? 'Note resolved' : 'Note reopened');
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-copy]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mk = (S.state.project?.markers || []).find(x => x.id === btn.dataset.mkCopy);
        if (!mk) return;
        const tc = S.fmtSmpte ? S.fmtSmpte(mk.t || 0) : S.fmtTcShort(mk.t || 0);
        const body = typeof S.formatAiContext === 'function' ? S.formatAiContext(mk.targets || [], mk.note || '') : (mk.note || '');
        copyText(`### @ ${tc}\n${body}`);
      });
    });

    aiNotesEl.querySelectorAll('[data-mk-del]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mid = btn.dataset.mkDel;
        if (aiNotesEditingId === mid) aiNotesEditingId = null;
        S.mutate(p => {
          p.markers = (p.markers || []).filter(x => x.id !== mid);
        }, 'edit', true);
        if (S.state.selected?.type === 'marker' && S.state.selected?.id === mid) S.clearSelection();
        S.showToast?.('Deleted note');
      });
    });

    aiNotesEl.querySelector('#ain-apply-all-props')?.addEventListener('click', () => {
      const pending = (S.state.project?.proposals || []).filter(p => (p.status || 'pending') === 'pending');
      if (!pending.length) return;
      S.mutate(p => {
        for (const pr of pending) applyProposalMutation(p, pr);
      }, 'edit', true);
      S.showToast?.(`Applied ${pending.length} AI proposal${pending.length === 1 ? '' : 's'}`);
    });

    aiNotesEl.querySelectorAll('[data-prop-apply]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pr = (S.state.project?.proposals || []).find(x => x.id === btn.dataset.propApply);
        if (!pr) return;
        S.mutate(p => applyProposalMutation(p, pr), 'edit', true);
        S.showToast?.('Applied AI proposal');
      });
    });

    aiNotesEl.querySelectorAll('[data-prop-dismiss]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pid = btn.dataset.propDismiss;
        S.mutate(p => {
          p.proposals = (p.proposals || []).filter(x => x.id !== pid);
        }, 'edit', true);
        S.showToast?.('Dismissed AI proposal');
      });
    });
  }

  function wireSpeedCurve(svg, shot, getShot, onAvgChange) {
    if (!svg) return;
    const pts = normalizeCurvePts(shot.speed_curve_pts, shot.speed ?? 1);
    const lineEl = svg.querySelector('#sh-curve-line');
    const fillEl = svg.querySelector('#sh-curve-fill');
    const hintEl = document.getElementById('sh-curve-hint');
    let dragIdx = -1;

    const svgPointFromEvent = (e) => {
      const ctm = svg.getScreenCTM?.();
      if (ctm && typeof svg.createSVGPoint === 'function') {
        const pt = svg.createSVGPoint();
        pt.x = e.clientX;
        pt.y = e.clientY;
        const p = pt.matrixTransform(ctm.inverse());
        return { px: p.x, py: p.y };
      }
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return { px: CURVE_GEOM.padL, py: curveYToPx(1) };
      return {
        px: ((e.clientX - rect.left) / rect.width) * CURVE_GEOM.w,
        py: ((e.clientY - rect.top) / rect.height) * CURVE_GEOM.h,
      };
    };

    const redraw = (activeIdx = -1) => {
      const { stroke, fill, coords } = buildCurvePaths(pts);
      if (lineEl) lineEl.setAttribute('d', stroke);
      if (fillEl) fillEl.setAttribute('d', fill);
      coords.forEach((c, i) => {
        const hit = svg.querySelector(`.cap-curve-hit[data-pt-idx="${i}"]`);
        const dot = svg.querySelector(`.cap-curve-pt[data-pt-idx="${i}"]`);
        if (hit) { hit.setAttribute('cx', c.px.toFixed(1)); hit.setAttribute('cy', c.py.toFixed(1)); }
        if (dot) {
          dot.setAttribute('cx', c.px.toFixed(1));
          dot.setAttribute('cy', c.py.toFixed(1));
          dot.setAttribute('r', i === activeIdx ? '6' : '4.5');
          dot.classList.toggle('dragging', i === activeIdx);
        }
      });
      const avg = avgCurveSpeed(pts);
      if (onAvgChange) onAvgChange(avg);
      if (hintEl) {
        if (activeIdx >= 0 && pts[activeIdx]) {
          const p = pts[activeIdx];
          hintEl.innerHTML = `<span>Pt ${activeIdx + 1} · ${Math.round(p.x * 100)}% → <strong>${p.y.toFixed(2)}×</strong></span><span>Avg ${avg.toFixed(2)}×</span>`;
        } else {
          hintEl.innerHTML = `<span>Drag points to ramp</span><span>Avg ${avg.toFixed(2)}×</span>`;
        }
      }
    };

    const finishDrag = (e) => {
      if (dragIdx < 0) return;
      try { svg.releasePointerCapture(e.pointerId); } catch {}
      dragIdx = -1;
      isInteracting = false;
      const avg = avgCurveSpeed(pts);
      const snapshot = pts.map(pt => ({ x: +pt.x.toFixed(3), y: +pt.y.toFixed(2) }));
      redraw(-1);
      S.mutate(p => {
        const sh = getShot(p); if (!sh) return;
        sh.speed_curve_pts = snapshot;
        sh.speed = avg;
        sh.speed_curve = 'custom';
      }, 'edit', true);
    };

    svg.addEventListener('pointerdown', e => {
      const target = e.target.closest('[data-pt-idx]');
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      dragIdx = Number(target.dataset.ptIdx);
      if (!Number.isInteger(dragIdx) || dragIdx < 0 || dragIdx >= pts.length) { dragIdx = -1; return; }
      isInteracting = true;
      try { svg.setPointerCapture(e.pointerId); } catch {}
      redraw(dragIdx);
    });

    svg.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      e.preventDefault();
      const { px, py } = svgPointFromEvent(e);
      const newY = curvePxToY(py);
      pts[dragIdx].y = newY;
      // Lock endpoints at x=0 and x=1; bound inner points cleanly between neighbors
      if (dragIdx === 0) {
        pts[dragIdx].x = 0;
      } else if (dragIdx === pts.length - 1) {
        pts[dragIdx].x = 1;
      } else {
        const minX = pts[dragIdx - 1].x + 0.04;
        const maxX = pts[dragIdx + 1].x - 0.04;
        pts[dragIdx].x = +clamp(curvePxToX(px), minX, Math.max(minX, maxX)).toFixed(3);
      }
      redraw(dragIdx);
    });

    svg.addEventListener('pointerup', finishDrag);
    svg.addEventListener('pointercancel', finishDrag);
  }

  // ---------- SHOT (Video / Photo / Cam) CapCut-Parity Inspector ----------
  function renderShotInspector(proj, s, idx, end) {
    const srcUrl = s.src ? `/api/media?src=${encodeURIComponent(s.src)}` : '/api/media?kind=raw_cam';
    const isVid = s.kind === 'video';
    const isPhoto = s.kind === 'photo';
    const isAdjustment = s.kind === 'adjustment';
    const tab = isAdjustment ? (lastTabByType.adjustment || 'adjust') : (lastTabByType.shot || 'basic');
    const localT = localTimeForShot(s, end);

    const scalePct = Math.round((s.scale_x ?? s.zoom ?? (isPhoto ? 1.06 : 1)) * 100);
    const uniform = s.uniform_scale !== false;
    const scaleXPct = Math.round((s.scale_x ?? (s.zoom ?? 1)) * 100);
    const scaleYPct = Math.round((s.scale_y ?? (s.zoom ?? 1)) * 100);
    const rawPx = s.pos_x !== undefined ? s.pos_x : (s.pan_x || 0);
    const rawPy = s.pos_y !== undefined ? s.pos_y : (s.pan_y || 0);
    const posX = Math.round(rawPx * 100);
    const posY = Math.round(rawPy * 100);
    const rot = Math.round((s.rotate_deg !== undefined ? s.rotate_deg : s.rotate) || 0);
    const opacityPct = Math.round((s.opacity ?? 1) * 100);
    const blendMode = s.blend_mode || 'normal';
    const canvasBg = s.bg_mode || s.canvas_bg || 'black';
    const canvasBgColor = s.bg_color || s.canvas_bg_color || '#13161b';
    const mask = s.mask || {};
    const chroma = s.chroma_key || s.chroma || {};
    const adj = s.adjust || {};
    const anim = s.anim || {};

    const tabs = isAdjustment
      ? [
          ['adjust', 'Adjust'],
          ['basic', 'Basic'],
        ]
      : [
          ['basic', 'Basic'],
          ['bg', 'BG'],
          ['mask', 'Mask'],
          ['adjust', 'Adjust'],
          ['speed', 'Speed'],
          ['anim', 'Anim'],
          ['audio', 'Audio'],
        ];

    const rawCamName = proj.meta?.raw_cam ? clean(proj.meta.raw_cam) : 'Secondary Video';
    const clipName = isAdjustment ? (s.label || s.note || 'Adjustment Layer') : (s.kind === 'cam' ? rawCamName : clean(s.src));
    let body = '';

    if (tab === 'basic') {
      const hasAnyKf = !!(s.keyframes && typeof s.keyframes === 'object' && Object.keys(s.keyframes).length);
      const curKfEase = s.kf_ease || 'ease';
      const transformHtml = `
        <div class="cap-row-kf">
          <span class="cap-lbl">Scale</span>
          <input id="sh-scale-rng" class="cap-rng" type="range" min="10" max="400" step="1" value="${scalePct}">
          <input id="sh-scale-num" class="cap-num sm" type="number" min="10" max="400" step="1" value="${scalePct}">
          ${kfButtons(s, 'scale_x', localT)}
        </div>

        <label class="cap-switch-row">
          <span>Uniform scale</span>
          <input id="sh-uniform" type="checkbox" class="cap-switch" ${uniform ? 'checked' : ''}>
        </label>

        ${!uniform ? `
          <div class="cap-row">
            <span class="cap-lbl">Scale X</span>
            <input id="sh-sx-rng" class="cap-rng" type="range" min="10" max="400" step="1" value="${scaleXPct}">
            <input id="sh-sx-num" class="cap-num" type="number" min="10" max="400" step="1" value="${scaleXPct}">
            <span class="cap-unit">%</span>
          </div>
          <div class="cap-row">
            <span class="cap-lbl">Scale Y</span>
            <input id="sh-sy-rng" class="cap-rng" type="range" min="10" max="400" step="1" value="${scaleYPct}">
            <input id="sh-sy-num" class="cap-num" type="number" min="10" max="400" step="1" value="${scaleYPct}">
            <span class="cap-unit">%</span>
          </div>` : ''}

        <div class="cap-row-xy">
          <span class="cap-lbl">Position</span>
          <div class="cap-xy-pair">
            <label class="cap-axis"><span>X</span><input id="sh-px-num" class="cap-num" type="number" min="-100" max="100" step="1" value="${posX}"></label>
            <label class="cap-axis"><span>Y</span><input id="sh-py-num" class="cap-num" type="number" min="-100" max="100" step="1" value="${posY}"></label>
          </div>
          ${kfButtons(s, 'pos_x', localT)}
        </div>

        <div class="cap-row-kf">
          <span class="cap-lbl">Rotate</span>
          <input id="sh-rot-rng" class="cap-rng" type="range" min="-180" max="180" step="1" value="${rot}">
          <input id="sh-rot-num" class="cap-num sm" type="number" min="-180" max="180" step="1" value="${rot}">
          ${kfButtons(s, 'rotate_deg', localT)}
        </div>

        <div class="cap-align-bar" role="group" aria-label="Align and Flip">
          <button type="button" class="cap-al-btn" data-align="left" title="Align Left">${ALIGN_SVGS.left}</button>
          <button type="button" class="cap-al-btn" data-align="cx" title="Center Horizontal">${ALIGN_SVGS.cx}</button>
          <button type="button" class="cap-al-btn" data-align="right" title="Align Right">${ALIGN_SVGS.right}</button>
          <button type="button" class="cap-al-btn" data-align="top" title="Align Top">${ALIGN_SVGS.top}</button>
          <button type="button" class="cap-al-btn" data-align="cy" title="Middle Vertical">${ALIGN_SVGS.cy}</button>
          <button type="button" class="cap-al-btn" data-align="bottom" title="Align Bottom">${ALIGN_SVGS.bottom}</button>
          <button type="button" class="cap-al-btn ${s.flip_h ? 'active' : ''}" data-flip="flip_h" title="Flip Horizontal">${ALIGN_SVGS.flip_h}</button>
          <button type="button" class="cap-al-btn ${s.flip_v ? 'active' : ''}" data-flip="flip_v" title="Flip Vertical">${ALIGN_SVGS.flip_v}</button>
        </div>

        ${hasAnyKf ? (() => {
          const propLabels = { scale_x: 'Scale', scale_y: 'Scale', pos_x: 'Pos', pos_y: 'Pos', rotate_deg: 'Rot', opacity: 'Opac' };
          const byT = new Map();
          for (const [prop, arr] of Object.entries(s.keyframes)) {
            if (!Array.isArray(arr)) continue;
            const lbl = propLabels[prop] || prop;
            for (const kf of arr) {
              if (!kf || !Number.isFinite(Number(kf.t))) continue;
              const kt = S.round2(Number(kf.t));
              if (!byT.has(kt)) byT.set(kt, new Set());
              byT.get(kt).add(lbl);
            }
          }
          const kfTimes = [...byT.entries()].sort((a, b) => a[0] - b[0]);
          const rowsHtml = kfTimes.map(([kt, labels]) => {
            const isAt = Math.abs(kt - localT) <= 0.08;
            return `<div class="cap-kf-item ${isAt ? 'is-active' : ''}">
              <button type="button" class="cap-kf-tc" data-kf-jump="${kt}" title="Jump to ${kt.toFixed(2)}s">${kt.toFixed(2)}s</button>
              <span class="cap-kf-tags">${[...labels].join(' · ')}</span>
              <button type="button" class="cap-kf-del" data-kf-del="${kt}" title="Delete keyframe @ ${kt.toFixed(2)}s">×</button>
            </div>`;
          }).join('');
          return `
            <div class="cap-kf-ease-row">
              <span class="cap-lbl">Ease</span>
              <div class="cap-ease-chips">
                ${Object.entries(S.KF_EASINGS || { linear:{label:'Linear'}, ease:{label:'Ease'}, ease_in:{label:'In'}, ease_out:{label:'Out'}, smooth:{label:'Smooth'}, hold:{label:'Hold'}, custom:{label:'Custom'} }).map(([k, cfg]) =>
                  `<button type="button" class="cap-chip sm ${curKfEase === k ? 'active' : ''}" data-kf-ease="${k}" title="Keyframe interpolation: ${esc(cfg.label)}">${esc(cfg.label)}</button>`
                ).join('')}
              </div>
            </div>
            ${(() => {
              const bz = (Array.isArray(s.kf_bezier) && s.kf_bezier.length === 4) ? s.kf_bezier : [0.25, 0.1, 0.25, 1];
              const gx = v => (14 + v * 152).toFixed(1);
              const gy = v => (14 + (1 - v) * 86).toFixed(1);
              const gyC = v => Math.max(6, Math.min(108, 14 + (1 - v) * 86)).toFixed(1);
              const pts = [];
              for (let i = 0; i <= 32; i++) {
                const u = i / 32, mt = 1 - u;
                const px = 3*mt*mt*u*bz[0] + 3*mt*u*u*bz[2] + u*u*u;
                const py = 3*mt*mt*u*bz[1] + 3*mt*u*u*bz[3] + u*u*u;
                pts.push(`${gx(px)},${gy(py)}`);
              }
              const presets = S.BEZIER_PRESETS || [];
              return `<div class="oc-bezier-wrap" id="oc-bezier-editor" data-clip-id="${esc(s.id)}">
                <div class="oc-bezier-hdr">
                  <span>Curve Graph</span>
                  <span class="oc-bezier-coords" id="oc-bz-readout">(${bz.map(v => v.toFixed(2)).join(', ')})</span>
                </div>
                <svg class="oc-bezier-svg" id="oc-bz-svg" viewBox="0 0 180 114">
                  <line x1="${gx(0)}" y1="${gy(0)}" x2="${gx(1)}" y2="${gy(1)}" stroke="rgba(255,255,255,0.09)" stroke-width="1" stroke-dasharray="3 3"/>
                  <line id="oc-bz-l1" x1="${gx(0)}" y1="${gy(0)}" x2="${gx(bz[0])}" y2="${gyC(bz[1])}" stroke="rgba(56,189,248,0.45)" stroke-width="1.2"/>
                  <line id="oc-bz-l2" x1="${gx(1)}" y1="${gy(1)}" x2="${gx(bz[2])}" y2="${gyC(bz[3])}" stroke="rgba(56,189,248,0.45)" stroke-width="1.2"/>
                  <path id="oc-bz-path" d="M${pts.join('L')}" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round"/>
                  <circle cx="${gx(0)}" cy="${gy(0)}" r="2.6" fill="rgba(255,255,255,0.35)"/>
                  <circle cx="${gx(1)}" cy="${gy(1)}" r="2.6" fill="rgba(255,255,255,0.35)"/>
                  <circle id="oc-bz-c1" data-handle="c1" cx="${gx(bz[0])}" cy="${gyC(bz[1])}" r="5" fill="#0ea5e9" stroke="#f4f4f5" stroke-width="1.2" style="cursor:grab"/>
                  <circle id="oc-bz-c2" data-handle="c2" cx="${gx(bz[2])}" cy="${gyC(bz[3])}" r="5" fill="#0ea5e9" stroke="#f4f4f5" stroke-width="1.2" style="cursor:grab"/>
                </svg>
                <div class="oc-bezier-presets">
                  ${presets.map(bp => {
                    const eq = bp.value.every((val, idx) => Math.abs(val - bz[idx]) < 0.03);
                    return `<button type="button" class="oc-bezier-preset ${eq ? 'active' : ''}" data-bz-preset="${bp.value.join(',')}" data-bz-lbl="${esc(bp.label)}">${esc(bp.label)}</button>`;
                  }).join('')}
                </div>
              </div>`;
            })()}
            <div class="cap-kf-list-wrap">
              <div class="cap-kf-list-hdr">
                <span>Keyframes (${kfTimes.length})</span>
                <button type="button" class="cap-link-btn cap-kf-clear" id="btn-kf-clear-all" title="Delete all keyframes from this clip">Clear All</button>
              </div>
              <div class="cap-kf-list">${rowsHtml}</div>
            </div>`;
        })() : ''}`;

      const blendHtml = `
        <div class="cap-row">
          <span class="cap-lbl">Mode</span>
          <select id="sh-blend" class="clean-sel cap-sel">
            ${['normal', 'screen', 'multiply', 'overlay', 'lighten', 'darken'].map(m =>
              `<option value="${m}" ${blendMode === m ? 'selected' : ''}>${m[0].toUpperCase() + m.slice(1)}</option>`
            ).join('')}
          </select>
        </div>
        <div class="cap-row-kf">
          <span class="cap-lbl">Opacity</span>
          <input id="sh-op-rng" class="cap-rng" type="range" min="0" max="100" step="1" value="${opacityPct}">
          <span class="val cap-val" id="sh-op-val">${opacityPct}%</span>
          ${kfButtons(s, 'opacity', localT)}
        </div>`;

      const cbgHtml = `
        <div class="cap-chips-inline">
          ${[['black', 'Black'], ['blur', 'Blur'], ['color', 'Color']].map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${canvasBg === k ? 'active' : ''}" data-cbg="${k}">${lbl}</button>`
          ).join('')}
          <input id="sh-cbg-col" class="cap-swatch" type="color" value="${esc(canvasBgColor)}" title="Canvas background color">
        </div>`;

      const mainLocked = S.state.lockedLanes.has('main');
      const hasNext = idx + 1 < proj.shots.length;
      const canEditStart = !mainLocked && idx > 0;
      const canEditIn = !mainLocked && isVid;
      const canEditDur = !mainLocked && hasNext;
      const shotDur = round3(Math.max(0, end - s.at));
      const startVal = round3(Math.max(0, s.at || 0)).toFixed(3);
      const inVal = isPhoto ? '0.000' : round3(Math.max(0, s.in || 0)).toFixed(3);
      const durVal = shotDur.toFixed(3);

      const trimHtml = `
        <div class="cap-grid-3 cap-trim-grid">
          <label class="cap-mini-field" title="${mainLocked ? 'Main track is locked' : (idx === 0 ? 'First shot starts at 0.000s' : 'Timeline start time (s)')}">
            <span>Start (s)</span>
            <input id="sh-trim-at" class="cap-num full" type="number" min="0" step="0.033" value="${startVal}" ${canEditStart ? '' : 'disabled'}>
          </label>
          <label class="cap-mini-field" title="${mainLocked ? 'Main track is locked' : (isVid ? 'Source In point (s)' : 'Source In only applies to video shots')}">
            <span>In (s)</span>
            <input id="sh-trim-in" class="cap-num full" type="number" min="0" step="0.033" value="${inVal}" ${canEditIn ? '' : 'disabled'}>
          </label>
          <label class="cap-mini-field" title="${mainLocked ? 'Main track is locked' : (hasNext ? 'Shot duration (s) — adjusts next shot boundary' : 'Last shot ends at timeline end')}">
            <span>Dur (s)</span>
            <input id="sh-trim-dur" class="cap-num full" type="number" min="0.2" step="0.033" value="${durVal}" ${canEditDur ? '' : 'disabled'}>
          </label>
        </div>
        <div class="cap-grid-4 cap-nudge-row">
          <button type="button" class="cap-chip" id="btn-in-m1f" ${canEditIn ? '' : 'disabled'} title="${mainLocked ? 'Main track is locked' : (isVid ? 'Nudge source In -1 frame (-0.033s)' : 'Video shots only')}">-1f In</button>
          <button type="button" class="cap-chip" id="btn-in-p1f" ${canEditIn ? '' : 'disabled'} title="${mainLocked ? 'Main track is locked' : (isVid ? 'Nudge source In +1 frame (+0.033s)' : 'Video shots only')}">+1f In</button>
          <button type="button" class="cap-chip" id="btn-cut-m1f" ${canEditDur ? '' : 'disabled'} title="${mainLocked ? 'Main track is locked' : (hasNext ? 'Nudge outgoing cut -1 frame (-0.033s)' : 'Last shot ends at timeline end')}">-1f Cut</button>
          <button type="button" class="cap-chip" id="btn-cut-p1f" ${canEditDur ? '' : 'disabled'} title="${mainLocked ? 'Main track is locked' : (hasNext ? 'Nudge outgoing cut +1 frame (+0.033s)' : 'Last shot ends at timeline end')}">+1f Cut</button>
        </div>
        ${mainLocked ? '<div class="cap-curve-hint"><span>Main track locked — unlock to trim</span></div>' : ''}`;

      const sourceHtml = `
        <div class="src-box">${isPhoto ? `<img src="${srcUrl}" alt="">` : `<video id="src-scrub-vid" src="${srcUrl}" muted playsinline></video>`}</div>
        ${isVid ? `<div class="cap-row"><span class="cap-lbl">In</span><input id="sh-scrub" class="cap-rng" type="range" min="0" max="600" step="0.2" value="${s.in || 0}" ${mainLocked ? 'disabled' : ''}><span class="val cap-val" id="sh-in-lbl">${(s.in || 0).toFixed(1)}s</span></div>` : ''}
        ${trimHtml}
        <div class="row-btns cap-actions">
          <button type="button" class="btn-soft" id="btn-jump-shot">Jump</button>
          <button type="button" class="btn-soft" id="btn-split-shot">Split</button>
          <button type="button" class="btn-soft" id="btn-freeze-shot" ${freezingFrame ? 'disabled' : ''}>${freezingFrame ? 'Freezing...' : 'Freeze'}</button>
          <button type="button" class="btn-soft ${s.reversed ? 'active-toggle' : ''}" id="btn-rev-shot" title="Reverse clip playback">Reverse</button>
          <button type="button" class="btn-soft" id="btn-dis-shot">${s.disabled ? 'Enable' : 'Disable'}</button>
          <button type="button" class="btn-danger" id="btn-del-shot" ${idx === 0 ? 'disabled' : ''}>Delete</button>
          <button type="button" class="btn-danger" id="btn-rdel-shot" ${idx === 0 ? 'disabled' : ''}>Ripple</button>
        </div>`;

      body = isAdjustment
        ? [
            secHtml('blend', 'Layer Strength', blendHtml, kfButtons(s, 'opacity', localT)),
            secHtml('adj_timing', 'Timing', `
              ${trimHtml}
              <div class="row-btns cap-actions">
                <button type="button" class="btn-soft" id="btn-jump-shot">Jump</button>
                <button type="button" class="btn-soft" id="btn-dis-shot">${s.disabled ? 'Enable' : 'Disable'}</button>
                <button type="button" class="btn-danger" id="btn-del-shot" ${idx === 0 ? 'disabled' : ''}>Delete</button>
              </div>
            `, `<span class="cap-tc">${(end - s.at).toFixed(1)}s</span>`),
          ].join('')
        : [
            secHtml('transform', 'Transform', transformHtml,
              `<button type="button" class="cap-ico-btn" id="btn-tf-reset" title="Reset Transform">↺</button>${kfButtons(s, 'scale_x', localT)}`),
            secHtml('blend', 'Blend', blendHtml, kfButtons(s, 'opacity', localT)),
            secHtml('canvas_bg', 'Canvas BG', cbgHtml),
            secHtml('source', 'Source', sourceHtml, `<span class="cap-tc">${(end - s.at).toFixed(1)}s</span>`),
          ].join('');
    } else if (tab === 'bg') {
      const hasCutout = Boolean(s.cutout_src);
      const isProcessing = bgRemovingIds.has(s.id);
      const ckOn = !!chroma.enabled;
      const ckCol = chroma.color || '#00ff00';
      const ckSim = chroma.similarity !== undefined ? (chroma.similarity <= 1 ? Math.round(chroma.similarity * 100) : Math.round(chroma.similarity)) : 35;
      const ckBlend = chroma.blend !== undefined ? (chroma.blend <= 1 ? Math.round(chroma.blend * 100) : Math.round(chroma.blend)) : 15;
      const ckDespill = !!chroma.despill;

      const cutoutHtml = `
        <div class="cap-status-row">
          <span>AI rembg</span>
          <span class="cap-status-pill ${hasCutout ? 'active' : ''}">${hasCutout ? 'Active cutout' : 'Original clip'}</span>
        </div>
        ${hasCutout ? `<div class="cap-mono" style="font-size:9px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(s.cutout_src)}">${esc(clean(s.cutout_src))}</div>` : ''}
        <div class="row-btns cap-actions">
          <button type="button" class="btn-cyan-soft" id="btn-bg-remove" style="flex:1" ${isProcessing ? 'disabled' : ''}>${isProcessing ? 'Processing...' : 'Remove Background'}</button>
          ${hasCutout ? `<button type="button" class="btn-soft" id="btn-bg-clear" ${isProcessing ? 'disabled' : ''}>Clear Cutout</button>` : ''}
        </div>`;

      const chromaHtml = `
        <div class="cap-row"><span class="cap-lbl">Key Color</span><input id="ck-col" class="cap-swatch wide" type="color" value="${esc(ckCol)}"><span class="cap-val cap-mono">${esc(ckCol)}</span></div>
        <div class="cap-row"><span class="cap-lbl">Strength</span><input id="ck-sim" class="cap-rng" type="range" min="0" max="100" step="1" value="${ckSim}"><span class="val cap-val">${ckSim}%</span></div>
        <div class="cap-row"><span class="cap-lbl">Softness</span><input id="ck-bld" class="cap-rng" type="range" min="0" max="100" step="1" value="${ckBlend}"><span class="val cap-val">${ckBlend}%</span></div>
        <label class="cap-switch-row">
          <span>Despill</span>
          <input id="ck-despill" type="checkbox" class="cap-switch" ${ckDespill ? 'checked' : ''}>
        </label>`;

      body = [
        secHtml('auto_cutout', 'Auto Cutout', cutoutHtml),
        secHtml('chroma_key', 'Chroma Key', chromaHtml, `<input id="ck-en" type="checkbox" class="cap-switch" ${ckOn ? 'checked' : ''}>`),
      ].join('');
    } else if (tab === 'mask') {
      const mShape = mask.shape || 'none';
      const mSize = mask.size ?? 80;
      const mFeather = mask.feather ?? 0;
      const mInv = !!mask.invert;

      const maskHtml = `
        <div class="cap-grid-3">
          ${MASK_SHAPES.map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${mShape === k ? 'active' : ''}" data-mask="${k}">${lbl}</button>`
          ).join('')}
        </div>
        <div class="cap-row"><span class="cap-lbl">Size</span><input id="mk-size" class="cap-rng" type="range" min="0" max="100" step="1" value="${mSize}"><span class="val cap-val">${mSize}%</span></div>
        <div class="cap-row"><span class="cap-lbl">Feather</span><input id="mk-feath" class="cap-rng" type="range" min="0" max="100" step="1" value="${mFeather}"><span class="val cap-val">${mFeather}%</span></div>
        <label class="m-check"><input id="mk-inv" type="checkbox" ${mInv ? 'checked' : ''}><span>Invert mask</span></label>`;

      body = [
        secHtml('mask_shape', 'Mask Shape', maskHtml),
        `<div class="cap-note-box">
          <span>Auto Cutout & Chroma Key live in the <strong>BG</strong> tab.</span>
          <button type="button" class="btn-soft" id="btn-open-bg-tab">Open BG Tab</button>
        </div>`,
      ].join('');
    } else if (tab === 'adjust') {
      const activePreset = s.filter_preset || 'none';
      const activeFx = s.effect_preset || s.effect || 'none';

      const presetEntries = Object.entries(getFilterPresetMap()).map(([k, v]) => [k, v?.label || k]);
      const presetsHtml = `
        <div class="cap-grid-4">
          ${presetEntries.map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${activePreset === k ? 'active' : ''}" data-preset="${esc(k)}">${esc(lbl)}</button>`
          ).join('')}
        </div>`;

      const adjustHtml = ADJUST_SPECS.map(sp => {
        const v = adj[sp.key] ?? 0;
        return `<div class="cap-row">
          <span class="cap-lbl">${sp.label}</span>
          <input id="adj-${sp.key}" class="cap-rng" type="range" min="${sp.min}" max="${sp.max}" step="${sp.step}" value="${v}">
          <span class="val cap-val">${v}${sp.unit}</span>
        </div>`;
      }).join('');

      const fxHtml = `
        <div class="cap-grid-3">
          ${getEffectChips().map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${activeFx === k ? 'active' : ''}" data-fx="${esc(k)}">${esc(lbl)}</button>`
          ).join('')}
        </div>`;

      body = [
        secHtml('filter_presets', 'Filter Presets', presetsHtml),
        secHtml('color_adjust', 'Color Adjust', adjustHtml, `<button type="button" class="cap-link-btn" id="btn-adj-reset">Reset All</button>`),
        secHtml('color_wheels_lut', 'Color Wheels & LUT', `<div id="pui-cw-lut-host"></div>`),
        secHtml('effects', 'Effects', fxHtml),
      ].join('');
    } else if (tab === 'speed') {
      const spd = s.speed ?? 1.0;
      const curvePts = normalizeCurvePts(s.speed_curve_pts, spd);
      const curveAvg = avgCurveSpeed(curvePts);
      const fi = s.fade_in_s ?? 0;
      const fo = s.fade_out_s ?? 0;
      const trDur = s.transition_dur ?? 0.4;
      const activeCurve = s.speed_curve || (Math.abs(spd - 1) < 0.01 && curvePts.every(p => Math.abs(p.y - 1) < 0.01) ? '1' : '');

      const rampHtml = `
        ${renderSpeedCurveSvg(curvePts)}
        <div class="cap-curve-hint" id="sh-curve-hint"><span>Drag points to ramp</span><span>Avg ${curveAvg.toFixed(2)}×</span></div>
        <div class="cap-grid-4">
          ${Object.entries(CURVE_PRESETS).map(([k, cfg]) =>
            `<button type="button" class="cap-chip ${activeCurve === k ? 'active' : ''}" data-curve="${k}">${cfg.label}</button>`
          ).join('')}
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Rate</span>
          <input id="sh-spd" class="cap-rng" type="range" min="0.25" max="4" step="0.05" value="${spd}">
          <span class="val cap-val">${spd.toFixed(2)}×</span>
        </div>
        <label class="cap-switch-row">
          <span>Optical Flow (Smooth Slow-Mo)</span>
          <input id="sh-optflow" type="checkbox" class="cap-switch" ${s.optical_flow ? 'checked' : ''}>
        </label>`;

      const transHtml = `
        <div class="cap-row">
          <span class="cap-lbl">Style</span>
          <select id="sh-tr" class="clean-sel cap-sel">
            ${getTransitionOptions().map(([k, lbl]) =>
              `<option value="${esc(k)}" ${(s.transition || 'none') === k ? 'selected' : ''}>${esc(lbl)}</option>`
            ).join('')}
          </select>
        </div>
        <div class="cap-row"><span class="cap-lbl">Dur</span><input id="sh-tr-dur" class="cap-rng" type="range" min="0.15" max="1.50" step="0.05" value="${trDur}"><span class="val cap-val">${trDur.toFixed(2)}s</span></div>
        <div class="cap-row"><span class="cap-lbl">Fade in</span><input id="sh-fi" class="cap-rng" type="range" min="0" max="2" step="0.05" value="${fi}"><span class="val cap-val">${fi.toFixed(2)}s</span></div>
        <div class="cap-row"><span class="cap-lbl">Fade out</span><input id="sh-fo" class="cap-rng" type="range" min="0" max="2" step="0.05" value="${fo}"><span class="val cap-val">${fo.toFixed(2)}s</span></div>
        <div class="cap-row">
          <span class="cap-lbl">Curve</span>
          <select id="sh-fade-curve" class="clean-sel cap-sel">
            ${[['smooth','Smooth (S-Curve)'],['linear','Linear'],['ease_in','Ease In'],['ease_out','Ease Out']].map(([k, lbl]) =>
              `<option value="${k}" ${(s.fade_curve || 'smooth') === k ? 'selected' : ''}>${lbl}</option>`
            ).join('')}
          </select>
        </div>`;

      body = [
        secHtml('speed_ramp', 'Speed Ramp', rampHtml,
          `<span class="cap-tc" id="sh-spd-hdr">${curveAvg.toFixed(2)}×</span><button type="button" class="cap-link-btn" id="btn-curve-reset">Reset Curve</button>`),
        secHtml('transition_fade', 'Transition & Fade', transHtml),
      ].join('');
    } else if (tab === 'anim') {
      const aIn = s.anim_in || anim.in || 'none';
      const aInDur = s.anim_in_dur ?? anim.in_dur ?? 0.4;
      const aOut = s.anim_out || anim.out || 'none';
      const aOutDur = s.anim_out_dur ?? anim.out_dur ?? 0.4;
      const aLoop = s.anim_loop || anim.loop || 'none';

      const inHtml = `
        <div class="cap-grid-2">
          ${ANIM_PRESETS.map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${aIn === k ? 'active' : ''}" data-anim-in="${k}">${lbl}</button>`
          ).join('')}
        </div>
        <div class="cap-row"><span class="cap-lbl">Duration</span><input id="an-in-dur" class="cap-rng" type="range" min="0.1" max="2.0" step="0.05" value="${aInDur}"><span class="val cap-val">${aInDur.toFixed(2)}s</span></div>`;

      const outHtml = `
        <div class="cap-grid-2">
          ${ANIM_PRESETS.map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${aOut === k ? 'active' : ''}" data-anim-out="${k}">${lbl}</button>`
          ).join('')}
        </div>
        <div class="cap-row"><span class="cap-lbl">Duration</span><input id="an-out-dur" class="cap-rng" type="range" min="0.1" max="2.0" step="0.05" value="${aOutDur}"><span class="val cap-val">${aOutDur.toFixed(2)}s</span></div>`;

      const loopHtml = `
        <div class="cap-grid-2">
          ${LOOP_PRESETS.map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${aLoop === k ? 'active' : ''}" data-anim-loop="${k}">${lbl}</button>`
          ).join('')}
        </div>`;

      body = [
        secHtml('anim_in', 'In Animation', inHtml),
        secHtml('anim_out', 'Out Animation', outHtml),
        secHtml('anim_loop', 'Loop', loopHtml),
      ].join('');
    } else if (tab === 'audio') {
      const gainDb = s.gain_db ?? 0;
      const fi = s.fade_in_s ?? 0;
      const fo = s.fade_out_s ?? 0;
      const noiseRed = s.noise_reduce ?? 0;
      const voiceIso = !!s.voice_isolate;
      const pitchSt = s.pitch_st ?? 0;
      const beats = Array.isArray(proj.beat_markers) ? proj.beat_markers : [];

      const clipAudioHtml = `
        <label class="m-check"><input id="sh-bed" type="checkbox" ${s.audio_bed ? 'checked' : ''}><span>Clip audio</span></label>
        <div class="cap-row"><span class="cap-lbl">Volume</span><input id="sh-vol" class="cap-rng" type="range" min="-24" max="12" step="0.5" value="${gainDb}"><span class="val cap-val">${gainDb > 0 ? '+' : ''}${gainDb.toFixed(1)}dB</span></div>
        <div class="cap-row"><span class="cap-lbl">Fade in</span><input id="sh-afi" class="cap-rng" type="range" min="0" max="2" step="0.05" value="${fi}"><span class="val cap-val">${fi.toFixed(2)}s</span></div>
        <div class="cap-row"><span class="cap-lbl">Fade out</span><input id="sh-afo" class="cap-rng" type="range" min="0" max="2" step="0.05" value="${fo}"><span class="val cap-val">${fo.toFixed(2)}s</span></div>`;

      const noiseVoiceHtml = `
        <div class="cap-row"><span class="cap-lbl">Denoise</span><input id="sh-nr" class="cap-rng" type="range" min="0" max="100" step="1" value="${noiseRed}"><span class="val cap-val">${noiseRed}%</span></div>
        <label class="cap-switch-row">
          <span>Voice Isolation</span>
          <input id="sh-viso" type="checkbox" class="cap-switch" ${voiceIso ? 'checked' : ''}>
        </label>
        <div class="cap-row"><span class="cap-lbl">Pitch</span><input id="sh-pitch" class="cap-rng" type="range" min="-12" max="12" step="0.5" value="${pitchSt}"><span class="val cap-val">${pitchSt > 0 ? '+' : ''}${pitchSt.toFixed(1)} st</span></div>`;

      const beatHtml = `
        <div class="cap-status-row">
          <span>Markers</span>
          <span class="cap-status-pill ${beats.length ? 'active' : ''}">${beats.length ? `${beats.length} beat${beats.length === 1 ? '' : 's'}` : 'None'}</span>
        </div>
        <div class="cap-beat-bar">
          <button type="button" class="btn-cyan-soft" id="btn-detect-beats" ${detectingBeats ? 'disabled' : ''}>${detectingBeats ? 'Detecting...' : 'Detect Beats'}</button>
          ${beats.length ? `<button type="button" class="btn-soft" id="btn-clear-beats">Clear Beats</button>` : ''}
        </div>`;

      body = [
        secHtml('clip_audio', 'Clip Audio', clipAudioHtml),
        secHtml('noise_voice', 'Noise & Voice', noiseVoiceHtml),
        secHtml('beat_sync', 'Beat Sync', beatHtml),
        `<div class="cap-note-box">
          <span>Bus EQ, pan, and auto-ducking under voice are controlled in the <strong>Mixer</strong> tab.</span>
          <button type="button" class="btn-cyan-soft" id="btn-open-mixer">Open Mixer</button>
        </div>`,
      ].join('');
    }

    inspEl.innerHTML = `
      <div class="cap-clip-head">
        <span class="cap-clip-name" title="${esc(clipName)}">${esc(clipName)}</span>
        ${isAdjustment ? '<span class="cap-status-pill active">Adjustment Layer</span>' : ''}
        <span class="cap-tc">${(end - s.at).toFixed(1)}s</span>
      </div>
      <div class="cap-subtabs ${isAdjustment ? 'cols-2' : 'cols-7'}" role="tablist">
        ${tabs.map(([k, lbl]) =>
          `<button type="button" class="cap-subtab ${tab === k ? 'active' : ''}" data-shot-tab="${k}" role="tab" aria-selected="${tab === k}">${lbl}</button>`
        ).join('')}
      </div>
      <div class="cap-body">${body}</div>`;

    // Wire collapsible headers & sub-tabs
    wireCollapsible(inspEl);
    inspEl.querySelectorAll('[data-shot-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (isAdjustment) lastTabByType.adjustment = btn.dataset.shotTab;
        else lastTabByType.shot = btn.dataset.shotTab;
        renderInspector();
        syncSliderFills(inspEl);
      });
    });

    const getShot = p => p.shots.find(x => x.id === s.id);

    if (tab === 'basic') {
      wireKeyframes(inspEl, s, 'shot', localT, {
        scale_x: () => Number(document.getElementById('sh-scale-num')?.value ?? scalePct) / 100,
        pos_x: () => Number(document.getElementById('sh-px-num')?.value ?? posX) / 100,
        rotate_deg: () => Number(document.getElementById('sh-rot-num')?.value ?? rot),
        opacity: () => Number(document.getElementById('sh-op-rng')?.value ?? opacityPct) / 100,
      }, {
        scale_x: uniform ? { prop: 'scale_y', get: () => Number(document.getElementById('sh-scale-num')?.value ?? scalePct) / 100 } : null,
        pos_x: { prop: 'pos_y', get: () => Number(document.getElementById('sh-py-num')?.value ?? posY) / 100 },
      });
      inspEl.querySelectorAll('[data-kf-ease]').forEach(btn => {
        btn.addEventListener('click', () => S.setClipKeyframeEase?.(s.id, 'shot', btn.dataset.kfEase));
      });
      // OpenCut interactive Cubic-Bezier Graph Editor
      inspEl.querySelectorAll('[data-bz-preset]').forEach(btn => {
        btn.addEventListener('click', () => {
          const vals = btn.dataset.bzPreset.split(',').map(Number);
          if (vals.length === 4) S.setClipKeyframeBezier?.(s.id, 'shot', vals, btn.dataset.bzLbl);
        });
      });
      (() => {
        const svg = inspEl.querySelector('#oc-bz-svg');
        if (!svg) return;
        const c1El = svg.querySelector('#oc-bz-c1'), c2El = svg.querySelector('#oc-bz-c2');
        const l1El = svg.querySelector('#oc-bz-l1'), l2El = svg.querySelector('#oc-bz-l2');
        const pathEl = svg.querySelector('#oc-bz-path');
        const roEl = inspEl.querySelector('#oc-bz-readout');
        let cur = (Array.isArray(s.kf_bezier) && s.kf_bezier.length === 4) ? [...s.kf_bezier] : [0.25, 0.1, 0.25, 1];
        let active = null;
        const gx = v => 14 + v * 152;
        const gy = v => 14 + (1 - v) * 86;
        const gyC = v => Math.max(6, Math.min(108, gy(v)));
        const paint = (b) => {
          const pts = [];
          for (let i = 0; i <= 32; i++) {
            const u = i / 32, mt = 1 - u;
            const px = 3*mt*mt*u*b[0] + 3*mt*u*u*b[2] + u*u*u;
            const py = 3*mt*mt*u*b[1] + 3*mt*u*u*b[3] + u*u*u;
            pts.push(`${gx(px).toFixed(1)},${gy(py).toFixed(1)}`);
          }
          pathEl.setAttribute('d', `M${pts.join('L')}`);
          c1El.setAttribute('cx', gx(b[0]).toFixed(1)); c1El.setAttribute('cy', gyC(b[1]).toFixed(1));
          c2El.setAttribute('cx', gx(b[2]).toFixed(1)); c2El.setAttribute('cy', gyC(b[3]).toFixed(1));
          l1El.setAttribute('x2', gx(b[0]).toFixed(1)); l1El.setAttribute('y2', gyC(b[1]).toFixed(1));
          l2El.setAttribute('x2', gx(b[2]).toFixed(1)); l2El.setAttribute('y2', gyC(b[3]).toFixed(1));
          if (roEl) roEl.textContent = `(${b.map(v => v.toFixed(2)).join(', ')})`;
        };
        const onMove = e => {
          if (!active) return;
          const r = svg.getBoundingClientRect();
          const sx = ((e.clientX - r.left) / r.width) * 180;
          const sy = ((e.clientY - r.top) / r.height) * 114;
          const nx = Math.max(0, Math.min(1, (sx - 14) / 152));
          let ny = Math.max(-0.5, Math.min(1.5, 1 - (sy - 14) / 86));
          if (!e.shiftKey) {
            if (Math.abs(ny) < 0.06) ny = 0;
            else if (Math.abs(ny - 1) < 0.06) ny = 1;
          }
          if (active === 'c1') { cur[0] = nx; cur[1] = ny; }
          else { cur[2] = nx; cur[3] = ny; }
          paint(cur);
        };
        const onUp = () => {
          if (!active) return;
          active = null;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          S.setClipKeyframeBezier?.(s.id, 'shot', cur);
        };
        [c1El, c2El].forEach(el => {
          el?.addEventListener('pointerdown', e => {
            e.preventDefault(); e.stopPropagation();
            active = el.dataset.handle;
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', onUp);
          });
        });
      })();
      inspEl.querySelectorAll('[data-kf-jump]').forEach(btn => {
        btn.addEventListener('click', () => {
          const kt = Number(btn.dataset.kfJump);
          if (Number.isFinite(kt)) window.PreviewEngine?.seek?.(S.round2((s.at || 0) + kt));
        });
      });
      inspEl.querySelectorAll('[data-kf-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          const kt = Number(btn.dataset.kfDel);
          if (Number.isFinite(kt)) S.deleteClipKeyframeAt?.(s.id, 'shot', kt);
        });
      });
      document.getElementById('btn-kf-clear-all')?.addEventListener('click', () => {
        S.clearClipKeyframes?.(s.id, 'shot');
      });

      document.getElementById('btn-tf-reset')?.addEventListener('click', () => {
        if (typeof S.resetClipTransform === 'function') {
          S.resetClipTransform(s.id, 'shot');
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh.zoom = isPhoto ? 1.06 : 1.0;
            sh.uniform_scale = true;
            delete sh.pan_x; delete sh.pan_y; delete sh.rotate;
          }, 'edit');
        } else {
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh.zoom = isPhoto ? 1.06 : 1.0;
            sh.uniform_scale = true;
            delete sh.scale_x; delete sh.scale_y;
            delete sh.pos_x; delete sh.pos_y;
            delete sh.pan_x; delete sh.pan_y;
            delete sh.rotate_deg; delete sh.rotate;
            sh.flip_h = false; sh.flip_v = false;
          }, 'edit');
          S.showToast('Reset transform');
        }
      });

      bindPaired('sh-scale-rng', 'sh-scale-num', null, (p, v) => {
        const sh = getShot(p); if (!sh) return;
        const val = +(v / 100).toFixed(3);
        sh.zoom = val;
        if (sh.uniform_scale !== false && (sh.scale_x !== undefined || sh.scale_y !== undefined)) {
          sh.scale_x = val;
          sh.scale_y = val;
        }
      });
      document.getElementById('sh-uniform')?.addEventListener('change', e => {
        S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.uniform_scale = e.target.checked;
          if (!e.target.checked) {
            sh.scale_x = sh.scale_x ?? (sh.zoom ?? 1);
            sh.scale_y = sh.scale_y ?? (sh.zoom ?? 1);
          }
        }, 'edit');
      });
      bindPaired('sh-sx-rng', 'sh-sx-num', null, (p, v) => {
        const sh = getShot(p); if (sh) sh.scale_x = +(v / 100).toFixed(3);
      });
      bindPaired('sh-sy-rng', 'sh-sy-num', null, (p, v) => {
        const sh = getShot(p); if (sh) sh.scale_y = +(v / 100).toFixed(3);
      });

      const wirePosNum = (id, key, legacyKey) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('focus', () => { isInteracting = true; });
        el.addEventListener('blur', () => { isInteracting = false; });
        el.addEventListener('keydown', e => {
          if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
        });
        el.addEventListener('input', e => {
          const raw = e.target.value.trim();
          if (raw === '' || raw === '-' || raw === '.' || raw === '-.') return;
          const n = Number(raw);
          if (Number.isFinite(n) && n >= -100 && n <= 100) liveMutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh[key] = +(n / 100).toFixed(3);
            delete sh[legacyKey];
          });
        });
        el.addEventListener('change', e => {
          isInteracting = false;
          const raw = e.target.value.trim();
          const n = Number(raw);
          if (raw === '' || !Number.isFinite(n)) {
            el.value = el.defaultValue;
            return;
          }
          const v = clamp(n, -100, 100);
          el.value = v;
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh[key] = +(v / 100).toFixed(3);
            delete sh[legacyKey];
          }, 'edit', true);
        });
      };
      wirePosNum('sh-px-num', 'pos_x', 'pan_x');
      wirePosNum('sh-py-num', 'pos_y', 'pan_y');

      bindPaired('sh-rot-rng', 'sh-rot-num', null, (p, v) => {
        const sh = getShot(p); if (!sh) return;
        sh.rotate_deg = Math.round(v);
        delete sh.rotate;
      });

      inspEl.querySelectorAll('[data-align]').forEach(btn => {
        btn.addEventListener('click', () => {
          const al = btn.dataset.align;
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            if (al === 'left') { sh.pos_x = -0.35; delete sh.pan_x; }
            else if (al === 'cx') { sh.pos_x = 0; delete sh.pan_x; }
            else if (al === 'right') { sh.pos_x = 0.35; delete sh.pan_x; }
            else if (al === 'top') { sh.pos_y = -0.35; delete sh.pan_y; }
            else if (al === 'cy') { sh.pos_y = 0; delete sh.pan_y; }
            else if (al === 'bottom') { sh.pos_y = 0.35; delete sh.pan_y; }
          }, 'edit');
        });
      });
      inspEl.querySelectorAll('[data-flip]').forEach(btn => {
        btn.addEventListener('click', () => {
          const fk = btn.dataset.flip;
          S.mutate(p => {
            const sh = getShot(p); if (sh) sh[fk] = !sh[fk];
          }, 'edit');
        });
      });

      document.getElementById('sh-blend')?.addEventListener('change', e => {
        S.mutate(p => { const sh = getShot(p); if (sh) sh.blend_mode = e.target.value; }, 'edit');
      });
      bindLiveRange('sh-op-rng',
        v => { const lbl = document.getElementById('sh-op-val'); if (lbl) lbl.textContent = v + '%'; },
        (p, v) => { const sh = getShot(p); if (sh) sh.opacity = +(v / 100).toFixed(2); }
      );

      inspEl.querySelectorAll('[data-cbg]').forEach(btn => {
        btn.addEventListener('click', () => {
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh.bg_mode = btn.dataset.cbg;
            delete sh.canvas_bg;
          }, 'edit');
        });
      });
      const cbgCol = document.getElementById('sh-cbg-col');
      cbgCol?.addEventListener('input', e => {
        liveMutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.bg_mode = 'color'; sh.bg_color = e.target.value;
          delete sh.canvas_bg; delete sh.canvas_bg_color;
        });
      });
      cbgCol?.addEventListener('change', e => {
        S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.bg_mode = 'color'; sh.bg_color = e.target.value;
          delete sh.canvas_bg; delete sh.canvas_bg_color;
        }, 'edit', true);
      });

      const sv = document.getElementById('src-scrub-vid'), rng = document.getElementById('sh-scrub'), lbl = document.getElementById('sh-in-lbl');
      const assertMainUnlocked = () => {
        if (S.state.lockedLanes.has('main')) {
          S.showToast?.('Main track is locked');
          return false;
        }
        return true;
      };
      if (sv) sv.addEventListener('loadedmetadata', () => {
        if (rng) { rng.max = Math.max(1, sv.duration - (end - s.at)).toFixed(1); rng.value = s.in || 0; }
        try { sv.currentTime = isVid ? (s.in || 0) : S.voToRaw(s.at); } catch {}
      });
      rng?.addEventListener('input', e => {
        const v = Number(e.target.value);
        if (lbl) lbl.textContent = v.toFixed(1) + 's';
        const inInput = document.getElementById('sh-trim-in');
        if (inInput) inInput.value = round3(Math.max(0, v)).toFixed(3);
        if (sv) try { sv.currentTime = v; } catch {}
      });
      rng?.addEventListener('change', e => {
        if (!assertMainUnlocked()) { renderInspector(); return; }
        S.mutate(p => { const sh = getShot(p); if (sh) sh.in = round3(Math.max(0, Number(e.target.value))); }, 'edit');
      });

      const applyShotAt = rawVal => {
        if (!assertMainUnlocked()) return;
        if (String(rawVal ?? '').trim() === '') { renderInspector(); return; }
        const parsed = Number(rawVal);
        if (!Number.isFinite(parsed)) { renderInspector(); return; }
        S.mutate(p => {
          const i = p.shots.findIndex(x => x.id === s.id);
          if (i <= 0) return;
          const prevAt = p.shots[i - 1].at || 0;
          const curEnd = i + 1 < p.shots.length ? p.shots[i + 1].at : S.totalDuration();
          const minAt = Math.max(0, prevAt + 0.2);
          const maxAt = Math.max(minAt, curEnd - 0.2);
          p.shots[i].at = round3(clamp(parsed, minAt, maxAt));
        }, 'edit', true);
      };

      const applyShotIn = rawVal => {
        if (!assertMainUnlocked() || !isVid) return;
        if (String(rawVal ?? '').trim() === '') { renderInspector(); return; }
        const parsed = Number(rawVal);
        if (!Number.isFinite(parsed)) { renderInspector(); return; }
        const srcMax = (sv && Number.isFinite(sv.duration) && sv.duration > 0)
          ? Math.max(0, sv.duration - 0.2)
          : Infinity;
        const nextIn = round3(clamp(parsed, 0, srcMax));
        if (lbl) lbl.textContent = nextIn.toFixed(1) + 's';
        if (rng) rng.value = nextIn;
        if (sv) try { sv.currentTime = nextIn; } catch {}
        S.mutate(p => {
          const sh = getShot(p);
          if (sh) sh.in = nextIn;
        }, 'edit', true);
      };

      const applyShotDur = rawVal => {
        if (!assertMainUnlocked()) return;
        if (String(rawVal ?? '').trim() === '') { renderInspector(); return; }
        const parsed = Number(rawVal);
        if (!Number.isFinite(parsed)) { renderInspector(); return; }
        S.mutate(p => {
          const i = p.shots.findIndex(x => x.id === s.id);
          if (i < 0 || i + 1 >= p.shots.length) return;
          const sh = p.shots[i];
          const nextSh = p.shots[i + 1];
          const nextEnd = i + 2 < p.shots.length ? p.shots[i + 2].at : S.totalDuration();
          const maxDur = Math.max(0.2, nextEnd - (sh.at || 0) - 0.2);
          const newDur = clamp(parsed, 0.2, maxDur);
          nextSh.at = round3((sh.at || 0) + newDur);
        }, 'edit', true);
      };

      document.getElementById('sh-trim-at')?.addEventListener('change', e => applyShotAt(e.target.value));
      document.getElementById('sh-trim-in')?.addEventListener('change', e => applyShotIn(e.target.value));
      document.getElementById('sh-trim-dur')?.addEventListener('change', e => applyShotDur(e.target.value));

      const nudgeIn = delta => {
        const live = S.state.project?.shots?.find(x => x.id === s.id);
        if (!live) return;
        applyShotIn((live.in || 0) + delta);
      };
      const nudgeCut = delta => {
        const shots = S.state.project?.shots || [];
        const i = shots.findIndex(x => x.id === s.id);
        if (i < 0 || i + 1 >= shots.length) return;
        applyShotDur((shots[i + 1].at - (shots[i].at || 0)) + delta);
      };

      document.getElementById('btn-in-m1f')?.addEventListener('click', () => nudgeIn(-FRAME_STEP));
      document.getElementById('btn-in-p1f')?.addEventListener('click', () => nudgeIn(FRAME_STEP));
      document.getElementById('btn-cut-m1f')?.addEventListener('click', () => nudgeCut(-FRAME_STEP));
      document.getElementById('btn-cut-p1f')?.addEventListener('click', () => nudgeCut(FRAME_STEP));

      document.getElementById('btn-jump-shot')?.addEventListener('click', () => window.PreviewEngine.seek(s.at));
      document.getElementById('btn-split-shot')?.addEventListener('click', () => window.AppActions.splitAtPlayhead());
      document.getElementById('btn-freeze-shot')?.addEventListener('click', async () => {
        if (typeof window.AppActions?.freezeFrameAtPlayhead === 'function') {
          window.AppActions.freezeFrameAtPlayhead();
          return;
        }
        if (freezingFrame) return;
        freezingFrame = true;
        renderInspector();
        try {
          const res = await fetch('/api/freeze_frame', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              project_id: proj.id,
              kind: s.kind || '',
              src: s.src || (s.kind === 'cam' ? proj.meta?.raw_cam : '') || '',
              time_s: s.kind === 'cam'
                ? S.round2(S.voToRaw ? S.voToRaw(S.state.playhead || s.at) : (S.state.playhead || s.at))
                : S.round2((s.in || 0) + Math.max(0, (S.state.playhead || s.at) - s.at) * (s.speed ?? 1)),
            }),
          });
          const j = await res.json().catch(() => ({}));
          if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
          if (j.project && typeof S.loadProject === 'function') {
            await S.loadProject(false);
          } else if (j.src) {
            S.mutate(p => {
              const idxCur = p.shots.findIndex(x => x.id === s.id);
              const at = S.round2(clamp(S.state.playhead || s.at, s.at, end));
              const freezeShot = {
                id: 'sh_fz_' + Date.now(),
                kind: 'photo',
                src: j.src,
                at,
                in: 0,
              };
              if (idxCur >= 0) p.shots.splice(idxCur + 1, 0, freezeShot);
              else p.shots.push(freezeShot);
              p.shots.sort((a, b) => a.at - b.at);
            }, 'edit');
          }
          S.showToast?.('Inserted freeze frame');
        } catch (err) {
          S.showToast?.(`Freeze frame failed: ${err.message || err}`);
        } finally {
          freezingFrame = false;
          renderInspector();
        }
      });
      document.getElementById('btn-rev-shot')?.addEventListener('click', () => {
        S.mutate(p => { const sh = getShot(p); if (sh) sh.reversed = !sh.reversed; }, 'edit');
      });
      document.getElementById('btn-dis-shot')?.addEventListener('click', () => S.mutate(p => { const sh = getShot(p); if (sh) sh.disabled = !sh.disabled; }, 'edit'));
      document.getElementById('btn-del-shot')?.addEventListener('click', () => window.AppActions.deleteSelected(false));
      document.getElementById('btn-rdel-shot')?.addEventListener('click', () => window.AppActions.deleteSelected(true));
    }

    if (tab === 'bg') {
      const ensureChroma = p => {
        const sh = getShot(p); if (!sh) return null;
        if (!sh.chroma_key) {
          sh.chroma_key = sh.chroma ? { ...sh.chroma } : { color: '#00ff00', similarity: 0.35, blend: 0.15, despill: false };
          delete sh.chroma;
        }
        return sh.chroma_key;
      };

      document.getElementById('btn-bg-remove')?.addEventListener('click', async () => {
        if (bgRemovingIds.has(s.id)) return;
        const srcPath = s.src || (s.kind === 'cam' ? proj.meta?.raw_cam : '') || '';
        if (!srcPath) { S.showToast?.('No source media found for cutout'); return; }
        bgRemovingIds.add(s.id);
        renderInspector();
        try {
          const res = await fetch('/api/bg_remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              project_id: proj.id,
              src: srcPath,
              in_s: s.in || 0,
              dur_s: +Math.max(0.1, end - s.at).toFixed(2),
              is_photo: isPhoto,
            }),
          });
          const j = await res.json().catch(() => ({}));
          if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
          const cutoutSrc = j.cutout_src || j.src || j.path;
          if (!cutoutSrc) throw new Error('Server returned no cutout path');
          S.mutate(p => {
            const sh = getShot(p);
            if (sh) sh.cutout_src = cutoutSrc;
          }, 'edit');
          S.showToast?.('Background removed');
        } catch (err) {
          S.showToast?.(`BG removal failed: ${err.message || err}`);
        } finally {
          bgRemovingIds.delete(s.id);
          renderInspector();
        }
      });

      document.getElementById('btn-bg-clear')?.addEventListener('click', () => {
        S.mutate(p => { const sh = getShot(p); if (sh) delete sh.cutout_src; }, 'edit');
        S.showToast?.('Cutout cleared');
      });

      document.getElementById('ck-en')?.addEventListener('change', e => S.mutate(p => { const c = ensureChroma(p); if (c) c.enabled = e.target.checked; }, 'edit'));
      const ckCol = document.getElementById('ck-col');
      ckCol?.addEventListener('input', e => {
        if (e.target.nextElementSibling) e.target.nextElementSibling.textContent = e.target.value;
        liveMutate(p => { const c = ensureChroma(p); if (c) c.color = e.target.value; });
      });
      ckCol?.addEventListener('change', e => S.mutate(p => { const c = ensureChroma(p); if (c) c.color = e.target.value; }, 'edit', true));
      bindLiveRange('ck-sim', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const c = ensureChroma(p); if (c) c.similarity = +(v / 100).toFixed(2); });
      bindLiveRange('ck-bld', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const c = ensureChroma(p); if (c) c.blend = +(v / 100).toFixed(2); });
      document.getElementById('ck-despill')?.addEventListener('change', e => S.mutate(p => { const c = ensureChroma(p); if (c) c.despill = e.target.checked; }, 'edit'));
    }

    if (tab === 'mask') {
      const ensureMask = p => { const sh = getShot(p); if (!sh) return null; if (!sh.mask) sh.mask = {}; return sh.mask; };
      inspEl.querySelectorAll('[data-mask]').forEach(btn => {
        btn.addEventListener('click', () => S.mutate(p => { const m = ensureMask(p); if (m) m.shape = btn.dataset.mask; }, 'edit'));
      });
      bindLiveRange('mk-size', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const m = ensureMask(p); if (m) m.size = v; });
      bindLiveRange('mk-feath', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const m = ensureMask(p); if (m) m.feather = v; });
      document.getElementById('mk-inv')?.addEventListener('change', e => S.mutate(p => { const m = ensureMask(p); if (m) m.invert = e.target.checked; }, 'edit'));
      document.getElementById('btn-open-bg-tab')?.addEventListener('click', () => {
        lastTabByType.shot = 'bg';
        renderInspector();
      });
    }

    if (tab === 'adjust') {
      const ensureAdj = p => { const sh = getShot(p); if (!sh) return null; if (!sh.adjust) sh.adjust = {}; return sh.adjust; };
      inspEl.querySelectorAll('[data-preset]').forEach(btn => {
        btn.addEventListener('click', () => {
          const pk = btn.dataset.preset;
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh.filter_preset = pk;
            sh.adjust = getFilterPresetAdjust(pk);
          }, 'edit');
        });
      });
      document.getElementById('btn-adj-reset')?.addEventListener('click', () => {
        S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.filter_preset = 'none';
          sh.adjust = getFilterPresetAdjust('none');
        }, 'edit');
        S.showToast('Reset color adjustments');
      });
      for (const sp of ADJUST_SPECS) {
        bindLiveRange(`adj-${sp.key}`,
          (v, el) => { el.nextElementSibling.textContent = `${v}${sp.unit}`; },
          (p, v) => { const a = ensureAdj(p); if (a) a[sp.key] = v; }
        );
      }
      inspEl.querySelectorAll('[data-fx]').forEach(btn => {
        btn.addEventListener('click', () => S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.effect_preset = btn.dataset.fx;
          delete sh.effect;
        }, 'edit'));
      });
      const wheelsHost = document.getElementById('pui-cw-lut-host');
      if (wheelsHost && window.ProUI?.renderColorWheelsAndLut) {
        window.ProUI.renderColorWheelsAndLut(wheelsHost, s, () => {
          window.PreviewEngine?.syncFrame?.(true, false);
        });
      }
    }

    if (tab === 'speed') {
      const hdrEl = document.getElementById('sh-spd-hdr');
      const spdRng = document.getElementById('sh-spd');
      wireSpeedCurve(document.getElementById('sh-curve-svg'), s, getShot, avg => {
        if (hdrEl) hdrEl.textContent = avg.toFixed(2) + '×';
        if (spdRng) {
          spdRng.value = avg;
          if (spdRng.nextElementSibling) spdRng.nextElementSibling.textContent = avg.toFixed(2) + '×';
        }
      });

      document.getElementById('btn-curve-reset')?.addEventListener('click', () => {
        S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.speed_curve_pts = DEFAULT_CURVE_PTS.map(pt => ({ ...pt }));
          sh.speed = 1.0;
          sh.speed_curve = '1';
        }, 'edit');
        S.showToast?.('Reset speed curve');
      });

      bindLiveRange('sh-spd',
        (v, el) => {
          el.nextElementSibling.textContent = v.toFixed(2) + '×';
          if (hdrEl) hdrEl.textContent = v.toFixed(2) + '×';
        },
        (p, v) => {
          const sh = getShot(p); if (!sh) return;
          sh.speed = v;
          sh.speed_curve_pts = DEFAULT_CURVE_PTS.map(pt => ({ x: pt.x, y: +v.toFixed(2) }));
          delete sh.speed_curve;
        }
      );

      inspEl.querySelectorAll('[data-curve]').forEach(btn => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.curve, cfg = CURVE_PRESETS[k];
          if (!cfg) return;
          const pts = cfg.pts.map(pt => ({ ...pt }));
          const avg = avgCurveSpeed(pts);
          S.mutate(p => {
            const sh = getShot(p); if (!sh) return;
            sh.speed_curve_pts = pts;
            sh.speed = avg;
            sh.speed_curve = k;
            sh.fade_in_s = cfg.fade_in_s;
            sh.fade_out_s = cfg.fade_out_s;
          }, 'edit');
          S.showToast(`Applied ${cfg.label} curve (${avg.toFixed(2)}× avg)`);
        });
      });

      document.getElementById('sh-optflow')?.addEventListener('change', e => {
        S.mutate(p => { const sh = getShot(p); if (sh) sh.optical_flow = e.target.checked; }, 'edit');
      });

      document.getElementById('sh-tr')?.addEventListener('change', e => S.mutate(p => { const sh = getShot(p); if (sh) sh.transition = e.target.value; }, 'edit'));
      bindLiveRange('sh-tr-dur', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.transition_dur = +v.toFixed(2); });
      bindLiveRange('sh-fi', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.fade_in_s = v; });
      bindLiveRange('sh-fo', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.fade_out_s = v; });
      document.getElementById('sh-fade-curve')?.addEventListener('change', e => {
        S.mutate(p => { const sh = getShot(p); if (sh) sh.fade_curve = e.target.value; }, 'edit');
      });
    }

    if (tab === 'anim') {
      inspEl.querySelectorAll('[data-anim-in]').forEach(btn => {
        btn.addEventListener('click', () => S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.anim_in = btn.dataset.animIn;
          if (sh.anim_in_dur === undefined) sh.anim_in_dur = 0.4;
          delete sh.anim;
        }, 'edit'));
      });
      inspEl.querySelectorAll('[data-anim-out]').forEach(btn => {
        btn.addEventListener('click', () => S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.anim_out = btn.dataset.animOut;
          if (sh.anim_out_dur === undefined) sh.anim_out_dur = 0.4;
          delete sh.anim;
        }, 'edit'));
      });
      inspEl.querySelectorAll('[data-anim-loop]').forEach(btn => {
        btn.addEventListener('click', () => S.mutate(p => {
          const sh = getShot(p); if (!sh) return;
          sh.anim_loop = btn.dataset.animLoop;
          delete sh.anim;
        }, 'edit'));
      });
      bindLiveRange('an-in-dur', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.anim_in_dur = v; });
      bindLiveRange('an-out-dur', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.anim_out_dur = v; });
    }

    if (tab === 'audio') {
      document.getElementById('sh-bed')?.addEventListener('change', e => S.mutate(p => { const sh = getShot(p); if (sh) sh.audio_bed = e.target.checked; }, 'edit'));
      bindLiveRange('sh-vol',
        (v, el) => { el.nextElementSibling.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}dB`; },
        (p, v) => { const sh = getShot(p); if (sh) sh.gain_db = v; }
      );
      bindLiveRange('sh-afi', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.fade_in_s = v; });
      bindLiveRange('sh-afo', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { const sh = getShot(p); if (sh) sh.fade_out_s = v; });

      bindLiveRange('sh-nr',
        (v, el) => { el.nextElementSibling.textContent = `${v}%`; },
        (p, v) => { const sh = getShot(p); if (sh) sh.noise_reduce = Math.round(v); }
      );
      document.getElementById('sh-viso')?.addEventListener('change', e => S.mutate(p => { const sh = getShot(p); if (sh) sh.voice_isolate = e.target.checked; }, 'edit'));
      bindLiveRange('sh-pitch',
        (v, el) => { el.nextElementSibling.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)} st`; },
        (p, v) => { const sh = getShot(p); if (sh) sh.pitch_st = +v.toFixed(1); }
      );

      document.getElementById('btn-detect-beats')?.addEventListener('click', async () => {
        if (detectingBeats) return;
        const srcPath = s.src || (s.kind === 'cam' ? proj.meta?.raw_cam : '') || '';
        detectingBeats = true;
        renderInspector();
        try {
          const res = await fetch('/api/audio/detect_beats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ project_id: proj.id, src: srcPath }),
          });
          const j = await res.json().catch(() => ({}));
          if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
          const markers = Array.isArray(j.beats) ? j.beats : (Array.isArray(j.beat_markers) ? j.beat_markers : []);
          S.mutate(p => { p.beat_markers = markers; }, 'edit');
          S.showToast?.(`Detected ${markers.length} beat${markers.length === 1 ? '' : 's'}`);
        } catch (err) {
          S.showToast?.(`Beat detection failed: ${err.message || err}`);
        } finally {
          detectingBeats = false;
          renderInspector();
        }
      });

      document.getElementById('btn-clear-beats')?.addEventListener('click', () => {
        S.mutate(p => { p.beat_markers = []; }, 'edit');
        S.showToast?.('Cleared beat markers');
      });

      document.getElementById('btn-open-mixer')?.addEventListener('click', () => {
        document.querySelector('[data-right-tab="mixer"]')?.click();
      });
    }
  }

  // ---------- TEXT CapCut-Parity Inspector ----------
  function renderTextInspector(tx) {
    const font = tx.font_family || tx.font || 'Inter';
    const size = tx.size || 46;
    const bold = !!tx.bold;
    const italic = !!tx.italic;
    const upper = !!tx.uppercase;
    const color = tx.color || '#f6f4ee';
    const bgCol = (tx.bg_color && tx.bg_color.startsWith('#')) ? tx.bg_color : '#000000';
    const bgOp = tx.bg_opacity !== undefined ? (tx.bg_opacity <= 1 ? Math.round(tx.bg_opacity * 100) : Math.round(tx.bg_opacity)) : 52;
    const stCol = tx.stroke_color || '#000000';
    const stW = tx.stroke_width ?? 0;
    const shadow = tx.shadow !== false;
    const tracking = tx.letter_spacing ?? 0;
    const align = tx.text_align || tx.align || 'center';
    const animIn = tx.anim_in || 'none';
    const animOut = tx.anim_out || 'none';
    const karaokeOn = !!tx.karaoke;
    const karaokeCol = (tx.karaoke_color && tx.karaoke_color.startsWith('#')) ? tx.karaoke_color : '#00c1cd';
    const karaokeStyle = tx.karaoke_style || 'highlight';
    const posX = Math.round(((tx.x_pct ?? 0.5)) * 100);
    const posY = Math.round(((tx.y_pct ?? 0.85)) * 100);
    const scalePct = Math.round(((tx.scale ?? 1)) * 100);
    const rotDeg = Math.round(tx.rotate_deg ?? tx.rotate ?? 0);
    const opPct = Math.round(((tx.opacity ?? 1)) * 100);

    const karaokeHtml = `
      <label class="cap-switch-row">
        <span>Word-by-word Karaoke</span>
        <input id="tx-kar-on" type="checkbox" class="cap-switch" ${karaokeOn ? 'checked' : ''}>
      </label>
      <div class="cap-row">
        <span class="cap-lbl">Highlight</span>
        <input id="tx-kar-col" class="cap-swatch wide" type="color" value="${esc(karaokeCol)}">
        <span class="cap-val cap-mono">${esc(karaokeCol)}</span>
      </div>
      <div class="cap-row">
        <span class="cap-lbl">Style</span>
        <select id="tx-kar-style" class="clean-sel cap-sel">
          <option value="reveal" ${karaokeStyle === 'reveal' ? 'selected' : ''}>Word Reveal</option>
          <option value="highlight" ${karaokeStyle === 'highlight' ? 'selected' : ''}>Highlight</option>
          <option value="pop" ${karaokeStyle === 'pop' ? 'selected' : ''}>Pop</option>
        </select>
      </div>`;

    const txTransformHtml = `
      <div class="cap-row-xy">
        <span class="cap-lbl">Position</span>
        <div class="cap-xy-pair">
          <label class="cap-axis"><span>X</span><input id="tx-px" class="cap-num" type="number" min="0" max="100" step="1" value="${posX}"></label>
          <label class="cap-axis"><span>Y</span><input id="tx-py" class="cap-num" type="number" min="0" max="100" step="1" value="${posY}"></label>
        </div>
      </div>
      <div class="cap-row">
        <span class="cap-lbl">Scale</span>
        <input id="tx-scale" class="cap-rng" type="range" min="25" max="300" step="1" value="${scalePct}">
        <span class="val cap-val">${scalePct}%</span>
      </div>
      <div class="cap-row">
        <span class="cap-lbl">Rotate</span>
        <input id="tx-rot" class="cap-rng" type="range" min="-180" max="180" step="1" value="${rotDeg}">
        <span class="val cap-val">${rotDeg}°</span>
      </div>
      <div class="cap-row">
        <span class="cap-lbl">Opacity</span>
        <input id="tx-op" class="cap-rng" type="range" min="0" max="100" step="1" value="${opPct}">
        <span class="val cap-val">${opPct}%</span>
      </div>`;

    inspEl.innerHTML = `
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Text Content</span><span class="cap-tc">${(tx.end - tx.start).toFixed(1)}s</span></div>
        <textarea id="tx-txt" class="note-box cap-tx-box" placeholder="Overlay text…">${esc(tx.text || '')}</textarea>
      </div>
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Typography</span></div>
        <div class="cap-row">
          <span class="cap-lbl">Font</span>
          <select id="tx-font" class="clean-sel cap-sel">
            ${[
              ["'Montserrat', 'Arial Black', sans-serif", 'Montserrat'],
              ['Inter', 'Inter'],
              ['Fraunces', 'Fraunces'],
              ['IBM Plex Mono', 'IBM Plex Mono'],
              ['Georgia', 'Georgia'],
              ['Impact', 'Impact'],
            ].map(([val, lbl]) => {
              const selF = font.toLowerCase().includes(lbl.toLowerCase());
              return `<option value="${esc(val)}" ${selF ? 'selected' : ''}>${lbl}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Size</span>
          <input id="tx-sz" class="cap-rng" type="range" min="14" max="200" step="1" value="${size}">
          <input id="tx-sz-num" class="cap-num" type="number" min="14" max="220" step="1" value="${size}" style="width:54px">
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Style</span>
          <div class="cap-style-pills">
            <button type="button" class="cap-pill-sq ${bold ? 'active' : ''}" id="tx-bold" title="Bold"><strong>B</strong></button>
            <button type="button" class="cap-pill-sq ${italic ? 'active' : ''}" id="tx-ital" title="Italic"><em>I</em></button>
            <button type="button" class="cap-pill-sq ${upper ? 'active' : ''}" id="tx-upper" title="Uppercase">AA</button>
          </div>
          <div class="cap-style-pills" style="margin-left:auto">
            ${[['left', 'L'], ['center', 'C'], ['right', 'R']].map(([k, lbl]) =>
              `<button type="button" class="cap-pill-sq ${align === k ? 'active' : ''}" data-tx-align="${k}" title="Align ${k}">${lbl}</button>`
            ).join('')}
          </div>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Spacing</span>
          <input id="tx-trk" class="cap-rng" type="range" min="-2" max="20" step="0.5" value="${tracking}">
          <span class="val cap-val">${tracking.toFixed(1)}</span>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Color</span>
          <input id="tx-col" class="cap-swatch wide" type="color" value="${esc(color)}">
          <span class="cap-val cap-mono">${esc(color)}</span>
        </div>
      </div>
      ${secHtml('tx_transform', 'Transform', txTransformHtml, `<button type="button" class="cap-ico-btn" id="btn-tx-tf-reset" title="Reset Transform">↺</button>`)}
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Background &amp; Stroke</span></div>
        <div class="cap-row">
          <span class="cap-lbl">BG Box</span>
          <input id="tx-bg-col" class="cap-swatch" type="color" value="${esc(bgCol)}">
          <input id="tx-bg-op" class="cap-rng" type="range" min="0" max="100" step="1" value="${bgOp}">
          <span class="val cap-val">${bgOp}%</span>
        </div>
        <div class="cap-row">
          <span class="cap-lbl">Stroke</span>
          <input id="tx-st-col" class="cap-swatch" type="color" value="${esc(stCol)}">
          <input id="tx-st-w" class="cap-rng" type="range" min="0" max="12" step="0.5" value="${stW}">
          <span class="val cap-val">${stW.toFixed(1)}px</span>
        </div>
        <label class="cap-switch-row">
          <span>Drop shadow</span>
          <input id="tx-shadow" type="checkbox" class="cap-switch" ${shadow ? 'checked' : ''}>
        </label>
      </div>
      ${secHtml('karaoke_captions', 'Karaoke Captions', karaokeHtml)}
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Animation &amp; Timing</span></div>
        <div class="cap-grid-2">
          <label class="cap-mini-field"><span>In</span>
            <select id="tx-anin" class="clean-sel cap-sel">${TEXT_ANIMS.map(([k, l]) => `<option value="${k}" ${animIn === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          </label>
          <label class="cap-mini-field"><span>Out</span>
            <select id="tx-anout" class="clean-sel cap-sel">${TEXT_ANIMS.map(([k, l]) => `<option value="${k}" ${animOut === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          </label>
        </div>
        <div class="cap-grid-2">
          <label class="cap-mini-field"><span>Start (s)</span><input id="tx-s" class="cap-num full" type="number" step="0.1" value="${tx.start.toFixed(1)}"></label>
          <label class="cap-mini-field"><span>End (s)</span><input id="tx-e" class="cap-num full" type="number" step="0.1" value="${tx.end.toFixed(1)}"></label>
        </div>
        <div class="row-btns">
          <button type="button" class="btn-cyan-soft" id="btn-note-tx">AI Note</button>
          <button type="button" class="btn-danger" id="btn-del-tx">Delete Text</button>
        </div>
      </div>`;

    wireCollapsible(inspEl);
    const getTx = p => (p.texts || []).find(x => x.id === tx.id);
    const syncTextAndWords = (t, rawStr) => {
      t.text = rawStr;
      if (Array.isArray(t.words) && t.words.length) {
        const lines = String(rawStr || '').split('\n');
        const tokens = [];
        lines.forEach((ln, li) => {
          const ws = ln.trim().split(/\s+/).filter(Boolean);
          ws.forEach((w, wi) => tokens.push({ w, br: (wi === ws.length - 1 && li < lines.length - 1) }));
        });
        const oldWords = t.words;
        if (tokens.length === oldWords.length) {
          // Same word count: preserve exact millisecond VO sync timestamps!
          t.words = tokens.map((tk, i) => ({
            ...oldWords[i],
            w: tk.w,
            ...(tk.br ? { br: true } : { br: undefined }),
          }));
        } else if (tokens.length > 0) {
          const s0 = Number(t.start || 0), e0 = Math.max(s0 + 0.1, Number(t.end || s0 + 2));
          const step = (e0 - s0) / tokens.length;
          t.words = tokens.map((tk, i) => ({
            w: tk.w,
            s: +(s0 + i * step).toFixed(3),
            e: +(s0 + (i + 1) * step).toFixed(3),
            ...(tk.br ? { br: true } : {}),
          }));
        } else {
          t.words = [];
        }
      }
    };
    const txtEl = document.getElementById('tx-txt');
    txtEl?.addEventListener('input', e => liveMutate(p => { const t = getTx(p); if (t) syncTextAndWords(t, e.target.value); }));
    txtEl?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) syncTextAndWords(t, e.target.value); }, 'edit', true));
    document.getElementById('tx-font')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) { t.font_family = e.target.value; t.font = e.target.value; } }, 'edit'));
    const szNumEl = document.getElementById('tx-sz-num');
    const szRngEl = document.getElementById('tx-sz');
    bindLiveRange('tx-sz', (v) => { if (szNumEl) szNumEl.value = v; }, (p, v) => { const t = getTx(p); if (t) t.size = v; });
    szNumEl?.addEventListener('input', e => {
      const v = clamp(Number(e.target.value) || 46, 14, 220);
      if (szRngEl) szRngEl.value = Math.min(200, v);
      liveMutate(p => { const t = getTx(p); if (t) t.size = v; });
    });
    szNumEl?.addEventListener('change', e => {
      const v = clamp(Number(e.target.value) || 46, 14, 220);
      e.target.value = v;
      if (szRngEl) szRngEl.value = Math.min(200, v);
      S.mutate(p => { const t = getTx(p); if (t) t.size = v; }, 'edit', true);
    });
    document.getElementById('tx-bold')?.addEventListener('click', () => S.mutate(p => { const t = getTx(p); if (t) t.bold = !t.bold; }, 'edit'));
    document.getElementById('tx-ital')?.addEventListener('click', () => S.mutate(p => { const t = getTx(p); if (t) t.italic = !t.italic; }, 'edit'));
    document.getElementById('tx-upper')?.addEventListener('click', () => S.mutate(p => { const t = getTx(p); if (t) t.uppercase = !t.uppercase; }, 'edit'));
    inspEl.querySelectorAll('[data-tx-align]').forEach(btn => {
      btn.addEventListener('click', () => S.mutate(p => { const t = getTx(p); if (t) { t.text_align = btn.dataset.txAlign; t.align = btn.dataset.txAlign; } }, 'edit'));
    });
    bindLiveRange('tx-trk', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1); }, (p, v) => { const t = getTx(p); if (t) t.letter_spacing = v; });

    // Text Transform bindings
    const wireTxPct = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', e => {
        if (e.target.value === '') return;
        const v = clamp(Number(e.target.value), 0, 100);
        if (Number.isFinite(v)) liveMutate(p => { const t = getTx(p); if (t) t[key] = +(v / 100).toFixed(3); });
      });
      el.addEventListener('change', e => {
        const v = clamp(Number(e.target.value) || 0, 0, 100);
        el.value = Math.round(v);
        S.mutate(p => { const t = getTx(p); if (t) t[key] = +(v / 100).toFixed(3); }, 'edit', true);
      });
    };
    wireTxPct('tx-px', 'x_pct');
    wireTxPct('tx-py', 'y_pct');
    bindLiveRange('tx-scale', (v, el) => { el.nextElementSibling.textContent = `${v}%`; }, (p, v) => { const t = getTx(p); if (t) t.scale = +(v / 100).toFixed(2); });
    bindLiveRange('tx-rot', (v, el) => { el.nextElementSibling.textContent = `${v}°`; }, (p, v) => { const t = getTx(p); if (t) { t.rotate_deg = Math.round(v); delete t.rotate; } });
    bindLiveRange('tx-op', (v, el) => { el.nextElementSibling.textContent = `${v}%`; }, (p, v) => { const t = getTx(p); if (t) t.opacity = +(v / 100).toFixed(2); });
    document.getElementById('btn-tx-tf-reset')?.addEventListener('click', () => {
      S.mutate(p => {
        const t = getTx(p); if (!t) return;
        t.x_pct = 0.5; t.y_pct = 0.85; t.scale = 1; t.rotate_deg = 0; t.opacity = 1;
        delete t.rotate;
      }, 'edit');
      S.showToast('Reset text transform');
    });

    const bindCol = (id, key, showHex = false) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', e => {
        if (showHex && e.target.nextElementSibling) e.target.nextElementSibling.textContent = e.target.value;
        liveMutate(p => { const t = getTx(p); if (t) t[key] = e.target.value; });
      });
      el.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t[key] = e.target.value; }, 'edit', true));
    };
    bindCol('tx-col', 'color', true);
    bindCol('tx-bg-col', 'bg_color');
    bindCol('tx-st-col', 'stroke_color');
    bindCol('tx-kar-col', 'karaoke_color', true);
    document.getElementById('tx-kar-on')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t.karaoke = e.target.checked; }, 'edit'));
    document.getElementById('tx-kar-style')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t.karaoke_style = e.target.value; }, 'edit'));
    bindLiveRange('tx-bg-op', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const t = getTx(p); if (t) t.bg_opacity = +(v / 100).toFixed(2); });
    bindLiveRange('tx-st-w', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1) + 'px'; }, (p, v) => { const t = getTx(p); if (t) t.stroke_width = v; });
    document.getElementById('tx-shadow')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t.shadow = e.target.checked; }, 'edit'));
    document.getElementById('tx-anin')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t.anim_in = e.target.value; }, 'edit'));
    document.getElementById('tx-anout')?.addEventListener('change', e => S.mutate(p => { const t = getTx(p); if (t) t.anim_out = e.target.value; }, 'edit'));
    const bindSafe = (id, min, apply) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', e => {
        const raw = String(e.target.value ?? '').trim(), n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) { e.target.value = e.target.defaultValue; return; }
        const v = S.round2(Math.max(min, n)); e.target.defaultValue = String(v); e.target.value = String(v);
        S.mutate(p => { const t = getTx(p); if (t) apply(t, v); }, 'edit');
      });
    };
    bindSafe('tx-s', 0, (t, v) => { t.start = v; });
    bindSafe('tx-e', 0.2, (t, v) => { t.end = v; });
    document.getElementById('btn-note-tx')?.addEventListener('click', () => window.AppActions.addMarkerAtPlayhead());
    document.getElementById('btn-del-tx')?.addEventListener('click', () => {
      S.mutate(p => {
        p.texts = (p.texts || []).filter(x => x.id !== tx.id);
        cleanupAfterDelete(p, 'text', tx.id, tx.lane || 'ov_text');
      }, 'edit');
      S.clearSelection();
    });
  }

  // ---------- PiP Webcam Overlay Inspector ----------
  function renderPipInspector(proj, pip) {
    const ps = proj.pip_style || { x_pct: 0.749, y_pct: 0.031, w_pct: 0.233, h_pct: 0.233, border_px: 0, border_color: '#f6f4ee', radius: 0 };
    const effW = (pip.w_pct !== undefined && pip.w_pct !== null && Number.isFinite(Number(pip.w_pct))) ? Number(pip.w_pct) : Number(ps.w_pct || 0.233);
    const effH = (pip.h_pct !== undefined && pip.h_pct !== null && Number.isFinite(Number(pip.h_pct))) ? Number(pip.h_pct) : Number(ps.h_pct || effW);
    const aspect = effH / Math.max(0.01, effW);
    const scalePct = Math.round(effW * 100);
    const opacityPct = Math.round((pip.opacity ?? 1) * 100);
    const borderPx = pip.border_px ?? ps.border_px ?? 0;
    const radiusPx = pip.radius ?? ps.radius ?? 0;
    const flipH = !!pip.flip_h;
    const mask = pip.mask || 'none';

    inspEl.innerHTML = `
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">${esc(pip.note || 'Overlay Clip')}</span><span class="cap-tc">${(pip.vo_e - pip.vo_s).toFixed(1)}s</span></div>
        <div class="cap-grid-2">
          <label class="cap-mini-field"><span>Start (s)</span><input id="pp-s" class="cap-num full" type="number" step="0.1" value="${pip.vo_s.toFixed(2)}"></label>
          <label class="cap-mini-field"><span>End (s)</span><input id="pp-e" class="cap-num full" type="number" step="0.1" value="${pip.vo_e.toFixed(2)}"></label>
        </div>
        <button type="button" class="btn-soft" id="btn-snap-pip">Snap to Cuts</button>
      </div>
      <div class="cap-sec">
        <div class="cap-hdr"><span class="cap-hdr-lbl">Appearance (This Clip)</span></div>
        <div class="cap-row"><span class="cap-lbl">Scale</span><input id="pp-sc" class="cap-rng" type="range" min="10" max="60" step="1" value="${scalePct}"><span class="val cap-val">${scalePct}%</span></div>
        <div class="cap-row"><span class="cap-lbl">Opacity</span><input id="pp-op" class="cap-rng" type="range" min="0" max="100" step="1" value="${opacityPct}"><span class="val cap-val">${opacityPct}%</span></div>
        <div class="cap-row"><span class="cap-lbl">Border</span><input id="pp-bdr" class="cap-rng" type="range" min="0" max="12" step="1" value="${borderPx}"><span class="val cap-val">${borderPx}px</span></div>
        <div class="cap-row"><span class="cap-lbl">Radius</span><input id="pp-rad" class="cap-rng" type="range" min="0" max="100" step="1" value="${radiusPx}"><span class="val cap-val">${radiusPx}px</span></div>
        <label class="cap-switch-row">
          <span>Flip Horizontal</span>
          <input id="pp-fliph" type="checkbox" class="cap-switch" ${flipH ? 'checked' : ''}>
        </label>
        <div class="cap-hdr" style="margin-top:4px"><span class="cap-hdr-lbl">Position</span></div>
        <div class="cap-grid-3">
          <button type="button" class="cap-chip" data-pp-pos="tl">Top Left</button>
          <button type="button" class="cap-chip" data-pp-pos="tr">Top Right</button>
          <button type="button" class="cap-chip" data-pp-pos="center">Center</button>
          <button type="button" class="cap-chip" data-pp-pos="bl">Bot Left</button>
          <button type="button" class="cap-chip" data-pp-pos="br">Bot Right</button>
          <button type="button" class="cap-chip" id="btn-pp-reset">Reset</button>
        </div>
        <div class="cap-hdr" style="margin-top:4px"><span class="cap-hdr-lbl">Mask</span></div>
        <div class="cap-grid-3">
          ${[['none', 'None'], ['circle', 'Circle'], ['rounded', 'Rounded']].map(([k, lbl]) =>
            `<button type="button" class="cap-chip ${mask === k ? 'active' : ''}" data-pp-mask="${k}">${lbl}</button>`
          ).join('')}
        </div>
      </div>
      <div class="cap-sec">
        <div class="row-btns">
          <button type="button" class="btn-cyan-soft" id="btn-note-pip">AI Note</button>
          <button type="button" class="btn-danger" id="btn-del-pip">Remove</button>
        </div>
      </div>`;

    const getPip = p => p.pip_windows.find(x => x.id === pip.id);
    const bindSafePip = (id, min, apply) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', e => {
        const raw = String(e.target.value ?? '').trim(), n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) { e.target.value = e.target.defaultValue; return; }
        const v = S.round2(Math.max(min, n)); e.target.defaultValue = String(v); e.target.value = String(v);
        S.mutate(p => { const x = getPip(p); if (x) apply(x, v); }, 'edit');
      });
    };
    bindSafePip('pp-s', 0, (x, v) => { x.vo_s = v; });
    bindSafePip('pp-e', 0.2, (x, v) => { x.vo_e = v; });
    document.getElementById('btn-snap-pip')?.addEventListener('click', () => {
      const bs = S.getShotBoundaries(), near = t => bs.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a, bs[0]);
      S.mutate(p => { const x = getPip(p); if (x) { x.vo_s = near(x.vo_s); x.vo_e = near(x.vo_e); } }, 'edit');
    });
    bindLiveRange('pp-sc', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => {
      const x = getPip(p); if (!x) return;
      const gPs = p.pip_style || ps;
      const nw = Math.max(0.10, Math.min(0.60, +(v / 100).toFixed(4)));
      const nh = Math.min(0.75, +(nw * aspect).toFixed(4));
      const cx = (x.x_pct !== undefined && x.x_pct !== null) ? Number(x.x_pct) : Number(gPs.x_pct ?? 0.749);
      const cy = (x.y_pct !== undefined && x.y_pct !== null) ? Number(x.y_pct) : Number(gPs.y_pct ?? 0.031);
      x.w_pct = nw;
      x.h_pct = nh;
      x.x_pct = Math.max(0, Math.min(+(1 - nw).toFixed(4), +cx.toFixed(4)));
      x.y_pct = Math.max(0, Math.min(+(1 - nh).toFixed(4), +cy.toFixed(4)));
      delete x.scale;
    }, 'pip_style');
    bindLiveRange('pp-op', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => { const x = getPip(p); if (x) x.opacity = +(v / 100).toFixed(2); }, 'pip_style');
    bindLiveRange('pp-bdr', (v, el) => { el.nextElementSibling.textContent = v + 'px'; }, (p, v) => { const x = getPip(p); if (x) x.border_px = v; }, 'pip_style');
    bindLiveRange('pp-rad', (v, el) => { el.nextElementSibling.textContent = v + 'px'; }, (p, v) => { const x = getPip(p); if (x) x.radius = v; }, 'pip_style');
    document.getElementById('pp-fliph')?.addEventListener('change', e => S.mutate(p => { const x = getPip(p); if (x) x.flip_h = e.target.checked; }, 'pip_style'));
    inspEl.querySelectorAll('[data-pp-pos]').forEach(btn => {
      btn.addEventListener('click', () => S.mutate(p => {
        const x = getPip(p); if (!x) return;
        const gPs = p.pip_style || ps;
        const w = (x.w_pct !== undefined && x.w_pct !== null) ? Number(x.w_pct) : Number(gPs.w_pct || 0.233);
        const h = (x.h_pct !== undefined && x.h_pct !== null) ? Number(x.h_pct) : Number(gPs.h_pct || w);
        const pos = btn.dataset.ppPos;
        if (pos === 'tl') { x.x_pct = 0.018; x.y_pct = 0.031; }
        else if (pos === 'tr') { x.x_pct = +(1 - w - 0.018).toFixed(4); x.y_pct = 0.031; }
        else if (pos === 'bl') { x.x_pct = 0.018; x.y_pct = +(1 - h - 0.035).toFixed(4); }
        else if (pos === 'br') { x.x_pct = +(1 - w - 0.018).toFixed(4); x.y_pct = +(1 - h - 0.035).toFixed(4); }
        else if (pos === 'center') { x.x_pct = +((1 - w) / 2).toFixed(4); x.y_pct = +((1 - h) / 2).toFixed(4); }
      }, 'pip_style'));
    });
    document.getElementById('btn-pp-reset')?.addEventListener('click', () => S.mutate(p => {
      const x = getPip(p); if (!x) return;
      delete x.x_pct; delete x.y_pct; delete x.w_pct; delete x.h_pct; delete x.scale;
    }, 'pip_style'));
    inspEl.querySelectorAll('[data-pp-mask]').forEach(btn => {
      btn.addEventListener('click', () => S.mutate(p => { const x = getPip(p); if (x) x.mask = btn.dataset.ppMask; }, 'pip_style'));
    });
    document.getElementById('btn-note-pip')?.addEventListener('click', () => window.AppActions.addMarkerAtPlayhead());
    document.getElementById('btn-del-pip')?.addEventListener('click', () => {
      S.mutate(p => {
        p.pip_windows = (p.pip_windows || []).filter(x => x.id !== pip.id);
        cleanupAfterDelete(p, 'pip', pip.id, pip.lane || 'ov_cam');
      }, 'edit');
      S.clearSelection();
    });
  }

  function renderInspector() {
    if (!S.state.project) return;
    const proj = S.state.project, sel = S.state.selected;
    const multi = (S.state.selectedItems || []).filter(x => x.type !== 'marker');
    const tabLbl = document.getElementById('right-tab-lbl');

    updateAiNotesBadge(proj);

    // MULTI-CLIP AI SELECTOR VIEW
    if (multi.length >= 2 && sel?.type !== 'marker') {
      if (tabLbl) tabLbl.textContent = `${multi.length} Clips`;
      const targets = S.buildTargetsFromSelection();
      const firstT = targets.length ? Math.min(...targets.map(x => x.start)) : S.state.playhead;
      const lastT = targets.length ? Math.max(...targets.map(x => x.end)) : firstT;
      inspEl.innerHTML = `
        <div class="sec">
          <div class="sec-title"><span>${multi.length} Clips Selected</span><span class="k">${(lastT - firstT).toFixed(1)}s span</span></div>
          <div class="multi-list">
            ${targets.map(tg => `<div class="multi-item"><span class="mi-type">${esc(tg.type)}</span><span class="mi-lbl" title="${esc(tg.label)}">${esc(tg.label)}</span><span class="mi-time">${S.fmtTcShort(tg.start)}</span></div>`).join('')}
          </div>
        </div>
        <div class="sec">
          <div class="sec-title">Note for AI</div>
          <textarea id="multi-note-txt" class="note-box" placeholder="Describe what to do with these exact clips…"></textarea>
          <div class="row-btns">
            <button class="btn-cyan-soft" id="btn-multi-save-note">Save AI Note</button>
            <button class="btn-soft" id="btn-multi-copy">Copy Context</button>
          </div>
        </div>
        <div class="sec">
          <div class="sec-title">Batch Actions</div>
          <div class="row-btns">
            <button class="btn-soft" id="btn-multi-group">Group (Alt+G)</button>
            <button class="btn-soft" id="btn-multi-disable">Disable (V)</button>
            <button class="btn-danger" id="btn-multi-del">Delete</button>
            <button class="btn-soft" id="btn-multi-clear">Clear</button>
          </div>
        </div>`;
      document.getElementById('btn-multi-save-note')?.addEventListener('click', () => {
        const note = document.getElementById('multi-note-txt').value.trim();
        if (!note) { S.showToast('Write a short note first'); return; }
        const id = 'mk_' + Date.now();
        S.mutate(p => { p.markers.push({ id, t: S.round2(firstT), note, targets, resolved: false }); }, 'edit');
        S.showToast(`Saved note on ${targets.length} clips`);
      });
      document.getElementById('btn-multi-copy')?.addEventListener('click', () => {
        const note = document.getElementById('multi-note-txt').value.trim();
        copyText(S.formatAiContext(targets, note));
      });
      document.getElementById('btn-multi-group')?.addEventListener('click', () => window.AppActions.groupSelected());
      document.getElementById('btn-multi-disable')?.addEventListener('click', () => window.AppActions.toggleDisableSelected());
      document.getElementById('btn-multi-del')?.addEventListener('click', () => window.AppActions.deleteSelected(false));
      document.getElementById('btn-multi-clear')?.addEventListener('click', () => S.clearSelection());
      return;
    }

    if (tabLbl) {
      if (!sel) tabLbl.textContent = 'Details';
      else if (sel.type === 'text') tabLbl.textContent = 'Text';
      else if (sel.type === 'graphic') tabLbl.textContent = 'Graphic';
      else if (sel.type === 'marker') tabLbl.textContent = 'Note';
      else if (sel.type === 'music' || sel.type === 'sfx') tabLbl.textContent = 'Audio';
      else if (sel.type === 'pip') tabLbl.textContent = 'PiP';
      else if (sel.type === 'shot') {
        const sh = (proj.shots || []).find(x => x.id === sel.id);
        tabLbl.textContent = sh?.kind === 'adjustment' ? 'Adjustment' : 'Video';
      } else tabLbl.textContent = 'Video';
    }

    if (!sel) {
      const m = proj.meta || {};
      const titleShort = (m.title || proj.id).split('—')[0].trim();
      const hasLegacyPips = Array.isArray(proj.pip_windows) && proj.pip_windows.length > 0;
      const outroCfg = proj.outro || null;
      const outroLabel = outroCfg?.label || (outroCfg?.src ? clean(outroCfg.src) : 'Project outro');
      const ar = m.aspect_ratio || S.state.aspectRatio || '16:9';
      const [arW, arH] = ASPECT_DIMS[ar] || [1920, 1080];
      const dispW = m.width || arW;
      const dispH = m.height || arH;
      const ps = proj.pip_style || {};
      const psWPct = Math.round((ps.w_pct || 0.233) * 100);
      const psBdr = ps.border_px || 0;
      inspEl.innerHTML = `
        <div class="sec">
          <div class="kv">
            <span class="k">Name</span><span class="v" title="${esc(m.title || proj.id)}">${esc(titleShort)}</span>
            ${m.client ? `<span class="k">Client</span><span class="v" title="${esc(m.client)}">${esc(m.client)}</span>` : ''}
            <span class="k">Color space</span><span class="v">Rec. 709 SDR</span>
            <span class="k">Media path</span><span class="v" title="${esc(m.media_root || '')}">${esc((m.media_root || '—').split(/[\\/]/).pop())}</span>
            <span class="k">Aspect ratio</span><span class="v">${esc(ar)}</span>
            <span class="k">Resolution</span><span class="v">${dispW}×${dispH}</span>
            <span class="k">Frame rate</span><span class="v">${m.fps || 60}.00fps</span>
            <span class="k">Duration</span><span class="v">${S.fmtSmpte(S.totalDuration())}</span>
            <span class="k">Clips</span><span class="v">${(proj.shots || []).length} main</span>
          </div>
        </div>
        ${renderAiNotesSummaryLink(proj)}
        ${hasLegacyPips ? `<div class="sec">
          <div class="sec-title">Overlay Defaults</div>
          <div class="row"><span>Size</span><input id="pi-w" type="range" min="12" max="42" step="1" value="${psWPct}"><span class="val">${psWPct}%</span></div>
          <div class="row"><span>Border</span><input id="pi-bdr" type="range" min="0" max="8" step="1" value="${psBdr}"><span class="val">${psBdr}px</span></div>
          <div class="row-btns">
            <button class="btn-soft" id="btn-pip-tr">Top Right</button>
            <button class="btn-soft" id="btn-pip-tl">Top Left</button>
            <button class="btn-soft" id="btn-pip-br">Bottom Right</button>
          </div>
        </div>` : ''}
        <div class="sec">
          <div class="sec-title">Export Defaults</div>
          <label class="m-check"><input id="pi-loudnorm" type="checkbox" ${proj.meta.loudnorm_enabled ? 'checked' : ''}><span>Normalize (-14 LUFS)</span></label>
        </div>
        <div class="sec">
          <div class="sec-title">Cache</div>
          <div class="cap-cache-row">
            <button type="button" class="btn-soft" id="btn-rebuild-proxies" ${rebuildingProxies ? 'disabled' : ''}>${rebuildingProxies ? 'Rebuilding proxies...' : 'Rebuild Proxies (All-Intra)'}</button>
            <button type="button" class="btn-soft" id="btn-rebuild-peaks" ${rebuildingPeaks ? 'disabled' : ''}>${rebuildingPeaks ? 'Rebuilding peak cache...' : 'Rebuild Peak Cache'}</button>
          </div>
        </div>`;
      document.getElementById('btn-jump-ainotes-tab')?.addEventListener('click', () => {
        document.getElementById('btn-right-ai-notes')?.click();
      });
      wireGlobal(); return;
    }

    if (sel.type === 'graphic') {
      const g = (proj.graphics || []).find(x => x.id === sel.id);
      if (!g) { S.clearSelection(); renderInspector(); return; }
      if (window.GraphicsPack?.renderInspector) {
        window.GraphicsPack.renderInspector(inspEl, g);
      } else {
        inspEl.innerHTML = `<div class="sec"><div class="ain-empty">Graphics pack unavailable.</div></div>`;
      }
      return;
    }

    if (sel.type === 'shot') {
      const idx = proj.shots.findIndex(x => x.id === sel.id);
      if (idx < 0) { S.clearSelection(); renderInspector(); return; }
      const s = proj.shots[idx], end = idx + 1 < proj.shots.length ? proj.shots[idx + 1].at : S.totalDuration();
      renderShotInspector(proj, s, idx, end);
      return;
    }

    if (sel.type === 'marker') {
      const mk = (proj.markers || []).find(x => x.id === sel.id);
      if (!mk) { S.clearSelection(); renderInspector(); return; }
      const targets = mk.targets || [];
      inspEl.innerHTML = `
        <div class="sec">
          <div class="sec-title"><span>AI Note</span><span class="cap-tc">${S.fmtTime(mk.t)}</span></div>
          <textarea id="mk-note" class="note-box" placeholder="Note for AI…">${esc(mk.note || '')}</textarea>
          ${targets.length ? `<div class="sec-title" style="margin-top:4px"><span>Linked Clips</span><span class="k">${targets.length}</span></div>
          <div class="multi-list">${targets.map(tg => `<div class="multi-item"><span class="mi-type">${esc(tg.type)}</span><span class="mi-lbl">${esc(tg.label)}</span><span class="mi-time">${S.fmtTcShort(tg.start)}</span></div>`).join('')}</div>` : ''}
          <label class="m-check"><input id="mk-res" type="checkbox" ${mk.resolved ? 'checked' : ''}><span>Resolved</span></label>
          <div class="row-btns">
            <button class="btn-soft" id="btn-mk-jump">Jump</button>
            <button class="btn-cyan-soft" id="btn-mk-copy">Copy Context</button>
            <button class="btn-danger" id="btn-mk-del">Delete</button>
          </div>
        </div>`;
      document.getElementById('mk-note').addEventListener('change', e => S.mutate(p => { p.markers.find(x => x.id === mk.id).note = e.target.value; }, 'edit'));
      document.getElementById('mk-res').addEventListener('change', e => S.mutate(p => { p.markers.find(x => x.id === mk.id).resolved = e.target.checked; }, 'edit'));
      document.getElementById('btn-mk-jump').addEventListener('click', () => window.PreviewEngine.seek(mk.t));
      document.getElementById('btn-mk-copy').addEventListener('click', () => copyText(S.formatAiContext(targets, mk.note || '')));
      document.getElementById('btn-mk-del').addEventListener('click', () => { S.mutate(p => { p.markers = p.markers.filter(x => x.id !== mk.id); }, 'edit'); S.clearSelection(); });
      return;
    }

    if (sel.type === 'text') {
      const tx = (proj.texts || []).find(x => x.id === sel.id);
      if (!tx) { S.clearSelection(); renderInspector(); return; }
      renderTextInspector(tx);
      return;
    }

    if (sel.type === 'pip') {
      const pip = proj.pip_windows.find(x => x.id === sel.id);
      if (!pip) { S.clearSelection(); renderInspector(); return; }
      renderPipInspector(proj, pip);
      return;
    }

    if (sel.type === 'insert') {
      const ins = proj.inserts.find(x => x.id === sel.id);
      if (!ins) { S.clearSelection(); renderInspector(); return; }
      inspEl.innerHTML = `
        <div class="sec">
          <div class="sec-title"><span title="${esc(clean(ins.id))}">${esc(clean(ins.id))}</span><span class="cap-tc">${ins.dur.toFixed(1)}s</span></div>
          <div class="src-box"><video id="ins-vid" src="/api/media?src=${encodeURIComponent(ins.src)}" controls></video></div>
          <div class="cap-grid-2">
            <label class="cap-mini-field"><span>In (s)</span><input id="in-src" class="cap-num full" type="number" step="0.1" value="${ins.in.toFixed(2)}"></label>
            <label class="cap-mini-field"><span>Dur (s)</span><input id="in-dur" class="cap-num full" type="number" step="0.1" value="${ins.dur.toFixed(2)}"></label>
          </div>
          <div class="row"><span>Fade in</span><input id="in-fi" type="range" min="0" max="1" step="0.05" value="${ins.fade_in_s ?? 0.22}"><span class="val">${(ins.fade_in_s ?? 0.22).toFixed(2)}s</span></div>
          <div class="row"><span>Fade out</span><input id="in-fo" type="range" min="0" max="1" step="0.05" value="${ins.fade_out_s ?? 0.25}"><span class="val">${(ins.fade_out_s ?? 0.25).toFixed(2)}s</span></div>
          <div class="row"><span>Level</span><input id="in-g" type="range" min="-12" max="12" step="0.5" value="${ins.gain_db || 0}"><span class="val">${(ins.gain_db || 0).toFixed(1)}dB</span></div>
          <div class="row-btns"><button class="btn-cyan-soft" id="btn-note-ins">AI Note</button><button class="btn-danger" id="btn-del-ins">Delete</button></div>
        </div>`;
      const iv = document.getElementById('ins-vid'); iv.addEventListener('loadedmetadata', () => { iv.currentTime = ins.in; });
      const bindSafeIns = (id, min, apply) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', e => {
          const raw = String(e.target.value ?? '').trim(), n = Number(raw);
          if (raw === '' || !Number.isFinite(n)) { e.target.value = e.target.defaultValue; return; }
          const v = S.round2(Math.max(min, n)); e.target.defaultValue = String(v); e.target.value = String(v);
          S.mutate(p => { const c = p.inserts.find(x => x.id === ins.id); if (c) apply(c, v); }, 'edit');
        });
      };
      bindSafeIns('in-src', 0, (c, v) => { c.in = v; });
      bindSafeIns('in-dur', 0.2, (c, v) => { c.dur = v; });
      bindLiveRange('in-fi', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { p.inserts.find(x => x.id === ins.id).fade_in_s = v; });
      bindLiveRange('in-fo', (v, el) => { el.nextElementSibling.textContent = v.toFixed(2) + 's'; }, (p, v) => { p.inserts.find(x => x.id === ins.id).fade_out_s = v; });
      bindLiveRange('in-g', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1) + 'dB'; }, (p, v) => { p.inserts.find(x => x.id === ins.id).gain_db = v; });
      document.getElementById('btn-note-ins').addEventListener('click', () => window.AppActions.addMarkerAtPlayhead());
      document.getElementById('btn-del-ins').addEventListener('click', () => {
        S.mutate(p => {
          p.inserts = (p.inserts || []).filter(x => x.id !== ins.id);
          cleanupAfterDelete(p, 'insert', ins.id, ins.lane || 'ov_clips');
        }, 'edit');
        S.clearSelection();
      });
      return;
    }

    if (sel.type === 'music' || sel.type === 'sfx' || sel.type === 'vo') {
      const arrKey = sel.type === 'music' ? 'music_clips' : (sel.type === 'vo' ? 'vo_clips' : 'sfx_clips');
      const mc = (proj[arrKey] || []).find(x => x.id === sel.id);
      if (!mc) { S.clearSelection(); renderInspector(); return; }
      const isVo = sel.type === 'vo';
      const titleLabel = isVo ? (mc.label || clean(mc.src || proj.meta?.vo_path || 'Voiceover')) : clean(mc.src);
      const defFi = isVo ? 0 : 1.5;
      const defFo = isVo ? 0 : 2.0;
      inspEl.innerHTML = `
        <div class="sec">
          <div class="sec-title"><span title="${esc(titleLabel)}">${esc(titleLabel)}</span><span class="cap-tc">${Number(mc.dur || 0).toFixed(2)}s</span></div>
          <div class="cap-grid-2">
            <label class="cap-mini-field"><span>Start (s)</span><input id="mc-st" class="cap-num full" type="number" step="0.1" value="${Number(mc.tl_start || 0).toFixed(2)}"></label>
            <label class="cap-mini-field"><span>Dur (s)</span><input id="mc-dur" class="cap-num full" type="number" step="0.1" value="${Number(mc.dur || 0).toFixed(2)}"></label>
          </div>
          ${isVo ? `
          <div class="cap-grid-2">
            <label class="cap-mini-field"><span>In (s)</span><input id="mc-in" class="cap-num full" type="number" step="0.1" min="0" value="${Number(mc.in || 0).toFixed(2)}"></label>
            <label class="cap-mini-field"><span>Enabled</span><input id="mc-en" type="checkbox" ${mc.disabled ? '' : 'checked'}></label>
          </div>
          ` : ''}
          <div class="row"><span>Level</span><input id="mc-g" type="range" min="-24" max="12" step="0.5" value="${mc.gain_db || 0}"><span class="val">${(mc.gain_db || 0).toFixed(1)}dB</span></div>
          ${(sel.type === 'music' || isVo) ? `
            <div class="row"><span>Fade in</span><input id="mc-fi" type="range" min="0" max="8" step="0.1" value="${mc.fade_in_s ?? defFi}"><span class="val">${(mc.fade_in_s ?? defFi).toFixed(1)}s</span></div>
            <div class="row"><span>Fade out</span><input id="mc-fo" type="range" min="0" max="8" step="0.1" value="${mc.fade_out_s ?? defFo}"><span class="val">${(mc.fade_out_s ?? defFo).toFixed(1)}s</span></div>
            ${sel.type === 'music' ? `<button class="btn-soft" id="btn-norm-mc">Auto-normalize to Voice</button>` : ''}
          ` : ''}
          <div class="row-btns"><button class="btn-cyan-soft" id="btn-note-mc">AI Note</button><button class="btn-danger" id="btn-del-mc">Remove</button></div>
        </div>`;
      const safeBindNum = (id, min, apply) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', e => {
          const raw = String(e.target.value ?? '').trim();
          const n = Number(raw);
          if (raw === '' || !Number.isFinite(n)) { e.target.value = e.target.defaultValue; return; }
          const v = S.round2(Math.max(min, n));
          e.target.defaultValue = String(v);
          e.target.value = String(v);
          S.mutate(p => { const c = (p[arrKey] || []).find(x => x.id === mc.id); if (c) apply(c, v); }, 'edit');
        });
      };
      safeBindNum('mc-st', 0, (c, v) => { c.tl_start = v; });
      safeBindNum('mc-dur', 0.2, (c, v) => { c.dur = v; });
      safeBindNum('mc-in', 0, (c, v) => { c.in = v; });
      document.getElementById('mc-en')?.addEventListener('change', e => S.mutate(p => { const c = (p[arrKey] || []).find(x => x.id === mc.id); if (c) c.disabled = !e.target.checked; }, 'edit'));
      bindLiveRange('mc-g', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1) + 'dB'; }, (p, v) => { const c = (p[arrKey] || []).find(x => x.id === mc.id); if (c) c.gain_db = v; }, 'mixer');
      bindLiveRange('mc-fi', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1) + 's'; }, (p, v) => { const c = (p[arrKey] || []).find(x => x.id === mc.id); if (c) c.fade_in_s = Math.min(v, Math.max(0, Number(c.dur || 0) / 2)); });
      bindLiveRange('mc-fo', (v, el) => { el.nextElementSibling.textContent = v.toFixed(1) + 's'; }, (p, v) => { const c = (p[arrKey] || []).find(x => x.id === mc.id); if (c) c.fade_out_s = Math.min(v, Math.max(0, Number(c.dur || 0) / 2)); });
      document.getElementById('btn-norm-mc')?.addEventListener('click', async () => {
        try {
          const res = await fetch('/api/audio/normalize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src: mc.src, target_db: -20.0 }) });
          const j = await res.json().catch(() => ({}));
          if (j.ok) { S.mutate(p => { const c = (p.music_clips || []).find(x => x.id === mc.id); if (c) c.gain_db = j.gain_db; }, 'mixer'); S.showToast(`Matched (${j.gain_db > 0 ? '+' : ''}${j.gain_db} dB)`); }
          else S.showToast(j.error || 'Normalize failed');
        } catch (err) {
          S.showToast('Normalize error: ' + (err.message || err));
        }
      });
      document.getElementById('btn-note-mc').addEventListener('click', () => window.AppActions.addMarkerAtPlayhead());
      document.getElementById('btn-del-mc').addEventListener('click', () => {
        S.mutate(p => {
          p[arrKey] = (p[arrKey] || []).filter(x => x.id !== mc.id);
          cleanupAfterDelete(p, sel.type, mc.id, mc.lane || S.defaultLaneFor(sel.type));
        }, 'edit');
        S.clearSelection();
      });
    }
  }

  function wireGlobal() {
    bindLiveRange('pi-bdr', (v, el) => { el.nextElementSibling.textContent = v + 'px'; }, (p, v) => { ensurePipStyle(p).border_px = v; }, 'pip_style');
    bindLiveRange('pi-w', (v, el) => { el.nextElementSibling.textContent = v + '%'; }, (p, v) => {
      const ps = ensurePipStyle(p);
      const w = v / 100;
      ps.w_pct = +w.toFixed(4);
      ps.h_pct = +w.toFixed(4);
    }, 'pip_style');
    document.getElementById('btn-pip-tr')?.addEventListener('click', () => S.mutate(p => { const ps = ensurePipStyle(p); ps.x_pct = +(1 - ps.w_pct - 0.018).toFixed(4); ps.y_pct = 0.031; }, 'pip_style'));
    document.getElementById('btn-pip-tl')?.addEventListener('click', () => S.mutate(p => { const ps = ensurePipStyle(p); ps.x_pct = 0.018; ps.y_pct = 0.031; }, 'pip_style'));
    document.getElementById('btn-pip-br')?.addEventListener('click', () => S.mutate(p => { const ps = ensurePipStyle(p); ps.x_pct = +(1 - ps.w_pct - 0.018).toFixed(4); ps.y_pct = +(1 - ps.h_pct - 0.035).toFixed(4); }, 'pip_style'));
    document.getElementById('pi-outro')?.addEventListener('change', e => S.mutate(p => { if (p.outro) p.outro.enabled = e.target.checked; }, 'edit'));
    document.getElementById('pi-loudnorm')?.addEventListener('change', e => S.mutate(p => { if (p.meta) p.meta.loudnorm_enabled = e.target.checked; }, 'edit'));

    document.getElementById('btn-rebuild-proxies')?.addEventListener('click', async () => {
      if (rebuildingProxies) return;
      rebuildingProxies = true;
      renderInspector();
      if (proxyFallbackTimer) clearTimeout(proxyFallbackTimer);
      // Safe fallback timeout in case SSE finishes without emitting proxy_progress
      proxyFallbackTimer = setTimeout(() => {
        if (rebuildingProxies) onProxyBuildState(false);
      }, 60000);
      try {
        const res = await fetch('/api/proxy/build', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`);
        S.showToast?.('Rebuilding All-Intra proxies...');
      } catch (err) {
        S.showToast?.(`Proxy rebuild failed: ${err.message || err}`);
        onProxyBuildState(false);
      }
    });

    document.getElementById('btn-rebuild-peaks')?.addEventListener('click', async () => {
      if (rebuildingPeaks) return;
      rebuildingPeaks = true;
      renderInspector();
      try {
        const res = await fetch('/api/waveform/rebuild', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j.ok === false) throw new Error(j.error || `HTTP ${res.status}`);
        try {
          const wfRes = await fetch('/api/waveform?force=1');
          if (wfRes.ok) {
            const wf = await wfRes.json().catch(() => null);
            if (wf) S.state.waveform = wf;
          }
        } catch {}
        window.TimelineView?.invalidateWaveform?.();
        if (typeof S.loadMetaLists === 'function') S.loadMetaLists().catch(() => {});
        rebuildingPeaks = false;
        S.notify?.('loaded');
        S.showToast?.('Peak cache rebuilt');
      } catch (err) {
        rebuildingPeaks = false;
        S.showToast?.(`Peak cache rebuild failed: ${err.message || err}`);
        if (!isInteracting) renderInspector();
      }
    });
  }

  function renderMixer() {
    if (!S.state.project || !mixerEl) return;
    const mx = S.state.project.mixer;
    if (!mx || !mx.tracks) return;
    const names = { vo: 'Voice', game_bed: 'Clip Audio', cutins: 'Cut-ins', music: 'Music', sfx: 'SFX' };
    let html = `<div class="sec"><div class="sec-title">Master</div><div class="row"><input id="mx-master" type="range" min="-24" max="12" step="0.5" value="${mx.master_gain_db || 0}"><span class="val" id="mx-m-val">${(mx.master_gain_db || 0).toFixed(1)}dB</span></div></div>`;
    for (const tid of ['vo', 'game_bed', 'cutins', 'music', 'sfx']) {
      const tr = mx.tracks[tid]; if (!tr) continue;
      const isOpen = !!openAdv[tid];
      const eq = tr.eq || {};
      const duck = tr.duck || {};
      const kfs = Array.isArray(tr.keyframes) ? tr.keyframes : [];
      html += `
        <div class="sec">
          <div class="sec-title"><span>${names[tid] || esc(tid)}</span><div style="display:flex;gap:4px;flex:0 0 auto"><button class="ms-btn ${tr.mute ? 'mute-on' : ''}" data-act="mute" data-tid="${tid}">M</button><button class="ms-btn ${tr.solo ? 'solo-on' : ''}" data-act="solo" data-tid="${tid}">S</button></div></div>
          <div class="row"><input class="mx-gain" data-tid="${tid}" type="range" min="-42" max="12" step="0.5" value="${tr.gain_db ?? 0}"><span class="val">${(tr.gain_db ?? 0).toFixed(1)}dB</span></div>
          <button class="adv-toggle" data-adv="${tid}">${isOpen ? '▾ Hide EQ & Ducking' : '▸ EQ & Ducking'}</button>
          <div class="adv-body ${isOpen ? 'open' : ''}">
            <div class="row"><span>Pan</span><input class="mx-pan" data-tid="${tid}" type="range" min="-1" max="1" step="0.05" value="${tr.pan || 0}"><span class="val">${(tr.pan || 0).toFixed(2)}</span></div>
            <div class="row"><span>Low</span><input class="mx-eq" data-tid="${tid}" data-band="low_db" type="range" min="-12" max="12" step="0.5" value="${eq.low_db || 0}"><span class="val">${(eq.low_db || 0).toFixed(1)}</span></div>
            <div class="row"><span>Mid</span><input class="mx-eq" data-tid="${tid}" data-band="mid_db" type="range" min="-12" max="12" step="0.5" value="${eq.mid_db || 0}"><span class="val">${(eq.mid_db || 0).toFixed(1)}</span></div>
            <div class="row"><span>High</span><input class="mx-eq" data-tid="${tid}" data-band="high_db" type="range" min="-12" max="12" step="0.5" value="${eq.high_db || 0}"><span class="val">${(eq.high_db || 0).toFixed(1)}</span></div>
            ${tid !== 'vo' ? `<label class="m-check"><input class="mx-duck-en" data-tid="${tid}" type="checkbox" ${duck.enabled ? 'checked' : ''}><span>Auto-duck under voice</span></label><div class="row"><span>Duck</span><input class="mx-duck-amt" data-tid="${tid}" type="range" min="-24" max="0" step="0.5" value="${duck.amount_db ?? -12}"><span class="val">${(duck.amount_db ?? -12).toFixed(1)}dB</span></div>` : ''}
            <div class="row-btns"><button class="btn-soft mx-add-kf" data-tid="${tid}">+ Key</button><button class="btn-soft mx-clr-kf" data-tid="${tid}">Clear (${kfs.length})</button></div>
          </div>
        </div>`;
    }
    mixerEl.innerHTML = html;
    document.getElementById('mx-master')?.addEventListener('input', e => { const v = Number(e.target.value); document.getElementById('mx-m-val').textContent = v.toFixed(1) + 'dB'; liveMutate(p => { if (p.mixer) p.mixer.master_gain_db = v; }, 'mixer'); });
    mixerEl.querySelectorAll('.adv-toggle').forEach(b => b.addEventListener('click', () => { openAdv[b.dataset.adv] = !openAdv[b.dataset.adv]; renderMixer(); }));
    mixerEl.querySelectorAll('.ms-btn').forEach(b => b.addEventListener('click', () => S.mutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[b.dataset.tid]); if (tr) tr[b.dataset.act] = !tr[b.dataset.act]; }, 'mixer')));
    mixerEl.querySelectorAll('.mx-gain').forEach(r => r.addEventListener('input', e => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = v.toFixed(1) + 'dB'; liveMutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[r.dataset.tid]); if (tr) tr.gain_db = v; }, 'mixer'); }));
    mixerEl.querySelectorAll('.mx-pan').forEach(r => r.addEventListener('input', e => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = v.toFixed(2); liveMutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[r.dataset.tid]); if (tr) tr.pan = v; }, 'mixer'); }));
    mixerEl.querySelectorAll('.mx-eq').forEach(r => r.addEventListener('input', e => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = v.toFixed(1); liveMutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[r.dataset.tid]); if (tr) tr.eq[r.dataset.band] = v; }, 'mixer'); }));
    mixerEl.querySelectorAll('.mx-duck-en').forEach(c => c.addEventListener('change', e => S.mutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[c.dataset.tid]); if (tr) tr.duck.enabled = e.target.checked; }, 'mixer')));
    mixerEl.querySelectorAll('.mx-duck-amt').forEach(r => r.addEventListener('input', e => { const v = Number(e.target.value); e.target.nextElementSibling.textContent = v.toFixed(1) + 'dB'; liveMutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[r.dataset.tid]); if (tr) tr.duck.amount_db = v; }, 'mixer'); }));
    mixerEl.querySelectorAll('.mx-add-kf').forEach(b => b.addEventListener('click', () => { const tid = b.dataset.tid, t = S.round2(S.state.playhead); S.mutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[tid]); if (tr) { tr.keyframes.push({ t, gain_db: 0 }); tr.keyframes.sort((a, b) => a.t - b.t); } }, 'mixer'); }));
    mixerEl.querySelectorAll('.mx-clr-kf').forEach(b => b.addEventListener('click', () => S.mutate(p => { const tr = ensureTrackSubfields(p.mixer?.tracks?.[b.dataset.tid]); if (tr) tr.keyframes = []; }, 'mixer')));
    syncSliderFills(mixerEl);
  }

  function init() {
    inspEl = document.getElementById('inspector-content');
    mixerEl = document.getElementById('mixer-content');
    aiNotesEl = document.getElementById('ainotes-content');
    S.subscribe(r => {
      if (r === 'playhead') {
        const tcEl = document.getElementById('ain-comp-tc');
        if (tcEl) {
          const ph = S.round2(S.state.playhead || 0);
          tcEl.textContent = S.fmtSmpte ? S.fmtSmpte(ph) : S.fmtTcShort(ph);
        }
        return;
      }
      if (r === 'meta') return;
      if (S.state.project) updateAiNotesBadge(S.state.project);
      if (suppressRender || (isInteracting && r === 'edit')) return;
      renderInspector();
      syncSliderFills(inspEl);
      if (r !== 'mixer' || mixerEl.children.length === 0) renderMixer();
      const ainTabActive = document.getElementById('right-ainotes')?.classList.contains('active');
      if (ainTabActive && (r === 'loaded' || r === 'external_reload' || r === 'edit' || r === 'undo' || r === 'redo' || r === 'select')) {
        if (!aiNotesEditingId) renderAiNotesPanel();
      }
    });
  }

  return { init, renderInspector, renderMixer, renderAiNotes: renderAiNotesPanel, copyText, onProxyBuildState };
})();
