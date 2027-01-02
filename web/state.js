// Canonical shared state (V3 CapCut Edition) + dynamic stackable lanes + Undo/Redo + SSE sync
window.EditorState = (() => {
  const listeners = new Set();
  const clipWaveCache = new Map();
  const state = {
    project: null,
    pieces: [],
    waveform: null,
    library: { music: [], sfx: [], memes: [] },
    projectsList: [],
    activeProjectId: '',
    playhead: 0,
    playing: false,
    shuttleRate: 1,
    snapEnabled: true,
    gridSnapSec: 0,
    magnet: true,
    linkage: true,
    autoFollow: true,
    clipboard: null,
    pauses: [],
    snapLastTarget: null,
    snapLastKind: '',
    zoomPxPerSec: 14,
    toolMode: 'select',   // 'select' (A) | 'blade' (B)
    mediaView: 'rows',    // 'rows' | 'grid'
    mediaSort: 'name',    // 'name' | 'size' | 'kind'
    selected: null,       // primary { type: 'shot'|'pip'|'insert'|'music'|'sfx'|'text'|'marker', id }
    selectedItems: [],    // multi-select array [{ type, id }, ...]
    aspectRatio: '16:9',
    safeZones: false,
    previewAxisEnabled: false,
    activeMixerTrack: 'vo',
    masterMuted: false,
    hiddenLanes: new Set(),
    lockedLanes: new Set(),
    savedAt: '',
    undoStack: [],
    redoStack: [],
    dirtyTimer: null,
  };

  function notify(reason = 'change') { for (const fn of listeners) fn(reason, state); }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  function cloneProj() { return JSON.parse(JSON.stringify(state.project)); }

  function defaultLaneFor(type) {
    if (type === 'vo') return 'vo';
    if (type === 'pip') return 'ov_cam';
    if (type === 'text') return 'ov_text';
    if (type === 'graphic') return 'ov_graphics';
    if (type === 'insert') return 'ov_clips';
    if (type === 'music') return 'aud_1';
    if (type === 'sfx') return 'aud_2';
    return 'ov_1';
  }

  function ensureClipLanes(proj) {
    if (!proj) return;
    if (!Array.isArray(proj.custom_lanes)) proj.custom_lanes = [];
    if (!Array.isArray(proj.muted_lanes)) proj.muted_lanes = [];
    if (!Array.isArray(proj.graphics)) proj.graphics = [];
    for (const c of (proj.pip_windows || [])) if (!c.lane) c.lane = defaultLaneFor('pip');
    for (const c of (proj.texts || [])) if (!c.lane) c.lane = defaultLaneFor('text');
    for (const g of proj.graphics) if (!g.lane) g.lane = 'ov_graphics';
    for (const c of (proj.inserts || [])) if (!c.lane) c.lane = defaultLaneFor('insert');
    for (const c of (proj.music_clips || [])) if (!c.lane) c.lane = defaultLaneFor('music');
    for (const c of (proj.sfx_clips || [])) if (!c.lane) c.lane = defaultLaneFor('sfx');
    if (!Array.isArray(proj.vo_clips)) {
      const voLen = Number(proj.meta?.vo_len_s) || 0;
      proj.vo_clips = voLen > 0.05
        ? [{ id: 'vo_main', lane: 'vo', tl_start: 0, in: 0, dur: round2(voLen), gain_db: 0, fade_in_s: 0, fade_out_s: 0 }]
        : [];
    } else {
      for (const c of proj.vo_clips) if (!c.lane) c.lane = 'vo';
    }
  }

  // Returns ordered list of non-empty overlay lane IDs (top to bottom) plus any user-added custom overlay lanes
  function getOverlayLanes() {
    const p = state.project;
    if (!p) return [];
    const set = new Set();
    for (const id of (p.custom_lanes || [])) if (id.startsWith('ov_')) set.add(id);
    for (const c of (p.texts || [])) set.add(c.lane || 'ov_text');
    for (const c of (p.graphics || [])) set.add(c.lane || 'ov_graphics');
    for (const c of (p.pip_windows || [])) set.add(c.lane || 'ov_cam');
    for (const s of (p.shots || [])) if (s.lane && s.lane !== 'main') set.add(s.lane);
    for (const c of (p.inserts || [])) set.add(c.lane || 'ov_clips');
    const prio = id => {
      if (id === 'ov_text') return 0;
      if (id === 'ov_graphics') return 1;
      if (id === 'ov_adj') return 2;
      if (id === 'ov_cam') return 3;
      if (id === 'ov_images') return 4;
      if (id === 'ov_clips') return 5;
      return 6;
    };
    return [...set].sort((a, b) => prio(a) - prio(b));
  }

  // Returns ordered list of non-empty audio sub-lane IDs below the main voiceover strip
  function getAudioLanes() {
    const p = state.project;
    if (!p) return [];
    const set = new Set();
    for (const id of (p.custom_lanes || [])) if (id.startsWith('aud_')) set.add(id);
    for (const c of (p.music_clips || [])) set.add(c.lane || 'aud_1');
    for (const c of (p.sfx_clips || [])) set.add(c.lane || 'aud_2');
    return [...set];
  }

  function isAudioLaneMuted(laneId) {
    const ml = state.project?.muted_lanes;
    return Array.isArray(ml) && ml.includes(laneId);
  }

  function addCustomLane(kind = 'ov') {
    const prefix = kind === 'aud' ? 'aud_' : 'ov_';
    let n = 1;
    const existing = new Set([...getOverlayLanes(), ...getAudioLanes()]);
    while (existing.has(prefix + n)) n++;
    const id = prefix + n;
    mutate(p => {
      if (!Array.isArray(p.custom_lanes)) p.custom_lanes = [];
      p.custom_lanes.push(id);
    }, 'edit');
    return id;
  }

  function pruneEmptyCustomLane(proj, laneId) {
    if (!proj?.custom_lanes) return;
    proj.custom_lanes = proj.custom_lanes.filter(id => id !== laneId || laneHasClips(proj, id));
  }

  function laneHasClips(proj, laneId) {
    return ['shots', 'pip_windows', 'texts', 'graphics', 'inserts', 'music_clips', 'sfx_clips'].some(k => (proj[k] || []).some(c => c.lane === laneId));
  }

  function pushUndo() {
    if (!state.project) return;
    state.undoStack.push(cloneProj());
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
  }

  function syncLockedLanes(proj) {
    state.lockedLanes.clear();
    const lt = proj?.locked_tracks;
    if (lt && typeof lt === 'object') {
      for (const [laneId, mode] of Object.entries(lt)) {
        if (mode === 'full') state.lockedLanes.add(laneId);
      }
    }
  }

  function pruneSelection() {
    const exists = ref => !!(ref && ref.type && ref.id && getClipRecord(ref.type, ref.id));
    state.selectedItems = (state.selectedItems || []).filter(exists);
    if (state.selected && !exists(state.selected)) {
      state.selected = state.selectedItems.length ? state.selectedItems[state.selectedItems.length - 1] : null;
    }
  }

  function mutate(mutFn, reason = 'edit', recordUndo = true) {
    if (!state.project) return;
    if (recordUndo) pushUndo();
    mutFn(state.project);
    ensureClipLanes(state.project);
    state.project.shots?.sort((a, b) => (a.at || 0) - (b.at || 0));
    state.project.pip_windows?.sort((a, b) => (a.vo_s || 0) - (b.vo_s || 0));
    state.project.inserts?.sort((a, b) => (a.vo_at || 0) - (b.vo_at || 0));
    state.project.markers?.sort((a, b) => (a.t || 0) - (b.t || 0));
    state.project.texts?.sort((a, b) => (a.start || 0) - (b.start || 0));
    state.project.graphics?.sort((a, b) => (a.start || 0) - (b.start || 0));
    state.project.music_clips?.sort((a, b) => (a.tl_start || 0) - (b.tl_start || 0));
    state.project.sfx_clips?.sort((a, b) => (a.tl_start || 0) - (b.tl_start || 0));
    state.project.vo_clips?.sort((a, b) => (a.tl_start || 0) - (b.tl_start || 0));
    scheduleSave();
    notify(reason);
  }

  function stampNow() {
    const d = new Date();
    return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  }

  let leaseTimer = null;
  function acquireDragLease() {
    fetch('/api/lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'acquire', owner: 'human', ttl_s: 3.0 }) }).catch(() => {});
    if (leaseTimer) clearInterval(leaseTimer);
    leaseTimer = setInterval(() => {
      fetch('/api/lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'acquire', owner: 'human', ttl_s: 3.0 }) }).catch(() => {});
    }, 1800);
  }
  function releaseDragLease() {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    state.snapLastTarget = null;
    state.snapLastKind = '';
    fetch('/api/lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'release' }) }).catch(() => {});
  }

  let lastSyncedSig = null;
  function projectNonMarkerSig(p) {
    if (!p) return '';
    try {
      const c = { ...p, rev: 0, updated_by: '', updated_at: '', markers: undefined };
      return JSON.stringify(c);
    } catch { return ''; }
  }

  async function saveProjectNow(allowRetry = true) {
    const targetProj = state.project;
    if (!targetProj) return true;
    try {
      const payload = {
        project: targetProj,
        base_rev: targetProj.rev,
        updated_by: 'browser',
      };
      if (targetProj.id) payload.project_id = targetProj.id;
      const res = await fetch('/api/project', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let j = {};
      try { j = await res.json(); } catch {}
      if (res.status === 409 && allowRetry && j.project && Number.isFinite(Number(j.current_rev ?? j.project.rev)) && state.project === targetProj) {
        // Only auto-rebase when the server delta is strictly markers; never silently overwrite non-marker edits!
        const srvSig = projectNonMarkerSig(j.project);
        const canAutoMerge = lastSyncedSig !== null && srvSig === lastSyncedSig;
        if (canAutoMerge) {
          const srvRev = Number(j.current_rev ?? j.project.rev);
          targetProj.rev = srvRev;
          const localIds = new Set((targetProj.markers || []).map(m => m.id));
          let added = false;
          for (const sm of (j.project.markers || [])) {
            if (sm?.id && !localIds.has(sm.id)) {
              if (!Array.isArray(targetProj.markers)) targetProj.markers = [];
              targetProj.markers.push(sm);
              added = true;
            }
          }
          if (added) {
            targetProj.markers.sort((a, b) => (a.t || 0) - (b.t || 0));
            notify('edit');
          }
          return await saveProjectNow(false);
        }
      }
      if (res.status === 409) {
        const serverRev = j.project?.rev ?? j.rev ?? 'newer';
        showToast(`Save conflict (server rev ${serverRev}) — reload or click Save`);
        notify('conflict');
        return false;
      }
      if (j.ok) {
        if (state.project === targetProj) {
          targetProj.rev = j.rev;
          lastSyncedSig = projectNonMarkerSig(targetProj);
          state.savedAt = stampNow();
          notify('saved');
        }
        return true;
      }
      if (!res.ok) showToast(`Save failed (HTTP ${res.status})`);
      return false;
    } catch (err) {
      showToast('Save failed: ' + err.message);
      return false;
    }
  }

  let inFlightSave = null;
  let pendingSaveAfter = false;
  function startSaveChain() {
    if (inFlightSave) { pendingSaveAfter = true; return inFlightSave; }
    pendingSaveAfter = false;
    inFlightSave = saveProjectNow().then(ok => {
      if (!ok) pendingSaveAfter = false;
      return ok;
    }).finally(() => {
      inFlightSave = null;
      if (pendingSaveAfter) {
        pendingSaveAfter = false;
        startSaveChain();
      }
    });
    return inFlightSave;
  }

  function scheduleSave() {
    if (state.dirtyTimer) clearTimeout(state.dirtyTimer);
    state.dirtyTimer = setTimeout(() => {
      state.dirtyTimer = null;
      startSaveChain();
    }, 180);
  }

  async function flushSave() {
    if (state.dirtyTimer) {
      clearTimeout(state.dirtyTimer);
      state.dirtyTimer = null;
      startSaveChain();
    }
    while (inFlightSave) {
      const ok = await inFlightSave;
      if (!ok) return false;
    }
    return true;
  }

  function undo() {
    if (!state.undoStack.length) return;
    state.redoStack.push(cloneProj());
    state.project = state.undoStack.pop();
    ensureClipLanes(state.project);
    syncLockedLanes(state.project);
    pruneSelection();
    scheduleSave(); notify('undo'); showToast('Undo');
  }
  function redo() {
    if (!state.redoStack.length) return;
    state.undoStack.push(cloneProj());
    state.project = state.redoStack.pop();
    ensureClipLanes(state.project);
    syncLockedLanes(state.project);
    pruneSelection();
    scheduleSave(); notify('redo'); showToast('Redo');
  }

  function totalDuration() {
    const p = state.project;
    if (!p) return 0;
    const voBase = (Number(p.meta?.vo_len_s) || 0) + (Number(p.meta?.outro_tail_s) || 0);
    let maxEnd = 0;
    let hasAnyClip = voBase > 0;
    for (const s of (p.shots || [])) {
      hasAnyClip = true;
      const st = Number(s.at) || 0;
      const en = (s.end !== undefined && s.end !== null) ? Number(s.end) : (st + (Number(s.dur) || 0));
      if (en > maxEnd) maxEnd = en;
      if (st > maxEnd) maxEnd = st;
    }
    for (const ins of (p.inserts || [])) {
      hasAnyClip = true;
      const en = (Number(ins.vo_at) || 0) + (Number(ins.dur) || 0);
      if (en > maxEnd) maxEnd = en;
    }
    for (const pw of (p.pip_windows || [])) {
      hasAnyClip = true;
      const en = Number(pw.vo_e) || 0;
      if (en > maxEnd) maxEnd = en;
    }
    for (const tx of (p.texts || [])) {
      hasAnyClip = true;
      const en = Number(tx.end) || 0;
      if (en > maxEnd) maxEnd = en;
    }
    for (const g of (p.graphics || [])) {
      hasAnyClip = true;
      const en = Number(g.end) || 0;
      if (en > maxEnd) maxEnd = en;
    }
    for (const mc of (p.music_clips || [])) {
      hasAnyClip = true;
      const en = (Number(mc.tl_start) || 0) + (Number(mc.dur) || 0);
      if (en > maxEnd) maxEnd = en;
    }
    for (const sc of (p.sfx_clips || [])) {
      hasAnyClip = true;
      const en = (Number(sc.tl_start) || 0) + (Number(sc.dur) || 0);
      if (en > maxEnd) maxEnd = en;
    }
    for (const vc of (p.vo_clips || [])) {
      hasAnyClip = true;
      const en = (Number(vc.tl_start) || 0) + (Number(vc.dur) || 0);
      if (en > maxEnd) maxEnd = en;
    }
    if (!hasAnyClip) return 0;
    return Math.max(voBase, maxEnd, 10);
  }
  function _shotEnd(shots, i) {
    const s = shots?.[i];
    if (!s) return 0;
    if (s.end !== undefined && s.end !== null) return Number(s.end);
    const lane = s.lane || 'main';
    let nextAt = Infinity;
    for (let j = 0; j < shots.length; j++) {
      if (j === i) continue;
      const other = shots[j];
      if ((other.lane || 'main') === lane && (other.at || 0) > (s.at || 0) + 0.0001) {
        if (other.at < nextAt) nextAt = other.at;
      }
    }
    return Number.isFinite(nextAt) ? nextAt : totalDuration();
  }
  function voToRaw(voTime) {
    const pcs = state.pieces || [];
    for (let i = 0; i < pcs.length; i++) {
      const [rs, , os, oe] = pcs[i];
      const isLast = i === pcs.length - 1;
      if (voTime >= os && (isLast ? voTime <= oe : voTime < oe)) return rs + (voTime - os);
    }
    return pcs.length ? pcs[0][0] : 0;
  }
  function getShotBoundaries() {
    if (!state.project) return [];
    const b = new Set([0, round2(totalDuration())]);
    const shots = state.project.shots || [];
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      b.add(round2(s.at));
      const end = _shotEnd(shots, i);
      if (Number.isFinite(end)) b.add(round2(end));
    }
    for (const ins of (state.project.inserts || [])) {
      b.add(round2(ins.vo_at));
      if (ins.dur) b.add(round2(ins.vo_at + ins.dur));
    }
    return [...b].sort((a, b) => a - b);
  }
  function getCutPoints() {
    const p = state.project;
    if (!p) return [0];
    const pts = new Set([0, round2(totalDuration())]);
    for (const s of (p.shots || [])) {
      pts.add(round2(s.at));
      if (s.end !== undefined && s.end !== null) pts.add(round2(s.end));
    }
    for (const ins of (p.inserts || [])) if (!state.lockedLanes.has(ins.lane || 'ov_clips')) {
      pts.add(round2(ins.vo_at));
      if (ins.dur) pts.add(round2(ins.vo_at + ins.dur));
    }
    for (const pw of (p.pip_windows || [])) if (!state.lockedLanes.has(pw.lane || 'ov_cam')) { pts.add(round2(pw.vo_s)); pts.add(round2(pw.vo_e)); }
    for (const tx of (p.texts || [])) if (!state.lockedLanes.has(tx.lane || 'ov_text')) { pts.add(round2(tx.start)); pts.add(round2(tx.end)); }
    for (const g of (p.graphics || [])) if (!state.lockedLanes.has(g.lane || 'ov_graphics')) { pts.add(round2(g.start)); pts.add(round2(g.end)); }
    for (const mc of (p.music_clips || [])) if (!state.lockedLanes.has(mc.lane || 'aud_1')) { pts.add(round2(mc.tl_start)); pts.add(round2(mc.tl_start + mc.dur)); }
    for (const sc of (p.sfx_clips || [])) if (!state.lockedLanes.has(sc.lane || 'aud_2')) { pts.add(round2(sc.tl_start)); pts.add(round2(sc.tl_start + sc.dur)); }
    for (const vc of (p.vo_clips || [])) if (!state.lockedLanes.has(vc.lane || 'vo')) { pts.add(round2(vc.tl_start)); pts.add(round2(vc.tl_start + vc.dur)); }
    return [...pts].sort((a, b) => a - b);
  }
  function getSnapTargets(excludeId = null) {
    const p = state.project;
    if (!p) return [];
    const out = [];
    if (excludeId !== '__PLAYHEAD__') out.push({ t: round2(state.playhead), prio: 5, kind: 'playhead' });
    out.push({ t: 0, prio: 4, kind: 'clip' }, { t: round2(totalDuration()), prio: 4, kind: 'clip' });
    for (const s of (p.shots || [])) if (s.id !== excludeId) {
      out.push({ t: round2(s.at), prio: 4, kind: 'clip' });
      if (s.end !== undefined && s.end !== null) out.push({ t: round2(s.end), prio: 4, kind: 'clip' });
    }
    for (const ins of (p.inserts || [])) if (ins.id !== excludeId) {
      out.push({ t: round2(ins.vo_at), prio: 4, kind: 'clip' });
      if (ins.dur) out.push({ t: round2(ins.vo_at + ins.dur), prio: 4, kind: 'clip' });
    }
    for (const pw of (p.pip_windows || [])) if (pw.id !== excludeId) { out.push({ t: round2(pw.vo_s), prio: 4, kind: 'clip' }, { t: round2(pw.vo_e), prio: 4, kind: 'clip' }); }
    for (const tx of (p.texts || [])) if (tx.id !== excludeId) { out.push({ t: round2(tx.start), prio: 4, kind: 'clip' }, { t: round2(tx.end), prio: 4, kind: 'clip' }); }
    for (const g of (p.graphics || [])) if (g.id !== excludeId && !state.lockedLanes.has(g.lane || 'ov_graphics')) { out.push({ t: round2(g.start), prio: 4, kind: 'clip' }, { t: round2(g.end), prio: 4, kind: 'clip' }); }
    for (const mc of (p.music_clips || [])) if (mc.id !== excludeId) { out.push({ t: round2(mc.tl_start), prio: 4, kind: 'clip' }, { t: round2(mc.tl_start + mc.dur), prio: 4, kind: 'clip' }); }
    for (const sc of (p.sfx_clips || [])) if (sc.id !== excludeId) { out.push({ t: round2(sc.tl_start), prio: 4, kind: 'clip' }, { t: round2(sc.tl_start + sc.dur), prio: 4, kind: 'clip' }); }
    for (const vc of (p.vo_clips || [])) if (vc.id !== excludeId) { out.push({ t: round2(vc.tl_start), prio: 4, kind: 'clip' }, { t: round2(vc.tl_start + vc.dur), prio: 4, kind: 'clip' }); }
    for (const mk of (p.markers || [])) out.push({ t: round2(mk.t), prio: 3, kind: 'marker' });
    if (Array.isArray(p.beat_markers)) {
      for (const bm of p.beat_markers) {
        const bt = typeof bm === 'number' ? bm : Number(bm?.t ?? bm?.time);
        if (Number.isFinite(bt)) out.push({ t: round2(bt), prio: 2, kind: 'beat' });
      }
    }
    return out;
  }
  function snapTime(t, threshPx = 8, excludeId = null, bypass = false) {
    if (bypass) { state.snapLastTarget = null; state.snapLastKind = ''; return round2(t); }
    const hystPx = 11;
    if (state.snapEnabled) {
      // Hysteresis: stay locked to previous snap target until dragged >11px away
      if (state.snapLastTarget !== null && Math.abs(t - state.snapLastTarget) <= (hystPx / state.zoomPxPerSec)) {
        return state.snapLastTarget;
      }
      const threshSec = threshPx / state.zoomPxPerSec;
      let best = null;
      for (const cand of getSnapTargets(excludeId)) {
        const d = Math.abs(cand.t - t);
        if (d <= threshSec) {
          if (!best || cand.prio > best.prio || (cand.prio === best.prio && d < best.d)) {
            best = { ...cand, d };
          }
        }
      }
      if (best) {
        state.snapLastTarget = best.t;
        state.snapLastKind = best.kind;
        return best.t;
      }
    }
    if (state.gridSnapSec > 0) {
      const g = round2(Math.round(t / state.gridSnapSec) * state.gridSnapSec);
      state.snapLastTarget = g;
      state.snapLastKind = 'grid';
      return g;
    }
    state.snapLastTarget = null;
    state.snapLastKind = '';
    return round2(t);
  }
  function shotAt(t) {
    const shots = state.project?.shots || [];
    if (!shots.length) return null;
    // Check overlay shot lanes top-to-bottom first (ov_images, ov_clips, etc.)
    const ovLanes = getOverlayLanes();
    for (const laneId of ovLanes) {
      if (state.hiddenLanes.has(laneId)) continue;
      for (let i = shots.length - 1; i >= 0; i--) {
        const s = shots[i];
        if (s.lane !== laneId || s.disabled || s.kind === 'adjustment') continue;
        const end = _shotEnd(shots, i);
        if (t >= s.at - 0.001 && t < end) {
          return { shot: s, index: i, start: s.at, end };
        }
      }
    }
    // Fall back to main lane (V1 base track) — do NOT stretch across explicit gaps or before first shot
    if (state.hiddenLanes.has('main')) return null;
    for (let i = shots.length - 1; i >= 0; i--) {
      const s = shots[i];
      if ((s.lane && s.lane !== 'main') || s.kind === 'adjustment') continue;
      const end = _shotEnd(shots, i);
      if (t >= s.at - 0.001 && t < end) {
        return { shot: s, index: i, start: s.at, end };
      }
    }
    return null;
  }
  // Returns the highest visible non-disabled shot strictly BELOW topShot's lane at time t (for compositing over video backgrounds)
  function shotUnderAt(t, topShot) {
    if (!topShot) return null;
    const shots = state.project?.shots || [];
    if (!shots.length) return null;
    const stack = [...getOverlayLanes(), 'main'];
    const topLane = topShot.lane || 'main';
    const startIdx = stack.indexOf(topLane);
    if (startIdx < 0) return null;
    for (let li = startIdx + 1; li < stack.length; li++) {
      const laneId = stack[li];
      if (state.hiddenLanes.has(laneId)) continue;
      for (let i = shots.length - 1; i >= 0; i--) {
        const s = shots[i];
        if (s.id === topShot.id || s.disabled || s.kind === 'adjustment') continue;
        const sl = s.lane || 'main';
        if (sl !== laneId) continue;
        const end = _shotEnd(shots, i);
        if (t >= s.at - 0.001 && t < end) {
          return { shot: s, index: i, start: s.at, end };
        }
      }
    }
    return null;
  }
  function pipAt(t) {
    return state.project?.pip_windows?.find(p => !p.disabled && !state.hiddenLanes.has(p.lane || 'ov_cam') && t >= p.vo_s && t < p.vo_e) || null;
  }
  function isVoCutAt(t) { return !!state.project?.transcript?.some(tr => tr.cut && t >= tr.start && t < tr.end); }
  function evalTrackEnvDb(tid, t) {
    const kfs = [...(state.project?.mixer?.tracks?.[tid]?.keyframes || [])].sort((a, b) => a.t - b.t);
    if (!kfs.length) return 0;
    if (t <= kfs[0].t) return kfs[0].gain_db;
    if (t >= kfs[kfs.length - 1].t) return kfs[kfs.length - 1].gain_db;
    for (let i = 0; i < kfs.length - 1; i++) {
      if (t >= kfs[i].t && t <= kfs[i + 1].t) {
        return kfs[i].gain_db + ((t - kfs[i].t) / Math.max(1e-5, kfs[i + 1].t - kfs[i].t)) * (kfs[i + 1].gain_db - kfs[i].gain_db);
      }
    }
    return 0;
  }
  function round2(n) { return Math.round(n * 100) / 100; }
  function fmtTime(sec) {
    sec = Math.max(0, sec || 0);
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60), cs = Math.floor((sec - Math.floor(sec)) * 100);
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(cs).padStart(2,'0')}`;
  }
  function fmtTcShort(sec) {
    sec = Math.max(0, sec || 0);
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  }
  function dbToLin(db) { return Math.pow(10, db / 20); }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg; el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2200);
  }

  function getCachedClipDuration(src) {
    if (!src) return 0;
    for (const [k, v] of clipWaveCache.entries()) {
      if (k.startsWith(`${src}|`) && Number(v?.duration) > 0) return Number(v.duration);
    }
    return 0;
  }

  async function fetchClipWave(src, bins = 140) {
    const key = `${src}|${bins}`;
    if (clipWaveCache.has(key)) return clipWaveCache.get(key);
    try {
      const r = await fetch(`/api/clip_wave?src=${encodeURIComponent(src)}&bins=${bins}`);
      const j = await r.json();
      clipWaveCache.set(key, j);
      return j;
    } catch { return { duration: 0, peaks: [] }; }
  }

  async function loadProject(fromSse = false) {
    const res = await fetch('/api/project');
    const data = await res.json();
    const prevId = state.activeProjectId || state.project?.id || '';
    const nextId = data.project?.id || '';
    const isSwitch = !fromSse && prevId !== nextId || (prevId && nextId && prevId !== nextId);
    if (isSwitch) {
      state.undoStack = [];
      state.redoStack = [];
      clipWaveCache.clear();
      state.selected = null;
      state.selectedItems = [];
      state.snapLastTarget = null;
      state.snapLastKind = '';
    }
    state.project = data.project;
    ensureClipLanes(state.project);
    syncLockedLanes(state.project);
    if (!isSwitch) pruneSelection();
    state.pieces = data.pieces || [];
    state.activeProjectId = nextId;
    state.savedAt = stampNow();
    if (!fromSse || isSwitch) {
      try { state.waveform = await (await fetch('/api/waveform')).json(); } catch {}
    }
    notify(fromSse && !isSwitch ? 'external_reload' : 'loaded');
  }

  async function loadMetaLists() {
    try {
      const [pj, lb] = await Promise.all([
        fetch('/api/projects').then(r => r.json()),
        fetch('/api/library').then(r => r.json()),
      ]);
      state.projectsList = pj.projects || [];
      state.activeProjectId = pj.active || state.activeProjectId;
      state.library = lb || { music: [], sfx: [], memes: [] };
      notify('meta');
    } catch {}
  }

  const ARR_KEYS = { shot: 'shots', pip: 'pip_windows', insert: 'inserts', vo: 'vo_clips', music: 'music_clips', sfx: 'sfx_clips', text: 'texts', graphic: 'graphics', marker: 'markers' };

  function voClipAt(t) {
    const arr = state.project?.vo_clips;
    if (!Array.isArray(arr) || !arr.length) return null;
    for (const c of arr) {
      if (c.disabled) continue;
      const st = Number(c.tl_start || 0), dur = Number(c.dur || 0);
      if (t >= st && t < st + dur) return c;
    }
    return null;
  }

  function getClipRecord(type, id) {
    const k = ARR_KEYS[type];
    if (!k || !state.project) return null;
    return (state.project[k] || []).find(x => x.id === id) || null;
  }

  function getClipTimeSpan(type, item) {
    if (!item || !state.project) return { start: 0, end: 0 };
    if (type === 'shot') {
      const shots = state.project.shots || [];
      const idx = shots.findIndex(x => x.id === item.id);
      const end = (item.end !== undefined && item.end !== null)
        ? Number(item.end)
        : (idx >= 0 ? _shotEnd(shots, idx) : totalDuration());
      return { start: round2(item.at || 0), end: round2(end) };
    }
    if (type === 'pip') return { start: round2(item.vo_s || 0), end: round2(item.vo_e || 0) };
    if (type === 'insert') return { start: round2(item.vo_at || 0), end: round2((item.vo_at || 0) + (item.dur || 0)) };
    if (type === 'text') return { start: round2(item.start || 0), end: round2(item.end || 0) };
    if (type === 'graphic') return { start: round2(Number(item.start || 0)), end: round2(Number(item.end || 0)) };
    if (type === 'vo' || type === 'music' || type === 'sfx') return { start: round2(item.tl_start || 0), end: round2((item.tl_start || 0) + (item.dur || 0)) };
    if (type === 'marker') return { start: round2(item.t || 0), end: round2(item.t || 0) };
    return { start: 0, end: 0 };
  }

  function _cleanBaseName(val) {
    return String(val || '').split(/[\\/]/).pop().replace(/^\d+[a-z]?_\d+m\d+s_/, '').replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  }

  function getClipLabel(type, item) {
    if (!item) return type;
    if (type === 'vo') return item.note || 'Voiceover';
    if (type === 'text') return (item.text || 'Text').slice(0, 28);
    if (type === 'graphic') return (item.text || item.preset || item.name || item.preset_id || 'Graphic').slice(0, 28);
    if (type === 'shot' && item.kind === 'adjustment') return item.name || 'Adjustment Layer';
    if (type === 'pip') {
      const dur = Math.max(0, (item.vo_e || 0) - (item.vo_s || 0));
      const base = item.src ? _cleanBaseName(item.src) : 'Overlay Clip';
      return `${base || 'Overlay Clip'} (${dur.toFixed(0)}s)`;
    }
    if (type === 'shot' && item.kind === 'cam') {
      const rawCam = state.project?.meta?.raw_cam;
      const base = rawCam ? _cleanBaseName(rawCam) : '';
      return base || 'Overlay Clip';
    }
    const raw = item.src || item.id || type;
    return _cleanBaseName(raw) || type;
  }

  function isSelected(type, id) {
    if (state.selectedItems.length) return state.selectedItems.some(x => x.type === type && x.id === id);
    return !!(state.selected && state.selected.type === type && state.selected.id === id);
  }

  function setSelection(items, primary = null) {
    const uniq = [];
    const seen = new Set();
    for (const it of (items || [])) {
      if (!it?.type || !it?.id) continue;
      const key = `${it.type}:${it.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push({ type: it.type, id: it.id });
    }
    state.selectedItems = uniq;
    state.selected = primary || (uniq.length ? uniq[uniq.length - 1] : null);
    notify('select');
  }

  function selectSingle(type, id) {
    setSelection([{ type, id }], { type, id });
  }

  function toggleSelection(type, id) {
    const cur = state.selectedItems.length ? [...state.selectedItems] : (state.selected ? [state.selected] : []);
    const idx = cur.findIndex(x => x.type === type && x.id === id);
    if (idx >= 0) cur.splice(idx, 1);
    else cur.push({ type, id });
    setSelection(cur, cur.length ? cur[cur.length - 1] : null);
  }

  function clearSelection() {
    state.selectedItems = [];
    state.selected = null;
    notify('select');
  }

  function buildTargetsFromSelection() {
    const list = state.selectedItems.length ? state.selectedItems : (state.selected && state.selected.type !== 'marker' ? [state.selected] : []);
    return list.map(ref => {
      const it = getClipRecord(ref.type, ref.id);
      if (!it) return null;
      const sp = getClipTimeSpan(ref.type, it);
      return { type: ref.type, id: ref.id, start: sp.start, end: sp.end, label: getClipLabel(ref.type, it) };
    }).filter(Boolean);
  }

  function isClipTargetedByNote(type, id) {
    return (state.project?.markers || []).some(mk => !mk.resolved && (mk.targets || []).some(tg => tg.type === type && tg.id === id));
  }

  function getUsedMediaSrcs() {
    const used = new Set();
    const p = state.project;
    if (!p) return used;
    for (const s of (p.shots || [])) if (s.src) used.add(s.src);
    for (const s of (p.inserts || [])) if (s.src) used.add(s.src);
    for (const s of (p.music_clips || [])) if (s.src) used.add(s.src);
    for (const s of (p.sfx_clips || [])) if (s.src) used.add(s.src);
    return used;
  }

  function getGroupForClip(type, id) {
    return (state.project?.compound_groups || []).find(g => (g.members || []).some(m => m.type === type && m.id === id)) || null;
  }

  function formatAiContext(targets, noteText = '') {
    const lines = [`CoCut Project: ${state.project?.meta?.title || state.project?.id || 'Untitled'}`];
    if (noteText) lines.push(`Note: ${noteText}`);
    lines.push(`Clips (${targets.length}):`);
    for (const tg of targets) {
      lines.push(`- [${tg.type}] ${tg.id} | ${fmtTime(tg.start)}–${fmtTime(tg.end)} | ${tg.label}`);
    }
    return lines.join('\n');
  }

  function fmtSmpte(sec, fpsOverride) {
    const fps = Math.max(1, Math.round(fpsOverride || state.project?.meta?.fps || 60));
    const totalFrames = Math.max(0, Math.round((sec || 0) * fps));
    const ff = totalFrames % fps;
    const totalSec = Math.floor(totalFrames / fps);
    const ss = totalSec % 60;
    const mm = Math.floor(totalSec / 60) % 60;
    const hh = Math.floor(totalSec / 3600);
    return `${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')}:${String(ss).padStart(2,'0')}:${String(ff).padStart(2,'0')}`;
  }

  function getTrackLockState(laneId) {
    if (state.project?.locked_tracks?.[laneId]) return state.project.locked_tracks[laneId];
    return state.lockedLanes.has(laneId) ? 'full' : 'none';
  }

  function cycleTrackLock(laneId) {
    const cur = getTrackLockState(laneId);
    const next = cur === 'none' ? 'ai' : (cur === 'ai' ? 'full' : 'none');
    mutate(p => {
      if (!p.locked_tracks) p.locked_tracks = {};
      if (next === 'none') delete p.locked_tracks[laneId];
      else p.locked_tracks[laneId] = next;
    }, 'edit', false);
    if (next === 'full') state.lockedLanes.add(laneId);
    else state.lockedLanes.delete(laneId);
    const msg = next === 'ai' ? 'AI-Locked (you can edit, AI read-only)' : (next === 'full' ? 'Fully locked' : 'Unlocked');
    showToast(`${laneId.toUpperCase()}: ${msg}`);
    return next;
  }

  const FILTER_PRESETS = {
    none:        { label: 'None',        adjust: { brightness: 0, contrast: 0, saturation: 0, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    cinema:      { label: 'Cinema',      adjust: { brightness: -4, contrast: 20, saturation: -12, exposure: 4, temp: -8, tint: 4, hue: 0, sharpen: 12, vignette: 24, blur: 0, sepia: 6, grayscale: 0 } },
    crisp:       { label: 'Crisp',       adjust: { brightness: 4, contrast: 18, saturation: 14, exposure: 5, temp: 0, tint: 0, hue: 0, sharpen: 30, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    warm:        { label: 'Warm',        adjust: { brightness: 4, contrast: 8, saturation: 12, exposure: 6, temp: 28, tint: 4, hue: 0, sharpen: 0, vignette: 8, blur: 0, sepia: 10, grayscale: 0 } },
    cool:        { label: 'Cool',        adjust: { brightness: 2, contrast: 10, saturation: -4, exposure: 0, temp: -28, tint: -4, hue: 0, sharpen: 6, vignette: 6, blur: 0, sepia: 0, grayscale: 0 } },
    vintage:     { label: 'Vintage',     adjust: { brightness: -2, contrast: -6, saturation: -25, exposure: 4, temp: 18, tint: 8, hue: 0, sharpen: 0, vignette: 28, blur: 0, sepia: 38, grayscale: 0 } },
    bw:          { label: 'B&W',         adjust: { brightness: 2, contrast: 22, saturation: -100, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 10, vignette: 18, blur: 0, sepia: 0, grayscale: 100 } },
    moody:       { label: 'Moody',       adjust: { brightness: -12, contrast: 24, saturation: -22, exposure: -8, temp: -10, tint: 0, hue: 0, sharpen: 8, vignette: 35, blur: 0, sepia: 8, grayscale: 0 } },
    vivid:       { label: 'Vivid',       adjust: { brightness: 4, contrast: 14, saturation: 35, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    golden:      { label: 'Golden',      adjust: { brightness: 2, contrast: 10, saturation: 18, exposure: 4, temp: 55, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 15, grayscale: 0 } },
    sunset:      { label: 'Sunset',      adjust: { brightness: 0, contrast: 12, saturation: 25, exposure: 0, temp: 65, tint: 12, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    cold:        { label: 'Cold',        adjust: { brightness: 3, contrast: 0, saturation: -15, exposure: 0, temp: -60, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    ice:         { label: 'Ice',         adjust: { brightness: 6, contrast: 10, saturation: -22, exposure: 0, temp: -65, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    noir:        { label: 'Noir',        adjust: { brightness: -8, contrast: 42, saturation: -100, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 55, blur: 0, sepia: 0, grayscale: 100 } },
    retro:       { label: 'Retro',       adjust: { brightness: 0, contrast: 8, saturation: -18, exposure: 0, temp: 22, tint: 0, hue: 0, sharpen: 0, vignette: 30, blur: 0, sepia: 28, grayscale: 0 } },
    sepia:       { label: 'Sepia',       adjust: { brightness: 0, contrast: 0, saturation: 0, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 80, grayscale: 0 } },
    teal_orange: { label: 'Teal/Orange', adjust: { brightness: 0, contrast: 22, saturation: 15, exposure: 0, temp: 0, tint: 0, hue: -8, sharpen: 0, vignette: 30, blur: 0, sepia: 12, grayscale: 0 } },
    fade:        { label: 'Fade',        adjust: { brightness: 8, contrast: -22, saturation: -18, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    dramatic:    { label: 'Dramatic',    adjust: { brightness: -6, contrast: 36, saturation: -15, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 45, blur: 0, sepia: 0, grayscale: 0 } },
    cyber:       { label: 'Cyber',       adjust: { brightness: 0, contrast: 24, saturation: 45, exposure: 0, temp: 0, tint: 35, hue: -18, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    neon:        { label: 'Neon',        adjust: { brightness: 5, contrast: 28, saturation: 55, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    pastel:      { label: 'Pastel',      adjust: { brightness: 12, contrast: -12, saturation: -20, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    soft:        { label: 'Soft',        adjust: { brightness: 8, contrast: -10, saturation: -10, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 0, blur: 0, sepia: 0, grayscale: 0 } },
    film:        { label: 'Film',        adjust: { brightness: 0, contrast: 12, saturation: -12, exposure: 0, temp: 0, tint: 0, hue: 0, sharpen: 0, vignette: 28, blur: 0, sepia: 12, grayscale: 0 } },
  };

  const EFFECT_PRESETS = {
    none:       { label: 'None',       css: '' },
    shake:      { label: 'Shake',      css: '' },
    flash:      { label: 'Flash',      css: 'brightness(1.16)' },
    vignette:   { label: 'Vignette',   css: 'contrast(1.06)' },
    grain:      { label: 'Grain',      css: 'contrast(1.04) saturate(0.95)' },
    film_grain: { label: 'Film Grain', css: 'contrast(1.04) saturate(0.95)' },
    glitch:     { label: 'Glitch',     css: 'contrast(1.16) saturate(1.25)' },
    bloom:      { label: 'Bloom',      css: 'brightness(1.10) contrast(0.95) saturate(1.10)' },
    glow:       { label: 'Glow',       css: 'brightness(1.08) contrast(0.96) saturate(1.12)' },
    chromatic:  { label: 'Chromatic',  css: 'contrast(1.06) saturate(1.15)' },
    rgb_split:  { label: 'RGB Split',  css: 'contrast(1.08) saturate(1.20)' },
    vhs:        { label: 'VHS',        css: 'contrast(1.08) saturate(1.22) hue-rotate(-6deg)' },
  };

  const TRANSITION_PRESETS = {
    none:        { label: 'None',        dur: 0 },
    crossfade:   { label: 'Crossfade',   dur: 0.36 },
    dip_black:   { label: 'Dip Black',   dur: 0.56 },
    wipe_left:   { label: 'Wipe Left',   dur: 0.42 },
    wipe_right:  { label: 'Wipe Right',  dur: 0.42 },
    slide_left:  { label: 'Slide Left',  dur: 0.42 },
    slide_right: { label: 'Slide Right', dur: 0.42 },
    zoom:        { label: 'Zoom',        dur: 0.40 },
    zoom_cut:    { label: 'Zoom Cut',    dur: 0.28 },
    flash_white: { label: 'Flash White', dur: 0.24 },
  };

  const ANIM_PRESETS = {
    none:        { label: 'None',        dur: 0 },
    fade:        { label: 'Fade',        dur: 0.35 },
    zoom_in:     { label: 'Zoom In',     dur: 0.35 },
    zoom_out:    { label: 'Zoom Out',    dur: 0.35 },
    slide_left:  { label: 'Slide Left',  dur: 0.32 },
    slide_right: { label: 'Slide Right', dur: 0.32 },
    slide_up:    { label: 'Slide Up',    dur: 0.32 },
    slide_down:  { label: 'Slide Down',  dur: 0.32 },
    pop:         { label: 'Pop',         dur: 0.28 },
    bounce:      { label: 'Bounce',      dur: 0.42 },
  };

  const TRANSFORM_PROPS = ['scale_x', 'scale_y', 'pos_x', 'pos_y', 'rotate_deg', 'opacity'];

  const KF_EASINGS = {
    linear:   { label: 'Linear' },
    ease:     { label: 'Ease' },
    ease_in:  { label: 'In' },
    ease_out: { label: 'Out' },
    smooth:   { label: 'Smooth' },
    hold:     { label: 'Hold' },
    custom:   { label: 'Custom' },
  };

  // OpenCut cubic-bezier presets (matches opencut-classic graph-editor/easing-presets.ts)
  const BEZIER_PRESETS = [
    { id: 'smooth',      label: 'Smooth',   value: [0.25, 0.1, 0.25, 1] },
    { id: 'ease-out',    label: 'Ease out', value: [0, 0, 0.2, 1] },
    { id: 'ease-in',     label: 'Ease in',  value: [0.8, 0, 1, 1] },
    { id: 'ease-in-out', label: 'In out',   value: [0.4, 0, 0.2, 1] },
    { id: 'pop',         label: 'Pop',      value: [0.175, 0.885, 0.32, 1.275] },
    { id: 'linear',      label: 'Linear',   value: [0, 0, 1, 1] },
  ];

  function _bezierCoord(t, p1, p2) {
    const mt = 1 - t;
    return 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t;
  }

  function _bezierDeriv(t, p1, p2) {
    const mt = 1 - t;
    return 3 * mt * mt * p1 + 6 * mt * t * (p2 - p1) + 3 * t * t * (1 - p2);
  }

  function solveCubicBezier(u, x1, y1, x2, y2) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    let t = u;
    for (let i = 0; i < 6; i++) {
      const err = _bezierCoord(t, x1, x2) - u;
      if (Math.abs(err) < 1e-4) return _bezierCoord(t, y1, y2);
      const d = _bezierDeriv(t, x1, x2);
      if (Math.abs(d) < 1e-5) break;
      t = Math.max(0, Math.min(1, t - err / d));
    }
    let lo = 0, hi = 1;
    t = u;
    for (let i = 0; i < 12; i++) {
      const err = _bezierCoord(t, x1, x2) - u;
      if (Math.abs(err) < 1e-4) break;
      if (err < 0) lo = t; else hi = t;
      t = 0.5 * (lo + hi);
    }
    return _bezierCoord(t, y1, y2);
  }

  function applyKfEase(u, ease = 'ease', bezier = null) {
    const t = Math.max(0, Math.min(1, Number(u) || 0));
    if ((ease === 'custom' || !ease) && Array.isArray(bezier) && bezier.length === 4) {
      return solveCubicBezier(t, bezier[0], bezier[1], bezier[2], bezier[3]);
    }
    switch (String(ease || 'ease').toLowerCase()) {
      case 'linear':   return t;
      case 'ease_in':  return t * t * t;
      case 'ease_out': return 1 - Math.pow(1 - t, 3);
      case 'smooth':   return t * t * t * (t * (t * 6 - 15) + 10); // smootherstep
      case 'hold':     return t >= 1 ? 1 : 0;
      case 'custom':   return Array.isArray(bezier) && bezier.length === 4
        ? solveCubicBezier(t, bezier[0], bezier[1], bezier[2], bezier[3])
        : (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
      case 'ease':
      default:         return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    }
  }

  function evalFadeGain(u, curve = 'smooth') {
    const t = Math.max(0, Math.min(1, Number(u) || 0));
    switch (String(curve || 'smooth').toLowerCase()) {
      case 'linear':   return t;
      case 'ease_in':  return t * t;
      case 'ease_out': return 1 - (1 - t) * (1 - t);
      case 'smooth':
      default:         return 0.5 - 0.5 * Math.cos(Math.PI * t); // smooth S-curve
    }
  }

  function _kfVal(kf) {
    return Number(kf?.v ?? kf?.val ?? kf?.value ?? 0);
  }

  function _evalKfTrack(kfs, t, fallback, defaultEase = 'ease', defaultBezier = null) {
    if (!Array.isArray(kfs) || !kfs.length) return fallback;
    const sorted = [...kfs].sort((a, b) => a.t - b.t);
    if (t <= sorted[0].t) return _kfVal(sorted[0]);
    if (t >= sorted[sorted.length - 1].t) return _kfVal(sorted[sorted.length - 1]);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      if (t >= a.t && t <= b.t) {
        const rawFrac = (t - a.t) / Math.max(1e-5, b.t - a.t);
        const eased = applyKfEase(rawFrac, a.ease || defaultEase, a.bezier || defaultBezier);
        return _kfVal(a) + eased * (_kfVal(b) - _kfVal(a));
      }
    }
    return fallback;
  }

  function evalClipProps(clip, localT = 0, dur = 0) {
    if (!clip) return { scale_x: 1, scale_y: 1, pos_x: 0, pos_y: 0, rotate_deg: 0, opacity: 1 };
    const t = dur > 0 ? Math.max(0, Math.min(dur, localT || 0)) : Math.max(0, localT || 0);
    const baseScale = clip.zoom !== undefined && clip.zoom !== null ? Number(clip.zoom) : 1;
    const statics = {
      scale_x: clip.scale_x !== undefined ? Number(clip.scale_x) : baseScale,
      scale_y: clip.scale_y !== undefined ? Number(clip.scale_y) : baseScale,
      pos_x: clip.pos_x !== undefined ? Number(clip.pos_x) : Number(clip.pan_x || 0),
      pos_y: clip.pos_y !== undefined ? Number(clip.pos_y) : Number(clip.pan_y || 0),
      rotate_deg: clip.rotate_deg !== undefined ? Number(clip.rotate_deg) : 0,
      opacity: clip.opacity !== undefined ? Number(clip.opacity) : 1,
    };
    const kfMap = clip.keyframes && typeof clip.keyframes === 'object' && !Array.isArray(clip.keyframes)
      ? clip.keyframes
      : null;
    if (!kfMap) return statics;
    const defEase = clip.kf_ease || 'ease';
    const defBez = Array.isArray(clip.kf_bezier) && clip.kf_bezier.length === 4 ? clip.kf_bezier : null;
    return {
      scale_x: _evalKfTrack(kfMap.scale_x, t, statics.scale_x, defEase, defBez),
      scale_y: _evalKfTrack(kfMap.scale_y, t, statics.scale_y, defEase, defBez),
      pos_x: _evalKfTrack(kfMap.pos_x, t, statics.pos_x, defEase, defBez),
      pos_y: _evalKfTrack(kfMap.pos_y, t, statics.pos_y, defEase, defBez),
      rotate_deg: _evalKfTrack(kfMap.rotate_deg, t, statics.rotate_deg, defEase, defBez),
      opacity: _evalKfTrack(kfMap.opacity, t, statics.opacity, defEase, defBez),
    };
  }

  function toggleClipKeyframe(clipId, type, prop, localT, value) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId || !prop) return null;
    const t = round2(Math.max(0, localT || 0));
    const tol = 0.08;
    let action = null;
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip) return;
      if (!clip.keyframes || typeof clip.keyframes !== 'object' || Array.isArray(clip.keyframes)) {
        clip.keyframes = {};
      }
      if (!Array.isArray(clip.keyframes[prop])) clip.keyframes[prop] = [];
      const list = clip.keyframes[prop];
      const idx = list.findIndex(kf => Math.abs(kf.t - t) <= tol);
      if (idx >= 0) {
        const curV = _kfVal(list[idx]);
        if (value === undefined || Math.abs(curV - Number(value)) <= 0.001) {
          list.splice(idx, 1);
          if (!list.length) delete clip.keyframes[prop];
          if (!Object.keys(clip.keyframes).length) delete clip.keyframes;
          action = 'removed';
        } else {
          list[idx] = { t, v: round2(Number(value)) };
          list.sort((a, b) => a.t - b.t);
          action = 'updated';
        }
      } else {
        const v = value !== undefined ? round2(Number(value)) : round2(evalClipProps(clip, t)[prop] ?? 0);
        list.push({ t, v });
        list.sort((a, b) => a.t - b.t);
        action = 'added';
      }
    }, 'edit');
    if (action) showToast(`${prop.replace('_', ' ')} keyframe ${action} @ ${t.toFixed(2)}s`);
    return action;
  }

  function jumpClipKeyframe(clipId, type, prop, dir = 1) {
    const clip = getClipRecord(type, clipId);
    if (!clip || !clip.keyframes || typeof clip.keyframes !== 'object' || Array.isArray(clip.keyframes)) return false;
    const span = getClipTimeSpan(type, clip);
    const localT = state.playhead - span.start;
    let times = [];
    if (prop) {
      times = (clip.keyframes[prop] || []).map(kf => kf.t);
    } else {
      const seen = new Set();
      for (const kfs of Object.values(clip.keyframes)) {
        if (Array.isArray(kfs)) for (const kf of kfs) seen.add(round2(kf.t));
      }
      times = [...seen];
    }
    if (!times.length) return false;
    times.sort((a, b) => a - b);
    let target = null;
    if (dir < 0) {
      for (let i = times.length - 1; i >= 0; i--) {
        if (times[i] < localT - 0.02) { target = times[i]; break; }
      }
    } else {
      for (let i = 0; i < times.length; i++) {
        if (times[i] > localT + 0.02) { target = times[i]; break; }
      }
    }
    if (target === null) return false;
    window.PreviewEngine?.seek?.(round2(span.start + target));
    return true;
  }

  function resetClipTransform(clipId, type) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId) return;
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip) return;
      for (const k of ['scale_x', 'scale_y', 'pos_x', 'pos_y', 'rotate_deg', 'flip_h', 'flip_v', 'opacity', 'blend_mode']) {
        delete clip[k];
      }
      if (clip.keyframes && typeof clip.keyframes === 'object' && !Array.isArray(clip.keyframes)) {
        for (const k of TRANSFORM_PROPS) delete clip.keyframes[k];
        if (!Object.keys(clip.keyframes).length) delete clip.keyframes;
      }
    }, 'edit');
    showToast('Reset transform');
  }

  function setClipKeyframeEase(clipId, type, ease) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId) return;
    const norm = KF_EASINGS[ease] ? ease : 'ease';
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip) return;
      clip.kf_ease = norm;
      const preset = BEZIER_PRESETS.find(bp => bp.id === norm || (norm === 'ease_in' && bp.id === 'ease-in') || (norm === 'ease_out' && bp.id === 'ease-out') || (norm === 'ease' && bp.id === 'ease-in-out'));
      if (preset) clip.kf_bezier = [...preset.value];
    }, 'edit');
    showToast(`Keyframe ease: ${KF_EASINGS[norm].label}`);
  }

  function setClipKeyframeBezier(clipId, type, bezier, label = null) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId || !Array.isArray(bezier) || bezier.length !== 4) return;
    const vals = bezier.map((v, i) => i % 2 === 0 ? Math.max(0, Math.min(1, Number(v) || 0)) : Math.max(-0.5, Math.min(1.5, Number(v) || 0)));
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip) return;
      clip.kf_ease = 'custom';
      clip.kf_bezier = vals.map(v => Math.round(v * 1000) / 1000);
    }, 'edit');
    if (label) showToast(`Curve: ${label}`);
  }

  function deleteClipKeyframeAt(clipId, type, localT, prop = null) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId) return 0;
    const rt = round2(Number(localT) || 0);
    let removed = 0;
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip?.keyframes || typeof clip.keyframes !== 'object' || Array.isArray(clip.keyframes)) return;
      const keys = prop ? [prop] : Object.keys(clip.keyframes);
      for (const k of keys) {
        const arr = clip.keyframes[k];
        if (!Array.isArray(arr)) { delete clip.keyframes[k]; continue; }
        const next = arr.filter(kf => {
          const hit = kf && Number.isFinite(Number(kf.t)) && Math.abs(round2(Number(kf.t)) - rt) <= 0.04;
          if (hit) removed++;
          return !hit;
        });
        if (next.length) clip.keyframes[k] = next;
        else delete clip.keyframes[k];
      }
      if (!Object.keys(clip.keyframes).length) {
        delete clip.keyframes;
        delete clip.kf_ease;
      }
    }, 'edit');
    if (removed) showToast(`Deleted keyframe @ ${rt.toFixed(2)}s`);
    return removed;
  }

  function clearClipKeyframes(clipId, type) {
    const arrKey = ARR_KEYS[type];
    if (!arrKey || !clipId) return;
    mutate(p => {
      const clip = (p[arrKey] || []).find(x => x.id === clipId);
      if (!clip) return;
      delete clip.keyframes;
      delete clip.kf_ease;
    }, 'edit');
    showToast('Cleared all keyframes');
  }

  return {
    state, subscribe, notify, mutate, undo, redo, flushSave, saveNow: () => startSaveChain(), loadProject, loadMetaLists, fetchClipWave, getCachedClipDuration,
    hasPendingSave: () => !!(state.dirtyTimer || inFlightSave),
    FILTER_PRESETS, EFFECT_PRESETS, TRANSITION_PRESETS, ANIM_PRESETS, KF_EASINGS, BEZIER_PRESETS,
    applyKfEase, solveCubicBezier, evalFadeGain, setClipKeyframeEase, setClipKeyframeBezier, deleteClipKeyframeAt, clearClipKeyframes,
    evalClipProps, toggleClipKeyframe, jumpClipKeyframe, resetClipTransform,
    acquireDragLease, releaseDragLease, getCutPoints,
    fmtSmpte, getTrackLockState, cycleTrackLock,
    getClipRecord, getClipTimeSpan, getClipLabel, isSelected, setSelection, selectSingle, toggleSelection, clearSelection,
    buildTargetsFromSelection, isClipTargetedByNote, getUsedMediaSrcs, getGroupForClip, formatAiContext,
    getOverlayLanes, getAudioLanes, isAudioLaneMuted, addCustomLane, pruneEmptyCustomLane, ensureClipLanes, defaultLaneFor,
    totalDuration, voToRaw, voClipAt, getShotBoundaries, snapTime, shotAt, shotUnderAt, pipAt,
    isVoCutAt, evalTrackEnvDb, round2, fmtTime, fmtTcShort, dbToLin, showToast,
  };
})();
