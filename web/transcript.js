// Minimal clean Transcript list with inline filler word highlighting (um, uh, like, you know) & Fillers filter
window.TranscriptView = (() => {
  const S = window.EditorState;
  let listEl, searchEl, fillerBtn;
  let lastActiveId = null;
  let fillersOnly = false;

  const FILLER_RE = /\b(um+|uh+|er+|ah+|you know|i mean|kind of|sort of|basically|literally|like)\b/gi;

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function hasFiller(txt) {
    FILLER_RE.lastIndex = 0;
    return FILLER_RE.test(txt || '');
  }

  function highlightFillers(txt) {
    const esc = escHtml(txt);
    return esc.replace(FILLER_RE, m => `<mark class="filler-hl">${m}</mark>`);
  }

  function shortTime(sec) {
    const v = Math.max(0, Number(sec) || 0);
    const m = Math.floor(v / 60), s = Math.floor(v % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function escapeAttrSelector(val) {
    const str = String(val ?? '');
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return str.replace(/["\\]/g, '\\$&');
  }

  function cutAllFillers() {
    if (!S.state.project) return 0;
    const lines = S.state.project.transcript || [];
    const targets = lines.filter(tr => !tr.cut && hasFiller(tr.text));
    if (!targets.length) {
      S.showToast?.('No uncut filler lines found');
      return 0;
    }
    const ids = new Set(targets.map(tr => tr.id));
    let count = 0;
    S.mutate(p => {
      for (const item of (p.transcript || [])) {
        if (!item.cut && ids.has(item.id)) {
          item.cut = true;
          count++;
        }
      }
    }, 'edit');
    S.showToast?.(`Cut ${count} filler line${count === 1 ? '' : 's'}`);
    return count;
  }

  function render() {
    if (!S.state.project || !listEl) return;
    const q = (searchEl?.value || '').toLowerCase().trim();
    const lines = S.state.project.transcript || [];
    const fillerCount = lines.filter(tr => !tr.cut && hasFiller(tr.text)).length;
    if (fillerBtn) {
      fillerBtn.textContent = fillerCount ? `Fillers · ${fillerCount}` : 'Fillers';
      fillerBtn.classList.toggle('active', fillersOnly);
    }

    listEl.innerHTML = '';
    for (const tr of lines) {
      const f = hasFiller(tr.text);
      if (fillersOnly && !f) continue;
      if (q && !(tr.text || '').toLowerCase().includes(q)) continue;
      const el = document.createElement('div');
      el.className = 'tr-row' + (tr.cut ? ' cut' : '') + (f && !tr.cut ? ' has-filler' : '');
      el.dataset.id = tr.id;
      el.innerHTML = `
        <span class="tr-time">${shortTime(tr.start)}</span>
        <span class="tr-txt">${f ? highlightFillers(tr.text) : escHtml(tr.text || '')}</span>
        <button class="tr-del" title="${tr.cut ? 'Restore' : 'Cut line'}">${tr.cut ? '↺' : '✕'}</button>`;
      el.addEventListener('click', e => {
        if (e.target.classList.contains('tr-del')) return;
        window.PreviewEngine?.seek?.(tr.start);
      });
      el.querySelector('.tr-del')?.addEventListener('click', e => {
        e.stopPropagation();
        S.mutate(p => {
          const item = (p.transcript || []).find(x => x.id === tr.id);
          if (item) item.cut = !item.cut;
        }, 'edit');
      });
      listEl.appendChild(el);
    }
    highlightActive();
  }

  function highlightActive() {
    if (!S.state.project || !listEl) return;
    const t = S.state.playhead;
    const active = (S.state.project.transcript || []).find(tr => t >= tr.start && t < tr.end);
    const id = active ? active.id : null;
    if (id === lastActiveId) return;
    lastActiveId = id;
    listEl.querySelectorAll('.tr-row.active').forEach(x => x.classList.remove('active'));
    if (id !== null && id !== undefined) {
      const node = listEl.querySelector(`.tr-row[data-id="${escapeAttrSelector(id)}"]`);
      if (node) {
        node.classList.add('active');
        if (S.state.playing) node.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function init() {
    listEl = document.getElementById('transcript-list');
    searchEl = document.getElementById('transcript-search');
    fillerBtn = document.getElementById('btn-filter-fillers');
    searchEl?.addEventListener('input', render);
    fillerBtn?.addEventListener('click', () => { fillersOnly = !fillersOnly; render(); });
    S.subscribe(reason => {
      if (reason === 'playhead') highlightActive();
      else render();
    });
  }

  return { init, render, cutAllFillers };
})();
