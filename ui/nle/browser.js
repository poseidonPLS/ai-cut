// Cut.app browser (media bin): shots and their takes, narration lines, sound, imported and loose media.
// Click selects the source for E / W / D / Q; double-click (or Return) opens it in the viewer with I/O marks;
// hovering a thumbnail skims through the clip. Data: GET /api/cut/bin.

import { tc } from './geom.js';

const VERDICT_TEXT = { approve: 'Approved', snip: 'Trim it', fix: 'Fix', reroll: 'Re-roll', reject: 'Rejected', superseded: 'Replaced' };
const STATUS_ORDER = ['Re-roll', 'Fix the face', 'Fix in Flow', 'Trim it', 'Rejected', '', 'Approved', 'Replaced'];
const FILTERS = { all: () => true, shots: (r) => r.group === 'Shots', vo: (r) => r.group === 'Narration', music: (r) => r.group === 'Sound', media: (r) => r.group === 'Other media' };

export function createBrowser(ctx) {
  const { S, el } = ctx;
  let rows = [];
  let filter = 'all';
  let query = '';
  let skimTimer = 0;
  // Final Cut style views, remembered between launches: filmstrip (big skimmable thumbnails) or list (columns)
  const pref = (k, d) => localStorage.getItem(`cut.bin.${k}`) ?? d;
  let view = pref('view', 'list');
  let size = Number(pref('size', 100));
  let sort = pref('sort', 'story');
  let sortDir = 1;

  const fps = () => S.tl?.fps || S.bin?.fps || 24;
  const durText = (f) => (Number.isInteger(f) ? `${(f / fps()).toFixed(1)} s` : '');

  /** Flat rows from the bin JSON: {key, group, label, sub, kind, file, url, thumb, dur_f, slot, cand, takes, locked}. */
  function build(bin) {
    const out = [];
    for (const s of bin.slots ?? []) {
      const take = s.takes.find((t) => t.id === s.active) ?? s.takes[0];
      if (!take) continue;
      out.push({
        key: `slot:${s.id}`, group: s.takes.every((t) => t.kind === 'audio') ? 'Sound' : 'Shots', label: s.id,
        sub: [s.medium, s.in_cut.length ? '' : 'not in the cut', s.verdict === 'approve' ? 'approved' : s.verdict].filter(Boolean).join(', ') || s.chapter,
        kind: take.kind, file: take.file, url: take.url, thumb: take.thumb, dur_f: take.dur_f, slot: s.id, cand: s.active,
        takes: s.takes.map((t) => t.id), active: s.active, locked: s.locked, takeRows: s.takes,
        type: s.medium || (take.kind === 'audio' ? 'Sound' : 'Video'), status: s.locked ? 'Approved' : VERDICT_TEXT[s.verdict] ?? '', inCut: s.in_cut.length > 0,
      });
    }
    for (const v of bin.vo ?? []) {
      if (!v.file) continue;
      out.push({ key: `vo:${v.id}`, group: 'Narration', label: v.id, sub: v.text, kind: 'audio', file: v.file, url: v.url, thumb: null, dur_f: v.dur_f, item: v.item });
    }
    for (const m of bin.music ?? []) out.push({ key: `music:${m.item}`, group: 'Sound', label: m.file.split('/').pop(), sub: `${m.role} on ${m.track}`, kind: 'audio', file: m.file, url: m.url, thumb: null, dur_f: m.dur_f, item: m.item });
    for (const m of [...(bin.media ?? []), ...(bin.loose ?? [])]) {
      out.push({
        key: `file:${m.file}`, group: m.kind === 'audio' ? 'Sound' : 'Other media', label: m.file.split('/').pop(), sub: m.file.split('/').slice(0, -1).join('/'),
        kind: m.kind, file: m.file, url: m.url, thumb: m.thumb, dur_f: m.dur_f,
      });
    }
    return out;
  }

  async function load() {
    try {
      S.bin = await ctx.getJSON('/api/cut/bin');
      rows = build(S.bin);
      render();
    } catch (e) {
      el.binFoot.textContent = `Browser: ${ctx.errText(e)}`;
    }
  }

  function visible() {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => FILTERS[filter](r) && (!q || `${r.label} ${r.sub ?? ''} ${r.file ?? ''}`.toLowerCase().includes(q)));
  }

  function sorted(list) {
    if (sort === 'story') return list;
    const key = {
      name: (r) => r.label.toLowerCase(),
      dur: (r) => r.dur_f ?? 0,
      status: (r) => STATUS_ORDER.indexOf(r.status ?? ''),
      takes: (r) => r.takes?.length ?? 0,
    }[sort];
    return [...list].sort((a, b) => (key(a) < key(b) ? -sortDir : key(a) > key(b) ? sortDir : 0));
  }

  const thumbH = () => (view === 'filmstrip' ? Math.round((size * 9) / 16) * 2 : 72);
  const thumbStyle = (r) => (r.thumb ? `style="background-image:url('${ctx.esc(r.thumb)}&h=${thumbH()}')"` : '');
  const takesHtml = (r) =>
    (r.takes?.length ?? 0) > 1
      ? `<span class="bin-takes" title="Takes: click one to pick it, double-click to view it">${r.takes.map((t) => `<span class="${t === r.active ? 'on' : ''}" data-take="${ctx.esc(t)}">${ctx.esc(t)}</span>`).join('')}</span>`
      : '';
  const rowId = (r) => `bin-${ctx.esc(r.key.replace(/[^A-Za-z0-9_-]/g, '_'))}`;
  const badge = (r) => (r.locked ? '<span class="badge locked">approved</span>' : r.status ? `<span class="badge fix">${ctx.esc(r.status)}</span>` : '');

  function render() {
    const list = sorted(visible());
    const grouped = sort === 'story';
    el.binList.className = `bin-list view-${view}`;
    el.binList.style.setProperty('--tile', `${size}px`);
    let html = '';
    if (view === 'list') {
      const col = (k, l) => `<button type="button" class="bin-col" data-sort="${k}" aria-pressed="${sort === k}">${l}${sort === k ? (sortDir > 0 ? ' &#9652;' : ' &#9662;') : ''}</button>`;
      html += `<div class="bin-head" role="presentation"><span></span>${col('name', 'Name')}${col('status', 'Status')}${col('takes', 'Takes')}${col('dur', 'Length')}</div>`;
    }
    let group = '';
    for (const r of list) {
      if (grouped && r.group !== group) {
        group = r.group;
        html += `<div class="bin-group" role="presentation">${ctx.esc(group)}</div>`;
      }
      const sel = S.binKey === r.key;
      const dim = r.slot && r.inCut === false ? ' unused' : '';
      if (view === 'filmstrip') {
        html += `<div class="bin-row bin-tile${dim}" role="option" id="${rowId(r)}" aria-selected="${sel}" data-key="${ctx.esc(r.key)}" title="${ctx.esc(r.file ?? '')}">
          <div class="bin-thumb ${r.kind === 'audio' ? 'audio' : ''}" ${thumbStyle(r)}><span class="bin-dur tabular">${durText(r.dur_f)}</span></div>
          <div class="bin-name"><b>${ctx.esc(r.label)}</b>${badge(r)}${takesHtml(r)}</div></div>`;
      } else {
        html += `<div class="bin-row${dim}" role="option" id="${rowId(r)}" aria-selected="${sel}" data-key="${ctx.esc(r.key)}" title="${ctx.esc(r.file ?? '')}">
          <div class="bin-thumb ${r.kind === 'audio' ? 'audio' : ''}" ${thumbStyle(r)}></div>
          <div class="bin-name"><b>${ctx.esc(r.label)}</b><small>${ctx.esc(r.type ?? r.sub ?? '')}${r.slot && !r.inCut ? ', not in the cut' : ''}</small></div>
          <span class="bin-status">${badge(r)}</span>
          <span class="bin-ntakes">${takesHtml(r) || (r.takes?.length === 1 ? '<span class="dim">1</span>' : '')}</span>
          <span class="bin-dur tabular">${durText(r.dur_f)}</span></div>`;
      }
    }
    el.binList.innerHTML = html || '<div class="bin-group">Nothing matches.</div>';
    for (const b of document.querySelectorAll('[data-binv]')) b.setAttribute('aria-pressed', String(b.dataset.binv === view));
    el.binSize.hidden = view !== 'filmstrip';
    el.binSize.value = String(size);
    el.binSort.value = sort;
    renderFoot();
    const cur = el.binList.querySelector('[aria-selected="true"]');
    el.binList.setAttribute('aria-activedescendant', cur?.id ?? '');
  }

  function renderFoot() {
    const n = rows.length;
    el.binFoot.textContent = S.source ? `Source: ${S.source.label}${S.source.in_f != null || S.source.out_f != null ? `, ${tc(S.source.in_f ?? 0, fps())} to ${S.source.out_f != null ? tc(S.source.out_f, fps()) : 'end'}` : ''}` : `${n} items${S.bin?.loose_cut ? ' (list cut short)' : ''}. Click to pick, double-click to view.`;
  }

  const rowOf = (key) => rows.find((r) => r.key === key);

  /** The source object E / W / D / Q use. Keeps I/O when the same take is picked again. */
  function sourceOf(r, cand = null) {
    const c = cand ?? r.cand ?? null;
    const t = r.takeRows?.find((x) => x.id === c);
    const prev = S.source && S.source.key === r.key && S.source.cand === c ? S.source : null;
    return {
      key: r.key, label: r.label + (c && r.takes?.length > 1 ? ` take ${c}` : ''), slot: r.slot ?? null, cand: r.slot ? c : null,
      file: t?.file ?? r.file, url: t?.url ?? r.url, kind: t?.kind ?? r.kind, dur_f: t?.dur_f ?? r.dur_f, fps: fps(),
      in_f: prev?.in_f ?? null, out_f: prev?.out_f ?? null,
    };
  }

  function pick(key, { open = false, cand = null } = {}) {
    const r = rowOf(key);
    if (!r) return;
    S.binKey = key;
    S.source = sourceOf(r, cand);
    // selection only: no rebuild, so a double-click lands on the same row element
    for (const row of el.binList.querySelectorAll('.bin-row')) row.setAttribute('aria-selected', String(row.dataset.key === key));
    el.binList.setAttribute('aria-activedescendant', el.binList.querySelector('[aria-selected="true"]')?.id ?? '');
    renderFoot();
    el.binList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    if (open) ctx.viewer.openSource(S.source);
    ctx.renderInspector();
  }

  el.binList.addEventListener('click', (e) => {
    const col = e.target.closest('.bin-col');
    if (col) {
      if (sort === col.dataset.sort) sortDir = -sortDir;
      else (sort = col.dataset.sort), (sortDir = 1);
      localStorage.setItem('cut.bin.sort', sort);
      return render();
    }
    const row = e.target.closest('.bin-row');
    if (row) pick(row.dataset.key, { cand: e.target.closest('[data-take]')?.dataset.take ?? null });
  });
  el.binList.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.bin-row');
    if (row) pick(row.dataset.key, { open: true, cand: e.target.closest('[data-take]')?.dataset.take ?? null });
  });
  el.binList.addEventListener('keydown', (e) => {
    const list = visible();
    const at = list.findIndex((r) => r.key === S.binKey);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const next = list[Math.max(0, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) pick(next.key);
    } else if (e.key === 'Enter' && at >= 0) {
      e.preventDefault();
      e.stopPropagation();
      pick(list[at].key, { open: true });
    }
  });

  // skim on hover: the thumbnail follows the pointer through the clip (0.5 s steps)
  el.binList.addEventListener('pointermove', (e) => {
    const th = e.target.closest('.bin-thumb');
    if (!th) return;
    const r = rowOf(th.closest('.bin-row')?.dataset.key);
    if (!r?.thumb || r.kind !== 'video' || !r.dur_f) return;
    const box = th.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    const t = Math.round(((frac * r.dur_f) / fps()) * 2) / 2;
    let line = th.querySelector('.skimline');
    if (!line) {
      line = document.createElement('span');
      line.className = 'skimline';
      th.append(line);
    }
    line.style.left = `${frac * 100}%`;
    clearTimeout(skimTimer);
    skimTimer = setTimeout(() => {
      th.style.backgroundImage = `url('${r.thumb}&h=${thumbH()}&t=${t}')`;
    }, 40);
  });
  el.binList.addEventListener('pointerout', (e) => {
    const th = e.target.closest('.bin-thumb');
    if (!th || th.contains(e.relatedTarget)) return;
    const r = rowOf(th.closest('.bin-row')?.dataset.key);
    th.querySelector('.skimline')?.remove();
    if (r?.thumb) th.style.backgroundImage = `url('${r.thumb}&h=${thumbH()}')`;
  });

  el.binSearch.addEventListener('input', () => {
    query = el.binSearch.value;
    render();
  });
  for (const b of document.querySelectorAll('[data-binf]')) {
    b.addEventListener('click', () => {
      filter = b.dataset.binf;
      for (const x of document.querySelectorAll('[data-binf]')) x.setAttribute('aria-pressed', String(x === b));
      render();
    });
  }

  for (const b of document.querySelectorAll('[data-binv]')) {
    b.addEventListener('click', () => {
      view = b.dataset.binv;
      localStorage.setItem('cut.bin.view', view);
      render();
    });
  }
  el.binSize.addEventListener('input', () => {
    size = Number(el.binSize.value);
    localStorage.setItem('cut.bin.size', String(size));
    el.binList.style.setProperty('--tile', `${size}px`);
  });
  el.binSize.addEventListener('change', render); // sharper thumbnails once the slider stops
  el.binSort.addEventListener('change', () => {
    sort = el.binSort.value;
    sortDir = 1;
    localStorage.setItem('cut.bin.sort', sort);
    render();
  });

  return { load, render, renderFoot, pick, sourceOf, rowOf };
}
