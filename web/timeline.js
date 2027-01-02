// Dynamic CapCut-style Timeline (V3 Phase 1): Main Filmstrip Lane + unlimited stackable overlay/audio sub-lanes,
// lane locking, drag lease safety, color-coded snap lines, slip edits (Alt+drag), disabled hatch, pause shades,
// page-turn auto-scroll, and wide 0.5–240 px/s zoom!
window.TimelineView = (() => {
  const S = window.EditorState;
  let scrollEl, innerEl, rulerCanvas, markersLayer, guidesLayer, snapLine, playheadEl, dynLabels, dynLanes;
  let isProgrammaticScroll = false;
  let beatLayerEl = null, beatScrollRaf = 0;
  let trPopoverEl = null, trPopoverShotId = null, trPopoverCleanup = null;
  let kfDiaRefs = [];
  const clipElMap = new Map();
  let selectedKeySet = new Set();
  let peakMipmapCache = new WeakMap();
  let voWaveCanvas = null, voWaveScrollRaf = 0;
  let lastVoWidthPx = 0, lastVoMuted = false, lastVoSliceKey = '', lastVoPeaksRef = null;
  let voSliceStart = -1, voSliceEnd = -1;
  let lastRulerTotalSec = 0, lastRulerWidthPx = 0, lastRulerZoom = 0;
  let rulerSliceStart = -1, rulerSliceEnd = -1;
  let wheelTargetX = null, wheelGlideRaf = 0;
  const SLICE_OVERSCAN_PX = 800;
  const SLICE_EDGE_MARGIN_PX = 200;
  const SLICE_SNAP_PX = 512;
  const SNAP_PX = 8;
  const RULER_SNAP_PX = 10;
  const SNAP_HYST_PX = 11;

  const FALLBACK_TRANSITIONS = [
    { id: 'none', label: 'None', dur: 0 },
    { id: 'crossfade', label: 'Crossfade', dur: 0.36 },
    { id: 'dip_black', label: 'Dip Black', dur: 0.56 },
    { id: 'zoom_cut', label: 'Zoom Cut', dur: 0.28 },
    { id: 'flash_white', label: 'Flash White', dur: 0.24 },
  ];
  const TRANSITIONS = (S.TRANSITION_PRESETS && typeof S.TRANSITION_PRESETS === 'object')
    ? Object.entries(S.TRANSITION_PRESETS).map(([id, cfg]) => ({
        id,
        label: cfg?.label || id,
        dur: Number(cfg?.dur ?? 0.45),
      }))
    : FALLBACK_TRANSITIONS;
  const TRANSITION_LABELS = Object.fromEntries(TRANSITIONS.map(t => [t.id, t.label]));
  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const roundKfT = t => Math.round(Number(t) * 20) / 20;
  const clipKey = (type, id) => `${type}:${id}`;
  const isLaneLocked = laneId => S.state.lockedLanes.has(laneId);
  const laneLockMsg = laneId => `${laneId === 'main' ? 'Main track' : (laneId === 'vo' ? 'VO track' : laneId)} is locked`;

  function injectFallbackStyles() {
    if (document.getElementById('tl-capcut-fallback')) return;
    const style = document.createElement('style');
    style.id = 'tl-capcut-fallback';
    style.textContent = `
      .tl-beat-layer { position: absolute; inset: 0; pointer-events: none; z-index: 1; overflow: hidden; }
      .tl-beat-dot { position: absolute; bottom: 0; width: 1.5px; height: 7px; transform: translateX(-50%); background: rgba(0, 206, 219, 0.58); pointer-events: none; }
      .tl-beat-dot.is-accent { height: 10px; background: rgba(255, 209, 102, 0.78); }
      .tl-clip-hdr { display: flex; align-items: center; gap: 4px; padding: 2px 5px; height: 15px; line-height: 1; box-sizing: border-box; background: rgba(11, 13, 16, 0.82); border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
      .tl-clip-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 9px; font-weight: 500; color: #f1f1f4; }
      .tl-clip-dur { flex: 0 0 auto; font-size: 8px; color: rgba(241, 241, 244, 0.58); font-variant-numeric: tabular-nums; }
      .tl-clip-badges { display: inline-flex; align-items: center; gap: 2px; flex: 0 0 auto; }
      .tl-badge { font-size: 7px; font-weight: 700; letter-spacing: 0.02em; padding: 1px 3px; border-radius: 1px; line-height: 1; color: #24d5e0; background: #0c393e; border: 1px solid rgba(0, 193, 205, 0.55); }
      .tl-badge-rev { background: rgba(255, 209, 102, 0.20); border-color: rgba(255, 209, 102, 0.55); color: #ffd166; }
      .tl-badge-cutout { background: #0c393e; border-color: rgba(0, 193, 205, 0.65); color: #24d5e0; }
      .tl-badge-ramp { background: rgba(0, 206, 219, 0.18); border-color: rgba(0, 206, 219, 0.55); color: #7ae5eb; }
      .tl-badge-fx { background: rgba(169, 139, 230, 0.24); border-color: rgba(169, 139, 230, 0.60); color: #d8c6ff; }
      .tl-kf-dia { position: absolute; bottom: 5px; width: 8px; height: 8px; transform: translateX(-50%) rotate(45deg); background: #f1f1f4; border: 1px solid #111114; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.55); z-index: 12; cursor: ew-resize; pointer-events: auto; transition: background-color 80ms, transform 80ms; }
      .tl-kf-dia:hover { background: #24d5e0; transform: translateX(-50%) rotate(45deg) scale(1.22); }
      .tl-kf-dia[data-active="1"] { background: #00c1cd; border-color: #fdfcf8; box-shadow: 0 0 0 1.5px rgba(0, 193, 205, 0.65); }
      .tl-tr-chip { position: absolute; top: 50%; transform: translate(-50%, -50%); width: 16px; height: 16px; padding: 0; border-radius: 1px; background: #1c1d22; color: #8b93a7; border: 1px solid rgba(255, 255, 255, 0.22); z-index: 13; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55); transition: background-color 80ms, border-color 80ms, color 80ms; }
      .tl-tr-chip:hover { background: #262830; color: #f1f1f4; border-color: rgba(255, 255, 255, 0.45); }
      .tl-tr-chip.active { background: #0c393e; color: #24d5e0; border-color: #00c1cd; }
      #tl-tr-popover { position: fixed; z-index: 150; width: 224px; background: #1b1c20; border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 4px; padding: 10px; box-shadow: 0 14px 36px rgba(0, 0, 0, 0.68); display: flex; flex-direction: column; gap: 8px; color: #f1f1f4; font-size: 11px; }
      #tl-tr-popover .tl-tr-head { display: flex; align-items: center; justify-content: space-between; font-size: 10.5px; font-weight: 600; color: #f1f1f4; letter-spacing: 0.01em; }
      #tl-tr-popover .tl-tr-close { background: transparent; border: none; color: #8b93a7; cursor: pointer; padding: 0 4px; font-size: 13px; line-height: 1; }
      #tl-tr-popover .tl-tr-close:hover { color: #f1f1f4; }
      #tl-tr-popover .tl-tr-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; }
      #tl-tr-popover .tl-tr-opt { background: #111114; border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 2px; color: #c7ccd8; font-size: 10.5px; padding: 5px 6px; cursor: pointer; text-align: left; transition: background-color 80ms, border-color 80ms, color 80ms; }
      #tl-tr-popover .tl-tr-opt:hover { background: #262830; color: #f1f1f4; }
      #tl-tr-popover .tl-tr-opt.active { background: #0c393e; border-color: #00c1cd; color: #24d5e0; font-weight: 600; }
      #tl-tr-popover .tl-tr-dur { display: flex; align-items: center; gap: 6px; font-size: 10px; color: #8b93a7; }
      #tl-tr-popover .tl-tr-dur input[type="range"] { flex: 1; min-width: 0; accent-color: #00c1cd; }
      #tl-tr-popover .tl-tr-dur-val { width: 32px; text-align: right; color: #f1f1f4; font-variant-numeric: tabular-nums; }
      .clip.graphic { background: linear-gradient(90deg, rgba(0, 193, 205, 0.24), rgba(14, 116, 144, 0.20)); border-top: 1.5px solid #00c1cd; border-left: 1px solid rgba(0, 193, 205, 0.40); border-right: 1px solid rgba(0, 193, 205, 0.40); }
      .clip.graphic .clip-label { display: flex; align-items: center; gap: 4px; padding: 2px 6px; font-size: 9px; line-height: 14px; color: #c9f7fa; font-weight: 500; }
      .clip.graphic .tl-gfx-ico { flex: 0 0 auto; display: inline-flex; color: #24d5e0; }
      .clip.graphic .tl-gfx-txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clip.adjustment { background: repeating-linear-gradient(-45deg, rgba(0, 193, 205, 0.16) 0px, rgba(0, 193, 205, 0.16) 5px, rgba(169, 139, 230, 0.16) 5px, rgba(169, 139, 230, 0.16) 10px), rgba(18, 22, 28, 0.72); border-top: 1.5px solid #a98be6; border-left: 1px solid rgba(169, 139, 230, 0.42); border-right: 1px solid rgba(0, 193, 205, 0.42); }
      .clip.adjustment .tl-adj-hdr { display: flex; align-items: center; gap: 4px; height: 100%; padding: 0 6px; box-sizing: border-box; pointer-events: none; }
      .clip.adjustment .tl-adj-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 9px; font-weight: 500; color: #e8e1ff; }
      .tl-badge-adj { background: rgba(169, 139, 230, 0.28); border-color: rgba(169, 139, 230, 0.68); color: #efe8ff; flex: 0 0 auto; }
      .lbl-ico.kind-gfx { color: #24d5e0; }
      .lbl-ico.kind-adj { color: #b99ef2; }
    `;
    // Prepend so styles.css rules always take precedence when present.
    document.head.insertBefore(style, document.head.firstChild);
  }

  function collectShotKfTimes(shot) {
    const kfs = shot?.keyframes;
    if (!kfs || typeof kfs !== 'object') return [];
    const seen = new Set();
    for (const arr of Object.values(kfs)) {
      if (!Array.isArray(arr)) continue;
      for (const entry of arr) {
        if (entry && Number.isFinite(Number(entry.t))) seen.add(roundKfT(entry.t));
      }
    }
    return [...seen].sort((a, b) => a - b);
  }

  function updateActiveKfDiamonds() {
    if (!kfDiaRefs.length) return;
    const ph = S.state.playhead;
    for (let i = 0; i < kfDiaRefs.length; i++) {
      const ref = kfDiaRefs[i];
      const active = Math.abs(ph - (ref.shotAt + ref.t)) <= 0.08;
      if (active) {
        if (ref.el.dataset.active !== '1') ref.el.dataset.active = '1';
      } else if (ref.el.dataset.active === '1') {
        delete ref.el.dataset.active;
      }
    }
  }

  function deleteShotKfAt(shotId, targetT) {
    const existing = (S.state.project?.shots || []).find(x => x.id === shotId);
    const shotLane = existing?.lane || 'main';
    if (isLaneLocked(shotLane)) { S.showToast(laneLockMsg(shotLane)); return; }
    const rt = roundKfT(targetT);
    let removed = 0;
    S.mutate(p => {
      const sh = (p.shots || []).find(x => x.id === shotId);
      if (!sh?.keyframes || typeof sh.keyframes !== 'object') return;
      for (const prop of Object.keys(sh.keyframes)) {
        const arr = sh.keyframes[prop];
        if (!Array.isArray(arr)) { delete sh.keyframes[prop]; continue; }
        const next = arr.filter(entry => {
          const hit = entry && Number.isFinite(Number(entry.t)) && roundKfT(entry.t) === rt;
          if (hit) removed++;
          return !hit;
        });
        if (next.length) sh.keyframes[prop] = next;
        else delete sh.keyframes[prop];
      }
      if (!Object.keys(sh.keyframes).length) delete sh.keyframes;
    }, 'edit');
    if (removed) S.showToast(`Removed keyframe @ ${rt.toFixed(2)}s`);
  }

  function closeTransitionPopover() {
    if (trPopoverCleanup) {
      const fn = trPopoverCleanup;
      trPopoverCleanup = null;
      fn();
    }
    if (trPopoverEl) {
      trPopoverEl.remove();
      trPopoverEl = null;
      trPopoverShotId = null;
    }
  }

  function openTransitionPopover(anchorEl, shotId) {
    if (trPopoverEl && trPopoverShotId === shotId) {
      closeTransitionPopover();
      return;
    }
    closeTransitionPopover();
    const shot = (S.state.project?.shots || []).find(x => x.id === shotId);
    if (!shot) return;
    const shotLane = shot.lane || 'main';
    const locked = isLaneLocked(shotLane);
    const curType = shot.transition || 'none';
    const presetDur = Number(S.TRANSITION_PRESETS?.[curType]?.dur);
    const curDur = Math.max(0.15, Math.min(1.5, Number(shot.transition_dur ?? (Number.isFinite(presetDur) && presetDur > 0 ? presetDur : 0.45))));

    const pop = document.createElement('div');
    pop.id = 'tl-tr-popover';
    pop.innerHTML = `
      <div class="tl-tr-head">
        <span>Transition</span>
        <button type="button" class="tl-tr-close" title="Close">×</button>
      </div>
      <div class="tl-tr-grid">
        ${TRANSITIONS.map(tr => `<button type="button" class="tl-tr-opt ${tr.id === curType ? 'active' : ''}" data-tr-val="${escHtml(tr.id)}">${escHtml(tr.label)}</button>`).join('')}
      </div>
      <label class="tl-tr-dur">
        <span>Dur</span>
        <input type="range" min="0.15" max="1.50" step="0.05" value="${curDur.toFixed(2)}" ${locked ? 'disabled' : ''}>
        <span class="tl-tr-dur-val">${curDur.toFixed(2)}s</span>
      </label>
    `;
    document.body.appendChild(pop);
    trPopoverEl = pop;
    trPopoverShotId = shotId;

    // Clamp popover inside viewport bounds
    const aRect = anchorEl.getBoundingClientRect();
    const pRect = pop.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(window.innerWidth - pRect.width - margin, aRect.left + aRect.width / 2 - pRect.width / 2));
    let top = aRect.top - pRect.height - 6;
    if (top < margin) top = Math.min(window.innerHeight - pRect.height - margin, aRect.bottom + 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const slider = pop.querySelector('input[type="range"]');
    const durValEl = pop.querySelector('.tl-tr-dur-val');
    let origDur = curDur;
    let hadExplicitDur = shot.transition_dur !== undefined && shot.transition_dur !== null;
    let dirtyDur = false;

    trPopoverCleanup = () => {
      if (dirtyDur) {
        const shLive = (S.state.project?.shots || []).find(x => x.id === shotId);
        if (shLive) {
          if (hadExplicitDur) shLive.transition_dur = origDur;
          else delete shLive.transition_dur;
        }
        dirtyDur = false;
      }
    };

    pop.addEventListener('mousedown', e => e.stopPropagation());
    pop.querySelector('.tl-tr-close')?.addEventListener('click', closeTransitionPopover);

    pop.querySelectorAll('[data-tr-val]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (isLaneLocked(shotLane)) { S.showToast(laneLockMsg(shotLane)); return; }
        const val = btn.dataset.trVal;
        const durVal = Number(slider?.value || curDur);
        if (dirtyDur) {
          const shLive = (S.state.project?.shots || []).find(x => x.id === shotId);
          if (shLive) {
            if (hadExplicitDur) shLive.transition_dur = origDur;
            else delete shLive.transition_dur;
          }
          dirtyDur = false;
        }
        S.mutate(p => {
          const sh = (p.shots || []).find(x => x.id === shotId);
          if (!sh) return;
          sh.transition = val;
          if (val !== 'none') sh.transition_dur = S.round2(durVal);
        }, 'edit');
        if (val !== 'none') {
          origDur = S.round2(durVal);
          hadExplicitDur = true;
        }
        S.showToast(`Transition: ${TRANSITION_LABELS[val] || val}`);
        pop.querySelectorAll('[data-tr-val]').forEach(b => b.classList.toggle('active', b.dataset.trVal === val));
      });
    });

    slider?.addEventListener('input', () => {
      if (isLaneLocked(shotLane)) return;
      const v = Math.max(0.15, Math.min(1.5, Number(slider.value)));
      if (durValEl) durValEl.textContent = `${v.toFixed(2)}s`;
      const shLive = (S.state.project?.shots || []).find(x => x.id === shotId);
      if (shLive) {
        shLive.transition_dur = S.round2(v);
        dirtyDur = true;
      }
    });
    slider?.addEventListener('change', () => {
      if (isLaneLocked(shotLane)) { S.showToast(laneLockMsg(shotLane)); return; }
      const v = S.round2(Math.max(0.15, Math.min(1.5, Number(slider.value))));
      const shLive = (S.state.project?.shots || []).find(x => x.id === shotId);
      if (shLive) {
        if (hadExplicitDur) shLive.transition_dur = origDur;
        else delete shLive.transition_dur;
      }
      dirtyDur = false;
      let nextTr = null;
      S.mutate(p => {
        const sh = (p.shots || []).find(x => x.id === shotId);
        if (!sh) return;
        sh.transition_dur = v;
        if (!sh.transition || sh.transition === 'none') sh.transition = 'crossfade';
        nextTr = sh.transition;
      }, 'edit');
      origDur = v;
      hadExplicitDur = true;
      if (nextTr) pop.querySelectorAll('[data-tr-val]').forEach(b => b.classList.toggle('active', b.dataset.trVal === nextTr));
      S.showToast(`Transition duration → ${v.toFixed(2)}s`);
    });
  }

  function renderBeatMarkers() {
    if (!beatLayerEl || !S.state.project) return;
    beatLayerEl.innerHTML = '';
    const beats = S.state.project.beat_markers;
    if (!Array.isArray(beats) || !beats.length) return;
    const pps = S.state.zoomPxPerSec;
    const minT = Math.max(0, (scrollEl.scrollLeft - 80) / pps);
    const maxT = (scrollEl.scrollLeft + scrollEl.clientWidth + 80) / pps;
    const maxNodes = 400;
    const frag = document.createDocumentFragment();
    let count = 0;
    for (let i = 0; i < beats.length; i++) {
      const raw = beats[i];
      const t = typeof raw === 'number' ? raw : Number(raw?.t);
      if (!Number.isFinite(t) || t < minT) continue;
      if (t > maxT) break;
      if (count >= maxNodes) break;
      const isAccent = typeof raw === 'object' && raw !== null
        ? !!(raw.accent || raw.strong || raw.downbeat)
        : (i % 4 === 0);
      const dot = document.createElement('span');
      dot.className = 'tl-beat-dot' + (isAccent ? ' is-accent' : '');
      dot.style.left = px(t).toFixed(1) + 'px';
      frag.appendChild(dot);
      count++;
    }
    beatLayerEl.appendChild(frag);
  }

  const px = sec => sec * S.state.zoomPxPerSec;
  const secFromX = x => Math.max(0, x / Math.max(0.5, S.state.zoomPxPerSec || 14));
  // Always derive snap tolerance from screen pixels converted to timeline seconds
  // via SNAP_PX / Math.max(1, pxPerSec) so extreme zoom-out never pulls across huge spans.
  const snapAtPx = (rawSec, snapPx = SNAP_PX, excludeId = null, bypass = false) => {
    const pps = Math.max(0.5, Number(S.state.zoomPxPerSec) || 14);
    const safePps = Math.max(1, pps);
    const threshSec = snapPx / safePps;
    if (!bypass && S.state.snapLastTarget !== null) {
      const hystSec = SNAP_HYST_PX / safePps;
      if (Math.abs(rawSec - S.state.snapLastTarget) > hystSec) {
        S.state.snapLastTarget = null;
        S.state.snapLastKind = '';
      }
    }
    // S.snapTime divides threshPx by zoomPxPerSec, so multiply back by pps to enforce threshSec.
    const effectiveThreshPx = threshSec * pps;
    return S.snapTime(rawSec, effectiveThreshPx, excludeId, bypass);
  };

  // Snap BOTH start and end edges when dragging a clip horizontally; choose whichever edge is closer.
  function snapClipEdges(rawStart, clipDur, excludeId = null, bypass = false, snapPx = SNAP_PX) {
    if (bypass) {
      S.state.snapLastTarget = null;
      S.state.snapLastKind = '';
      return { start: rawStart, snapT: null };
    }
    const prevTarget = S.state.snapLastTarget;
    const prevKind = S.state.snapLastKind;
    const rawEnd = rawStart + clipDur;

    // Test start edge
    S.state.snapLastTarget = prevTarget;
    S.state.snapLastKind = prevKind;
    const startSnap = snapAtPx(rawStart, snapPx, excludeId, false);
    const startKind = S.state.snapLastKind;
    const startTarget = S.state.snapLastTarget;
    const startDiff = startKind ? Math.abs(startSnap - rawStart) : Infinity;

    // Test end edge
    S.state.snapLastTarget = prevTarget;
    S.state.snapLastKind = prevKind;
    const endSnap = snapAtPx(rawEnd, snapPx, excludeId, false);
    const endKind = S.state.snapLastKind;
    const endTarget = S.state.snapLastTarget;
    const endDiff = endKind ? Math.abs(endSnap - rawEnd) : Infinity;

    if (startDiff === Infinity && endDiff === Infinity) {
      S.state.snapLastTarget = null;
      S.state.snapLastKind = '';
      return { start: rawStart, snapT: null };
    }
    if (endDiff < startDiff) {
      S.state.snapLastTarget = endTarget;
      S.state.snapLastKind = endKind;
      return { start: endSnap - clipDur, snapT: endSnap };
    }
    S.state.snapLastTarget = startTarget;
    S.state.snapLastKind = startKind;
    return { start: startSnap, snapT: startSnap };
  }

  const showSnap = sec => {
    if (sec === null || !S.state.snapLastKind) {
      snapLine.style.display = 'none';
      snapLine.className = 'snap-line';
      return;
    }
    snapLine.style.left = px(sec) + 'px';
    snapLine.className = 'snap-line ' + (['playhead', 'marker'].includes(S.state.snapLastKind) ? 'is-amber' : 'is-cyan');
    snapLine.style.display = 'block';
  };

  const shortName = raw => (raw || '').split(/[\\/]/).pop()
    .replace(/^\d+[a-z]?_\d+m\d+s_/, '').replace(/^\d+[a-z]?[.\s_-]+/, '')
    .replace(/\.(mp4|mov|mkv|png|jpg|jpeg|webp|wav|mp3|m4a|flac)$/i, '')
    .replace(/_/g, ' ').trim() || 'Clip';

  const ICONS = {
    eye: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    eyeOff: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10 10 0 0112 19c-7 0-11-7-11-7a18.5 18.5 0 015.06-5.94M9.9 4.24A9 9 0 0112 4c7 0 11 7 11 7a18.5 18.5 0 01-2.16 3.19M1 1l22 22"/></svg>',
    spkOff: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M23 9l-6 6M17 9l6 6"/></svg>',
    film: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16"/></svg>',
    cam: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="M16 10l6-3v10l-6-3v-4z"/></svg>',
    text: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M12 6v13M8 19h8"/></svg>',
    mic: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v3"/></svg>',
    note: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
    lock: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/></svg>',
    aiLock: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8 4v6c0 5-3.5 9-8 10-4.5-1-8-5-8-10V6l8-4z"/></svg>',
    unlock: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 017.8-1"/></svg>',
    trSeam: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 2.5L6 6l-4.5 3.5V2.5zM10.5 2.5L6 6l4.5 3.5V2.5z" fill="currentColor" fill-opacity="0.28"/></svg>',
    spark: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z"/></svg>',
    layers: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>',
  };

  function syncFollowBtn() {
    const btn = document.getElementById('btn-follow');
    if (btn) btn.style.display = S.state.autoFollow ? 'none' : 'inline-flex';
  }

  function enableAutoFollow() {
    S.state.autoFollow = true;
    syncFollowBtn();
    const x = px(S.state.playhead);
    const viewW = scrollEl.clientWidth;
    isProgrammaticScroll = true;
    scrollEl.scrollLeft = Math.max(0, x - viewW * 0.10);
    requestAnimationFrame(() => { isProgrammaticScroll = false; });
  }

  function zoomToFit() {
    if (!S.state.project || !scrollEl) return;
    const tot = Math.max(5, S.totalDuration());
    const availW = Math.max(120, scrollEl.clientWidth - 90);
    const z = Math.max(0.5, Math.min(240, Math.round((availW / tot) * 10) / 10));
    S.state.zoomPxPerSec = z;
    const zoomInput = document.getElementById('tl-zoom');
    if (zoomInput) zoomInput.value = Math.max(1, Math.min(240, Math.round(z)));
    render();
    isProgrammaticScroll = true;
    scrollEl.scrollLeft = 0;
    requestAnimationFrame(() => { isProgrammaticScroll = false; });
  }

  function updatePlayhead() {
    const x = px(S.state.playhead);
    playheadEl.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
    updateActiveKfDiamonds();
    if (S.state.playing && S.state.autoFollow) {
      const viewW = scrollEl.clientWidth;
      if (x > scrollEl.scrollLeft + viewW * 0.90 || x < scrollEl.scrollLeft) {
        isProgrammaticScroll = true;
        scrollEl.scrollLeft = Math.max(0, x - viewW * 0.10);
        requestAnimationFrame(() => { isProgrammaticScroll = false; });
      }
    }
  }

  function computeSliceRange(totalW, viewW, scrollL) {
    const targetW = Math.min(totalW, viewW + SLICE_OVERSCAN_PX * 2);
    const maxStart = Math.max(0, totalW - targetW);
    const rawStart = Math.floor((scrollL - SLICE_OVERSCAN_PX) / SLICE_SNAP_PX) * SLICE_SNAP_PX;
    const start = Math.max(0, Math.min(maxStart, rawStart));
    return { start, width: Math.max(100, Math.ceil(targetW)) };
  }

  function renderRulerSlice(force = false) {
    if (!rulerCanvas || !scrollEl) return;
    const totalW = Math.max(100, Math.ceil(lastRulerWidthPx || innerEl?.clientWidth || scrollEl.clientWidth || 100));
    const viewW = Math.max(1, scrollEl.clientWidth || 1000);
    const scrollL = scrollEl.scrollLeft || 0;
    const pps = S.state.zoomPxPerSec || 14;
    if (!force && pps === lastRulerZoom && rulerSliceStart >= 0) {
      const needL = Math.max(0, scrollL - SLICE_EDGE_MARGIN_PX);
      const needR = Math.min(totalW, scrollL + viewW + SLICE_EDGE_MARGIN_PX);
      if (rulerSliceStart <= needL && rulerSliceEnd >= needR) return;
    }
    const { start: sliceStartX, width: sliceW } = computeSliceRange(totalW, viewW, scrollL);
    rulerSliceStart = sliceStartX;
    rulerSliceEnd = sliceStartX + sliceW;
    lastRulerZoom = pps;

    if (rulerCanvas.width !== sliceW) rulerCanvas.width = sliceW;
    if (rulerCanvas.height !== 24) rulerCanvas.height = 24;
    rulerCanvas.style.width = sliceW + 'px';
    rulerCanvas.style.marginLeft = sliceStartX + 'px';

    const ctx = rulerCanvas.getContext('2d');
    ctx.fillStyle = '#111114'; ctx.fillRect(0, 0, sliceW, 24);
    const major = pps < 2 ? 120 : pps < 4 ? 60 : pps < 8 ? 30 : pps < 18 ? 15 : pps < 35 ? 5 : pps < 90 ? 2 : 1;
    const minor = major >= 60 ? 15 : major >= 15 ? 5 : 1;
    const minT = Math.max(0, Math.floor((sliceStartX / pps) / minor) * minor);
    const maxT = Math.min(lastRulerTotalSec, Math.ceil(((sliceStartX + sliceW) / pps) / minor) * minor + minor);
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.fillStyle = 'rgba(241,241,244,0.52)';
    ctx.font = '9.5px "Inter", system-ui, sans-serif';
    ctx.beginPath();
    for (let t = minT; t <= maxT; t += minor) {
      const gx = Math.round(t * pps) + 0.5;
      const lx = gx - sliceStartX;
      if (lx < -2 || lx > sliceW + 2) continue;
      const isMaj = Math.round(t) % major === 0;
      ctx.moveTo(lx, isMaj ? 13 : 19);
      ctx.lineTo(lx, 24);
    }
    ctx.stroke();
    for (let t = minT; t <= maxT; t += minor) {
      if (Math.round(t) % major !== 0) continue;
      const lx = Math.round(t * pps) + 0.5 - sliceStartX;
      if (lx < -40 || lx > sliceW + 4) continue;
      ctx.fillText(`${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`, lx + 4, 11);
    }
  }

  function drawRuler(totalSec, widthPx) {
    lastRulerTotalSec = totalSec;
    lastRulerWidthPx = widthPx;
    rulerSliceStart = -1;
    rulerSliceEnd = -1;
    renderRulerSlice(true);
  }

  // 1D power-of-two peak mipmap pyramid cached per peaks array via WeakMap (auto-GC'd on array swap)
  function getPeakMipmap(peaks) {
    if (!peaks?.length) return null;
    const cached = peakMipmapCache.get(peaks);
    if (cached) return cached;
    const base = new Float32Array(peaks.length);
    for (let i = 0; i < peaks.length; i++) base[i] = Number(peaks[i]) || 0;
    const levels = [base];
    let prev = base;
    while (prev.length > 1) {
      const nextLen = Math.ceil(prev.length / 2);
      const next = new Float32Array(nextLen);
      for (let i = 0; i < nextLen; i++) {
        const i0 = i << 1;
        const i1 = i0 | 1;
        const a = prev[i0];
        const b = i1 < prev.length ? prev[i1] : 0;
        next[i] = a > b ? a : b;
      }
      levels.push(next);
      prev = next;
    }
    peakMipmapCache.set(peaks, levels);
    return levels;
  }

  function drawWaveform(canvas, peaks, color, h, opts) {
    const levels = getPeakMipmap(peaks);
    if (!levels?.length) return;
    const ctx = canvas.getContext('2d');
    const sliceW = canvas.width;
    const totalPx = Math.max(1, Number(opts?.totalPx) || sliceW);
    const sliceStartX = Math.max(0, Number(opts?.sliceStartX) || 0);
    const startFrac = Math.max(0, Math.min(1, Number(opts?.startFrac ?? 0)));
    const endFrac = Math.max(startFrac, Math.min(1, Number(opts?.endFrac ?? 1)));
    const spanFrac = Math.max(1e-6, endFrac - startFrac);
    const baseLen = levels[0].length;
    const samplesPerPixel = (baseLen * spanFrac) / totalPx;
    const levelIdx = Math.max(0, Math.min(levels.length - 1, Math.floor(Math.log2(Math.max(1, samplesPerPixel)))));
    const active = levels[levelIdx];
    const activeLen = active.length;

    ctx.clearRect(0, 0, sliceW, h);
    if (sliceStartX >= totalPx || activeLen === 0) return;

    const step = 3, barW = 2;
    const baseLine = h - 1;
    const maxBarH = Math.max(6, h - 5);
    const visibleEnd = Math.min(sliceStartX + sliceW, totalPx);

    // Subtle horizontal level reference line (CapCut style)
    const refY = Math.round(h * 0.42) + 0.5;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(0, refY, sliceW, 1);

    // Align bars to global timeline coordinates so scrolling never shimmers or slides bars
    const firstBar = Math.max(0, Math.floor(sliceStartX / step));
    const lastBar = Math.ceil(visibleEnd / step);
    const hotCaps = [];
    ctx.fillStyle = color;
    for (let i = firstBar; i <= lastBar; i++) {
      const globalX = i * step;
      if (globalX >= totalPx) break;
      const localX = globalX - sliceStartX;
      if (localX + barW < 0 || localX > sliceW) continue;
      const f0 = startFrac + (globalX / totalPx) * spanFrac;
      const f1 = startFrac + ((globalX + step) / totalPx) * spanFrac;
      const idx0 = Math.min(activeLen - 1, Math.max(0, Math.floor(f0 * activeLen)));
      const idx1 = Math.min(activeLen - 1, Math.max(idx0, Math.floor(f1 * activeLen) - 1));
      let peak = active[idx0] || 0;
      for (let j = idx0 + 1; j <= idx1; j++) {
        if (active[j] > peak) peak = active[j];
      }
      // True silence stays completely flat/empty so exact pauses & cuts jump off the screen
      if (peak < 0.025) continue;
      const amp = Math.min(1, Math.pow(peak, 0.72));
      const bh = Math.max(2, Math.round(amp * maxBarH));
      const y = baseLine - bh;
      ctx.fillRect(localX, y, barW, bh);
      // Defer warm amber/orange clipping tip caps to a single batched fillStyle pass
      if (amp >= 0.80 && bh >= 5) hotCaps.push(localX, y);
    }
    if (hotCaps.length) {
      ctx.fillStyle = '#f29346';
      for (let k = 0; k < hotCaps.length; k += 2) {
        ctx.fillRect(hotCaps[k], hotCaps[k + 1], barW, 2);
      }
    }
  }

  function renderVoWaveformSlice(force = false) {
    if (!scrollEl || !dynLanes) return;
    const voClips = dynLanes.querySelectorAll('.clip.vo');
    const wf = S.state.waveform;
    const peaks = wf?.peaks || null;
    const wfDur = Number(wf?.duration || 0);
    const totalW = Math.max(100, Math.ceil(lastVoWidthPx || innerEl?.clientWidth || scrollEl.clientWidth || 100));
    const viewW = Math.max(1, scrollEl.clientWidth || 1000);
    const scrollL = scrollEl.scrollLeft || 0;
    const viewL = Math.max(0, scrollL - SLICE_EDGE_MARGIN_PX);
    const viewR = Math.min(totalW, scrollL + viewW + SLICE_EDGE_MARGIN_PX);
    const voH = 32;
    const color = lastVoMuted ? 'rgba(110, 114, 126, 0.45)' : 'rgba(0, 206, 219, 0.92)';

    if (!voClips.length) {
      if (!voWaveCanvas) return;
      const voTotalPx = wfDur > 0 ? Math.max(1, px(wfDur)) : totalW;
      const { start: sliceStartX, width: sliceW } = computeSliceRange(totalW, viewW, scrollL);
      if (voWaveCanvas.width !== sliceW) voWaveCanvas.width = sliceW;
      if (voWaveCanvas.height !== 48) voWaveCanvas.height = 48;
      voWaveCanvas.style.position = 'absolute';
      voWaveCanvas.style.top = '0';
      voWaveCanvas.style.bottom = '0';
      voWaveCanvas.style.right = 'auto';
      voWaveCanvas.style.left = sliceStartX + 'px';
      voWaveCanvas.style.width = sliceW + 'px';
      voWaveCanvas.style.height = '100%';
      voWaveCanvas.style.pointerEvents = 'none';
      if (peaks?.length) {
        drawWaveform(voWaveCanvas, peaks, color, 48, { sliceStartX, totalPx: voTotalPx, dur: wfDur });
      } else {
        voWaveCanvas.getContext('2d').clearRect(0, 0, sliceW, 48);
      }
      return;
    }

    lastVoPeaksRef = peaks;
    voSliceStart = viewL;
    voSliceEnd = viewR;
    lastVoSliceKey = `${viewL}|${viewR}|${lastVoMuted ? 1 : 0}|${peaks?.length || 0}|${S.state.zoomPxPerSec}`;

    voClips.forEach(el => {
      const wrap = el.querySelector('.clip-wave-wrap');
      if (!wrap) return;
      let cv = wrap.querySelector('canvas.wave');
      if (!cv) {
        cv = document.createElement('canvas');
        cv.className = 'wave';
        wrap.appendChild(cv);
      }
      const cStart = Number(el.dataset.tlStart || 0);
      const cIn = Math.max(0, Number(el.dataset.voIn || 0));
      const cDur = Math.max(0.01, Number(el.dataset.voDur || 0));
      const clipX = px(cStart);
      const clipW = Math.max(1, px(cDur));
      const clipEndX = clipX + clipW;

      // Skip offscreen clips cleanly
      if (clipEndX < viewL || clipX > viewR) return;

      const localL = Math.max(0, Math.floor(viewL - clipX));
      const localR = Math.min(Math.ceil(clipW), Math.ceil(viewR - clipX));
      const sliceW = Math.max(1, Math.min(4096, localR - localL));
      const clipKey = `${localL}|${sliceW}|${clipW.toFixed(1)}|${cIn.toFixed(2)}|${cDur.toFixed(2)}|${lastVoMuted ? 1 : 0}|${peaks?.length || 0}`;
      if (!force && cv.dataset.sliceKey === clipKey) return;
      cv.dataset.sliceKey = clipKey;

      if (cv.width !== sliceW) cv.width = sliceW;
      if (cv.height !== voH) cv.height = voH;
      cv.style.position = 'absolute';
      cv.style.top = '0';
      cv.style.bottom = '0';
      cv.style.right = 'auto';
      cv.style.left = localL + 'px';
      cv.style.width = sliceW + 'px';
      cv.style.height = '100%';
      cv.style.pointerEvents = 'none';

      if (peaks?.length && wfDur > 0) {
        const clipMuted = lastVoMuted || el.classList.contains('disabled');
        const clipColor = clipMuted ? 'rgba(110, 114, 126, 0.45)' : 'rgba(0, 206, 219, 0.92)';
        const startFrac = Math.max(0, Math.min(1, cIn / wfDur));
        const endFrac = Math.max(startFrac, Math.min(1, (cIn + cDur) / wfDur));
        drawWaveform(cv, peaks, clipColor, voH, {
          sliceStartX: localL,
          totalPx: clipW,
          startFrac,
          endFrac,
          dur: cDur,
        });
      } else {
        cv.getContext('2d').clearRect(0, 0, sliceW, voH);
      }
    });
  }

  function scheduleVoWaveRedraw() {
    if (voWaveScrollRaf) return;
    voWaveScrollRaf = requestAnimationFrame(() => {
      voWaveScrollRaf = 0;
      renderRulerSlice(false);
      renderVoWaveformSlice(false);
    });
  }

  function invalidateWaveform(refetch = false) {
    peakMipmapCache = new WeakMap();
    lastVoSliceKey = '';
    lastVoPeaksRef = null;
    render();
    if (refetch) {
      return fetch('/api/waveform')
        .then(r => (r.ok ? r.json() : null))
        .then(wf => {
          if (wf?.peaks) {
            S.state.waveform = wf;
            peakMipmapCache = new WeakMap();
            lastVoSliceKey = '';
            lastVoPeaksRef = null;
            render();
          }
        })
        .catch(() => {});
    }
  }

  async function paintClipWave(targetEl, src, durPx, h, color, clipDur = 0, clipIn = 0) {
    const data = await S.fetchClipWave(src, 180);
    if (!data?.peaks?.length || !targetEl?.isConnected) return;
    const srcDur = Number(data.duration);
    if (Number.isFinite(srcDur) && srcDur > 0) {
      targetEl.dataset.srcDur = String(srcDur);
      const clipParent = targetEl.closest?.('.clip');
      if (clipParent) clipParent.dataset.srcDur = String(srcDur);
    }
    const c = document.createElement('canvas');
    c.className = 'clip-wave';
    const fullW = Math.max(20, Math.min(2000, Math.ceil(Number(durPx) || 0)));
    c.width = fullW;
    c.height = h;
    const safeDur = Number(clipDur);
    const safeIn = Math.max(0, Number(clipIn) || 0);
    let startFrac = 0, endFrac = 1, drawPx = fullW;
    if (Number.isFinite(srcDur) && srcDur > 0 && Number.isFinite(safeDur) && safeDur > 0) {
      const avail = Math.max(0, srcDur - safeIn);
      const activeDur = Math.min(safeDur, avail);
      startFrac = Math.max(0, Math.min(0.99, safeIn / srcDur));
      endFrac = Math.max(startFrac + 0.005, Math.min(1, (safeIn + activeDur) / srcDur));
      // Never stretch waveform visually past the real end of the audio file!
      if (activeDur < safeDur - 0.02) {
        drawPx = Math.max(1, Math.round(fullW * (activeDur / safeDur)));
      }
    }
    drawWaveform(c, data.peaks, color, h, {
      sliceStartX: 0,
      totalPx: drawPx,
      dur: Number.isFinite(safeDur) && safeDur > 0 ? Math.min(safeDur, Math.max(0, (Number.isFinite(srcDur) && srcDur > 0) ? (srcDur - safeIn) : safeDur)) : (Number.isFinite(srcDur) ? srcDur : 0),
      startFrac,
      endFrac,
    });
    targetEl.appendChild(c);
  }

  function buildFadeSvgMarkup(side, curve) {
    const c = String(curve || 'smooth').toLowerCase();
    // Normalized 0..100 x 0..100 curve where top-edge represents amplitude/opacity
    let pathD, strokeD;
    if (side === 'in') {
      if (c === 'linear') {
        pathD = 'M0,100 L100,0 L0,0 Z'; strokeD = 'M0,100 L100,0';
      } else if (c === 'ease_in') {
        pathD = 'M0,100 Q55,95 100,0 L0,0 Z'; strokeD = 'M0,100 Q55,95 100,0';
      } else if (c === 'ease_out') {
        pathD = 'M0,100 Q25,5 100,0 L0,0 Z'; strokeD = 'M0,100 Q25,5 100,0';
      } else {
        pathD = 'M0,100 C40,100 60,0 100,0 L0,0 Z'; strokeD = 'M0,100 C40,100 60,0 100,0';
      }
    } else {
      if (c === 'linear') {
        pathD = 'M0,0 L100,100 L100,0 Z'; strokeD = 'M0,0 L100,100';
      } else if (c === 'ease_in') {
        pathD = 'M0,0 Q45,95 100,100 L100,0 Z'; strokeD = 'M0,0 Q45,95 100,100';
      } else if (c === 'ease_out') {
        pathD = 'M0,0 Q75,5 100,100 L100,0 Z'; strokeD = 'M0,0 Q75,5 100,100';
      } else {
        pathD = 'M0,0 C40,0 60,100 100,100 L100,0 Z'; strokeD = 'M0,0 C40,0 60,100 100,100';
      }
    }
    return `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${pathD}" fill="rgba(0,0,0,0.52)"/><path d="${strokeD}" fill="none" stroke="rgba(255,255,255,0.82)" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
  }

  // OpenCut inline draggable audio volume rubber-band line (-24 dB to +12 dB)
  function attachVolumeLine(el, obj, locked, onSave) {
    const minDb = -24, maxDb = 12;
    const dbToPct = db => {
      const clamped = Math.max(minDb, Math.min(maxDb, Number(db) || 0));
      return 12 + ((maxDb - clamped) / (maxDb - minDb)) * 76; // 12%..88% of clip height
    };
    const pctToDb = pct => {
      const clamped = Math.max(12, Math.min(88, pct));
      const raw = maxDb - ((clamped - 12) / 76) * (maxDb - minDb);
      return Math.round(raw * 2) / 2; // snap 0.5 dB
    };
    const curDb = Number(obj.gain_db || 0);
    const line = document.createElement('div');
    line.className = 'oc-vol-line';
    line.style.top = dbToPct(curDb) + '%';
    const hit = document.createElement('div');
    hit.className = 'oc-vol-hit';
    hit.style.top = dbToPct(curDb) + '%';
    hit.title = `Clip volume: ${curDb >= 0 ? '+' : ''}${curDb.toFixed(1)} dB (drag vertically)`;
    if (!locked) {
      hit.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        line.classList.add('dragging');
        const tip = document.createElement('div');
        tip.className = 'oc-vol-tip';
        document.body.appendChild(tip);
        let nextDb = Number(obj.gain_db || 0);
        const update = ev => {
          const r = el.getBoundingClientRect();
          const pct = r.height > 0 ? ((ev.clientY - r.top) / r.height) * 100 : 50;
          nextDb = pctToDb(pct);
          const p = dbToPct(nextDb);
          line.style.top = p + '%';
          hit.style.top = p + '%';
          tip.textContent = `${nextDb >= 0 ? '+' : ''}${nextDb.toFixed(1)} dB`;
          tip.style.left = ev.clientX + 'px';
          tip.style.top = ev.clientY + 'px';
          obj.gain_db = nextDb;
        };
        update(e);
        const onUp = () => {
          window.removeEventListener('mousemove', update);
          window.removeEventListener('mouseup', onUp);
          line.classList.remove('dragging');
          tip.remove();
          hit.title = `Clip volume: ${nextDb >= 0 ? '+' : ''}${nextDb.toFixed(1)} dB (drag vertically)`;
          onSave(nextDb);
        };
        window.addEventListener('mousemove', update);
        window.addEventListener('mouseup', onUp);
      });
    }
    el.appendChild(line);
    el.appendChild(hit);
  }

  function attachFadeHandles(el, obj, dur, wPx, locked, onSave) {
    const safeDur = Math.max(0, Number(dur) || 0);
    const fi = Math.max(0, Number(obj.fade_in_s) || 0);
    const fo = Math.max(0, Number(obj.fade_out_s) || 0);
    const fCurve = obj.fade_curve || 'smooth';

    const shadeIn = document.createElement('div');
    shadeIn.className = 'fade-shade in';
    shadeIn.innerHTML = buildFadeSvgMarkup('in', fCurve);
    shadeIn.style.width = fi > 0.04 ? `${Math.min(wPx / 2, px(fi))}px` : '0px';
    shadeIn.style.display = fi > 0.04 ? 'block' : 'none';
    el.appendChild(shadeIn);

    const shadeOut = document.createElement('div');
    shadeOut.className = 'fade-shade out';
    shadeOut.innerHTML = buildFadeSvgMarkup('out', fCurve);
    shadeOut.style.width = fo > 0.04 ? `${Math.min(wPx / 2, px(fo))}px` : '0px';
    shadeOut.style.display = fo > 0.04 ? 'block' : 'none';
    el.appendChild(shadeOut);

    if (locked) return;
    const addDot = side => {
      const shade = side === 'in' ? shadeIn : shadeOut;
      const d = document.createElement('div'); d.className = 'fade-dot ' + side;
      d.style[side === 'in' ? 'left' : 'right'] = Math.max(2, Math.min(wPx - 11, px(side === 'in' ? fi : fo))) + 'px';
      d.title = side === 'in' ? `Drag fade in (${fi.toFixed(2)}s)` : `Drag fade out (${fo.toFixed(2)}s)`;
      d.addEventListener('mousedown', e => {
        e.preventDefault();
        e.stopPropagation();
        S.acquireDragLease();
        const origFi = Number(obj.fade_in_s) || 0;
        const origFo = Number(obj.fade_out_s) || 0;
        let nextFi = origFi;
        let nextFo = origFo;
        let changed = false;
        const pill = document.createElement('span');
        pill.className = 'tl-drag-pill';
        pill.textContent = `${(side === 'in' ? origFi : origFo).toFixed(2)}s`;
        pill.style[side === 'in' ? 'left' : 'right'] = Math.max(4, Math.min(wPx - 36, px(side === 'in' ? origFi : origFo))) + 'px';
        el.appendChild(pill);
        const onMove = ev => {
          const rect = el.getBoundingClientRect();
          const dist = side === 'in' ? (ev.clientX - rect.left) : (rect.right - ev.clientX);
          const sec = S.round2(Math.max(0, Math.min(safeDur / 2, dist / Math.max(0.5, S.state.zoomPxPerSec || 14))));
          changed = true;
          if (side === 'in') { nextFi = sec; obj.fade_in_s = sec; }
          else { nextFo = sec; obj.fade_out_s = sec; }
          const curW = Math.max(1, rect.width || wPx);
          const posPx = Math.max(2, Math.min(curW - 11, px(sec)));
          d.style[side === 'in' ? 'left' : 'right'] = posPx + 'px';
          d.title = side === 'in' ? `Fade in: ${sec.toFixed(2)}s` : `Fade out: ${sec.toFixed(2)}s`;
          pill.textContent = `${sec.toFixed(2)}s`;
          pill.style[side === 'in' ? 'left' : 'right'] = Math.max(4, Math.min(curW - 40, posPx)) + 'px';
          shade.style.width = sec > 0.04 ? `${Math.min(curW / 2, px(sec))}px` : '0px';
          shade.style.display = sec > 0.04 ? 'block' : 'none';
          // Live preview feedback while dragging fade handles
          window.PreviewEngine?.syncFrame?.(false, true);
        };
        const onUp = () => {
          S.releaseDragLease();
          pill.remove();
          window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
          // Restore original values before onSave -> S.mutate so undo captures pre-drag state.
          obj.fade_in_s = origFi;
          obj.fade_out_s = origFo;
          if (changed && (nextFi !== origFi || nextFo !== origFo)) {
            onSave(nextFi, nextFo);
          }
        };
        window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
      });
      el.appendChild(d);
    };
    addDot('in'); addDot('out');
  }

  function renderEnvelopeInto(laneEl, tid, totalSec, widthPx, heightPx, locked) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'env-svg');
    svg.setAttribute('viewBox', `0 0 ${widthPx} ${heightPx}`);
    const tr = S.state.project.mixer?.tracks?.[tid];
    const kfs = [...(tr?.keyframes || [])].sort((a, b) => a.t - b.t);
    if (!kfs.length) return;
    const dbToY = db => ((12 - Math.max(-24, Math.min(12, db))) / 36) * (heightPx - 6) + 3;
    const yToDb = y => +(12 - Math.max(0, Math.min(1, (y - 3) / (heightPx - 6))) * 36).toFixed(1);
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('fill', 'none'); poly.setAttribute('stroke', 'rgba(255,255,255,0.85)'); poly.setAttribute('stroke-width', '1.4');
    const syncPoly = () => {
      const sorted = [...kfs].sort((a, b) => a.t - b.t);
      const pts = [{ t: 0, gain_db: sorted[0].gain_db }, ...sorted, { t: totalSec, gain_db: sorted[sorted.length - 1].gain_db }];
      poly.setAttribute('points', pts.map(p => `${px(p.t).toFixed(1)},${dbToY(p.gain_db).toFixed(1)}`).join(' '));
    };
    syncPoly();
    svg.appendChild(poly);
    kfs.forEach(kf => {
      const c = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      const r = 4;
      const syncDia = (t, db) => {
        const cx = px(t), cy = dbToY(db);
        c.setAttribute('points', `${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`);
      };
      syncDia(kf.t, kf.gain_db);
      c.setAttribute('class', 'env-kf');
      if (!locked) {
        c.addEventListener('contextmenu', e => {
          e.preventDefault();
          S.mutate(p => {
            const arr = p.mixer?.tracks?.[tid]?.keyframes;
            if (!Array.isArray(arr)) return;
            const i = arr.findIndex(x => x.t === kf.t && x.gain_db === kf.gain_db);
            if (i >= 0) arr.splice(i, 1);
          }, 'mixer');
        });
        c.addEventListener('mousedown', e => {
          e.preventDefault();
          e.stopPropagation(); S.acquireDragLease();
          const origT = Number(kf.t);
          const origDb = Number(kf.gain_db);
          let nextT = origT, nextDb = origDb;
          let changed = false;
          const onMove = ev => {
            const rect = svg.getBoundingClientRect();
            nextT = S.round2(Math.max(0, Math.min(totalSec, (ev.clientX - rect.left) / Math.max(0.5, S.state.zoomPxPerSec || 14))));
            nextDb = yToDb(ev.clientY - rect.top);
            changed = true;
            kf.t = nextT;
            kf.gain_db = nextDb;
            syncDia(nextT, nextDb);
            syncPoly();
          };
          const onUp = () => {
            S.releaseDragLease(); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            // Restore original keyframe values before S.mutate so undo captures pre-drag state.
            kf.t = origT;
            kf.gain_db = origDb;
            if (changed && (nextT !== origT || nextDb !== origDb)) {
              S.mutate(p => {
                const arr = p.mixer?.tracks?.[tid]?.keyframes;
                if (!Array.isArray(arr)) return;
                const live = arr.find(x => x === kf) || arr.find(x => x.t === origT && x.gain_db === origDb);
                if (live) { live.t = nextT; live.gain_db = nextDb; }
                arr.sort((a, b) => a.t - b.t);
              }, 'mixer');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
      }
      svg.appendChild(c);
    });
    laneEl.appendChild(svg);
  }

  function makeLabelRow(heightPx, html) {
    const d = document.createElement('div');
    d.className = 'lbl-row';
    d.style.height = heightPx + 'px';
    d.innerHTML = html;
    return d;
  }

  function makeLockBtnHtml(laneId) {
    const st = S.getTrackLockState(laneId);
    const cls = st === 'ai' ? 'lock-ai' : (st === 'full' ? 'lock-on' : '');
    const ico = st === 'ai' ? ICONS.aiLock : (st === 'full' ? ICONS.lock : ICONS.unlock);
    const ttl = st === 'ai' ? 'AI-Locked (you can edit, AI read-only) — click for Full Lock' : (st === 'full' ? 'Fully Locked — click to unlock' : 'Unlocked — click for AI-Lock');
    return `<button class="lbl-ico ${cls}" data-lock-lane="${escHtml(laneId)}" title="${ttl}">${ico}</button>`;
  }

  function decorateClipEl(el, type, id) {
    el.dataset.clipType = type;
    el.dataset.clipId = id;
    const key = clipKey(type, id);
    clipElMap.set(key, el);
    if (el.classList.contains('selected')) selectedKeySet.add(key);
    const rec = S.getClipRecord(type, id);
    if (rec?.author === 'ai') el.classList.add('author-ai');
    if (rec?.status === 'proposed') el.classList.add('status-proposed');
    if (S.isClipTargetedByNote(type, id)) el.insertAdjacentHTML('beforeend', '<span class="note-dot" title="AI note attached"></span>');
    if (S.getGroupForClip(type, id)) el.insertAdjacentHTML('beforeend', '<span class="group-dot" title="Compound group"></span>');
  }

  function getClipLaneId(type, rec) {
    if (!rec) return type === 'shot' ? 'main' : (S.defaultLaneFor ? S.defaultLaneFor(type) : 'ov_1');
    if (type === 'shot') return rec.lane || 'main';
    if (type === 'text') return rec.lane || 'ov_text';
    if (type === 'graphic') return rec.lane || 'ov_graphics';
    if (type === 'pip') return rec.lane || 'ov_cam';
    if (type === 'insert') return rec.lane || 'ov_clips';
    if (type === 'music') return rec.lane || 'aud_1';
    if (type === 'sfx') return rec.lane || 'aud_2';
    return rec.lane || 'ov_1';
  }

  function selectFromEvent(e, type, id) {
    if (S.state.toolMode === 'blade' && ['shot', 'pip', 'text', 'graphic', 'insert', 'music', 'sfx'].includes(type)) {
      const rec = S.getClipRecord(type, id);
      const laneId = getClipLaneId(type, rec);
      if (isLaneLocked(laneId)) {
        S.showToast(laneLockMsg(laneId));
        return;
      }
      S.selectSingle(type, id);
      const tClick = S.round2(secFromX(e.clientX - innerEl.getBoundingClientRect().left));
      window.PreviewEngine.seek(tClick);
      if (type === 'graphic') {
        const g = rec;
        const gStart = Number(g?.start || 0);
        const gEnd = Number(g?.end || 0);
        if (!g || tClick <= gStart + 0.15 || tClick >= gEnd - 0.15) {
          S.showToast('Move blade inside clip to split');
          return;
        }
        const newId = 'gfx_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
        S.mutate(p => {
          const orig = (p.graphics || []).find(x => x.id === id);
          if (!orig) return;
          const copy = { ...JSON.parse(JSON.stringify(orig)), id: newId, start: tClick, end: gEnd };
          orig.end = tClick;
          p.graphics.push(copy);
        }, 'edit');
        S.selectSingle('graphic', newId);
        S.showToast(`Split graphic @ ${S.fmtTime(tClick)}`);
        return;
      }
      if (type === 'shot' && rec?.kind === 'adjustment') {
        const s = rec;
        const sStart = Number(s.at || 0);
        const sEnd = (s.end !== undefined && s.end !== null) ? Number(s.end) : (sStart + Number(s.dur || 5));
        if (tClick <= sStart + 0.15 || tClick >= sEnd - 0.15) {
          S.showToast('Move blade inside clip to split');
          return;
        }
        const newId = 'adj_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
        S.mutate(p => {
          const orig = (p.shots || []).find(x => x.id === id);
          if (!orig) return;
          orig.end = tClick;
          orig.dur = S.round2(tClick - sStart);
          const copy = { ...JSON.parse(JSON.stringify(orig)), id: newId, at: tClick, end: sEnd, dur: S.round2(sEnd - tClick) };
          p.shots.push(copy);
        }, 'edit');
        S.selectSingle('shot', newId);
        S.showToast(`Split adjustment @ ${S.fmtTime(tClick)}`);
        return;
      }
      if (type === 'insert') {
        const ins = rec;
        const insStart = Number(ins?.vo_at || 0);
        const insDur = Number(ins?.dur || 0);
        if (!ins || tClick <= insStart + 0.15 || tClick >= insStart + insDur - 0.15) {
          S.showToast('Move blade inside clip to split');
          return;
        }
        const leftDur = S.round2(tClick - insStart);
        const rightDur = S.round2(insDur - leftDur);
        const rightIn = S.round2((Number(ins.in) || 0) + leftDur);
        const newId = 'ins_' + Date.now();
        S.mutate(p => {
          const orig = (p.inserts || []).find(x => x.id === id);
          if (!orig) return;
          orig.dur = leftDur;
          const copy = { ...JSON.parse(JSON.stringify(orig)), id: newId, vo_at: tClick, in: rightIn, dur: rightDur };
          p.inserts.push(copy);
        }, 'edit');
        S.selectSingle('insert', newId);
        S.showToast(`Split @ ${S.fmtTime(tClick)}`);
        return;
      }
      window.AppActions.splitAtPlayhead();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) S.toggleSelection(type, id);
    else S.selectSingle(type, id);
  }

  function bindLockBtn(lrow, laneId) {
    lrow.querySelector('[data-lock-lane]')?.addEventListener('click', () => {
      S.cycleTrackLock(laneId);
    });
  }

  // Returns sorted [start, end] intervals of all other clips on the given video/overlay lane
  function getLaneOccupied(proj, laneId, excludeId) {
    const out = [];
    const tot = S.totalDuration();
    const shots = proj.shots || [];
    for (let i = 0; i < shots.length; i++) {
      const sh = shots[i];
      if (sh.id === excludeId) continue;
      const shLane = sh.lane || 'main';
      if (shLane !== laneId) continue;
      let e = (sh.end !== undefined && sh.end !== null) ? Number(sh.end) : Infinity;
      if (!Number.isFinite(e)) {
        for (let j = i + 1; j < shots.length; j++) {
          if ((shots[j].lane || 'main') === shLane && Number(shots[j].at || 0) > Number(sh.at || 0) + 0.0001) {
            e = Math.min(e, Number(shots[j].at));
          }
        }
        if (!Number.isFinite(e)) e = tot;
      }
      if (e > sh.at) out.push([Number(sh.at), e]);
    }
    for (const tx of (proj.texts || [])) {
      if (tx.id === excludeId || (tx.lane || 'ov_text') !== laneId) continue;
      const s = Number(tx.start || 0), e = Number(tx.end || 0);
      if (e > s) out.push([s, e]);
    }
    for (const pw of (proj.pip_windows || [])) {
      if (pw.id === excludeId || (pw.lane || 'ov_cam') !== laneId) continue;
      if (pw.vo_e > pw.vo_s) out.push([pw.vo_s, pw.vo_e]);
    }
    for (const g of (proj.graphics || [])) {
      if (g.id === excludeId || (g.lane || 'ov_graphics') !== laneId) continue;
      const s = Number(g.start || 0), e = Number(g.end || 0);
      if (e > s) out.push([s, e]);
    }
    for (const ins of (proj.inserts || [])) {
      if (ins.id === excludeId || (ins.lane || 'ov_clips') !== laneId) continue;
      const s = Number(ins.vo_at || 0), e = s + Number(ins.dur || 0);
      if (e > s) out.push([s, e]);
    }
    for (const mc of (proj.music_clips || [])) {
      if (mc.id === excludeId || (mc.lane || 'aud_1') !== laneId) continue;
      const s = Number(mc.tl_start || 0), e = s + Number(mc.dur || 0);
      if (e > s) out.push([s, e]);
    }
    for (const sc of (proj.sfx_clips || [])) {
      if (sc.id === excludeId || (sc.lane || 'aud_2') !== laneId) continue;
      const s = Number(sc.tl_start || 0), e = s + Number(sc.dur || 0);
      if (e > s) out.push([s, e]);
    }
    for (const vc of (proj.vo_clips || [])) {
      if (vc.id === excludeId || (vc.lane || 'vo') !== laneId) continue;
      const s = Number(vc.tl_start || 0), e = s + Number(vc.dur || 0);
      if (e > s) out.push([s, e]);
    }
    out.sort((a, b) => a[0] - b[0]);
    return out;
  }

  function clampTrimLeft(rawAt, oEnd, minDur, occupied) {
    let minAllowed = 0;
    for (const [, b] of occupied) {
      if (b <= oEnd - minDur + 0.01 && b > minAllowed && b <= oEnd) minAllowed = Math.max(minAllowed, b);
    }
    // Only consider obstacles whose end is <= original clip end (strictly to our left)
    return Math.max(minAllowed, Math.min(oEnd - minDur, rawAt));
  }

  function clampTrimRight(rawEnd, oAt, tot, minDur, occupied) {
    let maxAllowed = tot;
    for (const [a] of occupied) {
      if (a >= oAt + minDur - 0.01 && a < maxAllowed && a >= oAt) maxAllowed = Math.min(maxAllowed, a);
    }
    return Math.max(oAt + minDur, Math.min(maxAllowed, rawEnd));
  }

  function fitsWithoutOverlap(s, e, occupied, eps = 0.02) {
    for (const [a, b] of occupied) {
      if (s < b - eps && e > a + eps) return false;
    }
    return true;
  }

  function clampMoveOnLane(rawS, dur, oAt, tot, occupied) {
    const clamped = Math.max(0, Math.min(tot - dur, rawS));
    if (fitsWithoutOverlap(clamped, clamped + dur, occupied)) return clamped;
    // Try snapping flush against the closest blocking edge without overlapping
    const cands = [];
    for (const [a, b] of occupied) {
      if (clamped < b && clamped + dur > a) {
        if (b <= tot - dur + 0.001 && fitsWithoutOverlap(b, b + dur, occupied)) cands.push(b);
        if (a - dur >= -0.001 && fitsWithoutOverlap(a - dur, a, occupied)) cands.push(a - dur);
      }
    }
    if (cands.length) {
      cands.sort((x, y) => Math.abs(x - clamped) - Math.abs(y - clamped));
      return cands[0];
    }
    return oAt;
  }

  function _hitLaneByY(selector, clientY, filterFn = null) {
    if (!innerEl) return null;
    const nodes = innerEl.querySelectorAll(selector);
    for (const el of nodes) {
      if (filterFn && !filterFn(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.height > 0 && clientY >= r.top && clientY <= r.bottom) return el;
    }
    return null;
  }

  function detectTargetVideoLane(clientY) {
    const newEl = _hitLaneByY('.drop-new-lane', clientY, el => !el.textContent?.toLowerCase().includes('audio'));
    if (newEl) return { laneId: '__NEW__', el: newEl };
    const mainEl = _hitLaneByY('#lane-shots', clientY);
    if (mainEl) return { laneId: 'main', el: mainEl };
    const ovEl = _hitLaneByY('.lane-ov[data-lane-id]', clientY);
    if (ovEl) return { laneId: ovEl.dataset.laneId, el: ovEl };
    return null;
  }

  function detectTargetOverlayLaneOnly(clientY) {
    const newEl = _hitLaneByY('.drop-new-lane', clientY, el => !el.textContent?.toLowerCase().includes('audio'));
    if (newEl) return { laneId: '__NEW__', el: newEl };
    const ovEl = _hitLaneByY('.lane-ov[data-lane-id]', clientY);
    if (ovEl) return { laneId: ovEl.dataset.laneId, el: ovEl };
    return null;
  }

  function detectTargetAudioLane(clientY) {
    const newEl = _hitLaneByY('.drop-new-lane', clientY, el => el.textContent?.toLowerCase().includes('audio'));
    if (newEl) return { laneId: '__NEW__', el: newEl };
    const audEl = _hitLaneByY('.lane-aud[data-lane-id]', clientY);
    if (audEl) return { laneId: audEl.dataset.laneId, el: audEl };
    return null;
  }

  function clearLaneDragOver() {
    document.querySelectorAll('.dyn-lane.drag-over, .drop-new-lane.drag-over').forEach(x => x.classList.remove('drag-over'));
  }

  const MIME_MEDIA = 'application/cocut-media';
  const MIME_MEDIA_LEGACY = 'application/kickme-media';
  const MIME_AUDIO = 'application/cocut-audio';
  const MIME_AUDIO_LEGACY = 'application/kickme-audio';
  const MIME_LANE_MOVE = 'application/cocut-lane-move';
  const MIME_LANE_MOVE_LEGACY = 'application/kickme-lane-move';

  const hasMime = (dt, primary, legacy) => {
    const types = [...(dt?.types || [])];
    return types.includes(primary) || types.includes(legacy);
  };
  const readMime = (dt, primary, legacy) => dt?.getData(primary) || dt?.getData(legacy) || '';

  // Do NOT enable HTML5 draggable on timeline clips — it hijacks mousemove pointer dragging!
  function wireClipMoveBetweenLanes(el) {
    el.draggable = false;
  }

  function wireLaneDropTarget(laneEl, targetLaneId, allowedKind) {
    const isLocked = () => targetLaneId !== '__NEW__' && isLaneLocked(targetLaneId);
    laneEl.addEventListener('dragover', e => {
      if (isLocked()) return;
      const ok = hasMime(e.dataTransfer, MIME_LANE_MOVE, MIME_LANE_MOVE_LEGACY)
        || (allowedKind === 'ov' && hasMime(e.dataTransfer, MIME_MEDIA, MIME_MEDIA_LEGACY))
        || (allowedKind === 'aud' && (hasMime(e.dataTransfer, MIME_AUDIO, MIME_AUDIO_LEGACY) || [...(e.dataTransfer?.types || [])].includes('Files')));
      if (ok) {
        e.preventDefault();
        laneEl.classList.add('drag-over');
      }
    });
    laneEl.addEventListener('dragleave', () => laneEl.classList.remove('drag-over'));
    laneEl.addEventListener('drop', async e => {
      laneEl.classList.remove('drag-over');
      if (isLocked()) { S.showToast('Layer is locked'); return; }
      const proj = S.state.project;
      if (!proj) return;
      const t = S.round2(snapAtPx(secFromX(e.clientX - innerEl.getBoundingClientRect().left), SNAP_PX, null, e.altKey));
      const mvRaw = readMime(e.dataTransfer, MIME_LANE_MOVE, MIME_LANE_MOVE_LEGACY);
      if (mvRaw) {
        e.preventDefault(); e.stopPropagation();
        let mv;
        try { mv = JSON.parse(mvRaw); } catch { return; }
        if (mv.laneKind !== allowedKind) return;
        const itemRef = (proj[mv.arrKey] || []).find(x => x.id === mv.id);
        if (!itemRef) return;
        const sp = S.getClipTimeSpan(mv.type, itemRef);
        const spanStart = Number(sp?.start ?? 0);
        const spanEnd = Number(sp?.end ?? spanStart);
        if (targetLaneId !== '__NEW__' && mv.type !== 'text') {
          const occ = getLaneOccupied(proj, targetLaneId, mv.id);
          if (!fitsWithoutOverlap(spanStart, spanEnd, occ)) {
            S.showToast('Space occupied on that lane');
            return;
          }
        }
        const laneId = targetLaneId === '__NEW__' ? S.addCustomLane(allowedKind) : targetLaneId;
        S.mutate(p => {
          const item = (p[mv.arrKey] || []).find(x => x.id === mv.id);
          if (!item) return;
          const oldLane = item.lane;
          item.lane = laneId;
          if (oldLane && oldLane !== laneId) S.pruneEmptyCustomLane(p, oldLane);
        }, 'edit');
        return;
      }
      // Allow dropping media onto any overlay layer for full versatility!
      if (allowedKind === 'ov') {
        const mRaw = readMime(e.dataTransfer, MIME_MEDIA, MIME_MEDIA_LEGACY);
        if (mRaw) {
          e.preventDefault(); e.stopPropagation();
          let item;
          try { item = JSON.parse(mRaw); } catch { return; }
          const tot = S.totalDuration();
          const dropDur = item.kind === 'cam' ? Math.min(8, Math.max(0.5, tot - t)) : 4;
          const dropEnd = S.round2(Math.min(tot, t + dropDur));
          if (targetLaneId !== '__NEW__') {
            const occ = getLaneOccupied(proj, targetLaneId, null);
            if (!fitsWithoutOverlap(t, dropEnd, occ)) {
              S.showToast('Space occupied on that lane');
              return;
            }
          }
          const laneId = targetLaneId === '__NEW__' ? S.addCustomLane('ov') : targetLaneId;
          if (item.kind === 'cam') {
            const camName = item.name || 'Cam';
            S.mutate(p => {
              p.pip_windows.push({ id: 'pip_' + Date.now(), lane: laneId, vo_s: t, vo_e: dropEnd, note: camName });
            }, 'edit');
            S.showToast(`Added Cam @ ${S.fmtTime(t)}`);
          } else if (item.kind === 'video') {
            S.mutate(p => {
              p.inserts.push({ id: 'ins_' + Date.now(), lane: laneId, src: item.src, vo_at: t, in: 0, dur: 4, fade_in_s: 0.2, fade_out_s: 0.2, gain_db: 0 });
            }, 'edit');
            S.showToast(`Added overlay clip @ ${S.fmtTime(t)}`);
          }
          return;
        }
      }
      if (allowedKind === 'aud') {
        if (e.dataTransfer.files?.length) {
          e.preventDefault();
          const laneId = targetLaneId === '__NEW__' ? S.addCustomLane('aud') : targetLaneId;
          await window.AppActions.uploadAudioFile(e.dataTransfer.files[0], t, 'music', laneId);
          return;
        }
        const aRaw = readMime(e.dataTransfer, MIME_AUDIO, MIME_AUDIO_LEGACY);
        if (aRaw) {
          e.preventDefault();
          let item;
          try { item = JSON.parse(aRaw); } catch { return; }
          if (targetLaneId !== '__NEW__') {
            const estDur = Math.max(0.5, Number(item.dur) || 1);
            const occ = getLaneOccupied(proj, targetLaneId, null);
            if (!fitsWithoutOverlap(t, t + estDur, occ)) {
              S.showToast('Space occupied on that audio lane');
              return;
            }
          }
          const laneId = targetLaneId === '__NEW__' ? S.addCustomLane('aud') : targetLaneId;
          await window.AppActions.addAudioToTrack(item.src, t, item.kind === 'sfx' ? 'sfx' : 'music', laneId);
        }
      }
    });
  }

  function buildFilmstrip(el, srcUrlBuilder, startSec, durSec, widthPx, tileH, maxFrames = 12, opts = {}) {
    const tileW = Math.max(54, Math.round(tileH * 1.55));
    const n = Math.max(1, Math.min(maxFrames, Math.floor(widthPx / tileW) || 1));
    // Compare timeline position against scroll viewport (not source `in` time!).
    const tlAt = Number.isFinite(Number(opts?.timelineAt)) ? Number(opts.timelineAt) : 0;
    const tlX = px(tlAt);
    const viewL = scrollEl ? (scrollEl.scrollLeft || 0) : 0;
    const viewW = scrollEl ? (scrollEl.clientWidth || 1600) : 1600;
    const isVisible = (tlX + widthPx >= viewL - 400) && (tlX <= viewL + viewW + 400);
    const wrapDur = Number(opts?.loopDur || 0);
    const wrap = document.createElement('div');
    wrap.className = 'filmstrip';
    for (let i = 0; i < n; i++) {
      const frac = n === 1 ? 0.25 : i / n;
      let t = Math.max(0, startSec + frac * durSec);
      if (opts?.loop && wrapDur > 0.1) t = t % wrapDur;
      const img = document.createElement('img');
      img.src = srcUrlBuilder(t);
      img.loading = isVisible ? 'eager' : 'lazy';
      img.decoding = 'async';
      img.alt = '';
      wrap.appendChild(img);
    }
    el.appendChild(wrap);
  }

  function attachShotKeyframeDiamonds(el, s, dur, laneId) {
    const kfTimes = collectShotKfTimes(s);
    if (!kfTimes.length || !(dur > 0)) return;
    kfTimes.forEach(kt => {
      const dia = document.createElement('span');
      dia.className = 'tl-kf-dia';
      dia.dataset.shotId = s.id;
      dia.dataset.kfT = String(kt);
      const pct = Math.max(0, Math.min(100, (kt / dur) * 100));
      dia.style.left = `clamp(4px, ${pct.toFixed(2)}%, calc(100% - 4px))`;
      if (Math.abs(S.state.playhead - (s.at + kt)) <= 0.08) dia.dataset.active = '1';
      const easeLbl = S.KF_EASINGS?.[s.kf_ease || 'ease']?.label || 'Ease';
      dia.title = `Keyframe @ ${kt.toFixed(2)}s (${easeLbl}) · Drag to retime · Dbl-click / Right-click to delete`;
      const kfRef = { el: dia, shotAt: s.at, t: kt };
      kfDiaRefs.push(kfRef);

      dia.addEventListener('click', e => {
        e.stopPropagation();
      });
      dia.addEventListener('dblclick', e => {
        e.preventDefault();
        e.stopPropagation();
        deleteShotKfAt(s.id, kfRef.t);
      });
      dia.addEventListener('contextmenu', e => {
        e.preventDefault();
        e.stopPropagation();
        deleteShotKfAt(s.id, kfRef.t);
      });
      dia.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        const origT = roundKfT(kfRef.t);
        const sx = e.clientX;
        const lockedNow = isLaneLocked(laneId);
        // Collect exact references matching origT across all props so drag retimes live & undo snapshot stays exact.
        const targets = [];
        if (s.keyframes && typeof s.keyframes === 'object') {
          for (const [prop, arr] of Object.entries(s.keyframes)) {
            if (!Array.isArray(arr)) continue;
            arr.forEach((entry, idx) => {
              if (entry && Number.isFinite(Number(entry.t)) && roundKfT(entry.t) === origT) {
                targets.push({ prop, idx, origEntryT: Number(entry.t), entry });
              }
            });
          }
        }
        let moved = false;
        let newT = origT;
        let leased = false;
        let pill = null;
        const onMove = ev => {
          if (lockedNow) return;
          if (!moved && Math.abs(ev.clientX - sx) < 3) return;
          if (!moved) {
            moved = true; leased = true; S.acquireDragLease();
            pill = document.createElement('span');
            pill.className = 'tl-drag-pill';
            el.appendChild(pill);
          }
          // Recompute clipRect dynamically so scrolling mid-drag never causes drift.
          const clipRect = el.getBoundingClientRect();
          const zPx = Math.max(0.5, S.state.zoomPxPerSec || 14);
          let tCand = Math.max(0, Math.min(dur, (ev.clientX - clipRect.left) / zPx));
          // Snap diamond to start, midpoint, end, or playhead (hold Alt to bypass)
          if (!ev.altKey) {
            const snapThresh = 7 / zPx;
            const cands = [0, dur * 0.5, dur];
            const phLoc = (S.state.playhead || 0) - s.at;
            if (phLoc >= 0 && phLoc <= dur) cands.push(phLoc);
            for (const c of cands) {
              if (Math.abs(tCand - c) <= snapThresh) { tCand = c; break; }
            }
          }
          newT = S.round2(tCand);
          const pLive = Math.max(0, Math.min(100, (newT / dur) * 100));
          dia.style.left = `clamp(4px, ${pLive.toFixed(2)}%, calc(100% - 4px))`;
          dia.dataset.kfT = String(newT);
          dia.title = `Keyframe @ ${newT.toFixed(2)}s (${easeLbl}) · Drag to retime`;
          if (pill) {
            pill.textContent = `${newT.toFixed(2)}s`;
            pill.style.left = `clamp(4px, ${pLive.toFixed(2)}%, calc(100% - 42px))`;
          }
          kfRef.t = newT;
          for (const tg of targets) tg.entry.t = newT;
          window.PreviewEngine?.seek?.(s.at + newT, true);
          updateActiveKfDiamonds();
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          if (pill) pill.remove();
          if (leased) S.releaseDragLease();
          if (!moved) {
            S.selectSingle('shot', s.id);
            window.PreviewEngine.seek(s.at + kfRef.t, false);
            return;
          }
          // Restore pre-drag timestamps before S.mutate so undo captures the TRUE original state.
          for (const tg of targets) tg.entry.t = tg.origEntryT;
          kfRef.t = origT;
          S.mutate(p => {
            const sh = (p.shots || []).find(x => x.id === s.id);
            if (!sh?.keyframes || typeof sh.keyframes !== 'object') return;
            for (const prop of Object.keys(sh.keyframes)) {
              const arr = sh.keyframes[prop];
              if (!Array.isArray(arr)) continue;
              let touched = false;
              for (const entry of arr) {
                if (entry && Number.isFinite(Number(entry.t)) && roundKfT(entry.t) === origT) {
                  entry.t = newT;
                  touched = true;
                }
              }
              if (touched) arr.sort((a, b) => Number(a.t) - Number(b.t));
            }
          }, 'edit');
          S.showToast(`Keyframe → ${newT.toFixed(2)}s`);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
      el.appendChild(dia);
    });
  }

  function render() {
    if (!S.state.project) return;
    clipElMap.clear();
    selectedKeySet = new Set();
    kfDiaRefs = [];
    const proj = S.state.project, tot = S.totalDuration();
    const widthPx = Math.max(scrollEl.clientWidth, px(tot) + 80);
    innerEl.style.width = widthPx + 'px';
    drawRuler(tot, widthPx);

    // Markers (with beat sync tick layer beneath note pins)
    markersLayer.innerHTML = '';
    beatLayerEl = document.createElement('div');
    beatLayerEl.className = 'tl-beat-layer';
    markersLayer.appendChild(beatLayerEl);
    renderBeatMarkers();
    (proj.markers || []).forEach(mk => {
      const pin = document.createElement('div');
      pin.className = 'marker-pin' + (mk.resolved ? ' resolved' : '');
      pin.style.left = px(mk.t) + 'px';
      pin.title = `${S.fmtTime(mk.t)} — ${mk.note || 'Note'}`;
      pin.addEventListener('click', e => { e.stopPropagation(); if (mk.targets?.length) S.setSelection(mk.targets.map(tg => ({ type: tg.type, id: tg.id })), { type: 'marker', id: mk.id }); else S.selectSingle('marker', mk.id); window.PreviewEngine.seek(mk.t); });
      markersLayer.appendChild(pin);
    });

    // Cut guides
    guidesLayer.innerHTML = '';
    for (const bt of S.getShotBoundaries()) {
      const g = document.createElement('div'); g.className = 'guide-line'; g.style.left = px(bt) + 'px'; guidesLayer.appendChild(g);
    }

    // Rebuild centered CapCut dynamic lane stack!
    dynLanes.innerHTML = '';
    dynLabels.innerHTML = '';
    const lblStack = document.createElement('div');
    lblStack.className = 'lbl-stack';
    dynLabels.appendChild(lblStack);

    const ovLanes = S.getOverlayLanes();
    const audLanes = S.getAudioLanes();

    // Top "+ new overlay layer" slim drop strip
    const topDrop = document.createElement('div');
    topDrop.className = 'drop-new-lane';
    topDrop.textContent = '+ Drop to create layer above';
    wireLaneDropTarget(topDrop, '__NEW__', 'ov');
    dynLanes.appendChild(topDrop);
    lblStack.appendChild(makeLabelRow(12, ''));

    // 1. Dynamic Overlay Sub-Lanes (video lanes 40px w/ crisp filmstrips; text/effect lanes thin 20px!)
    for (let ovIdx = 0; ovIdx < ovLanes.length; ovIdx++) {
      const laneId = ovLanes[ovIdx];
      const ovCode = `V${ovLanes.length - ovIdx + 1}`;
      const laneTexts = (proj.texts || []).filter(tx => (tx.lane || 'ov_text') === laneId);
      const laneGraphics = (proj.graphics || []).filter(g => (g.lane || 'ov_graphics') === laneId);
      const lanePips = (proj.pip_windows || []).filter(pw => (pw.lane || 'ov_cam') === laneId);
      const laneIns = (proj.inserts || []).filter(ins => (ins.lane || 'ov_clips') === laneId);
      const laneShots = (proj.shots || []).filter(sh => sh.lane === laneId);
      const hasAdj = laneShots.some(sh => sh.kind === 'adjustment') || laneId === 'ov_adj';
      const hasGfx = laneGraphics.length > 0 || laneId === 'ov_graphics';
      const hasVideo = lanePips.length > 0 || laneIns.length > 0 || laneShots.some(sh => sh.kind !== 'adjustment');
      const thinOnly = !hasVideo && !hasGfx && !hasAdj && laneTexts.length > 0;
      const laneH = hasVideo ? 38 : (thinOnly ? 18 : 22);
      const locked = S.state.lockedLanes.has(laneId);

      const laneEl = document.createElement('div');
      laneEl.className = 'dyn-lane lane-ov' + (hasVideo ? ' has-video' : (thinOnly ? ' thin-only' : '')) + (locked ? ' lane-locked' : '');
      laneEl.dataset.laneId = laneId;
      wireLaneDropTarget(laneEl, laneId, 'ov');

      const hidden = S.state.hiddenLanes.has(laneId);
      const isGfxLane = !hasVideo && (laneId === 'ov_graphics' || (hasGfx && !hasAdj && !laneTexts.length));
      const isAdjLane = !hasVideo && (laneId === 'ov_adj' || (hasAdj && !hasGfx && !laneTexts.length));
      const kindCls = hasVideo ? 'kind-vid' : (isGfxLane ? 'kind-gfx' : (isAdjLane ? 'kind-adj' : (thinOnly ? 'kind-text' : '')));
      const kindIco = hidden ? ICONS.eyeOff : (hasVideo ? ICONS.cam : (isGfxLane ? ICONS.spark : (isAdjLane ? ICONS.layers : (thinOnly ? ICONS.text : ICONS.eye))));
      const lrow = makeLabelRow(laneH, `<span class="trk-code">${ovCode}</span>${makeLockBtnHtml(laneId)}<button class="lbl-ico btn-eye ${hidden ? 'off' : kindCls}" title="${hidden ? 'Show layer' : 'Hide layer'}">${kindIco}</button>`);
      bindLockBtn(lrow, laneId);
      lrow.querySelector('.btn-eye').addEventListener('click', () => {
        if (S.state.hiddenLanes.has(laneId)) S.state.hiddenLanes.delete(laneId);
        else S.state.hiddenLanes.add(laneId);
        S.notify('edit');
      });
      lblStack.appendChild(lrow);

      let count = 0;

      // Text clips on this lane (thin minimalist text bars)
      laneTexts.forEach(tx => {
        count++;
        const el = document.createElement('div');
        const txDur = Math.max(0.3, Number(tx.end) - Number(tx.start));
        el.className = 'clip text' + (tx.disabled ? ' disabled' : '') + (S.isSelected('text', tx.id) ? ' selected' : '');
        el.style.left = px(tx.start) + 'px'; el.style.width = Math.max(18, px(txDur)) + 'px';
        el.innerHTML = `<span class="clip-label">${escHtml(tx.text || 'Text')}</span>`;
        decorateClipEl(el, 'text', tx.id);
        wireClipMoveBetweenLanes(el);
        el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'text', tx.id); window.AppActions.openClipMenu(e, 'text', tx.id); });
        el.addEventListener('mousedown', e => {
          if (e.button !== 0 || e.target.classList.contains('clip-handle')) return;
          e.preventDefault();
          e.stopPropagation(); selectFromEvent(e, 'text', tx.id);
          if (locked) return;
          const sx = e.clientX, sy = e.clientY;
          const oS = Number(tx.start), oE = Number(tx.end), dur = Math.max(0.3, oE - oS);
          const curLane = laneId;
          const sameOcc = getLaneOccupied(proj, curLane, tx.id);
          let nextS = oS, nextE = oE, moved = false, hoverLane = null, hoverEl = null;
          S.acquireDragLease();
          const onMove = ev => {
            if (ev.buttons === 0) { onUp(); return; }
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
            moved = true;
            const tgt = detectTargetOverlayLaneOnly(ev.clientY);
            const nextHover = (tgt && tgt.laneId !== curLane && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
            if (tgt?.el !== hoverEl) {
              clearLaneDragOver();
              hoverEl = tgt?.el || null;
              if (nextHover && hoverEl) hoverEl.classList.add('drag-over');
            }
            hoverLane = nextHover;
            const pps = Math.max(0.5, S.state.zoomPxPerSec || 14);
            const rawS = Math.max(0, Math.min(tot - dur, oS + (ev.clientX - sx) / pps));
            const sn = snapClipEdges(rawS, dur, tx.id, ev.altKey);
            const clampedS = hoverLane ? Math.max(0, Math.min(tot - dur, sn.start)) : clampMoveOnLane(sn.start, dur, oS, tot, sameOcc);
            showSnap(sn.snapT !== null && Math.abs(clampedS - sn.start) < 0.01 ? sn.snapT : null);
            nextS = S.round2(clampedS); nextE = S.round2(clampedS + dur);
            tx.start = nextS; tx.end = nextE;
            el.style.left = px(nextS) + 'px';
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); clearLaneDragOver();
            window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            // Restore original values before S.mutate so undo captures pre-drag state.
            tx.start = oS; tx.end = oE;
            if (!moved) return;
            if (hoverLane) {
              const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
              const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, tx.id);
              if (!fitsWithoutOverlap(nextS, nextE, tgtOcc)) {
                S.showToast('Blocked — would overlap clip on that layer (drag to a new layer)');
                el.style.left = px(oS) + 'px';
                return;
              }
              S.mutate(p => {
                const t = (p.texts || []).find(x => x.id === tx.id);
                if (t) {
                  const oldLane = t.lane;
                  t.lane = targetId; t.start = nextS; t.end = nextE;
                  if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
                }
              }, 'edit');
              return;
            }
            if (nextS !== oS || nextE !== oE) {
              S.mutate(p => { const t = (p.texts || []).find(x => x.id === tx.id); if (t) { t.start = nextS; t.end = nextE; } }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        if (!locked) ['l', 'r'].forEach(side => {
          const h = document.createElement('div'); h.className = `clip-handle ${side}`;
          h.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation(); S.acquireDragLease();
            const oS = Number(tx.start), oE = Number(tx.end);
            const occ = getLaneOccupied(proj, laneId, tx.id);
            let nextS = oS, nextE = oE, changed = false;
            const onMove = ev => {
              if (ev.buttons === 0) { onUp(); return; }
              const sn = snapAtPx(secFromX(ev.clientX - innerEl.getBoundingClientRect().left), SNAP_PX, tx.id, ev.altKey);
              showSnap(sn); changed = true;
              if (side === 'l') nextS = S.round2(clampTrimLeft(sn, oE, 0.3, occ));
              else nextE = S.round2(clampTrimRight(sn, oS, tot, 0.3, occ));
              tx.start = nextS; tx.end = nextE;
              el.style.left = px(nextS) + 'px'; el.style.width = Math.max(18, px(nextE - nextS)) + 'px';
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              tx.start = oS; tx.end = oE;
              if (changed && (nextS !== oS || nextE !== oE)) {
                S.mutate(p => { const t = (p.texts || []).find(x => x.id === tx.id); if (t) { t.start = nextS; t.end = nextE; } }, 'edit');
              }
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(h);
        });
        laneEl.appendChild(el);
      });

      // Vector graphics / lower-thirds / brand logo clips on this lane
      laneGraphics.forEach(g => {
        count++;
        const gStart = Number(g.start || 0);
        const gEnd = Number(g.end || gStart + 0.5);
        const gDur = Math.max(0.2, gEnd - gStart);
        const wPx = Math.max(20, px(gDur));
        const gLabel = g.text || g.name || g.preset || g.preset_id || 'Graphic';
        const el = document.createElement('div');
        el.className = 'clip graphic' + (g.disabled ? ' disabled' : '') + (S.isSelected('graphic', g.id) ? ' selected' : '');
        el.style.left = px(gStart) + 'px';
        el.style.width = wPx + 'px';
        el.innerHTML = `<span class="clip-label"><span class="tl-gfx-ico">${ICONS.spark}</span><span class="tl-gfx-txt">${escHtml(gLabel)}</span></span>`;
        el.title = `${gLabel} (${gDur.toFixed(1)}s)`;
        decorateClipEl(el, 'graphic', g.id);
        wireClipMoveBetweenLanes(el);
        el.addEventListener('contextmenu', e => {
          e.preventDefault(); e.stopPropagation();
          selectFromEvent(e, 'graphic', g.id);
          window.AppActions.openClipMenu(e, 'graphic', g.id);
        });
        el.addEventListener('mousedown', e => {
          if (e.button !== 0 || e.target.classList.contains('clip-handle')) return;
          e.preventDefault();
          e.stopPropagation();
          selectFromEvent(e, 'graphic', g.id);
          if (locked) return;
          const sx = e.clientX, sy = e.clientY;
          const oS = Number(g.start || 0), oE = Number(g.end || oS + 0.5), dur = Math.max(0.2, oE - oS);
          const curLane = laneId;
          const sameOcc = getLaneOccupied(proj, curLane, g.id);
          let nextS = oS, nextE = oE, moved = false, hoverLane = null, hoverEl = null;
          S.acquireDragLease();
          const onMove = ev => {
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
            moved = true;
            const tgt = detectTargetOverlayLaneOnly(ev.clientY);
            const nextHover = (tgt && tgt.laneId !== curLane && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
            if (tgt?.el !== hoverEl) {
              clearLaneDragOver();
              hoverEl = tgt?.el || null;
              if (nextHover && hoverEl) hoverEl.classList.add('drag-over');
            }
            hoverLane = nextHover;
            const pps = Math.max(0.5, S.state.zoomPxPerSec || 14);
            const rawS = Math.max(0, Math.min(tot - dur, oS + (ev.clientX - sx) / pps));
            const sn = snapClipEdges(rawS, dur, g.id, ev.altKey);
            const finalS = hoverLane ? Math.max(0, Math.min(tot - dur, sn.start)) : clampMoveOnLane(sn.start, dur, oS, tot, sameOcc);
            showSnap(sn.snapT !== null && Math.abs(finalS - sn.start) < 0.01 ? sn.snapT : null);
            nextS = S.round2(finalS);
            nextE = S.round2(finalS + dur);
            g.start = nextS;
            g.end = nextE;
            el.style.left = px(nextS) + 'px';
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); clearLaneDragOver();
            window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            // Restore original values before S.mutate so undo captures pre-drag state.
            g.start = oS;
            g.end = oE;
            if (!moved) return;
            if (hoverLane) {
              const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
              const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, g.id);
              if (!fitsWithoutOverlap(nextS, nextE, tgtOcc)) {
                el.style.left = px(oS) + 'px';
                S.showToast('Space occupied on that lane');
                return;
              }
              S.mutate(p => {
                const item = (p.graphics || []).find(x => x.id === g.id);
                if (item) {
                  const oldLane = item.lane;
                  item.lane = targetId;
                  item.start = nextS;
                  item.end = nextE;
                  if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
                }
              }, 'edit');
              return;
            }
            if (nextS !== oS || nextE !== oE) {
              S.mutate(p => {
                const item = (p.graphics || []).find(x => x.id === g.id);
                if (item) { item.start = nextS; item.end = nextE; }
              }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        if (!locked) ['l', 'r'].forEach(side => {
          const h = document.createElement('div');
          h.className = `clip-handle ${side}`;
          h.title = side === 'l' ? 'Drag to trim start' : 'Drag to trim end';
          h.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation();
            selectFromEvent(e, 'graphic', g.id);
            S.acquireDragLease();
            const oS = Number(g.start || 0), oE = Number(g.end || oS + 0.5);
            const occ = getLaneOccupied(proj, laneId, g.id);
            let nextS = oS, nextE = oE, changed = false;
            const onMove = ev => {
              const sn = snapAtPx(secFromX(ev.clientX - innerEl.getBoundingClientRect().left), SNAP_PX, g.id, ev.altKey);
              changed = true;
              if (side === 'l') {
                nextS = S.round2(clampTrimLeft(sn, oE, 0.2, occ));
                showSnap(nextS);
              } else {
                nextE = S.round2(clampTrimRight(sn, oS, tot, 0.2, occ));
                showSnap(nextE);
              }
              g.start = nextS;
              g.end = nextE;
              el.style.left = px(nextS) + 'px';
              el.style.width = Math.max(20, px(nextE - nextS)) + 'px';
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null);
              window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              // Restore pre-drag state before S.mutate for undo integrity.
              g.start = oS;
              g.end = oE;
              if (changed && (nextS !== oS || nextE !== oE)) {
                S.mutate(p => {
                  const item = (p.graphics || []).find(x => x.id === g.id);
                  if (item) { item.start = nextS; item.end = nextE; }
                }, 'edit');
              }
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(h);
        });
        laneEl.appendChild(el);
      });

      // Secondary camera / PiP clips on this lane
      lanePips.forEach(pip => {
        count++;
        const dur = Math.max(0.2, Number(pip.vo_e) - Number(pip.vo_s));
        const wPx = Math.max(6, px(dur));
        const el = document.createElement('div');
        el.className = 'clip pip' + (pip.disabled ? ' disabled' : '') + (S.isSelected('pip', pip.id) ? ' selected' : '');
        el.style.left = px(pip.vo_s) + 'px'; el.style.width = wPx + 'px';
        buildFilmstrip(el, t => `/api/thumb?kind=raw_cam&t=${(Math.round(S.voToRaw(t) / 2) * 2).toFixed(1)}&w=120`, pip.vo_s, dur, wPx, 36, 10, { timelineAt: pip.vo_s });
        if (wPx >= 64) el.insertAdjacentHTML('beforeend', `<span class="clip-pill">Cam · ${dur.toFixed(0)}s</span>`);
        el.title = `${pip.note || 'Overlay Clip'} (${dur.toFixed(1)}s)`;
        decorateClipEl(el, 'pip', pip.id);
        wireClipMoveBetweenLanes(el);
        el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'pip', pip.id); window.AppActions.openClipMenu(e, 'pip', pip.id); });
        el.addEventListener('mousedown', e => {
          if (e.button !== 0 || e.target.classList.contains('clip-handle')) return;
          e.preventDefault();
          e.stopPropagation(); selectFromEvent(e, 'pip', pip.id);
          if (locked) return;
          const sx = e.clientX, sy = e.clientY;
          const oS = Number(pip.vo_s), oE = Number(pip.vo_e), clipDur = Math.max(0.2, oE - oS);
          const curLane = laneId;
          const sameOcc = getLaneOccupied(proj, curLane, pip.id);
          let nextS = oS, nextE = oE, moved = false, hoverLane = null, hoverEl = null;
          S.acquireDragLease();
          const onMove = ev => {
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
            moved = true;
            const tgt = detectTargetOverlayLaneOnly(ev.clientY);
            const nextHover = (tgt && tgt.laneId !== curLane && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
            if (tgt?.el !== hoverEl) {
              clearLaneDragOver();
              hoverEl = tgt?.el || null;
              if (nextHover && hoverEl) hoverEl.classList.add('drag-over');
            }
            hoverLane = nextHover;
            const pps = Math.max(0.5, S.state.zoomPxPerSec || 14);
            const rawS = Math.max(0, Math.min(tot - clipDur, oS + (ev.clientX - sx) / pps));
            const sn = snapClipEdges(rawS, clipDur, pip.id, ev.altKey);
            const finalS = hoverLane ? Math.max(0, Math.min(tot - clipDur, sn.start)) : clampMoveOnLane(sn.start, clipDur, oS, tot, sameOcc);
            showSnap(sn.snapT !== null && Math.abs(finalS - sn.start) < 0.01 ? sn.snapT : null);
            nextS = S.round2(finalS); nextE = S.round2(finalS + clipDur);
            pip.vo_s = nextS; pip.vo_e = nextE;
            el.style.left = px(nextS) + 'px';
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); clearLaneDragOver();
            window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            pip.vo_s = oS; pip.vo_e = oE;
            if (!moved) return;
            if (hoverLane) {
              const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
              const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, pip.id);
              if (!fitsWithoutOverlap(nextS, nextE, tgtOcc)) {
                el.style.left = px(oS) + 'px';
                S.showToast('Space occupied on that lane');
                return;
              }
              S.mutate(p => {
                const t = (p.pip_windows || []).find(x => x.id === pip.id);
                if (t) {
                  const oldLane = t.lane;
                  t.lane = targetId; t.vo_s = nextS; t.vo_e = nextE;
                  if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
                }
              }, 'edit');
              return;
            }
            if (nextS !== oS || nextE !== oE) {
              S.mutate(p => { const t = (p.pip_windows || []).find(x => x.id === pip.id); if (t) { t.vo_s = nextS; t.vo_e = nextE; } }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        if (!locked) ['l', 'r'].forEach(side => {
          const h = document.createElement('div'); h.className = `clip-handle ${side}`;
          h.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation(); S.acquireDragLease();
            const oS = Number(pip.vo_s), oE = Number(pip.vo_e);
            const occ = getLaneOccupied(proj, laneId, pip.id);
            let nextS = oS, nextE = oE, changed = false;
            const onMove = ev => {
              const sn = snapAtPx(secFromX(ev.clientX - innerEl.getBoundingClientRect().left), SNAP_PX, pip.id, ev.altKey);
              changed = true;
              if (side === 'l') {
                nextS = S.round2(clampTrimLeft(sn, oE, 0.5, occ));
                showSnap(nextS);
              } else {
                nextE = S.round2(clampTrimRight(sn, oS, tot, 0.5, occ));
                showSnap(nextE);
              }
              pip.vo_s = nextS; pip.vo_e = nextE;
              el.style.left = px(nextS) + 'px'; el.style.width = Math.max(6, px(nextE - nextS) - 2.5) + 'px';
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              pip.vo_s = oS; pip.vo_e = oE;
              if (changed && (nextS !== oS || nextE !== oE)) {
                S.mutate(p => { const t = (p.pip_windows || []).find(x => x.id === pip.id); if (t) { t.vo_s = nextS; t.vo_e = nextE; } }, 'edit');
              }
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(h);
        });
        laneEl.appendChild(el);
      });

      // Overlay video cut-in clips on this lane (rendered at true duration with trim handles)
      laneIns.forEach(ins => {
        count++;
        const insAt = Number(ins.vo_at || 0);
        const insDur = Math.max(0.2, Number(ins.dur || 3));
        const wPx = Math.max(18, px(insDur));
        const el = document.createElement('div');
        el.className = 'clip insert' + (ins.disabled ? ' disabled' : '') + (S.isSelected('insert', ins.id) ? ' selected' : '');
        el.style.left = px(insAt) + 'px'; el.style.width = wPx + 'px';
        const insLoopQ = ins.loop ? '&loop=1' : '';
        buildFilmstrip(
          el,
          t => `/api/thumb?src=${encodeURIComponent(ins.src)}&t=${Math.max(0, Math.round(t)).toFixed(1)}&w=120${insLoopQ}`,
          Number(ins.in || 0),
          insDur,
          wPx,
          36,
          12,
          { timelineAt: insAt, loop: !!ins.loop, loopDur: Number(ins.src_dur || ins.source_dur || 0) }
        );
        const insLabel = shortName(ins.src || String(ins.id || '').replace('_cutin', ''));
        if (wPx >= 64) el.insertAdjacentHTML('beforeend', `<span class="clip-pill">${escHtml(insLabel)}</span>`);
        el.title = `${insLabel} (${insDur.toFixed(1)}s)`;
        decorateClipEl(el, 'insert', ins.id);
        wireClipMoveBetweenLanes(el);
        el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'insert', ins.id); window.AppActions.openClipMenu(e, 'insert', ins.id); });
        el.addEventListener('mousedown', e => {
          if (e.button !== 0 || e.target.classList.contains('clip-handle')) return;
          e.preventDefault();
          e.stopPropagation(); selectFromEvent(e, 'insert', ins.id);
          if (locked) return;
          const sx = e.clientX, sy = e.clientY;
          const oAt = Number(ins.vo_at || 0), curDur = Math.max(0.2, Number(ins.dur || 3));
          const curLane = laneId;
          const sameOcc = getLaneOccupied(proj, curLane, ins.id);
          let nextAt = oAt, moved = false, hoverLane = null, hoverEl = null;
          S.acquireDragLease();
          const onMove = ev => {
            if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
            moved = true;
            const tgt = detectTargetOverlayLaneOnly(ev.clientY);
            const nextHover = (tgt && tgt.laneId !== curLane && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
            if (tgt?.el !== hoverEl) {
              clearLaneDragOver();
              hoverEl = tgt?.el || null;
              if (nextHover && hoverEl) hoverEl.classList.add('drag-over');
            }
            hoverLane = nextHover;
            const pps = Math.max(0.5, S.state.zoomPxPerSec || 14);
            const rawS = Math.max(0, Math.min(tot - curDur, oAt + (ev.clientX - sx) / pps));
            const sn = snapClipEdges(rawS, curDur, ins.id, ev.altKey);
            const finalS = hoverLane ? Math.max(0, Math.min(tot - curDur, sn.start)) : clampMoveOnLane(sn.start, curDur, oAt, tot, sameOcc);
            showSnap(sn.snapT !== null && Math.abs(finalS - sn.start) < 0.01 ? sn.snapT : null);
            nextAt = S.round2(finalS);
            ins.vo_at = nextAt;
            el.style.left = px(nextAt) + 'px';
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); clearLaneDragOver();
            window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            ins.vo_at = oAt;
            if (!moved) return;
            if (hoverLane) {
              const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
              const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, ins.id);
              if (!fitsWithoutOverlap(nextAt, nextAt + curDur, tgtOcc)) {
                el.style.left = px(oAt) + 'px';
                S.showToast('Space occupied on that lane');
                return;
              }
              S.mutate(p => {
                const t = (p.inserts || []).find(x => x.id === ins.id);
                if (t) {
                  const oldLane = t.lane;
                  t.lane = targetId; t.vo_at = nextAt;
                  if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
                }
              }, 'edit');
              return;
            }
            if (nextAt !== oAt) {
              S.mutate(p => { const t = (p.inserts || []).find(x => x.id === ins.id); if (t) t.vo_at = nextAt; }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        if (!locked) ['l', 'r'].forEach(side => {
          const h = document.createElement('div'); h.className = `clip-handle ${side}`;
          h.title = side === 'l' ? 'Drag to trim start' : 'Drag to trim end';
          h.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'insert', ins.id); S.acquireDragLease();
            const oAt = Number(ins.vo_at || 0), oIn = Number(ins.in || 0), oDur = Math.max(0.2, Number(ins.dur || 3));
            const oEnd = oAt + oDur;
            const occ = getLaneOccupied(proj, laneId, ins.id);
            let nextAt = oAt, nextIn = oIn, nextDur = oDur, changed = false;
            const onMove = ev => {
              const rawT = secFromX(ev.clientX - innerEl.getBoundingClientRect().left);
              const sn = snapAtPx(rawT, SNAP_PX, ins.id, ev.altKey);
              changed = true;
              if (side === 'l') {
                const clampedS = clampTrimLeft(sn, oEnd, 0.2, occ);
                const delta = Math.max(-oIn, Math.min(oDur - 0.2, clampedS - oAt));
                nextAt = S.round2(oAt + delta);
                nextIn = S.round2(oIn + delta);
                nextDur = S.round2(oDur - delta);
                showSnap(nextAt);
              } else {
                const clampedE = clampTrimRight(sn, oAt, tot, 0.2, occ);
                nextDur = S.round2(clampedE - oAt);
                showSnap(clampedE);
              }
              ins.vo_at = nextAt; ins.in = nextIn; ins.dur = nextDur;
              el.style.left = px(nextAt) + 'px';
              el.style.width = Math.max(18, px(nextDur) - 2.5) + 'px';
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              ins.vo_at = oAt; ins.in = oIn; ins.dur = oDur;
              if (changed && (nextAt !== oAt || nextIn !== oIn || nextDur !== oDur)) {
                S.mutate(p => {
                  const t = (p.inserts || []).find(x => x.id === ins.id);
                  if (t) { t.vo_at = nextAt; t.in = nextIn; t.dur = nextDur; }
                }, 'edit');
              }
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(h);
        });
        laneEl.appendChild(el);
      });

      // Layered shots assigned to this overlay lane (e.g. V2 video clips, V3 images, adjustment layers)
      laneShots.forEach(s => {
        count++;
        const gi = (proj.shots || []).indexOf(s);
        const end = (s.end !== undefined && s.end !== null)
          ? s.end
          : (gi >= 0 && gi + 1 < proj.shots.length ? proj.shots[gi + 1].at : tot);
        const dur = Math.max(0.1, end - s.at);
        const wPx = Math.max(6, px(dur));
        const isAdj = s.kind === 'adjustment';
        const el = document.createElement('div');
        el.className = (isAdj ? 'clip adjustment' : `clip shot-${s.kind}`) + (s.disabled ? ' disabled' : '') + (S.isSelected('shot', s.id) ? ' selected' : '');
        el.style.left = px(s.at) + 'px'; el.style.width = wPx + 'px';
        const rawCamName = proj.meta?.raw_cam ? shortName(proj.meta.raw_cam) : 'Cam';
        const labelTxt = isAdj ? (s.name || 'Adjustment Layer') : (s.kind === 'cam' ? rawCamName : shortName(s.src));
        if (isAdj) {
          const durHtml = wPx >= 76 ? `<span class="tl-clip-dur">${dur.toFixed(1)}s</span>` : '';
          const nameHtml = wPx >= 52 ? `<span class="tl-adj-name">${escHtml(labelTxt)}</span>` : '';
          el.innerHTML = `<div class="tl-adj-hdr"><span class="tl-badge tl-badge-adj">ADJ</span>${nameHtml}${durHtml}</div>`;
        } else if (s.kind === 'cam') {
          buildFilmstrip(el, t => `/api/thumb?kind=raw_cam&t=${(Math.round(S.voToRaw(t) / 2) * 2).toFixed(1)}&w=120`, s.at, dur, wPx, 36, 10, { timelineAt: s.at });
        } else if (s.kind === 'photo') {
          el.style.backgroundImage = `url("/api/thumb?src=${encodeURIComponent(s.src)}&t=0&w=180")`;
        } else {
          const loopQ = s.loop ? '&loop=1' : '';
          buildFilmstrip(
            el,
            t => `/api/thumb?src=${encodeURIComponent(s.src)}&t=${Math.max(0, Math.round(t / 2) * 2).toFixed(1)}&w=120${loopQ}`,
            s.in || 0,
            dur * (s.speed || 1),
            wPx,
            36,
            10,
            { timelineAt: s.at, loop: !!s.loop, loopDur: Number(s.src_dur || s.source_dur || 0) }
          );
        }
        if (!isAdj && wPx >= 44) {
          const badgeHtml = wPx >= 72 ? [
            s.reversed ? '<span class="tl-badge tl-badge-rev">REV</span>' : '',
            s.cutout_src ? '<span class="tl-badge tl-badge-cutout">CUTOUT</span>' : '',
            s.speed_curve_pts?.length >= 2 ? '<span class="tl-badge tl-badge-ramp">RAMP</span>' : '',
            s.effect_preset && s.effect_preset !== 'none' ? '<span class="tl-badge tl-badge-fx">FX</span>' : '',
          ].join('') : '';
          const durHtml = wPx >= 64 ? `<span class="tl-clip-dur">${dur.toFixed(1)}s</span>` : '';
          const badgesWrap = badgeHtml ? `<span class="tl-clip-badges">${badgeHtml}</span>` : '';
          el.insertAdjacentHTML('beforeend', `<div class="clip-pill tl-clip-hdr"><span class="tl-clip-name">${escHtml(labelTxt)}</span>${badgesWrap}${durHtml}</div>`);
        }
        el.title = `${labelTxt} (${dur.toFixed(1)}s)`;
        decorateClipEl(el, 'shot', s.id);
        attachShotKeyframeDiamonds(el, s, dur, laneId);
        el.addEventListener('contextmenu', e => {
          if (e.target.closest('.tl-kf-dia')) return;
          e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); window.AppActions.openClipMenu(e, 'shot', s.id);
        });
        el.draggable = false;
        el.addEventListener('mousedown', e => {
          if (e.button !== 0 || e.target.classList.contains('clip-handle') || e.target.closest('.tl-kf-dia')) return;
          e.stopPropagation(); selectFromEvent(e, 'shot', s.id);
          if (locked) return;
          if (e.altKey && s.kind === 'video') {
            e.preventDefault();
            S.acquireDragLease();
            const sx = e.clientX, oIn = Number(s.in || 0), hadIn = s.in !== undefined, spd = Number(s.speed || 1);
            const pillName = el.querySelector('.tl-clip-name') || el.querySelector('.clip-pill');
            let nextIn = oIn, slipChanged = false;
            const onMove = ev => {
              const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
              nextIn = S.round2(Math.max(0, oIn - dt * spd));
              s.in = nextIn; slipChanged = true;
              if (pillName) pillName.textContent = `In ${nextIn.toFixed(1)}s`;
            };
            const onUp = () => {
              S.releaseDragLease(); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              if (hadIn) s.in = oIn; else delete s.in;
              if (slipChanged && nextIn !== oIn) {
                S.mutate(p => { const sh = (p.shots || []).find(x => x.id === s.id); if (sh) sh.in = nextIn; }, 'edit');
                S.showToast(`Slipped source in → ${nextIn.toFixed(2)}s`);
              }
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
            return;
          }
          e.preventDefault();
          const sx = e.clientX, sy = e.clientY, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined, clipDur = Math.max(0.2, oEnd - oAt);
          const curLane = laneId;
          const sameOcc = getLaneOccupied(proj, curLane, s.id);
          let nextAt = oAt, nextEnd = oEnd, moved = false, hoverLane = null;
          S.acquireDragLease();
          const onMove = ev => {
            if (!moved && Math.abs(ev.clientX - sx) < 3 && Math.abs(ev.clientY - sy) < 6) return;
            moved = true;
            const tgt = detectTargetVideoLane(ev.clientY);
            clearLaneDragOver();
            hoverLane = (tgt && tgt.laneId !== curLane && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
            if (hoverLane && tgt?.el) tgt.el.classList.add('drag-over');
            const rawS = Math.max(0, Math.min(tot - clipDur, oAt + (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14)));
            const sn = snapClipEdges(rawS, clipDur, s.id, ev.altKey);
            const finalS = hoverLane ? Math.max(0, Math.min(tot - clipDur, sn.start)) : clampMoveOnLane(sn.start, clipDur, oAt, tot, sameOcc);
            showSnap(sn.snapT !== null && Math.abs(finalS - sn.start) < 0.01 ? sn.snapT : null);
            nextAt = S.round2(finalS); nextEnd = S.round2(finalS + clipDur);
            s.at = nextAt; s.end = nextEnd;
            el.style.left = px(nextAt) + 'px';
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); clearLaneDragOver();
            window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            s.at = oAt; if (hadEnd) s.end = oEnd; else delete s.end;
            if (!moved) return;
            if (hoverLane) {
              const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
              const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, s.id);
              if (!fitsWithoutOverlap(nextAt, nextEnd, tgtOcc)) {
                el.style.left = px(oAt) + 'px';
                S.showToast('Space occupied on that lane');
                return;
              }
              S.mutate(p => {
                const t = (p.shots || []).find(x => x.id === s.id);
                if (t) {
                  const oldLane = t.lane;
                  t.lane = targetId; t.at = nextAt; t.end = nextEnd;
                  if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
                }
                p.shots.sort((a, b) => a.at - b.at);
              }, 'edit');
              S.showToast(`Moved to ${targetId === 'main' ? 'V1' : targetId}`);
              return;
            }
            if (nextAt !== oAt || nextEnd !== oEnd) {
              S.mutate(p => {
                const t = (p.shots || []).find(x => x.id === s.id);
                if (t) { t.at = nextAt; t.end = nextEnd; }
                p.shots.sort((a, b) => a.at - b.at);
              }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        if (!locked) {
          const hl = document.createElement('div'); hl.className = 'clip-handle l';
          hl.title = 'Drag to trim or extend start (won\'t overlap neighbor)';
          hl.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); S.acquireDragLease();
            const sx = e.clientX, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined;
            const oIn = Number(s.in || 0), hadIn = s.in !== undefined, spd = Number(s.speed || 1);
            const occ = getLaneOccupied(proj, laneId, s.id);
            const durLbl = el.querySelector('.tl-clip-dur');
            let nextAt = oAt, nextIn = oIn, changed = false;
            const onMove = ev => {
              const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
              const snapped = snapAtPx(oAt + dt, SNAP_PX, s.id, ev.altKey);
              const t = clampTrimLeft(snapped, oEnd, 0.2, occ);
              showSnap(t); changed = true;
              nextAt = S.round2(t);
              s.at = nextAt; s.end = S.round2(oEnd);
              if (s.kind === 'video') {
                nextIn = S.round2(Math.max(0, oIn + (nextAt - oAt) * spd));
                s.in = nextIn;
              }
              el.style.left = px(nextAt) + 'px';
              el.style.width = Math.max(6, px(oEnd - nextAt) - 1.5) + 'px';
              if (durLbl) durLbl.textContent = `${(oEnd - nextAt).toFixed(1)}s`;
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              s.at = oAt; if (hadEnd) s.end = oEnd; else delete s.end;
              if (hadIn) s.in = oIn; else delete s.in;
              if (changed && nextAt !== oAt) S.mutate(p => {
                const sh = (p.shots || []).find(x => x.id === s.id);
                if (sh) { sh.at = nextAt; sh.end = S.round2(oEnd); if (s.kind === 'video') sh.in = nextIn; }
                p.shots.sort((a, b) => a.at - b.at);
              }, 'edit');
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(hl);

          const hr = document.createElement('div'); hr.className = 'clip-handle r';
          hr.title = 'Drag to trim or extend end (won\'t overlap neighbor)';
          hr.addEventListener('mousedown', e => {
            e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); S.acquireDragLease();
            const sx = e.clientX, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined;
            const occ = getLaneOccupied(proj, laneId, s.id);
            const durLbl = el.querySelector('.tl-clip-dur');
            let nextEnd = oEnd, changed = false;
            const onMove = ev => {
              const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
              const snapped = snapAtPx(oEnd + dt, SNAP_PX, s.id, ev.altKey);
              const ne = clampTrimRight(snapped, oAt, tot, 0.2, occ);
              showSnap(ne); changed = true;
              nextEnd = S.round2(ne);
              s.end = nextEnd;
              el.style.width = Math.max(6, px(nextEnd - oAt) - 1.5) + 'px';
              if (durLbl) durLbl.textContent = `${(nextEnd - oAt).toFixed(1)}s`;
            };
            const onUp = () => {
              S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
              if (hadEnd) s.end = oEnd; else delete s.end;
              if (changed && nextEnd !== oEnd) S.mutate(p => {
                const sh = (p.shots || []).find(x => x.id === s.id);
                if (sh) { sh.at = oAt; sh.end = nextEnd; }
              }, 'edit');
            };
            window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          });
          el.appendChild(hr);
        }
        laneEl.appendChild(el);
      });

      if (count === 0) laneEl.innerHTML = `<div class="dyn-lane-empty-hint">Overlay layer — drag a clip here</div>`;
      dynLanes.appendChild(laneEl);
    }

    // 2. MAIN VIDEO LANE (CapCut Hero Filmstrip!)
    const mainLocked = isLaneLocked('main');
    const mainLane = document.createElement('div');
    mainLane.className = 'dyn-lane lane-main' + (mainLocked ? ' lane-locked' : '');
    mainLane.id = 'lane-shots';
    const mainLbl = makeLabelRow(60, `<span class="trk-code">V1</span>${makeLockBtnHtml('main')}<span class="lbl-ico main-dot" title="Main video track">${ICONS.film}</span>`);
    mainLbl.classList.add('is-main');
    bindLockBtn(mainLbl, 'main');
    lblStack.appendChild(mainLbl);

    mainLane.addEventListener('dragover', e => {
      if (!mainLocked && hasMime(e.dataTransfer, MIME_MEDIA, MIME_MEDIA_LEGACY)) {
        e.preventDefault();
        mainLane.classList.add('drag-over');
      }
    });
    mainLane.addEventListener('dragleave', () => mainLane.classList.remove('drag-over'));
    mainLane.addEventListener('drop', e => {
      mainLane.classList.remove('drag-over');
      if (mainLocked) { S.showToast('Main track is locked'); return; }
      const raw = readMime(e.dataTransfer, MIME_MEDIA, MIME_MEDIA_LEGACY);
      if (!raw) return;
      e.preventDefault();
      let item;
      try { item = JSON.parse(raw); } catch { return; }
      const t = snapAtPx(secFromX(e.clientX - innerEl.getBoundingClientRect().left), SNAP_PX, null, e.altKey);
      S.mutate(p => {
        p.shots.push({
          id: 'shot_' + Date.now(),
          at: t,
          kind: item.kind,
          ...(item.src ? { src: item.src } : {}),
          ...(item.kind === 'video'
            ? { in: 0, speed: 1, audio_bed: false, transition: 'none', fade_in_s: 0, fade_out_s: 0 }
            : (item.kind === 'photo'
              ? { zoom: 1.06, transition: 'none', fade_in_s: 0, fade_out_s: 0 }
              : { transition: 'none', fade_in_s: 0, fade_out_s: 0 })),
          note: '',
        });
      }, 'edit');
      S.showToast(`Placed @ ${S.fmtTime(t)}`);
    });

    const shots = proj.shots || [];
    let lastTrChipX = -999;
    let v1Idx = 0;
    shots.forEach((s, i) => {
      if (s.lane && s.lane !== 'main') return;
      const curV1Idx = v1Idx++;
      const end = (s.end !== undefined && s.end !== null) ? s.end : (i + 1 < shots.length ? shots[i + 1].at : tot);
      const dur = Math.max(0.1, end - s.at), wPx = Math.max(4, px(dur) - 1.5);
      const isAdj = s.kind === 'adjustment';
      const el = document.createElement('div');
      el.className = (isAdj ? 'clip adjustment' : `clip shot-${s.kind}`) + (s.disabled ? ' disabled' : '') + (S.isSelected('shot', s.id) ? ' selected' : '');
      el.style.left = px(s.at) + 'px'; el.style.width = wPx + 'px';
      el.draggable = false;
      const labelTxt = isAdj ? (s.name || 'Adjustment Layer') : (s.kind === 'cam' ? (proj.meta?.raw_cam ? shortName(proj.meta.raw_cam) : 'Cam') : shortName(s.src));
      if (isAdj) {
        const durHtml = wPx >= 76 ? `<span class="tl-clip-dur">${dur.toFixed(1)}s</span>` : '';
        const nameHtml = wPx >= 52 ? `<span class="tl-adj-name">${escHtml(labelTxt)}</span>` : '';
        el.innerHTML = `<div class="tl-adj-hdr"><span class="tl-badge tl-badge-adj">ADJ</span>${nameHtml}${durHtml}</div>`;
      } else if (s.kind === 'cam') {
        buildFilmstrip(el, t => `/api/thumb?kind=raw_cam&t=${(Math.round(S.voToRaw(t) / 2) * 2).toFixed(1)}&w=140`, s.at, dur, wPx, 58, 12, { timelineAt: s.at });
      } else if (s.kind === 'photo') {
        el.style.backgroundImage = `url("/api/thumb?src=${encodeURIComponent(s.src)}&t=0&w=180")`;
      } else {
        const loopQ = s.loop ? '&loop=1' : '';
        buildFilmstrip(
          el,
          t => `/api/thumb?src=${encodeURIComponent(s.src)}&t=${Math.max(0, Math.round(t / 2) * 2).toFixed(1)}&w=140${loopQ}`,
          s.in || 0,
          dur * (s.speed || 1),
          wPx,
          58,
          12,
          { timelineAt: s.at, loop: !!s.loop, loopDur: Number(s.src_dur || s.source_dur || 0) }
        );
      }

      // CapCut-style sharp top edge strip with name, compact duration & feature pills
      if (!isAdj && wPx >= 44) {
        const badgeHtml = wPx >= 72 ? [
          s.reversed ? '<span class="tl-badge tl-badge-rev">REV</span>' : '',
          s.cutout_src ? '<span class="tl-badge tl-badge-cutout">CUTOUT</span>' : '',
          s.speed_curve_pts?.length >= 2 ? '<span class="tl-badge tl-badge-ramp">RAMP</span>' : '',
          s.effect_preset && s.effect_preset !== 'none' ? '<span class="tl-badge tl-badge-fx">FX</span>' : '',
        ].join('') : '';
        const durHtml = wPx >= 64 ? `<span class="tl-clip-dur">${dur.toFixed(1)}s</span>` : '';
        const badgesWrap = badgeHtml ? `<span class="tl-clip-badges">${badgeHtml}</span>` : '';
        el.insertAdjacentHTML('beforeend', `<div class="clip-pill tl-clip-hdr"><span class="tl-clip-name">${escHtml(labelTxt)}</span>${badgesWrap}${durHtml}</div>`);
      }
      el.title = `${labelTxt} (${dur.toFixed(1)}s) · Drag to move/change lane · Alt+drag to slip`;
      decorateClipEl(el, 'shot', s.id);

      el.addEventListener('contextmenu', e => {
        if (e.target.closest('.tl-kf-dia')) return;
        e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); window.AppActions.openClipMenu(e, 'shot', s.id);
      });
      el.addEventListener('mousedown', e => {
        if (e.button !== 0 || e.target.classList.contains('clip-handle') || e.target.classList.contains('fade-dot') || e.target.closest('.tl-kf-dia')) return;
        e.stopPropagation(); selectFromEvent(e, 'shot', s.id);
        if (mainLocked) return;
        // Slip edit (Alt + drag interior on video shots) shifts source `in` without moving timeline position!
        if (e.altKey && s.kind === 'video') {
          e.preventDefault();
          S.acquireDragLease();
          const sx = e.clientX, oIn = Number(s.in || 0), hadIn = s.in !== undefined, spd = Number(s.speed || 1);
          const pillName = el.querySelector('.tl-clip-name') || el.querySelector('.clip-pill');
          let nextIn = oIn, slipChanged = false;
          const onMove = ev => {
            const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
            nextIn = S.round2(Math.max(0, oIn - dt * spd));
            s.in = nextIn; slipChanged = true;
            if (pillName) pillName.textContent = `In ${nextIn.toFixed(1)}s`;
          };
          const onUp = () => {
            S.releaseDragLease(); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            if (hadIn) s.in = oIn; else delete s.in;
            if (slipChanged && nextIn !== oIn) {
              S.mutate(p => { const sh = (p.shots || []).find(x => x.id === s.id); if (sh) sh.in = nextIn; }, 'edit');
              S.showToast(`Slipped source in → ${nextIn.toFixed(2)}s`);
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
          return;
        }
        e.preventDefault();
        const sx = e.clientX, sy = e.clientY, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined, clipDur = Math.max(0.2, oEnd - oAt);
        const sameOcc = getLaneOccupied(proj, 'main', s.id);
        let nextAt = oAt, nextEnd = oEnd, moved = false, hoverLane = null;
        S.acquireDragLease();
        const onMove = ev => {
          if (!moved && Math.abs(ev.clientX - sx) < 3 && Math.abs(ev.clientY - sy) < 6) return;
          moved = true;
          const tgt = detectTargetVideoLane(ev.clientY);
          clearLaneDragOver();
          hoverLane = (tgt && tgt.laneId !== 'main' && (tgt.laneId === '__NEW__' || !isLaneLocked(tgt.laneId))) ? tgt.laneId : null;
          if (hoverLane && tgt?.el) tgt.el.classList.add('drag-over');
          const rawS = Math.max(0, Math.min(tot - clipDur, oAt + (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14)));
          const sn = snapClipEdges(rawS, clipDur, s.id, ev.altKey);
          const finalS = hoverLane ? Math.max(0, Math.min(tot - clipDur, sn.start)) : clampMoveOnLane(sn.start, clipDur, oAt, tot, sameOcc);
          showSnap(sn.snapT !== null && Math.abs(finalS - sn.start) < 0.01 ? sn.snapT : null);
          nextAt = S.round2(finalS); nextEnd = S.round2(finalS + clipDur);
          s.at = nextAt; s.end = nextEnd;
          el.style.left = px(nextAt) + 'px';
        };
        const onUp = () => {
          S.releaseDragLease(); showSnap(null); clearLaneDragOver();
          window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
          // Restore original values before S.mutate so undo captures pre-drag state.
          s.at = oAt; if (hadEnd) s.end = oEnd; else delete s.end;
          if (!moved) return;
          if (hoverLane) {
            const targetId = hoverLane === '__NEW__' ? S.addCustomLane('ov') : hoverLane;
            const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, s.id);
            if (!fitsWithoutOverlap(nextAt, nextEnd, tgtOcc)) {
              el.style.left = px(oAt) + 'px';
              S.showToast('Space occupied on that lane');
              return;
            }
            S.mutate(p => {
              const t = (p.shots || []).find(x => x.id === s.id);
              if (t) {
                const oldLane = t.lane;
                t.lane = targetId; t.at = nextAt; t.end = nextEnd;
                if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
              }
              p.shots.sort((a, b) => a.at - b.at);
            }, 'edit');
            S.showToast(`Moved to ${targetId}`);
            return;
          }
          if (nextAt !== oAt || nextEnd !== oEnd) {
            S.mutate(p => {
              const t = (p.shots || []).find(x => x.id === s.id);
              if (t) { t.at = nextAt; t.end = nextEnd; }
              p.shots.sort((a, b) => a.at - b.at);
            }, 'edit');
          }
        };
        window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
      });
      if (wPx > 38) attachFadeHandles(el, s, dur, wPx, mainLocked, (fi, fo) => S.mutate(p => { const sh = (p.shots || []).find(x => x.id === s.id); if (sh) { sh.fade_in_s = fi; sh.fade_out_s = fo; } }, 'edit'));
      if (!mainLocked) {
        const hl = document.createElement('div'); hl.className = 'clip-handle l';
        hl.title = 'Drag to trim or extend start (won\'t overlap neighbor)';
        hl.addEventListener('mousedown', e => {
          e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); S.acquireDragLease();
          const sx = e.clientX, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined;
          const oIn = Number(s.in || 0), hadIn = s.in !== undefined, spd = Number(s.speed || 1);
          const occ = getLaneOccupied(proj, 'main', s.id);
          const durLbl = el.querySelector('.tl-clip-dur');
          let nextAt = oAt, nextIn = oIn, changed = false;
          const onMove = ev => {
            const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
            const snapped = snapAtPx(oAt + dt, SNAP_PX, s.id, ev.altKey);
            const t = clampTrimLeft(snapped, oEnd, 0.2, occ);
            showSnap(t); changed = true;
            nextAt = S.round2(t);
            s.at = nextAt; s.end = S.round2(oEnd);
            if (s.kind === 'video') {
              nextIn = S.round2(Math.max(0, oIn + (nextAt - oAt) * spd));
              s.in = nextIn;
            }
            el.style.left = px(nextAt) + 'px'; el.style.width = Math.max(6, px(oEnd - nextAt) - 1.5) + 'px';
            if (durLbl) durLbl.textContent = `${(oEnd - nextAt).toFixed(1)}s`;
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            s.at = oAt; if (hadEnd) s.end = oEnd; else delete s.end;
            if (hadIn) s.in = oIn; else delete s.in;
            if (changed && nextAt !== oAt) S.mutate(p => {
              const sh = (p.shots || []).find(x => x.id === s.id);
              if (sh) {
                sh.at = nextAt; sh.end = S.round2(oEnd);
                if (s.kind === 'video') sh.in = nextIn;
              }
              p.shots.sort((a, b) => a.at - b.at);
            }, 'edit');
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        el.appendChild(hl);

        const hr = document.createElement('div'); hr.className = 'clip-handle r';
        hr.title = 'Drag to trim or extend end (won\'t overlap neighbor)';
        hr.addEventListener('mousedown', e => {
          e.preventDefault(); e.stopPropagation(); selectFromEvent(e, 'shot', s.id); S.acquireDragLease();
          const sx = e.clientX, oAt = Number(s.at), oEnd = Number(end), hadEnd = s.end !== undefined;
          const occ = getLaneOccupied(proj, 'main', s.id);
          const durLbl = el.querySelector('.tl-clip-dur');
          let nextEnd = oEnd, changed = false;
          const onMove = ev => {
            const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
            const snapped = snapAtPx(oEnd + dt, SNAP_PX, s.id, ev.altKey);
            const ne = clampTrimRight(snapped, oAt, tot, 0.2, occ);
            showSnap(ne); changed = true;
            nextEnd = S.round2(ne);
            s.end = nextEnd;
            el.style.width = Math.max(6, px(nextEnd - oAt) - 1.5) + 'px';
            if (durLbl) durLbl.textContent = `${(nextEnd - oAt).toFixed(1)}s`;
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            if (hadEnd) s.end = oEnd; else delete s.end;
            if (changed && nextEnd !== oEnd) S.mutate(p => {
              const sh = (p.shots || []).find(x => x.id === s.id);
              if (sh) { sh.at = oAt; sh.end = nextEnd; }
            }, 'edit');
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        el.appendChild(hr);
      }

      // On-timeline Keyframe Diamond Markers (bottom center strip of shot clip)
      attachShotKeyframeDiamonds(el, s, dur, 'main');

      mainLane.appendChild(el);

      // Between-clip Transition Seam Chip on V1 (lane-local index >= 1)
      if (curV1Idx >= 1) {
        const seamX = px(s.at);
        const trType = s.transition || 'none';
        const hasTr = trType !== 'none';
        if (hasTr || seamX - lastTrChipX >= 18) {
          lastTrChipX = seamX;
          const trDur = Number(s.transition_dur ?? 0.45);
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `tl-tr-chip${hasTr ? ' active' : ''}`;
          chip.dataset.trShot = s.id;
          chip.style.left = `${seamX.toFixed(1)}px`;
          chip.title = hasTr
            ? `Transition: ${TRANSITION_LABELS[trType] || trType} (${trDur.toFixed(2)}s)`
            : 'Add transition';
          chip.innerHTML = ICONS.trSeam;
          chip.addEventListener('mousedown', e => { e.stopPropagation(); });
          chip.addEventListener('dblclick', e => { e.stopPropagation(); e.preventDefault(); });
          chip.addEventListener('click', e => {
            e.stopPropagation();
            openTransitionPopover(chip, s.id);
          });
          mainLane.appendChild(chip);
        }
      }
    });
    dynLanes.appendChild(mainLane);

    // 3. Attached Main Voiceover Audio Strip (sleek cyan audiograph right beneath Main Video!)
    const voLocked = isLaneLocked('vo');
    const voLane = document.createElement('div');
    voLane.className = 'dyn-lane lane-vo' + (voLocked ? ' lane-locked' : '');
    const voMuted = !!proj.mixer?.tracks?.vo?.mute;
    const voRow = makeLabelRow(48, `<span class="trk-code">A1</span>${makeLockBtnHtml('vo')}<button class="lbl-ico btn-mute ${voMuted ? 'off' : 'kind-aud'}" title="${voMuted ? 'Unmute voiceover' : 'Mute voiceover'}">${voMuted ? ICONS.spkOff : ICONS.mic}</button>`);
    // Helper shared by A1 Voiceover (vo_clips) and dynamic Music/SFX lanes
    const bindAudioClipDrag = (el, clip, arrKey, type, locked, wPx = 40) => {
      // Do NOT set HTML5 el.draggable = true — it hijacks mousemove and breaks dragging!
      const isVo = type === 'vo';
      const defLane = isVo ? 'vo' : (type === 'sfx' ? 'aud_2' : 'aud_1');
      el.draggable = false;
      el.addEventListener('contextmenu', e => {
        e.preventDefault(); e.stopPropagation();
        selectFromEvent(e, type, clip.id);
        window.AppActions.openClipMenu(e, type, clip.id);
      });
      el.addEventListener('mousedown', e => {
        if (e.button !== 0 || e.target.classList.contains('clip-handle') || e.target.classList.contains('fade-dot')) return;
        e.preventDefault();
        e.stopPropagation(); selectFromEvent(e, type, clip.id);
        if (locked) return;
        const sx = e.clientX, sy = e.clientY;
        const oStart = Number(clip.tl_start || 0), oDur = Math.max(0.2, Number(clip.dur || 1)), oLane = clip.lane || defLane;
        const sameOcc = getLaneOccupied(proj, oLane, clip.id);
        let nextStart = oStart, moved = false, hoverLane = oLane, hoverEl = null;
        S.acquireDragLease();
        const onMove = ev => {
          if (ev.buttons === 0) { onUp(); return; }
          if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
          moved = true;
          const pps = Math.max(0.5, S.state.zoomPxPerSec || 14);
          const rawS = Math.max(0, Math.min(tot - oDur, oStart + (ev.clientX - sx) / pps));
          const sn = snapClipEdges(rawS, oDur, clip.id, ev.altKey);
          const hit = isVo ? null : detectTargetAudioLane(ev.clientY);
          const nextLane = (!isVo && hit && (hit.laneId === '__NEW__' || !isLaneLocked(hit.laneId))) ? hit.laneId : oLane;
          if (!isVo && hit?.el !== hoverEl) {
            clearLaneDragOver();
            hoverEl = hit?.el || null;
            if (hoverEl && nextLane !== oLane) hoverEl.classList.add('drag-over');
          }
          hoverLane = nextLane;
          const tgtOcc = hoverLane === '__NEW__' ? [] : (hoverLane === oLane ? sameOcc : getLaneOccupied(proj, hoverLane, clip.id));
          const clampedS = hoverLane === oLane
            ? clampMoveOnLane(sn.start, oDur, oStart, tot, tgtOcc)
            : (fitsWithoutOverlap(sn.start, sn.start + oDur, tgtOcc) ? sn.start : clampMoveOnLane(sn.start, oDur, sn.start, tot, tgtOcc));
          showSnap(sn.snapT !== null && Math.abs(clampedS - sn.start) < 0.01 ? sn.snapT : null);
          nextStart = S.round2(clampedS);
          clip.tl_start = nextStart;
          el.style.left = px(nextStart) + 'px';
          if (isVo) {
            el.dataset.tlStart = String(nextStart);
            renderVoWaveformSlice(true);
          }
        };
        const onUp = () => {
          S.releaseDragLease(); showSnap(null); clearLaneDragOver();
          window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
          // Restore original value before S.mutate so undo captures pre-drag state.
          clip.tl_start = oStart;
          if (isVo) el.dataset.tlStart = String(oStart);
          if (!moved) return;
          if (!isVo && hoverLane !== oLane) {
            const targetId = hoverLane === '__NEW__' ? S.addCustomLane('aud') : hoverLane;
            const tgtOcc = hoverLane === '__NEW__' ? [] : getLaneOccupied(proj, targetId, clip.id);
            if (!fitsWithoutOverlap(nextStart, nextStart + oDur, tgtOcc)) {
              S.showToast('Blocked — would overlap clip on that audio layer');
              el.style.left = px(oStart) + 'px';
              return;
            }
            S.mutate(p => {
              const c = (p[arrKey] || []).find(x => x.id === clip.id);
              if (c) {
                const oldLane = c.lane || defLane;
                c.tl_start = nextStart;
                c.lane = targetId;
                if (oldLane && oldLane !== targetId) S.pruneEmptyCustomLane(p, oldLane);
              }
            }, 'edit');
          } else if (nextStart !== oStart) {
            S.mutate(p => {
              const c = (p[arrKey] || []).find(x => x.id === clip.id);
              if (c) c.tl_start = nextStart;
            }, 'edit');
          }
        };
        window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
      });
      if (!locked) ['l', 'r'].forEach(side => {
        const h = document.createElement('div'); h.className = `clip-handle ${side}`;
        if (wPx < 28) h.style.width = '3px';
        else if (wPx < 44) h.style.width = '5px';
        h.addEventListener('mousedown', e => {
          e.preventDefault(); e.stopPropagation(); S.acquireDragLease();
          const sx = e.clientX, oStart = Number(clip.tl_start || 0), oIn = Number(clip.in || 0), oDur = Math.max(0.2, Number(clip.dur || 1));
          const hadIn = clip.in !== undefined;
          const oEnd = oStart + oDur;
          const occ = getLaneOccupied(proj, clip.lane || defLane, clip.id);
          const voMax = isVo ? Number(proj.meta?.vo_len_s || 0) : 0;
          const fileMax = isVo
            ? voMax
            : (Number(clip.src_dur || 0) || (S.getCachedClipDuration ? S.getCachedClipDuration(clip.src) : 0) || Number(el.dataset.srcDur || 0) || 0);
          if (!isVo && fileMax <= 0 && clip.src && S.fetchClipWave) S.fetchClipWave(clip.src, 180);
          const canLoop = !isVo && !!clip.loop;
          let nextStart = oStart, nextIn = oIn, nextDur = oDur, changed = false;
          const onMove = ev => {
            const dt = (ev.clientX - sx) / Math.max(0.5, S.state.zoomPxPerSec || 14);
            changed = true;
            const liveMax = isVo
              ? voMax
              : (fileMax || (S.getCachedClipDuration ? S.getCachedClipDuration(clip.src) : 0) || Number(el.dataset.srcDur || 0) || 0);
            if (side === 'l') {
              const snappedS = snapAtPx(Math.max(0, oStart + dt), SNAP_PX, clip.id, ev.altKey);
              const clampedS = clampTrimLeft(snappedS, oEnd, 0.2, occ);
              const delta = Math.max(-oIn, Math.min(oDur - 0.2, clampedS - oStart));
              showSnap(oStart + delta);
              nextStart = S.round2(oStart + delta);
              nextIn = S.round2(oIn + delta);
              nextDur = S.round2(oDur - delta);
              if (!canLoop && liveMax > 0 && nextIn + nextDur > liveMax) {
                nextDur = S.round2(Math.max(0.2, liveMax - nextIn));
              }
            } else {
              const maxEnd = (!canLoop && liveMax > 0) ? Math.min(tot, oStart + Math.max(0.2, liveMax - oIn)) : tot;
              const snappedE = snapAtPx(Math.max(oStart + 0.2, Math.min(maxEnd, oEnd + dt)), SNAP_PX, clip.id, ev.altKey);
              const clampedE = clampTrimRight(snappedE, oStart, maxEnd, 0.2, occ);
              showSnap(clampedE);
              nextDur = S.round2(clampedE - oStart);
            }
            clip.tl_start = nextStart; clip.in = nextIn; clip.dur = nextDur;
            el.style.left = px(nextStart) + 'px'; el.style.width = Math.max(18, px(nextDur)) + 'px';
            if (isVo) {
              el.dataset.tlStart = String(nextStart);
              el.dataset.voIn = String(nextIn);
              el.dataset.voDur = String(nextDur);
              renderVoWaveformSlice(true);
            }
          };
          const onUp = () => {
            S.releaseDragLease(); showSnap(null); window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
            clip.tl_start = oStart; clip.dur = oDur;
            if (hadIn) clip.in = oIn; else delete clip.in;
            if (isVo) {
              el.dataset.tlStart = String(oStart);
              el.dataset.voIn = String(oIn);
              el.dataset.voDur = String(oDur);
            }
            if (changed && (nextStart !== oStart || nextIn !== oIn || nextDur !== oDur)) {
              S.mutate(p => {
                const c = (p[arrKey] || []).find(x => x.id === clip.id);
                if (c) { c.tl_start = nextStart; c.in = nextIn; c.dur = nextDur; }
              }, 'edit');
            }
          };
          window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
        });
        el.appendChild(h);
      });
    };

    bindLockBtn(voRow, 'vo');
    voRow.querySelector('.btn-mute').addEventListener('click', () => S.mutate(p => {
      if (!p.mixer) p.mixer = { tracks: {} };
      if (!p.mixer.tracks) p.mixer.tracks = {};
      if (!p.mixer.tracks.vo) p.mixer.tracks.vo = {};
      p.mixer.tracks.vo.mute = !p.mixer.tracks.vo.mute;
    }, 'mixer'));
    lblStack.appendChild(voRow);

    const voClipsArr = Array.isArray(proj.vo_clips) ? proj.vo_clips : [];
    voClipsArr.forEach(vc => {
      const vcDur = Math.max(0.2, Number(vc.dur || 0));
      const vcStart = Math.max(0, Number(vc.tl_start || 0));
      const vcIn = Math.max(0, Number(vc.in || 0));
      const wPx = Math.max(18, px(vcDur));
      const el = document.createElement('div');
      el.className = 'clip vo' + (vc.disabled ? ' disabled' : '') + (S.isSelected('vo', vc.id) ? ' selected' : '');
      el.style.left = px(vcStart) + 'px';
      el.style.width = wPx + 'px';
      el.dataset.voId = vc.id;
      el.dataset.tlStart = String(vcStart);
      el.dataset.voIn = String(vcIn);
      el.dataset.voDur = String(vcDur);
      const nm = vc.label || shortName(vc.src || proj.meta?.vo_path || 'Voiceover');
      el.innerHTML = `<div class="aud-hdr">${escHtml(nm)}</div><div class="clip-wave-wrap"></div>`;
      el.title = `${nm} (${vcDur.toFixed(1)}s)`;
      decorateClipEl(el, 'vo', vc.id);
      if (wPx > 32) attachFadeHandles(el, vc, vcDur, wPx, voLocked, (fi, fo) => S.mutate(p => {
        const c = (p.vo_clips || []).find(x => x.id === vc.id);
        if (c) { c.fade_in_s = fi; c.fade_out_s = fo; }
      }));
      attachVolumeLine(el, vc, voLocked, db => S.mutate(p => {
        const c = (p.vo_clips || []).find(x => x.id === vc.id);
        if (c) c.gain_db = db;
      }, 'edit'));
      bindAudioClipDrag(el, vc, 'vo_clips', 'vo', voLocked, wPx);
      voLane.appendChild(el);
    });

    lastVoWidthPx = widthPx;
    lastVoMuted = voMuted;
    if (voWaveScrollRaf) { cancelAnimationFrame(voWaveScrollRaf); voWaveScrollRaf = 0; }
    (proj.transcript || []).filter(tr => tr.cut).forEach(tr => {
      const d = document.createElement('div'); d.className = 'vo-cut-shade';
      d.style.left = px(tr.start) + 'px'; d.style.width = Math.max(2, px(tr.end - tr.start)) + 'px';
      voLane.appendChild(d);
    });
    // Non-destructive detected pause spans — click any span to cut/restore it!
    (S.state.pauses || []).forEach(ps => {
      const alreadyCut = (proj.transcript || []).some(tr => tr.cut && tr.start <= ps.start + 0.05 && tr.end >= ps.end - 0.05);
      const d = document.createElement('div');
      d.className = 'pause-shade' + (alreadyCut ? ' cut' : '');
      d.style.left = px(ps.start) + 'px';
      d.style.width = Math.max(3, px(ps.end - ps.start)) + 'px';
      d.title = `${alreadyCut ? 'Restore' : 'Cut'} pause (${ps.dur.toFixed(2)}s @ ${S.fmtTime(ps.start)})`;
      d.addEventListener('click', e => {
        e.stopPropagation();
        if (voLocked) { S.showToast('VO track is locked'); return; }
        const pid = 'pause_' + Math.round(ps.start * 100);
        S.mutate(p => {
          if (!Array.isArray(p.transcript)) p.transcript = [];
          const ex = p.transcript.findIndex(x => x.id === pid);
          if (ex >= 0) p.transcript.splice(ex, 1);
          else p.transcript.push({ id: pid, start: ps.start, end: ps.end, text: '[pause]', cut: true });
          p.transcript.sort((a, b) => a.start - b.start);
        }, 'edit');
        S.showToast(alreadyCut ? 'Pause restored' : `Cut ${ps.dur.toFixed(2)}s pause`);
      });
      voLane.appendChild(d);
    });
    renderEnvelopeInto(voLane, 'vo', tot, widthPx, 48, voLocked);
    dynLanes.appendChild(voLane);
    renderVoWaveformSlice(true);

    // 4. Dynamic Audio Sub-Lanes (Music & SFX share stackable lanes freely!)

    const musMuted = !!proj.mixer?.tracks?.music?.mute;
    const sfxMuted = !!proj.mixer?.tracks?.sfx?.mute;
    const mutedLanesSet = new Set(Array.isArray(proj.muted_lanes) ? proj.muted_lanes : []);
    for (let auIdx = 0; auIdx < audLanes.length; auIdx++) {
      const laneId = audLanes[auIdx];
      const auCode = `A${auIdx + 2}`;
      const locked = isLaneLocked(laneId);
      const laneMuted = mutedLanesSet.has(laneId);
      const laneEl = document.createElement('div');
      laneEl.className = 'dyn-lane lane-aud' + (locked ? ' lane-locked' : '') + (laneMuted ? ' lane-muted' : '');
      laneEl.dataset.laneId = laneId;
      wireLaneDropTarget(laneEl, laneId, 'aud');

      const lrow = makeLabelRow(36, `<span class="trk-code">${auCode}</span>${makeLockBtnHtml(laneId)}<button class="lbl-ico btn-mute ${laneMuted ? 'off' : 'kind-aud'}" title="${laneMuted ? 'Unmute ' + auCode : 'Mute ' + auCode}">${laneMuted ? ICONS.spkOff : ICONS.note}</button>`);
      bindLockBtn(lrow, laneId);
      lrow.querySelector('.btn-mute').addEventListener('click', () => S.mutate(p => {
        if (!Array.isArray(p.muted_lanes)) p.muted_lanes = [];
        const idx = p.muted_lanes.indexOf(laneId);
        if (idx >= 0) p.muted_lanes.splice(idx, 1);
        else p.muted_lanes.push(laneId);
      }, 'mixer'));
      lblStack.appendChild(lrow);

      let cnt = 0;
      (proj.music_clips || []).filter(c => (c.lane || 'aud_1') === laneId).forEach(mc => {
        cnt++;
        const mcDur = Math.max(0, Number(mc.dur || 0));
        const mcStart = Number(mc.tl_start || 0);
        const wPx = Math.max(18, px(mcDur));
        const el = document.createElement('div');
        el.className = 'clip music' + ((mc.disabled || laneMuted) ? ' disabled' : '') + (S.isSelected('music', mc.id) ? ' selected' : '');
        el.style.left = px(mcStart) + 'px'; el.style.width = wPx + 'px';
        const nm = shortName(mc.src);
        el.innerHTML = `<div class="aud-hdr">${escHtml(nm)}</div><div class="clip-wave-wrap"></div>`;
        el.title = `${nm} (${mcDur.toFixed(1)}s)${laneMuted ? ' [Track Muted]' : ''}`;
        decorateClipEl(el, 'music', mc.id);
        paintClipWave(
          el.querySelector('.clip-wave-wrap'),
          mc.src,
          wPx,
          24,
          (musMuted || laneMuted || mc.disabled) ? 'rgba(110, 114, 126, 0.45)' : 'rgba(0, 206, 219, 0.78)',
          mcDur,
          Number(mc.in || 0)
        );
        attachFadeHandles(el, mc, mcDur, wPx, locked, (fi, fo) => S.mutate(p => { const c = (p.music_clips || []).find(x => x.id === mc.id); if (c) { c.fade_in_s = fi; c.fade_out_s = fo; } }, 'edit'));
        attachVolumeLine(el, mc, locked, db => S.mutate(p => { const c = (p.music_clips || []).find(x => x.id === mc.id); if (c) c.gain_db = db; }, 'edit'));
        bindAudioClipDrag(el, mc, 'music_clips', 'music', locked, wPx);
        laneEl.appendChild(el);
      });
      (proj.sfx_clips || []).filter(c => (c.lane || 'aud_2') === laneId).forEach(sc => {
        cnt++;
        const scDur = Math.max(0, Number(sc.dur || 0));
        const scStart = Number(sc.tl_start || 0);
        const wPx = Math.max(20, px(scDur));
        const el = document.createElement('div');
        el.className = 'clip sfx' + ((sc.disabled || laneMuted) ? ' disabled' : '') + (S.isSelected('sfx', sc.id) ? ' selected' : '');
        el.style.left = px(scStart) + 'px'; el.style.width = wPx + 'px';
        const nm = shortName(sc.src);
        el.innerHTML = `<div class="aud-hdr">${escHtml(nm)}</div><div class="clip-wave-wrap"></div>`;
        el.title = `${nm} (${scDur.toFixed(1)}s)${laneMuted ? ' [Track Muted]' : ''}`;
        decorateClipEl(el, 'sfx', sc.id);
        paintClipWave(
          el.querySelector('.clip-wave-wrap'),
          sc.src,
          wPx,
          24,
          (sfxMuted || laneMuted || sc.disabled) ? 'rgba(110, 114, 126, 0.45)' : 'rgba(148, 130, 186, 0.80)',
          scDur,
          Number(sc.in || 0)
        );
        if (wPx > 32) attachFadeHandles(el, sc, scDur, wPx, locked, (fi, fo) => S.mutate(p => { const c = (p.sfx_clips || []).find(x => x.id === sc.id); if (c) { c.fade_in_s = fi; c.fade_out_s = fo; } }, 'edit'));
        attachVolumeLine(el, sc, locked, db => S.mutate(p => { const c = (p.sfx_clips || []).find(x => x.id === sc.id); if (c) c.gain_db = db; }, 'edit'));
        bindAudioClipDrag(el, sc, 'sfx_clips', 'sfx', locked, wPx);
        laneEl.appendChild(el);
      });
      if (cnt === 0) laneEl.innerHTML = `<div class="dyn-lane-empty-hint">Audio layer — drop music or SFX here</div>`;
      dynLanes.appendChild(laneEl);
    }

    // Bottom "+ drop audio to add new layer" slim strip
    const botDrop = document.createElement('div');
    botDrop.className = 'drop-new-lane';
    botDrop.textContent = '+ Drop music or SFX to create audio layer';
    wireLaneDropTarget(botDrop, '__NEW__', 'aud');
    dynLanes.appendChild(botDrop);
    lblStack.appendChild(makeLabelRow(16, ''));

    dynLanes.classList.toggle('blade-cursor', S.state.toolMode === 'blade');
    // OpenCut active track row highlight: highlight any track containing a selected clip
    const allLaneEls = [...dynLanes.querySelectorAll('.dyn-lane')];
    const allLblRows = [...lblStack.querySelectorAll('.lbl-row')];
    allLaneEls.forEach((lEl, idx) => {
      const hasSel = !!lEl.querySelector('.clip.selected');
      lEl.classList.toggle('has-selected', hasSel);
      if (allLblRows[idx]) allLblRows[idx].classList.toggle('has-selected', hasSel);
    });
    // Expand #timeline-scroll to full lane content height so .tl-body owns vertical scroll
    // and bottom audio lanes (A2+) are never clipped or made unclickable by overflow-x: auto.
    scrollEl.style.minHeight = '';
    const fullLanesH = Math.ceil((innerEl.scrollHeight || 0) + 12);
    scrollEl.style.minHeight = fullLanesH > 0 ? `${fullLanesH}px` : '';
    syncFollowBtn();
    updatePlayhead();
  }

  function init() {
    injectFallbackStyles();
    scrollEl = document.getElementById('timeline-scroll'); innerEl = document.getElementById('timeline-inner');
    rulerCanvas = document.getElementById('ruler-canvas'); markersLayer = document.getElementById('markers-layer');
    guidesLayer = document.getElementById('guides-layer'); snapLine = document.getElementById('snap-line');
    playheadEl = document.getElementById('playhead');
    dynLabels = document.getElementById('dyn-labels'); dynLanes = document.getElementById('dyn-lanes');

    // Dismiss floating transition popover on outside click or Escape
    document.addEventListener('mousedown', e => {
      if (!trPopoverEl) return;
      if (e.target.closest('#tl-tr-popover') || e.target.closest('.tl-tr-chip')) return;
      closeTransitionPopover();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && trPopoverEl) closeTransitionPopover();
    });

    rulerCanvas.addEventListener('mousedown', e => {
      e.preventDefault();
      let lastT = 0;
      let pendingEv = null;
      let scrubRaf = 0;
      let baseRectLeft = innerEl.getBoundingClientRect().left;
      let baseScrollLeft = scrollEl.scrollLeft;
      const getMouseX = ev => (ev.clientX - baseRectLeft) + (scrollEl.scrollLeft - baseScrollLeft);
      const RULER_DRAG_SNAP_PX = 6;
      const flushScrub = () => {
        scrubRaf = 0;
        if (!pendingEv) return;
        const ev = pendingEv;
        pendingEv = null;
        const rawT = secFromX(getMouseX(ev));
        const snapped = snapAtPx(rawT, RULER_DRAG_SNAP_PX, '__PLAYHEAD__', ev.altKey);
        showSnap(S.state.snapLastKind ? snapped : null);
        lastT = snapped;
        window.PreviewEngine.seek(snapped, true);
      };
      const moveBarDirect = ev => {
        const x = Math.max(0, Math.min(px(S.totalDuration()), getMouseX(ev)));
        playheadEl.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
      };
      moveBarDirect(e);
      pendingEv = e;
      flushScrub();
      const onMove = ev => {
        moveBarDirect(ev);
        pendingEv = ev;
        if (!scrubRaf) scrubRaf = requestAnimationFrame(flushScrub);
      };
      const onUp = () => {
        if (scrubRaf) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; }
        if (pendingEv) flushScrub();
        showSnap(null);
        S.state.snapLastTarget = null; S.state.snapLastKind = '';
        window.PreviewEngine.seek(lastT, false); // exact frame settle on drop!
        window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
    });

    // Double-click any clip to lock playhead straight to its START (Shift+DblClick -> END!)
    innerEl.addEventListener('dblclick', e => {
      if (e.target.closest('.ruler') || e.target.closest('.marker-pin') || e.target.closest('.tl-tr-chip') || e.target.closest('.tl-kf-dia')) return;
      const cel = e.target.closest('.clip[data-clip-id]');
      if (!cel) return;
      const type = cel.dataset.clipType, id = cel.dataset.clipId;
      const rec = S.getClipRecord(type, id);
      if (!rec) return;
      const sp = S.getClipTimeSpan(type, rec);
      const dest = e.shiftKey ? sp.end : sp.start;
      S.selectSingle(type, id);
      window.PreviewEngine.seek(dest, false);
      S.showToast(`Locked to ${e.shiftKey ? 'end' : 'start'} \u00b7 ${S.fmtSmpte(dest)}`);
    });

    const tlBodyEl = scrollEl.closest('.tl-body');
    let wheelTargetY = null, wheelGlideYRaf = 0;
    const stopWheelGlide = () => {
      if (wheelGlideRaf) { cancelAnimationFrame(wheelGlideRaf); wheelGlideRaf = 0; }
      if (wheelGlideYRaf) { cancelAnimationFrame(wheelGlideYRaf); wheelGlideYRaf = 0; }
      wheelTargetX = null;
      wheelTargetY = null;
    };
    const stepWheelGlide = () => {
      wheelGlideRaf = 0;
      if (wheelTargetX === null || !scrollEl) return;
      const cur = scrollEl.scrollLeft;
      const diff = wheelTargetX - cur;
      if (Math.abs(diff) < 0.75) {
        scrollEl.scrollLeft = wheelTargetX;
        wheelTargetX = null;
        return;
      }
      scrollEl.scrollLeft = cur + diff * 0.28;
      wheelGlideRaf = requestAnimationFrame(stepWheelGlide);
    };
    const syncRulerY = () => {
      const y = tlBodyEl ? tlBodyEl.scrollTop : 0;
      const tf = y > 0 ? `translate3d(0, ${y}px, 0)` : '';
      if (rulerCanvas) rulerCanvas.style.transform = tf;
      if (markersLayer) markersLayer.style.transform = tf;
    };
    const stepWheelGlideY = () => {
      wheelGlideYRaf = 0;
      if (wheelTargetY === null || !tlBodyEl) return;
      const cur = tlBodyEl.scrollTop;
      const diff = wheelTargetY - cur;
      if (Math.abs(diff) < 0.75) {
        tlBodyEl.scrollTop = wheelTargetY;
        wheelTargetY = null;
        syncRulerY();
        return;
      }
      tlBodyEl.scrollTop = cur + diff * 0.28;
      syncRulerY();
      wheelGlideYRaf = requestAnimationFrame(stepWheelGlideY);
    };
    const glideScrollX = (raw, deltaMode) => {
      const scale = deltaMode === 1 ? 32 : (deltaMode === 2 ? Math.max(200, scrollEl.clientWidth * 0.85) : 1);
      const delta = raw * scale;
      const maxX = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      if (deltaMode !== 0 || Math.abs(delta) >= 40) {
        const base = wheelTargetX !== null ? wheelTargetX : scrollEl.scrollLeft;
        wheelTargetX = Math.max(0, Math.min(maxX, base + delta));
        if (!wheelGlideRaf) wheelGlideRaf = requestAnimationFrame(stepWheelGlide);
      } else {
        if (wheelGlideRaf) { cancelAnimationFrame(wheelGlideRaf); wheelGlideRaf = 0; }
        wheelTargetX = null;
        scrollEl.scrollLeft = Math.max(0, Math.min(maxX, scrollEl.scrollLeft + delta));
      }
    };
    const glideScrollY = (raw, deltaMode) => {
      if (!tlBodyEl) return;
      const scale = deltaMode === 1 ? 32 : (deltaMode === 2 ? Math.max(120, tlBodyEl.clientHeight * 0.85) : 1);
      const delta = raw * scale;
      const maxY = Math.max(0, tlBodyEl.scrollHeight - tlBodyEl.clientHeight);
      if (deltaMode !== 0 || Math.abs(delta) >= 40) {
        const base = wheelTargetY !== null ? wheelTargetY : tlBodyEl.scrollTop;
        wheelTargetY = Math.max(0, Math.min(maxY, base + delta));
        if (!wheelGlideYRaf) wheelGlideYRaf = requestAnimationFrame(stepWheelGlideY);
      } else {
        if (wheelGlideYRaf) { cancelAnimationFrame(wheelGlideYRaf); wheelGlideYRaf = 0; }
        wheelTargetY = null;
        tlBodyEl.scrollTop = Math.max(0, Math.min(maxY, tlBodyEl.scrollTop + delta));
        syncRulerY();
      }
    };

    if (tlBodyEl) {
      tlBodyEl.addEventListener('pointerdown', stopWheelGlide, { passive: true });
      tlBodyEl.addEventListener('scroll', syncRulerY, { passive: true });
      tlBodyEl.addEventListener('wheel', e => {
        // Smooth vertical wheel gliding on the left track-label column too
        if (scrollEl.contains(e.target) || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const maxY = tlBodyEl.scrollHeight - tlBodyEl.clientHeight;
        if (maxY > 2 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
          e.preventDefault();
          glideScrollY(e.deltaY, e.deltaMode);
        }
      }, { passive: false });
    }
    scrollEl.addEventListener('pointerdown', stopWheelGlide, { passive: true });
    scrollEl.addEventListener('scroll', () => {
      if (S.state.playing && !isProgrammaticScroll && S.state.autoFollow) {
        S.state.autoFollow = false;
        syncFollowBtn();
      }
      scheduleVoWaveRedraw();
      if (Array.isArray(S.state.project?.beat_markers) && S.state.project.beat_markers.length && !beatScrollRaf) {
        beatScrollRaf = requestAnimationFrame(() => {
          beatScrollRaf = 0;
          renderBeatMarkers();
        });
      }
    }, { passive: true });
    window.addEventListener('resize', scheduleVoWaveRedraw);

    const zoomInput = document.getElementById('tl-zoom');
    zoomInput.addEventListener('input', e => {
      stopWheelGlide();
      const viewW = scrollEl.clientWidth || 0;
      const oldPhX = px(S.state.playhead);
      const phInView = oldPhX >= scrollEl.scrollLeft && oldPhX <= scrollEl.scrollLeft + viewW;
      const anchorX = phInView ? (oldPhX - scrollEl.scrollLeft) : viewW * 0.5;
      const nextZoom = Math.max(0.5, Math.min(240, Number(e.target.value) || 14));
      S.state.zoomPxPerSec = nextZoom;
      render();
      isProgrammaticScroll = true;
      scrollEl.scrollLeft = Math.max(0, px(S.state.playhead) - anchorX);
      renderRulerSlice(false);
      renderVoWaveformSlice(false);
      requestAnimationFrame(() => { isProgrammaticScroll = false; });
    });
    scrollEl.addEventListener('wheel', e => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        stopWheelGlide();
        const rect = scrollEl.getBoundingClientRect();
        const anchorX = e.clientX - rect.left;
        const tAtCursor = (scrollEl.scrollLeft + anchorX) / Math.max(0.5, S.state.zoomPxPerSec || 14);
        const factor = e.deltaY < 0 ? 1.22 : 0.82;
        const nextZoom = Math.max(0.5, Math.min(240, Math.round(S.state.zoomPxPerSec * factor * 10) / 10));
        S.state.zoomPxPerSec = nextZoom; zoomInput.value = Math.max(1, Math.min(240, Math.round(nextZoom)));
        render();
        isProgrammaticScroll = true;
        scrollEl.scrollLeft = Math.max(0, tAtCursor * nextZoom - anchorX);
        renderRulerSlice(false);
        renderVoWaveformSlice(false);
        requestAnimationFrame(() => { isProgrammaticScroll = false; });
      } else if (e.shiftKey) {
        // Shift+wheel always glides horizontally
        e.preventDefault();
        glideScrollX(e.deltaY || e.deltaX, e.deltaMode);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // Vertical wheel glides up/down through lanes when timeline overflows vertically;
        // falls back to horizontal glide when all lanes already fit.
        const maxY = tlBodyEl ? (tlBodyEl.scrollHeight - tlBodyEl.clientHeight) : 0;
        if (maxY > 2) {
          e.preventDefault();
          glideScrollY(e.deltaY, e.deltaMode);
        } else {
          e.preventDefault();
          glideScrollX(e.deltaY, e.deltaMode);
        }
      } else if (Math.abs(e.deltaX) > 0) {
        e.preventDefault();
        glideScrollX(e.deltaX, e.deltaMode);
      }
    }, { passive: false });

    // Marquee drag-box select on empty timeline space
    const mqBox = document.getElementById('marquee-box');
    innerEl.addEventListener('mousedown', e => {
      if (e.button !== 0 || !mqBox) return;
      if (e.target.closest('.clip') || e.target.closest('.ruler') || e.target.closest('.pause-shade') || e.target.closest('.marker-pin') || e.target.closest('.tl-tr-chip') || e.target.closest('.tl-kf-dia')) return;
      const startRect = innerEl.getBoundingClientRect();
      const sx = e.clientX - startRect.left, sy = e.clientY - startRect.top;
      let dragging = false;
      const onMove = ev => {
        if (!mqBox) return;
        const baseRect = innerEl.getBoundingClientRect();
        const cx = ev.clientX - baseRect.left, cy = ev.clientY - baseRect.top;
        if (!dragging && Math.hypot(cx - sx, cy - sy) < 6) return;
        dragging = true;
        const x0 = Math.min(sx, cx), y0 = Math.min(sy, cy);
        const w = Math.abs(cx - sx), h = Math.abs(cy - sy);
        mqBox.style.cssText = `display:block;left:${x0}px;top:${y0}px;width:${w}px;height:${h}px;`;
      };
      const onUp = ev => {
        window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
        if (!dragging || !mqBox) {
          if (mqBox) mqBox.style.display = 'none';
          if (!ev.ctrlKey && !ev.metaKey && !ev.shiftKey) S.clearSelection();
          return;
        }
        const mRect = mqBox.getBoundingClientRect();
        mqBox.style.display = 'none';
        const hits = [];
        innerEl.querySelectorAll('.clip[data-clip-id]').forEach(cel => {
          const r = cel.getBoundingClientRect();
          if (r.right >= mRect.left && r.left <= mRect.right && r.bottom >= mRect.top && r.top <= mRect.bottom) {
            hits.push({ type: cel.dataset.clipType, id: cel.dataset.clipId });
          }
        });
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) S.setSelection([...(S.state.selectedItems || []), ...hits]);
        else S.setSelection(hits);
        if (hits.length) S.showToast(`Selected ${hits.length} clip${hits.length > 1 ? 's' : ''}`);
      };
      window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
    });

    // Optional Preview Axis hover-scrub hairline
    const hoverAxis = document.getElementById('hover-axis');
    let lastScrubTs = 0;
    innerEl.addEventListener('mousemove', e => {
      if (!S.state.previewAxisEnabled) { if (hoverAxis) hoverAxis.style.display = 'none'; return; }
      const x = e.clientX - innerEl.getBoundingClientRect().left;
      hoverAxis.style.left = Math.max(0, x) + 'px';
      hoverAxis.style.display = 'block';
      const now = performance.now();
      if (!S.state.playing && now - lastScrubTs > 90) {
        lastScrubTs = now;
        window.PreviewEngine.seek(secFromX(x));
      }
    });
    innerEl.addEventListener('mouseleave', () => { if (hoverAxis) hoverAxis.style.display = 'none'; });

    function updateSelectionClasses() {
      const nextKeys = new Set();
      if (S.state.selected?.id) nextKeys.add(clipKey(S.state.selected.type, S.state.selected.id));
      for (const item of (S.state.selectedItems || [])) {
        if (item?.id) nextKeys.add(clipKey(item.type, item.id));
      }
      for (const key of selectedKeySet) {
        if (!nextKeys.has(key)) clipElMap.get(key)?.classList.remove('selected');
      }
      for (const key of nextKeys) {
        if (!selectedKeySet.has(key)) clipElMap.get(key)?.classList.add('selected');
      }
      selectedKeySet = nextKeys;
    }
    // Always-visible pinned horizontal scrollbar (two-way synced with #timeline-scroll)
    const hTrack = document.getElementById('tl-hscroll-track');
    const hThumb = document.getElementById('tl-hscroll-thumb');
    const syncHScrollBar = () => {
      if (!hTrack || !hThumb || !scrollEl) return;
      const trackW = hTrack.clientWidth || 0;
      const viewW = scrollEl.clientWidth || 0;
      const totW = Math.max(scrollEl.scrollWidth || 0, innerEl?.scrollWidth || 0);
      if (trackW <= 0 || totW <= viewW + 1) {
        hThumb.style.width = `${trackW}px`;
        hThumb.style.left = '0px';
        hThumb.style.opacity = '0.28';
        return;
      }
      const thumbW = Math.max(36, Math.min(trackW, (viewW / totW) * trackW));
      const maxScroll = Math.max(1, totW - viewW);
      const maxLeft = Math.max(0, trackW - thumbW);
      const left = Math.max(0, Math.min(maxLeft, (scrollEl.scrollLeft / maxScroll) * maxLeft));
      hThumb.style.width = `${thumbW.toFixed(1)}px`;
      hThumb.style.left = `${left.toFixed(1)}px`;
      hThumb.style.opacity = '1';
    };
    scrollEl.addEventListener('scroll', syncHScrollBar, { passive: true });
    window.addEventListener('resize', syncHScrollBar);
    if (window.ResizeObserver && scrollEl) new ResizeObserver(syncHScrollBar).observe(scrollEl);
    hTrack?.addEventListener('pointerdown', e => {
      if (!scrollEl || !hThumb) return;
      const viewW = scrollEl.clientWidth || 0;
      const totW = Math.max(scrollEl.scrollWidth || 0, innerEl?.scrollWidth || 0);
      const maxScroll = Math.max(0, totW - viewW);
      if (maxScroll <= 0) return;
      const trackRect = hTrack.getBoundingClientRect();
      const thumbW = hThumb.getBoundingClientRect().width || 36;
      const maxLeft = Math.max(1, trackRect.width - thumbW);
      const startOnThumb = e.target === hThumb;
      const startX = e.clientX;
      const startScroll = scrollEl.scrollLeft;
      if (S.state.autoFollow) { S.state.autoFollow = false; syncFollowBtn?.(); }
      if (!startOnThumb) {
        const clickLeft = Math.max(0, Math.min(maxLeft, e.clientX - trackRect.left - thumbW * 0.5));
        scrollEl.scrollLeft = (clickLeft / maxLeft) * maxScroll;
        syncHScrollBar();
      }
      const baseScroll = startOnThumb ? startScroll : scrollEl.scrollLeft;
      hThumb.classList.add('dragging');
      const onMv = ev => {
        const dx = ev.clientX - startX;
        const next = Math.max(0, Math.min(maxScroll, baseScroll + (dx / maxLeft) * maxScroll));
        scrollEl.scrollLeft = next;
        syncHScrollBar();
      };
      const onUp = () => {
        hThumb.classList.remove('dragging');
        window.removeEventListener('pointermove', onMv);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMv);
      window.addEventListener('pointerup', onUp);
    });
    syncHScrollBar();

    S.subscribe(r => {
      if (r === 'playhead') { updatePlayhead(); syncHScrollBar(); }
      else if (r === 'select') updateSelectionClasses();
      else if (r !== 'meta' && r !== 'saved') { render(); syncHScrollBar(); }
    });
  }

  return { init, render, updatePlayhead, enableAutoFollow, zoomToFit, syncFollowBtn, invalidateWaveform };
})();
