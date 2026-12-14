// Cut.app main window (U3 UI): Browser, Viewer, Inspector, toolbar and Timeline, Final Cut feel and shortcuts.
// Served by ai-cut serve at /cut-ui/nle/?root=<abs episode>. Every edit is an ai-cut op through POST /api/cut/op
// (actor "editor", baseRev), the same log and undo history the agents use. Contract: docs/DESIGN.md "Cut.app contract".

import { fitZoom, findItem, isV1, itemAtF, itemEnd, nextEdit, parseTc, prevEdit, tc, totalOf, zoomIn, zoomOut, MIN_PPF, MAX_PPF } from './geom.js';
import { REPEATABLE, commandFor, menuCommand } from './keymap.js';
import { Nothing, addTextOps, allIds, bladeAllOps, bladeOps, deleteOps, enableOps, feedbackTarget, nextTinted, nudgeOps, sourceOps, takeStepOps } from './opbuild.js';
import { createViewer, playedIds } from './viewer.js';
import { createTimeline } from './timeline.js';
import { createBrowser } from './browser.js';
import { createInspector } from './inspector.js';
import { createAgents } from './agents.js';
import { createExport } from './export.js';
import { binMenuFor, createContextMenu, menuFor, takesMenuFor } from './ctxmenu.js';

const ACTOR = 'editor';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const ERR_TEXT = {
  E_LOCKED: 'That is approved or on a locked track. Unlock it first.',
  E_NO_ROOM: 'No room: the narration needs that space.',
  E_CONFLICT: 'Someone else changed the cut just now. It has been reloaded; try again.',
  E_OVERLAP: 'That would overlap another clip.',
  E_BUSY: 'Busy. Try again in a moment.',
  E_ROOT: 'That episode is not in a watched folder.',
  E_DAMAGED: 'The timeline file needs a repair: run ai-cut doctor --repair.',
};
function errText(e) {
  const base = ERR_TEXT[e?.code];
  if (e?.code === 'E_CONFLICT' && e.message && /cannot undo/.test(e.message)) return e.message;
  if (e?.code === 'E_NO_ROOM' && e.message) return e.message;
  return base ?? e?.message ?? String(e);
}

const params = new URLSearchParams(location.search);
const S = {
  root: params.get('root') ?? '',
  realRoot: '',
  tl: null,
  preview: null,
  plan: null,
  bin: null,
  playhead: 0,
  srcF: 0,
  playing: false,
  rate: 0,
  sel: new Set(),
  edge: null,
  tool: 'select',
  ppf: 1,
  snap: true,
  skim: false,
  range: null,
  source: null,
  binKey: null,
  mode: 'timeline',
  tint: new Map(), // item id -> actor, for clips agents changed that the editor has not played yet
  moved: new Map(), // item id -> actor, for clips that only slid in time after an agent's edit (faint mark)
};

const el = {
  video: $('viewer-video'), img: $('viewer-img'), hole: $('viewer-hole'), overlay: $('viewer-overlay'), empty: $('viewer-empty'),
  viewerWhat: $('viewer-what'), viewerBack: $('viewer-back'), scrub: $('viewer-scrub'), scrubRange: $('viewer-scrub-range'), scrubHead: $('viewer-scrub-head'), stage: $('viewer-stage'), viewerRange: $('viewer-range'),
  play: $('t-play'), tc: $('t-tc'), rateText: $('t-rate'), modeText: $('t-mode'),
  scroll: $('tl-scroll'), canvas: $('tl-canvas'), rows: $('tl-rows'), rulerLane: $('tl-ruler-lane'), corner: $('tl-corner'),
  playhead: $('tl-playhead'), skim: $('tl-skim'), snapline: $('tl-snapline'), range: $('tl-range'), toast: $('toast'),
  status: $('tb-status'), snapBtn: $('tb-snap'), skimBtn: $('tb-skim'), zoom: $('tb-zoom'),
  projBtn: $('proj-btn'), binList: $('bin-list'), binFoot: $('bin-foot'), binSearch: $('bin-search'), binSize: $('bin-size'), binSort: $('bin-sort'),
  insp: $('insp-body'), hist: $('hist-body'), tabInsp: $('tab-insp'), tabHist: $('tab-hist'), picker: $('picker'),
  agents: $('agents-body'), tabAgents: $('tab-agents'), askForm: $('ask'), askText: $('ask-text'), askGo: $('ask-go'), askStop: $('ask-stop'),
  exportBack: $('export-back'), exportBody: $('export-body'), exportClose: $('export-close'),
};

// ---- network ----
function urlFor(p, extra = {}) {
  const u = new URL(p, location.origin);
  if (S.root) u.searchParams.set('root', S.root);
  for (const [k, v] of Object.entries(extra)) if (v != null) u.searchParams.set(k, String(v));
  return u.pathname + u.search;
}
async function readJson(res) {
  let j = {};
  try {
    j = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw Object.assign(new Error(j.message || `${res.status} ${res.statusText}`), { code: j.error, status: res.status, data: j });
  return j;
}
const getJSON = (p, extra) => fetch(urlFor(p, extra)).then(readJson);
const postJSON = (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: S.root, actor: ACTOR, ...body }) }).then(readJson);
const mediaUrl = (rel) => `/api/cut/media?root=${encodeURIComponent(S.root)}&p=${encodeURIComponent(rel)}`;
const thumbUrl = (file, t, h) => `/api/cut/thumb?root=${encodeURIComponent(S.root)}&file=${encodeURIComponent(file)}${t != null ? `&t=${t}` : ''}${h ? `&h=${h}` : ''}`;
const getPeaks = (file) => getJSON('/api/cut/peaks', { file });

// ---- messages ----
let toastTimer = 0;
function say(text, kind = '') {
  el.toast.textContent = text;
  el.toast.className = `toast ${kind}`;
  el.toast.hidden = !text;
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => (el.toast.hidden = true), kind === 'bad' ? 7000 : 4000);
}
const status = (text) => (el.status.textContent = text ?? '');

// ---- the context the parts share ----
const ctx = {
  S, el, esc, errText, getJSON, postJSON, mediaUrl, thumbUrl, getPeaks, say, status,
  edit, reload, seek, select, toggleSelect, undo,
  onTime, onZoom, menu, importPaths, makePreview, openSlotSource,
  renderAll: () => renderAll(),
  renderInspector: () => inspector.render(),
  renderTransport: () => renderTransport(),
};
const viewer = createViewer(ctx);
ctx.viewer = viewer;
const timeline = createTimeline(ctx);
ctx.timeline = timeline;
const browser = createBrowser(ctx);
const inspector = createInspector(ctx);
ctx.showTab = (which) => inspector.showTab(which);
const agents = createAgents(ctx);
const exporter = createExport(ctx);
ctx.focusAsk = () => agents.focus();

// ---- right-click menu: feedback and edits for what is under the pointer ----
const ctxMenu = createContextMenu(ctx, (en) => {
  if (en.act === 'seek') seek(en.args.f);
  if (en.act === 'select' || en.act === 'ask') select([en.args.id], null);
  if (en.act === 'ask') ctx.focusAsk();
  if (en.act === 'view-take') {
    const hit = [...S.sel].map((id) => findItem(S.tl, id)).find((h) => h?.item.slot === en.args.slot);
    openSlotSource(en.args.slot, en.args.cand ?? null, hit?.item ?? null);
  }
  if (en.act === 'project') openProject(en.args.root);
  if (en.act === 'bin-pick') browser.pick(en.args.key);
  if (en.act === 'show-in-tl') {
    if (S.mode === 'source') viewer.backToTimeline();
    select(en.args.ids, null);
    seek(en.args.f);
    timeline.follow();
  }
  if (en.act === 'bin-open') browser.pick(en.args.key, { open: true });
  if (en.cmd) run(en.cmd);
  if (en.ops) edit(en.ops, en.done);
});
// ---- resizable panes: drag the dividers; sizes are remembered (double-click a divider to reset) ----
(() => {
  const app = document.getElementById('app');
  const VARS = { l: '--col-l', r: '--col-r', t: '--row-top' };
  const saved = JSON.parse(localStorage.getItem('cut.layout') || '{}');
  for (const [k, v] of Object.entries(saved)) if (VARS[k] && Number.isFinite(v)) app.style.setProperty(VARS[k], `${v}px`);
  const save = () => localStorage.setItem('cut.layout', JSON.stringify(saved));
  for (const h of document.querySelectorAll('[data-split]')) {
    const k = h.dataset.split;
    h.addEventListener('dblclick', () => {
      delete saved[k];
      app.style.removeProperty(VARS[k]);
      save();
      timeline.render();
    });
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      try { h.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      h.classList.add('dragging');
      document.body.classList.add('resizing');
      document.body.style.cursor = k === 't' ? 'row-resize' : 'col-resize';
      const box = app.getBoundingClientRect();
      const move = (ev) => {
        let v;
        if (k === 'l') v = Math.min(Math.max(ev.clientX - box.left, 180), box.width - 520);
        if (k === 'r') v = Math.min(Math.max(box.right - ev.clientX, 200), box.width - 520);
        if (k === 't') v = Math.min(Math.max(ev.clientY - box.top, 180), box.height - 38 - 140);
        saved[k] = Math.round(v);
        app.style.setProperty(VARS[k], `${saved[k]}px`);
      };
      const up = () => {
        h.classList.remove('dragging');
        document.body.classList.remove('resizing');
        document.body.style.cursor = '';
        h.removeEventListener('pointermove', move);
        h.removeEventListener('pointerup', up);
        h.removeEventListener('pointercancel', up);
        save();
        timeline.render();
      };
      h.addEventListener('pointermove', move);
      h.addEventListener('pointerup', up);
      h.addEventListener('pointercancel', up);
    });
  }
})();

el.projBtn.addEventListener('click', () => {
  const r = el.projBtn.getBoundingClientRect();
  ctxMenu.open(projectMenu(), r.left, r.bottom + 2);
});
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'Tab') {
    e.preventDefault();
    const other = recents().find((p) => p.root !== S.realRoot);
    if (other) openProject(other.root);
    else say('No other project opened yet.');
  }
}, true);

// the takes badge on a clip: click to see every take and switch
document.addEventListener('click', (e) => {
  const pill = e.target.closest('.takes-pill');
  if (!pill || !S.tl) return;
  e.stopPropagation();
  if (!S.sel.has(pill.dataset.takes)) select([pill.dataset.takes], null);
  const r = pill.getBoundingClientRect();
  ctxMenu.open(takesMenuFor(S.tl, pill.dataset.takes), r.left, r.bottom + 2);
}, true);
document.addEventListener('contextmenu', (e) => {
  if (!S.tl || e.target.closest('input, textarea, .ctxmenu')) return;
  const binRow = e.target.closest('.bin-row');
  if (binRow) {
    const r = browser.rowOf(binRow.dataset.key);
    if (!r) return;
    e.preventDefault();
    browser.pick(r.key);
    return ctxMenu.open(binMenuFor(S.tl, r), e.clientX, e.clientY);
  }
  const row = e.target.closest('.tl-row, .tl-head, .tl-lane');
  if (!row) return;
  e.preventDefault();
  const head = e.target.closest('.tl-head');
  const clipEl = e.target.closest('.clip');
  const f = timeline.frameAt(e.clientX);
  let info;
  if (head) info = { kind: 'track', track: head.closest('[data-track]')?.dataset.track };
  else if (clipEl) {
    info = { kind: 'clip', id: clipEl.dataset.id, f };
    if (!S.sel.has(clipEl.dataset.id)) select([clipEl.dataset.id], null);
  } else info = { kind: 'lane', f };
  ctxMenu.open(menuFor(S.tl, info), e.clientX, e.clientY);
});

// ---- writes: one at a time, each with the rev it was built on ----
let chain = Promise.resolve(true);
let busy = 0;
function edit(list, doneText) {
  if (!list?.length) return chain;
  busy++;
  chain = chain.then(async () => {
    let ok = true;
    for (const [op, args] of list) {
      try {
        const r = await postJSON('/api/cut/op', { op, args, baseRev: S.tl?.rev });
        if (S.tl && Number.isInteger(r.rev)) S.tl.rev = r.rev;
        if (r.vo_moved?.length) doneText = `${doneText ?? 'Done.'} Narration that now waits: ${r.vo_moved.slice(0, 3).map((v) => v.line ?? v.id ?? v).join(', ')}.`;
      } catch (e) {
        ok = false;
        say(errText(e), 'bad');
        break;
      }
    }
    await reload();
    if (ok && doneText) say(doneText);
    return ok;
  }).finally(() => busy--);
  return chain;
}

async function undo(mine = true) {
  chain = chain.then(async () => {
    try {
      await postJSON('/api/cut/undo', { baseRev: S.tl?.rev, mine });
      say(mine ? 'Undid your last change.' : 'Undone.');
    } catch (e) {
      if (e.code === 'E_NOT_FOUND') say(mine ? 'Nothing of yours to undo.' : 'Nothing to undo.');
      else say(errText(e), 'bad');
    }
    await reload();
  });
  return chain;
}
async function redo() {
  chain = chain.then(async () => {
    try {
      await postJSON('/api/cut/redo', { baseRev: S.tl?.rev });
      say('Redone.');
    } catch (e) {
      say(e.code === 'E_NOT_FOUND' ? 'Nothing to redo.' : errText(e), e.code === 'E_NOT_FOUND' ? '' : 'bad');
    }
    await reload();
  });
  return chain;
}

// ---- loading ----
const LS_PLAYED = 'cut-nle-played';
const played = () => {
  try {
    return JSON.parse(localStorage.getItem(`${LS_PLAYED}:${S.root}`) ?? '{}');
  } catch {
    return {};
  }
};
function markPlayed(ids) {
  const p = played();
  let changed = false;
  for (const id of ids) {
    if (S.moved.delete(id)) changed = true;
    if (!S.tint.has(id)) continue;
    S.tint.delete(id);
    p[id] = S.tl.rev;
    changed = true;
  }
  if (changed) {
    localStorage.setItem(`${LS_PLAYED}:${S.root}`, JSON.stringify(p));
    timeline.render();
    inspector.render();
  }
}

let planSeq = 0;
async function reload() {
  if (!S.root) return;
  let r;
  try {
    r = await getJSON('/api/cut/timeline');
  } catch (e) {
    say(errText(e), 'bad');
    return;
  }
  const first = !S.tl;
  S.tl = r.timeline;
  S.realRoot = r.root ?? S.root;
  S.preview = r.preview;
  // agent-changed clips since the editor last watched, minus what they played since
  const p = played();
  // items the diff names (a take picked on a slot names the slot: its items, unless one of them is named itself)
  const named = new Set(r.changed?.ids ?? []);
  const itemIds = new Set(S.tl.tracks.flatMap((t) => t.items.map((i) => i.id)));
  const slotHasNamedItem = new Set(S.tl.tracks.flatMap((t) => t.items.filter((i) => named.has(i.id) && i.slot != null).map((i) => i.slot)));
  for (const t of S.tl.tracks) {
    for (const i of t.items) {
      const hit = named.has(i.id) || (i.slot != null && named.has(i.slot) && !itemIds.has(i.slot) && !slotHasNamedItem.has(i.slot));
      if (hit && !S.tint.has(i.id) && !(p[i.id] >= S.tl.rev)) S.tint.set(i.id, 'an agent');
    }
  }
  for (const id of [...S.tint.keys()]) if (!itemIds.has(id)) S.tint.delete(id);
  for (const id of [...S.moved.keys()]) if (!itemIds.has(id) || S.tint.has(id)) S.moved.delete(id);
  for (const id of [...S.sel]) if (!findItem(S.tl, id)) S.sel.delete(id);
  if (S.edge && !findItem(S.tl, S.edge.id)) S.edge = null;
  if (first) {
    document.title = `${S.tl.title || 'Cut'}`;
    if (S.mode !== 'source') el.viewerWhat.textContent = S.tl.title || 'Timeline';
    viewer.post('title', { text: S.tl.title || 'Cut' });
    viewer.post('recent-add', { root: S.realRoot, title: S.tl.title || '' });
    rememberProject();
    const ph = Number(localStorage.getItem(`cut.ph.${S.realRoot}`));
    if (ph > 0 && ph < totalOf(S.tl)) {
      S.playhead = ph;
      S.pendingSeek = ph;
    }
    S.ppf = fitZoom(totalOf(S.tl), timeline.laneW());
    onZoom();
  }
  renderAll();
  viewer.sync();
  const seq = ++planSeq;
  getJSON('/api/cut/plan')
    .then((plan) => {
      if (seq === planSeq) {
        S.plan = plan;
        viewer.render();
      }
    })
    .catch(() => {});
  if (inspector.historyOpen) inspector.loadHistory();
}

function renderAll() {
  timeline.render();
  inspector.render();
  renderTransport();
  viewer.render();
}

// ---- time ----
// ---- projects: quick switching between recent episodes (top of the browser, Ctrl+Tab = the last one) ----
const recents = () => JSON.parse(localStorage.getItem('cut.recents') || '[]');
function rememberProject() {
  const list = recents().filter((p) => p.root !== S.realRoot);
  list.unshift({ root: S.realRoot, title: S.tl.title || S.realRoot.split('/').pop() });
  localStorage.setItem('cut.recents', JSON.stringify(list.slice(0, 12)));
  el.projBtn.textContent = S.tl.title || S.realRoot.split('/').pop();
  el.projBtn.title = `${S.realRoot}\nClick to switch project (Ctrl+Tab: the last one)`;
}
function openProject(root) {
  if (!root || root === S.realRoot) return;
  localStorage.setItem(`cut.ph.${S.realRoot}`, String(S.playhead));
  if (viewer.native) viewer.post('open-episode', { root });
  else location.search = `?root=${encodeURIComponent(root)}`;
}
function projectMenu() {
  const list = recents();
  return [
    { head: 'Projects' },
    ...list.map((p) => ({ label: p.title, checked: p.root === S.realRoot, act: 'project', args: { root: p.root } })),
    { sep: true },
    { label: 'Open another episode...', cmd: 'open-episode' },
  ];
}
let phTimer = 0;
function savePlayhead() {
  clearTimeout(phTimer);
  phTimer = setTimeout(() => S.realRoot && localStorage.setItem(`cut.ph.${S.realRoot}`, String(S.playhead)), 800);
}

function onTime(f, playing, rate) {
  if (S.mode !== 'source') savePlayhead();
  const wasPlaying = S.playing;
  S.playing = playing;
  if (!playing && !rate) S.rate = 0;
  if (S.mode === 'source') S.srcF = f;
  else {
    S.playhead = f;
    timeline.placePlayhead();
    if (playing) {
      timeline.follow();
      markPlayed(playedIds(S.tl, f));
    }
  }
  viewer.render();
  renderTransport();
}

function seek(f) {
  const max = S.mode === 'source' ? Math.max(0, (S.source?.dur_f ?? 1e9) - 1) : totalOf(S.tl);
  const frame = Math.max(0, Math.min(max, Math.round(f)));
  if (S.mode === 'source') S.srcF = frame;
  else {
    S.playhead = frame;
    timeline.placePlayhead();
  }
  viewer.seek(frame);
  viewer.render();
  renderTransport();
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function renderTransport() {
  const fps = S.tl?.fps || 24;
  const f = S.mode === 'source' ? S.srcF : S.playhead;
  if (document.activeElement !== el.tc) el.tc.value = tc(f, fps);
  // write only on change: replacing the label under the pointer every tick makes WebKit drop the click
  setText(el.play, S.playing ? 'Pause' : 'Play');
  setText(el.rateText, S.rate && S.rate !== 1 ? `${S.rate > 0 ? '' : '-'}${Math.abs(S.rate)}x` : '');
  el.modeText.textContent = viewer.native ? 'Live' : S.mode === 'source' ? 'Source clip' : S.preview?.manifest && S.preview.manifest.rev !== S.tl?.rev ? 'Preview is updating' : 'Preview';
  const r = S.mode === 'source' ? S.source : S.range;
  el.viewerRange.textContent = r && (r.in_f != null || r.out_f != null) ? `Range ${r.in_f != null ? tc(r.in_f, fps) : '--'} to ${r.out_f != null ? tc(r.out_f, fps) : '--'}` : '';
}

// ---- selection ----
function select(ids, edge) {
  S.sel = new Set(ids);
  S.edge = edge;
  timeline.render();
  inspector.render();
}
function toggleSelect(id) {
  if (S.sel.has(id)) S.sel.delete(id);
  else S.sel.add(id);
  S.edge = null;
  timeline.render();
  inspector.render();
}

// ---- zoom slider (log scale) ----
const zToSlider = (ppf) => Math.round((Math.log(ppf / MIN_PPF) / Math.log(MAX_PPF / MIN_PPF)) * 1000);
const sliderToZ = (v) => MIN_PPF * Math.exp((v / 1000) * Math.log(MAX_PPF / MIN_PPF));
function onZoom() {
  el.zoom.value = String(zToSlider(S.ppf));
}
el.zoom.addEventListener('input', () => timeline.setZoom(sliderToZ(Number(el.zoom.value))));

// ---- commands (keys, toolbar, native menus) ----
const playheadOrSkim = () => S.playhead;
function tryOps(fn, text) {
  try {
    return edit(fn(), text);
  } catch (e) {
    if (e instanceof Nothing) say(e.message);
    else say(e.message, 'bad');
    return null;
  }
}
function setTool(t) {
  S.tool = t;
  for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === t));
  status(`${t[0].toUpperCase()}${t.slice(1)} tool`);
  timeline.render();
}
function markIO(which) {
  const fps = S.tl?.fps || 24;
  if (S.mode === 'source' && S.source) {
    S.source[which === 'in' ? 'in_f' : 'out_f'] = S.srcF + (which === 'out' ? 1 : 0);
    if (S.source.in_f != null && S.source.out_f != null && S.source.out_f <= S.source.in_f) S.source[which === 'in' ? 'out_f' : 'in_f'] = null;
    say(`Source ${which === 'in' ? 'start' : 'end'} at ${tc(S.srcF, fps)}.`);
    browser.renderFoot();
  } else {
    S.range = { ...(S.range ?? {}), [which === 'in' ? 'in_f' : 'out_f']: S.playhead };
    if (S.range.in_f != null && S.range.out_f != null && S.range.out_f <= S.range.in_f) S.range[which === 'in' ? 'out_f' : 'in_f'] = null;
    timeline.renderRange();
  }
  renderTransport();
  viewer.render();
}
function sourceEdit(mode) {
  const src = S.source;
  const names = { append: 'Appended', insert: 'Inserted', overwrite: 'Overwrote with', connect: 'Connected' };
  tryOps(() => sourceOps(mode, src, S.playhead), src ? `${names[mode]} ${src.label}.` : '').then?.((ok) => ok && browser.load());
}

const COMMAND_RUN = {
  'play-pause': () => viewer.toggle(),
  'shuttle-forward': () => viewer.setRate(S.rate > 0 ? Math.min(8, S.rate * 2) : 1),
  'shuttle-back': () => viewer.setRate(S.rate < 0 ? Math.max(-8, S.rate * 2) : -1),
  'shuttle-stop': () => viewer.setRate(0),
  'step-back': () => viewer.step(-1),
  'step-forward': () => viewer.step(1),
  'step-back-10': () => viewer.step(-10),
  'step-forward-10': () => viewer.step(10),
  'prev-edit': () => S.mode !== 'source' && seek(prevEdit(S.tl, S.playhead)),
  'next-edit': () => S.mode !== 'source' && seek(nextEdit(S.tl, S.playhead)),
  'go-start': () => seek(0),
  'go-end': () => seek(S.mode === 'source' ? (S.source?.dur_f ?? 1) - 1 : totalOf(S.tl)),
  'mark-in': () => markIO('in'),
  'mark-out': () => markIO('out'),
  'clear-range': () => {
    if (S.mode === 'source' && S.source) Object.assign(S.source, { in_f: null, out_f: null });
    else S.range = null;
    timeline.renderRange();
    renderTransport();
    viewer.render();
  },
  'tool-select': () => setTool('select'),
  'tool-blade': () => setTool('blade'),
  'tool-trim': () => setTool('trim'),
  'tool-position': () => setTool('position'),
  'tool-range': () => setTool('range'),
  append: () => sourceEdit('append'),
  insert: () => sourceEdit('insert'),
  overwrite: () => sourceEdit('overwrite'),
  connect: () => sourceEdit('connect'),
  'toggle-snapping': () => {
    S.snap = !S.snap;
    el.snapBtn.setAttribute('aria-pressed', String(S.snap));
    status(S.snap ? 'Snapping on' : 'Snapping off');
  },
  'toggle-skimming': () => {
    S.skim = !S.skim;
    el.skimBtn.setAttribute('aria-pressed', String(S.skim));
    el.skim.hidden = true;
    status(S.skim ? 'Skimming on' : 'Skimming off');
  },
  'toggle-enabled': () => tryOps(() => enableOps(S.tl, [...S.sel]), 'Switched.'),
  'nudge-left': () => nudge(-1),
  'nudge-right': () => nudge(1),
  'nudge-left-10': () => nudge(-10),
  'nudge-right-10': () => nudge(10),
  'ripple-delete': () => tryOps(() => deleteOps(S.tl, [...S.sel]), S.sel.size > 1 ? `Deleted ${S.sel.size} clips.` : 'Deleted.'),
  lift: () => tryOps(() => deleteOps(S.tl, [...S.sel], { lift: true }), 'Lifted, gap left.'),
  'blade-at-playhead': () => tryOps(() => bladeOps(S.tl, S.playhead, [...S.sel]), `Cut at ${tc(S.playhead, S.tl.fps)}.`),
  'blade-all-at-playhead': () => tryOps(() => bladeAllOps(S.playhead), `Cut every picture track at ${tc(S.playhead, S.tl.fps)}.`),
  undo: () => undo(true),
  redo: () => redo(),
  'zoom-in': () => timeline.setZoom(zoomIn(S.ppf)),
  'zoom-out': () => timeline.setZoom(zoomOut(S.ppf)),
  'zoom-fit': () => timeline.fit(),
  'select-all': () => select(allIds(S.tl).filter((id) => isV1(findItem(S.tl, id)?.track)), null),
  escape: () => {
    if (S.mode === 'source') viewer.backToTimeline();
    else if (S.sel.size || S.edge) select([], null);
    else if (S.range) COMMAND_RUN['clear-range']();
  },
  'open-episode': () => (viewer.native ? viewer.post('open-panel', { kind: 'episode' }) : showPicker()),
  'import-media': () => (viewer.native ? viewer.post('open-panel', { kind: 'media' }) : say('Drag files onto the Cut app window, or use ai-cut import-media.')),
  export: () => (exporter.open ? exporter.hide() : exporter.show()),
  'reveal-in-finder': () => {
    const hit = findItem(S.tl, [...S.sel].at(-1));
    const file = hit?.item.slot ? S.tl.slots[hit.item.slot]?.candidates?.[S.tl.slots[hit.item.slot].active]?.file : hit?.item.file;
    if (viewer.native) viewer.post('reveal', { path: file ? `${S.realRoot}/${file}` : S.realRoot });
    else say(file ? `${S.realRoot}/${file}` : S.realRoot);
  },
  'add-text': () => tryOps(() => addTextOps(S.playhead, S.tl.fps), 'Added a text card. Change its words in the inspector.'),
  // These act on the selected shot or line, else what is under the playhead (keys, menus, Stream Deck; 8 Dec 2026)
  approve: () => {
    const t = feedbackTarget(S.tl, S.sel, S.playhead);
    if (!t) return say('Select a shot to approve.');
    if (t.obj.locked) return say(`${t.name} is already approved.`);
    edit([['approve', t.target]], `Approved and locked ${t.name}.`);
  },
  'next-take': () => takeStep(1),
  'previous-take': () => takeStep(-1),
  'add-comment': () => {
    const t = feedbackTarget(S.tl, S.sel, S.playhead);
    if (!t) return say('Select a shot or narration line to comment on.');
    const f = S.playhead;
    ctxMenu.prompt({
      input: {
        placeholder: `What should change in ${t.name} at ${tc(f, S.tl.fps)}?`,
        make: (text) => [['comment', { ...t.target, text, at_f: f }]],
        done: `Comment saved on ${t.name}.`,
      },
    }, Math.round(innerWidth / 2 - 160), Math.round(innerHeight / 3));
  },
  'add-marker': () => edit([['add-marker', { at_f: S.playhead }]], `Marker at ${tc(S.playhead, S.tl.fps)}.`),
  'play-changed': () => {
    const it = nextTinted(S.tl, S.tint, S.playhead);
    if (!it) return say('Nothing an agent changed is waiting to be played.');
    if (S.mode === 'source') viewer.backToTimeline();
    select([it.id], null);
    seek(it.start_f);
    timeline.follow();
    viewer.setRate(1);
    say(`Playing what changed: ${it.slot ?? it.line ?? it.id} (${S.tint.size} left).`);
  },
  'ask-agent': () => ctx.focusAsk(),
  'toggle-history': () => inspector.showTab(inspector.historyOpen ? 'inspector' : 'history'),
  'toggle-browser': () => document.getElementById('browser').toggleAttribute('hidden'),
  'toggle-inspector': () => document.getElementById('inspector').toggleAttribute('hidden'),
};

function takeStep(dir) {
  try {
    const { ops, done } = takeStepOps(S.tl, S.sel, S.playhead, dir);
    edit(ops, done);
  } catch (e) {
    say(e.message, e instanceof Nothing ? '' : 'bad');
  }
}

function nudge(d) {
  tryOps(() => nudgeOps(S.tl, { ids: [...S.sel], edge: S.edge, tool: S.tool, d }), null);
}

function run(cmd) {
  const fn = cmd && COMMAND_RUN[cmd];
  if (!fn) return false;
  if (!S.tl && !['open-episode', 'escape'].includes(cmd)) return false;
  fn();
  return true;
}
function menu(name) {
  const cmd = menuCommand(name);
  if (!run(cmd)) say(`That menu item does not do anything here yet (${name}).`);
}

document.addEventListener('keydown', (e) => {
  const t = e.target;
  const inField = t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) && t.type !== 'range' && t.type !== 'checkbox';
  if (exporter.open && !(e.key === 'e' && (e.metaKey || e.ctrlKey))) return; // the sheet has the keys (Esc closes it)
  const cmd = commandFor(e, { inField });
  if (!cmd) return;
  if (e.repeat && !REPEATABLE.has(cmd)) {
    e.preventDefault();
    return;
  }
  if (inField && cmd === 'escape') t.blur();
  if (run(cmd)) e.preventDefault();
});

for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => setTool(b.dataset.tool));
for (const b of document.querySelectorAll('[data-cmd]')) b.addEventListener('click', () => run(b.dataset.cmd));
el.snapBtn.addEventListener('click', () => run('toggle-snapping'));
el.skimBtn.addEventListener('click', () => run('toggle-skimming'));
el.play.addEventListener('click', () => run('play-pause'));
$('t-back').addEventListener('click', () => run('step-back'));
$('t-fwd').addEventListener('click', () => run('step-forward'));
$('t-start').addEventListener('click', () => run('go-start'));
$('t-end').addEventListener('click', () => run('go-end'));
el.viewerBack.addEventListener('click', () => viewer.backToTimeline());
el.tc.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const f = parseTc(el.tc.value, S.tl?.fps, S.mode === 'source' ? S.srcF : S.playhead);
  if (f == null) say('Type a time like 00:01:23:12, 1:23:12, or +12 frames.');
  else seek(f);
  el.tc.blur();
});

// ---- other sources: the take of a slot ----
function openSlotSource(slotId, cand = null, item = null) {
  const r = browser.rowOf(`slot:${slotId}`);
  const slot = S.tl.slots?.[slotId];
  const c = cand ?? slot?.active;
  const file = slot?.candidates?.[c]?.file;
  if (!file) return say('This shot has no file to show.');
  const src = r ? browser.sourceOf(r, c) : { key: `slot:${slotId}`, label: slotId, slot: slotId, cand: c, file, url: mediaUrl(file), kind: 'video', dur_f: slot.candidates[c].dur_f, fps: S.tl.fps };
  if (item && Number.isInteger(item.src_in_f)) Object.assign(src, { in_f: item.src_in_f, out_f: item.src_out_f });
  S.source = src;
  S.binKey = src.key;
  browser.render();
  viewer.openSource(src);
}

// ---- Finder drops (native `drop {paths}`) ----
async function importPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  say(`Importing ${paths.length} file(s)...`);
  try {
    const r = await postJSON('/api/cut/import-media', { paths, baseRev: S.tl?.rev });
    const skipped = r.skipped?.length ? ` Skipped ${r.skipped.length}: ${r.skipped[0].why}.` : '';
    say(r.added ? `Added ${r.added} file(s) to the browser.${skipped}` : `${r.note ?? 'Nothing new to add.'}${skipped}`);
  } catch (e) {
    say(errText(e), 'bad');
  }
  await reload();
  await browser.load();
}

async function makePreview() {
  try {
    await postJSON('/api/cut/preview', {});
    say('Making the preview. It plays here when it is ready.');
  } catch (e) {
    say(errText(e), 'bad');
  }
  reload();
}

// ---- live events: agents' edits, preview builds ----
function connectEvents() {
  const es = new EventSource('/api/events');
  let timer = 0;
  const reloadSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => reload(), 120);
  };
  const ours = (root) => root && (root === S.realRoot || root === S.root);
  es.addEventListener('cut', (ev) => {
    let d;
    try {
      d = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!ours(d.root)) return;
    if (d.actor && d.actor !== ACTOR) {
      // tint only what the op changed itself; clips that merely slid along get a faint mark
      for (const id of d.direct ?? d.ids ?? []) {
        S.tint.set(id, d.actor);
        S.moved.delete(id);
      }
      for (const id of d.moved ?? []) if (!S.tint.has(id)) S.moved.set(id, d.actor);
      say(`${d.actor}: ${d.sentence || d.op}`, 'agent');
    }
    if (d.rev !== S.tl?.rev || (d.actor && d.actor !== ACTOR)) reloadSoon();
    if (inspector.historyOpen) inspector.loadHistory();
    if (d.op === 'add_media' || d.op === 'add-candidate') browser.load();
  });
  es.addEventListener('cut:preview', (ev) => {
    let d;
    try {
      d = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!ours(d.root)) return;
    if (d.state === 'ready' || d.state === 'error') reloadSoon();
    if (d.state === 'building' && d.total) status(`Updating the preview ${d.done} of ${d.total}`);
    if (d.state === 'ready') status('Preview up to date');
  });
  const on = (name, fn) =>
    es.addEventListener(name, (ev) => {
      let d;
      try {
        d = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (ours(d.root)) fn(d);
    });
  on('cut-ask', (d) => agents.onEvent(d));
  on('cut:export', (d) => exporter.onEvent('export', d));
  on('cut:view', (d) => exporter.onEvent('view', d));
  es.addEventListener('hello', () => S.tl && reloadSoon());
}

// ---- no episode: a picker (in Cut.app the native Open panel does this) ----
async function showPicker() {
  el.picker.hidden = false;
  el.picker.innerHTML = '<div class="picker-box"><h1>Open an episode</h1><p>Loading...</p></div>';
  try {
    const eps = await fetch('/api/cut/episodes').then(readJson);
    el.picker.innerHTML = `<div class="picker-box" role="dialog" aria-label="Open an episode"><h1>Open an episode</h1>${eps
      .map((e) => `<button type="button" data-root="${esc(e.root)}">${esc(e.title || e.episode_id || e.root)}<small>${esc(e.root)}${e.error ? ` (${esc(e.error)})` : ''}</small></button>`)
      .join('') || '<p>No episodes with an edit/timeline.json in the watched folders.</p>'}${S.tl ? '<button type="button" data-close>Cancel</button>' : ''}</div>`;
    el.picker.querySelector('button')?.focus();
  } catch (e) {
    el.picker.innerHTML = `<div class="picker-box"><h1>Open an episode</h1><p>${esc(errText(e))}</p></div>`;
  }
}
el.picker.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.close != null) el.picker.hidden = true;
  else if (b.dataset.root) location.search = `?root=${encodeURIComponent(b.dataset.root)}`;
});

// ---- start ----
if (!S.root) showPicker();
else {
  reload().then(() => {
    browser.load();
    agents.load();
  });
  connectEvents();
}
window.cutApp = { S, run, ctx }; // for debugging and tests in a browser console
