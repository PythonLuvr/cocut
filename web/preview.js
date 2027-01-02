// Smooth double-buffered Preview Engine (A/B <video> preloading, signature-cached overlays,
// throttled fastSeek scrubbing, dirty-checked Web Audio mixer, local short-GOP proxy support)
// + Live 60fps CapCut-parity transforms, keyframes, grading, FX, animations, masks, canvas bg & Transform Box.
window.PreviewEngine = (() => {
  const S = window.EditorState;
  let vidA, vidB, vidIns, imgStage, vidPip, pipHandle, fadeCurtain, textLayer, stageBadge, stageEl, shuttleBadge;
  let bgCanvas = null, bgCtx = null, bgBlurDiv = null, fxVignette = null, fxOverlay = null, cwOverlay = null, tBox = null;
  let graphicsLayer = null, lutCanvas = null, lutCtx = null, lutFallbackEl = null;
  let ckCanvas = null, ckCtx = null, revBadge = null;
  let bgUnderA = null, bgUnderB = null, underSlot = 0;
  let curUnderSrc = ['', ''], pendingUnderTime = [null, null];
  const underSlots = () => [bgUnderA, bgUnderB];
  const curUnder = () => underSlots()[underSlot];
  const standUnder = () => underSlots()[1 - underSlot];
  const hideAllUnderlays = () => {
    for (const u of underSlots()) {
      if (u) { setStyle(u, 'display', 'none'); setStyle(u, 'zIndex', ''); if (!u.paused) u.pause(); }
    }
  };
  let activeSlot = 0; // 0 = vidA, 1 = vidB
  const MUSIC_POOL_SIZE = 4;
  const SFX_POOL_SIZE = 6;
  const IMG_EXT_RE = /\.(png|jpe?g|webp|gif|avif|svg|bmp)$/i;
  let audioCtx = null, masterGain = null, nodes = {}, voAudio = null, voAudioB = null, voDecks = [], voDeckIdx = 0, curVoUrl = '', pendingVoTime = null;
  let lastVoClipId = '', preloadedVoKey = '';
  let prevShotKind = '', prevShotWasOverlay = false, crossfadeFromKind = '', crossfadeShotId = '', crossfadeHasStandby = false;
  let musicPool = [], sfxPool = [];
  let curVideoSrc = ['', ''], curPipActive = false;
  let pendingVidTime = [null, null], pendingPipTime = null;
  let activeInsert = null, insStartedAt = 0;
  let rafId = null;
  let clockMode = ''; // 'audio' | 'perf' | ''
  let anchorTimelineT = 0, anchorAudioT = 0, anchorPerfT = 0, anchorRate = 1;
  let syncGuardUntil = 0;
  let stallStartedAt = 0;
  let lastCorrectiveSeekTs = 0;
  let previewReqToken = 0;
  let lastActiveShotId = null;
  let lastTextSig = '';
  let textNodeMap = new Map();
  let karaokeMetaMap = new Map();
  let lastTcText = '', lastTotText = '';
  let lastMixerCache = {};
  let lastScrubSeekTs = 0;
  let lastRevSeekTs = 0;
  let lastCkKey = '';
  let failedCutoutSrcs = new Set();
  let useProxy = true;
  let preloadedKey = '';
  let preloadedUnderKey = '';
  const preloadedImgs = new Map();
  let lastBgDrawTs = 0, lastBgDrawKey = '';
  let currentShotInfo = null, currentEvalProps = null;
  let isDraggingTBox = false;
  let styleCache = new WeakMap();
  let svgMaskCache = new Map();
  let activeGrainUri = '';
  let currentAdj = null;
  const lutCache = new Map();
  const lutLoading = new Set();
  const lutFailed = new Set();
  let lastLutKey = '', lastLutDrawTs = 0;

  const slots = () => [vidA, vidB];
  const curVid = () => (activeSlot === 0 ? vidA : vidB);
  const standVid = () => (activeSlot === 0 ? vidB : vidA);
  const getProjId = () => S.state.project?.id || S.state.activeProjectId || S.state.project?.meta?.id || '';
  const pidParam = () => {
    const pid = getProjId();
    return pid ? `project_id=${encodeURIComponent(pid)}&` : '';
  };
  const mediaUrl = src => `/api/media?${pidParam()}src=${encodeURIComponent(src)}${useProxy ? '&proxy=1' : ''}`;
  // Omit proxy=1 for cutout_src so alpha channel (WebM/PNG) is preserved intact
  const cutoutUrl = src => `/api/media?${pidParam()}src=${encodeURIComponent(src)}`;
  const rawAudioUrl = src => `/api/media?${pidParam()}src=${encodeURIComponent(src)}`;
  const voUrl = () => {
    const vTag = S.state.project?.meta?.vo_wav ? `&v=${encodeURIComponent(S.state.project.meta.vo_wav)}` : '';
    return `/api/media?${pidParam()}kind=vo${vTag}`;
  };
  const camUrl = () => `/api/media?${pidParam()}kind=raw_cam${useProxy ? '&proxy=1' : ''}`;

  // Dirty-checked inline style setter (avoids 60fps style recalc/layout thrash)
  function setStyle(el, prop, val) {
    if (!el) return;
    let map = styleCache.get(el);
    if (!map) { map = {}; styleCache.set(el, map); }
    const sVal = val === null || val === undefined ? '' : String(val);
    if (map[prop] !== sVal) {
      map[prop] = sVal;
      el.style[prop] = sVal;
    }
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }

  function parseHexRgb(hex, def = [0, 255, 0]) {
    if (!hex) return def;
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return def;
    let f = m[1];
    if (f.length === 3) f = f[0] + f[0] + f[1] + f[1] + f[2] + f[2];
    return [parseInt(f.slice(0, 2), 16), parseInt(f.slice(2, 4), 16), parseInt(f.slice(4, 6), 16)];
  }

  function isLightHex(hex) {
    const [r, g, b] = parseHexRgb(hex, [47, 179, 179]);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 140;
  }

  // Normalize signed slider value (accepts both -1..1 and -100..100 cleanly)
  function normSigned(v) {
    if (v === undefined || v === null || isNaN(v)) return 0;
    const n = Number(v);
    return Math.abs(n) > 2 ? n / 100 : n;
  }

  // Normalize 0..1 intensity value (accepts both 0..1 and 0..100)
  function normUnit(v, def = 0) {
    if (v === undefined || v === null || isNaN(v)) return def;
    const n = Number(v);
    return n > 1.5 ? clamp(n / 100, 0, 1) : clamp(n, 0, 1);
  }

  function hexToRgba(hex, alpha = 1) {
    if (!hex || hex === 'transparent') return 'transparent';
    const h = String(hex).trim();
    if (h.startsWith('rgba') || h.startsWith('rgb')) return h;
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(h);
    if (!m) return h;
    let full = m[1];
    if (full.length === 3) full = full[0] + full[0] + full[1] + full[1] + full[2] + full[2];
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${clamp(alpha, 0, 1).toFixed(3)})`;
  }

  // --- Master clock (AudioContext.currentTime with seamless performance.now fallback) ---
  function armSyncGuard(ms = 250) {
    syncGuardUntil = performance.now() + ms;
  }

  function getFrameDur(shot) {
    const fps = Number(shot?.fps || S.state.project?.meta?.fps || S.state.project?.fps || 60);
    const safeFps = (isFinite(fps) && fps >= 10 && fps <= 240) ? fps : 60;
    return 1 / safeFps;
  }

  function voSourceTimeFor(vc, t) {
    if (!vc) return 0;
    const voLen = Number(S.state.project?.meta?.vo_len_s) || 0;
    const raw = (Number(vc.in) || 0) + (t - (Number(vc.tl_start) || 0));
    return voLen > 0 ? Math.max(0, Math.min(voLen, raw)) : Math.max(0, raw);
  }

  function canUseVoClock(t = S.state.playhead, rate = S.state.shuttleRate || 1) {
    const voLen = Number(S.state.project?.meta?.vo_len_s) || 0;
    const vc = S.voClipAt ? S.voClipAt(t) : null;
    if (!vc || vc.disabled) return false;
    const vcEnd = (Number(vc.tl_start) || 0) + (Number(vc.dur) || 0);
    return !!(
      voAudio && voLen > 0 && t < vcEnd - 0.08 &&
      rate >= 0.5 && rate <= 2.0 &&
      !voAudio.paused && !voAudio.seeking && voAudio.readyState >= 2
    );
  }

  function anchorClock(timelineT = S.state.playhead, rate = S.state.shuttleRate || 1) {
    anchorTimelineT = timelineT;
    anchorRate = rate;
    anchorPerfT = performance.now() / 1000;
    if (canUseVoClock(timelineT, rate)) {
      clockMode = 'vo';
      anchorAudioT = voAudio.currentTime;
    } else if (audioCtx && audioCtx.state === 'running') {
      clockMode = 'audio';
      anchorAudioT = audioCtx.currentTime;
    } else {
      clockMode = 'perf';
      anchorAudioT = 0;
    }
  }

  function readMasterClock(rate = S.state.shuttleRate || 1) {
    const useVo = canUseVoClock(S.state.playhead, rate);
    const useAudio = !useVo && !!(audioCtx && audioCtx.state === 'running');
    const desiredMode = useVo ? 'vo' : (useAudio ? 'audio' : 'perf');
    const vc = useVo && S.voClipAt ? S.voClipAt(S.state.playhead) : null;
    // Re-anchor cleanly on clock-source transitions (e.g. VO ready, async resume) or shuttle rate changes
    if (clockMode !== desiredMode || anchorRate !== rate) {
      if (anchorRate !== rate) armSyncGuard(250);
      if (desiredMode === 'vo' && vc) {
        const wantSrc = voSourceTimeFor(vc, S.state.playhead);
        if (Math.abs((voAudio.currentTime || 0) - wantSrc) > 0.25) {
          try { voAudio.currentTime = wantSrc; } catch {}
        }
      }
      anchorClock(S.state.playhead, rate);
      return anchorTimelineT;
    }
    if (useVo && vc) {
      // Directly lock timeline & video frames to the actual playing audio element (immune to Bluetooth A2DP latency)
      const vcStart = Number(vc.tl_start) || 0;
      const vcEnd = vcStart + (Number(vc.dur) || 0);
      return Math.max(vcStart, Math.min(vcEnd, vcStart + (voAudio.currentTime - (Number(vc.in) || 0))));
    }
    if (useAudio) {
      return anchorTimelineT + (audioCtx.currentTime - anchorAudioT) * anchorRate;
    }
    return anchorTimelineT + (performance.now() / 1000 - anchorPerfT) * anchorRate;
  }

  // --- Audio graph with polyphonic music & SFX pools ---
  function makeBus() {
    const low = audioCtx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 180;
    const mid = audioCtx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1800; mid.Q.value = 1.0;
    const high = audioCtx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 6500;
    // Always-connected voice-isolation band filters (bypass frequencies when off -> zero clicks)
    const isoHp = audioCtx.createBiquadFilter(); isoHp.type = 'highpass'; isoHp.frequency.value = 10; isoHp.Q.value = 0.707;
    const isoLp = audioCtx.createBiquadFilter(); isoLp.type = 'lowpass'; isoLp.frequency.value = 22000; isoLp.Q.value = 0.707;
    const pan = audioCtx.createStereoPanner();
    const gain = audioCtx.createGain();
    low.connect(mid); mid.connect(high); high.connect(isoHp); isoHp.connect(isoLp); isoLp.connect(pan); pan.connect(gain); gain.connect(masterGain);
    return { el: null, src: null, low, mid, high, isoHp, isoLp, pan, gain };
  }

  function makeChannel(el) {
    const bus = makeBus();
    const src = audioCtx.createMediaElementSource(el);
    src.connect(bus.low);
    bus.el = el;
    bus.src = src;
    return bus;
  }

  function setPoolGainSmooth(v, gLin, tau = 0.010) {
    if (!v.clipGain) return;
    v.lastGain = gLin;
    try {
      if (audioCtx && audioCtx.state === 'running') {
        v.clipGain.gain.setTargetAtTime(gLin, audioCtx.currentTime, tau);
        return;
      }
    } catch {}
    v.clipGain.gain.value = gLin;
  }

  function makePoolVoice(bus) {
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    const srcNode = audioCtx.createMediaElementSource(el);
    const clipGain = audioCtx.createGain();
    clipGain.gain.value = 0;
    srcNode.connect(clipGain);
    clipGain.connect(bus.low);
    const voice = { el, srcNode, clipGain, clipId: '', preClipId: '', srcUrl: '', pendingTime: null, lastGain: 0, pauseTimer: null };
    el.addEventListener('loadedmetadata', () => {
      if (voice.pendingTime !== null) {
        const pt = voice.pendingTime;
        voice.pendingTime = null;
        try {
          const maxT = (isFinite(el.duration) && el.duration > 0) ? Math.max(0, el.duration - 0.02) : pt;
          el.currentTime = clamp(pt, 0, maxT);
        } catch {}
      }
    });
    return voice;
  }

  function pausePool(pool) {
    for (const v of pool) {
      if (v.pauseTimer) { clearTimeout(v.pauseTimer); v.pauseTimer = null; }
      setPoolGainSmooth(v, 0, 0.006);
      if (v.el && !v.el.paused) {
        const elRef = v.el;
        v.pauseTimer = setTimeout(() => { v.pauseTimer = null; if (!S.state.playing && !elRef.paused) elRef.pause(); }, 28);
      }
    }
  }

  function pauseAllAudioPools() {
    pausePool(musicPool);
    pausePool(sfxPool);
  }

  function resetAudioPools() {
    for (const pool of [musicPool, sfxPool]) {
      for (const v of pool) {
        if (v.pauseTimer) { clearTimeout(v.pauseTimer); v.pauseTimer = null; }
        if (v.el && !v.el.paused) v.el.pause();
        v.clipId = '';
        v.preClipId = '';
        v.srcUrl = '';
        v.pendingTime = null;
        v.lastGain = 0;
        if (v.clipGain) v.clipGain.gain.value = 0;
      }
    }
  }

  function syncAudioPool(pool, clips, t, forceSeek, allowDriftSeek, shuttleAbs, defaultLane = 'aud_1') {
    if (!audioCtx || !pool.length) return;
    const mutedLanes = new Set(Array.isArray(S.state.project?.muted_lanes) ? S.state.project.muted_lanes : []);
    const eligible = (clips || []).filter(c => c && !c.disabled && !mutedLanes.has(c.lane || defaultLane) && c.src);
    const active = eligible
      .filter(c => t >= (c.tl_start || 0) && t < (c.tl_start || 0) + (c.dur || 0))
      .slice(0, pool.length);
    const activeIds = new Set(active.map(c => c.id));

    // Smoothly ramp out and release voices whose clips are no longer active
    for (const v of pool) {
      if (v.clipId && !activeIds.has(v.clipId)) {
        v.clipId = '';
        v.pendingTime = null;
        if (v.lastGain !== 0) setPoolGainSmooth(v, 0, 0.008);
        if (!v.el.paused) {
          if (v.pauseTimer) clearTimeout(v.pauseTimer);
          const elRef = v.el;
          v.pauseTimer = setTimeout(() => {
            v.pauseTimer = null;
            if (!v.clipId && !elRef.paused) elRef.pause();
          }, 32);
        }
      }
    }

    const rate = clamp(shuttleAbs, 0.25, 4.0);
    for (const clip of active) {
      const url = rawAudioUrl(clip.src);
      let v = pool.find(item => item.clipId === clip.id);
      if (!v) v = pool.find(item => !item.clipId && item.preClipId === clip.id);
      if (!v) v = pool.find(item => !item.clipId && item.srcUrl === url);
      if (!v) v = pool.find(item => !item.clipId);
      if (!v) continue;

      if (v.pauseTimer) { clearTimeout(v.pauseTimer); v.pauseTimer = null; }
      const justActivated = v.clipId !== clip.id;
      v.clipId = clip.id;
      v.preClipId = '';
      const dur = Math.max(0.05, Number(clip.dur) || 0.05);
      const localT = clamp(t - (clip.tl_start || 0), 0, dur);
      const targetTime = Math.max(0, (Number(clip.in) || 0) + localT);

      if (v.srcUrl !== url) {
        v.srcUrl = url;
        v.pendingTime = targetTime;
        v.el.src = url;
      } else if (v.el.readyState >= 1) {
        const driftTol = justActivated ? 0.14 : 0.28;
        if (forceSeek || (allowDriftSeek && Math.abs((v.el.currentTime || 0) - targetTime) > driftTol)) {
          try {
            const maxT = (isFinite(v.el.duration) && v.el.duration > 0) ? Math.max(0, v.el.duration - 0.02) : targetTime;
            v.el.currentTime = clamp(targetTime, 0, maxT);
          } catch {}
        }
      } else {
        v.pendingTime = targetTime;
      }

      if (Math.abs(v.el.playbackRate - rate) > 0.015) v.el.playbackRate = rate;

      // Per-clip gain + smooth cosine fade_in_s / fade_out_s envelope (minimum 18ms anti-click edge ramp)
      let env = 1.0;
      const fi = Math.max(0.018, Number(clip.fade_in_s) || 0);
      const fo = Math.max(0.018, Number(clip.fade_out_s) || 0);
      const fCurve = clip.fade_curve || 'smooth';
      const fadeFn = S.evalFadeGain || ((u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1)));
      if (localT < fi) env *= fadeFn(clamp(localT / fi, 0, 1), fCurve);
      if ((dur - localT) < fo) env *= fadeFn(clamp((dur - localT) / fo, 0, 1), fCurve);
      const gLin = (shuttleAbs > 4.0) ? 0 : Math.min(2.0, S.dbToLin(Number(clip.gain_db) || 0) * env);
      if (Math.abs(v.lastGain - gLin) > 0.002) {
        setPoolGainSmooth(v, gLin, 0.010);
      }

      if (S.state.playing && v.el.paused && shuttleAbs <= 4.0) v.el.play().catch(() => {});
      if ((!S.state.playing || shuttleAbs > 4.0) && !v.el.paused) {
        setPoolGainSmooth(v, 0, 0.006);
        const elRef = v.el;
        v.pauseTimer = setTimeout(() => { v.pauseTimer = null; if ((!S.state.playing || shuttleAbs > 4.0) && !elRef.paused) elRef.pause(); }, 28);
      }
    }

    // 5-second lookahead preload for upcoming music/SFX clips so entrances never stutter!
    if (S.state.playing && shuttleAbs <= 4.0) {
      const upcoming = eligible
        .filter(c => !activeIds.has(c.id) && (c.tl_start || 0) > t && (c.tl_start || 0) - t <= 5.0)
        .sort((a, b) => (a.tl_start || 0) - (b.tl_start || 0));
      for (const up of upcoming) {
        if (pool.some(item => item.preClipId === up.id || item.clipId === up.id)) continue;
        const url = rawAudioUrl(up.src);
        let idle = pool.find(item => !item.clipId && !item.preClipId && item.srcUrl === url)
          || pool.find(item => !item.clipId && !item.preClipId);
        if (!idle) break;
        idle.preClipId = up.id;
        const inT = Math.max(0, Number(up.in) || 0);
        if (idle.lastGain !== 0) setPoolGainSmooth(idle, 0, 0.006);
        if (!idle.el.paused) idle.el.pause();
        if (idle.srcUrl !== url) {
          idle.srcUrl = url;
          idle.pendingTime = inT;
          idle.el.src = url;
        } else if (idle.el.readyState >= 1 && Math.abs((idle.el.currentTime || 0) - inT) > 0.12) {
          try { idle.el.currentTime = inT; } catch {}
        }
      }
    }
  }

  function initVoDeckEl(el, deckIdx) {
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.addEventListener('loadedmetadata', () => {
      if (deckIdx === voDeckIdx && (pendingVoTime !== null || S.state.playing)) {
        const desired = S.state.playing ? S.state.playhead : pendingVoTime;
        pendingVoTime = null;
        if (desired !== null && Number.isFinite(desired)) {
          const vc = S.voClipAt ? S.voClipAt(desired) : null;
          if (vc && !vc.disabled) {
            try {
              const maxT = (isFinite(el.duration) && el.duration > 0) ? Math.max(0, el.duration - 0.02) : desired;
              el.currentTime = clamp(voSourceTimeFor(vc, desired), 0, maxT);
            } catch {}
          }
        }
      }
      const vcNow = S.voClipAt ? S.voClipAt(S.state.playhead) : null;
      if (deckIdx === voDeckIdx && S.state.playing && !activeInsert && vcNow && !vcNow.disabled && el.paused) {
        el.play().catch(() => {});
      }
    });
    return el;
  }

  function ensureVoElement() {
    const targetVo = voUrl();
    if (!targetVo || !S.state.project?.meta?.vo_len_s) return null;
    if (!voAudio) {
      curVoUrl = targetVo;
      voAudio = initVoDeckEl(new Audio(curVoUrl), 0);
      voAudioB = initVoDeckEl(new Audio(curVoUrl), 1);
      voDeckIdx = 0;
    } else if (curVoUrl !== targetVo) {
      curVoUrl = targetVo;
      pendingVoTime = S.state.playhead || 0;
      preloadedVoKey = '';
      lastVoClipId = '';
      if (voDecks.length === 2) {
        voDecks.forEach(d => { if (!d.el.paused) d.el.pause(); d.el.src = targetVo; });
      } else {
        voAudio.src = targetVo;
        if (voAudioB) voAudioB.src = targetVo;
      }
    }
    return voAudio;
  }

  function preloadNextVoClip(curVc) {
    if (!curVc || voDecks.length < 2) return;
    const all = (S.state.project?.vo_clips || []).filter(c => c && !c.disabled).sort((a, b) => (a.tl_start || 0) - (b.tl_start || 0));
    const curEnd = (Number(curVc.tl_start) || 0) + (Number(curVc.dur) || 0);
    const nxt = all.find(c => c.id !== curVc.id && (Number(c.tl_start) || 0) >= curEnd - 0.05);
    if (!nxt) return;
    const targetIn = Math.max(0, Number(nxt.in) || 0);
    const key = `${nxt.id}|${targetIn.toFixed(3)}`;
    if (preloadedVoKey === key) return;
    const sb = voDecks[1 - voDeckIdx];
    if (!sb || sb.el.readyState < 1) return;
    preloadedVoKey = key;
    if (!sb.el.paused) sb.el.pause();
    if (Math.abs((sb.el.currentTime || 0) - targetIn) > 0.06) {
      try {
        const maxT = (isFinite(sb.el.duration) && sb.el.duration > 0) ? Math.max(0, sb.el.duration - 0.02) : targetIn;
        sb.el.currentTime = clamp(targetIn, 0, maxT);
      } catch {}
    }
  }

  function setVoDeckGain(deck, val, tau = 0.007) {
    if (!deck?.gain) return;
    try {
      if (audioCtx && audioCtx.state === 'running') {
        deck.gain.gain.setTargetAtTime(val, audioCtx.currentTime, tau);
        return;
      }
    } catch {}
    deck.gain.gain.value = val;
  }

  function ensureAudioGraph() {
    if (audioCtx) {
      if (audioCtx.state === 'suspended') {
        try { audioCtx.resume()?.catch?.(() => {}); } catch {}
      }
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    masterGain = audioCtx.createGain();
    masterGain.connect(audioCtx.destination);
    window.ProUI?.attachAudioContext?.(audioCtx, masterGain);
    ensureVoElement();
    if (!voAudio) {
      curVoUrl = voUrl();
      voAudio = initVoDeckEl(new Audio(curVoUrl), 0);
      voAudioB = initVoDeckEl(new Audio(curVoUrl), 1);
      voDeckIdx = 0;
    }
    // Dual-deck VO bus: both decks route through individual anti-click crossfade gains into nodes.vo
    nodes.vo = makeBus();
    voDecks = [voAudio, voAudioB].map((el, idx) => {
      const src = audioCtx.createMediaElementSource(el);
      const gain = audioCtx.createGain();
      gain.gain.value = idx === voDeckIdx ? 1 : 0;
      src.connect(gain);
      gain.connect(nodes.vo.low);
      return { el, src, gain, pauseTimer: null };
    });
    nodes.vo.el = voAudio;
    nodes.game_bed = makeChannel(vidA);
    nodes.music = makeBus();
    nodes.sfx = makeBus();
    // Keep standby vidB and double-buffered underlays bgUnderA/bgUnderB routed into game_bed bus cleanly
    try {
      const srcB = audioCtx.createMediaElementSource(vidB);
      srcB.connect(nodes.game_bed.low);
    } catch {}
    for (const uEl of underSlots()) {
      if (!uEl) continue;
      try {
        const srcU = audioCtx.createMediaElementSource(uEl);
        srcU.connect(nodes.game_bed.low);
      } catch {}
    }
    musicPool = Array.from({ length: MUSIC_POOL_SIZE }, () => makePoolVoice(nodes.music));
    sfxPool = Array.from({ length: SFX_POOL_SIZE }, () => makePoolVoice(nodes.sfx));
  }

  function setParam(key, param, val) {
    if (lastMixerCache[key] !== val) {
      lastMixerCache[key] = val;
      param.value = val;
    }
  }

  function setSmoothParam(key, param, val, tau = 0.014) {
    if (lastMixerCache[key] !== val) {
      lastMixerCache[key] = val;
      try {
        if (audioCtx && audioCtx.state === 'running') {
          param.setTargetAtTime(val, audioCtx.currentTime, tau);
          return;
        }
      } catch {}
      param.value = val;
    }
  }

  function resolveAudioBedInfo(t) {
    const top = S.shotAt(t);
    if (!top?.shot) return null;
    if (top.shot.kind === 'video' && top.shot.audio_bed && !top.shot.disabled && !top.shot.reversed) {
      return top;
    }
    if (S.shotUnderAt) {
      const under = S.shotUnderAt(t, top.shot);
      if (under?.shot?.kind === 'video' && under.shot.audio_bed && !under.shot.disabled && !under.shot.reversed) {
        return under;
      }
    }
    return null;
  }

  function applyMixerAt(t) {
    if (!audioCtx || !S.state.project) return;
    const tracks = S.state.project.mixer?.tracks || {};
    const anySolo = Object.values(tracks).some(tr => tr.solo);
    setParam('master', masterGain.gain, S.state.masterMuted ? 0 : Math.min(2.0, S.dbToLin(S.state.project.mixer?.master_gain_db || 0)));
    const voCut = S.isVoCutAt(t);
    const wf = S.state.waveform;
    // Default voPeak to 0 when waveform is missing/empty so VO-free projects are never permanently ducked
    const voPeak = (wf?.peaks?.length && (wf.duration || 0) > 0)
      ? (wf.peaks[Math.min(wf.peaks.length - 1, Math.max(0, Math.floor((t / Math.max(0.1, wf.duration)) * wf.peaks.length)))] || 0)
      : 0;
    const voActive = !voCut && voPeak > 0.14;
    const bedInfo = resolveAudioBedInfo(t);
    const activeInfo = bedInfo || S.shotAt(t);
    const projIso = !!S.state.project.voice_isolate;
    const shuttleAbs = Math.abs(S.state.shuttleRate || 1);
    const effSpeed = activeInfo?.shot
      ? (activeInfo.shot.kind === 'cam'
        ? 1.0
        : evalSpeedCurve(activeInfo.shot, clamp((t - activeInfo.start) / Math.max(0.1, activeInfo.end - activeInfo.start), 0, 1))) * shuttleAbs
      : shuttleAbs;
    const highSpeed = effSpeed > 4.0;

    for (const tid of ['vo', 'game_bed', 'music', 'sfx']) {
      const ch = nodes[tid], cfg = tracks[tid];
      if (!ch || !cfg) continue;
      setParam(tid + '_lo', ch.low.gain, cfg.eq?.low_db || 0);
      setParam(tid + '_mi', ch.mid.gain, cfg.eq?.mid_db || 0);
      setParam(tid + '_hi', ch.high.gain, cfg.eq?.high_db || 0);
      setParam(tid + '_pan', ch.pan.pan, Math.max(-1, Math.min(1, cfg.pan || 0)));
      if (ch.isoHp && ch.isoLp && (tid === 'vo' || tid === 'game_bed')) {
        const isoOn = tid === 'game_bed'
          ? !!(activeInfo?.shot?.voice_isolate ?? cfg.voice_isolate ?? projIso)
          : !!(cfg.voice_isolate ?? projIso);
        setSmoothParam(tid + '_iso_hp', ch.isoHp.frequency, isoOn ? 110 : 10);
        setSmoothParam(tid + '_iso_lp', ch.isoLp.frequency, isoOn ? 7500 : 22000);
      }
      const enabled = anySolo ? !!cfg.solo : !cfg.mute;
      let gDb = (cfg.gain_db || 0) + S.evalTrackEnvDb(tid, t);
      let shotFade = 1.0;
      if (tid === 'vo') {
        const vc = S.voClipAt ? S.voClipAt(t) : null;
        if (voCut || activeInsert || !vc || vc.disabled) {
          gDb = -120;
        } else {
          gDb += Number(vc.gain_db || 0);
          const vDur = Math.max(0.05, Number(vc.dur || 0));
          const vLoc = clamp(t - (Number(vc.tl_start) || 0), 0, vDur);
          const fi = Math.max(0.015, Number(vc.fade_in_s || 0));
          const fo = Math.max(0.015, Number(vc.fade_out_s || 0));
          const fadeFn = S.evalFadeGain || ((u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1)));
          if (vLoc < fi) shotFade *= fadeFn(clamp(vLoc / fi, 0, 1), 'smooth');
          if (vLoc > vDur - fo) shotFade *= fadeFn(clamp((vDur - vLoc) / fo, 0, 1), 'smooth');
        }
      }
      if (tid !== 'vo' && cfg.duck?.enabled && voActive) gDb += (cfg.duck.amount_db || -12);
      if (tid === 'game_bed') {
        if (!bedInfo || activeInsert || highSpeed) {
          gDb = -120;
        } else {
          const bs = bedInfo.shot;
          const bDur = Math.max(0.05, bedInfo.end - bedInfo.start);
          const bLoc = clamp(t - bedInfo.start, 0, bDur);
          const bFi = Math.max(0.015, Number(bs.fade_in_s) || 0);
          const bFo = Math.max(0.015, Number(bs.fade_out_s) || 0);
          const bCurve = bs.fade_curve || 'smooth';
          const fadeFn = S.evalFadeGain || ((u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1)));
          if (bLoc < bFi) shotFade *= fadeFn(clamp(bLoc / bFi, 0, 1), bCurve);
          if ((bDur - bLoc) < bFo) shotFade *= fadeFn(clamp((bDur - bLoc) / bFo, 0, 1), bCurve);
        }
      }
      if (tid === 'music' && activeInsert) gDb = -120;
      if (tid === 'sfx' && activeInsert) gDb = -120;
      const lin = (!enabled || gDb <= -110) ? 0 : Math.min(2.0, S.dbToLin(gDb) * shotFade);
      setSmoothParam(tid + '_g', ch.gain.gain, lin, 0.008);
    }
  }

  // --- Lazy CapCut-parity layers inside #preview-stage ---
  function ensureFxLayers() {
    if (!stageEl) return;
    if (!bgBlurDiv) {
      bgBlurDiv = document.createElement('div');
      bgBlurDiv.className = 'bg-blur-layer';
      bgBlurDiv.style.cssText = 'position:absolute;inset:0;z-index:0;pointer-events:none;overflow:hidden;display:none;background:#101319;';
      bgCanvas = document.createElement('canvas');
      bgCanvas.width = 64;
      bgCanvas.height = 36;
      bgCanvas.style.cssText = 'width:100%;height:100%;object-fit:cover;transform:scale(1.18);filter:blur(18px) brightness(0.72) saturate(1.18);display:block;';
      bgCtx = bgCanvas.getContext('2d', { alpha: false });
      bgBlurDiv.appendChild(bgCanvas);
      stageEl.insertBefore(bgBlurDiv, stageEl.firstChild);
    }
    if (!bgUnderA) {
      const makeUnderEl = (id, idx) => {
        const el = document.createElement('video');
        el.id = id;
        el.className = 'layer';
        el.muted = true;
        el.playsInline = true;
        el.preload = 'auto';
        el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:transparent;z-index:1;display:none;pointer-events:none;transform-origin:center center;';
        el.addEventListener('loadedmetadata', () => {
          if (pendingUnderTime[idx] !== null) {
            const pt = pendingUnderTime[idx]; pendingUnderTime[idx] = null;
            try { el.currentTime = pt; } catch {}
          }
        });
        stageEl.insertBefore(el, imgStage || fadeCurtain || null);
        return el;
      };
      bgUnderA = makeUnderEl('bg-under-a', 0);
      bgUnderB = makeUnderEl('bg-under-b', 1);
    }
    if (!fxVignette) {
      fxVignette = document.createElement('div');
      fxVignette.className = 'fx-vignette';
      fxVignette.style.cssText = 'position:absolute;inset:0;z-index:4;pointer-events:none;display:none;';
      stageEl.insertBefore(fxVignette, fadeCurtain || null);
    }
    if (!fxOverlay) {
      fxOverlay = document.createElement('div');
      fxOverlay.className = 'fx-overlay';
      fxOverlay.style.cssText = 'position:absolute;inset:0;z-index:4;pointer-events:none;display:none;';
      stageEl.insertBefore(fxOverlay, fadeCurtain || null);
    }
    if (!cwOverlay) {
      cwOverlay = document.createElement('div');
      cwOverlay.id = 'cw-tint-layer';
      cwOverlay.style.cssText = 'position:absolute;inset:0;z-index:4;pointer-events:none;display:none;mix-blend-mode:soft-light;';
      stageEl.insertBefore(cwOverlay, fadeCurtain || null);
    }
    if (!lutFallbackEl) {
      lutFallbackEl = document.createElement('div');
      lutFallbackEl.id = 'lut-fallback-layer';
      lutFallbackEl.style.cssText = 'position:absolute;inset:0;z-index:4;pointer-events:none;display:none;mix-blend-mode:color;';
      stageEl.insertBefore(lutFallbackEl, fadeCurtain || null);
    }
    if (!lutCanvas) {
      lutCanvas = document.createElement('canvas');
      lutCanvas.id = 'lut-live-canvas';
      lutCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:transparent;transform-origin:center center;pointer-events:none;z-index:2;display:none;';
      stageEl.insertBefore(lutCanvas, fxVignette || fadeCurtain || null);
      lutCtx = lutCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!ckCanvas) {
      ckCanvas = document.createElement('canvas');
      ckCanvas.className = 'ck-live-canvas';
      ckCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:transparent;transform-origin:center center;pointer-events:none;z-index:2;display:none;';
      stageEl.insertBefore(ckCanvas, fxVignette || fadeCurtain || null);
      ckCtx = ckCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!revBadge) {
      revBadge = document.createElement('div');
      revBadge.className = 'rev-badge';
      revBadge.textContent = 'REV';
      revBadge.style.cssText = 'position:absolute;top:10px;right:10px;z-index:9;pointer-events:none;display:none;font-size:9.5px;font-weight:700;letter-spacing:0.08em;padding:2px 6px;border-radius:3px;background:rgba(16,19,25,0.78);border:1px solid rgba(255,255,255,0.16);color:#e6e9ef;';
      stageEl.appendChild(revBadge);
    }
    if (!tBox) {
      tBox = document.createElement('div');
      tBox.className = 'clip-transform-box';
      tBox.style.cssText = 'position:absolute;z-index:6;display:none;cursor:move;box-sizing:border-box;border:1.5px solid #ffffff;box-shadow:0 0 0 1px rgba(0,0,0,0.45);transform-origin:center center;';
      for (const c of ['nw', 'ne', 'sw', 'se']) {
        const h = document.createElement('span');
        h.dataset.corner = c;
        const pos =
          c === 'nw' ? 'left:-5px;top:-5px;cursor:nwse-resize;' :
          c === 'ne' ? 'right:-5px;top:-5px;cursor:nesw-resize;' :
          c === 'sw' ? 'left:-5px;bottom:-5px;cursor:nesw-resize;' :
                       'right:-5px;bottom:-5px;cursor:nwse-resize;';
        h.style.cssText = `position:absolute;width:10px;height:10px;background:#ffffff;border:1px solid rgba(0,0,0,0.55);border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,0.5);${pos}`;
        tBox.appendChild(h);
      }
      const rotH = document.createElement('span');
      rotH.className = 'tbox-rot-handle';
      rotH.dataset.role = 'rotate';
      rotH.title = 'Drag to rotate (Shift: 15° snap)';
      rotH.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
      tBox.appendChild(rotH);
      stageEl.insertBefore(tBox, textLayer || null);
      const gx = document.createElement('div'); gx.id = 'tbox-guide-x'; gx.className = 'tbox-guide v';
      const gy = document.createElement('div'); gy.id = 'tbox-guide-y'; gy.className = 'tbox-guide h';
      stageEl.appendChild(gx); stageEl.appendChild(gy);
      wireTransformBoxDrag();
    }
    if (!graphicsLayer) {
      graphicsLayer = document.createElement('div');
      graphicsLayer.id = 'graphics-layer';
      graphicsLayer.style.cssText = 'position:absolute;inset:0;z-index:6;pointer-events:none;';
      stageEl.insertBefore(graphicsLayer, textLayer || null);
      if (textLayer) setStyle(textLayer, 'zIndex', '7');
    }
  }

  // --- Live Cutout (AI Background Removal) resolver ---
  function effectiveShotMedia(shot) {
    const rawCutout = shot.cutout_src ? String(shot.cutout_src).trim() : '';
    if (rawCutout && !failedCutoutSrcs.has(rawCutout)) {
      const isImgCutout = shot.kind === 'photo' || IMG_EXT_RE.test(rawCutout);
      return { url: cutoutUrl(rawCutout), isCutout: true, isImg: isImgCutout, rawSrc: rawCutout };
    }
    const isPhoto = shot.kind === 'photo' || IMG_EXT_RE.test(shot.src || '');
    const url = isPhoto ? mediaUrl(shot.src).replace('&proxy=1', '') : mediaUrl(shot.src);
    return { url, isCutout: false, isImg: isPhoto, rawSrc: shot.src };
  }

  // --- Live In-App Chroma Key (+ Despill) ---
  function isChromaEnabled(clip) {
    const ck = clip?.chroma_key;
    return !!(ck && ck.enabled === true);
  }

  function hideChromaCanvas(rawEl) {
    if (ckCanvas) {
      setStyle(ckCanvas, 'display', 'none');
      setStyle(ckCanvas, 'clipPath', 'none');
      setStyle(ckCanvas, 'maskImage', 'none');
      setStyle(ckCanvas, 'webkitMaskImage', 'none');
      setStyle(ckCanvas, 'opacity', '');
    }
    if (rawEl) {
      setStyle(rawEl, 'visibility', 'visible');
      setStyle(rawEl, 'opacity', '');
    }
    if (vidA) { setStyle(vidA, 'visibility', 'visible'); setStyle(vidA, 'opacity', ''); }
    if (vidB) { setStyle(vidB, 'visibility', 'visible'); setStyle(vidB, 'opacity', ''); }
    if (imgStage) { setStyle(imgStage, 'visibility', 'visible'); setStyle(imgStage, 'opacity', ''); }
    lastCkKey = '';
  }

  function renderChromaKey(clip, mediaEl, frameKey) {
    ensureFxLayers();
    if (!ckCanvas || !ckCtx || !isChromaEnabled(clip)) {
      hideChromaCanvas(mediaEl);
      return false;
    }
    const isImg = mediaEl?.tagName === 'IMG';
    const mw = isImg ? (mediaEl.naturalWidth || 0) : (mediaEl?.videoWidth || 0);
    const mh = isImg ? (mediaEl.naturalHeight || 0) : (mediaEl?.videoHeight || 0);
    const ready = isImg ? (mediaEl.complete && mw > 0 && mh > 0) : (mediaEl && mediaEl.readyState >= 2 && mw > 0 && mh > 0);
    if (!ready) {
      setStyle(ckCanvas, 'display', 'none');
      setStyle(mediaEl, 'visibility', 'visible');
      return false;
    }

    const ck = clip.chroma_key;
    const [kr, kg, kb] = parseHexRgb(ck.color || '#00ff00', [0, 255, 0]);
    const sim = normUnit(ck.similarity, 0.35);
    const blend = normUnit(ck.blend, 0.15);
    const despill = !!ck.despill;
    const sig = `${frameKey}|${kr},${kg},${kb}|${sim.toFixed(3)}|${blend.toFixed(3)}|${despill ? 1 : 0}`;

    const scale = Math.min(1, 480 / mw);
    const cw = Math.max(1, Math.round(mw * scale));
    const ch = Math.max(1, Math.round(mh * scale));
    if (ckCanvas.width !== cw || ckCanvas.height !== ch) {
      ckCanvas.width = cw;
      ckCanvas.height = ch;
      lastCkKey = '';
    }

    if (sig !== lastCkKey) {
      try {
        ckCtx.clearRect(0, 0, cw, ch);
        ckCtx.drawImage(mediaEl, 0, 0, cw, ch);
        const img = ckCtx.getImageData(0, 0, cw, ch);
        const d = img.data;
        const maxDist = 441.672956; // sqrt(3 * 255^2)
        const simDist = sim * maxDist;
        const feather = Math.max(0.001, blend * maxDist * 0.5);
        const outerDist = simDist + feather;
        const spillDist = outerDist + Math.max(28, feather * 2.0);
        const isBlueKey = kb > kg && kb >= kr;

        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          const dr = r - kr, dg = g - kg, db = b - kb;
          const dist = Math.sqrt(dr * dr + dg * dg + db * db);
          if (dist <= simDist) {
            d[i + 3] = 0;
            continue;
          }
          if (dist < outerDist) {
            const alphaFac = (dist - simDist) / feather;
            d[i + 3] = Math.round(d[i + 3] * alphaFac);
          }
          if (despill && dist < spillDist) {
            const strength = dist < outerDist ? 1.0 : Math.max(0, 1 - (dist - outerDist) / Math.max(1, spillDist - outerDist));
            if (isBlueKey) {
              const lim = r > g ? r : g;
              if (b > lim) d[i + 2] = Math.round(b - (b - lim) * strength);
            } else {
              const lim = r > b ? r : b;
              if (g > lim) d[i + 1] = Math.round(g - (g - lim) * strength);
            }
          }
        }
        ckCtx.putImageData(img, 0, 0);
        lastCkKey = sig;
      } catch {
        setStyle(ckCanvas, 'display', 'none');
        setStyle(mediaEl, 'visibility', 'visible');
        return false;
      }
    }

    setStyle(ckCanvas, 'display', 'block');
    setStyle(ckCanvas, 'visibility', 'visible');
    setStyle(mediaEl, 'visibility', 'hidden');
    setStyle(mediaEl, 'opacity', '0');
    return true;
  }

  // --- Dynamic Speed-Ramp Curve helpers ---
  function getNormalizedSpeedCurve(clip) {
    const pts = clip?.speed_curve_pts;
    if (!Array.isArray(pts) || !pts.length) return null;
    const valid = pts
      .map(p => ({ x: clamp(Number(p?.x), 0, 1), y: clamp(Number(p?.y), 0.25, 4.0) }))
      .filter(p => !isNaN(p.x) && !isNaN(p.y))
      .sort((a, b) => a.x - b.x);
    return valid.length ? valid : null;
  }

  function evalSpeedCurve(clip, normT) {
    const fallback = clamp(Number(clip?.speed ?? 1), 0.25, 4.0);
    const pts = getNormalizedSpeedCurve(clip);
    if (!pts) return fallback;
    const u = clamp(Number(normT) || 0, 0, 1);
    if (u <= pts[0].x) return pts[0].y;
    if (u >= pts[pts.length - 1].x) return pts[pts.length - 1].y;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (u >= a.x && u <= b.x) {
        const span = b.x - a.x;
        return clamp(span <= 1e-5 ? b.y : lerp(a.y, b.y, (u - a.x) / span), 0.25, 4.0);
      }
    }
    return clamp(pts[pts.length - 1].y, 0.25, 4.0);
  }

  // Piecewise trapezoidal integral of speed curve over [0, localT] for drift-free seeking
  function integrateSpeedCurve(clip, localT, dur) {
    const d = Math.max(0.05, dur);
    const u = clamp(localT / d, 0, 1);
    const pts = getNormalizedSpeedCurve(clip);
    if (!pts) return Math.max(0, localT) * clamp(Number(clip?.speed ?? 1), 0.25, 4.0);
    const segs = [{ x: 0, y: pts[0].y }, ...pts, { x: 1, y: pts[pts.length - 1].y }];
    let area = 0;
    for (let i = 0; i < segs.length - 1; i++) {
      const a = segs[i], b = segs[i + 1];
      if (a.x >= u) break;
      const hiX = Math.min(b.x, u);
      const span = b.x - a.x;
      if (hiX <= a.x) continue;
      const hiY = span <= 1e-5 ? b.y : lerp(a.y, b.y, (hiX - a.x) / span);
      area += (a.y + hiY) * 0.5 * (hiX - a.x);
    }
    return area * d;
  }

  // --- Incoming Between-Clip Transition Evaluator ---
  function evalTransition(shot, localT, dur) {
    const tr = String(shot?.transition || 'none').toLowerCase();
    if (!tr || tr === 'none') return null;
    const presetDur = S.TRANSITION_PRESETS?.[tr]?.dur;
    const defaultDur = (presetDur && presetDur > 0) ? presetDur : 0.45;
    const trDur = clamp(Number(shot?.transition_dur ?? defaultDur), 0.05, Math.max(0.05, dur));
    if (localT < 0 || localT >= trDur) return null;
    const p = clamp(localT / trDur, 0, 1);
    const e = easeOutCubic(p);
    switch (tr) {
      case 'wipe_left':
        return { clipPath: `inset(0 ${((1 - e) * 100).toFixed(2)}% 0 0)`, txPct: 0, scale: 1, opacity: 1, curtainDark: 0, flashWhite: 0 };
      case 'wipe_right':
        return { clipPath: `inset(0 0 0 ${((1 - e) * 100).toFixed(2)}%)`, txPct: 0, scale: 1, opacity: 1, curtainDark: 0, flashWhite: 0 };
      case 'slide_left':
        return { clipPath: null, txPct: (1 - e) * 100, scale: 1, opacity: 1, curtainDark: 0, flashWhite: 0 };
      case 'slide_right':
        return { clipPath: null, txPct: -(1 - e) * 100, scale: 1, opacity: 1, curtainDark: 0, flashWhite: 0 };
      case 'zoom':
        return { clipPath: null, txPct: 0, scale: lerp(1.28, 1.0, e), opacity: lerp(0.15, 1.0, e), curtainDark: 0, flashWhite: 0 };
      case 'zoom_cut':
        return { clipPath: null, txPct: 0, scale: lerp(1.18, 1.0, e), opacity: 1, curtainDark: 0, flashWhite: 0 };
      case 'flash_white':
        return { clipPath: null, txPct: 0, scale: 1, opacity: 1, curtainDark: 0, flashWhite: 1 - e };
      case 'crossfade':
      case 'dissolve':
        return { clipPath: null, txPct: 0, scale: 1, opacity: e, curtainDark: 0, flashWhite: 0 };
      case 'dip_black':
        return { clipPath: null, txPct: 0, scale: 1, opacity: 1, curtainDark: 1 - e, flashWhite: 0 };
      default:
        return null;
    }
  }

  function getGrainUri() {
    if (activeGrainUri) return activeGrainUri;
    // Compact SVG turbulence noise tile for zero-asset film grain
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" stitchTiles="stitch"/></filter><rect width="160" height="160" filter="url(#n)" opacity="0.55"/></svg>`;
    activeGrainUri = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
    return activeGrainUri;
  }

  // --- Keyframe interpolation (prefers S.evalClipProps when available) ---
  const KF_PROPS = ['scale_x', 'scale_y', 'pos_x', 'pos_y', 'rotate_deg', 'opacity', 'zoom'];

  function interpKeyframesArray(kfs, prop, localT) {
    const pts = [];
    for (const kf of kfs) {
      if (!kf || typeof kf.t !== 'number') continue;
      let val;
      if (kf.prop === prop) val = kf.val ?? kf.value ?? kf.v;
      else if (kf.props && kf.props[prop] !== undefined) val = kf.props[prop];
      else if (kf[prop] !== undefined) val = kf[prop];
      if (val !== undefined && !isNaN(val)) pts.push({ t: kf.t, v: Number(val) });
    }
    if (!pts.length) return undefined;
    pts.sort((a, b) => a.t - b.t);
    if (localT <= pts[0].t) return pts[0].v;
    if (localT >= pts[pts.length - 1].t) return pts[pts.length - 1].v;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (localT >= a.t && localT <= b.t) {
        const span = b.t - a.t;
        return span <= 1e-5 ? b.v : lerp(a.v, b.v, (localT - a.t) / span);
      }
    }
    return pts[pts.length - 1].v;
  }

  function evalClipPropsSafe(clip, localT, dur) {
    const base = {
      scale_x: clip.scale_x,
      scale_y: clip.scale_y,
      pos_x: clip.pos_x,
      pos_y: clip.pos_y,
      rotate_deg: clip.rotate_deg ?? 0,
      opacity: clip.opacity ?? 1,
      zoom: clip.zoom,
    };
    if (typeof S.evalClipProps === 'function') {
      try {
        const ev = S.evalClipProps(clip, localT, dur);
        if (ev && typeof ev === 'object') return { ...base, ...ev };
      } catch {}
    }
    const kfs = clip.keyframes;
    if (!kfs) return base;
    if (Array.isArray(kfs) && kfs.length) {
      for (const prop of KF_PROPS) {
        const iv = interpKeyframesArray(kfs, prop, localT);
        if (iv !== undefined) base[prop] = iv;
      }
    } else if (typeof kfs === 'object') {
      for (const prop of KF_PROPS) {
        const arr = kfs[prop];
        if (!Array.isArray(arr) || !arr.length) continue;
        const pts = arr
          .map(k => ({ t: Number(k.t), v: Number(k.v ?? k.val ?? k.value) }))
          .filter(k => !isNaN(k.t) && !isNaN(k.v))
          .sort((a, b) => a.t - b.t);
        if (!pts.length) continue;
        if (localT <= pts[0].t) base[prop] = pts[0].v;
        else if (localT >= pts[pts.length - 1].t) base[prop] = pts[pts.length - 1].v;
        else {
          for (let i = 0; i < pts.length - 1; i++) {
            const a = pts[i], b = pts[i + 1];
            if (localT >= a.t && localT <= b.t) {
              base[prop] = lerp(a.v, b.v, (localT - a.t) / Math.max(1e-5, b.t - a.t));
              break;
            }
          }
        }
      }
    }
    return base;
  }

  // --- Color Grading Presets (single source of truth from S.FILTER_PRESETS) & CSS filter builder ---
  const FILTER_ALIASES = {
    cinematic: 'cinema',
    vibrant: 'vivid',
    mono: 'bw',
    grayscale: 'bw',
    matte: 'fade',
    faded: 'fade',
    sharp: 'crisp',
  };

  function resolveFilterPreset(name) {
    const raw = String(name || 'none').toLowerCase();
    const key = FILTER_ALIASES[raw] || raw;
    return S.FILTER_PRESETS?.[key]?.adjust || {};
  }

  function getActiveEffects(clip) {
    const raw = clip.effect_preset ?? clip.effect ?? null;
    if (!raw || raw === 'none') return [];
    if (Array.isArray(raw)) return raw.filter(x => x && x !== 'none').map(x => String(x).toLowerCase());
    return [String(raw).toLowerCase()];
  }

  // --- Color Wheels (lift / gamma / gain) subtle CSS approximation ---
  function hasNonNeutralWheels(cw) {
    if (!cw || typeof cw !== 'object') return false;
    for (const k of ['lift', 'gamma', 'gain']) {
      const a = cw[k];
      if (!Array.isArray(a)) continue;
      for (let i = 0; i < 3; i++) {
        if (Math.abs(Number(a[i]) || 0) > 0.005) return true;
      }
    }
    return false;
  }

  function buildColorWheelsCss(cw) {
    if (!hasNonNeutralWheels(cw)) return null;
    const lift = Array.isArray(cw.lift) ? cw.lift : [0, 0, 0];
    const gamma = Array.isArray(cw.gamma) ? cw.gamma : [0, 0, 0];
    const gain = Array.isArray(cw.gain) ? cw.gain : [0, 0, 0];
    const lAvg = ((Number(lift[0]) || 0) + (Number(lift[1]) || 0) + (Number(lift[2]) || 0)) / 3;
    const gAvg = ((Number(gamma[0]) || 0) + (Number(gamma[1]) || 0) + (Number(gamma[2]) || 0)) / 3;
    const nAvg = ((Number(gain[0]) || 0) + (Number(gain[1]) || 0) + (Number(gain[2]) || 0)) / 3;
    const dr = (Number(lift[0]) || 0) * 0.25 + (Number(gamma[0]) || 0) * 0.40 + (Number(gain[0]) || 0) * 0.45;
    const dg = (Number(lift[1]) || 0) * 0.25 + (Number(gamma[1]) || 0) * 0.40 + (Number(gain[1]) || 0) * 0.45;
    const db = (Number(lift[2]) || 0) * 0.25 + (Number(gamma[2]) || 0) * 0.40 + (Number(gain[2]) || 0) * 0.45;
    const mag = Math.hypot(dr, dg, db, lAvg, gAvg, nAvg);
    if (mag < 0.008) return null;

    const bright = clamp(1 + lAvg * 0.18 + gAvg * 0.28 + nAvg * 0.34, 0.5, 1.6);
    const cont = clamp(1 + (nAvg - lAvg) * 0.22, 0.6, 1.5);
    const warm = dr - db;
    const sepia = warm > 0.02 ? clamp(warm * 0.22, 0, 0.35) : 0;
    const hueDeg = clamp((dg - (dr + db) * 0.5) * -28 + (warm < -0.02 ? warm * 16 : 0), -35, 35);
    const sat = clamp(1 + Math.max(Math.abs(dr - dg), Math.abs(dg - db), Math.abs(db - dr)) * 0.28, 0.7, 1.45);
    const filterParts = [];
    if (Math.abs(bright - 1) > 0.005) filterParts.push(`brightness(${bright.toFixed(3)})`);
    if (Math.abs(cont - 1) > 0.005) filterParts.push(`contrast(${cont.toFixed(3)})`);
    if (Math.abs(sat - 1) > 0.005) filterParts.push(`saturate(${sat.toFixed(3)})`);
    if (Math.abs(hueDeg) > 0.3) filterParts.push(`hue-rotate(${hueDeg.toFixed(1)}deg)`);
    if (sepia > 0.005) filterParts.push(`sepia(${sepia.toFixed(3)})`);

    const tintMag = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db));
    let tintBg = '';
    if (tintMag > 0.025) {
      const tr = Math.round(clamp(128 + dr * 127, 0, 255));
      const tg = Math.round(clamp(128 + dg * 127, 0, 255));
      const tb = Math.round(clamp(128 + db * 127, 0, 255));
      const ta = clamp(tintMag * 0.28, 0, 0.26).toFixed(3);
      tintBg = `rgba(${tr},${tg},${tb},${ta})`;
    }
    return { filterParts, tintBg };
  }

  // --- Non-mutating merge of active Adjustment Layer on top of a clip's visual FX ---
  function mergeClipWithAdjustment(clip, adj) {
    if (!adj || !clip) return clip;
    const out = { ...clip };
    const cAdj = (clip.adjust && typeof clip.adjust === 'object') ? clip.adjust : {};
    const aAdj = (adj.adjust && typeof adj.adjust === 'object') ? adj.adjust : {};
    const cPreset = resolveFilterPreset(clip.filter_preset);
    const aPreset = (adj.filter_preset && adj.filter_preset !== 'none') ? resolveFilterPreset(adj.filter_preset) : {};
    const keys = new Set([...Object.keys(cPreset), ...Object.keys(cAdj), ...Object.keys(aPreset), ...Object.keys(aAdj)]);
    if (keys.size) {
      const mergedAdj = {};
      for (const k of keys) {
        const cVal = cAdj[k] !== undefined ? Number(cAdj[k]) : Number(cPreset[k] || 0);
        const aVal = aAdj[k] !== undefined ? Number(aAdj[k]) : Number(aPreset[k] || 0);
        mergedAdj[k] = (Number.isFinite(cVal) ? cVal : 0) + (Number.isFinite(aVal) ? aVal : 0);
      }
      out.adjust = mergedAdj;
      out.filter_preset = 'none';
    }
    const cFx = getActiveEffects(clip);
    const aFx = getActiveEffects(adj);
    if (aFx.length) out.effect_preset = [...new Set([...cFx, ...aFx])];

    const cwA = adj.color_wheels;
    const cwC = clip.color_wheels;
    if (hasNonNeutralWheels(cwA)) {
      if (hasNonNeutralWheels(cwC)) {
        const addTri = (x, y) => [0, 1, 2].map(i => clamp((Number(x?.[i]) || 0) + (Number(y?.[i]) || 0), -1, 1));
        out.color_wheels = {
          lift: addTri(cwC.lift, cwA.lift),
          gamma: addTri(cwC.gamma, cwA.gamma),
          gain: addTri(cwC.gain, cwA.gain),
        };
      } else {
        out.color_wheels = cwA;
      }
    }
    if (adj.lut_id && adj.lut_id !== 'none' && normUnit(adj.lut_intensity, 1) > 0.01) {
      out.lut_id = adj.lut_id;
      out.lut_intensity = normUnit(adj.lut_intensity, 1);
    }
    return out;
  }

  // --- Live 3D LUT loader & frame renderer (with graceful CSS fallback) ---
  function hideLutCanvas() {
    if (lutCanvas) {
      setStyle(lutCanvas, 'display', 'none');
      setStyle(lutCanvas, 'clipPath', 'none');
      setStyle(lutCanvas, 'maskImage', 'none');
      setStyle(lutCanvas, 'webkitMaskImage', 'none');
      setStyle(lutCanvas, 'opacity', '');
    }
    if (lutFallbackEl) setStyle(lutFallbackEl, 'display', 'none');
    lastLutKey = '';
  }

  function ensureLutLoaded(lutId) {
    if (!lutId || lutId === 'none') return null;
    if (lutCache.has(lutId)) return lutCache.get(lutId);
    if (!lutLoading.has(lutId) && !lutFailed.has(lutId) && typeof window.ProUI?.loadLutData === 'function') {
      lutLoading.add(lutId);
      Promise.resolve(window.ProUI.loadLutData(lutId))
        .then(data => {
          lutLoading.delete(lutId);
          if (data && data.data && data.size) {
            lutCache.set(lutId, data);
            lastLutKey = '';
            syncFrame(false, false);
          } else {
            lutFailed.add(lutId);
          }
        })
        .catch(() => {
          lutLoading.delete(lutId);
          lutFailed.add(lutId);
        });
    }
    return null;
  }

  function renderLiveLut(effectiveClip, mediaEl, frameKey, isImg) {
    ensureFxLayers();
    const lutId = effectiveClip?.lut_id ? String(effectiveClip.lut_id).trim() : '';
    const intensity = normUnit(effectiveClip?.lut_intensity, 1);
    if (!lutId || lutId === 'none' || intensity <= 0.01 || !lutCanvas || !lutCtx) {
      hideLutCanvas();
      return false;
    }
    const lut = ensureLutLoaded(lutId);
    if (!lut || typeof window.ProUI?.applyLutToImageData !== 'function') {
      // Cached CSS fallback tint while LUT downloads or if unavailable
      setStyle(lutCanvas, 'display', 'none');
      if (lutFallbackEl) {
        setStyle(lutFallbackEl, 'display', 'block');
        setStyle(lutFallbackEl, 'background', `rgba(0,193,205,${(intensity * 0.06).toFixed(3)})`);
      }
      return false;
    }
    if (lutFallbackEl) setStyle(lutFallbackEl, 'display', 'none');

    const mw = isImg ? (mediaEl?.naturalWidth || 0) : (mediaEl?.videoWidth || 0);
    const mh = isImg ? (mediaEl?.naturalHeight || 0) : (mediaEl?.videoHeight || 0);
    const ready = isImg
      ? (mediaEl?.complete && mw > 0 && mh > 0)
      : (mediaEl && mediaEl.readyState >= 2 && mw > 0 && mh > 0);
    if (!ready) {
      setStyle(lutCanvas, 'display', 'none');
      return false;
    }

    const maxW = isImg ? 640 : 480;
    const scale = Math.min(1, maxW / mw);
    const cw = Math.max(1, Math.round(mw * scale));
    const ch = Math.max(1, Math.round(mh * scale));
    if (lutCanvas.width !== cw || lutCanvas.height !== ch) {
      lutCanvas.width = cw;
      lutCanvas.height = ch;
      lastLutKey = '';
    }

    const sig = `${frameKey}|${lutId}|${intensity.toFixed(2)}`;
    const now = performance.now();
    const shouldRedraw = sig !== lastLutKey && (isImg || !S.state.playing || now - lastLutDrawTs >= 70);
    if (shouldRedraw) {
      try {
        lutCtx.clearRect(0, 0, cw, ch);
        lutCtx.drawImage(mediaEl, 0, 0, cw, ch);
        const imgData = lutCtx.getImageData(0, 0, cw, ch);
        window.ProUI.applyLutToImageData(imgData, lut, intensity);
        lutCtx.putImageData(imgData, 0, 0);
        lastLutKey = sig;
        lastLutDrawTs = now;
      } catch {
        setStyle(lutCanvas, 'display', 'none');
        return false;
      }
    }

    setStyle(lutCanvas, 'display', 'block');
    setStyle(lutCanvas, 'visibility', 'visible');
    setStyle(mediaEl, 'visibility', 'hidden');
    setStyle(mediaEl, 'opacity', '0');
    return true;
  }

  function buildFilterAndFx(clip, localT, dur) {
    const pr = resolveFilterPreset(clip.filter_preset);
    const adj = clip.adjust || {};
    const effects = getActiveEffects(clip);
    const hasFx = name => effects.includes(name);

    // Avoid double-applying preset when UI already copied preset.adjust onto clip.adjust
    const pickSigned = (adjKey, altKey, prKey) => {
      const hasAdj = adj[adjKey] !== undefined || (altKey && adj[altKey] !== undefined);
      const rawVal = hasAdj ? (adj[adjKey] ?? adj[altKey]) : pr[prKey || adjKey];
      return normSigned(rawVal);
    };
    const pickUnit = (adjKey, prKey, def = 0) => {
      const hasAdj = adj[adjKey] !== undefined;
      return normUnit(hasAdj ? adj[adjKey] : pr[prKey || adjKey], def);
    };

    const b = pickSigned('brightness', null, 'brightness');
    const exp = pickSigned('exposure', null, 'exposure');
    const c = pickSigned('contrast', null, 'contrast');
    const sat = pickSigned('saturation', 'saturate', 'saturation');
    const temp = pickSigned('temp', 'temperature', 'temp');
    const tint = pickSigned('tint', null, 'tint');
    const sharp = pickUnit('sharpen', 'sharpen', 0) + (hasFx('sharpen') ? 0.55 : 0);
    const vig = clamp(pickUnit('vignette', 'vignette', 0) + (hasFx('vignette') ? 0.6 : 0), 0, 1);

    let brightFac = Math.max(0.1, (1 + b * 0.6) * Math.pow(2, exp * 0.7));
    let contFac = Math.max(0.1, 1 + c * 0.7 + sharp * 0.22);
    let satFac = Math.max(0, 1 + sat + (temp > 0 ? temp * 0.12 : 0));
    const hasHueAdj = adj.hue !== undefined || adj.hue_rotate !== undefined;
    let hueDeg = Number(hasHueAdj ? (adj.hue ?? adj.hue_rotate) : (pr.hue || 0)) + tint * 24 + (temp < 0 ? -temp * 14 : -temp * 8);
    let sepiaAmt = clamp(pickUnit('sepia', 'sepia', 0) + (temp > 0 ? temp * 0.24 : 0), 0, 1);
    let grayAmt = clamp(pickUnit('grayscale', 'grayscale', 0), 0, 1);
    let blurPx = Math.max(0, Number(adj.blur !== undefined ? adj.blur : (pr.blur || 0)) * (Number(adj.blur || pr.blur || 0) > 10 ? 0.12 : 1));

    if (hasFx('glow') || hasFx('bloom')) { brightFac *= 1.12; contFac *= 0.96; }
    if (hasFx('vhs')) { contFac *= 1.08; satFac *= 1.12; }
    if (hasFx('glitch')) {
      const gBurst = Math.sin(localT * 31.0) > 0.78;
      if (gBurst) { contFac *= 1.24; satFac *= 1.35; hueDeg += Math.sin(localT * 67.0) * 18; }
    }

    const parts = [];
    if (Math.abs(brightFac - 1) > 0.005) parts.push(`brightness(${brightFac.toFixed(3)})`);
    if (Math.abs(contFac - 1) > 0.005) parts.push(`contrast(${contFac.toFixed(3)})`);
    if (Math.abs(satFac - 1) > 0.005) parts.push(`saturate(${satFac.toFixed(3)})`);
    if (Math.abs(hueDeg) > 0.3) parts.push(`hue-rotate(${hueDeg.toFixed(1)}deg)`);
    if (blurPx > 0.05) parts.push(`blur(${blurPx.toFixed(2)}px)`);
    if (sepiaAmt > 0.005) parts.push(`sepia(${sepiaAmt.toFixed(3)})`);
    if (grayAmt > 0.005) parts.push(`grayscale(${grayAmt.toFixed(3)})`);
    if (hasFx('chromatic') || hasFx('rgb_split')) {
      const off = hasFx('rgb_split') ? 3.5 : 2;
      parts.push(`drop-shadow(${off}px 0 0 rgba(255,40,80,0.45))`, `drop-shadow(-${off}px 0 0 rgba(40,220,255,0.45))`);
    }

    // Apply subtle Color Wheels CSS approximation when non-neutral
    const cwCss = buildColorWheelsCss(clip.color_wheels);
    if (cwCss?.filterParts?.length) parts.push(...cwCss.filterParts);

    // Optional deterministic shake / glitch offset
    let shakeX = 0, shakeY = 0, shakeRot = 0;
    if (hasFx('shake')) {
      const inten = normUnit(clip.fx_intensity ?? clip.effect_intensity, 0.7);
      shakeX = Math.sin(localT * 43.0) * 1.4 * inten;
      shakeY = Math.cos(localT * 37.0) * 1.1 * inten;
      shakeRot = Math.sin(localT * 29.0) * 1.0 * inten;
    } else if (hasFx('glitch') && Math.sin(localT * 31.0) > 0.78) {
      shakeX = Math.sin(localT * 97.0) * 2.2;
    }

    return {
      filter: parts.length ? parts.join(' ') : 'none',
      vignette: vig,
      effects,
      cwTint: cwCss?.tintBg || '',
      shakeX,
      shakeY,
      shakeRot,
      localT,
      dur,
    };
  }

  function applyFxOverlays(fx) {
    ensureFxLayers();
    if (!fxVignette || !fxOverlay) return;
    if (activeInsert) {
      setStyle(fxVignette, 'display', 'none');
      setStyle(fxOverlay, 'display', 'none');
      if (cwOverlay) setStyle(cwOverlay, 'display', 'none');
      return;
    }
    if (cwOverlay) {
      if (fx.cwTint) {
        setStyle(cwOverlay, 'display', 'block');
        setStyle(cwOverlay, 'background', fx.cwTint);
      } else {
        setStyle(cwOverlay, 'display', 'none');
      }
    }
    if (fx.vignette > 0.01) {
      setStyle(fxVignette, 'display', 'block');
      const alpha = clamp(fx.vignette * 0.88, 0, 0.92).toFixed(3);
      const inner = Math.round(lerp(56, 26, fx.vignette));
      setStyle(fxVignette, 'background', `radial-gradient(ellipse at center, rgba(0,0,0,0) ${inner}%, rgba(0,0,0,${alpha}) 100%)`);
    } else {
      setStyle(fxVignette, 'display', 'none');
    }

    const ef = fx.effects || [];
    const showGrain = ef.includes('film_grain') || ef.includes('grain');
    const showVhs = ef.includes('vhs');
    const showGlow = ef.includes('glow') || ef.includes('bloom');
    const showFlash = ef.includes('flash');
    const showChroma = ef.includes('chromatic') || ef.includes('rgb_split');
    const showGlitch = ef.includes('glitch');
    const showSharpen = ef.includes('sharpen');

    if (!showGrain && !showVhs && !showGlow && !showFlash && !showChroma && !showGlitch && !showSharpen) {
      setStyle(fxOverlay, 'display', 'none');
      return;
    }

    setStyle(fxOverlay, 'display', 'block');
    const layers = [];
    let blend = 'normal';
    let opacity = 1;
    let bgPos = '0 0';

    if (showGrain) {
      layers.push(getGrainUri());
      blend = 'overlay';
      opacity = 0.55;
      const gx = Math.floor((fx.localT * 197) % 160);
      const gy = Math.floor((fx.localT * 131) % 160);
      bgPos = `${gx}px ${gy}px`;
    }
    if (showVhs || showGlitch) {
      layers.push('repeating-linear-gradient(0deg, rgba(0,0,0,0.22) 0px, rgba(0,0,0,0.22) 1px, rgba(255,255,255,0.03) 2px, rgba(0,0,0,0) 3px)');
      layers.push('linear-gradient(90deg, rgba(255,0,90,0.08) 0%, rgba(0,0,0,0) 12%, rgba(0,0,0,0) 88%, rgba(0,220,255,0.08) 100%)');
    }
    if (showGlow) {
      layers.push('radial-gradient(ellipse at center, rgba(255,252,240,0.24) 0%, rgba(255,255,255,0) 68%)');
      if (!showGrain) blend = 'screen';
    }
    if (showChroma) {
      layers.push('linear-gradient(90deg, rgba(255,40,80,0.14) 0%, rgba(0,0,0,0) 8%, rgba(0,0,0,0) 92%, rgba(40,220,255,0.14) 100%)');
      if (!showGrain) blend = 'screen';
    }
    if (showFlash) {
      // Strong entry flash + soft periodic pulse every 2s
      const entry = Math.max(0, 1 - fx.localT / 0.28);
      const pulse = Math.max(0, 1 - (fx.localT % 2.0) / 0.22) * 0.65;
      const fa = clamp(Math.max(entry, pulse), 0, 0.92).toFixed(3);
      layers.push(`linear-gradient(rgba(255,255,255,${fa}), rgba(255,255,255,${fa}))`);
    }
    if (showSharpen && !layers.length) {
      layers.push('radial-gradient(ellipse at center, rgba(255,255,255,0.04) 0%, rgba(0,0,0,0.08) 100%)');
    }

    setStyle(fxOverlay, 'backgroundImage', layers.join(', '));
    setStyle(fxOverlay, 'mixBlendMode', blend);
    setStyle(fxOverlay, 'opacity', opacity);
    setStyle(fxOverlay, 'backgroundPosition', bgPos);
    setStyle(fxOverlay, 'backgroundRepeat', showGrain ? 'repeat' : 'no-repeat');
  }

  // --- Animations (anim_in, anim_out, anim_loop) ---
  function easeOutCubic(p) { return 1 - Math.pow(1 - clamp(p, 0, 1), 3); }
  function easeOutBack(p) {
    const t = clamp(p, 0, 1), c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }
  function easeOutBounce(p) {
    let t = clamp(p, 0, 1);
    const n1 = 7.5625, d1 = 2.75;
    if (t < 1 / d1) return n1 * t * t;
    if (t < 2 / d1) return n1 * (t -= 1.5 / d1) * t + 0.75;
    if (t < 2.5 / d1) return n1 * (t -= 2.25 / d1) * t + 0.9375;
    return n1 * (t -= 2.625 / d1) * t + 0.984375;
  }

  function applySingleAnim(type, p, acc, isOut) {
    if (!type || type === 'none') return;
    const e = easeOutCubic(p);
    const inv = 1 - e;
    const sign = isOut ? -1 : 1;
    switch (type) {
      case 'fade':
        acc.opacity *= clamp(p, 0, 1);
        break;
      case 'zoom_in':
        acc.scale *= isOut ? lerp(1.35, 1.0, e) : lerp(0.6, 1.0, e);
        acc.opacity *= clamp(p * 1.4, 0, 1);
        break;
      case 'zoom_out':
        acc.scale *= isOut ? lerp(0.6, 1.0, e) : lerp(1.35, 1.0, e);
        acc.opacity *= clamp(p * 1.4, 0, 1);
        break;
      case 'slide_left':
        acc.tx += inv * 48 * sign;
        acc.opacity *= clamp(p * 1.6, 0, 1);
        break;
      case 'slide_right':
        acc.tx -= inv * 48 * sign;
        acc.opacity *= clamp(p * 1.6, 0, 1);
        break;
      case 'slide_up':
        acc.ty += inv * 48 * sign;
        acc.opacity *= clamp(p * 1.6, 0, 1);
        break;
      case 'slide_down':
        acc.ty -= inv * 48 * sign;
        acc.opacity *= clamp(p * 1.6, 0, 1);
        break;
      case 'pop':
        acc.scale *= Math.max(0.05, easeOutBack(p));
        acc.opacity *= clamp(p * 2.2, 0, 1);
        break;
      case 'bounce':
        acc.ty -= (1 - easeOutBounce(p)) * 28;
        acc.scale *= lerp(0.86, 1.0, easeOutBounce(p));
        acc.opacity *= clamp(p * 2.2, 0, 1);
        break;
      default:
        break;
    }
  }

  function evalAnimations(clip, localT, dur) {
    const acc = { tx: 0, ty: 0, scale: 1, rot: 0, opacity: 1 };
    const aIn = String(clip.anim_in || 'none').toLowerCase();
    const aOut = String(clip.anim_out || 'none').toLowerCase();
    const aLoop = String(clip.anim_loop || 'none').toLowerCase();

    if (aIn !== 'none') {
      const dIn = clamp(Number(clip.anim_in_dur ?? 0.45), 0.05, Math.max(0.05, dur));
      if (localT < dIn) applySingleAnim(aIn, clamp(localT / dIn, 0, 1), acc, false);
    }
    if (aOut !== 'none') {
      const dOut = clamp(Number(clip.anim_out_dur ?? 0.45), 0.05, Math.max(0.05, dur));
      const rem = dur - localT;
      if (rem < dOut) applySingleAnim(aOut, clamp(rem / dOut, 0, 1), acc, true);
    }
    if (aLoop === 'pulse') {
      acc.scale *= 1 + Math.sin(localT * 3.6) * 0.045;
    } else if (aLoop === 'float') {
      acc.ty += Math.sin(localT * 2.1) * 2.6;
      acc.rot += Math.sin(localT * 1.4) * 0.9;
    } else if (aLoop === 'slow_zoom') {
      acc.scale *= 1 + clamp(localT / Math.max(0.1, dur), 0, 1) * 0.14;
    }
    return acc;
  }

  // --- Masks (circle, rect, rounded, split, mirror, star) ---
  function starPolygonPoints(cx, cy, outerR, innerR) {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const a = (Math.PI / 5) * i - Math.PI / 2;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    return pts;
  }

  function buildSvgMaskUrl(key, innerMarkup, blurStd) {
    const cacheKey = `${key}|${blurStd.toFixed(1)}`;
    if (svgMaskCache.has(cacheKey)) return svgMaskCache.get(cacheKey);
    const filterDef = blurStd > 0.2 ? `<defs><filter id="b"><feGaussianBlur stdDeviation="${blurStd.toFixed(2)}"/></filter></defs>` : '';
    const fAttr = blurStd > 0.2 ? ' filter="url(#b)"' : '';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none">${filterDef}<g${fAttr}>${innerMarkup}</g></svg>`;
    const url = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
    if (svgMaskCache.size > 60) svgMaskCache.clear();
    svgMaskCache.set(cacheKey, url);
    return url;
  }

  function applyMask(el, maskSpec) {
    if (!maskSpec || maskSpec === 'none' || (typeof maskSpec === 'object' && (!maskSpec.type && !maskSpec.shape && !maskSpec.kind || (maskSpec.type || maskSpec.shape || maskSpec.kind) === 'none'))) {
      setStyle(el, 'clipPath', 'none');
      setStyle(el, 'maskImage', 'none');
      setStyle(el, 'webkitMaskImage', 'none');
      return;
    }
    const obj = typeof maskSpec === 'string' ? { type: maskSpec } : maskSpec;
    const type = String(obj.shape || obj.type || obj.kind || 'none').toLowerCase();
    const rawSize = Number(obj.size ?? 0.85);
    const size = clamp(Number.isFinite(rawSize) ? (rawSize > 1.5 ? rawSize / 100 : rawSize) : 0.85, 0.1, 1.5);
    const feather = normUnit(obj.feather, 0);
    const invert = !!obj.invert;

    if (type === 'circle') {
      const rPct = size * 46;
      if (!invert && feather < 0.01) {
        setStyle(el, 'clipPath', `circle(${rPct.toFixed(1)}% at 50% 50%)`);
        setStyle(el, 'maskImage', 'none');
        setStyle(el, 'webkitMaskImage', 'none');
      } else {
        const fPct = Math.max(0.5, feather * 28);
        const rIn = Math.max(0, rPct - fPct * 0.5).toFixed(1);
        const rOut = (rPct + fPct * 0.5).toFixed(1);
        const c1 = invert ? 'transparent' : 'black';
        const c2 = invert ? 'black' : 'transparent';
        const g = `radial-gradient(circle at 50% 50%, ${c1} ${rIn}%, ${c2} ${rOut}%)`;
        setStyle(el, 'clipPath', 'none');
        setStyle(el, 'maskImage', g);
        setStyle(el, 'webkitMaskImage', g);
        setStyle(el, 'maskSize', '100% 100%');
        setStyle(el, 'webkitMaskSize', '100% 100%');
      }
      return;
    }

    if (type === 'split') {
      const pos = clamp(size * 55, 8, 92);
      const fw = feather * 24;
      const p1 = clamp(pos - fw * 0.5, 0, 100).toFixed(1);
      const p2 = clamp(pos + fw * 0.5, 0, 100).toFixed(1);
      const c1 = invert ? 'transparent' : 'black';
      const c2 = invert ? 'black' : 'transparent';
      const g = `linear-gradient(to right, ${c1} ${p1}%, ${c2} ${p2}%)`;
      setStyle(el, 'clipPath', 'none');
      setStyle(el, 'maskImage', g);
      setStyle(el, 'webkitMaskImage', g);
      return;
    }

    if (type === 'mirror') {
      const half = clamp(size * 34, 6, 52);
      const fw = feather * 18;
      const l1 = clamp(50 - half - fw * 0.5, 0, 100).toFixed(1);
      const l2 = clamp(50 - half + fw * 0.5, 0, 100).toFixed(1);
      const r1 = clamp(50 + half - fw * 0.5, 0, 100).toFixed(1);
      const r2 = clamp(50 + half + fw * 0.5, 0, 100).toFixed(1);
      const bg = invert ? 'black' : 'transparent';
      const fg = invert ? 'transparent' : 'black';
      const g = `linear-gradient(to right, ${bg} ${l1}%, ${fg} ${l2}%, ${fg} ${r1}%, ${bg} ${r2}%)`;
      setStyle(el, 'clipPath', 'none');
      setStyle(el, 'maskImage', g);
      setStyle(el, 'webkitMaskImage', g);
      return;
    }

    if (type === 'rect' || type === 'rounded') {
      const half = clamp(size * 45, 8, 50);
      const m = Math.max(0, 50 - half);
      const rad = type === 'rounded' ? Math.min(18, half * 0.28) : 0;
      if (!invert && feather < 0.01) {
        const rr = rad > 0 ? ` round ${rad.toFixed(1)}%` : '';
        setStyle(el, 'clipPath', `inset(${m.toFixed(1)}% ${m.toFixed(1)}% ${m.toFixed(1)}% ${m.toFixed(1)}%${rr})`);
        setStyle(el, 'maskImage', 'none');
        setStyle(el, 'webkitMaskImage', 'none');
      } else {
        const bg = invert ? '#fff' : '#000';
        const fg = invert ? '#000' : '#fff';
        const markup = `<rect width="100" height="100" fill="${bg}"/><rect x="${m.toFixed(1)}" y="${m.toFixed(1)}" width="${(half * 2).toFixed(1)}" height="${(half * 2).toFixed(1)}" rx="${rad.toFixed(1)}" ry="${rad.toFixed(1)}" fill="${fg}"/>`;
        const url = buildSvgMaskUrl(`${type}_${m.toFixed(1)}_${invert}`, markup, feather * 9);
        setStyle(el, 'clipPath', 'none');
        setStyle(el, 'maskImage', url);
        setStyle(el, 'webkitMaskImage', url);
        setStyle(el, 'maskSize', '100% 100%');
        setStyle(el, 'webkitMaskSize', '100% 100%');
      }
      return;
    }

    if (type === 'star') {
      const outer = clamp(size * 46, 12, 68);
      const inner = outer * 0.42;
      const pts = starPolygonPoints(50, 50, outer, inner);
      if (!invert && feather < 0.01) {
        const poly = pts.map(([x, y]) => `${x.toFixed(1)}% ${y.toFixed(1)}%`).join(', ');
        setStyle(el, 'clipPath', `polygon(${poly})`);
        setStyle(el, 'maskImage', 'none');
        setStyle(el, 'webkitMaskImage', 'none');
      } else {
        const bg = invert ? '#fff' : '#000';
        const fg = invert ? '#000' : '#fff';
        const pStr = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
        const markup = `<rect width="100" height="100" fill="${bg}"/><polygon points="${pStr}" fill="${fg}"/>`;
        const url = buildSvgMaskUrl(`star_${outer.toFixed(1)}_${invert}`, markup, feather * 8);
        setStyle(el, 'clipPath', 'none');
        setStyle(el, 'maskImage', url);
        setStyle(el, 'webkitMaskImage', url);
        setStyle(el, 'maskSize', '100% 100%');
        setStyle(el, 'webkitMaskSize', '100% 100%');
      }
      return;
    }

    setStyle(el, 'clipPath', 'none');
    setStyle(el, 'maskImage', 'none');
    setStyle(el, 'webkitMaskImage', 'none');
  }

  // --- Canvas Background (black | color | blur) ---
  function applyCanvasBackground(shot, mediaEl, sourceKey) {
    ensureFxLayers();
    const mode = String(shot.bg_mode || S.state.project?.bg_mode || 'black').toLowerCase();
    if (mode === 'color') {
      setStyle(stageEl, 'background', shot.bg_color || S.state.project?.bg_color || '#0b0d10');
      setStyle(bgBlurDiv, 'display', 'none');
      return true; // active media background should be transparent
    }
    if (mode === 'blur') {
      setStyle(stageEl, 'background', '#0b0d10');
      setStyle(bgBlurDiv, 'display', 'block');
      const now = performance.now();
      const canDraw = mediaEl && (
        (mediaEl.tagName === 'IMG' && mediaEl.complete && mediaEl.naturalWidth > 0) ||
        (mediaEl.tagName === 'VIDEO' && mediaEl.readyState >= 2)
      );
      if (canDraw && bgCtx && (sourceKey !== lastBgDrawKey || now - lastBgDrawTs > 85)) {
        try {
          bgCtx.drawImage(mediaEl, 0, 0, bgCanvas.width, bgCanvas.height);
          lastBgDrawTs = now;
          lastBgDrawKey = sourceKey;
        } catch {}
      }
      return true;
    }
    setStyle(stageEl, 'background', '#000');
    setStyle(bgBlurDiv, 'display', 'none');
    return false;
  }

  // --- Apply complete visual customization to a media element ---
  function applyClipVisuals(el, clip, localT, dur, opts = {}) {
    const { isPhoto = false, isPip = false, isTransparentBg = false, transition = null, fadeOpacity = 1 } = opts;
    const ev = evalClipPropsSafe(clip, localT, dur);

    const hasExplicitScale =
      clip.scale_x !== undefined || clip.scale_y !== undefined ||
      ev.scale_x !== undefined || ev.scale_y !== undefined;

    let sx = ev.scale_x ?? ev.zoom ?? clip.zoom ?? 1;
    let sy = ev.scale_y ?? ev.zoom ?? clip.zoom ?? 1;
    if (isPhoto && !hasExplicitScale && !clip.keyframes) {
      const kb = 1.0 + clamp(localT / Math.max(0.1, dur), 0, 1) * ((ev.zoom ?? clip.zoom ?? 1.06) - 1.0);
      sx = kb; sy = kb;
    }

    // Legacy pan_x/pan_y fallback mapped to pos_x/pos_y
    let px = ev.pos_x !== undefined ? ev.pos_x : (clip.pan_x ? -clip.pan_x * 0.3 : 0);
    let py = ev.pos_y !== undefined ? ev.pos_y : (clip.pan_y ? -clip.pan_y * 0.3 : 0);
    let rot = Number(ev.rotate_deg ?? 0);
    let opacity = clamp(Number(ev.opacity ?? 1), 0, 1);

    const anim = isPip ? { tx: 0, ty: 0, scale: 1, rot: 0, opacity: 1 } : evalAnimations(clip, localT, dur);
    const fxClip = (!isPip && currentAdj) ? mergeClipWithAdjustment(clip, currentAdj) : clip;
    const fx = buildFilterAndFx(fxClip, localT, dur);
    const tr = isPip ? null : transition;

    const finalSx = sx * anim.scale * (tr ? tr.scale : 1) * (clip.flip_h ? -1 : 1);
    const finalSy = sy * anim.scale * (tr ? tr.scale : 1) * (clip.flip_v ? -1 : 1);
    const finalTx = px * 50 + anim.tx + fx.shakeX + (tr ? tr.txPct : 0);
    const finalTy = py * 50 + anim.ty + fx.shakeY;
    const finalRot = rot + anim.rot + fx.shakeRot;
    const finalOpacity = clamp(opacity * anim.opacity * fadeOpacity * (tr ? tr.opacity : 1), 0, 1);

    const isIdentity =
      Math.abs(finalTx) < 0.02 && Math.abs(finalTy) < 0.02 &&
      Math.abs(finalRot) < 0.05 &&
      Math.abs(finalSx - 1) < 0.002 && Math.abs(finalSy - 1) < 0.002;
    const tf = isIdentity
      ? 'translateZ(0)'
      : `translate3d(${finalTx.toFixed(2)}%, ${finalTy.toFixed(2)}%, 0) rotate(${finalRot.toFixed(2)}deg) scale(${finalSx.toFixed(4)}, ${finalSy.toFixed(4)})`;

    setStyle(el, 'transform', tf);
    setStyle(el, 'opacity', finalOpacity.toFixed(3));
    setStyle(el, 'mixBlendMode', clip.blend_mode || 'normal');
    setStyle(el, 'filter', fx.filter);
    if (!isPip) {
      const needsClearBg = isTransparentBg || finalOpacity < 0.995 || (clip.blend_mode && clip.blend_mode !== 'normal') || !!clip.mask || !!tr?.clipPath;
      setStyle(el, 'background', needsClearBg ? 'transparent' : '#000');
    }
    applyMask(el, clip.mask);
    // Override clipPath only during active wipe transition; applyMask resets it cleanly once localT >= transition_dur
    if (tr?.clipPath) setStyle(el, 'clipPath', tr.clipPath);

    if (!isPip) applyFxOverlays(fx);
    return { sx, sy, px, py, rot, opacity, fx };
  }

  // --- Interactive On-Canvas Transform Box ---
  function getFittedMediaRect(mediaEl) {
    const sw = stageEl.clientWidth || 1;
    const sh = stageEl.clientHeight || 1;
    const mw = mediaEl?.tagName === 'IMG' ? mediaEl.naturalWidth : (mediaEl?.videoWidth || 0);
    const mh = mediaEl?.tagName === 'IMG' ? mediaEl.naturalHeight : (mediaEl?.videoHeight || 0);
    if (!mw || !mh) return { w: sw, h: sh };
    const sr = sw / sh, mr = mw / mh;
    if (mr > sr) return { w: sw, h: sw / mr };
    return { w: sh * mr, h: sh };
  }

  function updateTransformBox() {
    ensureFxLayers();
    if (!tBox) return;
    if (isDraggingTBox) return;
    const sel = S.state.selected;
    if (S.state.playing || activeInsert || !sel) {
      setStyle(tBox, 'display', 'none');
      return;
    }

    // Text overlay transform box (4 corner resize handles + top rotate handle + move)
    if (sel.type === 'text') {
      const tx = (S.state.project?.texts || []).find(k => k.id === sel.id);
      const tEl = tx ? textNodeMap.get(tx.id) : null;
      if (!tx || !tEl || !tEl.isConnected || tEl.style.display === 'none') {
        setStyle(tBox, 'display', 'none');
        return;
      }
      const sw = stageEl.clientWidth || 1;
      const sh = stageEl.clientHeight || 1;
      const sc = clamp(Number(tx.scale ?? 1), 0.1, 4.0);
      const bw = Math.max(28, (tEl.offsetWidth || 60) * sc);
      const bh = Math.max(20, (tEl.offsetHeight || 28) * sc);
      const cx = sw * (tx.x_pct ?? 0.5);
      const cy = sh * (tx.y_pct ?? 0.85);
      const rot = Number(tx.rotate_deg ?? tx.rotate ?? 0);
      setStyle(tBox, 'display', 'block');
      setStyle(tBox, 'zIndex', '8');
      setStyle(tBox, 'left', (cx - bw * 0.5).toFixed(1) + 'px');
      setStyle(tBox, 'top', (cy - bh * 0.5).toFixed(1) + 'px');
      setStyle(tBox, 'width', bw.toFixed(1) + 'px');
      setStyle(tBox, 'height', bh.toFixed(1) + 'px');
      setStyle(tBox, 'transform', Math.abs(rot) > 0.05 ? `rotate(${rot.toFixed(2)}deg)` : 'none');
      return;
    }

    const info = currentShotInfo;
    const show = !!info && sel.type === 'shot' && sel.id === info.shot.id;
    if (!show) {
      setStyle(tBox, 'display', 'none');
      return;
    }
    const s = info.shot;
    const eff = effectiveShotMedia(s);
    const mediaEl = eff.isImg ? imgStage : curVid();
    const fit = getFittedMediaRect(mediaEl);
    const ev = currentEvalProps || { sx: s.scale_x ?? s.zoom ?? 1, sy: s.scale_y ?? s.zoom ?? 1, px: s.pos_x ?? 0, py: s.pos_y ?? 0, rot: s.rotate_deg ?? 0 };
    const sw = stageEl.clientWidth || 1;
    const sh = stageEl.clientHeight || 1;
    const bw = fit.w * Math.max(0.05, Math.abs(ev.sx));
    const bh = fit.h * Math.max(0.05, Math.abs(ev.sy));
    const cx = sw * 0.5 + ev.px * 0.5 * sw;
    const cy = sh * 0.5 + ev.py * 0.5 * sh;

    setStyle(tBox, 'display', 'block');
    setStyle(tBox, 'zIndex', '6');
    setStyle(tBox, 'left', (cx - bw * 0.5).toFixed(1) + 'px');
    setStyle(tBox, 'top', (cy - bh * 0.5).toFixed(1) + 'px');
    setStyle(tBox, 'width', bw.toFixed(1) + 'px');
    setStyle(tBox, 'height', bh.toFixed(1) + 'px');
    setStyle(tBox, 'transform', Math.abs(ev.rot) > 0.05 ? `rotate(${ev.rot.toFixed(2)}deg)` : 'none');
  }

  function wireTransformBoxDrag() {
    tBox.addEventListener('mousedown', e => {
      if (S.state.playing) return;
      const sel = S.state.selected;

      // Handle on-canvas drag / corner resize / rotate for selected TEXT overlays
      if (sel && sel.type === 'text') {
        const tx = (S.state.project?.texts || []).find(k => k.id === sel.id);
        const tEl = tx ? textNodeMap.get(tx.id) : null;
        if (!tx || !tEl) return;
        if (S.state.lockedLanes.has(tx.lane || 'ov_text')) {
          S.showToast?.('Text lane is locked');
          return;
        }
        e.stopPropagation();
        e.preventDefault();
        const role = e.target.dataset?.role || '';
        const corner = e.target.dataset?.corner || '';
        const mode = role === 'rotate' ? 'rotate' : (corner ? 'scale' : 'move');
        const rect = stageEl.getBoundingClientRect();
        const sw = Math.max(1, rect.width), sh = Math.max(1, rect.height);
        const sx0 = e.clientX, sy0 = e.clientY;
        const startX = tx.x_pct ?? 0.5, startY = tx.y_pct ?? 0.85;
        const startSize = Number(tx.size) || 46;
        const startScale = Number(tx.scale ?? 1);
        const startRot = Number(tx.rotate_deg ?? tx.rotate ?? 0);
        const cxClient = rect.left + sw * startX;
        const cyClient = rect.top + sh * startY;
        const startDist = Math.max(12, Math.hypot(sx0 - cxClient, sy0 - cyClient));
        const startAngle = Math.atan2(sy0 - cyClient, sx0 - cxClient) * (180 / Math.PI);
        const guideX = document.getElementById('tbox-guide-x');
        const guideY = document.getElementById('tbox-guide-y');
        const setGuide = (el, pct) => {
          if (!el) return;
          if (pct === null) { el.style.display = 'none'; return; }
          el.style.display = 'block';
          if (el.classList.contains('v')) el.style.left = `${(pct * 100).toFixed(2)}%`;
          else el.style.top = `${(pct * 100).toFixed(2)}%`;
        };
        let nextX = startX, nextY = startY, nextSize = startSize, nextRot = startRot, moved = false;
        isDraggingTBox = true;
        S.acquireDragLease?.();

        const onMove = ev => {
          moved = true;
          if (mode === 'move') {
            let rx = clamp(startX + (ev.clientX - sx0) / sw, 0.04, 0.96);
            let ry = clamp(startY + (ev.clientY - sy0) / sh, 0.04, 0.96);
            let gX = null, gY = null;
            if (!ev.altKey) {
              if (Math.abs(rx - 0.5) <= 0.018) { rx = 0.5; gX = 0.5; }
              if (Math.abs(ry - 0.5) <= 0.018) { ry = 0.5; gY = 0.5; }
            }
            nextX = +rx.toFixed(3); nextY = +ry.toFixed(3);
            tx.x_pct = nextX; tx.y_pct = nextY;
            tEl.style.left = (nextX * 100) + '%';
            tEl.style.top = (nextY * 100) + '%';
            setGuide(guideX, gX); setGuide(guideY, gY);
          } else if (mode === 'rotate') {
            const ang = Math.atan2(ev.clientY - cyClient, ev.clientX - cxClient) * (180 / Math.PI);
            let r = startRot + (ang - startAngle);
            while (r > 180) r -= 360;
            while (r < -180) r += 360;
            if (ev.shiftKey) r = Math.round(r / 15) * 15;
            else if (!ev.altKey) {
              for (const snap of [-180, -90, 0, 90, 180]) {
                if (Math.abs(r - snap) <= 3.5) { r = snap; break; }
              }
            }
            nextRot = +r.toFixed(1);
            tx.rotate_deg = nextRot;
            setGuide(guideX, Math.abs(nextRot) < 0.1 ? 0.5 : null);
            setGuide(guideY, Math.abs(nextRot) < 0.1 ? 0.5 : null);
          } else {
            // Corner drag resizes crisp font size directly!
            const curDist = Math.hypot(ev.clientX - cxClient, ev.clientY - cyClient);
            const ratio = curDist / startDist;
            nextSize = Math.round(clamp(startSize * ratio, 14, 220));
            tx.size = nextSize;
            tEl.style.fontSize = Math.max(12, Math.round(nextSize * 0.42)) + 'px';
            setGuide(guideX, null); setGuide(guideY, null);
          }
          updateTextAnimations(S.state.playhead, [tx]);
          isDraggingTBox = false;
          updateTransformBox();
          isDraggingTBox = true;
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          setGuide(guideX, null); setGuide(guideY, null);
          isDraggingTBox = false;
          S.releaseDragLease?.();
          if (!moved) return;
          // Restore prior values briefly so S.mutate records a clean undo snapshot
          tx.x_pct = startX; tx.y_pct = startY; tx.size = startSize; tx.rotate_deg = startRot;
          S.mutate(p => {
            const target = (p.texts || []).find(k => k.id === tx.id);
            if (!target) return;
            target.x_pct = nextX;
            target.y_pct = nextY;
            target.size = nextSize;
            target.rotate_deg = nextRot;
            delete target.rotate;
          }, 'edit');
          updateTransformBox();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return;
      }

      const info = currentShotInfo;
      if (!info) return;
      const s = info.shot;
      if (S.state.lockedLanes.has(s.lane || 'main')) {
        S.showToast?.('Track is locked');
        return;
      }
      e.stopPropagation();
      e.preventDefault();
      const role = e.target.dataset?.role || '';
      const corner = e.target.dataset?.corner || '';
      const mode = role === 'rotate' ? 'rotate' : (corner ? 'scale' : 'move');
      const rect = stageEl.getBoundingClientRect();
      const sw = Math.max(1, rect.width), sh = Math.max(1, rect.height);
      const eff = effectiveShotMedia(s);
      const mediaEl = eff.isImg ? imgStage : curVid();
      const fit = getFittedMediaRect(mediaEl);
      const origEv = currentEvalProps || { sx: s.scale_x ?? s.zoom ?? 1, sy: s.scale_y ?? s.zoom ?? 1, px: s.pos_x ?? 0, py: s.pos_y ?? 0, rot: s.rotate_deg ?? 0 };
      // Snapshot pre-drag properties (and keyframes) on the shot so undo captures true prior state
      const hadPosX = Object.prototype.hasOwnProperty.call(s, 'pos_x');
      const hadPosY = Object.prototype.hasOwnProperty.call(s, 'pos_y');
      const hadScaleX = Object.prototype.hasOwnProperty.call(s, 'scale_x');
      const hadScaleY = Object.prototype.hasOwnProperty.call(s, 'scale_y');
      const hadRot = Object.prototype.hasOwnProperty.call(s, 'rotate_deg');
      const hadKfs = Object.prototype.hasOwnProperty.call(s, 'keyframes');
      const rawPosX = s.pos_x, rawPosY = s.pos_y, rawScaleX = s.scale_x, rawScaleY = s.scale_y, rawRot = s.rotate_deg;
      const rawKfsJson = hadKfs ? JSON.stringify(s.keyframes) : null;
      const sx0 = e.clientX, sy0 = e.clientY;
      const startScaleX = Math.max(0.1, origEv.sx);
      const startScaleY = Math.max(0.1, origEv.sy);
      const startPosX = origEv.px;
      const startPosY = origEv.py;
      const startRot = Number(origEv.rot) || 0;
      const cxClient = rect.left + sw * 0.5 + startPosX * 0.5 * sw;
      const cyClient = rect.top + sh * 0.5 + startPosY * 0.5 * sh;
      // Use exact cursor distance from clip center so corner resize tracks 1:1 with zero jump
      const startDist = Math.hypot(sx0 - cxClient, sy0 - cyClient) || Math.hypot((fit.w * startScaleX) * 0.5, (fit.h * startScaleY) * 0.5) || 1;
      const startAngle = Math.atan2(sy0 - cyClient, sx0 - cxClient) * (180 / Math.PI);
      const dragLocalT = S.round2(Math.max(0, (S.state.playhead || 0) - info.start));
      const hasKfTrack = prop => !!(s.keyframes && typeof s.keyframes === 'object' && !Array.isArray(s.keyframes) && Array.isArray(s.keyframes[prop]) && s.keyframes[prop].length > 0);
      const upsertKfVal = (obj, prop, locT, val) => {
        if (!obj.keyframes || !Array.isArray(obj.keyframes[prop]) || !obj.keyframes[prop].length) return false;
        const arr = obj.keyframes[prop];
        const idx = arr.findIndex(k => Math.abs((Number(k.t) || 0) - locT) <= 0.10);
        if (idx >= 0) arr[idx] = { ...arr[idx], v: val };
        else { arr.push({ t: locT, v: val }); arr.sort((a, b) => Number(a.t) - Number(b.t)); }
        return true;
      };
      const guideX = document.getElementById('tbox-guide-x');
      const guideY = document.getElementById('tbox-guide-y');
      const setGuide = (el, pct) => {
        if (!el) return;
        if (pct === null) { el.style.display = 'none'; return; }
        el.style.display = 'block';
        if (el.classList.contains('v')) el.style.left = `${(pct * 100).toFixed(2)}%`;
        else el.style.top = `${(pct * 100).toFixed(2)}%`;
      };
      isDraggingTBox = true;
      S.acquireDragLease?.();

      let nextPx = startPosX, nextPy = startPosY, nextSx = startScaleX, nextSy = startScaleY, nextRot = startRot;
      const kfSx = hasKfTrack('scale_x'), kfSy = hasKfTrack('scale_y');
      const kfPx = hasKfTrack('pos_x'), kfPy = hasKfTrack('pos_y');
      const kfRot = hasKfTrack('rotate_deg');

      const onMove = ev => {
        let gX = null, gY = null;
        if (mode === 'move') {
          let rawPx = clamp(startPosX + ((ev.clientX - sx0) / (sw * 0.5)), -1, 1);
          let rawPy = clamp(startPosY + ((ev.clientY - sy0) / (sh * 0.5)), -1, 1);
          // Shift locks drag strictly to the dominant X or Y axis
          if (ev.shiftKey) {
            if (Math.abs(ev.clientX - sx0) >= Math.abs(ev.clientY - sy0)) rawPy = startPosY;
            else rawPx = startPosX;
          }
          if (!ev.altKey) {
            const halfW = (fit.w * Math.abs(startScaleX) * 0.5) / (sw * 0.5);
            const halfH = (fit.h * Math.abs(startScaleY) * 0.5) / (sh * 0.5);
            const edgeX = Math.max(0, 1 - halfW);
            const edgeY = Math.max(0, 1 - halfH);
            const thresh = 0.032;
            const candsX = [{ p: 0, line: 0.5 }, { p: -edgeX, line: 0.0 }, { p: edgeX, line: 1.0 }];
            const candsY = [{ p: 0, line: 0.5 }, { p: -edgeY, line: 0.0 }, { p: edgeY, line: 1.0 }];
            let bestX = null;
            for (const c of candsX) {
              const d = Math.abs(rawPx - c.p);
              if (d <= thresh && (!bestX || d < bestX.d)) bestX = { ...c, d };
            }
            let bestY = null;
            for (const c of candsY) {
              const d = Math.abs(rawPy - c.p);
              if (d <= thresh && (!bestY || d < bestY.d)) bestY = { ...c, d };
            }
            if (bestX) { rawPx = bestX.p; gX = bestX.line; }
            if (bestY) { rawPy = bestY.p; gY = bestY.line; }
          }
          nextPx = +rawPx.toFixed(3);
          nextPy = +rawPy.toFixed(3);
          s.pos_x = nextPx; s.pos_y = nextPy;
          if (kfPx) { s.keyframes = JSON.parse(rawKfsJson); upsertKfVal(s, 'pos_x', dragLocalT, nextPx); }
          if (kfPy) { if (!kfPx) s.keyframes = JSON.parse(rawKfsJson); upsertKfVal(s, 'pos_y', dragLocalT, nextPy); }
          setGuide(guideX, gX); setGuide(guideY, gY);
        } else if (mode === 'rotate') {
          const ang = Math.atan2(ev.clientY - cyClient, ev.clientX - cxClient) * (180 / Math.PI);
          let r = startRot + (ang - startAngle);
          while (r > 180) r -= 360;
          while (r < -180) r += 360;
          if (ev.shiftKey) r = Math.round(r / 15) * 15;
          else if (!ev.altKey) {
            for (const snap of [-180, -90, 0, 90, 180]) {
              if (Math.abs(r - snap) <= 3.5) { r = snap; break; }
            }
          }
          nextRot = +r.toFixed(1);
          s.rotate_deg = nextRot;
          if (kfRot) { s.keyframes = JSON.parse(rawKfsJson); upsertKfVal(s, 'rotate_deg', dragLocalT, nextRot); }
          setGuide(guideX, Math.abs(nextRot) < 0.1 || Math.abs(Math.abs(nextRot) - 90) < 0.1 ? 0.5 : null);
          setGuide(guideY, Math.abs(nextRot) < 0.1 || Math.abs(Math.abs(nextRot) - 180) < 0.1 ? 0.5 : null);
        } else {
          if (ev.shiftKey) {
            const dx = (ev.clientX - sx0) * (corner.includes('w') ? -1 : 1);
            const dy = (ev.clientY - sy0) * (corner.includes('n') ? -1 : 1);
            nextSx = clamp(+(startScaleX + (dx * 2) / Math.max(1, fit.w)).toFixed(3), 0.1, 4.0);
            nextSy = clamp(+(startScaleY + (dy * 2) / Math.max(1, fit.h)).toFixed(3), 0.1, 4.0);
          } else {
            const curDist = Math.hypot(ev.clientX - cxClient, ev.clientY - cyClient);
            const ratio = curDist / Math.max(8, startDist);
            nextSx = clamp(+(startScaleX * ratio).toFixed(3), 0.1, 4.0);
            nextSy = clamp(+(startScaleY * ratio).toFixed(3), 0.1, 4.0);
            if (!ev.altKey && Math.abs(nextSx - 1) <= 0.025) { nextSx = 1; nextSy = 1; }
          }
          s.scale_x = nextSx; s.scale_y = nextSy;
          if (kfSx || kfSy) {
            s.keyframes = JSON.parse(rawKfsJson);
            if (kfSx) upsertKfVal(s, 'scale_x', dragLocalT, nextSx);
            if (kfSy) upsertKfVal(s, 'scale_y', dragLocalT, nextSy);
          }
          setGuide(guideX, null); setGuide(guideY, null);
        }
        const dur = Math.max(0.1, info.end - info.start);
        const localT = S.state.playhead - info.start;
        const ckVisible = isChromaEnabled(s) && ckCanvas && ckCanvas.style.display !== 'none';
        const underVisible = !!(curUnder() && curUnder().style.display !== 'none');
        const visualTarget = ckVisible ? ckCanvas : mediaEl;
        const trState = evalTransition(s, localT, dur);
        currentEvalProps = applyClipVisuals(visualTarget, s, localT, dur, {
          isPhoto: eff.isImg,
          isTransparentBg: underVisible || ckVisible || eff.isCutout || (s.bg_mode || S.state.project?.bg_mode || 'black') !== 'black',
          transition: trState,
        });
        if (underVisible && eff.isImg) {
          const curF = visualTarget.style.filter;
          const shd = 'drop-shadow(0 18px 34px rgba(0,0,0,0.68))';
          setStyle(visualTarget, 'filter', (curF && curF !== 'none') ? `${curF} ${shd}` : shd);
        }
        isDraggingTBox = false;
        updateTransformBox();
        isDraggingTBox = true;
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        isDraggingTBox = false;
        setGuide(guideX, null); setGuide(guideY, null);
        S.releaseDragLease?.();
        // Restore original values (and keyframes) before S.mutate() so pushUndo() records the pre-drag snapshot
        if (hadPosX) s.pos_x = rawPosX; else delete s.pos_x;
        if (hadPosY) s.pos_y = rawPosY; else delete s.pos_y;
        if (hadScaleX) s.scale_x = rawScaleX; else delete s.scale_x;
        if (hadScaleY) s.scale_y = rawScaleY; else delete s.scale_y;
        if (hadRot) s.rotate_deg = rawRot; else delete s.rotate_deg;
        if (hadKfs) s.keyframes = JSON.parse(rawKfsJson); else delete s.keyframes;
        const shotId = s.id;
        if (mode === 'move') {
          S.mutate(p => {
            const tgt = p.shots.find(x => x.id === shotId);
            if (!tgt) return;
            tgt.pos_x = nextPx; tgt.pos_y = nextPy;
            if (kfPx) upsertKfVal(tgt, 'pos_x', dragLocalT, nextPx);
            if (kfPy) upsertKfVal(tgt, 'pos_y', dragLocalT, nextPy);
          }, 'edit');
        } else if (mode === 'rotate') {
          S.mutate(p => {
            const tgt = p.shots.find(x => x.id === shotId);
            if (!tgt) return;
            tgt.rotate_deg = nextRot;
            if (kfRot) upsertKfVal(tgt, 'rotate_deg', dragLocalT, nextRot);
          }, 'edit');
        } else {
          S.mutate(p => {
            const tgt = p.shots.find(x => x.id === shotId);
            if (!tgt) return;
            tgt.scale_x = nextSx; tgt.scale_y = nextSy;
            if (kfSx) upsertKfVal(tgt, 'scale_x', dragLocalT, nextSx);
            if (kfSy) upsertKfVal(tgt, 'scale_y', dragLocalT, nextSy);
          }, 'edit');
        }
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  // --- PiP (with per-clip overrides falling back to global project.pip_style) ---
  function resolvePipGeom(pipClip) {
    const ps = S.state.project?.pip_style || { x_pct: 0.749, y_pct: 0.031, w_pct: 0.233, h_pct: 0.233, border_px: 0, border_color: '#f6f4ee', radius: 0 };
    const pickNum = (v, fb) => (v !== undefined && v !== null && Number.isFinite(Number(v))) ? Number(v) : Number(fb);
    return {
      x_pct: pickNum(pipClip?.x_pct, ps.x_pct ?? 0.749),
      y_pct: pickNum(pipClip?.y_pct, ps.y_pct ?? 0.031),
      w_pct: pickNum(pipClip?.w_pct, ps.w_pct ?? 0.233),
      h_pct: pickNum(pipClip?.h_pct, ps.h_pct ?? 0.233),
      border_px: pickNum(pipClip?.border_px, ps.border_px ?? 0),
      border_color: (pipClip && pipClip.border_color) || ps.border_color || '#f6f4ee',
      radius: pickNum(pipClip?.radius, ps.radius ?? 0),
      opacity: pickNum(pipClip?.opacity, ps.opacity ?? 1),
      flip_h: !!(pipClip?.flip_h ?? ps.flip_h),
    };
  }

  function normalizePipVisualClip(pipClip) {
    if (!pipClip) return null;
    const ps = S.state.project?.pip_style || {};
    const out = { ...pipClip };
    if (out.opacity === undefined && ps.opacity !== undefined) out.opacity = Number(ps.opacity);
    if (out.flip_h === undefined && ps.flip_h !== undefined) out.flip_h = !!ps.flip_h;
    // Avoid double-scaling when per-clip w_pct/h_pct already encodes size
    if (pipClip.scale !== undefined && pipClip.scale !== null && pipClip.w_pct === undefined) {
      if (out.scale_x === undefined) out.scale_x = Number(pipClip.scale);
      if (out.scale_y === undefined) out.scale_y = Number(pipClip.scale);
    }
    return out;
  }

  function applyPipStyle(pipClip) {
    const g = resolvePipGeom(pipClip);
    const radCss = g.radius > 0 ? `border-radius:${g.radius}px;` : '';
    vidPip.style.cssText = `position:absolute;object-fit:cover;object-position:center 22%;z-index:6;pointer-events:none;left:${g.x_pct*100}%;top:${g.y_pct*100}%;width:${g.w_pct*100}%;height:${g.h_pct*100}%;display:${curPipActive && !activeInsert ? 'block' : 'none'};${radCss}` + (g.border_px > 0 ? `border:${g.border_px}px solid ${g.border_color};` : 'border:none;');
    styleCache.delete(vidPip); // cssText reset invalidates cached inline styles
    pipHandle.style.left = (g.x_pct*100)+'%'; pipHandle.style.top = (g.y_pct*100)+'%';
    pipHandle.style.width = (g.w_pct*100)+'%'; pipHandle.style.height = (g.h_pct*100)+'%';
    if (pipClip) {
      const dur = Math.max(0.1, (pipClip.vo_e || 0) - (pipClip.vo_s || 0));
      const localT = Math.max(0, S.state.playhead - (pipClip.vo_s || 0));
      applyClipVisuals(vidPip, normalizePipVisualClip(pipClip), localT, dur, { isPip: true });
    }
  }

  // --- Video double-buffer helpers ---
  function seekVideoEl(el, targetTime, fastScrub, token) {
    if (el.readyState < 1) return false;
    if (token !== undefined) el.dataset.reqToken = String(token);
    else if (el === curVid()) el.dataset.reqToken = String(previewReqToken);
    try {
      if (fastScrub && typeof el.fastSeek === 'function') el.fastSeek(targetTime);
      else el.currentTime = targetTime;
      return true;
    } catch { return false; }
  }

  function setSlotMedia(slotIdx, targetUrl, targetTime, forceSeek, fastScrub = false, autoDriftSeek = true) {
    const el = slots()[slotIdx];
    const isActive = slotIdx === activeSlot;
    if (curVideoSrc[slotIdx] !== targetUrl) {
      curVideoSrc[slotIdx] = targetUrl;
      pendingVidTime[slotIdx] = targetTime;
      if (isActive) {
        const tok = ++previewReqToken;
        el.dataset.reqToken = String(tok);
        armSyncGuard(250);
      } else {
        // Standby preload must never invalidate the active frame's token
        el.dataset.reqToken = '0';
      }
      el.src = targetUrl;
      return;
    }
    if (el.readyState >= 1) {
      if (forceSeek || (autoDriftSeek && Math.abs(el.currentTime - targetTime) > 0.30)) {
        seekVideoEl(el, targetTime, fastScrub, isActive ? previewReqToken : 0);
      }
    } else {
      pendingVidTime[slotIdx] = targetTime;
    }
  }

  function preloadImage(url) {
    if (!url || preloadedImgs.has(url)) return;
    if (preloadedImgs.size >= 16) {
      const oldest = preloadedImgs.keys().next().value;
      if (oldest) preloadedImgs.delete(oldest);
    }
    const img = new Image();
    img.decoding = 'sync';
    img.src = url;
    if (typeof img.decode === 'function') img.decode().catch(() => {});
    preloadedImgs.set(url, img);
  }

  function preloadUnderlayForShot(tProbe, topShot, topEff) {
    const sbIdx = 1 - underSlot;
    const sbU = underSlots()[sbIdx];
    if (!sbU || !S.shotUnderAt) return;
    const bgModeReq = String(topShot.bg_mode || S.state.project?.bg_mode || 'black').toLowerCase();
    if (bgModeReq === 'color' || bgModeReq === 'blur') return;
    const uInfo = S.shotUnderAt(tProbe, topShot);
    const us = uInfo && uInfo.shot;
    if (!us) return;
    const uEff = us.kind === 'cam' ? { url: camUrl(), isImg: false } : effectiveShotMedia(us);
    if (uEff.isImg) { preloadImage(uEff.url); return; }
    const uSpeed = us.kind === 'cam' ? 1.0 : clamp(Number(us.speed ?? 1), 0.25, 4.0);
    const uBase = us.kind === 'cam' ? S.voToRaw(tProbe) : Math.max(0, (us.in || 0) + Math.max(0, tProbe - uInfo.start) * uSpeed);
    const uLoop = us.kind !== 'cam' && !!us.loop;
    const uDur = (curUnderSrc[sbIdx] === uEff.url && isFinite(sbU.duration) && sbU.duration > 0) ? sbU.duration : 0;
    const uTarget = (uLoop && uDur > 0.1) ? (uBase % uDur) : uBase;
    const uKey = `${uEff.url}|${uTarget.toFixed(1)}`;
    // Already loaded in active underlay at close timestamp? No need to reload standby.
    const actU = curUnder();
    if (curUnderSrc[underSlot] === uEff.url && actU && actU.readyState >= 2 && Math.abs((actU.currentTime || 0) - uTarget) < 1.2) return;
    if (preloadedUnderKey === uKey && curUnderSrc[sbIdx] === uEff.url) return;
    preloadedUnderKey = uKey;
    sbU.muted = true;
    sbU.loop = uLoop;
    if (!sbU.paused) sbU.pause();
    if (curUnderSrc[sbIdx] !== uEff.url) {
      curUnderSrc[sbIdx] = uEff.url;
      pendingUnderTime[sbIdx] = uTarget;
      sbU.src = uEff.url;
    } else if (sbU.readyState >= 1) {
      if (Math.abs((sbU.currentTime || 0) - uTarget) > 0.15) {
        try { sbU.currentTime = uTarget; } catch {}
      }
    } else {
      pendingUnderTime[sbIdx] = uTarget;
    }
  }

  function preloadNextShot(curEnd, curShotId) {
    if (!Number.isFinite(curEnd) || curEnd >= S.totalDuration() - 0.05) return;
    const tProbe = curEnd + 0.05;
    const nextInfo = S.shotAt(tProbe);
    if (!nextInfo || !nextInfo.shot || nextInfo.shot.id === curShotId) return;
    const ns = nextInfo.shot;
    const eff = ns.kind === 'cam' ? { url: camUrl(), isImg: false, isCutout: false } : effectiveShotMedia(ns);
    if (eff.isImg) {
      // Preload image pixels AND any video/photo underlay (e.g. looping pegboard pan)
      preloadImage(eff.url);
      preloadUnderlayForShot(tProbe, ns, eff);
      return;
    }
    const nDur = Math.max(0.1, nextInfo.end - nextInfo.start);
    const offset = Math.max(0, tProbe - nextInfo.start);
    const url = eff.url;
    const hasCurve = ns.kind !== 'cam' && !!getNormalizedSpeedCurve(ns);
    let inT;
    if (ns.kind === 'cam') {
      inT = S.voToRaw(nextInfo.start);
    } else if (ns.reversed) {
      const totalSrcDur = hasCurve ? integrateSpeedCurve(ns, nDur, nDur) : nDur * clamp(Number(ns.speed ?? 1), 0.25, 4.0);
      inT = Math.max(0, (ns.in || 0) + totalSrcDur);
    } else {
      const localOff = Math.max(0, offset - 0.05);
      const curOff = hasCurve ? integrateSpeedCurve(ns, localOff, nDur) : localOff * clamp(Number(ns.speed ?? 1), 0.25, 4.0);
      inT = Math.max(0, (ns.in || 0) + curOff);
    }
    const key = `${url}|${inT.toFixed(1)}`;
    if (preloadedKey !== key) {
      preloadedKey = key;
      const sbIdx = 1 - activeSlot;
      const sb = slots()[sbIdx];
      sb.loop = ns.kind !== 'cam' && !ns.reversed && !!ns.loop;
      if (!sb.paused) sb.pause();
      setSlotMedia(sbIdx, url, inT, true, false);
    }
    // Preload underlay for transparent/scaled/masked video shots too
    const preEv = evalClipPropsSafe(ns, 0, nDur);
    if (shotNeedsUnderlay(ns, eff, preEv, evalTransition(ns, 0, nDur))) {
      preloadUnderlayForShot(tProbe, ns, eff);
    }
  }

  // --- Word-by-Word Karaoke Timing Helper ---
  function getKaraokeWords(tx) {
    const start = Number(tx.start || 0);
    const end = Math.max(start + 0.05, Number(tx.end || start + 0.5));
    if (Array.isArray(tx.words) && tx.words.length) {
      return tx.words.map(it => ({
        w: String(it.w ?? it.word ?? it.text ?? ''),
        s: Number(it.s ?? it.start ?? start),
        e: Number(it.e ?? it.end ?? end),
        br: !!it.br,
      }));
    }
    const raw = String(tx.text || '').trim().split(/\s+/).filter(Boolean);
    if (!raw.length) return [];
    const totalW = raw.reduce((acc, w) => acc + Math.max(1, w.length), 0) || 1;
    const span = end - start;
    let cur = start;
    return raw.map((w, idx) => {
      const share = (Math.max(1, w.length) / totalW) * span;
      const ws = cur;
      const we = idx === raw.length - 1 ? end : cur + share;
      cur = we;
      return { w, s: ws, e: we };
    });
  }

  function updateKaraokeSpans(tx, t) {
    const meta = karaokeMetaMap.get(tx.id);
    if (!meta || !meta.words.length) return;
    const words = meta.words;
    const kStyle = String(tx.karaoke_style || 'highlight').toLowerCase();
    if (kStyle === 'reveal') {
      // Word-by-word cumulative reveal: each word pops in right as spoken and stays in one unified block
      let shownCount = 0;
      for (let i = 0; i < words.length; i++) {
        if (t >= words[i].s) shownCount = i + 1;
      }
      if (meta.activeIdx === shownCount) return;
      for (let i = 0; i < meta.spans.length; i++) {
        const sp = meta.spans[i];
        if (!sp) continue;
        if (i < shownCount) {
          sp.style.opacity = '1';
          sp.style.transform = 'scale(1)';
        } else {
          sp.style.opacity = '0';
          sp.style.transform = 'scale(0.84)';
        }
      }
      meta.activeIdx = shownCount;
      return;
    }

    let idx = -1;
    for (let i = 0; i < words.length; i++) {
      if (t >= words[i].s && t < words[i].e) { idx = i; break; }
    }
    if (idx === -1 && t >= words[words.length - 1].e) idx = words.length - 1;
    if (meta.activeIdx === idx) return;

    const prev = meta.activeIdx;
    if (prev >= 0 && meta.spans[prev]) {
      const pSpan = meta.spans[prev];
      pSpan.classList.remove('active', 'is-active');
      pSpan.style.color = '';
      pSpan.style.backgroundColor = 'transparent';
      pSpan.style.transform = 'none';
      pSpan.style.padding = '0 2px';
    }
    if (idx >= 0 && meta.spans[idx]) {
      const aSpan = meta.spans[idx];
      const kColor = tx.karaoke_color || '#2fb3b3';
      aSpan.classList.add('active', 'is-active');
      if (kStyle === 'pop') {
        aSpan.style.color = kColor;
        aSpan.style.backgroundColor = 'transparent';
        aSpan.style.transform = 'scale(1.18)';
        aSpan.style.padding = '0 2px';
      } else {
        aSpan.style.color = isLightHex(kColor) ? '#0b0d10' : '#f6f4ee';
        aSpan.style.backgroundColor = kColor;
        aSpan.style.transform = 'none';
        aSpan.style.padding = '0 4px';
      }
    }
    meta.activeIdx = idx;
  }

  // --- Enhanced Signature-Cached Text Overlays ---
  function updateTextAnimations(t, active) {
    for (const tx of active) {
      const el = textNodeMap.get(tx.id);
      if (!el) continue;
      if (tx.karaoke) updateKaraokeSpans(tx, t);
      const dur = Math.max(0.1, (tx.end || 0) - (tx.start || 0));
      const localT = t - (tx.start || 0);
      const aIn = String(tx.anim_in || 'none').toLowerCase();
      const aOut = String(tx.anim_out || 'none').toLowerCase();
      const baseOp = clamp(Number(tx.opacity ?? 1), 0, 1);
      const baseRot = Number(tx.rotate_deg || 0);
      const baseScale = clamp(Number(tx.scale ?? 1), 0.1, 5);

      if (aIn === 'none' && aOut === 'none') {
        setStyle(el, 'opacity', baseOp.toFixed(3));
        const rotTf = Math.abs(baseRot) > 0.05 ? ` rotate(${baseRot.toFixed(2)}deg)` : '';
        const scTf = Math.abs(baseScale - 1) > 0.002 ? ` scale(${baseScale.toFixed(3)})` : '';
        setStyle(el, 'transform', `translate(-50%, -50%)${rotTf}${scTf}`);
        continue;
      }
      const acc = { tx: 0, ty: 0, scale: baseScale, rot: baseRot, opacity: baseOp };
      if (aIn !== 'none') {
        const dIn = clamp(Number(tx.anim_in_dur ?? 0.35), 0.05, dur);
        if (localT < dIn) applySingleAnim(aIn, clamp(localT / dIn, 0, 1), acc, false);
      }
      if (aOut !== 'none') {
        const dOut = clamp(Number(tx.anim_out_dur ?? 0.35), 0.05, dur);
        const rem = dur - localT;
        if (rem < dOut) applySingleAnim(aOut, clamp(rem / dOut, 0, 1), acc, true);
      }
      setStyle(el, 'opacity', clamp(acc.opacity, 0, 1).toFixed(3));
      const rotTf = Math.abs(acc.rot) > 0.05 ? ` rotate(${acc.rot.toFixed(2)}deg)` : '';
      const tf = Math.abs(acc.scale - 1) < 0.002 && Math.abs(acc.tx) < 0.05 && Math.abs(acc.ty) < 0.05
        ? `translate(-50%, -50%)${rotTf}`
        : `translate(calc(-50% + ${acc.tx.toFixed(1)}px), calc(-50% + ${acc.ty.toFixed(1)}px))${rotTf} scale(${acc.scale.toFixed(3)})`;
      setStyle(el, 'transform', tf);
    }
  }

  function renderTextOverlays(t) {
    const active = (S.state.project?.texts || []).filter(tx => !tx.disabled && !S.state.hiddenLanes.has(tx.lane || 'ov_text') && t >= tx.start && t <= tx.end);
    const sig = active.map(tx => [
      tx.id, tx.text, tx.start, tx.end, tx.x_pct, tx.y_pct, tx.scale, tx.rotate_deg, tx.size, tx.color,
      tx.font_family, tx.font_weight, tx.bold, tx.italic, tx.uppercase,
      tx.bg_color, tx.bg_opacity, tx.stroke_color, tx.stroke_width,
      tx.shadow, tx.letter_spacing, tx.text_align, tx.opacity,
      tx.anim_in, tx.anim_out, tx.anim_in_dur, tx.anim_out_dur,
      tx.karaoke ? 1 : 0, tx.karaoke_color, tx.karaoke_style,
      Array.isArray(tx.words) ? `${tx.words.length}:${tx.words[0]?.s ?? ''}:${tx.words[tx.words.length - 1]?.e ?? ''}` : ''
    ].join('|')).join(';;');

    if (sig !== lastTextSig) {
      lastTextSig = sig;
      textLayer.innerHTML = '';
      textNodeMap.clear();
      karaokeMetaMap.clear();
      for (const tx of active) {
        const el = document.createElement('div');
        el.className = 'txt-ov';
        el.style.left = ((tx.x_pct ?? 0.5) * 100) + '%';
        el.style.top = ((tx.y_pct ?? 0.85) * 100) + '%';
        el.style.fontSize = Math.max(12, Math.round((tx.size || 46) * 0.42)) + 'px';
        el.style.color = tx.color || '#f6f4ee';
        if (tx.font_family) el.style.fontFamily = tx.font_family;
        if (tx.font_weight) el.style.fontWeight = String(tx.font_weight);
        else if (tx.bold !== undefined) el.style.fontWeight = tx.bold ? '700' : '400';
        if (tx.italic !== undefined) el.style.fontStyle = tx.italic ? 'italic' : 'normal';
        if (tx.uppercase !== undefined) el.style.textTransform = tx.uppercase ? 'uppercase' : 'none';
        if (tx.bg_color !== undefined || tx.bg_opacity !== undefined) {
          const bgOp = tx.bg_opacity !== undefined ? clamp(Number(tx.bg_opacity), 0, 1) : 0.52;
          const bgHex = tx.bg_color || '#000000';
          el.style.background = bgOp <= 0.005 || bgHex === 'transparent' ? 'transparent' : hexToRgba(bgHex, bgOp);
        }
        const sw = Number(tx.stroke_width || 0);
        if (sw > 0) {
          el.style.webkitTextStroke = `${sw}px ${tx.stroke_color || '#000000'}`;
          el.style.paintOrder = 'stroke fill';
        }
        if (tx.shadow === false || tx.shadow === 'none') el.style.textShadow = 'none';
        else if (typeof tx.shadow === 'string' && tx.shadow !== 'true') el.style.textShadow = tx.shadow;
        else if (tx.shadow === true) el.style.textShadow = '0 2px 6px rgba(0,0,0,0.88)';
        if (tx.letter_spacing !== undefined && tx.letter_spacing !== null) {
          el.style.letterSpacing = `${Number(tx.letter_spacing)}px`;
        }
        if (tx.text_align) el.style.textAlign = tx.text_align;

        if (tx.karaoke) {
          const kWords = getKaraokeWords(tx);
          const isReveal = String(tx.karaoke_style || '').toLowerCase() === 'reveal';
          const spans = [];
          for (let i = 0; i < kWords.length; i++) {
            if (i > 0 && !kWords[i - 1].br) el.appendChild(document.createTextNode(' '));
            const sp = document.createElement('span');
            sp.className = 'k-word';
            sp.style.cssText = isReveal
              ? 'display:inline-block;padding:0 3px;opacity:0;transform:scale(0.84);transform-origin:center center;transition:opacity 75ms ease-out,transform 110ms cubic-bezier(0.22,1,0.36,1);'
              : 'display:inline-block;padding:0 2px;border-radius:3px;transform-origin:center bottom;transition:color 60ms linear,background-color 60ms linear,transform 80ms ease-out;';
            sp.textContent = kWords[i].w;
            el.appendChild(sp);
            spans.push(sp);
            if (kWords[i].br) el.appendChild(document.createElement('br'));
          }
          karaokeMetaMap.set(tx.id, { words: kWords, spans, activeIdx: -2 });
        } else {
          el.textContent = tx.text || 'Text';
        }

        el.addEventListener('dblclick', e => {
          e.stopPropagation();
          S.selectSingle('text', tx.id);
          setTimeout(() => {
            const box = document.getElementById('tx-txt');
            if (box) { box.focus(); box.select(); }
          }, 20);
        });
        el.addEventListener('mousedown', e => {
          e.stopPropagation();
          S.selectSingle('text', tx.id);
          if (S.state.lockedLanes.has(tx.lane || 'ov_text')) {
            S.showToast?.('Text lane is locked');
            return;
          }
          const rect = stageEl.getBoundingClientRect();
          const sx = e.clientX, sy = e.clientY, ox = tx.x_pct ?? 0.5, oy = tx.y_pct ?? 0.85;
          let nextX = ox, nextY = oy, moved = false;
          S.acquireDragLease?.();
          const onMove = ev => {
            moved = true;
            nextX = Math.max(0.05, Math.min(0.95, +(ox + (ev.clientX - sx) / Math.max(1, rect.width)).toFixed(3)));
            nextY = Math.max(0.05, Math.min(0.95, +(oy + (ev.clientY - sy) / Math.max(1, rect.height)).toFixed(3)));
            el.style.left = (nextX * 100) + '%';
            el.style.top = (nextY * 100) + '%';
          };
          const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            S.releaseDragLease?.();
            if (!moved) return;
            S.mutate(p => {
              const x = p.texts.find(k => k.id === tx.id);
              if (x) { x.x_pct = nextX; x.y_pct = nextY; }
            }, 'edit');
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });
        textLayer.appendChild(el);
        textNodeMap.set(tx.id, el);
      }
    }
    updateTextAnimations(t, active);
  }

  function startInsertPreview(ins) {
    activeInsert = ins;
    insStartedAt = performance.now();
    const tok = ++previewReqToken;
    vidIns.dataset.reqToken = String(tok);
    vidA.pause(); vidB.pause(); vidPip.pause();
    hideAllUnderlays();
    if (voAudio) voAudio.pause();
    if (voAudioB) voAudioB.pause();
    pauseAllAudioPools();
    hideChromaCanvas();
    hideLutCanvas();
    if (cwOverlay) setStyle(cwOverlay, 'display', 'none');
    if (graphicsLayer) setStyle(graphicsLayer, 'display', 'none');
    if (fxVignette) setStyle(fxVignette, 'display', 'none');
    if (fxOverlay) setStyle(fxOverlay, 'display', 'none');
    if (bgBlurDiv) setStyle(bgBlurDiv, 'display', 'none');
    hideAllUnderlays();
    if (revBadge) setStyle(revBadge, 'display', 'none');
    vidIns.style.display = 'block';
    vidIns.muted = S.state.masterMuted;
    vidIns.onplaying = () => {
      if (tok !== previewReqToken || !activeInsert) return;
      insStartedAt = performance.now();
    };
    vidIns.onloadedmetadata = () => {
      if (tok !== previewReqToken || !activeInsert) return;
      try { vidIns.currentTime = ins.in || 0; } catch {}
      vidIns.play().catch(() => {});
    };
    vidIns.onerror = () => {
      if (tok !== previewReqToken || !activeInsert) return;
      const jumpTo = Math.min(S.totalDuration(), (ins.vo_at || 0) + 0.05);
      stopInsertPreview();
      S.showToast?.('Insert clip failed to load');
      S.state.playhead = jumpTo;
      anchorClock(jumpTo, S.state.shuttleRate || 1);
      syncFrame(true, false);
    };
    // Proxies are video-only (-an); always use rawAudioUrl so insert dialogue audio actually plays!
    vidIns.src = rawAudioUrl(ins.src);
    stageBadge.style.display = 'block';
    stageBadge.textContent = S.getClipLabel ? S.getClipLabel('insert', ins) : (ins.id || 'Insert');
    updateTransformBox();
  }

  function stopInsertPreview() {
    if (!activeInsert) return;
    activeInsert = null;
    previewReqToken++;
    vidIns.onplaying = null;
    vidIns.onloadedmetadata = null;
    vidIns.onerror = null;
    vidIns.pause();
    vidIns.style.display = 'none';
    stageBadge.style.display = 'none';
  }

  function hasActiveMask(clip) {
    const m = clip?.mask;
    if (!m || m === 'none') return false;
    if (typeof m === 'string') return true;
    const t = String(m.shape || m.type || m.kind || 'none').toLowerCase();
    return t !== '' && t !== 'none';
  }

  function shotNeedsUnderlay(s, eff, ev, trState) {
    if (eff.isImg || eff.isCutout || isChromaEnabled(s) || hasActiveMask(s)) return true;
    if (s.blend_mode && s.blend_mode !== 'normal') return true;
    if (trState && (trState.clipPath || trState.txPct || trState.opacity < 0.99)) return true;
    const sx = ev.scale_x ?? ev.zoom ?? s.scale_x ?? s.zoom ?? 1;
    const sy = ev.scale_y ?? ev.zoom ?? s.scale_y ?? s.zoom ?? 1;
    if (Math.abs(sx) < 0.99 || Math.abs(sy) < 0.99) return true;
    if (Math.abs(Number(ev.rotate_deg ?? s.rotate_deg ?? 0)) > 0.1) return true;
    if (Number(ev.opacity ?? s.opacity ?? 1) < 0.99) return true;
    return false;
  }

  function syncUnderlayVideo(t, underInfo, underEff, shuttleAbs, forceSeek, fastScrub, highSpeedGlobal, topShot = null, hideActiveForCushion = false) {
    if (!bgUnderA || !bgUnderB || !underInfo || !underEff) return;
    const underShot = underInfo.shot;
    const uUrl = underEff.url;
    const uSpeed = underShot.kind === 'cam' ? 1.0 : clamp(Number(underShot.speed ?? 1), 0.25, 4.0);
    const uBase = underShot.kind === 'cam' ? S.voToRaw(t) : Math.max(0, (underShot.in || 0) + (t - underInfo.start) * uSpeed);
    const uLoop = underShot.kind !== 'cam' && !!underShot.loop;

    const sbIdx = 1 - underSlot;
    const actU0 = curUnder(), sbU0 = standUnder();
    const uDurSb = (curUnderSrc[sbIdx] === uUrl && isFinite(sbU0.duration) && sbU0.duration > 0) ? sbU0.duration : 0;
    const uTarget0 = (uLoop && uDurSb > 0.1) ? (uBase % uDurSb) : uBase;

    // Instant A/B double-buffer swap if standby underlay ALREADY has this URL decoded (or same URL pre-seeked)!
    const sbHasU = curUnderSrc[sbIdx] === uUrl && sbU0.readyState >= 2 && !sbU0.seeking;
    const actFarU = curUnderSrc[underSlot] === uUrl && Math.abs((actU0.currentTime || 0) - uTarget0) > 1.2;
    const sbNearU = sbHasU && Math.abs((sbU0.currentTime || 0) - uTarget0) < 1.5;
    if ((curUnderSrc[underSlot] !== uUrl && sbHasU) || (actFarU && sbNearU)) {
      if (!actU0.paused) actU0.pause();
      underSlot = sbIdx;
    }

    const actU = curUnder(), sbU = standUnder();
    const newSbIdx = 1 - underSlot;
    // Non-destructive staging: if active underlay already has a decoded frame of a DIFFERENT clip,
    // NEVER wipe its `.src` to black! Stage the new URL in standby until readyState >= 2 && !seeking!
    const stagingInStandby = !forceSeek && curUnderSrc[underSlot] !== uUrl && actU.readyState >= 2;
    if (stagingInStandby) {
      sbU.muted = true;
      sbU.loop = uLoop;
      if (!sbU.paused) sbU.pause();
      if (curUnderSrc[newSbIdx] !== uUrl) {
        curUnderSrc[newSbIdx] = uUrl;
        pendingUnderTime[newSbIdx] = uTarget0;
        sbU.src = uUrl;
      } else if (sbU.readyState >= 1 && Math.abs((sbU.currentTime || 0) - uTarget0) > 0.25 && !sbU.seeking) {
        try { sbU.currentTime = uTarget0; } catch {}
      }
      setStyle(sbU, 'display', 'none');
      setStyle(actU, 'zIndex', '1');
      setStyle(actU, 'display', hideActiveForCushion ? 'none' : 'block');
      return;
    }

    // Hide standby underlay now that active owns this shot
    setStyle(sbU, 'display', 'none');
    setStyle(sbU, 'zIndex', '');
    if (!sbU.paused) sbU.pause();

    const uDur = (curUnderSrc[underSlot] === uUrl && isFinite(actU.duration) && actU.duration > 0) ? actU.duration : 0;
    actU.loop = uLoop;
    let uTarget = (uLoop && uDur > 0.1) ? (uBase % uDur) : uBase;
    if (!uLoop && uDur > 0.1) uTarget = Math.min(uTarget, Math.max(0, uDur - 0.04));

    if (curUnderSrc[underSlot] !== uUrl) {
      curUnderSrc[underSlot] = uUrl;
      pendingUnderTime[underSlot] = uTarget;
      actU.src = uUrl;
    } else if (actU.readyState >= 1) {
      const tolU = S.state.playing ? 0.35 : 0.04;
      if (forceSeek || Math.abs((actU.currentTime || 0) - uTarget) > tolU) {
        try {
          if (fastScrub && typeof actU.fastSeek === 'function') actU.fastSeek(uTarget);
          else actU.currentTime = uTarget;
        } catch {}
      }
    } else {
      pendingUnderTime[underSlot] = uTarget;
    }
    const uRate = clamp(uSpeed * shuttleAbs, 0.25, 4.0);
    if (Math.abs(actU.playbackRate - uRate) > 0.015) actU.playbackRate = uRate;
    const uShotDur = Math.max(0.1, underInfo.end - underInfo.start);
    const uLocalT = clamp(t - underInfo.start, 0, uShotDur);
    applyClipVisuals(actU, underShot, uLocalT, uShotDur, { isPhoto: false, isPip: true });
    setStyle(actU, 'zIndex', '1');
    setStyle(actU, 'display', hideActiveForCushion ? 'none' : 'block');
    const allowUnderAudio = underShot.kind === 'video' && !!underShot.audio_bed && !underShot.disabled && !underShot.reversed && !activeInsert && !highSpeedGlobal && !!audioCtx;
    actU.muted = !allowUnderAudio;
    const uAtEnd = !uLoop && (actU.ended || (uDur > 0.1 && (actU.currentTime || 0) >= uDur - 0.04));
    if (S.state.playing && !activeInsert && actU.paused && !uAtEnd) actU.play().catch(() => {});
    if ((!S.state.playing || activeInsert) && !actU.paused) actU.pause();

    // Lookahead preload the NEXT main shot underneath this overlay into standby underlay slot!
    if (!fastScrub && topShot && underInfo.end < S.totalDuration() - 0.05 && (S.state.playing || underInfo.end - t < 4.5)) {
      preloadUnderlayForShot(underInfo.end + 0.05, topShot, null);
    }
  }

  function syncAudioAndMixer(t, forceSeek, allowDriftSeek, shuttleAbs) {
    if (S.state.playing && audioCtx && audioCtx.state === 'suspended') {
      try { audioCtx.resume()?.catch?.(() => {}); } catch {}
    }
    if (voAudio && audioCtx && !activeInsert) {
      const targetVo = voUrl();
      const voLen = Number(S.state.project?.meta?.vo_len_s) || 0;
      const vc = S.voClipAt ? S.voClipAt(t) : null;
      const activeVo = !!(vc && !vc.disabled && voLen > 0);
      const clampedT = activeVo ? voSourceTimeFor(vc, t) : 0;
      if (curVoUrl !== targetVo) {
        curVoUrl = targetVo;
        preloadedVoKey = '';
        lastVoClipId = '';
        if (activeVo) pendingVoTime = clampedT;
        if (voDecks.length === 2) {
          voDecks.forEach(d => { if (!d.el.paused) d.el.pause(); d.el.src = targetVo; });
        } else {
          voAudio.src = targetVo;
        }
      }

      // Seamless dual-deck VO swap when crossing between adjacent vo_clips!
      if (activeVo && vc.id !== lastVoClipId) {
        const prevVcId = lastVoClipId;
        lastVoClipId = vc.id;
        if (!forceSeek && prevVcId && voDecks.length === 2) {
          const oldDeck = voDecks[voDeckIdx];
          const sbIdx = 1 - voDeckIdx;
          const sbDeck = voDecks[sbIdx];
          if (sbDeck.el.readyState >= 2 && !sbDeck.el.seeking && Math.abs((sbDeck.el.currentTime || 0) - clampedT) < 0.25) {
            if (sbDeck.pauseTimer) { clearTimeout(sbDeck.pauseTimer); sbDeck.pauseTimer = null; }
            setVoDeckGain(oldDeck, 0, 0.006);
            if (oldDeck.pauseTimer) clearTimeout(oldDeck.pauseTimer);
            oldDeck.pauseTimer = setTimeout(() => {
              oldDeck.pauseTimer = null;
              if (voDecks[voDeckIdx] !== oldDeck && !oldDeck.el.paused) oldDeck.el.pause();
            }, 26);
            voDeckIdx = sbIdx;
            voAudio = sbDeck.el;
            if (nodes.vo) nodes.vo.el = voAudio;
            setVoDeckGain(sbDeck, 1, 0.006);
            if (S.state.playing && sbDeck.el.paused) sbDeck.el.play().catch(() => {});
            anchorClock(t, S.state.shuttleRate || 1);
          }
        }
      } else if (!activeVo) {
        lastVoClipId = '';
      }

      voAudio.playbackRate = Math.max(0.5, Math.min(2.0, shuttleAbs));
      if (activeVo) {
        if (voAudio.readyState < 1) {
          if (forceSeek || pendingVoTime === null) pendingVoTime = clampedT;
        } else {
          // When voAudio IS the master clock, never hard-seek it mid-playback (prevents pops & Bluetooth re-buffer lag)
          const needVoSeek = forceSeek || (clockMode !== 'vo' && allowDriftSeek && Math.abs((voAudio.currentTime || 0) - clampedT) > 0.18);
          if (needVoSeek) {
            try { voAudio.currentTime = clampedT; } catch {}
          }
        }
        if (voDecks.length === 2) {
          const curDeck = voDecks[voDeckIdx];
          if (curDeck.pauseTimer) { clearTimeout(curDeck.pauseTimer); curDeck.pauseTimer = null; }
          setVoDeckGain(curDeck, 1, 0.006);
          preloadNextVoClip(vc);
        }
        if (S.state.playing && voAudio.paused) voAudio.play().catch(() => {});
        if (!S.state.playing && !voAudio.paused) voAudio.pause();
      } else {
        if (!voAudio.paused) voAudio.pause();
      }
    }
    if (audioCtx && !activeInsert) {
      syncAudioPool(musicPool, S.state.project?.music_clips, t, forceSeek, allowDriftSeek, shuttleAbs, 'aud_1');
      syncAudioPool(sfxPool, S.state.project?.sfx_clips, t, forceSeek, allowDriftSeek, shuttleAbs, 'aud_2');
    } else if (activeInsert) {
      pauseAllAudioPools();
    }
    applyMixerAt(t);
  }

  function syncPipOverlay(t, forceSeek, fastScrub, allowDriftSeek, shuttleAbs) {
    const pip = S.pipAt(t);
    if (pip && !activeInsert) {
      if (!curPipActive) { curPipActive = true; pipHandle.style.display = 'block'; applyPipStyle(pip); }
      else {
        applyPipStyle(pip);
      }
      const pRate = Math.max(0.25, Math.min(4.0, shuttleAbs));
      if (vidPip.playbackRate !== pRate) vidPip.playbackRate = pRate;
      const pUrl = pip.src ? mediaUrl(pip.src) : camUrl();
      const pt = pip.src ? Math.max(0, (Number(pip.in) || 0) + (t - (pip.vo_s || 0))) : S.voToRaw(t);
      if (vidPip.dataset.src !== pUrl) { vidPip.src = pUrl; vidPip.dataset.src = pUrl; pendingPipTime = pt; }
      else if (vidPip.readyState >= 1 && (forceSeek || (allowDriftSeek && Math.abs(vidPip.currentTime - pt) > 0.30))) seekVideoEl(vidPip, pt, fastScrub);
      if (S.state.playing && vidPip.paused) vidPip.play().catch(() => {});
      if (!S.state.playing && !vidPip.paused) vidPip.pause();
    } else if (curPipActive) {
      curPipActive = false; vidPip.style.display = 'none'; pipHandle.style.display = 'none';
      if (!vidPip.paused) vidPip.pause();
    }
  }

  function syncFrame(forceSeek = false, fastScrub = false) {
    if (!S.state.project) return;
    ensureFxLayers();
    const now = performance.now();
    const t = S.state.playhead;
    const tot = S.totalDuration();
    const curStr = S.fmtSmpte(t);
    if (curStr !== lastTcText) { lastTcText = curStr; const el = document.getElementById('timecode-cur'); if (el) el.textContent = curStr; }
    const totStr = S.fmtSmpte(tot);
    if (totStr !== lastTotText) { lastTotText = totStr; const el = document.getElementById('timecode-tot'); if (el) el.textContent = totStr; }

    const shuttleRate = S.state.shuttleRate || 1;
    const shuttleAbs = Math.abs(shuttleRate);
    const highSpeedGlobal = shuttleAbs > 4.0;
    const allowDriftSeek = forceSeek || (!highSpeedGlobal && now >= syncGuardUntil);

    currentAdj = window.GraphicsPack?.getActiveAdjustment?.(t, S.state) || null;
    const renderGraphicsLayer = () => {
      if (!graphicsLayer) return;
      if (activeInsert) {
        setStyle(graphicsLayer, 'display', 'none');
        return;
      }
      setStyle(graphicsLayer, 'display', 'block');
      window.GraphicsPack?.renderOverlays?.(graphicsLayer, t, S.state);
    };

    const info = S.shotAt(t);
    if (!info) {
      // Explicit gap on V1 (or empty project): render clean black canvas without crashing or stale frames
      currentShotInfo = null;
      currentEvalProps = null;
      lastActiveShotId = null;
      setStyle(vidA, 'display', 'none');
      setStyle(vidB, 'display', 'none');
      setStyle(imgStage, 'display', 'none');
      hideAllUnderlays();
      if (bgBlurDiv) setStyle(bgBlurDiv, 'display', 'none');
      if (fxVignette) setStyle(fxVignette, 'display', 'none');
      if (fxOverlay) setStyle(fxOverlay, 'display', 'none');
      if (cwOverlay) setStyle(cwOverlay, 'display', 'none');
      if (revBadge) setStyle(revBadge, 'display', 'none');
      hideChromaCanvas();
      hideLutCanvas();
      setStyle(fadeCurtain, 'background', '#000');
      setStyle(fadeCurtain, 'opacity', '0');
      setStyle(stageEl, 'background', '#000');
      if (!vidA.paused) vidA.pause();
      if (!vidB.paused) vidB.pause();
      syncPipOverlay(t, forceSeek, fastScrub, allowDriftSeek, shuttleAbs);
      renderGraphicsLayer();
      renderTextOverlays(t);
      updateTransformBox();
      if (!activeInsert && S.isVoCutAt(t)) { stageBadge.style.display = 'block'; stageBadge.textContent = 'Line cut'; }
      else if (!activeInsert && stageBadge.style.display !== 'none') stageBadge.style.display = 'none';
      syncAudioAndMixer(t, forceSeek, allowDriftSeek, shuttleAbs);
      return;
    }

    currentShotInfo = info;
    const s = info.shot;
    const eff = s.kind === 'cam' ? { url: camUrl(), isCutout: false, isImg: false, rawSrc: '' } : effectiveShotMedia(s);
    const curShotKind = eff.isImg ? 'img' : 'video';
    const shotSwitched = lastActiveShotId !== s.id;
    const dur = Math.max(0.1, info.end - info.start);
    const localT = t - info.start;

    // Incoming between-clip transition & smooth fade curve (overlay-aware so pegboard/underlay never blacks out)
    const trState = evalTransition(s, localT, dur);
    const trName = String(s.transition || 'none').toLowerCase();
    const isBlendTr = !!(trState && ['dissolve', 'crossfade', 'wipe_left', 'wipe_right', 'slide_left', 'slide_right', 'zoom'].includes(trName));
    if (shotSwitched) {
      if (!forceSeek && !fastScrub && isBlendTr && prevShotKind) {
        if (prevShotWasOverlay) {
          // Leaving a transparent overlay: standby holds the cutout WebM, NOT the outgoing main scene!
          // Dissolve from active underlay video (or photo imgStage), never from the cutout WebM.
          const uAct = curUnder();
          crossfadeFromKind = (uAct && curUnderSrc[underSlot] && uAct.readyState >= 2) ? 'underlay_vid' : 'img';
          crossfadeHasStandby = false;
        } else {
          crossfadeFromKind = prevShotKind;
          crossfadeHasStandby = (prevShotKind !== curShotKind);
        }
        crossfadeShotId = s.id;
      } else {
        crossfadeFromKind = '';
        crossfadeShotId = '';
        crossfadeHasStandby = false;
      }
      lastActiveShotId = s.id;
      prevShotKind = curShotKind;
      previewReqToken++;
      armSyncGuard(250);
    } else if (!isBlendTr && crossfadeShotId === s.id) {
      crossfadeFromKind = '';
      crossfadeShotId = '';
    }
    const inCrossfade = !!(isBlendTr && crossfadeShotId === s.id && crossfadeFromKind);
    const fi = Math.max(0, Number(s.fade_in_s) || 0);
    const fo = Math.max(0, Number(s.fade_out_s) || 0);
    const fCurve = s.fade_curve || 'smooth';
    const fadeFn = S.evalFadeGain || ((u) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(u, 0, 1)));
    let fadeFactor = 1;
    if (fi > 0.02 && localT < fi) fadeFactor *= fadeFn(clamp(localT / fi, 0, 1), fCurve);
    if (fo > 0.02 && dur - localT < fo) fadeFactor *= fadeFn(clamp((dur - localT) / fo, 0, 1), fCurve);

    const preEval = evalClipPropsSafe(s, localT, dur);
    const bgModeReq = String(s.bg_mode || S.state.project?.bg_mode || 'black').toLowerCase();
    const wantsUnderlay = bgModeReq !== 'color' && bgModeReq !== 'blur' && (shotNeedsUnderlay(s, eff, preEval, trState) || fadeFactor < 0.995);
    const underInfo = (wantsUnderlay && S.shotUnderAt) ? S.shotUnderAt(t, s) : null;
    const underShot = underInfo && underInfo.shot;
    const underEff = underShot
      ? (underShot.kind === 'cam' ? { url: camUrl(), isImg: false } : effectiveShotMedia(underShot))
      : null;
    const hasVideoUnderlay = !!(underEff && !underEff.isImg && bgUnderA && bgUnderB);
    const hasPhotoUnderlay = !!(underEff && underEff.isImg && imgStage && !eff.isImg);
    prevShotWasOverlay = !!(hasVideoUnderlay || hasPhotoUnderlay || eff.isCutout);
    const overlayFade = (hasVideoUnderlay || hasPhotoUnderlay) ? fadeFactor : 1;

    let dark = (hasVideoUnderlay || hasPhotoUnderlay) ? 0 : (1 - fadeFactor);
    if (trState && trState.curtainDark > dark) dark = trState.curtainDark;
    const whiteFlash = trState?.flashWhite || 0;
    if (s.disabled) dark = 1;
    if (!s.disabled && whiteFlash > dark && whiteFlash > 0.01) {
      setStyle(fadeCurtain, 'background', '#fff');
      setStyle(fadeCurtain, 'opacity', clamp(whiteFlash, 0, 1).toFixed(3));
    } else {
      setStyle(fadeCurtain, 'background', '#000');
      setStyle(fadeCurtain, 'opacity', clamp(dark, 0, 1).toFixed(3));
    }

    if (eff.isImg) {
      const keepVidBehind = inCrossfade && crossfadeFromKind === 'video' && !hasVideoUnderlay;
      if (keepVidBehind) {
        const outV = curVid(), otherV = standVid();
        setStyle(outV, 'display', 'block');
        setStyle(outV, 'zIndex', '1');
        setStyle(outV, 'opacity', '1');
        setStyle(otherV, 'display', 'none');
        if (!otherV.paused) otherV.pause();
        outV.muted = true;
      } else {
        setStyle(vidA, 'display', 'none'); setStyle(vidB, 'display', 'none');
        if (!vidA.paused) vidA.pause();
        if (!vidB.paused) vidB.pause();
      }
      setStyle(imgStage, 'display', 'block');
      if (revBadge) setStyle(revBadge, 'display', 'none');
      imgStage.dataset.cutoutRaw = eff.isCutout ? eff.rawSrc : '';
      if (imgStage.dataset.src !== eff.url) {
        const tok = ++previewReqToken;
        imgStage.dataset.reqToken = String(tok);
        imgStage.dataset.src = eff.url;
        const preImg = preloadedImgs.get(eff.url);
        imgStage.src = (preImg && preImg.complete && preImg.naturalWidth > 0) ? preImg.currentSrc || preImg.src : eff.url;
        if (!imgStage.complete || imgStage.naturalWidth === 0) {
          setStyle(imgStage, 'visibility', 'hidden');
        }
      }
      const imgReady = imgStage.complete && imgStage.naturalWidth > 0;
      let transparentBg = false;
      const uActImg = curUnder();
      const keepUnderlayBehindImg = inCrossfade && crossfadeFromKind === 'underlay_vid' && !hasVideoUnderlay && uActImg && uActImg.readyState >= 2;
      if (hasVideoUnderlay) {
        transparentBg = true;
        setStyle(bgBlurDiv, 'display', 'none');
        setStyle(stageEl, 'background', '#000');
        setStyle(imgStage, 'zIndex', '2');
        syncUnderlayVideo(t, underInfo, underEff, shuttleAbs, forceSeek, fastScrub, highSpeedGlobal, s, false);
      } else if (keepUnderlayBehindImg) {
        transparentBg = true;
        const uSbImg = standUnder();
        if (uSbImg) { setStyle(uSbImg, 'display', 'none'); if (!uSbImg.paused) uSbImg.pause(); }
        setStyle(uActImg, 'display', 'block');
        setStyle(uActImg, 'zIndex', '1');
        setStyle(uActImg, 'opacity', '1');
        uActImg.muted = true;
        setStyle(imgStage, 'zIndex', '2');
      } else {
        hideAllUnderlays();
        setStyle(imgStage, 'zIndex', '');
        transparentBg = applyCanvasBackground(s, imgStage, eff.url);
      }
      const ckActive = renderChromaKey(s, imgStage, eff.url);
      const effClip = currentAdj ? mergeClipWithAdjustment(s, currentAdj) : s;
      const lutActive = !ckActive && renderLiveLut(effClip, imgStage, eff.url, true);
      if (ckActive) hideLutCanvas();
      if (!ckActive && !lutActive) setStyle(imgStage, 'visibility', imgReady ? 'visible' : 'hidden');
      const targetEl = ckActive ? ckCanvas : (lutActive ? lutCanvas : imgStage);
      currentEvalProps = applyClipVisuals(targetEl, s, localT, dur, {
        isPhoto: true,
        isTransparentBg: transparentBg || eff.isCutout || ckActive,
        transition: trState,
        fadeOpacity: overlayFade,
      });
      if (hasVideoUnderlay) {
        const curF = targetEl.style.filter;
        const shd = 'drop-shadow(0 18px 34px rgba(0,0,0,0.68))';
        setStyle(targetEl, 'filter', (curF && curF !== 'none') ? `${curF} ${shd}` : shd);
      } else if (keepVidBehind) {
        setStyle(imgStage, 'zIndex', '2');
      }
      if (!keepVidBehind) {
        if (!vidA.paused) vidA.pause();
        if (!vidB.paused) vidB.pause();
      }
    } else {
      const targetUrl = eff.url;
      const normT = clamp(localT / dur, 0, 1);
      const hasCurve = s.kind !== 'cam' && !!getNormalizedSpeedCurve(s);
      const baseSpeed = s.kind === 'cam' ? 1.0 : clamp(Number(s.speed ?? 1), 0.25, 4.0);
      const instSpeed = s.kind === 'cam' ? 1.0 : evalSpeedCurve(s, normT);
      const isRev = s.kind === 'video' && s.reversed === true;
      const activeLoop = s.kind !== 'cam' && !isRev && !!s.loop;
      const effSpeed = instSpeed * shuttleAbs;
      const highSpeed = effSpeed > 4.0;
      const isForward = shuttleRate > 0 && !isRev;

      const preActive = curVid();
      let targetTime;
      if (s.kind === 'cam') {
        targetTime = S.voToRaw(t);
      } else if (isRev) {
        const srcIn = Math.max(0, s.in || 0);
        const totalSrcDur = hasCurve ? integrateSpeedCurve(s, dur, dur) : dur * baseSpeed;
        const vidDur = (isFinite(preActive.duration) && preActive.duration > 0) ? preActive.duration : Infinity;
        const sourceEnd = Math.min(srcIn + totalSrcDur, vidDur);
        const curOffset = hasCurve ? integrateSpeedCurve(s, localT, dur) : localT * instSpeed;
        targetTime = clamp(sourceEnd - curOffset, 0, sourceEnd);
      } else {
        const curOffset = hasCurve ? integrateSpeedCurve(s, localT, dur) : localT * baseSpeed;
        targetTime = Math.max(0, (s.in || 0) + curOffset);
        const vDur = (isFinite(preActive.duration) && preActive.duration > 0) ? preActive.duration : 0;
        if (activeLoop && vDur > 0.1) targetTime = targetTime % vDur;
        else if (!activeLoop && vDur > 0.1) targetTime = Math.min(targetTime, Math.max(0, vDur - 0.04));
      }

      // Instant A/B double-buffer swap if standby slot ALREADY has this shot loaded & decoded
      const sbSlotEl = standVid();
      const sbHasUrl = curVideoSrc[1 - activeSlot] === targetUrl;
      const sbDecoded = sbHasUrl && sbSlotEl.readyState >= 2 && !sbSlotEl.seeking;
      const sbNearTarget = sbDecoded && Math.abs((sbSlotEl.currentTime || 0) - targetTime) < 1.2;
      const actFarFromTarget = shotSwitched && curVideoSrc[activeSlot] === targetUrl && Math.abs((curVid().currentTime || 0) - targetTime) > 0.30;
      const didSwap = (curVideoSrc[activeSlot] !== targetUrl && (sbDecoded || (sbHasUrl && curVid().readyState < 2))) || (actFarFromTarget && sbNearTarget);
      if (didSwap) {
        const old = curVid();
        if (!old.paused) old.pause();
        activeSlot = 1 - activeSlot;
        if (inCrossfade && crossfadeFromKind === 'video') crossfadeHasStandby = true;
        if (!shotSwitched) previewReqToken++;
        armSyncGuard(250);
      }

      // Non-destructive cold-load staging for main video cuts: NEVER wipe a visible decoded video's `.src` to black!
      const coldStagingInStandby = !didSwap && !forceSeek && !fastScrub && !hasVideoUnderlay && !eff.isCutout
        && curVideoSrc[activeSlot] !== targetUrl && curVid().readyState >= 2 && !curVid().dataset.cutoutRaw;
      if (coldStagingInStandby) {
        const sbIdx = 1 - activeSlot;
        const sb = standVid();
        sb.loop = activeLoop;
        if (!sb.paused) sb.pause();
        const stageTime = targetTime + 0.18;
        if (curVideoSrc[sbIdx] !== targetUrl) {
          setSlotMedia(sbIdx, targetUrl, stageTime, false, false, true);
        } else if (!sb.seeking && sb.readyState >= 1 && Math.abs((sb.currentTime || 0) - stageTime) > 1.0) {
          seekVideoEl(sb, stageTime, false, 0);
        }
        setStyle(sb, 'display', 'none');
        setStyle(curVid(), 'display', 'block');
        setStyle(curVid(), 'visibility', 'visible');
        syncPipOverlay(t, forceSeek, fastScrub, allowDriftSeek, shuttleAbs);
        renderGraphicsLayer();
        renderTextOverlays(t);
        updateTransformBox();
        syncAudioAndMixer(t, forceSeek, allowDriftSeek, shuttleAbs);
        return;
      }

      const active = curVid(), standby = standVid();
      const keepStandbyVid = inCrossfade && crossfadeFromKind === 'video' && crossfadeHasStandby && !hasVideoUnderlay && curVideoSrc[1 - activeSlot];
      // Zero-black-flash cushion: when an alpha WebM overlay starts over `main`, check BOTH underlay slots first!
      const uActNow = curUnder(), uSbNow = standUnder();
      const anyUnderReady = !!(hasVideoUnderlay && (
        (curUnderSrc[underSlot] === underEff.url && uActNow && uActNow.readyState >= 2 && !uActNow.seeking) ||
        (curUnderSrc[1 - underSlot] === underEff.url && uSbNow && uSbNow.readyState >= 2 && !uSbNow.seeking)
      ));
      const underNotReady = !!(hasVideoUnderlay && !anyUnderReady);
      const standbyIsUnderCushion = !!(hasVideoUnderlay && underNotReady && curVideoSrc[1 - activeSlot] === underEff.url && standby.readyState >= 2);
      const keepImgBehind = (inCrossfade && crossfadeFromKind === 'img' && !hasVideoUnderlay && imgStage.dataset.src) || hasPhotoUnderlay;
      active.dataset.cutoutRaw = eff.isCutout ? eff.rawSrc : '';
      active.loop = activeLoop;
      if (didSwap || (shotSwitched && curVideoSrc[activeSlot] === targetUrl && !active.seeking)) {
        active.dataset.reqToken = String(previewReqToken);
      }
      if (hasPhotoUnderlay) {
        if (imgStage.dataset.src !== underEff.url) {
          imgStage.dataset.src = underEff.url;
          const preImg = preloadedImgs.get(underEff.url);
          imgStage.src = (preImg && preImg.complete && preImg.naturalWidth > 0) ? (preImg.currentSrc || preImg.src) : underEff.url;
        }
        setStyle(imgStage, 'display', 'block');
        setStyle(imgStage, 'visibility', 'visible');
        setStyle(imgStage, 'zIndex', '1');
        const uDurP = Math.max(0.1, underInfo.end - underInfo.start);
        applyClipVisuals(imgStage, underShot, clamp(t - underInfo.start, 0, uDurP), uDurP, { isPhoto: true, isPip: true });
        setStyle(active, 'zIndex', '2');
      } else if (keepImgBehind) {
        setStyle(imgStage, 'display', 'block');
        setStyle(imgStage, 'zIndex', '1');
        setStyle(imgStage, 'opacity', '1');
        setStyle(active, 'zIndex', '2');
      } else {
        setStyle(imgStage, 'display', 'none');
        setStyle(imgStage, 'zIndex', '');
      }
      setStyle(active, 'display', 'block');
      if (keepStandbyVid) {
        // True cinema A->B cross-dissolve: keep outgoing video live underneath incoming video!
        // Never call play() on an ended video (HTML5 would rewind to frame 0 and flash!).
        const sbAtEnd = !standby.loop && (standby.ended || (isFinite(standby.duration) && standby.duration > 0.1 && (standby.currentTime || 0) >= standby.duration - 0.05));
        setStyle(standby, 'display', 'block');
        setStyle(standby, 'visibility', 'visible');
        setStyle(standby, 'zIndex', '1');
        setStyle(standby, 'opacity', '1');
        standby.muted = true;
        if (S.state.playing && !activeInsert && standby.paused && !sbAtEnd) standby.play().catch(() => {});
        setStyle(active, 'zIndex', '2');
      } else if (standbyIsUnderCushion) {
        // Hold live decoded `main` frame underneath while bgUnderVid seeks/decodes -> zero black flash!
        const sbAtEnd = !standby.loop && (standby.ended || (isFinite(standby.duration) && standby.duration > 0.1 && (standby.currentTime || 0) >= standby.duration - 0.05));
        setStyle(standby, 'display', 'block');
        setStyle(standby, 'visibility', 'visible');
        setStyle(standby, 'zIndex', '0');
        setStyle(standby, 'opacity', '1');
        standby.muted = true;
        if (S.state.playing && !activeInsert && standby.paused && !sbAtEnd) standby.play().catch(() => {});
      } else {
        setStyle(standby, 'display', 'none');
        setStyle(standby, 'visibility', 'visible');
        setStyle(standby, 'zIndex', '');
        if (!standby.paused) standby.pause();
      }

      // Re-clamp loop duration if activeSlot just swapped to a different video element
      if (didSwap && !isRev && activeLoop && isFinite(active.duration) && active.duration > 0.1) {
        targetTime = targetTime % active.duration;
      }

      // Mute video/game audio cleanly on cam, reverse, missing audioCtx, or > 4.0x effective speed
      active.muted = (s.kind === 'cam' || isRev || highSpeed) ? true : !audioCtx;
      const baseRate = clamp(effSpeed, 0.25, 4.0);
      let targetRate = baseRate;

      if (isRev && curVideoSrc[activeSlot] === targetUrl && S.state.playing && !activeInsert) {
        // Throttle reverse playback seeks (~14 fps) so WebView2 decoders don't stall
        if (forceSeek || now - lastRevSeekTs >= 70) {
          lastRevSeekTs = now;
          seekVideoEl(active, targetTime, true, previewReqToken);
        }
      } else {
        // Disable setSlotMedia's naive 0.30s jump during forward playback; dynamic drift corrector owns it
        const cutSeekThresh = didSwap ? 0.35 : 0.12;
        const needsCutSeek = shotSwitched && !forceSeek && curVideoSrc[activeSlot] === targetUrl
          && active.readyState >= 1 && Math.abs((active.currentTime || 0) - targetTime) > cutSeekThresh;
        const useNaiveAutoSeek = !S.state.playing || fastScrub || !isForward;
        setSlotMedia(activeSlot, targetUrl, targetTime, forceSeek || needsCutSeek, fastScrub, useNaiveAutoSeek);
        if (forceSeek || needsCutSeek) lastCorrectiveSeekTs = now;
      }

      // Dynamic drift correction outside post-seek guard window (forward non-reversed, <= 4.0x effective speed)
      if (S.state.playing && isForward && !activeInsert && !highSpeed && !forceSeek
          && now >= syncGuardUntil && curVideoSrc[activeSlot] === targetUrl
          && active.readyState >= 2 && !active.seeking) {
        const drift = (active.currentTime || 0) - targetTime;
        const tol = clamp(getFrameDur(s) * 1.5, 0.045, 0.14);
        if (Math.abs(drift) > tol * 2.2) {
          if (now - lastCorrectiveSeekTs >= 180) {
            lastCorrectiveSeekTs = now;
            seekVideoEl(active, targetTime, false, previewReqToken);
          }
        } else if (Math.abs(drift) > tol && !active.paused) {
          const nudge = clamp(1 - drift * 0.45, 0.94, 1.06);
          targetRate = clamp(baseRate * nudge, 0.25, 4.0);
        }
      }

      if (Math.abs(active.playbackRate - targetRate) > 0.015) active.playbackRate = targetRate;

      if (revBadge) setStyle(revBadge, 'display', isRev && !activeInsert ? 'block' : 'none');

      let transparentBg = false;
      if (hasVideoUnderlay) {
        transparentBg = true;
        setStyle(bgBlurDiv, 'display', 'none');
        setStyle(stageEl, 'background', '#000');
        setStyle(active, 'background', 'transparent');
        setStyle(active, 'zIndex', '2');
        syncUnderlayVideo(t, underInfo, underEff, shuttleAbs, forceSeek, fastScrub, highSpeedGlobal, s, standbyIsUnderCushion);
      } else {
        // Exit cushion / overlay-to-main dissolve: keep outgoing active underlay underneath (never the cutout WebM!)
        const uActExit = curUnder(), uSbExit = standUnder();
        const keepUnderDissolve = !!(inCrossfade && crossfadeFromKind === 'underlay_vid' && uActExit && uActExit.readyState >= 2);
        const keepUnderExitCushion = !!(uActExit && curUnderSrc[underSlot] === targetUrl && uActExit.readyState >= 2 && (active.readyState < 2 || active.seeking) && Math.abs((uActExit.currentTime || 0) - targetTime) < 1.0);
        if (keepUnderDissolve) {
          if (uSbExit) { setStyle(uSbExit, 'display', 'none'); if (!uSbExit.paused) uSbExit.pause(); }
          setStyle(uActExit, 'display', 'block');
          setStyle(uActExit, 'zIndex', '1');
          setStyle(uActExit, 'opacity', '1');
          uActExit.muted = true;
          setStyle(active, 'zIndex', '2');
        } else if (keepUnderExitCushion) {
          if (uSbExit) { setStyle(uSbExit, 'display', 'none'); if (!uSbExit.paused) uSbExit.pause(); }
          setStyle(uActExit, 'display', 'block');
          setStyle(uActExit, 'zIndex', '0');
          setStyle(active, 'zIndex', '2');
        } else {
          hideAllUnderlays();
        }
        if (!keepStandbyVid && !keepImgBehind && !keepUnderExitCushion && !keepUnderDissolve) setStyle(active, 'zIndex', '');
        transparentBg = (keepUnderDissolve || keepUnderExitCushion || hasPhotoUnderlay) ? true : applyCanvasBackground(s, active, `${targetUrl}|${Math.floor(targetTime * 4)}`);
      }
      const frameKey = `${targetUrl}|${(active.currentTime || 0).toFixed(3)}`;
      const ckActive = renderChromaKey(s, active, frameKey);
      const effClip = currentAdj ? mergeClipWithAdjustment(s, currentAdj) : s;
      const lutActive = !ckActive && renderLiveLut(effClip, active, frameKey, false);
      if (ckActive) hideLutCanvas();
      if (!ckActive && !lutActive) setStyle(active, 'visibility', 'visible');
      currentEvalProps = applyClipVisuals(ckActive ? ckCanvas : (lutActive ? lutCanvas : active), s, localT, dur, {
        isPhoto: false,
        isTransparentBg: transparentBg || eff.isCutout || ckActive,
        transition: trState,
        fadeOpacity: overlayFade,
      });

      if (isRev) {
        if (!active.paused) active.pause();
      } else {
        // Never call play() on an ended non-looping video — HTML5 rewinds to 0.0s and flashes frame 0!
        const atNonLoopEnd = !activeLoop && (active.ended || (isFinite(active.duration) && active.duration > 0.1 && (active.currentTime || 0) >= active.duration - 0.04));
        if (S.state.playing && !activeInsert && active.paused && !atNonLoopEnd) active.play().catch(() => {});
        if ((!S.state.playing || activeInsert) && !active.paused) active.pause();
      }
    }

    // Lookahead preload the next visible shot across all lanes silently into standby slot (wait until crossfade or underlay cushion finishes!)
    const uActChk = curUnder();
    if (!fastScrub && !inCrossfade && !(hasVideoUnderlay && uActChk && (uActChk.readyState < 2 || uActChk.seeking)) && (S.state.playing || info.end - t < 4.0)) {
      preloadNextShot(info.end, s.id);
    }

    // PiP overlay (shown regardless of main shot kind!)
    syncPipOverlay(t, forceSeek, fastScrub, allowDriftSeek, shuttleAbs);
    renderGraphicsLayer();
    renderTextOverlays(t);
    updateTransformBox();

    if (!activeInsert && S.isVoCutAt(t)) { stageBadge.style.display = 'block'; stageBadge.textContent = 'Line cut'; }
    else if (!activeInsert && s.disabled) { stageBadge.style.display = 'block'; stageBadge.textContent = 'Disabled'; }
    else if (!activeInsert && stageBadge.style.display !== 'none') stageBadge.style.display = 'none';

    syncAudioAndMixer(t, forceSeek, allowDriftSeek, shuttleAbs);
  }

  function tick() {
    if (!S.state.playing) return;

    if (activeInsert) {
      if (vidIns) vidIns.muted = !!S.state.masterMuted;
      const wallElapsed = (performance.now() - insStartedAt) / 1000;
      const mediaReady = !!(vidIns && vidIns.readyState >= 2 && !vidIns.paused);
      const mediaElapsed = mediaReady ? Math.max(0, (vidIns.currentTime || 0) - Number(activeInsert.in || 0)) : wallElapsed;
      const timedOut = wallElapsed >= Number(activeInsert.dur || 0) + 4.0;
      if (mediaElapsed >= Number(activeInsert.dur || 0) || timedOut) {
        const jumpTo = activeInsert.vo_at + 0.05;
        stopInsertPreview();
        S.state.playhead = jumpTo;
        armSyncGuard(250);
        anchorClock(jumpTo, S.state.shuttleRate || 1);
        syncFrame(true);
      }
      rafId = requestAnimationFrame(tick);
      return;
    }

    const prevT = S.state.playhead;
    const rate = S.state.shuttleRate || 1;
    // Hold master clock if the active video shot is stalled buffering (max 2.5s timeout so broken media never freezes clock)
    const activeV = curVid();
    const curInfo = S.shotAt(prevT);
    const curSh = curInfo && curInfo.shot;
    const curIsVid = curSh && curSh.kind !== 'photo' && !IMG_EXT_RE.test(curSh.src || '');
    const voLen = Number(S.state.project?.meta?.vo_len_s) || 0;
    const vidStalled = !!(curIsVid && !curSh.reversed && activeV && curVideoSrc[activeSlot] && activeV.readyState < 2 && activeV.networkState === 2);
    const vcAtPrev = S.voClipAt ? S.voClipAt(prevT) : null;
    const voStalled = !!(voAudio && voLen > 0 && vcAtPrev && !vcAtPrev.disabled && prevT < (Number(vcAtPrev.tl_start) + Number(vcAtPrev.dur)) - 0.1 && (voAudio.readyState < 2 || voAudio.seeking) && rate >= 0.5 && rate <= 2.0);
    const isStalled = vidStalled || voStalled;
    if (isStalled) {
      const nowMs = performance.now();
      if (!stallStartedAt) stallStartedAt = nowMs;
      if (nowMs - stallStartedAt < 1200) {
        if (vidStalled && (nowMs - stallStartedAt > 750) && voAudio && !voAudio.paused) voAudio.pause();
        anchorClock(prevT, rate);
        rafId = requestAnimationFrame(tick);
        return;
      }
    } else {
      stallStartedAt = 0;
    }

    const masterT = readMasterClock(rate);
    S.state.playhead = Math.max(0, Math.min(S.totalDuration(), masterT));

    if (rate > 0) {
      const hit = (S.state.project.inserts || []).find(ins => !ins.disabled && prevT < ins.vo_at && S.state.playhead >= ins.vo_at);
      if (hit) {
        S.state.playhead = hit.vo_at;
        anchorClock(hit.vo_at, rate);
        startInsertPreview(hit);
        rafId = requestAnimationFrame(tick);
        return;
      }
    }

    if (S.state.playhead >= S.totalDuration() || (rate < 0 && S.state.playhead <= 0)) { pause(); return; }
    syncFrame(false, false);
    S.notify('playhead');
    rafId = requestAnimationFrame(tick);
  }

  function play(rate = 1) {
    ensureAudioGraph();
    S.state.shuttleRate = rate;
    if (S.state.playhead >= S.totalDuration() - 0.05 && rate > 0) S.state.playhead = 0;
    S.state.playing = true;
    const ico = document.getElementById('play-ico');
    if (ico) ico.innerHTML = '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>';
    shuttleBadge.style.display = rate !== 1 ? 'inline-block' : 'none';
    shuttleBadge.textContent = `${rate}×`;
    armSyncGuard(250);
    stallStartedAt = 0;
    anchorClock(S.state.playhead, rate);
    // Avoid force-seeking already-parked ready media; only force-sync if audio/video isn't ready yet
    const av = curVid();
    const vcAtPlay = S.voClipAt ? S.voClipAt(S.state.playhead) : null;
    const wantVoSrc = vcAtPlay ? voSourceTimeFor(vcAtPlay, S.state.playhead) : 0;
    const needsInitSync = !!(voAudio && vcAtPlay && !vcAtPlay.disabled && (voAudio.readyState < 1 || Math.abs((voAudio.currentTime || 0) - wantVoSrc) > 0.35))
      || !!(av && curVideoSrc[activeSlot] && av.readyState < 2);
    syncFrame(needsInitSync, false);
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tick);
  }

  function pause() {
    S.state.playing = false; S.state.shuttleRate = 1;
    clockMode = '';
    stallStartedAt = 0;
    anchorTimelineT = S.state.playhead;
    anchorAudioT = 0;
    anchorPerfT = 0;
    anchorRate = 1;
    const ico = document.getElementById('play-ico');
    if (ico) ico.innerHTML = '<path d="M8 5.5v13l11-6.5L8 5.5z"/>';
    shuttleBadge.style.display = 'none';
    stopInsertPreview();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    [vidA, vidB, bgUnderA, bgUnderB, vidPip, voAudio, voAudioB].forEach(el => { if (el && !el.paused) el.pause(); });
    for (const d of voDecks) {
      if (d.pauseTimer) { clearTimeout(d.pauseTimer); d.pauseTimer = null; }
      if (d.el && !d.el.paused) d.el.pause();
    }
    pauseAllAudioPools();
    updateTransformBox();
    S.notify('playhead');
  }

  function togglePlay() { if (S.state.playing) pause(); else play(1); }

  let scrubFrameRaf = 0;
  function seek(t, isScrubbing = false) {
    stopInsertPreview();
    previewReqToken++;
    armSyncGuard(250);
    stallStartedAt = 0;
    S.state.playhead = Math.max(0, Math.min(S.totalDuration(), t));
    if (S.state.playing) anchorClock(S.state.playhead, S.state.shuttleRate || 1);
    else { anchorTimelineT = S.state.playhead; clockMode = ''; }
    S.notify('playhead'); // Instant GPU-accelerated playhead UI update!
    if (isScrubbing) {
      const now = performance.now();
      if (now - lastScrubSeekTs < 28) return; // Smooth ~35fps scrub on local All-Intra proxies
      lastScrubSeekTs = now;
      if (!scrubFrameRaf) {
        scrubFrameRaf = requestAnimationFrame(() => {
          scrubFrameRaf = 0;
          syncFrame(true, true);
        });
      }
      return;
    }
    if (scrubFrameRaf) { cancelAnimationFrame(scrubFrameRaf); scrubFrameRaf = 0; }
    lastScrubSeekTs = performance.now();
    syncFrame(true, false);
  }

  function setUseProxy(val) {
    useProxy = !!val;
    previewReqToken++;
    armSyncGuard(250);
    curVideoSrc = ['', ''];
    curUnderSrc = '';
    preloadedKey = '';
    preloadedUnderKey = '';
    preloadedImgs.clear();
    if (vidPip) vidPip.dataset.src = '';
    syncFrame(true, false);
  }

  function fitPlayer() {
    const sc = stageEl?.parentElement;
    if (!sc) return;
    const cs = getComputedStyle(sc);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const availW = Math.max(160, sc.clientWidth - padX);
    const availH = Math.max(90, sc.clientHeight - padY);
    const metaW = Number(S.state.project?.meta?.width) || 0;
    const metaH = Number(S.state.project?.meta?.height) || 0;
    const arMap = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1.0, '4:5': 4 / 5, '4:3': 4 / 3, '21:9': 21 / 9 };
    const arKey = S.state.aspectRatio;
    const ratio = (arKey && arKey !== 'auto' && arMap[arKey])
      ? arMap[arKey]
      : (metaW > 0 && metaH > 0 ? metaW / metaH : 16 / 9);
    let w = availW, h = w / ratio;
    if (h > availH) { h = availH; w = h * ratio; }
    // OpenCut preview zoom (fit vs 50..200% native viewport)
    const pz = S.state.previewZoom || 'fit';
    const isZoomed = pz !== 'fit' && Number(pz) > 0;
    sc.classList.toggle('is-zoomed', isZoomed);
    if (isZoomed) {
      const zScale = Math.max(0.25, Math.min(3.0, Number(pz) / 100));
      w = w * zScale;
      h = h * zScale;
    }
    stageEl.style.width = Math.floor(w) + 'px';
    stageEl.style.height = Math.floor(h) + 'px';
    const sz = document.getElementById('safe-zones-layer');
    if (sz) {
      const gm = S.state.guideMode || (S.state.safeZones ? 'safe' : 'off');
      sz.style.display = gm === 'off' ? 'none' : 'block';
      const showSafe = gm === 'safe' || gm === 'all';
      const showThirds = gm === 'thirds' || gm === 'all';
      const showCenter = gm === 'center' || gm === 'all';
      const szA = sz.querySelector('.sz-action');
      const szT = sz.querySelector('.sz-title');
      const vGuide = sz.querySelector('.sz-vertical');
      if (szA) szA.style.display = showSafe ? 'block' : 'none';
      if (szT) szT.style.display = showSafe ? 'block' : 'none';
      if (vGuide) vGuide.style.display = (showSafe && ratio > 1.2) ? 'block' : 'none';
      const gt = document.getElementById('guide-thirds');
      const gc = document.getElementById('guide-center');
      if (gt) gt.style.display = showThirds ? 'block' : 'none';
      if (gc) gc.style.display = showCenter ? 'block' : 'none';
    }
    updateTransformBox();
  }

  function wirePipDrag() {
    let mode = null, corner = '', sx = 0, sy = 0, orig = null, activePip = null, dragGeom = null, moved = false;
    pipHandle.addEventListener('mousedown', e => {
      e.stopPropagation();
      e.preventDefault();
      activePip = S.pipAt(S.state.playhead);
      if (!activePip) return;
      const activeId = activePip.id;
      if (S.state.selected?.type !== 'pip' || S.state.selected?.id !== activeId) {
        if (typeof S.selectSingle === 'function') S.selectSingle('pip', activeId);
      }
      corner = e.target.dataset?.corner || '';
      mode = corner ? 'resize' : 'move';
      sx = e.clientX; sy = e.clientY;
      orig = resolvePipGeom(activePip);
      dragGeom = { x_pct: orig.x_pct, y_pct: orig.y_pct, w_pct: orig.w_pct, h_pct: orig.h_pct };
      moved = false;
      const rect = stageEl.getBoundingClientRect();
      const aspect = (orig.h_pct || 0.233) / Math.max(0.01, orig.w_pct || 0.233);
      ensureFxLayers(); // guarantees the shared cyan guide lines exist
      const guideX = document.getElementById('tbox-guide-x');
      const guideY = document.getElementById('tbox-guide-y');
      const setPipGuide = (el, pct) => {
        if (!el) return;
        if (pct === null) { el.style.display = 'none'; return; }
        el.style.display = 'block';
        if (el.classList.contains('v')) el.style.left = `${(pct * 100).toFixed(2)}%`;
        else el.style.top = `${(pct * 100).toFixed(2)}%`;
      };
      const onMove = ev => {
        const dx = (ev.clientX - sx) / Math.max(1, rect.width);
        const dy = (ev.clientY - sy) / Math.max(1, rect.height);
        if (Math.abs(ev.clientX - sx) > 1 || Math.abs(ev.clientY - sy) > 1) moved = true;
        // Grid lock: same cyan guides + thresholds as the clip transform box
        const thX = 8 / Math.max(1, rect.width), thY = 8 / Math.max(1, rect.height);
        const snapAxis = (start, size, th, lines) => {
          // Try left/top edge, center and right/bottom edge against each guide line
          let best = null;
          for (const line of lines) {
            for (const [off, val] of [[0, start], [size / 2, start + size / 2], [size, start + size]]) {
              const d = Math.abs(val - line);
              if (d <= th && (!best || d < best.d)) best = { d, start: line - off, line };
            }
          }
          return best;
        };
        let gX = null, gY = null;
        if (mode === 'move') {
          let nx = orig.x_pct + dx, ny = orig.y_pct + dy;
          // Shift locks the drag to the dominant axis
          if (ev.shiftKey) {
            if (Math.abs(ev.clientX - sx) >= Math.abs(ev.clientY - sy)) ny = orig.y_pct;
            else nx = orig.x_pct;
          }
          if (!ev.altKey) {
            const bx = snapAxis(nx, dragGeom.w_pct, thX, [0, 0.5, 1]);
            const by = snapAxis(ny, dragGeom.h_pct, thY, [0, 0.5, 1]);
            if (bx) { nx = bx.start; gX = bx.line; }
            if (by) { ny = by.start; gY = by.line; }
          }
          dragGeom.x_pct = Math.max(0, Math.min(1 - dragGeom.w_pct, +nx.toFixed(4)));
          dragGeom.y_pct = Math.max(0, Math.min(1 - dragGeom.h_pct, +ny.toFixed(4)));
        } else {
          const isLeft = corner.includes('w');
          const isTop = corner.includes('n');
          const maxW = isLeft ? (orig.x_pct + orig.w_pct) : (1 - orig.x_pct);
          let nwRaw = isLeft ? (orig.w_pct - dx) : (orig.w_pct + dx);
          // Snap the dragged vertical edge to stage edges/center
          if (!ev.altKey) {
            const edge = isLeft ? (orig.x_pct + orig.w_pct - nwRaw) : (orig.x_pct + nwRaw);
            for (const line of [0, 0.5, 1]) {
              if (Math.abs(edge - line) <= thX) {
                nwRaw = isLeft ? (orig.x_pct + orig.w_pct - line) : (line - orig.x_pct);
                gX = line; break;
              }
            }
          }
          const nw = Math.max(0.10, Math.min(Math.min(0.60, maxW), +nwRaw.toFixed(4)));
          const nh = +(nw * aspect).toFixed(4);
          if (nh > 0.75) return;
          dragGeom.w_pct = nw; dragGeom.h_pct = nh;
          dragGeom.x_pct = isLeft ? Math.max(0, +(orig.x_pct + (orig.w_pct - nw)).toFixed(4)) : orig.x_pct;
          dragGeom.y_pct = isTop ? Math.max(0, +(orig.y_pct + (orig.h_pct - nh)).toFixed(4)) : orig.y_pct;
          if (dragGeom.y_pct + dragGeom.h_pct > 1) dragGeom.y_pct = +(1 - dragGeom.h_pct).toFixed(4);
          if (gX !== null && Math.abs((isLeft ? dragGeom.x_pct : dragGeom.x_pct + nw) - gX) > 0.002) gX = null;
        }
        setPipGuide(guideX, gX); setPipGuide(guideY, gY);
        // Preview on a shallow clone so S.mutate records the pre-drag state for undo
        applyPipStyle({ ...activePip, ...dragGeom });
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
        setPipGuide(guideX, null); setPipGuide(guideY, null);
        if (!moved) return;
        const finalGeom = { ...dragGeom };
        S.mutate(p => {
          const target = (p.pip_windows || []).find(w => w.id === activeId);
          if (!target) return;
          target.x_pct = finalGeom.x_pct;
          target.y_pct = finalGeom.y_pct;
          target.w_pct = finalGeom.w_pct;
          target.h_pct = finalGeom.h_pct;
          if (mode === 'resize') delete target.scale;
        }, 'pip_style', true);
      };
      window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp);
    });
  }

  function init() {
    vidA = document.getElementById('vid-a'); vidB = document.getElementById('vid-b');
    vidIns = document.getElementById('vid-ins'); imgStage = document.getElementById('img-stage');
    vidPip = document.getElementById('vid-pip'); pipHandle = document.getElementById('pip-handle');
    fadeCurtain = document.getElementById('fade-curtain'); textLayer = document.getElementById('text-overlay-layer');
    stageBadge = document.getElementById('stage-badge'); stageEl = document.getElementById('preview-stage');
    shuttleBadge = document.getElementById('shuttle-badge');
    ensureFxLayers();
    fitPlayer();
    if (window.ResizeObserver && stageEl?.parentElement) {
      new ResizeObserver(() => fitPlayer()).observe(stageEl.parentElement);
    }
    window.addEventListener('resize', fitPlayer);
    const redrawActiveVideoFx = (el, idx) => {
      const tok = Number(el.dataset.reqToken || 0);
      if (tok !== previewReqToken || el !== curVid()) return;
      if (!currentShotInfo?.shot || currentShotInfo.shot.kind === 'photo') return;
      const s = currentShotInfo.shot;
      if ((s.bg_mode || S.state.project?.bg_mode) === 'blur') {
        lastBgDrawKey = '';
        applyCanvasBackground(s, el, `${curVideoSrc[idx]}|${el.currentTime.toFixed(2)}`);
      }
      if (isChromaEnabled(s)) {
        if (tok !== previewReqToken || el !== curVid()) return;
        lastCkKey = '';
        const dur = Math.max(0.1, currentShotInfo.end - currentShotInfo.start);
        const localT = S.state.playhead - currentShotInfo.start;
        const ckActive = renderChromaKey(s, el, `${curVideoSrc[idx]}|${el.currentTime.toFixed(3)}`);
        if (ckActive) {
          currentEvalProps = applyClipVisuals(ckCanvas, s, localT, dur, {
            isPhoto: false,
            isTransparentBg: true,
            transition: evalTransition(s, localT, dur),
          });
        }
      } else {
        const effClip = currentAdj ? mergeClipWithAdjustment(s, currentAdj) : s;
        if (effClip.lut_id && effClip.lut_id !== 'none') {
          lastLutKey = '';
          const dur = Math.max(0.1, currentShotInfo.end - currentShotInfo.start);
          const localT = S.state.playhead - currentShotInfo.start;
          if (renderLiveLut(effClip, el, `${curVideoSrc[idx]}|${el.currentTime.toFixed(3)}`, false)) {
            currentEvalProps = applyClipVisuals(lutCanvas, s, localT, dur, {
              isPhoto: false,
              isTransparentBg: true,
              transition: evalTransition(s, localT, dur),
            });
          }
        }
      }
    };
    [vidA, vidB].forEach((el, idx) => {
      el.addEventListener('loadedmetadata', () => {
        if (pendingVidTime[idx] !== null) {
          try { el.currentTime = pendingVidTime[idx]; } catch {}
          pendingVidTime[idx] = null;
        }
        if (el === curVid() && Number(el.dataset.reqToken || 0) === previewReqToken) {
          updateTransformBox();
        }
      });
      el.addEventListener('seeked', () => redrawActiveVideoFx(el, idx));
      el.addEventListener('loadeddata', () => redrawActiveVideoFx(el, idx));
      el.addEventListener('canplay', () => redrawActiveVideoFx(el, idx));
      el.addEventListener('error', () => {
        const failedCutout = el.dataset.cutoutRaw || '';
        if (failedCutout) {
          const tok = Number(el.dataset.reqToken || 0);
          failedCutoutSrcs.add(failedCutout);
          el.dataset.cutoutRaw = '';
          curVideoSrc[idx] = '';
          preloadedKey = '';
          if (el === curVid() && tok === previewReqToken) syncFrame(true, false);
        }
      });
    });
    imgStage?.addEventListener('load', () => {
      const s = currentShotInfo?.shot;
      const curEff = s ? effectiveShotMedia(s) : null;
      // Only bail if the active shot no longer wants THIS image (prevents invisible photos when previewReqToken bumps mid-scrub)
      if (!s || !curEff?.isImg || curEff.url !== imgStage.dataset.src) return;
      let replacedByCanvas = false;
      if (curEff.isImg) {
        if ((s.bg_mode || S.state.project?.bg_mode) === 'blur') {
          lastBgDrawKey = '';
          applyCanvasBackground(s, imgStage, imgStage.dataset.src || '');
        }
        if (isChromaEnabled(s)) {
          lastCkKey = '';
          const dur = Math.max(0.1, currentShotInfo.end - currentShotInfo.start);
          const localT = S.state.playhead - currentShotInfo.start;
          const ckActive = renderChromaKey(s, imgStage, imgStage.dataset.src || '');
          if (ckActive) {
            replacedByCanvas = true;
            currentEvalProps = applyClipVisuals(ckCanvas, s, localT, dur, {
              isPhoto: true,
              isTransparentBg: true,
              transition: evalTransition(s, localT, dur),
            });
          }
        } else {
          const effClip = currentAdj ? mergeClipWithAdjustment(s, currentAdj) : s;
          if (effClip.lut_id && effClip.lut_id !== 'none') {
            lastLutKey = '';
            const dur = Math.max(0.1, currentShotInfo.end - currentShotInfo.start);
            const localT = S.state.playhead - currentShotInfo.start;
            if (renderLiveLut(effClip, imgStage, imgStage.dataset.src || '', true)) {
              replacedByCanvas = true;
              currentEvalProps = applyClipVisuals(lutCanvas, s, localT, dur, {
                isPhoto: true,
                isTransparentBg: true,
                transition: evalTransition(s, localT, dur),
              });
            }
          }
        }
      }
      if (!replacedByCanvas) setStyle(imgStage, 'visibility', 'visible');
      updateTransformBox();
    });
    imgStage?.addEventListener('error', () => {
      const failedCutout = imgStage.dataset.cutoutRaw || '';
      if (failedCutout) {
        const tok = Number(imgStage.dataset.reqToken || 0);
        failedCutoutSrcs.add(failedCutout);
        imgStage.dataset.cutoutRaw = '';
        imgStage.dataset.src = '';
        if (tok === previewReqToken) syncFrame(true, false);
      }
    });
    vidPip.addEventListener('loadedmetadata', () => {
      if (pendingPipTime !== null) { try { vidPip.currentTime = pendingPipTime; } catch {} pendingPipTime = null; }
    });
    wirePipDrag();
    S.subscribe(r => {
      if (r === 'select') {
        updateTransformBox();
        if (graphicsLayer && !activeInsert) window.GraphicsPack?.renderOverlays?.(graphicsLayer, S.state.playhead, S.state);
        return;
      }
      if (['loaded','external_reload','edit','undo','redo','pip_style','mixer'].includes(r)) {
        if (r === 'loaded' || r === 'external_reload') {
          failedCutoutSrcs.clear();
          lastActiveShotId = null;
          prevShotKind = '';
          prevShotWasOverlay = false;
          crossfadeFromKind = '';
          crossfadeShotId = '';
          lastVoClipId = '';
          preloadedVoKey = '';
          previewReqToken++;
          armSyncGuard(250);
          stallStartedAt = 0;
          if (r === 'loaded') {
            curVideoSrc = ['', ''];
            curUnderSrc = ['', ''];
            pendingUnderTime = [null, null];
            preloadedKey = '';
            preloadedUnderKey = '';
            preloadedImgs.clear();
            if (vidPip) vidPip.dataset.src = '';
            if (imgStage) imgStage.dataset.src = '';
            resetAudioPools();
            curVoUrl = '';
            ensureVoElement();
            fitPlayer();
          }
          if (S.state.playing) anchorClock(S.state.playhead, S.state.shuttleRate || 1);
        }
        lastTextSig = '';
        lastCkKey = '';
        lastLutKey = '';
        window.GraphicsPack?.invalidateCache?.();
        if (r !== 'mixer') { applyPipStyle(S.pipAt(S.state.playhead)); syncFrame(true, false); }
        else applyMixerAt(S.state.playhead);
      }
    });
  }

  return {
    init, play, pause, togglePlay, seek, syncFrame, applyMixerAt, fitPlayer, setUseProxy, evalSpeedCurve,
    getMasterAudio: () => ({ audioCtx, masterGain }),
  };
})();
