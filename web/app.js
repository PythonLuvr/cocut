// App bootstrap (CoCut Fanward Edition): CapCut-inspired dark neutral + electric cyan UI,
// Folder-first Media browser, full editing shortcuts, Fanward project/export workflows, and SSE sync.
window.AppActions = (() => {
  const S = window.EditorState;
  let mediaFilter = 'all', libMode = 'music', libMood = 'all', libSfxGroup = 'all';
  let activeLeftTab = 'media', activeCapStyle = 'minimal', lastPresetShotId = '';
  let previewUseProxy = true;
  let previewAud = new Audio();
  let activeDialogResolve = null;

  const FOLDER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M3 6.5A2 2 0 015 4.5h4l2 2h8a2 2 0 012 2V18a2 2 0 01-2 2H5a2 2 0 01-2-2V6.5z"/></svg>';
  const MEDIA_FALLBACK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="18" height="18"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 15l-4.5-4.5L9 18"/></svg>';
  const cleanLabel = name => (name || '').replace(/^\d+[a-z]?_\d+m\d+s_/, '').replace(/^\d+[a-z]?_/, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ');
  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ARR_MAP = { shot: 'shots', pip: 'pip_windows', insert: 'inserts', vo: 'vo_clips', music: 'music_clips', sfx: 'sfx_clips', text: 'texts', graphic: 'graphics', marker: 'markers' };
  const ASPECT_DIMS = {
    '16:9': [1920, 1080],
    '9:16': [1080, 1920],
    '1:1':  [1080, 1080],
    '4:5':  [1080, 1350],
  };

  function syncSliderFill(el) {
    if (!el || el.type !== 'range') return;
    const min = Number(el.min === '' ? 0 : el.min);
    const max = Number(el.max === '' ? 100 : el.max);
    const val = Number(el.value === '' ? min : el.value);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    el.style.setProperty('--fill', `${pct.toFixed(1)}%`);
  }

  function syncAllSliderFills(root = document) {
    if (!root?.querySelectorAll) return;
    root.querySelectorAll('input[type="range"]').forEach(syncSliderFill);
  }

  function attachImgFallback(imgEl) {
    if (!imgEl) return;
    imgEl.addEventListener('error', () => {
      if (imgEl.dataset.fallbackApplied) return;
      imgEl.dataset.fallbackApplied = '1';
      const fb = document.createElement('div');
      fb.className = 'img-fb';
      fb.innerHTML = MEDIA_FALLBACK_SVG;
      imgEl.replaceWith(fb);
    }, { once: true });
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

  function isSelectedLocked(type, item) {
    if (type === 'shot') return S.state.lockedLanes.has('main');
    if (type === 'marker') return false;
    const lane = item?.lane || (type === 'graphic' ? 'ov_graphics' : S.defaultLaneFor(type));
    return S.state.lockedLanes.has(lane);
  }

  function updateSavedLabel() {
    const el = document.getElementById('saved-time');
    if (el) el.textContent = S.state.savedAt ? `Saved ${S.state.savedAt}` : 'Saved';
  }

  function syncAspectUi() {
    const proj = S.state.project;
    if (!proj) return;
    const ar = proj.meta?.aspect_ratio || S.state.aspectRatio || '16:9';
    S.state.aspectRatio = ar;
    const sel = document.getElementById('sel-aspect');
    if (sel && sel.value !== ar) sel.value = ar;
  }

  function syncProxyButton() {
    const btn = document.getElementById('btn-proxy');
    if (!btn) return;
    btn.textContent = previewUseProxy ? '720p' : 'Full';
    btn.classList.toggle('active', !previewUseProxy);
  }

  function stampNowShort() {
    const d = new Date();
    return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  }

  async function openProjectById(pid) {
    try {
      const res = await fetch('/api/projects/open', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: pid }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || j.ok === false) { S.showToast(j.error || 'Could not open project'); return false; }
      await S.loadProject(false);
      await S.loadMetaLists();
      syncAspectUi();
      return true;
    } catch (err) {
      S.showToast('Open project failed: ' + (err.message || err));
      return false;
    }
  }

  function renderProjectPicker() {
    const sel = document.getElementById('project-picker');
    const hdr = document.getElementById('player-hdr-title');
    const menuList = document.getElementById('menu-proj-list');
    const list = S.state.projectsList.length
      ? S.state.projectsList
      : (S.state.project ? [{ id: S.state.project.id, title: S.state.project.meta?.title || S.state.project.id }] : []);
    const activeId = S.state.activeProjectId || S.state.project?.id;
    if (sel) {
      sel.innerHTML = '';
      for (const p of list) {
        const opt = document.createElement('option');
        opt.value = p.id; opt.textContent = (p.title || p.id).split('—')[0].trim();
        if (p.id === activeId) opt.selected = true;
        sel.appendChild(opt);
      }
    }
    if (hdr && S.state.project) hdr.textContent = `Player · ${(S.state.project.meta?.title || S.state.project.id).split('—')[0].trim()}`;
    if (menuList) {
      menuList.innerHTML = '';
      for (const p of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ctx-item' + (p.id === activeId ? ' active' : '');
        b.textContent = (p.title || p.id).split('—')[0].trim();
        b.addEventListener('click', async () => {
          const am = document.getElementById('app-menu');
          if (am) am.style.display = 'none';
          await openProjectById(p.id);
        });
        menuList.appendChild(b);
      }
    }
  }

  let pinSubPath = '';
  function setMediaFilter(filter) {
    mediaFilter = filter;
    pinSubPath = '';
    document.querySelectorAll('#media-rail .rail-item').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
    const back = document.getElementById('btn-media-back');
    if (back) back.style.display = filter === 'all' ? 'none' : 'inline-flex';
    renderMedia();
  }

  function switchLeftTab(tab) {
    activeLeftTab = tab;
    document.querySelectorAll('[data-left-tab]').forEach(b => b.classList.toggle('active', b.dataset.leftTab === tab));
    ['media', 'library', 'transcript', 'graphics', 'effects', 'transitions', 'filters', 'captions'].forEach(id => {
      document.getElementById('left-' + id)?.classList.toggle('active', tab === id);
    });
    if (tab === 'library') renderLibrary();
    else if (tab === 'graphics') window.GraphicsPack?.renderGallery?.(document.getElementById('graphics-panel'));
    else if (tab === 'effects') renderEffects();
    else if (tab === 'transitions') renderTransitions();
    else if (tab === 'filters') renderFilters();
    else if (tab === 'captions') renderCaptions();
  }

  function getTargetShots() {
    const proj = S.state.project;
    if (!proj?.shots?.length) return [];
    const selList = S.state.selectedItems?.length
      ? S.state.selectedItems
      : (S.state.selected ? [S.state.selected] : []);
    const shotIds = selList.filter(x => x.type === 'shot').map(x => x.id);
    if (shotIds.length) {
      return proj.shots.filter(sh => shotIds.includes(sh.id));
    }
    const at = S.shotAt(S.state.playhead);
    return at?.shot ? [at.shot] : [];
  }

  function updatePresetTargetHint(elId, targets) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!targets.length) { el.textContent = 'No shot available'; return; }
    if (targets.length > 1) { el.textContent = `Target: ${targets.length} selected shots`; return; }
    const sh = targets[0];
    const rawCamName = S.state.project?.meta?.raw_cam ? cleanLabel(S.state.project.meta.raw_cam.split(/[\\/]/).pop()) : 'Secondary Video';
    const lbl = sh.kind === 'cam' ? rawCamName : cleanLabel(sh.src || sh.id);
    const isSel = S.isSelected('shot', sh.id);
    el.textContent = `${isSel ? 'Selected' : 'At playhead'}: ${lbl}`;
  }

  function _filterSwatchCss(adj) {
    if (!adj) return 'none';
    const b = 1 + (adj.brightness || 0) / 100;
    const c = 1 + (adj.contrast || 0) / 100;
    const s = Math.max(0, 1 + (adj.saturation || 0) / 100);
    const sepia = adj.temp > 0 ? Math.min(0.45, adj.temp / 60) : 0;
    const hue = (adj.hue || 0) + (adj.temp < 0 ? adj.temp * 0.6 : 0);
    return `brightness(${b.toFixed(2)}) contrast(${c.toFixed(2)}) saturate(${s.toFixed(2)}) sepia(${sepia.toFixed(2)}) hue-rotate(${Math.round(hue)}deg)`;
  }

  const EFFECT_SWATCH_BG = {
    none: 'linear-gradient(135deg,#1d2330,#2a3140)',
    film_grain: 'repeating-radial-gradient(circle at 20% 30%,rgba(255,255,255,0.09) 0 1px,transparent 1px 3px),linear-gradient(135deg,#27292e,#413d38)',
    glow: 'radial-gradient(circle at 50% 45%,rgba(255,244,210,0.45),rgba(47,179,179,0.18) 55%,#141820 100%)',
    vhs: 'repeating-linear-gradient(0deg,rgba(255,255,255,0.08) 0 1px,transparent 1px 4px),linear-gradient(135deg,#2b1c36,#1d3d4a)',
    chromatic: 'linear-gradient(90deg,rgba(255,77,109,0.42),rgba(30,36,48,0.85) 50%,rgba(76,201,240,0.42))',
    shake: 'linear-gradient(125deg,#262d3a 0%,#3a4354 50%,#1b2029 100%)',
    flash: 'radial-gradient(circle at 50% 50%,rgba(255,255,255,0.75),rgba(255,255,255,0.15) 45%,#1a1e26 100%)',
  };

  const TRANSITION_SWATCH_BG = {
    none: 'linear-gradient(90deg,#28303e 0%,#28303e 49%,#09090b 49%,#09090b 51%,#1f2632 51%)',
    crossfade: 'linear-gradient(90deg,#00c1cd 0%,#28303e 50%,#7c5828 100%)',
    dip_black: 'linear-gradient(90deg,#3a4354 0%,#060709 50%,#0d464f 100%)',
    zoom_cut: 'radial-gradient(circle at 50% 50%,#24d5e0 0%,#1a2230 58%,#09090b 100%)',
    flash_white: 'linear-gradient(90deg,#29303d 0%,#ffffff 50%,#29303d 100%)',
    wipe_left: 'linear-gradient(270deg,#00c1cd 0%,#00c1cd 48%,#09090b 50%,#1f2632 52%)',
    wipe_right: 'linear-gradient(90deg,#00c1cd 0%,#00c1cd 48%,#09090b 50%,#1f2632 52%)',
    slide_left: 'linear-gradient(270deg,#24d5e0 0%,#0d464f 45%,#181d26 55%,#13161b 100%)',
    slide_right: 'linear-gradient(90deg,#24d5e0 0%,#0d464f 45%,#181d26 55%,#13161b 100%)',
    zoom: 'radial-gradient(circle at 50% 50%,#f1f1f4 0%,#00c1cd 32%,#18202c 68%,#09090b 100%)',
  };

  function _shotToThumbUrl(sh) {
    if (!sh) return '';
    if (sh.kind === 'cam') return `/api/thumb?kind=raw_cam&t=${Math.max(1, Math.round(S.voToRaw?.(sh.at || 0) || 2))}&w=220`;
    if (sh.kind === 'adjustment') return '';
    if (!sh.src) return '';
    if (sh.kind === 'photo' || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(sh.src)) {
      return `/api/thumb?src=${encodeURIComponent(sh.src)}&t=0&w=220`;
    }
    const ts = Math.max(0, Math.round((Number(sh.in || 0) + 1.5) * 2) / 2);
    return `/api/thumb?src=${encodeURIComponent(sh.src)}&t=${ts}&w=220`;
  }

  function _getSampleShotThumbUrls(targets) {
    const p = S.state.project;
    const allShots = (p?.shots || []).filter(s => s && s.kind !== 'adjustment' && !s.disabled && (s.src || s.kind === 'cam'));
    const cur = (targets && targets.find(s => s.kind !== 'adjustment' && (s.src || s.kind === 'cam')))
      || allShots.find(s => s.kind === 'video' || s.kind === 'cam')
      || allShots[0]
      || null;
    let urlA = _shotToThumbUrl(cur);
    let next = null;
    if (cur) {
      const idx = allShots.indexOf(cur);
      next = allShots.find((s, i) => i > idx && s.src !== cur.src)
        || allShots.find(s => s !== cur && s.src !== cur.src)
        || allShots.find(s => s !== cur)
        || cur;
    }
    let urlB = _shotToThumbUrl(next);
    if (!urlA) {
      const cat = (p?.catalog || []).filter(c => c.kind === 'video' || c.kind === 'photo');
      if (cat[0]) urlA = `/api/thumb?src=${encodeURIComponent(cat[0].src)}&t=${cat[0].kind === 'video' ? 4 : 0}&w=220`;
      if (cat[1]) urlB = `/api/thumb?src=${encodeURIComponent(cat[1].src)}&t=${cat[1].kind === 'video' ? 4 : 0}&w=220`;
    }
    if (!urlB) urlB = urlA;
    return { urlA, urlB };
  }

  const EFFECT_OVERLAY_CSS = {
    none: '',
    film_grain: 'background:repeating-radial-gradient(circle at 20% 30%,rgba(255,255,255,0.22) 0 1px,transparent 1px 3px),repeating-radial-gradient(circle at 75% 65%,rgba(0,0,0,0.28) 0 1px,transparent 1px 3px);opacity:0.55;mix-blend-mode:overlay;',
    grain: 'background:repeating-radial-gradient(circle at 30% 40%,rgba(255,255,255,0.22) 0 1px,transparent 1px 3px);opacity:0.5;mix-blend-mode:overlay;',
    vignette: 'background:radial-gradient(circle at 50% 50%,transparent 35%,rgba(0,0,0,0.88) 100%);',
    glow: 'background:radial-gradient(circle at 50% 45%,rgba(255,244,210,0.42),rgba(0,193,205,0.16) 55%,transparent 90%);mix-blend-mode:screen;',
    bloom: 'background:radial-gradient(circle at 50% 50%,rgba(255,255,255,0.42),transparent 70%);mix-blend-mode:screen;',
    vhs: 'background:repeating-linear-gradient(0deg,rgba(255,255,255,0.14) 0 1px,transparent 1px 3px);mix-blend-mode:overlay;',
    chromatic: 'background:linear-gradient(90deg,rgba(255,55,95,0.34),transparent 42%,transparent 58%,rgba(0,210,222,0.34));mix-blend-mode:screen;',
    rgb_split: 'background:linear-gradient(90deg,rgba(255,40,80,0.42),transparent 36%,transparent 64%,rgba(0,215,255,0.42));mix-blend-mode:screen;',
    glitch: 'background:repeating-linear-gradient(0deg,rgba(0,215,225,0.26) 0 2px,transparent 2px 9px,rgba(255,50,95,0.22) 9px 11px,transparent 11px 19px);mix-blend-mode:screen;',
    flash: 'background:radial-gradient(circle at 50% 50%,rgba(255,255,255,0.82),rgba(255,255,255,0.12) 55%,transparent 85%);mix-blend-mode:screen;',
    shake: '',
  };

  function _makePresetTile({ key, label, sub, active, bgStyle, filterCss, thumbA, thumbB, kind, onClick }) {
    const el = document.createElement('div');
    el.className = `media-tile preset-tile${active ? ' is-active' : ''}${kind === 'effect' && key === 'shake' ? ' fx-shake-hover' : ''}`;
    el.dataset.presetKind = kind || '';
    el.dataset.presetKey = key || '';
    el.title = label;

    let inner = '';
    if (kind === 'transition' && thumbA) {
      inner = `<div class="tr-prev tr-${escHtml(key)}">`
        + `<img class="tr-img-a" src="${escHtml(thumbA)}" loading="lazy" alt="">`
        + `<img class="tr-img-b" src="${escHtml(thumbB || thumbA)}" loading="lazy" alt="">`
        + `<span class="tr-fx-flash"></span>`
        + `<span class="tr-cut-line"></span>`
        + `</div>`;
    } else if (thumbA) {
      const ovCss = kind === 'effect' ? (EFFECT_OVERLAY_CSS[key] || '') : '';
      inner = `<img class="preset-img" src="${escHtml(thumbA)}" loading="lazy" alt="" style="filter:${filterCss || 'none'}">`
        + (ovCss ? `<div class="preset-ov" style="${ovCss}"></div>` : '');
    } else {
      inner = `<div class="preset-fallback" style="background:${bgStyle};filter:${filterCss || 'none'}"></div>`;
    }
    el.innerHTML = inner
      + (sub ? `<span class="preset-sub">${escHtml(sub)}</span>` : '')
      + `<div class="t-name">${escHtml(label)}</div>`
      + (active ? '<span class="added-badge">On</span>' : '');
    el.querySelectorAll('img').forEach(img => {
      img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
    });
    el.addEventListener('click', onClick);
    return el;
  }

  function renderEffects() {
    const grid = document.getElementById('effects-grid');
    if (!grid) return;
    const targets = getTargetShots();
    updatePresetTargetHint('effects-target-hint', targets);
    const activeKey = targets.length ? (targets[0].effect_preset || 'none') : 'none';
    const { urlA } = _getSampleShotThumbUrls(targets);
    lastPresetShotId = targets.map(x => x.id).join(',');
    grid.innerHTML = '';
    for (const [key, preset] of Object.entries(S.EFFECT_PRESETS || {})) {
      grid.appendChild(_makePresetTile({
        key,
        kind: 'effect',
        label: preset.label,
        sub: key === 'none' ? 'Clear' : '',
        active: targets.length > 0 && activeKey === key,
        bgStyle: EFFECT_SWATCH_BG[key] || EFFECT_SWATCH_BG.none,
        filterCss: preset.css,
        thumbA: urlA,
        onClick: () => {
          const tgs = getTargetShots();
          if (!tgs.length) { S.showToast('No shot selected or at playhead'); return; }
          if (tgs.every(sh => S.state.lockedLanes.has(sh.lane || 'main'))) { S.showToast('Track is locked'); return; }
          const ids = new Set(tgs.filter(sh => !S.state.lockedLanes.has(sh.lane || 'main')).map(x => x.id));
          S.mutate(p => {
            for (const sh of (p.shots || [])) {
              if (ids.has(sh.id)) sh.effect_preset = key;
            }
          }, 'edit');
          S.showToast(`Effect: ${preset.label} → ${ids.size} shot${ids.size > 1 ? 's' : ''}`);
          renderEffects();
        },
      }));
    }
  }

  function renderTransitions() {
    const grid = document.getElementById('transitions-grid');
    if (!grid) return;
    const targets = getTargetShots();
    updatePresetTargetHint('transitions-target-hint', targets);
    const activeKey = targets.length ? (targets[0].transition || 'none') : 'none';
    const { urlA, urlB } = _getSampleShotThumbUrls(targets);
    lastPresetShotId = targets.map(x => x.id).join(',');
    grid.innerHTML = '';
    for (const [key, preset] of Object.entries(S.TRANSITION_PRESETS || {})) {
      grid.appendChild(_makePresetTile({
        key,
        kind: 'transition',
        label: preset.label,
        sub: preset.dur > 0 ? `${preset.dur.toFixed(2)}s` : 'Cut',
        active: targets.length > 0 && activeKey === key,
        bgStyle: TRANSITION_SWATCH_BG[key] || TRANSITION_SWATCH_BG.none,
        thumbA: urlA,
        thumbB: urlB,
        onClick: () => {
          const tgs = getTargetShots();
          if (!tgs.length) { S.showToast('No shot selected or at playhead'); return; }
          if (tgs.every(sh => S.state.lockedLanes.has(sh.lane || 'main'))) { S.showToast('Track is locked'); return; }
          const ids = new Set(tgs.filter(sh => !S.state.lockedLanes.has(sh.lane || 'main')).map(x => x.id));
          S.mutate(p => {
            for (const sh of (p.shots || [])) {
              if (ids.has(sh.id)) sh.transition = key;
            }
          }, 'edit');
          S.showToast(`Transition: ${preset.label} → ${ids.size} shot${ids.size > 1 ? 's' : ''}`);
          renderTransitions();
        },
      }));
    }
  }

  function renderFilters() {
    const grid = document.getElementById('filters-grid');
    if (!grid) return;
    const targets = getTargetShots();
    updatePresetTargetHint('filters-target-hint', targets);
    const activeKey = targets.length ? (targets[0].filter_preset || 'none') : 'none';
    const { urlA } = _getSampleShotThumbUrls(targets);
    lastPresetShotId = targets.map(x => x.id).join(',');
    grid.innerHTML = '';
    const sampleBg = 'linear-gradient(135deg,#2a5470 0%,#4f8a8b 40%,#d9a05b 75%,#5e3c58 100%)';
    for (const [key, preset] of Object.entries(S.FILTER_PRESETS || {})) {
      grid.appendChild(_makePresetTile({
        key,
        kind: 'filter',
        label: preset.label,
        sub: '',
        active: targets.length > 0 && activeKey === key,
        bgStyle: sampleBg,
        filterCss: _filterSwatchCss(preset.adjust),
        thumbA: urlA,
        onClick: () => {
          const tgs = getTargetShots();
          if (!tgs.length) { S.showToast('No shot selected or at playhead'); return; }
          if (tgs.every(sh => S.state.lockedLanes.has(sh.lane || 'main'))) { S.showToast('Track is locked'); return; }
          const ids = new Set(tgs.filter(sh => !S.state.lockedLanes.has(sh.lane || 'main')).map(x => x.id));
          S.mutate(p => {
            for (const sh of (p.shots || [])) {
              if (ids.has(sh.id)) {
                sh.filter_preset = key;
                sh.adjust = { ...(preset.adjust || {}) };
              }
            }
          }, 'edit');
          S.showToast(`Filter: ${preset.label} → ${ids.size} shot${ids.size > 1 ? 's' : ''}`);
          renderFilters();
        },
      }));
    }
  }

  const CAPTION_STYLES = {
    minimal:      { label: 'Minimal',      size: 38, color: '#f6f4ee', y_pct: 0.88, bg: '#000000', bg_opacity: 0,    stroke: '#000000', stroke_width: 0,   bold: false, shadow: true,  karaoke: false, karaoke_color: '#00c1cd', karaoke_style: 'highlight' },
    bold_pop:     { label: 'Bold Pop',     size: 48, color: '#ffd166', y_pct: 0.84, bg: '#000000', bg_opacity: 0,    stroke: '#000000', stroke_width: 2.5, bold: true,  shadow: true,  karaoke: false, karaoke_color: '#ffffff', karaoke_style: 'highlight' },
    boxed_sub:    { label: 'Boxed Sub',    size: 36, color: '#ffffff', y_pct: 0.88, bg: '#09090b', bg_opacity: 0.78, stroke: '#000000', stroke_width: 0,   bold: true,  shadow: false, karaoke: false, karaoke_color: '#00c1cd', karaoke_style: 'highlight' },
    karaoke_teal: { label: 'Karaoke Cyan', size: 44, color: '#f1f1f4', y_pct: 0.85, bg: '#09090b', bg_opacity: 0.55, stroke: '#000000', stroke_width: 1.5, bold: true,  shadow: true,  karaoke: true,  karaoke_color: '#00c1cd', karaoke_style: 'highlight' },
  };

  function buildWordTimings(text, start, end) {
    const tokens = (text || '').trim().split(/\s+/).filter(Boolean);
    const s0 = S.round2(start);
    const e0 = S.round2(end);
    const total = Math.max(0.05, e0 - s0);
    if (!tokens.length) return [];
    const weights = tokens.map(w => Math.max(1, w.replace(/[^a-zA-Z0-9]/g, '').length || w.length));
    const wSum = weights.reduce((acc, n) => acc + n, 0) || tokens.length;
    let cursor = s0;
    return tokens.map((w, idx) => {
      const ws = S.round2(cursor);
      const isLast = idx === tokens.length - 1;
      const we = isLast ? e0 : S.round2(Math.min(e0, cursor + (weights[idx] / wSum) * total));
      cursor = we;
      return { w, s: ws, e: Math.max(ws, we) };
    });
  }

  function autoGenerateCaptions() {
    if (S.state.lockedLanes.has('ov_text')) { S.showToast('Text lane is locked'); return; }
    const tr = S.state.project?.transcript || [];
    const lines = tr.filter(row => {
      if (row.cut) return false;
      const txt = (row.text || '').trim();
      if (!txt || txt === '[pause]' || txt === '[ai cut]') return false;
      return (row.end || 0) > (row.start || 0);
    });
    if (!lines.length) { S.showToast('No active script lines found to caption'); return; }
    const st = CAPTION_STYLES[activeCapStyle] || CAPTION_STYLES.minimal;
    const karaokeChk = document.getElementById('cap-karaoke');
    const karaokeOn = karaokeChk ? !!karaokeChk.checked : !!st.karaoke;
    const stamp = Date.now();
    S.mutate(p => {
      if (!Array.isArray(p.texts)) p.texts = [];
      p.texts = p.texts.filter(tx => !tx.auto_caption);
      lines.forEach((row, idx) => {
        const cleanText = row.text.trim();
        const s = S.round2(row.start);
        const e = S.round2(row.end);
        const item = {
          id: `cap_${stamp}_${idx}`,
          lane: 'ov_text',
          text: cleanText,
          start: s,
          end: e,
          x_pct: 0.5,
          y_pct: st.y_pct,
          size: st.size,
          color: st.color,
          style_preset: activeCapStyle,
          bg_color: st.bg,
          bg_opacity: st.bg_opacity,
          stroke_color: st.stroke,
          stroke_width: st.stroke_width,
          bold: st.bold,
          shadow: st.shadow,
          karaoke: karaokeOn,
          karaoke_color: st.karaoke_color || '#00c1cd',
          karaoke_style: st.karaoke_style || 'highlight',
          auto_caption: true,
        };
        if (karaokeOn) item.words = buildWordTimings(cleanText, s, e);
        p.texts.push(item);
      });
    }, 'edit');
    S.showToast(`Generated ${lines.length} caption${lines.length === 1 ? '' : 's'} (${st.label}${karaokeOn ? ' · Karaoke' : ''})`);
    renderCaptions();
  }

  function applyCaptionStylePreset(styleKey) {
    const st = CAPTION_STYLES[styleKey];
    if (!st) return;
    activeCapStyle = styleKey;
    const karaokeChk = document.getElementById('cap-karaoke');
    if (karaokeChk) karaokeChk.checked = !!st.karaoke;
    const karaokeOn = karaokeChk ? !!karaokeChk.checked : !!st.karaoke;
    const texts = S.state.project?.texts || [];
    const hasAuto = texts.some(tx => tx.auto_caption);
    const targets = hasAuto ? texts.filter(tx => tx.auto_caption) : texts;
    if (targets.length) {
      S.mutate(p => {
        for (const tx of (p.texts || [])) {
          if (hasAuto && !tx.auto_caption) continue;
          tx.size = st.size;
          tx.color = st.color;
          tx.y_pct = st.y_pct;
          tx.style_preset = styleKey;
          tx.bg_color = st.bg;
          tx.bg_opacity = st.bg_opacity;
          tx.stroke_color = st.stroke;
          tx.stroke_width = st.stroke_width;
          tx.bold = st.bold;
          tx.shadow = st.shadow;
          tx.karaoke = karaokeOn;
          tx.karaoke_color = st.karaoke_color || '#00c1cd';
          tx.karaoke_style = st.karaoke_style || 'highlight';
          if (karaokeOn && (!Array.isArray(tx.words) || !tx.words.length)) {
            tx.words = buildWordTimings(tx.text, tx.start, tx.end);
          }
        }
      }, 'edit');
      S.showToast(`Applied ${st.label} to ${targets.length} caption${targets.length === 1 ? '' : 's'}`);
    } else {
      S.showToast(`Caption style set to ${st.label}`);
    }
    renderCaptions();
  }

  function toggleKaraokeMode(enabled) {
    const texts = S.state.project?.texts || [];
    const autoCaps = texts.filter(tx => tx.auto_caption);
    if (autoCaps.length) {
      const st = CAPTION_STYLES[activeCapStyle] || CAPTION_STYLES.karaoke_teal;
      S.mutate(p => {
        for (const tx of (p.texts || [])) {
          if (!tx.auto_caption) continue;
          tx.karaoke = !!enabled;
          if (enabled) {
            tx.karaoke_color = tx.karaoke_color || st.karaoke_color || '#00c1cd';
            tx.karaoke_style = tx.karaoke_style || st.karaoke_style || 'highlight';
            if (!Array.isArray(tx.words) || !tx.words.length) {
              tx.words = buildWordTimings(tx.text, tx.start, tx.end);
            }
          }
        }
      }, 'edit');
      S.showToast(enabled ? `Karaoke ON (${autoCaps.length} captions)` : 'Karaoke OFF');
    } else {
      S.showToast(enabled ? 'Karaoke enabled for next generation' : 'Karaoke disabled');
    }
    renderCaptions();
  }

  function clearGeneratedCaptions() {
    const texts = S.state.project?.texts || [];
    const count = texts.filter(tx => tx.auto_caption).length;
    if (!count) { S.showToast('No generated captions to clear'); return; }
    S.mutate(p => {
      p.texts = (p.texts || []).filter(tx => !tx.auto_caption);
    }, 'edit');
    if (S.state.selected?.type === 'text' && !S.getClipRecord('text', S.state.selected.id)) {
      S.clearSelection();
    }
    S.showToast(`Cleared ${count} generated caption${count === 1 ? '' : 's'}`);
    renderCaptions();
  }

  function renderCaptions() {
    const statusEl = document.getElementById('captions-status');
    const listEl = document.getElementById('captions-list');
    document.querySelectorAll('[data-cap-style]').forEach(btn => {
      const active = btn.dataset.capStyle === activeCapStyle;
      btn.style.background = active ? 'var(--accent-soft)' : '';
      btn.style.color = active ? 'var(--accent-hi)' : '';
      btn.style.borderColor = active ? 'var(--accent)' : '';
    });
    const caps = (S.state.project?.texts || []).filter(tx => tx.auto_caption);
    const kChk = document.getElementById('cap-karaoke');
    if (kChk && caps.length) {
      kChk.checked = caps.some(tx => tx.karaoke);
    }
    if (statusEl) statusEl.textContent = `${caps.length} generated caption${caps.length === 1 ? '' : 's'}`;
    if (!listEl) return;
    if (!caps.length) {
      listEl.innerHTML = '<div style="font-size:11px;color:var(--ink-3);padding:8px 6px">Click "Auto-Generate Captions from Script" to turn active transcript lines into styled bottom captions on the text lane.</div>';
      return;
    }
    listEl.innerHTML = '';
    for (const tx of caps) {
      const row = document.createElement('div');
      row.className = 'tr-row';
      row.innerHTML = `<span class="tr-time">${S.fmtTcShort(tx.start)}</span><span class="tr-txt">${(tx.text || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</span>`;
      row.addEventListener('click', () => {
        S.selectSingle('text', tx.id);
        window.PreviewEngine.seek(tx.start);
      });
      listEl.appendChild(row);
    }
  }

  function makeWebcamTile() {
    const rawPath = S.state.project?.meta?.raw_cam || '';
    const camName = rawPath ? cleanLabel(rawPath.split(/[\\/]/).pop()) : 'Secondary Video';
    const el = document.createElement('div');
    el.className = 'media-tile';
    el.title = `${camName} — drag onto any video or overlay lane`;
    el.draggable = true;
    el.innerHTML = `<img src="/api/thumb?kind=raw_cam&t=12&w=200" loading="lazy" alt=""><div class="t-name"></div>`;
    el.querySelector('.t-name').textContent = camName;
    attachImgFallback(el.querySelector('img'));
    el.addEventListener('dragstart', e => {
      e.dataTransfer.setData('application/cocut-media', JSON.stringify({ kind: 'cam', name: camName, src: '' }));
    });
    el.addEventListener('click', () => {
      const t = S.round2(S.state.playhead);
      const tot = S.totalDuration();
      S.mutate(p => {
        if (!Array.isArray(p.pip_windows)) p.pip_windows = [];
        p.pip_windows.push({ id: 'pip_' + Date.now(), lane: S.defaultLaneFor('pip'), vo_s: t, vo_e: S.round2(Math.min(tot, t + 8)), note: camName });
      }, 'edit');
      S.showToast(`Added ${camName} @ ${S.fmtTime(t)}`);
    });
    return el;
  }

  function prettyGroup(g, label) {
    if (label) return label;
    if (!g || g === 'root') return 'Media';
    const leaf = g.split('/').pop();
    const map = { ost: 'OST', broll: 'B-Roll', sfx: 'SFX', vo: 'VO', 'real-images': 'Photos' };
    return map[leaf.toLowerCase()] || leaf.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }

  function buildMediaGroups(cat) {
    const map = new Map();
    for (const item of (cat || [])) {
      const g = item.group || 'root';
      if (!map.has(g)) map.set(g, { key: g, label: prettyGroup(g, item.group_label), count: 0 });
      map.get(g).count++;
    }
    return [...map.values()];
  }

  let pinnedFolders = [];

  async function loadPinnedFolders() {
    try {
      const res = await fetch('/api/pinned_folders?scan=1');
      if (!res.ok) return;
      const j = await res.json();
      if (j.ok && Array.isArray(j.folders)) {
        pinnedFolders = j.folders;
        renderMedia();
      }
    } catch {}
  }

  async function promptPinFolder() {
    const rawPath = await uiPrompt('Pin a local folder (shows up in every project\'s Media tab):', '', {
      title: 'Pin Local Folder',
      placeholder: 'C:\\path\\to\\your\\assets',
      okLabel: 'Pin Folder',
    });
    if (!rawPath || !rawPath.trim()) return;
    const label = await uiPrompt('Display name (leave blank to use folder name):', '', {
      title: 'Folder Name',
      placeholder: 'Optional label',
      okLabel: 'Save Pin',
    });
    try {
      const res = await fetch('/api/pinned_folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: rawPath.trim(), label: (label || '').trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) { S.showToast(j.error || 'Could not pin folder'); return; }
      pinnedFolders = j.folders || [];
      setMediaFilter(`pin:${j.folder?.id || ''}`);
      S.showToast(`Pinned folder: ${j.folder?.label || rawPath.trim()}`);
    } catch (err) {
      S.showToast('Pin failed: ' + (err.message || err));
    }
  }

  async function unpinFolder(id, label) {
    try {
      const res = await fetch(`/api/pinned_folders/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) { S.showToast(j.error || 'Could not unpin'); return; }
      pinnedFolders = j.folders || [];
      if (mediaFilter === `pin:${id}`) mediaFilter = 'all';
      renderMedia();
      S.showToast(`Unpinned: ${label || 'folder'}`);
    } catch (err) {
      S.showToast('Unpin failed: ' + (err.message || err));
    }
  }

  function syncMediaRail(cat) {
    const rail = document.getElementById('media-rail');
    if (!rail) return;
    const groups = buildMediaGroups(cat);
    const isPin = mediaFilter.startsWith('pin:');
    const validPin = isPin && pinnedFolders.some(f => `pin:${f.id}` === mediaFilter);
    if (mediaFilter !== 'all' && !validPin && !groups.some(g => g.key === mediaFilter)) mediaFilter = 'all';
    rail.innerHTML = `<button type="button" class="rail-item ${mediaFilter === 'all' ? 'active' : ''}" data-filter="all">All</button>`
      + groups.map(g => `<button type="button" class="rail-item ${mediaFilter === g.key ? 'active' : ''}" data-filter="${escHtml(g.key)}" title="${escHtml(g.label)}">${escHtml(g.label)}</button>`).join('')
      + `<div class="pin-hdr-row"><span class="rail-hdr">Pinned</span><button type="button" id="btn-pin-folder" class="pin-add-btn" title="Pin a local folder across all projects">+</button></div>`
      + (pinnedFolders.length
        ? pinnedFolders.map(pf => `<div class="rail-item pin-rail-item ${mediaFilter === `pin:${pf.id}` ? 'active' : ''}" data-filter="pin:${escHtml(pf.id)}" title="${escHtml(pf.path)}"><span class="pin-lbl">${escHtml(pf.label)}</span><button type="button" class="pin-unpin" data-unpin="${escHtml(pf.id)}" data-unpin-lbl="${escHtml(pf.label)}" title="Unpin folder">×</button></div>`).join('')
        : `<div style="font-size:9px;color:var(--ink-3);padding:2px 8px 4px">No pinned folders</div>`);
    rail.querySelectorAll('.rail-item').forEach(btn => {
      btn.addEventListener('click', e => {
        if (e.target.closest('.pin-unpin')) return;
        setMediaFilter(btn.dataset.filter);
      });
    });
    rail.querySelectorAll('.pin-unpin').forEach(ub => {
      ub.addEventListener('click', e => {
        e.stopPropagation();
        unpinFolder(ub.dataset.unpin, ub.dataset.unpinLbl);
      });
    });
    rail.querySelector('#btn-pin-folder')?.addEventListener('click', e => {
      e.stopPropagation();
      promptPinFolder();
    });
  }

  async function importMediaFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      try {
        const buf = await file.arrayBuffer();
        const res = await fetch(`/api/upload_media?filename=${encodeURIComponent(file.name)}`, { method: 'POST', body: buf });
        const j = await res.json().catch(() => ({}));
        if (j.ok) {
          S.state.project.catalog = j.catalog;
          added++;
        } else {
          S.showToast(j.error || `Failed importing ${file.name}`);
        }
      } catch (err) {
        S.showToast(`Import error: ${err.message || err}`);
      }
    }
    renderMedia();
    S.showToast(added ? `Imported ${added} file${added > 1 ? 's' : ''}` : 'Import failed');
  }

  let sourcePreviewState = null;

  function _sourceMediaUrl(item) {
    const src = String(item?.src || '');
    if (/^https?:\/\//i.test(item?.url || '')) return item.url;
    if (/^https?:\/\//i.test(src)) return src;
    const pid = S.state.project?.id || S.state.activeProjectId || '';
    const isAbs = /^[A-Za-z]:[\\/]/.test(src) || src.startsWith('\\\\') || src.startsWith('//');
    const pidQ = (!isAbs && pid) ? `project_id=${encodeURIComponent(pid)}&` : '';
    const proxyQ = item?.kind === 'video' ? '&proxy=1' : '';
    return `/api/media?${pidQ}src=${encodeURIComponent(src)}${proxyQ}`;
  }

  function _clearPreviewingMarks() {
    document.querySelectorAll('.is-previewing').forEach(n => n.classList.remove('is-previewing'));
  }

  function closeSourcePreview() {
    const ov = document.getElementById('source-preview-overlay');
    if (ov) {
      ov.querySelectorAll('video, audio').forEach(m => { try { m.pause(); m.removeAttribute('src'); m.load(); } catch {} });
      ov.style.display = 'none';
      ov.innerHTML = '';
    }
    sourcePreviewState = null;
    _clearPreviewingMarks();
  }

  function addMediaItemToTimeline(item, opts = {}) {
    if (!item || !item.src) return;
    if (item.kind === 'audio') {
      addAudioToTrack(item.src, S.state.playhead, opts.audioTrack || 'music');
      return;
    }
    const sel = S.state.selected;
    if (opts.allowSwap !== false && sel?.type === 'shot') {
      if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
      S.mutate(p => {
        const sh = p.shots.find(x => x.id === sel.id); if (!sh) return;
        sh.kind = item.kind; sh.src = item.src;
        if (item.kind === 'video') { sh.in = 0; sh.speed = 1; sh.audio_bed = false; }
        else { sh.zoom = 1.06; delete sh.in; delete sh.audio_bed; }
      }, 'edit');
      S.showToast(`Swapped → ${cleanLabel(item.name || item.src)}`);
      return;
    }
    const lane = opts.lane || S.defaultLaneFor?.(item.kind === 'photo' ? 'photo' : 'video') || 'main';
    if (S.state.lockedLanes.has(lane) || S.state.lockedLanes.has('main')) { S.showToast('Track is locked'); return; }
    const t = S.round2(S.state.playhead);
    S.mutate(p => {
      p.shots.push({
        id: 'shot_' + Date.now(),
        at: t,
        lane: opts.lane || undefined,
        kind: item.kind,
        src: item.src,
        ...(item.kind === 'video'
          ? { in: 0, speed: 1, audio_bed: !!opts.audioBed, transition: 'none', fade_in_s: 0, fade_out_s: 0 }
          : { zoom: 1.06, transition: 'none', fade_in_s: 0, fade_out_s: 0 }),
        note: opts.note || '',
      });
    }, 'edit');
    S.showToast(`Added ${cleanLabel(item.name || item.src)}`);
  }

  function openSourcePreview(item, opts = {}) {
    if (!item || !item.src) return;
    const stage = document.getElementById('preview-stage');
    if (!stage) return;
    // Pause timeline playback and inline audio audition so nothing overlaps
    try { window.PreviewEngine?.pause?.(); } catch {}
    try { if (previewAud && !previewAud.paused) previewAud.pause(); } catch {}
    document.querySelectorAll('.lib-aud-card.is-playing').forEach(r2 => {
      r2.classList.remove('is-playing');
      const b2 = r2.querySelector('.lib-play'); if (b2) b2.textContent = '▶';
    });

    let ov = document.getElementById('source-preview-overlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'source-preview-overlay';
      ov.className = 'source-preview-overlay';
      stage.appendChild(ov);
    }
    const label = cleanLabel(item.name || item.src.split(/[\\/]/).pop() || 'Preview');
    const url = _sourceMediaUrl(item);
    const kind = item.kind || 'video';
    sourcePreviewState = { item, opts };
    _clearPreviewingMarks();
    if (opts.cardEl) opts.cardEl.classList.add('is-previewing');

    const bodyHtml = kind === 'photo'
      ? `<div class="src-prev-media"><img src="${url}" alt="${escHtml(label)}"></div>`
      : kind === 'audio'
        ? `<div class="src-prev-audio">
             <div class="src-aud-stage" id="src-aud-stage" title="Click or drag to scrub">
               <div class="src-prev-aud-wave" id="src-prev-wave">${_fallbackWaveSvg(item.src || label, '#00c1cd', 96)}</div>
               <div class="src-aud-ph" id="src-aud-ph"></div>
             </div>
             <div class="src-aud-controls">
               <button type="button" class="src-aud-btn" id="src-aud-play" title="Play / Pause">
                 <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
               </button>
               <span class="src-aud-tc" id="src-aud-tc">0:00 / --:--</span>
               <button type="button" class="src-aud-btn mute" id="src-aud-mute" title="Mute">
                 <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 010 7"/></svg>
               </button>
             </div>
             <audio src="${url}" autoplay preload="auto" style="display:none"></audio>
           </div>`
        : `<div class="src-prev-media"><video src="${url}" controls autoplay playsinline preload="auto"></video></div>`;

    ov.innerHTML = `
      <div class="src-prev-bar">
        <span class="src-prev-name" title="${escHtml(item.name || label)}">${escHtml(label)}</span>
        <button type="button" class="src-prev-add" id="src-prev-add-btn" title="Add to timeline at playhead (or double-click item)">Add</button>
        <button type="button" class="src-prev-close" id="src-prev-close-btn" title="Close preview (Esc)">×</button>
      </div>
      ${bodyHtml}
    `;
    ov.style.display = 'flex';
    ov.querySelector('#src-prev-close-btn')?.addEventListener('click', e => { e.stopPropagation(); closeSourcePreview(); });
    ov.querySelector('#src-prev-add-btn')?.addEventListener('click', e => {
      e.stopPropagation();
      addMediaItemToTimeline(item, opts);
      closeSourcePreview();
    });
    // Fallback if proxy fails or video format needs raw stream
    const vidEl = ov.querySelector('video');
    if (vidEl && url.includes('&proxy=1')) {
      vidEl.addEventListener('error', () => {
        if (!vidEl.dataset.rawRetry) {
          vidEl.dataset.rawRetry = '1';
          vidEl.src = url.replace('&proxy=1', '');
        }
      }, { once: true });
    }
    if (kind === 'audio') {
      const audEl = ov.querySelector('audio');
      const playBtn = ov.querySelector('#src-aud-play');
      const muteBtn = ov.querySelector('#src-aud-mute');
      const tcEl = ov.querySelector('#src-aud-tc');
      const phEl = ov.querySelector('#src-aud-ph');
      const wfStage = ov.querySelector('#src-aud-stage');
      const fmtSec = s => {
        if (!Number.isFinite(s) || s < 0) return '--:--';
        const m = Math.floor(s / 60), r = Math.floor(s % 60);
        return `${m}:${String(r).padStart(2, '0')}`;
      };
      const playIco = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4v16l13-8L7 4z"/></svg>';
      const pauseIco = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
      const syncAudUi = () => {
        if (!audEl || !ov.isConnected) return;
        const d = Number.isFinite(audEl.duration) ? audEl.duration : 0;
        const c = audEl.currentTime || 0;
        if (tcEl) tcEl.textContent = `${fmtSec(c)} / ${d > 0 ? fmtSec(d) : '--:--'}`;
        if (phEl) phEl.style.left = d > 0 ? `${Math.min(100, (c / d) * 100).toFixed(2)}%` : '0%';
        if (playBtn) playBtn.innerHTML = audEl.paused ? playIco : pauseIco;
      };
      let rafAud = 0;
      const loopAud = () => {
        if (!audEl || ov.style.display === 'none' || !audEl.isConnected) return;
        syncAudUi();
        if (!audEl.paused) rafAud = requestAnimationFrame(loopAud);
      };
      audEl?.addEventListener('play', () => { cancelAnimationFrame(rafAud); loopAud(); });
      audEl?.addEventListener('pause', syncAudUi);
      audEl?.addEventListener('loadedmetadata', syncAudUi);
      audEl?.addEventListener('timeupdate', syncAudUi);
      audEl?.addEventListener('ended', syncAudUi);
      playBtn?.addEventListener('click', e => {
        e.stopPropagation();
        if (!audEl) return;
        if (audEl.paused) audEl.play().catch(() => {});
        else audEl.pause();
      });
      muteBtn?.addEventListener('click', e => {
        e.stopPropagation();
        if (!audEl) return;
        audEl.muted = !audEl.muted;
        muteBtn.classList.toggle('is-muted', audEl.muted);
      });
      wfStage?.addEventListener('pointerdown', e => {
        if (!audEl || !Number.isFinite(audEl.duration) || audEl.duration <= 0) return;
        const seekAt = ev => {
          const r = wfStage.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
          audEl.currentTime = frac * audEl.duration;
          syncAudUi();
        };
        seekAt(e);
        const onMv = ev => seekAt(ev);
        const onUp = () => { window.removeEventListener('pointermove', onMv); window.removeEventListener('pointerup', onUp); };
        window.addEventListener('pointermove', onMv);
        window.addEventListener('pointerup', onUp);
      });
      if (typeof S.fetchClipWave === 'function') {
        S.fetchClipWave(item.src).then(data => {
          const box = ov.querySelector('#src-prev-wave');
          if (box && data?.peaks?.length) box.innerHTML = _drawPeakBarsSvg(data.peaks, '#00c1cd', 96);
        }).catch(() => {});
      }
    }
  }

  function renderMedia() {
    if (!S.state.project) return;
    const list = document.getElementById('media-list');
    if (!list) return;
    const q = (document.getElementById('media-search')?.value || '').toLowerCase().trim();
    const cat = S.state.project.catalog || [];
    const rawCamPath = S.state.project.meta?.raw_cam || '';
    const hasRawCam = !!rawCamPath;
    const camName = rawCamPath ? cleanLabel(rawCamPath.split(/[\\/]/).pop()) : 'Secondary Video';
    const usedSrcs = S.getUsedMediaSrcs();
    syncMediaRail(cat);
    list.innerHTML = '';

    // When viewing "All", show the actual project media thumbnails right away (no duplicate folder rows — folders live in the left rail!)
    if (mediaFilter === 'all' && !q) {
      if (hasRawCam) {
        const sepC = document.createElement('div');
        sepC.className = 'media-grid-subhead';
        sepC.textContent = 'Facecam / Main';
        list.appendChild(sepC);
        list.appendChild(makeWebcamTile());
      }
      if (pinnedFolders.length) {
        const sepP = document.createElement('div');
        sepP.className = 'media-grid-subhead';
        sepP.textContent = 'Pinned';
        list.appendChild(sepP);
        for (const pf of pinnedFolders) {
          const el = document.createElement('div');
          el.className = 'folder-row';
          el.title = pf.path;
          el.innerHTML = `<span class="folder-ico-sm">${FOLDER_SVG}</span><span class="folder-name">${escHtml(pf.label)}</span><span class="folder-cnt">${pf.exists ? pf.count : '!'}</span>`;
          el.addEventListener('click', () => setMediaFilter(`pin:${pf.id}`));
          list.appendChild(el);
        }
      }
      if (cat.length) {
        const sepM = document.createElement('div');
        sepM.className = 'media-grid-subhead';
        sepM.textContent = `Project Media (${cat.length})`;
        list.appendChild(sepM);
      }
    }

    // Only match the actual secondary clip filename on search (All+no-search already shows it above)
    if (hasRawCam && q && camName.toLowerCase().includes(q) && mediaFilter === 'all') {
      list.appendChild(makeWebcamTile());
    }

    const activePin = mediaFilter.startsWith('pin:')
      ? pinnedFolders.find(f => `pin:${f.id}` === mediaFilter)
      : null;
    let sourceItems = activePin ? (activePin.items || []) : cat;

    list.classList.toggle('is-list', S.state.mediaView === 'list');

    // Preserve real subfolder hierarchy inside pinned folders (e.g. EDIT-LIBRARY -> MEMES / MUSIC / SFX -> subfolders)
    if (activePin) {
      const prefix = pinSubPath ? pinSubPath.replace(/\/+$/, '') + '/' : '';
      const subCounts = new Map();
      const directFiles = [];
      for (const it of (activePin.items || [])) {
        const rel = String(it.rel || it.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (q) {
          // Search recursively within current folder scope
          if (prefix && !rel.startsWith(prefix)) continue;
          directFiles.push(it);
          continue;
        }
        if (prefix && !rel.startsWith(prefix)) continue;
        const rest = prefix ? rel.slice(prefix.length) : rel;
        const slash = rest.indexOf('/');
        if (slash >= 0) {
          const folderName = rest.slice(0, slash);
          if (folderName) subCounts.set(folderName, (subCounts.get(folderName) || 0) + 1);
        } else {
          directFiles.push(it);
        }
      }
      // Breadcrumb header (clickable back to parent/root)
      if (pinSubPath) {
        const crumb = document.createElement('div');
        crumb.className = 'pin-crumb-bar';
        const parts = pinSubPath.split('/').filter(Boolean);
        const upPath = parts.slice(0, -1).join('/');
        crumb.innerHTML = `<button type="button" class="pin-crumb-back" title="Up one folder">←</button>`
          + `<span class="pin-crumb-path">`
          + `<button type="button" class="pin-crumb-seg" data-sub="">${escHtml(activePin.label)}</button>`
          + parts.map((seg, i) => ` <span class="pin-crumb-sep">/</span> <button type="button" class="pin-crumb-seg" data-sub="${escHtml(parts.slice(0, i + 1).join('/'))}">${escHtml(seg)}</button>`).join('')
          + `</span>`;
        crumb.querySelector('.pin-crumb-back')?.addEventListener('click', () => { pinSubPath = upPath; renderMedia(); });
        crumb.querySelectorAll('.pin-crumb-seg').forEach(b => {
          b.addEventListener('click', () => { pinSubPath = b.dataset.sub || ''; renderMedia(); });
        });
        list.appendChild(crumb);
      }
      // Render subfolders first (matching CapCut/native media explorer order)
      if (!q && subCounts.size > 0) {
        const folderWrap = [...subCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        for (const [fname, fcnt] of folderWrap) {
          const fel = document.createElement('div');
          fel.className = 'folder-row';
          fel.title = fname;
          fel.innerHTML = `<span class="folder-ico-sm">${FOLDER_SVG}</span><span class="folder-name">${escHtml(fname)}</span><span class="folder-cnt">${fcnt}</span>`;
          fel.addEventListener('click', () => { pinSubPath = prefix + fname; renderMedia(); });
          list.appendChild(fel);
        }
      }
      sourceItems = directFiles;
    }

    const sortedCat = [...sourceItems].sort((x, y) => {
      if (S.state.mediaSort === 'size') return (y.size || 0) - (x.size || 0);
      if (S.state.mediaSort === 'kind') return (x.kind || '').localeCompare(y.kind || '') || (x.name || '').localeCompare(y.name || '');
      return (x.name || '').localeCompare(y.name || '');
    });
    for (const item of sortedCat) {
      if (!activePin && mediaFilter !== 'all' && item.group !== mediaFilter) continue;
      if (q && !(item.name || '').toLowerCase().includes(q)) continue;
      const isUsed = usedSrcs.has(item.src);
      const el = document.createElement('div');
      el.className = 'media-tile'; el.title = item.name || ''; el.draggable = true;
      const miniWaveSvg = (seedStr, color = '#00cedb', bars = 18) => {
        let h = 2166136261;
        for (let i = 0; i < seedStr.length; i++) { h ^= seedStr.charCodeAt(i); h = Math.imul(h, 16777619); }
        let rects = '';
        for (let i = 0; i < bars; i++) {
          h = Math.imul(h ^ (i * 37), 16777619);
          const v = 0.22 + ((h >>> 0) % 78) / 100;
          const bh = Math.round(v * 20);
          const y = Math.round((24 - bh) / 2);
          rects += `<rect x="${i * 4}" y="${y}" width="2.4" height="${bh}" rx="1" fill="${color}" opacity="${(0.55 + v * 0.45).toFixed(2)}"/>`;
        }
        return `<svg class="mini-wave-svg" viewBox="0 0 ${bars * 4} 24" preserveAspectRatio="none">${rects}</svg>`;
      };
      el.innerHTML = (item.kind === 'audio'
        ? `<div class="audio-ph audio-wave-ph">${miniWaveSvg(item.src || item.name || 'a', '#00cedb', 22)}</div><div class="t-name">${escHtml(cleanLabel(item.name))}</div>`
        : `<img src="/api/thumb?src=${encodeURIComponent(item.src)}&t=${item.kind === 'photo' ? 0 : 12}&w=200" loading="lazy" alt=""><div class="t-name">${escHtml(cleanLabel(item.name))}</div>`)
        + (isUsed ? '<span class="added-badge">Added</span>' : '')
        + `<button type="button" class="media-quick-add" title="Add to timeline (or double-click)">+</button>`;
      const img = el.querySelector('img');
      if (img) attachImgFallback(img);

      el.addEventListener('dragstart', e => {
        if (item.kind === 'audio') e.dataTransfer.setData('application/cocut-audio', JSON.stringify(item));
        else e.dataTransfer.setData('application/cocut-media', JSON.stringify(item));
      });
      if (item.kind === 'video' && img) {
        let lastT = -1;
        el.addEventListener('mousemove', e => {
          if (img.dataset.fallbackApplied || !img.isConnected) return;
          const r = el.getBoundingClientRect();
          const t = Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * 60 / 4) * 4 + 2;
          if (t !== lastT) { lastT = t; img.src = `/api/thumb?src=${encodeURIComponent(item.src)}&t=${t}&w=200`; }
        });
      }
      el.querySelector('.media-quick-add')?.addEventListener('click', e => {
        e.stopPropagation();
        addMediaItemToTimeline(item, { audioTrack: 'music' });
      });
      el.addEventListener('click', () => {
        openSourcePreview(item, { audioTrack: 'music', cardEl: el });
      });
      el.addEventListener('dblclick', e => {
        e.stopPropagation();
        addMediaItemToTimeline(item, { audioTrack: 'music' });
        closeSourcePreview();
      });
      list.appendChild(el);
    }
  }

  function _drawPeakBarsSvg(peaks, color = '#00cedb', bars = 30) {
    let rects = '';
    for (let i = 0; i < bars; i++) {
      const idx = Math.min(peaks.length - 1, Math.floor((i / bars) * peaks.length));
      const v = Math.max(0.08, Math.min(1, Number(peaks[idx]) || 0));
      const bh = Math.max(2, Math.round(v * 20));
      const y = Math.round((22 - bh) / 2);
      rects += `<rect x="${i * 4}" y="${y}" width="2.4" height="${bh}" rx="1" fill="${color}" opacity="${(0.5 + v * 0.5).toFixed(2)}"/>`;
    }
    return `<svg class="mini-wave-svg" viewBox="0 0 ${bars * 4} 22" preserveAspectRatio="none">${rects}</svg>`;
  }

  function _fallbackWaveSvg(seedStr, color = '#00cedb', bars = 30) {
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) { h ^= seedStr.charCodeAt(i); h = Math.imul(h, 16777619); }
    let rects = '';
    for (let i = 0; i < bars; i++) {
      h = Math.imul(h ^ (i * 41), 16777619);
      const v = 0.16 + ((h >>> 0) % 72) / 100;
      const bh = Math.max(2, Math.round(v * 20));
      const y = Math.round((22 - bh) / 2);
      rects += `<rect x="${i * 4}" y="${y}" width="2.4" height="${bh}" rx="1" fill="${color}" opacity="${(0.45 + v * 0.5).toFixed(2)}"/>`;
    }
    return `<svg class="mini-wave-svg" viewBox="0 0 ${bars * 4} 22" preserveAspectRatio="none">${rects}</svg>`;
  }

  function renderLibrary() {
    const moodsEl = document.getElementById('lib-moods');
    const listEl = document.getElementById('lib-list');
    const clipsRailBtn = document.getElementById('audio-rail-clips');
    const q = (document.getElementById('lib-search')?.value || '').toLowerCase().trim();
    const lib = S.state.library || { music: [], sfx: [], memes: [] };
    const hasClips = Array.isArray(lib.memes) && lib.memes.length > 0;
    if (clipsRailBtn) clipsRailBtn.style.display = hasClips ? '' : 'none';
    if (!hasClips && libMode === 'memes') libMode = 'music';
    document.querySelectorAll('#audio-rail .lib-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.lib === libMode));

    if (!moodsEl || !listEl) return;
    moodsEl.innerHTML = '';
    if (libMode === 'music') {
      const moods = ['all', ...new Set((lib.music || []).map(m => m.mood).filter(Boolean))];
      for (const md of moods) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pill' + (libMood === md ? ' active' : '');
        b.textContent = md === 'all' ? 'All' : md;
        b.addEventListener('click', () => { libMood = md; renderLibrary(); });
        moodsEl.appendChild(b);
      }
    } else if (libMode === 'sfx') {
      const groups = ['all', ...new Set((lib.sfx || []).map(s => s.group).filter(Boolean))];
      if (!groups.includes(libSfxGroup)) libSfxGroup = 'all';
      for (const gr of groups) {
        const cnt = gr === 'all' ? (lib.sfx || []).length : (lib.sfx || []).filter(s => s.group === gr).length;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pill' + (libSfxGroup === gr ? ' active' : '');
        b.textContent = gr === 'all' ? `All (${cnt})` : `${gr} (${cnt})`;
        b.addEventListener('click', () => { libSfxGroup = gr; renderLibrary(); });
        moodsEl.appendChild(b);
      }
    }

    listEl.innerHTML = '';
    listEl.classList.toggle('lib-video-grid', libMode === 'memes');
    const items = (lib[libMode] || []).filter(it => {
      if (libMode === 'music' && libMood !== 'all' && it.mood !== libMood) return false;
      if (libMode === 'sfx' && libSfxGroup !== 'all' && it.group !== libSfxGroup) return false;
      if (q && !(it.name || '').toLowerCase().includes(q) && !(it.group || '').toLowerCase().includes(q)) return false;
      return true;
    });
    const renderLimit = (libMode === 'sfx' && libSfxGroup === 'all' && !q) ? 200 : items.length;
    for (const it of items.slice(0, renderLimit)) {
      if (libMode === 'memes') {
        const tile = document.createElement('div');
        tile.className = 'media-tile lib-vid-tile';
        tile.draggable = true;
        tile.title = it.name || '';
        tile.innerHTML = `<img src="/api/thumb?src=${encodeURIComponent(it.src)}&t=1&w=200" loading="lazy" alt=""><div class="t-name">${escHtml(it.name)}</div><button type="button" class="media-quick-add" title="Add to timeline (or double-click)">+</button>`;
        const img = tile.querySelector('img');
        if (img) attachImgFallback(img);
        let lastScrubMs = 0;
        tile.addEventListener('mousemove', e => {
          if (!img || img.dataset.fallbackApplied || !img.isConnected) return;
          const now = performance.now();
          if (now - lastScrubMs < 140) return;
          lastScrubMs = now;
          const r = tile.getBoundingClientRect();
          const t = Math.max(0, Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * 12));
          if (img.dataset.t != String(t)) { img.dataset.t = String(t); img.src = `/api/thumb?src=${encodeURIComponent(it.src)}&t=${t}&w=200`; }
        });
        tile.addEventListener('dragstart', e => {
          e.dataTransfer.setData('application/cocut-media', JSON.stringify({ src: it.src, kind: 'video', name: it.name }));
        });
        const clipItem = { src: it.src, kind: 'video', name: it.name };
        tile.querySelector('.media-quick-add')?.addEventListener('click', e => {
          e.stopPropagation();
          addMediaItemToTimeline(clipItem, { allowSwap: false, audioBed: true, note: it.name });
        });
        tile.addEventListener('click', () => {
          openSourcePreview(clipItem, { allowSwap: false, audioBed: true, note: it.name, cardEl: tile });
        });
        tile.addEventListener('dblclick', e => {
          e.stopPropagation();
          addMediaItemToTimeline(clipItem, { allowSwap: false, audioBed: true, note: it.name });
          closeSourcePreview();
        });
        listEl.appendChild(tile);
        continue;
      }
      const row = document.createElement('div');
      const url = `/api/media?src=${encodeURIComponent(it.src)}`;
      const isPlaying = previewAud.dataset.src === url && !previewAud.paused;
      row.className = 'lib-row lib-aud-card' + (isPlaying ? ' is-playing' : '');
      row.draggable = true;
      const tag = it.mood ? it.mood : (it.group || 'Audio');
      const coverSvg = libMode === 'sfx'
        ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 12h2M8 8v8M12 5v14M16 9v6M20 12h-1"/></svg>'
        : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
      row.innerHTML = `<button type="button" class="lib-play" title="Play / Pause inline"><span class="lib-note-ico">${coverSvg}</span><span class="lib-play-ico">${isPlaying ? '❚❚' : '▶'}</span></button>`
        + `<div class="lib-aud-body">`
        + `<div class="lib-aud-top"><span class="lib-name" title="${escHtml(it.name)}">${escHtml(it.name)}</span></div>`
        + `<div class="lib-aud-sub"><span class="lib-tag" title="${escHtml(tag)}">${escHtml(tag)}</span></div>`
        + `</div>`
        + `<button type="button" class="lib-add-btn" title="Add to timeline (or double-click)">+</button>`;
      row.addEventListener('dragstart', e => {
        e.dataTransfer.setData('application/cocut-audio', JSON.stringify({ src: it.src, kind: libMode, name: it.name }));
      });
      const playIco = row.querySelector('.lib-play-ico');
      const togglePlayInline = () => {
        if (previewAud.dataset.src === url && !previewAud.paused) {
          previewAud.pause();
          row.classList.remove('is-playing');
          if (playIco) playIco.textContent = '▶';
          return;
        }
        listEl.querySelectorAll('.lib-aud-card.is-playing').forEach(r2 => {
          r2.classList.remove('is-playing');
          const b2 = r2.querySelector('.lib-play-ico'); if (b2) b2.textContent = '▶';
        });
        previewAud.src = url; previewAud.dataset.src = url; previewAud.volume = 0.6;
        previewAud.onended = () => { row.classList.remove('is-playing'); if (playIco) playIco.textContent = '▶'; };
        previewAud.play().catch(() => {});
        row.classList.add('is-playing');
        if (playIco) playIco.textContent = '❚❚';
      };
      row.querySelector('.lib-play')?.addEventListener('click', e => { e.stopPropagation(); togglePlayInline(); });
      row.querySelector('.lib-add-btn')?.addEventListener('click', e => {
        e.stopPropagation();
        addAudioToTrack(it.src, S.state.playhead, libMode);
      });
      // Single click opens preview right inside the main video preview box (#preview-stage)
      row.addEventListener('click', () => {
        openSourcePreview({ src: it.src, kind: 'audio', name: it.name }, { audioTrack: libMode, cardEl: row });
      });
      row.addEventListener('dblclick', e => {
        e.stopPropagation();
        addAudioToTrack(it.src, S.state.playhead, libMode);
        closeSourcePreview();
      });
      listEl.appendChild(row);
    }
    if (items.length > renderLimit) {
      const more = document.createElement('div');
      more.className = 'muted small';
      more.style.cssText = 'padding:8px 6px;text-align:center;';
      more.textContent = `Showing first ${renderLimit} of ${items.length} — pick a folder chip or search to narrow down.`;
      listEl.appendChild(more);
    }
    if ((libMode === 'music' || libMode === 'sfx') && q.length >= 2) {
      const ovBtn = document.createElement('button');
      ovBtn.type = 'button';
      ovBtn.className = 'btn-soft';
      ovBtn.style.cssText = 'width:100%;margin:8px 0 4px;padding:7px 10px;font-size:11px;';
      ovBtn.textContent = `Search Openverse (free CC0) for "${q}"`;
      ovBtn.addEventListener('click', async () => {
        ovBtn.disabled = true;
        ovBtn.textContent = 'Searching Openverse...';
        try {
          const r = await fetch(`/api/openverse/search?q=${encodeURIComponent(q)}&limit=8&cc0=1`);
          const j = await r.json().catch(() => ({}));
          if (!j.ok || !(j.results || []).length) {
            ovBtn.textContent = 'No CC0 results found on Openverse';
            return;
          }
          ovBtn.remove();
          const hdr = document.createElement('div');
          hdr.className = 'media-grid-subhead';
          hdr.textContent = `Openverse CC0 (${j.results.length})`;
          listEl.appendChild(hdr);
          for (const oi of j.results) {
            if (!oi.url) continue;
            const r2 = document.createElement('div');
            r2.className = 'lib-row lib-aud-card';
            const durTxt = oi.duration_s ? `${oi.duration_s.toFixed(1)}s` : '';
            r2.innerHTML = `<button type="button" class="lib-play" title="Play Openverse preview"><span class="lib-note-ico">CC0</span><span class="lib-play-ico">▶</span></button>`
              + `<div class="lib-aud-body"><div class="lib-aud-top"><span class="lib-name" title="${escHtml(oi.title)}">${escHtml(oi.title)}</span></div>`
              + `<div class="lib-aud-sub"><span class="lib-tag">${escHtml([oi.source || 'Openverse', durTxt].filter(Boolean).join(' · '))}</span></div></div>`
              + `<a class="lib-add-btn" href="${escHtml(oi.url)}" target="_blank" rel="noopener" title="Open / download audio">↓</a>`;
            const ico = r2.querySelector('.lib-play-ico');
            const toggleOv = () => {
              if (previewAud.dataset.src === oi.url && !previewAud.paused) {
                previewAud.pause(); r2.classList.remove('is-playing'); if (ico) ico.textContent = '▶'; return;
              }
              listEl.querySelectorAll('.lib-aud-card.is-playing').forEach(x => { x.classList.remove('is-playing'); const bi = x.querySelector('.lib-play-ico'); if (bi) bi.textContent = '▶'; });
              previewAud.src = oi.url; previewAud.dataset.src = oi.url; previewAud.volume = 0.6;
              previewAud.onended = () => { r2.classList.remove('is-playing'); if (ico) ico.textContent = '▶'; };
              previewAud.play().catch(() => {});
              r2.classList.add('is-playing'); if (ico) ico.textContent = '❚❚';
            };
            r2.querySelector('.lib-play')?.addEventListener('click', e => { e.stopPropagation(); toggleOv(); });
            r2.addEventListener('click', e => {
              if (e.target.tagName !== 'A') {
                openSourcePreview({ src: oi.url, url: oi.url, kind: 'audio', name: oi.title }, { audioTrack: libMode, cardEl: r2 });
              }
            });
            listEl.appendChild(r2);
          }
        } catch {
          ovBtn.textContent = 'Openverse search failed';
        }
      });
      listEl.appendChild(ovBtn);
    }
  }

  async function addAudioToTrack(src, atSec, trackType = 'music', laneId = null) {
    try {
      const res = await fetch('/api/music/add_path', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) { S.showToast(j.error || 'Could not load audio'); return; }
      const key = trackType === 'sfx' ? 'sfx_clips' : 'music_clips';
      const lane = laneId || S.defaultLaneFor(trackType);
      S.mutate(p => {
        if (!Array.isArray(p[key])) p[key] = [];
        p[key].push({ id: (trackType === 'sfx' ? 'sfx_' : 'mus_') + Date.now(), src: j.src, lane, tl_start: S.round2(atSec), in: 0, dur: j.duration, gain_db: 0, fade_in_s: trackType === 'sfx' ? 0 : 1.5, fade_out_s: trackType === 'sfx' ? 0 : 2.0, keyframes: [] });
      }, 'edit');
      S.showToast(`Added ${j.name} (${j.duration}s)`);
    } catch (err) {
      S.showToast('Audio load failed: ' + (err.message || err));
    }
  }

  async function uploadAudioFile(file, atSec, trackType = 'music', laneId = null) {
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(`/api/upload_audio?filename=${encodeURIComponent(file.name)}`, { method: 'POST', body: buf });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) { S.showToast(j.error || 'Upload failed'); return; }
      const key = trackType === 'sfx' ? 'sfx_clips' : 'music_clips';
      const lane = laneId || S.defaultLaneFor(trackType);
      S.mutate(p => {
        if (!Array.isArray(p[key])) p[key] = [];
        p[key].push({ id: (trackType === 'sfx' ? 'sfx_' : 'mus_') + Date.now(), src: j.src, lane, tl_start: S.round2(atSec), in: 0, dur: j.duration, gain_db: 0, fade_in_s: trackType === 'sfx' ? 0 : 1.5, fade_out_s: trackType === 'sfx' ? 0 : 2.0, keyframes: [] });
      }, 'edit');
      S.showToast(`Uploaded ${j.name}`);
    } catch (err) {
      S.showToast('Audio upload failed: ' + (err.message || err));
    }
  }

  // Anchor-linked ripple helper: shifts downstream shots and (when linkage is ON) linked overlays/SFX (leaves music unlinked)
  function rippleShiftAfter(p, cutStart, cutEnd) {
    const dur = S.round2(cutEnd - cutStart);
    if (dur <= 0.01) return;
    for (const sh of (p.shots || [])) {
      if (sh.at >= cutEnd - 0.01) sh.at = S.round2(Math.max(0, sh.at - dur));
    }
    if (!S.state.linkage) return;
    p.pip_windows = (p.pip_windows || []).filter(pw => !(pw.vo_s >= cutStart - 0.01 && pw.vo_e <= cutEnd + 0.01)).map(pw => {
      if (pw.vo_s >= cutEnd - 0.01) { pw.vo_s = S.round2(pw.vo_s - dur); pw.vo_e = S.round2(pw.vo_e - dur); }
      else if (pw.vo_s < cutStart && pw.vo_e > cutEnd) { pw.vo_e = S.round2(pw.vo_e - dur); }
      return pw;
    });
    p.texts = (p.texts || []).filter(tx => !(tx.start >= cutStart - 0.01 && tx.end <= cutEnd + 0.01)).map(tx => {
      if (tx.start >= cutEnd - 0.01) { tx.start = S.round2(tx.start - dur); tx.end = S.round2(tx.end - dur); }
      else if (tx.start < cutStart && tx.end > cutEnd) { tx.end = S.round2(tx.end - dur); }
      return tx;
    });
    p.inserts = (p.inserts || []).filter(ins => !(ins.vo_at >= cutStart - 0.01 && ins.vo_at < cutEnd)).map(ins => {
      if (ins.vo_at >= cutEnd - 0.01) ins.vo_at = S.round2(ins.vo_at - dur);
      return ins;
    });
    p.sfx_clips = (p.sfx_clips || []).filter(sc => !(sc.tl_start >= cutStart - 0.01 && sc.tl_start + sc.dur <= cutEnd + 0.01)).map(sc => {
      if (sc.tl_start >= cutEnd - 0.01) sc.tl_start = S.round2(sc.tl_start - dur);
      return sc;
    });
  }

  function splitAtPlayhead() {
    const t = S.round2(S.state.playhead);
    const sel = S.state.selected;
    if (sel?.type === 'music' || sel?.type === 'sfx' || sel?.type === 'vo') {
      const key = ARR_MAP[sel.type];
      const clip = (S.state.project?.[key] || []).find(x => x.id === sel.id);
      if (clip && isSelectedLocked(sel.type, clip)) { S.showToast('Layer is locked'); return; }
      if (clip && t > clip.tl_start + 0.15 && t < clip.tl_start + clip.dur - 0.15) {
        const leftDur = S.round2(t - clip.tl_start), rightDur = S.round2(clip.dur - leftDur);
        const newId = (sel.type === 'sfx' ? 'sfx_' : (sel.type === 'vo' ? 'vo_' : 'mus_')) + Date.now();
        S.mutate(p => {
          const orig = p[key].find(x => x.id === clip.id); if (!orig) return;
          const origFo = Number(orig.fade_out_s || 0);
          orig.dur = leftDur;
          orig.fade_out_s = 0;
          p[key].push({ ...JSON.parse(JSON.stringify(orig)), id: newId, tl_start: t, in: S.round2((orig.in || 0) + leftDur), dur: rightDur, fade_in_s: 0, fade_out_s: origFo });
        }, 'edit');
        S.selectSingle(sel.type, newId); S.showToast(`Split ${sel.type.toUpperCase()}`);
        return;
      }
    }
    if (sel?.type === 'pip') {
      const pw = (S.state.project?.pip_windows || []).find(x => x.id === sel.id);
      if (pw && isSelectedLocked('pip', pw)) { S.showToast('Layer is locked'); return; }
      if (pw && t > pw.vo_s + 0.25 && t < pw.vo_e - 0.25) {
        const newId = 'pip_' + Date.now();
        S.mutate(p => {
          const orig = p.pip_windows.find(x => x.id === pw.id); if (!orig) return;
          const oldEnd = orig.vo_e; orig.vo_e = t;
          p.pip_windows.push({ ...JSON.parse(JSON.stringify(orig)), id: newId, vo_s: t, vo_e: oldEnd });
        }, 'edit');
        S.state.selected = { type: 'pip', id: newId }; S.showToast('Split webcam');
        return;
      }
    }
    if (sel?.type === 'text') {
      const tx = (S.state.project?.texts || []).find(x => x.id === sel.id);
      if (tx && isSelectedLocked('text', tx)) { S.showToast('Layer is locked'); return; }
      if (tx && t > tx.start + 0.2 && t < tx.end - 0.2) {
        const newId = 'tx_' + Date.now();
        S.mutate(p => {
          const orig = p.texts.find(x => x.id === tx.id); if (!orig) return;
          const oldEnd = orig.end; orig.end = t;
          p.texts.push({ ...orig, id: newId, start: t, end: oldEnd });
        }, 'edit');
        S.state.selected = { type: 'text', id: newId }; S.showToast('Split text');
        return;
      }
    }
    if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
    const info = S.shotAt(t); if (!info) return;
    if (t - info.start < 0.25 || info.end - t < 0.25) { S.showToast('Move playhead inside a clip'); return; }
    const s = info.shot;
    S.mutate(p => { p.shots.push({ id: 'shot_'+Date.now(), at: t, kind: s.kind, ...(s.src?{src:s.src}:{}), ...(s.kind==='video'?{in:S.round2((s.in||0)+(t-info.start)*(s.speed||1)),speed:s.speed||1,audio_bed:!!s.audio_bed}:{zoom:s.zoom||1.06}), transition:'none', fade_in_s:0, fade_out_s:0, note:'' }); }, 'edit');
    S.showToast('Split');
  }

  function splitAllAtPlayhead() {
    const t = S.round2(S.state.playhead);
    let splits = 0;
    const stamp = Date.now();
    S.mutate(p => {
      if (!S.state.lockedLanes.has('main')) {
        const shots = p.shots || [];
        const idx = shots.findIndex((sh, i) => t > sh.at + 0.25 && t < (i + 1 < shots.length ? shots[i + 1].at : S.totalDuration()) - 0.25);
        if (idx >= 0) {
          const s = shots[idx];
          p.shots.push({ id: `shot_${stamp}_m`, at: t, kind: s.kind, ...(s.src ? { src: s.src } : {}), ...(s.kind === 'video' ? { in: S.round2((s.in || 0) + (t - s.at) * (s.speed || 1)), speed: s.speed || 1, audio_bed: !!s.audio_bed } : { zoom: s.zoom || 1.06 }), transition: 'none', fade_in_s: 0, fade_out_s: 0, note: '' });
          splits++;
        }
      }
      (p.pip_windows || []).slice().forEach((pw, i) => {
        if (S.state.lockedLanes.has(pw.lane || 'ov_cam')) return;
        if (t > pw.vo_s + 0.25 && t < pw.vo_e - 0.25) {
          const oe = pw.vo_e; pw.vo_e = t;
          p.pip_windows.push({ ...JSON.parse(JSON.stringify(pw)), id: `pip_${stamp}_${i}`, vo_s: t, vo_e: oe });
          splits++;
        }
      });
      (p.texts || []).slice().forEach((tx, i) => {
        if (S.state.lockedLanes.has(tx.lane || 'ov_text')) return;
        if (t > tx.start + 0.2 && t < tx.end - 0.2) {
          const oe = tx.end; tx.end = t;
          p.texts.push({ ...JSON.parse(JSON.stringify(tx)), id: `tx_${stamp}_${i}`, start: t, end: oe });
          splits++;
        }
      });
      ['vo_clips', 'music_clips', 'sfx_clips'].forEach(key => {
        (p[key] || []).slice().forEach((c, i) => {
          const defLane = key === 'vo_clips' ? 'vo' : (key === 'sfx_clips' ? 'aud_2' : 'aud_1');
          if (S.state.lockedLanes.has(c.lane || defLane)) return;
          if (t > c.tl_start + 0.15 && t < c.tl_start + c.dur - 0.15) {
            const ld = S.round2(t - c.tl_start), rd = S.round2(c.dur - ld);
            c.dur = ld;
            p[key].push({ ...JSON.parse(JSON.stringify(c)), id: `${key[0]}_${stamp}_${i}`, tl_start: t, in: S.round2((c.in || 0) + ld), dur: rd, fade_in_s: 0 });
            splits++;
          }
        });
      });
    }, 'edit');
    S.showToast(splits > 0 ? `Split ${splits} clip${splits > 1 ? 's' : ''}` : 'No unlocked clips under playhead');
  }

  function closeAllGaps() {
    const p0 = S.state.project;
    if (!p0) return;
    let voMoved = 0, v1Moved = 0;
    const voLocked = S.state.lockedLanes.has('vo');
    const mainLocked = S.state.lockedLanes.has('main');
    if (voLocked && mainLocked) { S.showToast('Main A1 and V1 tracks are locked'); return; }

    S.mutate(p => {
      // Pack A1 Voiceover (vo_clips on lane 'vo') tightly from t = 0
      if (!voLocked && Array.isArray(p.vo_clips) && p.vo_clips.length) {
        const voMain = p.vo_clips
          .filter(c => (c.lane || 'vo') === 'vo' && !c.disabled)
          .sort((a, b) => (Number(a.tl_start) || 0) - (Number(b.tl_start) || 0));
        let cur = 0;
        for (const c of voMain) {
          const oldStart = Number(c.tl_start) || 0;
          const nextStart = S.round2(cur);
          if (Math.abs(oldStart - nextStart) > 0.005) voMoved++;
          c.tl_start = nextStart;
          cur += Math.max(0.05, Number(c.dur) || 0);
        }
      }
      // Pack V1 Main Video (shots on lane 'main') tightly from t = 0
      if (!mainLocked && Array.isArray(p.shots) && p.shots.length) {
        const mainShots = p.shots
          .filter(s => (s.lane || 'main') === 'main' && !s.disabled)
          .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
        const allMainSorted = p.shots
          .filter(s => (s.lane || 'main') === 'main')
          .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
        let cur = 0;
        for (const s of mainShots) {
          const oldAt = Number(s.at) || 0;
          const hasEnd = s.end !== undefined && s.end !== null;
          let dur = hasEnd ? (Number(s.end) - oldAt) : 0;
          if (!hasEnd) {
            const idx = allMainSorted.indexOf(s);
            const nextS = allMainSorted[idx + 1];
            dur = nextS ? ((Number(nextS.at) || 0) - oldAt) : Math.max(0.2, S.totalDuration() - oldAt);
          }
          dur = Math.max(0.05, dur);
          const nextAt = S.round2(cur);
          if (Math.abs(oldAt - nextAt) > 0.005) v1Moved++;
          s.at = nextAt;
          if (hasEnd) s.end = S.round2(nextAt + dur);
          cur += dur;
        }
      }
    }, 'edit');

    if (voMoved === 0 && v1Moved === 0) {
      S.showToast('No gaps to close on main A1 / V1');
    } else {
      const parts = [];
      if (voMoved) parts.push(`A1: ${voMoved} clip${voMoved === 1 ? '' : 's'}`);
      if (v1Moved) parts.push(`V1: ${v1Moved} shot${v1Moved === 1 ? '' : 's'}`);
      S.showToast(`Closed gaps (${parts.join(' · ')}) — Ctrl+Z to undo`);
    }
  }

  function rippleTrim(side) {
    if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
    const t = S.round2(S.state.playhead);
    const info = S.shotAt(t);
    if (!info) return;
    if (side === 'left') {
      if (t <= info.start + 0.2 || t >= info.end - 0.2) { S.showToast('Move playhead inside shot'); return; }
      const trimDur = S.round2(t - info.start);
      S.mutate(p => {
        const sh = p.shots.find(x => x.id === info.shot.id);
        if (!sh) return;
        if (sh.kind === 'video') sh.in = S.round2((sh.in || 0) + trimDur * (sh.speed || 1));
        rippleShiftAfter(p, info.start, t);
      }, 'edit');
      window.PreviewEngine.seek(info.start);
      S.showToast(`Ripple trimmed left (-${trimDur.toFixed(2)}s)`);
    } else {
      if (t <= info.start + 0.2 || t >= info.end - 0.2) { S.showToast('Move playhead inside shot'); return; }
      const trimDur = S.round2(info.end - t);
      S.mutate(p => {
        rippleShiftAfter(p, t, info.end);
      }, 'edit');
      S.showToast(`Ripple trimmed right (-${trimDur.toFixed(2)}s)`);
    }
  }

  function toggleDisableSelected() {
    const list = (S.state.selectedItems?.length ? S.state.selectedItems : (S.state.selected ? [S.state.selected] : [])).filter(x => x.type !== 'marker');
    if (!list.length) return;
    const findClip = ref => {
      const rec = S.getClipRecord?.(ref.type, ref.id);
      if (rec) return rec;
      const key = ARR_MAP[ref.type];
      return key ? (S.state.project?.[key] || []).find(x => x.id === ref.id) : null;
    };
    const first = findClip(list[0]);
    if (!first) return;
    const nextDisabled = !first.disabled;
    S.mutate(p => {
      for (const ref of list) {
        const key = ARR_MAP[ref.type]; if (!key) continue;
        const target = (p[key] || []).find(x => x.id === ref.id);
        if (target && !isSelectedLocked(ref.type, target)) target.disabled = nextDisabled;
      }
    }, 'edit');
    S.showToast(nextDisabled ? `Disabled ${list.length} clip${list.length > 1 ? 's' : ''}` : `Enabled ${list.length} clip${list.length > 1 ? 's' : ''}`);
  }

  function syncReverseButton() {
    const btn = document.getElementById('btn-reverse');
    if (!btn) return;
    const targets = getTargetShots();
    const isRev = targets.length > 0 && targets.some(sh => !!sh.reversed);
    btn.classList.toggle('active', isRev);
    btn.title = isRev ? 'Reverse ON — click to restore forward playback' : 'Toggle reverse playback on selected shot';
  }

  async function freezeFrameAtPlayhead() {
    if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
    const proj = S.state.project;
    if (!proj?.shots?.length) { S.showToast('No shot available to freeze'); return; }

    const t = S.round2(S.state.playhead);
    const info = S.shotAt(t);
    const selShot = S.state.selected?.type === 'shot' ? proj.shots.find(x => x.id === S.state.selected.id) : null;
    const shot = info?.shot || selShot;
    if (!shot) { S.showToast('Move playhead onto a shot to freeze'); return; }
    if (shot.kind === 'photo') { S.showToast('Playhead is already on a still image'); return; }

    const shotStart = info?.shot?.id === shot.id ? info.start : (shot.at || 0);
    const shotEnd = info?.shot?.id === shot.id ? info.end : S.totalDuration();
    const freezeAt = info?.shot?.id === shot.id ? t : S.round2(shotStart);

    // Resolve source timestamp inside the underlying video/cam file
    let time_s = 0;
    if (shot.kind === 'cam') {
      const mapped = S.voToRaw ? S.voToRaw(freezeAt) : null;
      time_s = S.round2(mapped != null ? mapped : freezeAt);
    } else {
      time_s = S.round2((shot.in || 0) + Math.max(0, freezeAt - shotStart) * (shot.speed || 1));
    }

    const src = shot.src || (shot.kind === 'cam' ? (proj.meta?.raw_cam || '') : '');
    const project_id = S.state.activeProjectId || proj.id;
    S.showToast('Extracting freeze frame…');
    try {
      const res = await fetch('/api/freeze_frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id, src, time_s }),
      });
      const j = await res.json();
      if (!j.ok || !j.src) {
        S.showToast(j.error || 'Freeze frame failed');
        return;
      }

      const freezeDur = 2.0;
      const stamp = Date.now();
      const freezeId = `shot_fz_${stamp}`;
      let insertAt = freezeAt;

      S.mutate(p => {
        const shots = p.shots || [];
        const origIdx = shots.findIndex(x => x.id === shot.id);
        if (origIdx < 0) return;
        const orig = shots[origIdx];
        const oStart = S.round2(orig.at);
        const oEnd = origIdx + 1 < shots.length ? S.round2(shots[origIdx + 1].at) : S.totalDuration();
        const isMid = freezeAt > oStart + 0.15 && freezeAt < oEnd - 0.15;

        const freezeShot = {
          id: freezeId,
          at: oStart,
          kind: 'photo',
          src: j.src,
          zoom: 1.0,
          transition: 'none',
          fade_in_s: 0,
          fade_out_s: 0,
          note: 'Freeze Frame',
        };

        if (isMid) {
          insertAt = freezeAt;
          freezeShot.at = insertAt;
          for (const sh of shots) {
            if (sh.at >= oEnd - 0.01) sh.at = S.round2(sh.at + freezeDur);
          }
          const contShot = JSON.parse(JSON.stringify(orig));
          contShot.id = `shot_${stamp}_cont`;
          contShot.at = S.round2(insertAt + freezeDur);
          if (contShot.kind === 'video') {
            contShot.in = S.round2((orig.in || 0) + (insertAt - oStart) * (orig.speed || 1));
          }
          contShot.transition = 'none';
          contShot.fade_in_s = 0;
          shots.push(freezeShot, contShot);
        } else if (freezeAt >= oEnd - 0.15) {
          insertAt = oEnd;
          freezeShot.at = insertAt;
          for (const sh of shots) {
            if (sh.at >= oEnd - 0.01) sh.at = S.round2(sh.at + freezeDur);
          }
          shots.push(freezeShot);
        } else {
          insertAt = oStart;
          freezeShot.at = insertAt;
          for (const sh of shots) {
            if (sh.at >= oStart - 0.01) sh.at = S.round2(sh.at + freezeDur);
          }
          shots.push(freezeShot);
        }
        shots.sort((a, b) => a.at - b.at);
      }, 'edit');

      S.selectSingle('shot', freezeId);
      window.PreviewEngine.seek(insertAt);
      S.showToast(`Freeze frame inserted (${freezeDur.toFixed(1)}s)`);
    } catch (err) {
      S.showToast('Freeze frame error: ' + err.message);
    }
  }

  function toggleReverseSelected() {
    if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
    const targets = getTargetShots();
    if (!targets.length) { S.showToast('No shot selected or at playhead'); return; }
    const ids = new Set(targets.map(x => x.id));
    const nextRev = !targets[0].reversed;
    S.mutate(p => {
      for (const sh of (p.shots || [])) {
        if (ids.has(sh.id)) sh.reversed = nextRev;
      }
    }, 'edit');
    syncReverseButton();
    S.showToast(`${nextRev ? 'Reverse ON' : 'Reverse OFF'} → ${targets.length} shot${targets.length > 1 ? 's' : ''}`);
  }

  function groupSelected() {
    const list = (S.state.selectedItems || []).filter(x => x.type !== 'marker');
    if (list.length < 2) { S.showToast('Select 2+ clips to group (Ctrl+Click)'); return; }
    const gid = 'grp_' + Date.now();
    S.mutate(p => {
      if (!Array.isArray(p.compound_groups)) p.compound_groups = [];
      p.compound_groups.push({ id: gid, name: `Group ${p.compound_groups.length + 1}`, members: list.map(x => ({ type: x.type, id: x.id })) });
    }, 'edit');
    S.showToast(`Grouped ${list.length} clips`);
  }

  function ungroupSelected() {
    const sel = S.state.selected; if (!sel) return;
    const grp = S.getGroupForClip(sel.type, sel.id);
    if (!grp) { S.showToast('Clip is not in a group'); return; }
    S.mutate(p => { p.compound_groups = (p.compound_groups || []).filter(g => g.id !== grp.id); }, 'edit');
    S.showToast('Ungrouped');
  }

  function copySelected() {
    const sel = S.state.selected; if (!sel || sel.type === 'marker') return;
    const key = ARR_MAP[sel.type]; if (!key) return;
    const item = (S.state.project?.[key] || []).find(x => x.id === sel.id);
    if (!item) return;
    const span = typeof S.getClipTimeSpan === 'function' ? S.getClipTimeSpan(sel.type, item) : null;
    const dur = span ? Math.max(0.1, S.round2(span.end - span.start)) : null;
    S.state.clipboard = { type: sel.type, data: JSON.parse(JSON.stringify(item)), dur };
    S.showToast(`Copied ${sel.type}${dur ? ` (${dur.toFixed(1)}s)` : ''}`);
  }

  function isLaneBusy(proj, laneId, s, e, eps = 0.02) {
    const hits = (a, b) => s < b - eps && e > a + eps;
    for (const sh of (proj.shots || [])) {
      if ((sh.lane || 'main') !== laneId) continue;
      const a = Number(sh.at || 0), b = sh.end !== undefined && sh.end !== null ? Number(sh.end) : a + 3;
      if (hits(a, b)) return true;
    }
    for (const tx of (proj.texts || [])) if ((tx.lane || 'ov_text') === laneId && hits(Number(tx.start || 0), Number(tx.end || 0))) return true;
    for (const pw of (proj.pip_windows || [])) if ((pw.lane || 'ov_cam') === laneId && hits(Number(pw.vo_s || 0), Number(pw.vo_e || 0))) return true;
    for (const g of (proj.graphics || [])) if ((g.lane || 'ov_graphics') === laneId && hits(Number(g.start || 0), Number(g.end || 0))) return true;
    for (const ins of (proj.inserts || [])) if ((ins.lane || 'ov_clips') === laneId && hits(Number(ins.vo_at || 0), Number(ins.vo_at || 0) + Number(ins.dur || 0))) return true;
    for (const mc of (proj.music_clips || [])) if ((mc.lane || 'aud_1') === laneId && hits(Number(mc.tl_start || 0), Number(mc.tl_start || 0) + Number(mc.dur || 0))) return true;
    for (const sc of (proj.sfx_clips || [])) if ((sc.lane || 'aud_2') === laneId && hits(Number(sc.tl_start || 0), Number(sc.tl_start || 0) + Number(sc.dur || 0))) return true;
    for (const vc of (proj.vo_clips || [])) if ((vc.lane || 'vo') === laneId && hits(Number(vc.tl_start || 0), Number(vc.tl_start || 0) + Number(vc.dur || 0))) return true;
    return false;
  }

  function pasteAtPlayhead() {
    const cb = S.state.clipboard; if (!cb) return;
    const t = S.round2(S.state.playhead);
    const tot = S.totalDuration();
    const d = JSON.parse(JSON.stringify(cb.data));
    const nid = `${cb.type}_${Date.now()}`;
    if (isSelectedLocked(cb.type, d)) { S.showToast('Layer is locked'); return; }
    const pDur = (cb.dur && cb.dur > 0.05) ? cb.dur : Math.max(0.2, Number(d.dur || ((d.end || d.vo_e || 0) - (d.start || d.vo_s || d.at || 0)) || 3.5));
    const tgtLane = d.lane || S.defaultLaneFor(cb.type);
    if (cb.type === 'vo') {
      if (isLaneBusy(S.state.project, 'vo', t, t + pDur)) { S.showToast('Blocked — would overlap existing A1 voiceover clip'); return; }
    } else if (S.state.project && isLaneBusy(S.state.project, tgtLane, t, t + pDur)) {
      const kind = (cb.type === 'music' || cb.type === 'sfx') ? 'aud' : 'ov';
      d.lane = S.addCustomLane(kind);
      S.showToast(`Placed on new layer (${d.lane}) to avoid overlap`);
    }
    S.mutate(p => {
      if (cb.type === 'vo' || cb.type === 'music' || cb.type === 'sfx') {
        d.id = nid; d.tl_start = t;
        p[ARR_MAP[cb.type]].push(d);
      } else if (cb.type === 'text') {
        const dur = (cb.dur && cb.dur > 0.05) ? cb.dur : Math.max(0.2, d.end - d.start);
        d.id = nid; d.start = t; d.end = S.round2(t + dur);
        p.texts.push(d);
      } else if (cb.type === 'graphic') {
        const dur = (cb.dur && cb.dur > 0.05) ? cb.dur : ((d.end || 0) - (d.start || 0) || 4);
        d.id = nid; d.start = t; d.end = S.round2(t + dur);
        if (!Array.isArray(p.graphics)) p.graphics = [];
        p.graphics.push(d);
      } else if (cb.type === 'pip') {
        const dur = (cb.dur && cb.dur > 0.05) ? cb.dur : Math.max(0.2, d.vo_e - d.vo_s);
        d.id = nid; d.vo_s = t; d.vo_e = S.round2(t + dur);
        p.pip_windows.push(d);
      } else if (cb.type === 'insert') {
        d.id = nid; d.vo_at = t;
        p.inserts.push(d);
      } else if (cb.type === 'shot') {
        const dur = (cb.dur && cb.dur > 0.05)
          ? cb.dur
          : ((d.end !== undefined && d.end !== null) ? Math.max(0.2, Number(d.end) - Number(d.at || 0)) : 4);
        d.id = nid; d.at = t; d.end = S.round2(t + dur);
        p.shots.push(d);
      }
    }, 'edit');
    S.state.selected = { type: cb.type, id: nid };
    S.showToast(`Pasted ${cb.type} @ ${S.fmtTime(t)}`);
  }

  function deleteSelected(ripple = false) {
    const multi = (S.state.selectedItems || []).filter(x => x.type !== 'marker');
    if (multi.length >= 2) {
      S.mutate(p => {
        for (const ref of multi) {
          const k = ARR_MAP[ref.type]; if (!k) continue;
          if (ref.type === 'shot' && p.shots.findIndex(x => x.id === ref.id) <= 0) continue;
          const it = (p[k] || []).find(x => x.id === ref.id);
          if (it && !isSelectedLocked(ref.type, it)) {
            const lane = it.lane || (ref.type === 'shot' ? '' : (ref.type === 'graphic' ? 'ov_graphics' : S.defaultLaneFor(ref.type)));
            p[k] = p[k].filter(x => x.id !== ref.id);
            cleanupAfterDelete(p, ref.type, ref.id, lane);
          }
        }
      }, 'edit');
      S.clearSelection(); S.showToast(`Deleted ${multi.length} clips`);
      return;
    }
    const sel = S.state.selected; if (!sel) return;
    if (sel.type === 'shot') {
      if (S.state.lockedLanes.has('main')) { S.showToast('Main track is locked'); return; }
      const shots = S.state.project.shots;
      const idx = shots.findIndex(x => x.id === sel.id);
      if (idx <= 0) { S.showToast('Cannot delete first shot'); return; }
      const s = shots[idx], end = idx + 1 < shots.length ? shots[idx + 1].at : S.totalDuration();
      S.mutate(p => {
        p.shots = p.shots.filter(x => x.id !== sel.id);
        cleanupAfterDelete(p, 'shot', sel.id, s.lane && s.lane !== 'main' ? s.lane : '');
        if (ripple || S.state.magnet) rippleShiftAfter(p, s.at, end);
      }, 'edit');
      S.state.selected = null; S.showToast((ripple || S.state.magnet) ? 'Ripple deleted' : 'Deleted');
    } else {
      const k = ARR_MAP[sel.type]; if (!k) return;
      const item = (S.state.project?.[k] || []).find(x => x.id === sel.id);
      if (item && isSelectedLocked(sel.type, item)) { S.showToast('Layer is locked'); return; }
      const lane = item?.lane || (sel.type === 'graphic' ? 'ov_graphics' : S.defaultLaneFor(sel.type));
      S.mutate(p => {
        p[k] = (p[k] || []).filter(x => x.id !== sel.id);
        cleanupAfterDelete(p, sel.type, sel.id, lane);
      }, 'edit');
      S.state.selected = null;
    }
  }

  function _openUiDialog({ mode = 'confirm', title = 'Confirm', message = '', defaultValue = '', placeholder = '', okText = 'OK', cancelText = 'Cancel', multiline = false, danger = false }) {
    return new Promise(resolve => {
      const modal = document.getElementById('ui-dialog-modal');
      if (!modal) {
        resolve(mode === 'prompt' ? null : false);
        return;
      }
      if (activeDialogResolve) {
        const prev = activeDialogResolve;
        activeDialogResolve = null;
        prev(null);
      }
      const titleEl = document.getElementById('uid-title');
      const msgEl = document.getElementById('uid-msg');
      const inpEl = document.getElementById('uid-input');
      const taEl = document.getElementById('uid-textarea');
      const okBtn = document.getElementById('uid-ok');
      const cancelBtn = document.getElementById('uid-cancel');
      const closeBtn = document.getElementById('uid-close');

      titleEl.textContent = title;
      msgEl.textContent = message;
      msgEl.style.display = message ? 'block' : 'none';
      okBtn.textContent = okText;
      okBtn.className = danger ? 'btn-danger' : 'btn-export';
      cancelBtn.textContent = cancelText;

      const isPrompt = mode === 'prompt';
      inpEl.style.display = isPrompt && !multiline ? 'block' : 'none';
      taEl.style.display = isPrompt && multiline ? 'block' : 'none';
      const fieldEl = multiline ? taEl : inpEl;
      if (isPrompt) {
        fieldEl.value = defaultValue || '';
        fieldEl.placeholder = placeholder || '';
      }

      const finish = (val) => {
        modal.style.display = 'none';
        activeDialogResolve = null;
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        closeBtn.onclick = null;
        fieldEl.onkeydown = null;
        resolve(val);
      };

      activeDialogResolve = (cancelledVal) => finish(mode === 'prompt' ? null : Boolean(cancelledVal));
      okBtn.onclick = () => finish(isPrompt ? fieldEl.value : true);
      cancelBtn.onclick = () => finish(isPrompt ? null : false);
      closeBtn.onclick = () => finish(isPrompt ? null : false);
      fieldEl.onkeydown = ev => {
        if (ev.key === 'Enter' && (!multiline || ev.ctrlKey)) {
          ev.preventDefault();
          finish(fieldEl.value);
        }
      };

      modal.style.display = 'flex';
      setTimeout(() => { (isPrompt ? fieldEl : okBtn).focus(); if (isPrompt) fieldEl.select?.(); }, 10);
    });
  }

  function uiConfirm(message, opts = {}) {
    return _openUiDialog({ mode: 'confirm', title: opts.title || 'Confirm', message, okText: opts.okText || 'OK', cancelText: opts.cancelText || 'Cancel', danger: !!opts.danger });
  }

  function uiPrompt(message, defaultValue = '', opts = {}) {
    return _openUiDialog({ mode: 'prompt', title: opts.title || 'Input', message, defaultValue, placeholder: opts.placeholder || '', okText: opts.okText || 'Save', cancelText: opts.cancelText || 'Cancel', multiline: !!opts.multiline });
  }

  function jumpCut(dir) {
    const pts = S.getCutPoints();
    const cur = S.state.playhead;
    if (dir < 0) {
      for (let i = pts.length - 1; i >= 0; i--) {
        if (pts[i] < cur - 0.05) { window.PreviewEngine.seek(pts[i]); return; }
      }
      window.PreviewEngine.seek(0);
    } else {
      for (let i = 0; i < pts.length; i++) {
        if (pts[i] > cur + 0.05) { window.PreviewEngine.seek(pts[i]); return; }
      }
      window.PreviewEngine.seek(S.totalDuration());
    }
  }

  function toggleMagnet() {
    S.state.magnet = !S.state.magnet;
    document.getElementById('btn-magnet')?.classList.toggle('active', S.state.magnet);
    S.showToast(S.state.magnet ? 'Main track magnet ON' : 'Main track magnet OFF');
  }

  function toggleLinkage() {
    S.state.linkage = !S.state.linkage;
    document.getElementById('btn-linkage')?.classList.toggle('active', S.state.linkage);
    S.showToast(S.state.linkage ? 'Overlay linkage ON' : 'Overlay linkage OFF');
  }

  function toggleSnap() {
    S.state.snapEnabled = !S.state.snapEnabled;
    document.getElementById('btn-snap')?.classList.toggle('active', S.state.snapEnabled);
    S.showToast(S.state.snapEnabled ? 'Snap ON' : 'Snap OFF');
  }

  async function findPauses() {
    S.showToast('Scanning voiceover for pauses…');
    try {
      const res = await fetch('/api/audio/find_pauses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'home' }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) { S.showToast(j.error || 'Pause scan failed'); return; }
      S.state.pauses = j.pauses || [];
      S.notify('edit');
      const totalDur = S.state.pauses.reduce((acc, x) => acc + (x.dur || 0), 0);
      if (!S.state.pauses.length) { S.showToast('No dead-air pauses found'); return; }
      const cutAll = await uiConfirm(
        `Found ${S.state.pauses.length} pause(s) totaling ${totalDur.toFixed(1)}s.\n\nCut all pauses now (undoable), or highlight them on the VO lane so you can click individually?`,
        { title: 'Dead-Air Pauses Found', okText: 'Cut All Pauses', cancelText: 'Highlight Only' }
      );
      if (cutAll) {
        S.mutate(p => {
          if (!Array.isArray(p.transcript)) p.transcript = [];
          for (const ps of S.state.pauses) {
            const pid = 'pause_' + Math.round(ps.start * 100);
            if (!p.transcript.some(x => x.id === pid)) {
              p.transcript.push({ id: pid, start: ps.start, end: ps.end, text: '[pause]', cut: true });
            }
          }
          p.transcript.sort((a, b) => a.start - b.start);
        }, 'edit');
        S.showToast(`Cut ${S.state.pauses.length} pauses (${totalDur.toFixed(1)}s)`);
      } else {
        S.showToast(`Highlighted ${S.state.pauses.length} pauses on VO lane`);
      }
    } catch (err) {
      S.showToast('Pause scan error: ' + (err.message || err));
    }
  }

  async function addMarkerAtPlayhead() {
    const targets = S.buildTargetsFromSelection();
    const t = targets.length ? S.round2(Math.min(...targets.map(x => x.start))) : S.round2(S.state.playhead);
    const label = targets.length
      ? `Add note for ${targets.length} selected clip${targets.length > 1 ? 's' : ''} @ ${S.fmtTime(t)}`
      : `Add AI note @ ${S.fmtTime(t)}`;
    const note = await uiPrompt(label, '', { title: 'AI Note', placeholder: 'Describe the change or feedback…', okText: 'Pin Note', multiline: true });
    if (!note || !note.trim()) return;
    const cleanNote = note.trim();
    const id = 'mk_' + Date.now();
    S.mutate(p => {
      if (!Array.isArray(p.markers)) p.markers = [];
      p.markers.push({ id, t, note: cleanNote, targets, resolved: false });
    }, 'edit');
    S.selectSingle('marker', id);
    S.showToast(targets.length ? `Pinned note to ${targets.length} clip${targets.length > 1 ? 's' : ''}` : 'Pinned AI note');
  }

  function addTextAtPlayhead() {
    const t = S.round2(S.state.playhead);
    const end = S.round2(t + 3.5);
    const id = 'tx_' + Date.now();
    let lane = 'ov_text';
    if (S.state.project && isLaneBusy(S.state.project, lane, t, end)) {
      lane = S.addCustomLane('ov');
      S.showToast('Added text on a new layer to avoid overlap');
    }
    S.mutate(p => {
      if (!Array.isArray(p.texts)) p.texts = [];
      p.texts.push({ id, lane, text: 'Title', start: t, end, x_pct: 0.5, y_pct: 0.85, size: 46, color: '#f6f4ee', scale: 1, rotate_deg: 0, opacity: 1 });
    }, 'edit');
    S.selectSingle('text', id);
  }

  function closeMenus() {
    const cm = document.getElementById('clip-menu'); if (cm) cm.style.display = 'none';
    const am = document.getElementById('app-menu'); if (am) am.style.display = 'none';
  }

  function duplicateClip(type, id) {
    const p = S.state.project; if (!p) return;
    if (type === 'music' || type === 'sfx') {
      const key = ARR_MAP[type];
      const orig = (p[key] || []).find(x => x.id === id); if (!orig) return;
      const nid = (type === 'sfx' ? 'sfx_' : 'mus_') + Date.now();
      S.mutate(pr => { pr[key].push({ ...JSON.parse(JSON.stringify(orig)), id: nid, tl_start: S.round2(orig.tl_start + orig.dur) }); }, 'edit');
      S.state.selected = { type, id: nid }; S.showToast('Duplicated');
    } else if (type === 'text') {
      const orig = (p.texts || []).find(x => x.id === id); if (!orig) return;
      const dur = orig.end - orig.start, nid = 'tx_' + Date.now();
      S.mutate(pr => { pr.texts.push({ ...orig, id: nid, start: S.round2(orig.end + 0.2), end: S.round2(orig.end + 0.2 + dur) }); }, 'edit');
      S.state.selected = { type: 'text', id: nid }; S.showToast('Duplicated');
    } else if (type === 'graphic') {
      const orig = (p.graphics || []).find(x => x.id === id); if (!orig) return;
      const dur = Math.max(0.2, (Number(orig.end) || 0) - (Number(orig.start) || 0));
      const nid = 'gfx_' + Date.now();
      const clone = JSON.parse(JSON.stringify(orig));
      clone.id = nid;
      clone.start = S.round2((Number(orig.end) || 0) + 0.2);
      clone.end = S.round2(clone.start + dur);
      S.mutate(pr => {
        if (!Array.isArray(pr.graphics)) pr.graphics = [];
        pr.graphics.push(clone);
        pr.graphics.sort((a, b) => (a.start || 0) - (b.start || 0));
      }, 'edit');
      S.state.selected = { type: 'graphic', id: nid }; S.showToast('Duplicated graphic');
    } else if (type === 'pip') {
      const orig = (p.pip_windows || []).find(x => x.id === id); if (!orig) return;
      const dur = orig.vo_e - orig.vo_s, nid = 'pip_' + Date.now();
      S.mutate(pr => { pr.pip_windows.push({ ...JSON.parse(JSON.stringify(orig)), id: nid, vo_s: S.round2(orig.vo_e + 1), vo_e: S.round2(orig.vo_e + 1 + dur) }); }, 'edit');
      S.state.selected = { type: 'pip', id: nid }; S.showToast('Duplicated');
    } else if (type === 'insert') {
      const orig = (p.inserts || []).find(x => x.id === id); if (!orig) return;
      const nid = 'ins_' + Date.now();
      S.mutate(pr => { pr.inserts.push({ ...JSON.parse(JSON.stringify(orig)), id: nid, vo_at: S.round2(orig.vo_at + orig.dur + 0.5) }); }, 'edit');
      S.state.selected = { type: 'insert', id: nid }; S.showToast('Duplicated');
    }
  }

  function openClipMenu(e, type, id) {
    const menu = document.getElementById('clip-menu'); if (!menu || !S.state.project) return;
    const item = (S.state.project[ARR_MAP[type]] || []).find(x => x.id === id);
    const items = [];
    if (['shot', 'music', 'sfx', 'text', 'pip'].includes(type)) items.push({ label: 'Split at playhead', key: 'S', fn: () => splitAtPlayhead() });
    items.push({ label: 'Split all tracks', key: 'Ctrl+Shift+B', fn: () => splitAllAtPlayhead() });
    if (['music', 'sfx', 'text', 'graphic', 'pip', 'insert'].includes(type)) items.push({ label: 'Duplicate', key: 'Ctrl+D', fn: () => duplicateClip(type, id) });
    if (type !== 'marker') {
      items.push({ label: 'Copy', key: 'Ctrl+C', fn: () => copySelected() });
      items.push({ label: item?.disabled ? 'Enable clip' : 'Disable clip', key: 'V', fn: () => toggleDisableSelected() });
    }
    if (type === 'shot' && item?.kind === 'video') {
      items.push({ label: item.audio_bed ? 'Mute clip audio' : 'Unmute clip audio', fn: () => S.mutate(pr => { const x = pr.shots.find(k => k.id === id); if (x) x.audio_bed = !x.audio_bed; }, 'edit') });
    }
    items.push({ label: 'AI note on selection', key: 'M', fn: () => addMarkerAtPlayhead() });
    items.push({ label: 'Copy AI context', fn: () => window.InspectorView.copyText(S.formatAiContext(S.buildTargetsFromSelection())) });
    if ((S.state.selectedItems || []).length >= 2) items.push({ label: 'Group clips', key: 'Alt+G', fn: () => groupSelected() });
    items.push({ sep: true });
    items.push({ label: 'Delete', key: 'Del', danger: true, fn: () => deleteSelected(false) });
    if (type === 'shot' && S.state.project.shots.findIndex(x => x.id === id) > 0) {
      items.push({ label: 'Ripple delete', key: 'Shift+Del', danger: true, fn: () => deleteSelected(true) });
    }
    menu.innerHTML = '';
    for (const it of items) {
      if (it.sep) { const d = document.createElement('div'); d.className = 'ctx-sep'; menu.appendChild(d); continue; }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item' + (it.danger ? ' danger' : '');
      b.innerHTML = `<span>${escHtml(it.label)}</span>${it.key ? `<span class="ctx-key">${escHtml(it.key)}</span>` : ''}`;
      b.addEventListener('click', () => { closeMenus(); it.fn(); });
      menu.appendChild(b);
    }
    menu.style.display = 'block';
    menu.style.left = Math.max(6, Math.min(e.clientX, window.innerWidth - 210)) + 'px';
    menu.style.top = Math.max(6, Math.min(e.clientY, window.innerHeight - 270)) + 'px';
  }

  function connectSSE() {
    const dot = document.getElementById('sync-pill');
    const es = new EventSource('/api/events');
    es.addEventListener('hello', () => { if (dot) dot.className = 'dot ok'; });
    es.addEventListener('project_updated', async ev => {
      if (dot) dot.className = 'dot updated';
      let info = {};
      try { info = JSON.parse(ev.data || '{}'); } catch {}
      const activeId = S.state.project?.id || S.state.activeProjectId;
      if (info.id && activeId && info.id !== activeId && info.updated_by !== 'switch') {
        if (dot) dot.className = 'dot ok';
        return;
      }
      const localRev = Number(S.state.project?.rev);
      const incomingRev = Number(info.rev);
      // Never reload over our own save echo
      if (info.rev && incomingRev === localRev && info.updated_by !== 'switch') {
        if (dot) dot.className = 'dot ok';
        return;
      }
      // Always flush pending browser edits before pulling an external update so nothing gets wiped
      if (typeof S.hasPendingSave === 'function' && S.hasPendingSave()) {
        const ok = await S.flushSave();
        if (ok === false) {
          if (dot) dot.className = 'dot';
          S.showToast('External update paused — save conflict, local edits kept safe');
          return;
        }
        // After our flush succeeded, don't reload if we're already at or past incomingRev
        if (info.rev && Number(S.state.project?.rev) >= incomingRev && info.updated_by !== 'switch') {
          if (dot) dot.className = 'dot ok';
          return;
        }
      }
      await S.loadProject(true); await S.loadMetaLists();
      syncAspectUi();
      updateSavedLabel();
      const who = info.updated_by === 'ai' ? 'AI updated timeline' : (info.updated_by === 'checkpoint' ? 'Restored checkpoint' : 'Synced');
      S.showToast(info.rev ? `${who} (rev ${info.rev})` : who);
      setTimeout(() => { if (dot) dot.className = 'dot ok'; }, 1400);
    });
    let reloadScheduled = false;
    window.addEventListener('beforeunload', e => {
      if (typeof S.hasPendingSave === 'function' && S.hasPendingSave()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    window.addEventListener('pagehide', () => {
      try { es.close(); } catch {}
    });
    es.addEventListener('ui_reload', async ev => {
      let info = {};
      try { info = JSON.parse(ev.data || '{}'); } catch {}
      if (info.kind === 'css') {
        const ts = info.ts || Date.now();
        document.querySelectorAll('link[rel="stylesheet"]').forEach(lnk => {
          const base = (lnk.getAttribute('href') || '').split('?')[0];
          if (base && !base.startsWith('http')) lnk.setAttribute('href', `${base}?v=${ts}`);
        });
        S.showToast('UI styles refreshed live');
      } else {
        if (reloadScheduled) return;
        reloadScheduled = true;
        // Flush any pending unsaved edits before reloading so hot-reload never drops work
        if (typeof S.flushSave === 'function') {
          const savedOk = await S.flushSave();
          if (savedOk === false) {
            reloadScheduled = false;
            S.showToast('Skipped auto-reload so your unsaved edits stay safe');
            return;
          }
        }
        try {
          sessionStorage.setItem('cocut_restore', JSON.stringify({
            playhead: S.state.playhead || 0,
            zoom: S.state.zoomPxPerSec || 14,
            scrollLeft: document.getElementById('timeline-scroll')?.scrollLeft || 0,
          }));
        } catch {}
        setTimeout(() => {
          if (typeof S.hasPendingSave === 'function' && S.hasPendingSave()) {
            reloadScheduled = false;
            S.showToast('Skipped auto-reload so your unsaved edits stay safe');
            return;
          }
          try { es.close(); } catch {}
          location.reload();
        }, 250);
      }
    });
    try {
      const raw = sessionStorage.getItem('cocut_restore');
      if (raw) {
        sessionStorage.removeItem('cocut_restore');
        const st = JSON.parse(raw);
        setTimeout(() => {
          if (Number.isFinite(st.zoom) && st.zoom > 0) {
            S.state.zoomPxPerSec = st.zoom;
            window.TimelineView?.render?.();
          }
          if (Number.isFinite(st.playhead)) window.PreviewEngine?.seek?.(st.playhead);
          const sc = document.getElementById('timeline-scroll');
          if (sc && Number.isFinite(st.scrollLeft)) sc.scrollLeft = st.scrollLeft;
        }, 450);
      }
    } catch {}
    es.addEventListener('export_progress', ev => {
      try {
        const d = JSON.parse(ev.data);
        const wrap = document.getElementById('export-progress-wrap');
        const fill = document.getElementById('export-progress-fill');
        const msg = document.getElementById('export-progress-msg');
        const btn = document.getElementById('btn-export-start');
        const revBtn = document.getElementById('btn-exp-reveal-done');
        if (wrap) wrap.style.display = 'block';
        if (fill) fill.style.width = `${Math.max(0, Math.min(100, d.pct || 0))}%`;
        if (msg) msg.textContent = `${Number(d.pct || 0).toFixed(0)}% · ${d.msg || ''}`;
        if (btn) btn.disabled = !!d.running;
        if (revBtn) {
          if (!d.running && d.out && !d.error) {
            revBtn.style.display = 'inline-flex';
            revBtn.dataset.outPath = d.out;
          } else {
            revBtn.style.display = 'none';
          }
        }
        if (!d.running && d.out && !d.error) S.showToast('Export done → ' + d.out);
        else if (!d.running && d.error) S.showToast('Export failed: ' + d.error);
      } catch {}
    });
    es.addEventListener('proxy_progress', ev => {
      try {
        const d = JSON.parse(ev.data);
        const btn = document.getElementById('btn-proxy');
        if (d.finished) {
          previewUseProxy = true;
          window.PreviewEngine.setUseProxy?.(true);
          syncProxyButton();
          window.InspectorView?.onProxyBuildState?.(false);
          S.showToast(`720p All-Intra proxies ready (${d.done}/${d.total})`);
        } else {
          if (btn) btn.textContent = `720p ${d.done}/${d.total}`;
          window.InspectorView?.onProxyBuildState?.(true);
        }
      } catch {}
    });
    es.addEventListener('queue_progress', ev => {
      try {
        const d = JSON.parse(ev.data || '{}');
        window.ProUI?.onQueueProgress?.(d);
      } catch {}
    });
    es.addEventListener('captions_progress', async ev => {
      try {
        const d = JSON.parse(ev.data || '{}');
        const wrap = document.getElementById('cap-progress-wrap');
        const fill = document.getElementById('cap-progress-fill');
        const msg = document.getElementById('cap-progress-msg');
        if (wrap) wrap.style.display = 'block';
        const pct = Math.max(0, Math.min(100, Number(d.pct ?? d.progress ?? (d.finished ? 100 : 0)) || 0));
        if (fill) fill.style.width = `${pct}%`;
        if (msg) msg.textContent = d.msg || d.message || (d.finished ? 'Done' : `${pct.toFixed(0)}%`);
        if (d.error) {
          S.showToast('Captions failed: ' + d.error);
          return;
        }
        if (d.finished && Array.isArray(d.segments) && d.segments.length) {
          const ok = await uiConfirm(
            `Transcription finished with ${d.segments.length} caption segment${d.segments.length === 1 ? '' : 's'}.\n\nInsert them onto the text lane now (replacing generated captions)?`,
            { title: 'Whisper Captions Ready', okText: 'Insert Captions', cancelText: 'Dismiss' }
          );
          if (ok) {
            const st = CAPTION_STYLES[activeCapStyle] || CAPTION_STYLES.minimal;
            const kChk = document.getElementById('cap-karaoke');
            const karaokeOn = kChk ? !!kChk.checked : !!st.karaoke;
            const stamp = Date.now();
            S.mutate(p => {
              if (!Array.isArray(p.texts)) p.texts = [];
              p.texts = p.texts.filter(tx => !tx.auto_caption);
              d.segments.forEach((seg, idx) => {
                const txt = String(seg.text || '').trim();
                const s0 = S.round2(Number(seg.start) || 0);
                const e0 = S.round2(Math.max(s0 + 0.1, Number(seg.end) || (s0 + 1.5)));
                if (!txt) return;
                const item = {
                  id: `cap_${stamp}_${idx}`,
                  lane: 'ov_text',
                  text: txt,
                  start: s0,
                  end: e0,
                  x_pct: 0.5,
                  y_pct: st.y_pct,
                  size: st.size,
                  color: st.color,
                  style_preset: activeCapStyle,
                  bg_color: st.bg,
                  bg_opacity: st.bg_opacity,
                  stroke_color: st.stroke,
                  stroke_width: st.stroke_width,
                  bold: st.bold,
                  shadow: st.shadow,
                  karaoke: karaokeOn,
                  karaoke_color: st.karaoke_color || '#00c1cd',
                  karaoke_style: st.karaoke_style || 'highlight',
                  auto_caption: true,
                };
                if (Array.isArray(seg.words) && seg.words.length) item.words = seg.words;
                else if (karaokeOn) item.words = buildWordTimings(txt, s0, e0);
                p.texts.push(item);
              });
            }, 'edit', true);
            renderCaptions();
            S.showToast(`Inserted ${d.segments.length} Whisper captions`);
          }
          setTimeout(() => { if (wrap) wrap.style.display = 'none'; }, 1600);
        } else if (d.finished) {
          setTimeout(() => { if (wrap) wrap.style.display = 'none'; }, 1600);
        }
      } catch {}
    });
    es.onerror = () => { if (dot) dot.className = 'dot err'; };
  }

  function initSplitters() {
    const root = document.documentElement;
    const defaults = { left: window.innerWidth <= 1340 ? 278 : 304, right: window.innerWidth >= 1600 ? 348 : (window.innerWidth <= 1340 ? 300 : 336), tl: window.innerHeight <= 780 ? 248 : 312 };
    const apply = (k, px) => {
      if (k === 'left') root.style.setProperty('--left-w', Math.round(px) + 'px');
      if (k === 'right') root.style.setProperty('--right-w', Math.round(px) + 'px');
      if (k === 'tl') root.style.setProperty('--tl-h', Math.round(px) + 'px');
      try { localStorage.setItem('cocut_v1_' + k, String(Math.round(px))); } catch {}
    };
    const mins = { left: 256, right: 276, tl: 165 };
    ['left', 'right', 'tl'].forEach(k => {
      let raw = null;
      try {
        raw = localStorage.getItem('cocut_v1_' + k);
        if (raw === null) {
          const legacy = localStorage.getItem('kickme_v3_' + k);
          if (legacy !== null) {
            raw = legacy;
            localStorage.setItem('cocut_v1_' + k, legacy);
          }
        }
      } catch {}
      const saved = raw !== null ? Number(raw) : NaN;
      if (Number.isFinite(saved) && saved >= mins[k]) apply(k, saved);
    });
    const bind = (id, key, axis, getVal) => {
      const el = document.getElementById(id); if (!el) return;
      el.addEventListener('dblclick', () => { apply(key, defaults[key]); window.PreviewEngine.fitPlayer?.(); });
      el.addEventListener('mousedown', e => {
        e.preventDefault(); el.classList.add('dragging');
        document.body.classList.add(axis === 'x' ? 'resizing-col' : 'resizing-row');
        const onMove = ev => { apply(key, getVal(ev)); window.PreviewEngine.fitPlayer?.(); };
        const onUp = () => {
          el.classList.remove('dragging');
          document.body.classList.remove('resizing-col', 'resizing-row');
          window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
      });
    };
    bind('split-left', 'left', 'x', ev => Math.max(256, Math.min(Math.min(540, window.innerWidth * 0.38), ev.clientX)));
    bind('split-right', 'right', 'x', ev => Math.max(276, Math.min(Math.min(500, window.innerWidth * 0.36), window.innerWidth - ev.clientX)));
    bind('split-timeline', 'tl', 'y', ev => Math.max(165, Math.min(window.innerHeight * 0.62, window.innerHeight - ev.clientY)));
  }

  function closeAllModals() {
    closeMenus();
    if (activeDialogResolve) {
      const fn = activeDialogResolve;
      activeDialogResolve = null;
      fn(null);
    }
    ['shortcuts-modal', 'history-modal', 'export-modal', 'newproj-modal', 'projects-modal', 'ui-dialog-modal'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });
  }

  function renderProjectsDashboard() {
    const grid = document.getElementById('projects-grid');
    if (!grid) return;
    const list = S.state.projectsList.length
      ? S.state.projectsList
      : (S.state.project ? [{
          id: S.state.project.id,
          title: S.state.project.meta?.title || S.state.project.id,
          client: S.state.project.meta?.client || '',
          aspect_ratio: S.state.project.meta?.aspect_ratio || '16:9',
          rev: S.state.project.rev || 1,
        }] : []);
    const activeId = S.state.activeProjectId || S.state.project?.id;
    if (!list.length) {
      grid.innerHTML = '<div style="font-size:11.5px;color:var(--ink-3);padding:12px 4px">No projects found yet. Click "+ New Project" to create one.</div>';
      return;
    }
    grid.innerHTML = list.map(p => {
      const isActive = p.id === activeId;
      const title = (p.title || p.id).split('—')[0].trim();
      const client = p.client || '';
      const ar = p.aspect_ratio || '16:9';
      const rev = p.rev ?? 1;
      return `
        <div class="pd-card ${isActive ? 'is-active' : ''}" data-pd-id="${escHtml(p.id)}">
          <div class="pd-top">
            <div>
              <div class="pd-title">${escHtml(title)}</div>
              <div class="pd-id">${escHtml(p.id)}</div>
            </div>
            ${isActive ? '<span class="pd-badge active">Open</span>' : ''}
          </div>
          <div class="pd-meta">
            ${client ? `<span class="pd-badge client">${escHtml(client)}</span>` : ''}
            <span class="pd-badge">${escHtml(ar)}</span>
            <span class="pd-badge">rev ${escHtml(rev)}</span>
          </div>
          <div class="pd-acts">
            <button type="button" class="btn-cyan-soft" data-pd-act="open" data-pd-id="${escHtml(p.id)}">Open</button>
            <button type="button" class="btn-soft" data-pd-act="rename" data-pd-id="${escHtml(p.id)}" data-pd-title="${escHtml(title)}">Rename</button>
            <button type="button" class="btn-soft" data-pd-act="duplicate" data-pd-id="${escHtml(p.id)}">Duplicate</button>
            <button type="button" class="btn-danger" data-pd-act="delete" data-pd-id="${escHtml(p.id)}" ${isActive ? 'disabled title="Switch projects before deleting"' : ''}>Delete</button>
          </div>
        </div>`;
    }).join('');

    grid.querySelectorAll('[data-pd-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.pdAct;
        const pid = btn.dataset.pdId;
        const modal = document.getElementById('projects-modal');
        if (act === 'open') {
          if (await openProjectById(pid)) {
            if (modal) modal.style.display = 'none';
          }
          return;
        }
        if (act === 'rename') {
          const nextTitle = await uiPrompt(`New title for "${pid}"`, btn.dataset.pdTitle || pid, { title: 'Rename Project', okText: 'Rename' });
          if (!nextTitle || !nextTitle.trim()) return;
          try {
            const res = await fetch('/api/projects/rename', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: pid, title: nextTitle.trim() }),
            });
            const j = await res.json().catch(() => ({}));
            if (res.status === 404 || res.status === 501) { S.showToast('Restart server to enable Rename'); return; }
            if (!res.ok || j.ok === false) { S.showToast(j.error || 'Rename failed'); return; }
            await S.loadMetaLists();
            if (pid === activeId) await S.loadProject(false);
            renderProjectsDashboard();
            S.showToast('Project renamed');
          } catch (err) {
            S.showToast('Rename unavailable: ' + (err.message || err));
          }
          return;
        }
        if (act === 'duplicate') {
          try {
            const res = await fetch('/api/projects/duplicate', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: pid }),
            });
            const j = await res.json().catch(() => ({}));
            if (res.status === 404 || res.status === 501) { S.showToast('Restart server to enable Duplicate'); return; }
            if (!res.ok || j.ok === false) { S.showToast(j.error || 'Duplicate failed'); return; }
            await S.loadMetaLists();
            renderProjectsDashboard();
            S.showToast(`Duplicated → ${j.id || 'copy'}`);
          } catch (err) {
            S.showToast('Duplicate unavailable: ' + (err.message || err));
          }
          return;
        }
        if (act === 'delete') {
          const ok = await uiConfirm(`Archive / delete project "${pid}"?\nThis removes it from the active projects list.`, { title: 'Delete Project', okText: 'Delete', danger: true });
          if (!ok) return;
          try {
            const res = await fetch('/api/projects/delete', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: pid }),
            });
            const j = await res.json().catch(() => ({}));
            if (res.status === 404 || res.status === 501) { S.showToast('Restart server to enable Delete'); return; }
            if (!res.ok || j.ok === false) { S.showToast(j.error || 'Delete failed'); return; }
            await S.loadMetaLists();
            renderProjectsDashboard();
            S.showToast('Project removed');
          } catch (err) {
            S.showToast('Delete unavailable: ' + (err.message || err));
          }
        }
      });
    });
  }

  function openProjectsDashboard() {
    const modal = document.getElementById('projects-modal');
    if (!modal) return;
    renderProjectsDashboard();
    modal.style.display = 'flex';
    S.loadMetaLists().then(() => renderProjectsDashboard()).catch(() => {});
  }

  const EXPORT_PRESETS = {
    youtube_1080: { format: 'mp4', width: 1920, height: 1080, fps: 30, quality: 'high', codec: 'auto' },
    youtube_4k:   { format: 'mp4', width: 3840, height: 2160, fps: 60, quality: 'high', codec: 'auto' },
    reels_916:    { format: 'mp4', width: 1080, height: 1920, fps: 30, quality: 'standard', codec: 'auto' },
    square_11:    { format: 'mp4', width: 1080, height: 1080, fps: 30, quality: 'standard', codec: 'auto' },
    portrait_45:  { format: 'mp4', width: 1080, height: 1350, fps: 30, quality: 'standard', codec: 'auto' },
  };

  function swapExtension(pathStr, nextExt) {
    const s = String(pathStr || '').trim();
    const ext = '.' + String(nextExt || 'mp4').replace(/^\./, '').toLowerCase();
    if (!s) return `export${ext}`;
    if (/\.[a-z0-9]{2,5}$/i.test(s)) return s.replace(/\.[a-z0-9]{2,5}$/i, ext);
    return s + ext;
  }

  function resetNewProjectModal() {
    ['np-id', 'np-client', 'np-title', 'np-media', 'np-cam', 'np-vo', 'np-srt'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    const ar = document.getElementById('np-aspect');
    if (ar) ar.value = '16:9_1080';
    const fps = document.getElementById('np-fps');
    if (fps) fps.value = '30';
    const noVo = document.getElementById('np-no-vo');
    if (noVo) noVo.checked = false;
    document.getElementById('np-vo-wrap')?.classList.remove('is-disabled');
    document.getElementById('np-srt-wrap')?.classList.remove('is-disabled');
    const err = document.getElementById('np-error');
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    const btn = document.getElementById('btn-np-create');
    if (btn) { btn.disabled = false; btn.textContent = 'Create'; }
  }

  function openNewProjectModal() {
    resetNewProjectModal();
    const npModal = document.getElementById('newproj-modal');
    if (npModal) npModal.style.display = 'flex';
    setTimeout(() => document.getElementById('np-id')?.focus(), 20);
  }

  async function init() {
    // Live cyan progress fill for every range slider in the app
    document.addEventListener('input', e => {
      if (e.target && e.target.type === 'range') syncSliderFill(e.target);
    });

    // Top Menu dropdown
    const btnMenu = document.getElementById('btn-menu');
    const appMenu = document.getElementById('app-menu');
    btnMenu?.addEventListener('click', e => {
      e.stopPropagation();
      if (appMenu) appMenu.style.display = appMenu.style.display === 'block' ? 'none' : 'block';
    });
    document.getElementById('menu-projects-dash')?.addEventListener('click', () => { closeMenus(); openProjectsDashboard(); });
    document.getElementById('menu-new-proj')?.addEventListener('click', () => { closeMenus(); openNewProjectModal(); });
    document.getElementById('menu-brand-kits')?.addEventListener('click', () => { closeMenus(); window.ProUI?.openBrandKitsModal?.(); });
    document.getElementById('menu-render-queue')?.addEventListener('click', () => { closeMenus(); window.ProUI?.openRenderQueueModal?.(); });
    document.getElementById('menu-refresh')?.addEventListener('click', async () => {
      closeMenus();
      try {
        const res = await fetch('/api/catalog/refresh', { method: 'POST' });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok) { S.state.project.catalog = j.catalog; renderMedia(); S.showToast('Refreshed media folders'); }
        else S.showToast(j.error || 'Refresh failed');
      } catch (err) {
        S.showToast('Refresh failed: ' + (err.message || err));
      }
    });
    document.getElementById('menu-reload-ui')?.addEventListener('click', async () => { closeMenus(); await S.flushSave?.(); location.reload(); });
    document.getElementById('btn-save-top')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-save-top');
      if (btn) { btn.classList.add('is-saving'); btn.textContent = 'Saving…'; }
      try {
        const ok = typeof S.flushSave === 'function' && S.hasPendingSave?.()
          ? await S.flushSave()
          : await (S.saveNow ? S.saveNow() : Promise.resolve(false));
        if (ok) {
          updateSavedLabel();
          S.showToast(`Saved ${S.state.savedAt || ''}`.trim());
        }
      } catch (err) {
        S.showToast('Save failed: ' + (err.message || err));
      } finally {
        if (btn) { btn.classList.remove('is-saving'); btn.textContent = 'Save'; }
      }
    });

    // Left icon tabs + category rails
    document.querySelectorAll('[data-left-tab]').forEach(btn => btn.addEventListener('click', () => switchLeftTab(btn.dataset.leftTab)));
    document.querySelectorAll('#media-rail .rail-item').forEach(btn => btn.addEventListener('click', () => setMediaFilter(btn.dataset.filter)));
    document.querySelectorAll('#audio-rail .lib-tab-btn').forEach(btn => btn.addEventListener('click', () => { libMode = btn.dataset.lib; libMood = 'all'; renderLibrary(); }));
    document.getElementById('btn-media-back')?.addEventListener('click', () => setMediaFilter('all'));

    // Right tabs
    document.querySelectorAll('[data-right-tab]').forEach(btn => btn.addEventListener('click', () => {
      const targetTab = btn.dataset.rightTab;
      document.querySelectorAll('[data-right-tab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('right-inspector')?.classList.toggle('active', targetTab === 'inspector');
      document.getElementById('right-mixer')?.classList.toggle('active', targetTab === 'mixer');
      document.getElementById('right-ainotes')?.classList.toggle('active', targetTab === 'ainotes');
      if (targetTab === 'ainotes') window.InspectorView?.renderAiNotes?.();
      syncAllSliderFills(document.getElementById('right-' + targetTab));
    }));

    document.getElementById('media-search')?.addEventListener('input', renderMedia);
    document.getElementById('lib-search')?.addEventListener('input', renderLibrary);
    document.getElementById('btn-refresh-catalog')?.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/catalog/refresh', { method: 'POST' });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok) { S.state.project.catalog = j.catalog; renderMedia(); S.showToast('Refreshed media folders'); }
        else S.showToast(j.error || 'Refresh failed');
      } catch (err) {
        S.showToast('Refresh failed: ' + (err.message || err));
      }
    });
    document.getElementById('btn-add-music')?.addEventListener('click', () => {
      const inp = document.getElementById('custom-music-path');
      const v = (inp?.value || '').trim();
      if (v) { addAudioToTrack(v, S.state.playhead, libMode === 'sfx' ? 'sfx' : 'music'); inp.value = ''; }
    });
    document.getElementById('btn-cut-fillers')?.addEventListener('click', () => {
      if (typeof window.TranscriptView?.cutAllFillers === 'function') {
        window.TranscriptView.cutAllFillers();
      } else {
        S.showToast('Update transcript.js to enable one-click filler cutting');
      }
    });
    document.getElementById('btn-add-text-overlay')?.addEventListener('click', addTextAtPlayhead);
    document.getElementById('btn-auto-captions')?.addEventListener('click', autoGenerateCaptions);
    document.getElementById('btn-cap-whisper')?.addEventListener('click', () => {
      const model = document.getElementById('cap-whisper-model')?.value || 'base';
      window.ProUI?.transcribeWithWhisper?.({ model });
    });
    document.getElementById('btn-cap-align')?.addEventListener('click', () => {
      window.ProUI?.alignKaraokeReal?.();
    });
    const capSrtInput = document.getElementById('cap-srt-file-input');
    document.getElementById('btn-cap-import-srt')?.addEventListener('click', () => {
      if (capSrtInput) capSrtInput.click();
      else window.ProUI?.importSrtFile?.();
    });
    capSrtInput?.addEventListener('change', e => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) window.ProUI?.importSrtFile?.(f);
    });
    document.getElementById('btn-cap-export-srt')?.addEventListener('click', () => {
      window.ProUI?.exportSrtFile?.();
    });
    document.getElementById('btn-clear-captions')?.addEventListener('click', clearGeneratedCaptions);
    document.getElementById('cap-karaoke')?.addEventListener('change', e => toggleKaraokeMode(e.target.checked));
    document.querySelectorAll('[data-cap-style]').forEach(btn => {
      btn.addEventListener('click', () => applyCaptionStylePreset(btn.dataset.capStyle));
    });

    // Project Picker + Projects Dashboard
    document.getElementById('project-picker')?.addEventListener('change', async e => {
      await openProjectById(e.target.value);
    });
    const pdModal = document.getElementById('projects-modal');
    document.getElementById('btn-pd-close')?.addEventListener('click', () => { if (pdModal) pdModal.style.display = 'none'; });
    document.getElementById('btn-pd-new')?.addEventListener('click', () => { if (pdModal) pdModal.style.display = 'none'; openNewProjectModal(); });

    // Upgraded Fanward New Project modal
    const npModal = document.getElementById('newproj-modal');
    const npNoVo = document.getElementById('np-no-vo');
    npNoVo?.addEventListener('change', () => {
      const off = !!npNoVo.checked;
      document.getElementById('np-vo-wrap')?.classList.toggle('is-disabled', off);
      document.getElementById('np-srt-wrap')?.classList.toggle('is-disabled', off);
    });
    document.getElementById('btn-np-close')?.addEventListener('click', () => { if (npModal) npModal.style.display = 'none'; });
    document.getElementById('btn-np-cancel')?.addEventListener('click', () => { if (npModal) npModal.style.display = 'none'; });
    document.getElementById('btn-np-create')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-np-create');
      const errEl = document.getElementById('np-error');
      const showErr = msg => { if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; } };
      if (errEl) errEl.style.display = 'none';

      const id = (document.getElementById('np-id')?.value || '').trim();
      const title = (document.getElementById('np-title')?.value || '').trim();
      const client = (document.getElementById('np-client')?.value || '').trim();
      const media_root = (document.getElementById('np-media')?.value || '').trim();
      const raw_cam = (document.getElementById('np-cam')?.value || '').trim();
      const no_vo = !!document.getElementById('np-no-vo')?.checked;
      const vo_wav = no_vo ? '' : (document.getElementById('np-vo')?.value || '').trim();
      const srt_path = no_vo ? '' : (document.getElementById('np-srt')?.value || '').trim();
      const arChoice = document.getElementById('np-aspect')?.value || '16:9_1080';
      const fps = Number(document.getElementById('np-fps')?.value || 30);

      if (!id) { showErr('Please enter a Project ID (folder name).'); return; }
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) { showErr('Project ID can only contain letters, numbers, hyphens, underscores, or dots.'); return; }
      if (!title) { showErr('Please enter a project Title.'); return; }

      const arMap = {
        '16:9_1080': { aspect_ratio: '16:9', width: 1920, height: 1080 },
        '16:9_4k':   { aspect_ratio: '16:9', width: 3840, height: 2160 },
        '9:16_1080': { aspect_ratio: '9:16', width: 1080, height: 1920 },
        '1:1_1080':  { aspect_ratio: '1:1',  width: 1080, height: 1080 },
        '4:5_1080':  { aspect_ratio: '4:5',  width: 1080, height: 1350 },
      };
      const dims = arMap[arChoice] || arMap['16:9_1080'];
      const body = { id, title, client, media_root, raw_cam, vo_wav, srt_path, no_vo, fps, ...dims };

      if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
      try {
        const res = await fetch('/api/projects/create', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) { showErr(j.error || `Create failed (HTTP ${res.status})`); return; }
        await S.loadMetaLists();
        await S.loadProject(false);
        // Ensure client/aspect/fps are persisted even if server create handler ignores extra fields
        S.mutate(p => {
          if (!p.meta) p.meta = {};
          if (client) p.meta.client = client;
          p.meta.aspect_ratio = dims.aspect_ratio;
          p.meta.width = dims.width;
          p.meta.height = dims.height;
          p.meta.fps = fps;
          if (no_vo) p.meta.no_vo = true;
        }, 'edit', false);
        syncAspectUi();
        if (npModal) npModal.style.display = 'none';
        S.showToast('Project created');
      } catch (err) {
        showErr('Create error: ' + (err.message || err));
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Create'; }
      }
    });

    // Global drop overlay for dragging files from Windows Explorer
    const dropOv = document.getElementById('drop-overlay');
    window.addEventListener('dragenter', e => { if (dropOv && e.dataTransfer?.types?.includes('Files')) dropOv.style.display = 'flex'; });
    window.addEventListener('dragleave', e => { if (dropOv && e.relatedTarget === null) dropOv.style.display = 'none'; });
    window.addEventListener('drop', () => { if (dropOv) dropOv.style.display = 'none'; });

    // Timeline toolbar
    document.getElementById('btn-add-lane')?.addEventListener('click', () => {
      const id = S.addCustomLane('ov');
      S.showToast(`Added overlay layer (${id})`);
    });
    document.getElementById('btn-add-audio-lane')?.addEventListener('click', () => {
      const id = S.addCustomLane('aud');
      S.showToast(`Added audio lane (${id})`);
    });
    document.getElementById('btn-undo')?.addEventListener('click', () => S.undo());
    document.getElementById('btn-redo')?.addEventListener('click', () => S.redo());
    document.getElementById('btn-split')?.addEventListener('click', splitAtPlayhead);
    document.getElementById('btn-delete')?.addEventListener('click', () => deleteSelected(false));
    document.getElementById('btn-freeze')?.addEventListener('click', freezeFrameAtPlayhead);
    document.getElementById('btn-reverse')?.addEventListener('click', toggleReverseSelected);
    document.getElementById('btn-add-marker')?.addEventListener('click', addMarkerAtPlayhead);
    document.getElementById('btn-magnet')?.addEventListener('click', toggleMagnet);
    document.getElementById('btn-linkage')?.addEventListener('click', toggleLinkage);
    document.getElementById('btn-find-pauses')?.addEventListener('click', findPauses);
    document.getElementById('btn-follow')?.addEventListener('click', () => window.TimelineView.enableAutoFollow());
    document.getElementById('btn-snap')?.addEventListener('click', toggleSnap);
    document.getElementById('btn-grid-snap')?.addEventListener('click', e => {
      const cycle = [0, 1, 0.5];
      const next = cycle[(cycle.indexOf(S.state.gridSnapSec || 0) + 1) % cycle.length];
      S.state.gridSnapSec = next;
      e.currentTarget.classList.toggle('active', next > 0);
      e.currentTarget.title = next > 0 ? `Grid lock: ${next}s (click to cycle)` : 'Grid lock (Off → 1s → 0.5s)';
      S.showToast(next > 0 ? `Grid lock: ${next}s` : 'Grid lock off');
    });

    // Transport
    document.getElementById('btn-prev-cut')?.addEventListener('click', () => jumpCut(-1));
    document.getElementById('btn-next-cut')?.addEventListener('click', () => jumpCut(1));
    document.getElementById('btn-proxy')?.addEventListener('click', () => {
      previewUseProxy = !previewUseProxy;
      window.PreviewEngine.setUseProxy?.(previewUseProxy);
      syncProxyButton();
      S.showToast(previewUseProxy ? 'Preview: 720p All-Intra proxy (fast scrubbing)' : 'Preview: Full native quality');
    });
    document.getElementById('btn-play')?.addEventListener('click', () => { closeSourcePreview(); window.PreviewEngine.togglePlay(); });
    document.getElementById('timeline-scroll')?.addEventListener('pointerdown', () => { if (sourcePreviewState) closeSourcePreview(); });
    document.getElementById('btn-vol-meter-toggle')?.addEventListener('click', e => {
      S.state.masterMuted = !S.state.masterMuted;
      e.currentTarget.style.color = S.state.masterMuted ? 'var(--red)' : '';
      window.PreviewEngine.applyMixerAt(S.state.playhead);
    });
    document.getElementById('btn-fullscreen')?.addEventListener('click', () => {
      const st = document.getElementById('preview-stage');
      if (!document.fullscreenElement) st?.requestFullscreen?.().catch(() => {});
      else document.exitFullscreen?.().catch(() => {});
    });

    // Upgraded Export Studio modal (native folder/file picker, quick-save chips, live summary, Show in Folder)
    const modal = document.getElementById('export-modal');
    const expPreset = document.getElementById('exp-preset');
    const expFormat = document.getElementById('exp-format');
    const expOutPath = document.getElementById('exp-out-path');
    const expDir = document.getElementById('exp-dir');
    const expFilename = document.getElementById('exp-filename');
    const expFullPreview = document.getElementById('exp-full-preview');
    const expQuickDirs = document.getElementById('exp-quick-dirs');
    const expCustomDims = document.getElementById('exp-custom-dims');
    const expWidth = document.getElementById('exp-width');
    const expHeight = document.getElementById('exp-height');
    const expSummary = document.getElementById('exp-summary');
    const expCodecWrap = document.getElementById('exp-codec-wrap');
    const expVidOpts = document.getElementById('exp-vid-opts');
    let expPathSep = '\\';
    let cachedExpLocs = [];

    const splitExportPath = (fullPath, fallbackName = 'export.mp4') => {
      const raw = String(fullPath || '').trim();
      if (!raw) return { dir: '', name: fallbackName };
      const idx = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'));
      if (idx < 0) return { dir: '', name: raw };
      return { dir: raw.slice(0, idx), name: raw.slice(idx + 1) || fallbackName };
    };

    const joinExportPath = (dir, name) => {
      const d = String(dir || '').trim().replace(/[\\/]+$/, '');
      const n = String(name || '').trim().replace(/^[\\/]+/, '') || 'export.mp4';
      return d ? `${d}${expPathSep}${n}` : n;
    };

    const syncQuickChipActive = () => {
      if (!expQuickDirs) return;
      const cur = String(expDir?.value || '').trim().replace(/[\\/]+$/, '').toLowerCase();
      expQuickDirs.querySelectorAll('.exp-chip').forEach(ch => {
        const target = String(ch.dataset.dir || '').trim().replace(/[\\/]+$/, '').toLowerCase();
        ch.classList.toggle('active', !!cur && cur === target);
      });
    };

    const getResolvedExportDims = () => {
      const preset = expPreset?.value || 'youtube_1080';
      if (preset === 'custom') {
        const w = Math.max(320, Math.round((Number(expWidth?.value) || 1920) / 2) * 2);
        const h = Math.max(320, Math.round((Number(expHeight?.value) || 1080) / 2) * 2);
        return { width: w, height: h };
      }
      const pCfg = EXPORT_PRESETS[preset];
      if (pCfg) return { width: pCfg.width, height: pCfg.height };
      const ar = S.state.project?.meta?.aspect_ratio || S.state.aspectRatio || '16:9';
      const [fbW, fbH] = ASPECT_DIMS[ar] || [1920, 1080];
      return { width: S.state.project?.meta?.width || fbW, height: S.state.project?.meta?.height || fbH };
    };

    const syncExportPathAndSummary = () => {
      const fmt = expFormat?.value || 'mp4';
      const fname = String(expFilename?.value || '').trim() || `${S.state.project?.id || 'export'}.${fmt}`;
      const dir = String(expDir?.value || '').trim();
      const full = joinExportPath(dir, fname);
      if (expOutPath) expOutPath.value = full;
      if (expFullPreview) { expFullPreview.textContent = full; expFullPreview.title = full; }
      if (dir) { try { localStorage.setItem('cocut_last_export_dir', dir); } catch {} }
      syncQuickChipActive();

      if (expSummary) {
        const durS = Math.max(0, Number(S.totalDuration?.() || 0));
        const mins = Math.floor(durS / 60), secs = Math.round(durS % 60);
        const durTxt = `${mins}:${String(secs % 60).padStart(2, '0')}`;
        const isAudio = fmt === 'mp3' || fmt === 'wav';
        if (isAudio) {
          const kbps = fmt === 'wav' ? 1536 : 320;
          const mb = Math.max(1, Math.round((durS * kbps) / 8192));
          expSummary.innerHTML = `<span>Duration <strong>${durTxt}</strong></span><span>Audio <strong>${fmt.toUpperCase()}</strong></span><span>Est. <strong>~${mb} MB</strong></span>`;
        } else {
          const { width, height } = getResolvedExportDims();
          const fps = Number(document.getElementById('exp-fps')?.value || 60);
          const quality = document.getElementById('exp-quality')?.value || 'standard';
          const pxFactor = (width * height) / (1920 * 1080);
          const fpsFactor = fps >= 50 ? 1.35 : (fps <= 25 ? 0.85 : 1.0);
          const qMbps = quality === 'high' ? 14 : (quality === 'draft' ? 4.5 : 8.5);
          const estMb = Math.max(1, Math.round((durS * (qMbps * pxFactor * fpsFactor + 0.192)) / 8));
          const estTxt = estMb >= 1024 ? `~${(estMb / 1024).toFixed(2)} GB` : `~${estMb} MB`;
          expSummary.innerHTML = `<span>Duration <strong>${durTxt}</strong></span><span>Output <strong>${width}×${height} · ${fps}fps</strong></span><span>Est. <strong>${estTxt}</strong></span>`;
        }
      }
    };

    const syncExpFormatVisibility = () => {
      const isAudio = expFormat && (expFormat.value === 'mp3' || expFormat.value === 'wav');
      if (expCodecWrap) expCodecWrap.style.display = isAudio ? 'none' : 'flex';
      if (expVidOpts) expVidOpts.style.display = isAudio ? 'none' : 'grid';
      if (expCustomDims) expCustomDims.style.display = (!isAudio && expPreset?.value === 'custom') ? 'grid' : 'none';
      syncExportPathAndSummary();
    };

    const loadExportLocations = async () => {
      try {
        const pid = encodeURIComponent(S.state.projectId || '');
        const r = await fetch(`/api/export/locations?project_id=${pid}`);
        const j = await r.json();
        if (r.ok && j.ok) {
          if (j.sep) expPathSep = j.sep;
          cachedExpLocs = Array.isArray(j.locations) ? j.locations : [];
          if (expQuickDirs) {
            expQuickDirs.innerHTML = '';
            cachedExpLocs.forEach(loc => {
              const b = document.createElement('button');
              b.type = 'button';
              b.className = 'exp-chip';
              b.dataset.dir = loc.dir;
              b.textContent = loc.label;
              b.title = loc.dir;
              b.addEventListener('click', () => {
                if (expDir) expDir.value = loc.dir;
                syncExportPathAndSummary();
              });
              expQuickDirs.appendChild(b);
            });
          }
        }
      } catch {}
    };

    const pickNativeExportPath = async (mode) => {
      const btn = document.getElementById(mode === 'save_file' ? 'btn-exp-save-as' : 'btn-exp-browse-dir');
      if (btn) btn.disabled = true;
      try {
        const fmt = expFormat?.value || 'mp4';
        const res = await fetch('/api/export/pick_path', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode,
            initial_dir: (expDir?.value || '').trim(),
            initial_file: (expFilename?.value || `${S.state.project?.id || 'export'}.${fmt}`).trim(),
            format: fmt,
          }),
        });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok && !j.cancelled) {
          if (expDir && j.dir) expDir.value = j.dir;
          if (expFilename && j.filename) expFilename.value = j.filename;
          syncExportPathAndSummary();
        } else if (!res.ok) {
          S.showToast(j.error || 'Could not open folder picker');
        }
      } catch (err) {
        S.showToast('Picker error: ' + (err.message || err));
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    const revealInExplorer = async (targetPath) => {
      if (!targetPath) return;
      try {
        await fetch('/api/export/reveal', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: targetPath }),
        });
      } catch {}
    };

    document.getElementById('btn-exp-browse-dir')?.addEventListener('click', () => pickNativeExportPath('folder'));
    document.getElementById('btn-exp-save-as')?.addEventListener('click', () => pickNativeExportPath('save_file'));
    document.getElementById('btn-exp-open-dir')?.addEventListener('click', () => revealInExplorer(expDir?.value || expOutPath?.value));
    document.getElementById('btn-exp-reveal-done')?.addEventListener('click', (e) => {
      revealInExplorer(e.currentTarget.dataset.outPath || expOutPath?.value);
    });
    [expDir, expFilename, expWidth, expHeight, document.getElementById('exp-fps'), document.getElementById('exp-quality')].forEach(el => {
      el?.addEventListener('input', syncExportPathAndSummary);
      el?.addEventListener('change', syncExportPathAndSummary);
    });

    expPreset?.addEventListener('change', () => {
      const cfg = EXPORT_PRESETS[expPreset.value];
      if (cfg) {
        if (expFormat) expFormat.value = cfg.format;
        const fpsEl = document.getElementById('exp-fps');
        const qEl = document.getElementById('exp-quality');
        const cEl = document.getElementById('exp-codec');
        if (fpsEl) fpsEl.value = String(cfg.fps);
        if (qEl) qEl.value = cfg.quality;
        if (cEl) cEl.value = cfg.codec;
        if (expFilename) expFilename.value = swapExtension(expFilename.value, cfg.format);
      }
      syncExpFormatVisibility();
    });

    expFormat?.addEventListener('change', () => {
      if (expFilename) expFilename.value = swapExtension(expFilename.value, expFormat.value);
      syncExpFormatVisibility();
    });

    document.getElementById('btn-export-open')?.addEventListener('click', async () => {
      const proj = S.state.project;
      if (!proj) return;
      const meta = proj.meta || {};
      await loadExportLocations();
      const defaultName = `${(proj.id || 'export').replace(/[^\w.-]+/g, '_')}.${expFormat?.value || 'mp4'}`;
      const existing = splitExportPath(meta.export_out, defaultName);
      let savedDir = '';
      try { savedDir = localStorage.getItem('cocut_last_export_dir') || ''; } catch {}
      const fallbackDir = cachedExpLocs[0]?.dir || '';
      if (expDir) expDir.value = existing.dir || savedDir || fallbackDir;
      if (expFilename) expFilename.value = existing.name || defaultName;
      const ln = document.getElementById('exp-loudnorm');
      if (ln) ln.checked = meta.loudnorm_enabled !== false;
      const fpsEl = document.getElementById('exp-fps');
      if (fpsEl && [24, 30, 60].includes(Number(meta.fps))) fpsEl.value = String(meta.fps);
      if (expWidth) expWidth.value = String(meta.width || 1920);
      if (expHeight) expHeight.value = String(meta.height || 1080);
      // Reset progress bar cleanly on reopen
      const pWrap = document.getElementById('export-progress-wrap');
      const pFill = document.getElementById('export-progress-fill');
      const pMsg = document.getElementById('export-progress-msg');
      const revBtn = document.getElementById('btn-exp-reveal-done');
      const startBtn = document.getElementById('btn-export-start');
      if (pWrap) pWrap.style.display = 'none';
      if (pFill) pFill.style.width = '0%';
      if (pMsg) pMsg.textContent = 'Starting…';
      if (revBtn) revBtn.style.display = 'none';
      if (startBtn) startBtn.disabled = false;
      syncExpFormatVisibility();
      if (modal) modal.style.display = 'flex';
    });
    document.getElementById('btn-export-close')?.addEventListener('click', () => { if (modal) modal.style.display = 'none'; });
    document.getElementById('btn-export-cancel')?.addEventListener('click', () => { if (modal) modal.style.display = 'none'; });
    document.getElementById('btn-export-start')?.addEventListener('click', async () => {
      syncExportPathAndSummary();
      const startBtn = document.getElementById('btn-export-start');
      const preset = expPreset?.value || 'youtube_1080';
      const fmt = expFormat?.value || 'mp4';
      const codec = document.getElementById('exp-codec')?.value || 'auto';
      const fps = Number(document.getElementById('exp-fps')?.value || 60);
      const quality = document.getElementById('exp-quality')?.value || 'standard';
      const outPath = (expOutPath?.value || '').trim();
      const loudnorm = !!document.getElementById('exp-loudnorm')?.checked;
      const includeOutro = false;
      const { width, height } = getResolvedExportDims();

      S.mutate(p => {
        if (!p.meta) p.meta = {};
        p.meta.export_out = outPath;
        p.meta.loudnorm_enabled = loudnorm;
      }, 'edit', false);

      if (startBtn) startBtn.disabled = true;
      try {
        const savedOk = typeof S.flushSave === 'function' ? await S.flushSave() : true;
        if (!savedOk) {
          S.showToast('Export cancelled — save conflict or error');
          if (startBtn) startBtn.disabled = false;
          return;
        }

        const res = await fetch('/api/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            format: fmt,
            preset,
            codec,
            fps,
            quality,
            width,
            height,
            out_path: outPath,
            loudnorm,
            include_outro: includeOutro,
          }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) {
          S.showToast(j.error || 'Could not start export');
          if (startBtn) startBtn.disabled = false;
        }
      } catch (err) {
        S.showToast('Export error: ' + (err.message || err));
        if (startBtn) startBtn.disabled = false;
      }
    });
    document.getElementById('btn-export-capcut')?.addEventListener('click', async () => {
      S.showToast('Generating CapCut draft…');
      try {
        const res = await fetch('/api/export_capcut', { method: 'POST' });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok) S.showToast(`CapCut draft saved → ${j.dir}`);
        else S.showToast(j.error || 'CapCut export failed');
      } catch (err) {
        S.showToast('CapCut export error: ' + (err.message || err));
      }
    });
    document.getElementById('btn-export-queue')?.addEventListener('click', () => {
      if (modal) modal.style.display = 'none';
      window.ProUI?.openRenderQueueModal?.();
    });

    // Import media (button + Ctrl+I)
    const fileInp = document.getElementById('file-import-input');
    document.getElementById('btn-import-media')?.addEventListener('click', () => fileInp?.click());
    fileInp?.addEventListener('change', e => { importMediaFiles(e.target.files); e.target.value = ''; });

    // Player Aspect Ratio (persisted to project.meta) + Safe Zones + Scopes + VU Meter + Export Still Frame
    document.getElementById('sel-aspect')?.addEventListener('change', e => {
      const ar = e.target.value;
      const [w, h] = ASPECT_DIMS[ar] || [1920, 1080];
      S.state.aspectRatio = ar;
      S.mutate(p => {
        if (!p.meta) p.meta = {};
        p.meta.aspect_ratio = ar;
        p.meta.width = w;
        p.meta.height = h;
      }, 'edit');
      window.PreviewEngine.fitPlayer?.();
      window.InspectorView.renderInspector?.();
      S.showToast(`Aspect ratio: ${ar} (${w}×${h})`);
    });
    // OpenCut Preview Zoom & Pan
    document.getElementById('sel-preview-zoom')?.addEventListener('change', e => {
      const val = e.target.value;
      S.state.previewZoom = val === 'fit' ? 'fit' : Number(val);
      window.PreviewEngine.fitPlayer?.();
      S.showToast(val === 'fit' ? 'Preview zoom: Fit' : `Preview zoom: ${val}%`);
    });
    // Middle-mouse drag panning when zoomed in
    (() => {
      const sc = document.querySelector('.stage-canvas');
      if (!sc) return;
      let pan = null;
      sc.addEventListener('mousedown', e => {
        if (!sc.classList.contains('is-zoomed')) return;
        if (e.button === 1 || (e.button === 0 && e.target === sc)) {
          e.preventDefault();
          pan = { x: e.clientX, y: e.clientY, sl: sc.scrollLeft, st: sc.scrollTop };
          sc.classList.add('is-panning');
        }
      });
      window.addEventListener('mousemove', e => {
        if (!pan) return;
        sc.scrollLeft = pan.sl - (e.clientX - pan.x);
        sc.scrollTop = pan.st - (e.clientY - pan.y);
      });
      window.addEventListener('mouseup', () => {
        if (!pan) return;
        pan = null;
        sc.classList.remove('is-panning');
      });
    })();
    // OpenCut Composition Guides cycle: Off -> Safe Zones -> Rule of Thirds -> Center -> All
    const GUIDE_MODES = ['off', 'safe', 'thirds', 'center', 'all'];
    const GUIDE_LABELS = { off: 'Guides: Off', safe: 'Guides: Safe Zones', thirds: 'Guides: Rule of Thirds', center: 'Guides: Center Cross', all: 'Guides: All' };
    document.getElementById('btn-safe-zones')?.addEventListener('click', e => {
      const cur = S.state.guideMode || (S.state.safeZones ? 'safe' : 'off');
      const nxt = GUIDE_MODES[(GUIDE_MODES.indexOf(cur) + 1) % GUIDE_MODES.length];
      S.state.guideMode = nxt;
      S.state.safeZones = nxt !== 'off';
      e.currentTarget.classList.toggle('active', nxt !== 'off');
      window.PreviewEngine.fitPlayer?.();
      S.showToast(GUIDE_LABELS[nxt]);
    });
    // OpenCut Editable Timecode (click #timecode-cur to jump to any time)
    document.getElementById('timecode-cur')?.addEventListener('click', e => {
      const span = e.currentTarget;
      if (span.parentElement?.querySelector('.tc-input')) return;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'tc-input';
      inp.value = span.textContent.trim();
      span.style.display = 'none';
      span.parentElement.insertBefore(inp, span);
      inp.focus(); inp.select();
      const parseTc = raw => {
        const str = String(raw || '').trim();
        if (!str) return null;
        if (/^\d+(\.\d+)?$/.test(str)) return Number(str);
        const parts = str.split(':').map(Number);
        if (parts.some(n => !Number.isFinite(n) || n < 0)) return null;
        const fps = Number(S.state.project?.meta?.fps || 60);
        if (parts.length === 4) return parts[0]*3600 + parts[1]*60 + parts[2] + parts[3]/Math.max(1, fps);
        if (parts.length === 3) return parts[0]*3600 + parts[1]*60 + parts[2];
        if (parts.length === 2) return parts[0]*60 + parts[1];
        return null;
      };
      let closed = false;
      const done = commit => {
        if (closed) return;
        closed = true;
        if (commit) {
          const sec = parseTc(inp.value);
          if (sec !== null) {
            const clamped = Math.max(0, Math.min(S.totalDuration?.() || sec, sec));
            S.state.playhead = clamped;
            window.PreviewEngine?.syncFrame?.(true, true);
            window.TimelineView?.updatePlayhead?.();
            window.TimelineView?.scrollToPlayhead?.();
            S.notify?.('playhead');
          } else {
            S.showToast('Use MM:SS, HH:MM:SS:FF, or seconds');
          }
        }
        inp.remove();
        span.style.display = '';
      };
      inp.addEventListener('keydown', ev => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); done(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); done(false); }
      });
      inp.addEventListener('blur', () => done(false));
    });
    document.getElementById('btn-scopes')?.addEventListener('click', e => {
      const stageEl = document.querySelector('.stage-canvas') || document.getElementById('preview-stage');
      const open = window.ProUI?.toggleScopes?.(stageEl);
      e.currentTarget.classList.toggle('active', !!open);
    });
    document.getElementById('btn-vu-meter')?.addEventListener('click', e => {
      const vuDock = document.getElementById('vu-meter-dock');
      if (vuDock) window.ProUI?.mountVuMeter?.(vuDock);
      const visible = window.ProUI?.toggleVu?.();
      e.currentTarget.classList.toggle('active', !!visible);
      window.PreviewEngine.fitPlayer?.();
    });
    document.getElementById('btn-export-still')?.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/export_still', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: S.state.playhead }) });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok) S.showToast(`Saved still: ${j.name}`);
        else S.showToast(j.error || 'Still export failed');
      } catch (err) {
        S.showToast('Still export failed: ' + (err.message || err));
      }
    });

    // Preview Axis hover-scrub toggle
    document.getElementById('btn-axis')?.addEventListener('click', e => {
      S.state.previewAxisEnabled = !S.state.previewAxisEnabled;
      e.currentTarget.classList.toggle('active', S.state.previewAxisEnabled);
      S.showToast(S.state.previewAxisEnabled ? 'Hover scrub axis ON' : 'Hover scrub axis OFF');
    });

    // Select (A) / Blade (B) mode switcher
    const setTool = mode => {
      S.state.toolMode = mode;
      document.getElementById('btn-tool-select')?.classList.toggle('active', mode === 'select');
      document.getElementById('btn-tool-blade')?.classList.toggle('active', mode === 'blade');
      S.notify('edit');
      S.showToast(mode === 'blade' ? 'Blade mode (B) · click clip to split' : 'Select mode (A)');
    };
    document.getElementById('btn-tool-select')?.addEventListener('click', () => setTool('select'));
    document.getElementById('btn-tool-blade')?.addEventListener('click', () => setTool('blade'));
    document.getElementById('btn-trim-left')?.addEventListener('click', () => rippleTrim('left'));
    document.getElementById('btn-trim-right')?.addEventListener('click', () => rippleTrim('right'));
    document.getElementById('btn-close-gaps')?.addEventListener('click', () => closeAllGaps());
    document.getElementById('btn-fit-zoom')?.addEventListener('click', () => window.TimelineView.zoomToFit());

    // Media sort + Grid/List toggle
    document.getElementById('media-sort')?.addEventListener('change', e => { S.state.mediaSort = e.target.value; renderMedia(); });
    document.getElementById('btn-media-view')?.addEventListener('click', e => {
      S.state.mediaView = S.state.mediaView === 'list' ? 'rows' : 'list';
      e.currentTarget.textContent = S.state.mediaView === 'list' ? 'Grid' : 'List';
      renderMedia();
    });

    // Keyboard Shortcuts modal
    const scModal = document.getElementById('shortcuts-modal');
    document.getElementById('btn-shortcuts')?.addEventListener('click', () => { if (scModal) scModal.style.display = 'flex'; });
    document.getElementById('btn-sc-close')?.addEventListener('click', () => { if (scModal) scModal.style.display = 'none'; });

    // Semantic Checkpoints / History modal
    const histModal = document.getElementById('history-modal');
    const loadCheckpoints = async () => {
      const listEl = document.getElementById('cp-list');
      if (!listEl) return;
      try {
        const res = await fetch('/api/checkpoints', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'list' }) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j.ok === false) { S.showToast(j.error || 'Could not load checkpoints'); return; }
        const cps = j.checkpoints || [];
        listEl.innerHTML = cps.length
          ? cps.map(cp => `<div class="multi-item"><span class="mi-lbl" title="${escHtml(cp.label)}">${escHtml(cp.label)}</span><span class="mi-time">rev ${escHtml(cp.rev)}</span><button type="button" class="btn-soft" data-cp-rest="${escHtml(cp.id)}" style="padding:2px 7px;font-size:10px">Restore</button></div>`).join('')
          : '<div style="font-size:11px;color:var(--ink-3);padding:6px">No checkpoints saved yet.</div>';
        listEl.querySelectorAll('[data-cp-rest]').forEach(btn => btn.addEventListener('click', async () => {
          try {
            const rr = await fetch('/api/checkpoints', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'restore', id: btn.dataset.cpRest }) });
            const r = await rr.json().catch(() => ({}));
            if (rr.ok && r.ok) { if (histModal) histModal.style.display = 'none'; await S.loadProject(false); syncAspectUi(); S.showToast('Restored checkpoint'); }
            else S.showToast(r.error || 'Restore failed');
          } catch (err) {
            S.showToast('Restore failed: ' + (err.message || err));
          }
        }));
      } catch (err) {
        S.showToast('Checkpoints error: ' + (err.message || err));
      }
    };
    document.getElementById('btn-history')?.addEventListener('click', () => { if (histModal) histModal.style.display = 'flex'; loadCheckpoints(); });
    document.getElementById('btn-hist-close')?.addEventListener('click', () => { if (histModal) histModal.style.display = 'none'; });
    document.getElementById('btn-cp-save')?.addEventListener('click', async () => {
      const inp = document.getElementById('cp-label-input');
      const lbl = (inp?.value || '').trim() || `Checkpoint rev ${S.state.project?.rev || 1}`;
      try {
        const res = await fetch('/api/checkpoints', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', label: lbl }) });
        const j = await res.json().catch(() => ({}));
        if (res.ok && j.ok) { if (inp) inp.value = ''; loadCheckpoints(); S.showToast(`Saved: ${lbl}`); }
        else S.showToast(j.error || 'Save checkpoint failed');
      } catch (err) {
        S.showToast('Save checkpoint error: ' + (err.message || err));
      }
    });

    document.getElementById('btn-proposals-chip')?.addEventListener('click', () => {
      document.getElementById('btn-right-ai-notes')?.click();
    });
    document.getElementById('btn-notes-chip')?.addEventListener('click', () => {
      document.getElementById('btn-right-ai-notes')?.click();
    });

    window.addEventListener('mousedown', e => { if (!e.target.closest?.('#clip-menu') && !e.target.closest?.('.menu-wrap')) closeMenus(); });
    window.addEventListener('keydown', async e => {
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      // Suppress conflicting WebView2 browser shortcuts
      if (e.key === 'F5' || (ctrl && ['r', 'f', 'p', '=', '+', '-', '0'].includes(k))) {
        e.preventDefault();
        return;
      }
      if (ctrl && k === 's') {
        e.preventDefault();
        try {
          const ok = typeof S.saveNow === 'function' ? await S.saveNow() : false;
          if (ok) {
            updateSavedLabel();
            S.showToast(`Saved ${S.state.savedAt || ''}`.trim());
          }
        } catch (err) {
          S.showToast('Save failed: ' + (err.message || err));
        }
        return;
      }
      if (e.key === 'Escape') { if (sourcePreviewState) { closeSourcePreview(); return; } closeAllModals(); return; }
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

      if (e.code === 'Space') { e.preventDefault(); if (sourcePreviewState) closeSourcePreview(); window.PreviewEngine.togglePlay(); }
      else if (k === 'k' && !ctrl) window.PreviewEngine.pause();
      else if (k === 'l' && !ctrl) { const r = S.state.playing && S.state.shuttleRate >= 1 ? Math.min(4, S.state.shuttleRate * 2) : 1; window.PreviewEngine.play(r); }
      else if (k === 'j' && !ctrl) window.PreviewEngine.seek(S.state.playhead - 2);
      else if (e.key === 'ArrowLeft') { e.preventDefault(); window.PreviewEngine.seek(S.state.playhead - (e.shiftKey ? 1 : 0.1)); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); window.PreviewEngine.seek(S.state.playhead + (e.shiftKey ? 1 : 0.1)); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); jumpCut(-1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); jumpCut(1); }
      else if (e.key === 'Home') window.PreviewEngine.seek(0);
      else if (e.key === 'End') window.PreviewEngine.seek(S.totalDuration());
      else if (ctrl && e.shiftKey && k === 'b') { e.preventDefault(); splitAllAtPlayhead(); }
      else if ((ctrl && k === 'b') || (k === 's' && !ctrl)) { e.preventDefault(); splitAtPlayhead(); }
      else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); deleteSelected(e.shiftKey); }
      else if (k === 'q' && !ctrl) { e.preventDefault(); rippleTrim('left'); }
      else if (k === 'w' && !ctrl) { e.preventDefault(); rippleTrim('right'); }
      else if (k === 'v' && !ctrl) { e.preventDefault(); toggleDisableSelected(); }
      else if (ctrl && k === 'c') { e.preventDefault(); copySelected(); }
      else if (ctrl && k === 'v') { e.preventDefault(); pasteAtPlayhead(); }
      else if (ctrl && k === 'd') { e.preventDefault(); if (S.state.selected) duplicateClip(S.state.selected.type, S.state.selected.id); }
      else if (k === 'p' && !ctrl) { e.preventDefault(); toggleMagnet(); }
      else if ((e.key === '`' || e.key === '~') && !ctrl) { e.preventDefault(); toggleLinkage(); }
      else if (k === 'n' && !ctrl) { e.preventDefault(); toggleSnap(); }
      else if (e.shiftKey && k === 'z' && !ctrl) { e.preventDefault(); window.TimelineView.zoomToFit(); }
      else if (ctrl && k === 'i') { e.preventDefault(); document.getElementById('file-import-input')?.click(); }
      else if (e.altKey && e.shiftKey && k === 'g') { e.preventDefault(); ungroupSelected(); }
      else if (e.altKey && !e.shiftKey && k === 'g') { e.preventDefault(); groupSelected(); }
      else if (k === 'a' && !ctrl && !e.altKey) { e.preventDefault(); document.getElementById('btn-tool-select')?.click(); }
      else if (k === 'b' && !ctrl && !e.altKey) { e.preventDefault(); document.getElementById('btn-tool-blade')?.click(); }
      else if (e.key === '?' && !ctrl) { const m = document.getElementById('shortcuts-modal'); if (m) m.style.display = 'flex'; }
      else if (ctrl && e.shiftKey && k === 'm') {
        e.preventDefault();
        const isMix = document.getElementById('right-mixer')?.classList.contains('active');
        document.querySelector(`[data-right-tab="${isMix ? 'inspector' : 'mixer'}"]`)?.click();
      }
      else if (k === 'm' && !ctrl) addMarkerAtPlayhead();
      else if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); S.undo(); }
      else if (ctrl && (k === 'y' || (e.shiftKey && k === 'z'))) { e.preventDefault(); S.redo(); }
    });

    // Custom CapCut-style delayed hover tooltip for every icon/button/control
    const initTooltips = () => {
      if (document.getElementById('cc-tip')) return;
      const tip = document.createElement('div');
      tip.id = 'cc-tip';
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);

      let timer = 0, activeEl = null;
      const hide = () => {
        if (timer) { clearTimeout(timer); timer = 0; }
        activeEl = null;
        tip.classList.remove('is-open');
      };
      const showFor = el => {
        const raw = (el.getAttribute('data-tip') || el.getAttribute('aria-label') || '').trim();
        if (!raw) return;
        // Parse trailing shortcut in parentheses like "Split at playhead (Ctrl+B)"
        let desc = raw, key = '';
        const m = raw.match(/^(.*?)\s*\(([^()]{1,18})\)\s*$/);
        if (m && m[1].trim() && !/^\d+(\.\d+)?s$/.test(m[2])) {
          desc = m[1].trim();
          key = m[2].trim();
        }
        tip.innerHTML = `<span class="cc-tip-txt">${escHtml(desc)}</span>` + (key ? `<span class="cc-tip-key">${escHtml(key)}</span>` : '');
        const r = el.getBoundingClientRect();
        tip.style.left = '-9999px'; tip.style.top = '-9999px';
        tip.classList.add('is-open');
        const tw = tip.offsetWidth || 120, th = tip.offsetHeight || 24;
        const pad = 8;
        let x = Math.round(r.left + r.width / 2 - tw / 2);
        x = Math.max(pad, Math.min(window.innerWidth - tw - pad, x));
        let y = Math.round(r.top - th - 7);
        if (y < pad) y = Math.round(r.bottom + 7);
        if (y + th > window.innerHeight - pad) y = Math.max(pad, window.innerHeight - th - pad);
        tip.style.left = x + 'px';
        tip.style.top = y + 'px';
      };

      const findTipTarget = node => {
        const el = node?.closest?.('button, [title], [data-tip], [aria-label]');
        if (!el) return null;
        if (el.hasAttribute('title')) {
          const tv = el.getAttribute('title');
          if (tv && tv.trim()) {
            el.setAttribute('data-tip', tv);
            el.removeAttribute('title'); // suppress slow native OS tooltip
          }
        }
        return (el.getAttribute('data-tip') || el.getAttribute('aria-label')) ? el : null;
      };

      // Pre-strip title tooltips lazily on hover and auto-label icon-only rail tabs
      document.querySelectorAll('.itab[data-left-tab]').forEach(b => {
        if (!b.getAttribute('title') && !b.getAttribute('data-tip')) {
          const tips = {
            media: 'Media — Footage, photos & audio files',
            audio: 'Audio — Music & SFX library',
            text: 'Text — Transcript & text overlays',
            graphics: 'Graphics — Lower-thirds, callouts, shapes & adjustment layers',
            effects: 'Effects — Visual FX overlays',
            transitions: 'Transitions — Cuts, fades, wipes & slides',
            filters: 'Filters — One-click color grading looks',
            captions: 'Captions — Auto-transcribe (Whisper), SRT & Karaoke',
          };
          const t = tips[b.dataset.leftTab];
          if (t) b.setAttribute('data-tip', t);
        }
      });

      document.addEventListener('mouseover', e => {
        const el = findTipTarget(e.target);
        if (el === activeEl) return;
        hide();
        if (!el) return;
        activeEl = el;
        timer = setTimeout(() => { if (activeEl === el && el.isConnected) showFor(el); }, 420);
      }, { passive: true });
      document.addEventListener('mouseout', e => {
        if (activeEl && !activeEl.contains(e.relatedTarget)) hide();
      }, { passive: true });
      document.addEventListener('mousedown', hide, { passive: true });
      document.addEventListener('scroll', hide, { passive: true, capture: true });
      document.addEventListener('wheel', hide, { passive: true });
    };

    initSplitters();
    initTooltips();
    window.PreviewEngine.init();
    window.TimelineView.init();
    window.InspectorView.init();
    window.TranscriptView.init();
    window.ProUI?.mountScopes?.(document.querySelector('.stage-canvas') || document.getElementById('preview-stage'));
    window.ProUI?.mountVuMeter?.(document.getElementById('vu-meter-dock'));

    S.subscribe(r => {
      if (r === 'loaded' || r === 'external_reload') { renderProjectPicker(); renderMedia(); updateSavedLabel(); syncAspectUi(); syncReverseButton(); }
      if (r === 'meta' || r === 'edit' || r === 'undo' || r === 'redo') { renderProjectPicker(); renderMedia(); if (r === 'meta') { renderLibrary(); renderProjectsDashboard(); } syncReverseButton(); }
      if (r === 'saved') updateSavedLabel();
      if (r === 'loaded' || r === 'external_reload' || r === 'edit' || r === 'undo' || r === 'redo' || r === 'select') {
        syncReverseButton();
        if (activeLeftTab === 'graphics') window.GraphicsPack?.renderGallery?.(document.getElementById('graphics-panel'));
        else if (activeLeftTab === 'effects') renderEffects();
        else if (activeLeftTab === 'transitions') renderTransitions();
        else if (activeLeftTab === 'filters') renderFilters();
        else if (activeLeftTab === 'captions') renderCaptions();
        if (document.getElementById('right-ainotes')?.classList.contains('active')) {
          window.InspectorView?.renderAiNotes?.();
        }
      } else if (r === 'playhead') {
        syncReverseButton();
        if (activeLeftTab === 'effects' || activeLeftTab === 'transitions' || activeLeftTab === 'filters') {
          const curKey = getTargetShots().map(x => x.id).join(',');
          if (curKey !== lastPresetShotId) {
            if (activeLeftTab === 'effects') renderEffects();
            else if (activeLeftTab === 'transitions') renderTransitions();
            else if (activeLeftTab === 'filters') renderFilters();
          }
        }
      }
    });

    syncProxyButton();
    syncAllSliderFills(document);
    await S.loadProject(false);
    await S.loadMetaLists();
    await loadPinnedFolders();
    syncAspectUi();
    syncAllSliderFills(document);
    connectSSE();
  }

  document.addEventListener('DOMContentLoaded', init);
  return {
    switchLeftTab, renderEffects, renderTransitions, renderFilters, renderCaptions,
    autoGenerateCaptions, applyCaptionStylePreset, toggleKaraokeMode, clearGeneratedCaptions,
    freezeFrameAtPlayhead, toggleReverseSelected,
    groupSelected, ungroupSelected, importMediaFiles,
    splitAtPlayhead, splitAllAtPlayhead, rippleTrim, closeAllGaps, deleteSelected, toggleDisableSelected,
    copySelected, pasteAtPlayhead, duplicateClip, jumpCut, toggleMagnet, toggleLinkage, toggleSnap,
    findPauses, addMarkerAtPlayhead, addAudioToTrack, uploadAudioFile, cleanLabel, openClipMenu,
    uiPrompt, uiConfirm, syncAllSliderFills, openProjectsDashboard,
  };
})();
