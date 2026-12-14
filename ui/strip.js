// Director tab: the thin timeline strip (V1 thumbnails sized by duration + compact rows).
// Pure view: director.js owns the state and does every write; this file only measures drags and calls back.
// Positions are timeline frames. Direct edits (Dec 2026): playhead knob to scrub, trim handles on the selected
// picture, drag a picture sideways to move it. Nothing moves on its own: only what the editor is dragging follows the pointer.

const ZOOMS = [0.06, 0.1, 0.16, 0.25, 0.35, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const ROWS = [
  { key: 'v1', label: 'Picture' },
  { key: 'gfx', label: 'Graphics' },
  { key: 'cap', label: 'Captions' },
  { key: 'vo', label: 'Voice' },
  { key: 'mus', label: 'Music' },
];
const MIN_SEC = 2; // house rule: no picture piece under 2 s (lint's short-piece check)
const MOUSE_SLOP = 8; // px a mouse must travel before a press on a picture becomes a move
const TOUCH_SLOP = 10; // px a finger may wander during the long press; more = they are scrolling
const LONG_PRESS_MS = 350;
const EDGE_PX = 40; // auto-scroll zone at each end of the strip while dragging
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
// P4 volume lane: the shape is drawn from +6 dB (top) to -30 dB (bottom), 0.5 dB steps, at most 64 points
export const LANE_TOP_DB = 6;
export const LANE_BOTTOM_DB = -30;
export const LANE_MAX_POINTS = 64;
const LANE_H = 64;
const LANE_PAD = 7;
const LANE_HIT_PX = 12;

export const LOCKED_TEXT = 'Approved. Un-approve it to edit.';
export const BUSY_TEXT = 'One moment, saving your last change.';
export const NARRATION_WHY = 'The narration needs this room';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const LOCK_SVG =
  '<svg viewBox="0 0 10 12" width="9" height="11" aria-hidden="true"><rect x="1" y="5" width="8" height="6.5" rx="1.2" fill="currentColor"/><path d="M3 5V3.6a2 2 0 0 1 4 0V5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';

export const VERDICT_LABEL = {
  approve: 'Approved',
  snip: 'Snip',
  fix: 'Fix',
  reroll: 'Redo',
  reject: 'Rejected',
  superseded: 'Superseded',
};

/** Attributes that name a control across a rebuild of its container (first match wins, all present ones count). */
const FOCUS_KEYS = ['data-id', 'data-cand', 'data-target', 'data-kind', 'data-vact', 'data-vpick', 'data-vpiece', 'data-seek', 'data-hitc', 'data-i', 'data-ver', 'data-name', 'data-verdict', 'data-vfield', 'data-now', 'data-act', 'data-edge', 'id'];

/**
 * Run fn (which rebuilds part of container) and, if keyboard focus was on a control inside that is gone now, put it
 * on the control with the same data ids in the new markup (else on the container's first focusable).
 */
export function keepFocus(container, fn) {
  const a = document.activeElement;
  if (!container || !a || a === document.body || !container.contains(a) || a === container) return fn();
  const sel = FOCUS_KEYS.filter((k) => a.hasAttribute(k))
    .map((k) => `[${k}="${CSS.escape(a.getAttribute(k))}"]`)
    .join('');
  const tag = a.tagName.toLowerCase();
  const out = fn();
  if (a.isConnected && container.contains(a)) return out;
  const target = (sel && container.querySelector(`${tag}${sel}`)) || container.querySelector('button:not([disabled]), [tabindex]:not([tabindex="-1"]), input:not([disabled])');
  target?.focus({ preventScroll: true });
  return out;
}

const fmtRuler = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const fmtAt = (sec) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, '0')}`;
/** "+2.5 dB", "-6 dB", "0 dB" */
export const fmtDb = (db) => `${db > 0 ? '+' : db < 0 ? '-' : ''}${Math.abs(db)} dB`;
/** A level snapped to the lane's 0.5 dB steps inside -30..+6. */
export const snapDb = (db) => clamp(Math.round(db * 2) / 2, LANE_BOTTOM_DB, LANE_TOP_DB);

/**
 * The source range a trim drag of `dt` timeline frames on one edge asks for, with the limits applied.
 * Timeline length = round((src_out - src_in) / speed) + hold_f (ops.mjs durationOf), so a timeline change of dt
 * frames is dt x speed source frames, snapped to whole frames. Shortening the end takes frozen frames (hold_f)
 * first and only then picture; extending the end never adds hold. Exported for tests.
 * floor = {min_dur_f, why} from the server (GET /api/cut/trim-range): the narration floor, when it is above 2 s.
 * @returns {{in_f, out_f, hold_f, dur_f, why}} why = '' or the plain reason a limit stopped the drag
 */
export function trimRange(item, edge, dt, { fps = 24, takeLen = null, floor = null } = {}) {
  const sp = item.speed || 1;
  const hold0 = item.hold_f || 0;
  const durOf = (a, b, h) => Math.round((b - a) / sp) + h;
  const inF = item.src_in_f;
  const outF = item.src_out_f;
  const cur = durOf(inF, outF, hold0);
  const twoSec = Math.min(cur, Math.round(MIN_SEC * fps));
  const voFloor = floor && Number.isInteger(floor.min_dur_f) ? Math.min(cur, floor.min_dur_f) : 0;
  const minDur = Math.max(twoSec, voFloor);
  const floorWhy = voFloor > twoSec ? floor.why || NARRATION_WHY : 'Clips stay at least 2 s';
  let hold = hold0;
  let srcDt = dt;
  let holdWhy = '';
  if (edge === 'out' && dt < 0 && hold0 > 0) {
    const room = Math.max(0, durOf(inF, outF, hold0) - minDur);
    const fromHold = Math.min(hold0, -dt, room);
    hold = hold0 - fromHold;
    srcDt = dt + fromHold;
    if (hold > 0 && srcDt < 0) {
      srcDt = 0; // the 2 s floor stopped it inside the hold
      holdWhy = floorWhy;
    }
  }
  const want = (edge === 'out' ? outF : inF) + Math.round(srcDt * sp);
  let lo;
  let hi;
  let loWhy;
  let hiWhy;
  if (edge === 'out') {
    lo = inF + 1;
    while (lo < outF && durOf(inF, lo, hold) < minDur) lo++;
    hi = takeLen != null ? Math.max(takeLen, outF) : Infinity;
    loWhy = floorWhy;
    hiWhy = 'That is the end of the take';
  } else {
    lo = 0;
    hi = outF - 1;
    while (hi > inF && durOf(hi, outF, hold) < minDur) hi--;
    loWhy = 'That is the start of the take';
    hiWhy = floorWhy;
  }
  const v = clamp(want, lo, hi);
  const why = holdWhy || (want < lo ? loWhy : want > hi ? hiWhy : '');
  const r = edge === 'out' ? { in_f: inF, out_f: v } : { in_f: v, out_f: outF };
  return { ...r, hold_f: hold, dur_f: durOf(r.in_f, r.out_f, hold), why };
}

/**
 * createStrip(container, cb) where cb = {
 *   onSeek(frame, item?), onSelectAux(item), onOpenHd(item),
 *   onScrubStart(), onScrub(frame), onScrubEnd(frame),            // playhead knob / ruler
 *   onTrimStart(), onTrimPreview(frame), onTrimEnd(id, {in_f, out_f, hold_f, edge} | null),
 *   onTrimRange(id) -> Promise<{min_dur_f, why}> (the narration floor; the handle stops there once it arrives),
 *   onReorder(id, before), onNotice(text) }
 *   P4: onSelectLane(id) (a VO or music block was clicked), onLaneCommit(id, points), onLaneReset(id), onLaneClose() }
 * returns {render(model), setCurrent, setPlayhead(frame, follow), setFilter(fn|null), setQueue(map), flash(ids),
 *          zoom(step), reveal(id), setBusy(bool), setEditMode(bool), isDragging(), setLane(lane|null), setBands(list)}
 * model: {tl, thumbs: Map<itemId, url>, changed: Set, currentId, auxId, total_f}
 * queue: Map<V1 itemId, 'todo'|'take_ready'> (shots in the redo queue), kept across renders
 */
export function createStrip(container, cb) {
  container.innerHTML = `
    <div class="cut-strip-head">
      <span class="cut-strip-title">Timeline</span>
      <span class="cut-strip-hint muted-meta">Drag the red knob to scrub. Drag a picture to move it.</span>
      <span class="cut-lane-head" hidden>
        <span class="cut-lane-name"></span>
        <button type="button" class="btn-ghost-sm" data-lane-act="reset" title="Remove the volume shape: back to one level">Reset</button>
        <button type="button" class="btn-ghost-sm" data-lane-act="close">Close</button>
      </span>
      <div class="cut-strip-zoom" role="group" aria-label="Timeline zoom">
        <button type="button" class="btn-ghost-sm" data-z="-1" aria-label="Zoom out the timeline">-</button>
        <button type="button" class="btn-ghost-sm" data-z="0">Fit</button>
        <button type="button" class="btn-ghost-sm" data-z="1" aria-label="Zoom in the timeline">+</button>
      </div>
    </div>
    <div class="cut-strip-body">
      <div class="cut-strip-labels" aria-hidden="true"><div class="cut-row-label cut-h-ruler"></div>${ROWS.map((r) => `<div class="cut-row-label cut-h-${r.key}">${r.label}</div>`).join('')}<div class="cut-row-label cut-h-lane" hidden>Volume</div></div>
      <div class="cut-strip-scroll" tabindex="-1">
        <div class="cut-strip-canvas">
          <div class="cut-ruler cut-h-ruler" aria-hidden="true"></div>
          ${ROWS.map((r) => `<div class="cut-row cut-h-${r.key}" data-row="${r.key}"></div>`).join('')}
          <div class="cut-row cut-h-lane" data-row="lane" hidden></div>
          <div class="cut-bands" aria-hidden="true"></div>
          <div class="cut-playhead"><span class="cut-ph-knob" role="slider" tabindex="-1" aria-label="Playhead. Drag to scrub."><span class="cut-ph-grip"></span></span></div>
          <div class="cut-insert" hidden><span class="cut-insert-label"></span></div>
          <div class="cut-drag-label" hidden></div>
        </div>
      </div>
    </div>`;
  const scroll = container.querySelector('.cut-strip-scroll');
  const canvas = container.querySelector('.cut-strip-canvas');
  const ruler = container.querySelector('.cut-ruler');
  const rows = Object.fromEntries(ROWS.map((r) => [r.key, container.querySelector(`.cut-row[data-row="${r.key}"]`)]));
  const playhead = container.querySelector('.cut-playhead');
  const knob = container.querySelector('.cut-ph-knob');
  const insertEl = container.querySelector('.cut-insert');
  const dragLabel = container.querySelector('.cut-drag-label');
  const laneRow = container.querySelector('.cut-row[data-row="lane"]');
  const laneLabel = container.querySelector('.cut-row-label.cut-h-lane');
  const laneHead = container.querySelector('.cut-lane-head');
  const bandsEl = container.querySelector('.cut-bands');

  let zi = ZOOMS.indexOf(0.35);
  let fit = false;
  let model = null;
  let filterFn = null;
  let lastFrame = 0;
  let queue = new Map();
  let busy = false;
  let editMode = true;
  let drag = null; // the one gesture in progress: {kind: 'scrub'|'trim'|'arm'|'reorder'|'lane', ...}
  let lane = null; // P4: {id, label, start_f, dur_f, points: [[f, db]], locked} (the volume shape on show) or null
  let laneTap = null; // the last press on the lane {t, x, y}, for double-click
  let bands = []; // P4: [{start_f, end_f, label, ok}] (the pieces of the selected Short) bands on the picture row
  let suppressClickUntil = 0;
  const ppf = () => (fit ? fitPpf() : ZOOMS[zi]);
  const fitPpf = () => Math.max(0.02, (scroll.clientWidth - 8) / Math.max(1, model?.total_f || 1));
  const fps = () => model?.tl?.fps || 24;
  const v1Items = () => [...(model?.tl?.tracks.find((t) => t.id === 'V1')?.items ?? [])].sort((a, b) => a.start_f - b.start_f);
  const itemOf = (id) => v1Items().find((i) => i.id === id) ?? null;
  const tileOf = (id) => rows.v1.querySelector(`.cut-tile[data-id="${CSS.escape(id)}"]`);

  function frameAt(clientX) {
    const r = canvas.getBoundingClientRect();
    return Math.max(0, Math.round((clientX - r.left) / ppf()));
  }

  /** Why this V1 item cannot be edited right now ('' = it can). */
  function blockedWhy(it) {
    if (!it || !model) return 'No shot';
    if (busy) return BUSY_TEXT;
    const tl = model.tl;
    if (tl.slots[it.slot]?.locked || tl.vo_lines[it.vo_line]?.locked) return LOCKED_TEXT;
    return '';
  }

  function block(item, cls, label, extra = '') {
    const p = ppf();
    const left = item.start_f * p;
    const width = Math.max(2, item.dur_f * p);
    return `<button type="button" class="cut-blk ${cls}" data-id="${esc(item.id)}" style="left:${left.toFixed(1)}px;width:${width.toFixed(1)}px" title="${esc(label)}" ${extra}><span class="cut-blk-label">${esc(label)}</span></button>`;
  }

  function renderRuler() {
    const p = ppf();
    const total = Math.max(model.total_f, 1);
    const step = TICK_STEPS.find((s) => s * fps() * p >= 64) ?? TICK_STEPS.at(-1);
    let html = '';
    for (let s = 0; s * fps() <= total; s += step) {
      html += `<span class="cut-tickmark" style="left:${(s * fps() * p).toFixed(1)}px">${fmtRuler(s)}</span>`;
    }
    ruler.innerHTML = html;
  }

  function render(m) {
    keepFocus(canvas, () => renderNow(m));
  }
  function renderNow(m) {
    model = m;
    const { tl } = m;
    const p = ppf();
    canvas.style.width = `${Math.ceil(Math.max(m.total_f, 1) * p) + 40}px`;
    const track = (kind, role) => tl.tracks.filter((t) => t.kind === kind && (role === undefined || t.role === role));
    const v1 = tl.tracks.find((t) => t.id === 'V1')?.items ?? [];

    renderRuler();
    rows.v1.innerHTML = v1
      .map((it) => {
        const slot = tl.slots[it.slot] ?? {};
        const vo = tl.vo_lines[it.vo_line] ?? null;
        const verdict = slot.review?.verdict || '';
        const takes = Object.keys(slot.candidates ?? {}).length + Math.max(0, Object.keys(vo?.candidates ?? {}).length - 1);
        const changed = m.changed.has(it.id) || m.changed.has(it.slot) || (it.vo_line && m.changed.has(it.vo_line));
        const w = Math.max(2, it.dur_f * p);
        const thumb = m.thumbs.get(it.id);
        const badges = [];
        if (changed) badges.push('<span class="cut-bd cut-bd-new" title="Changed since you last watched">New</span>');
        if (slot.locked) badges.push(`<span class="cut-bd cut-bd-lock" title="Approved and locked">${LOCK_SVG}</span>`);
        if (takes > 1) badges.push(`<span class="cut-bd" title="${takes} takes to choose from">${takes}</span>`);
        const title = `${it.slot}${verdict ? ' - ' + (VERDICT_LABEL[verdict] ?? verdict) : ''}${slot.locked ? ' - locked' : ''}${changed ? ' - changed' : ''}`;
        return `<button type="button" class="cut-tile${w < 30 ? ' is-narrow' : ''}" data-id="${esc(it.id)}" data-verdict="${esc(verdict)}"
            style="left:${(it.start_f * p).toFixed(1)}px;width:${w.toFixed(1)}px" title="${esc(title)}" aria-label="${esc(title)}">
            ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" decoding="async" draggable="false">` : `<span class="cut-tile-id">${esc(it.slot)}</span>`}
            <span class="cut-tile-badges">${badges.join('')}</span>
            <span class="cut-tile-bar"></span>
          </button>`;
      })
      .join('');

    rows.gfx.innerHTML = track('gfx')
      .flatMap((t) => t.items)
      .map((it) => block(it, 'cut-blk-gfx', it.slot ?? it.file?.split('/').pop() ?? it.id, 'data-aux="1"'))
      .join('');
    rows.cap.innerHTML = track('captions')
      .flatMap((t) => t.items)
      .filter((it) => it.dur_f > 0)
      .map((it) => {
        const text = it.en || it.zh || it.en_dub || '';
        const name = `Caption at ${fmtAt(it.start_f / fps())}: ${text || it.id}`;
        return `<button type="button" class="cut-tick" data-id="${esc(it.id)}" data-aux="1" style="left:${(it.start_f * p).toFixed(1)}px;width:${Math.max(2, it.dur_f * p).toFixed(1)}px" title="${esc(text || it.id)}" aria-label="${esc(name)}"></button>`;
      })
      .join('');
    rows.vo.innerHTML = track('audio', 'dialogue')
      .flatMap((t) => t.items)
      .map((it) => block(it, `cut-blk-vo${it.gain_pts?.length ? ' has-shape' : ''}`, it.line ?? it.id, 'data-lane="1"'))
      .join('');
    rows.mus.innerHTML = track('audio', 'music')
      .flatMap((t) => t.items)
      .map((it) => block(it, `cut-blk-mus${it.gain_pts?.length ? ' has-shape' : ''}`, (it.file ?? it.id).split('/').pop(), 'data-lane="1"'))
      .join('');

    insertEl.hidden = true;
    dragLabel.hidden = true;
    renderBands();
    renderLane();
    setCurrent(m.currentId, m.auxId);
    applyQueue();
    applyFilter();
    setPlayhead(lastFrame, false);
  }

  function setCurrent(currentId, auxId) {
    if (!model) return;
    model.currentId = currentId;
    model.auxId = auxId;
    for (const el of canvas.querySelectorAll('.is-current')) el.classList.remove('is-current');
    for (const id of [currentId, auxId, lane?.id]) {
      if (!id) continue;
      const el = canvas.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (el) el.classList.add('is-current');
    }
    if (drag?.kind !== 'trim') renderHandles();
  }

  // ---- trim handles on the selected picture ----
  function renderHandles() {
    for (const h of rows.v1.querySelectorAll('.cut-trim')) h.remove();
    const it = model?.currentId ? itemOf(model.currentId) : null;
    if (!it || !editMode || busy || blockedWhy(it)) return;
    for (const edge of ['in', 'out']) {
      const h = document.createElement('span');
      h.className = 'cut-trim';
      h.dataset.edge = edge;
      h.dataset.id = it.id;
      h.title = edge === 'in' ? 'Drag to change where this shot starts' : 'Drag to change where this shot ends';
      h.innerHTML = '<span class="cut-trim-grip"></span>';
      rows.v1.appendChild(h);
    }
    placeHandles(it.start_f * ppf(), it.dur_f * ppf());
  }

  /** Handle hit areas sit on the tile edges, half in and half out; on a narrow tile they move outward. */
  function placeHandles(left, width) {
    const hs = rows.v1.querySelectorAll('.cut-trim');
    if (!hs.length) return;
    const hw = hs[0].offsetWidth || 14;
    const inside = Math.min(hw / 2, Math.max(0, width / 2 - 1));
    for (const h of hs) {
      const x = h.dataset.edge === 'in' ? left - (hw - inside) : left + width - inside;
      h.style.left = `${x.toFixed(1)}px`;
    }
  }

  /** Small "Redo" / "New take" badge on shots in the redo queue (the verdict bar already shows the colour). */
  function applyQueue() {
    for (const el of rows.v1.querySelectorAll('.cut-tile')) {
      const st = queue.get(el.dataset.id) ?? '';
      if ((el.dataset.queue ?? '') === st) continue;
      el.dataset.queue = st;
      el.querySelector('.cut-bd-redo')?.remove();
      if (!st) continue;
      const bd = document.createElement('span');
      bd.className = 'cut-bd cut-bd-redo';
      bd.textContent = 'Redo';
      bd.title = st === 'take_ready' ? 'Redo: a new take is ready to look at' : 'Redo: with agents';
      el.querySelector('.cut-tile-badges').appendChild(bd);
    }
  }

  function applyFilter() {
    for (const el of rows.v1.querySelectorAll('.cut-tile')) {
      el.classList.toggle('is-dim', Boolean(filterFn) && !filterFn(el.dataset.id));
    }
  }

  // ---- P4: Short pieces as bands on the picture row (static; they change only when the Short changes) ----
  function renderBands() {
    if (!model) return;
    const p = ppf();
    const top = rows.v1.offsetTop;
    const h = rows.v1.offsetHeight;
    bandsEl.innerHTML = bands
      .map((b, i) => {
        const left = b.start_f * p;
        const width = Math.max(4, (b.end_f - b.start_f) * p);
        return `<div class="cut-band${b.ok === false ? ' is-broken' : ''}" style="left:${left.toFixed(1)}px;width:${width.toFixed(1)}px;top:${top}px;height:${h}px"><span class="cut-band-label">${esc(b.label ?? `Piece ${i + 1}`)}</span></div>`;
      })
      .join('');
    const inBand = (it) => bands.some((b) => b.ok !== false && it.start_f < b.end_f && it.start_f + it.dur_f > b.start_f);
    for (const el of rows.v1.querySelectorAll('.cut-tile')) {
      const it = itemOf(el.dataset.id);
      el.classList.toggle('is-outband', bands.length > 0 && Boolean(it) && !inBand(it));
    }
  }

  // ---- P4: the volume lane of one music bed, VO line or clip sound ----
  const laneY = (db) => LANE_PAD + ((LANE_TOP_DB - clamp(db, LANE_BOTTOM_DB, LANE_TOP_DB)) / (LANE_TOP_DB - LANE_BOTTOM_DB)) * (LANE_H - 2 * LANE_PAD);
  const laneDb = (y) => LANE_TOP_DB - ((y - LANE_PAD) / (LANE_H - 2 * LANE_PAD)) * (LANE_TOP_DB - LANE_BOTTOM_DB);

  function renderLane(points = lane?.points) {
    const on = Boolean(lane && model);
    laneRow.hidden = !on;
    laneLabel.hidden = !on;
    laneHead.hidden = !on;
    if (!on) {
      laneRow.innerHTML = '';
      return;
    }
    laneHead.querySelector('.cut-lane-name').textContent = `Volume: ${lane.label}${lane.locked ? ' (approved, locked)' : ''}`;
    laneHead.querySelector('[data-lane-act="reset"]').disabled = !lane.points.length || lane.locked || busy;
    const p = ppf();
    const w = Math.max(4, lane.dur_f * p);
    const x = (f) => (f * p).toFixed(1);
    const pts = points ?? [];
    // flat outside the points: the line runs from the item start to its end at the first and last level
    const line = pts.length
      ? [[0, pts[0][1]], ...pts, [lane.dur_f, pts.at(-1)[1]]].map(([f, db]) => `${x(f)},${laneY(db).toFixed(1)}`).join(' ')
      : `0,${laneY(0).toFixed(1)} ${w.toFixed(1)},${laneY(0).toFixed(1)}`;
    const dots = pts
      .map(([f, db], i) => `<g class="cut-lane-pt" data-i="${i}"><circle class="cut-lane-hit" cx="${x(f)}" cy="${laneY(db).toFixed(1)}" r="${LANE_HIT_PX}"/><circle class="cut-lane-dot" cx="${x(f)}" cy="${laneY(db).toFixed(1)}" r="4.5"/></g>`)
      .join('');
    const grid = [LANE_TOP_DB, 0, -12, LANE_BOTTOM_DB]
      .map((db) => `<line class="cut-lane-grid${db === 0 ? ' is-zero' : ''}" x1="0" x2="${w.toFixed(1)}" y1="${laneY(db).toFixed(1)}" y2="${laneY(db).toFixed(1)}"/>`)
      .join('');
    const hint = pts.length ? '' : `<span class="cut-lane-hint">${lane.locked ? 'Locked' : 'Click to add a point'}</span>`;
    laneRow.innerHTML = `<div class="cut-lane${lane.locked ? ' is-locked' : ''}" data-id="${esc(lane.id)}" style="left:${x(lane.start_f)}px;width:${w.toFixed(1)}px">
        <svg width="${w.toFixed(1)}" height="${LANE_H}" viewBox="0 0 ${w.toFixed(1)} ${LANE_H}" aria-hidden="true">${grid}<polyline class="cut-lane-line${pts.length ? '' : ' is-flat'}" points="${line}"/>${dots}</svg>
        <span class="cut-lane-scale"><span>+6</span><span>0</span><span>-30</span></span>${hint}
      </div>`;
  }

  /** Frame (from the item start) and level under the pointer, snapped. */
  function laneAt(clientX, clientY) {
    const box = laneRow.querySelector('.cut-lane')?.getBoundingClientRect();
    if (!box) return null;
    const f = clamp(Math.round((clientX - box.left) / ppf()), 0, lane.dur_f);
    return { f, db: snapDb(laneDb(clientY - box.top)) };
  }

  function laneRefused() {
    if (busy) return BUSY_TEXT;
    if (lane.locked) return LOCKED_TEXT;
    return '';
  }

  function startLane(ev) {
    if (!lane) return;
    ev.preventDefault();
    ev.stopPropagation();
    // a second press near the first one soon after = double-click. (The lane is redrawn after each press, so the
    // browser's own dblclick never reaches it.) On a point it removes that point; on the empty lane it is just the
    // second half of a double-click: ignored, so it adds no second point and asks for no extra write.
    const now = performance.now();
    const hit = ev.target.closest('.cut-lane-pt');
    const tol = ev.pointerType === 'touch' || matchMedia('(pointer: coarse)').matches ? 28 : 14;
    const dbl = laneTap && now - laneTap.t < 450 && Math.hypot(ev.clientX - laneTap.x, ev.clientY - laneTap.y) < tol;
    const tap = laneTap;
    laneTap = dbl ? null : { t: now, x: ev.clientX, y: ev.clientY, onPoint: Boolean(hit) };
    if (dbl && !tap.onPoint) return;
    const why = laneRefused();
    if (why) return cb.onNotice?.(why);
    if (dbl) return removeLanePoint(ev);
    const at = laneAt(ev.clientX, ev.clientY);
    if (!at) return;
    const pts = lane.points.map(([f, db]) => [f, db]);
    let i;
    let created = false;
    if (hit) i = Number(hit.dataset.i);
    else {
      i = pts.findIndex(([f]) => f === at.f);
      if (i < 0) {
        if (pts.length >= LANE_MAX_POINTS) return cb.onNotice?.(`A volume shape holds at most ${LANE_MAX_POINTS} points.`);
        i = pts.findIndex(([f]) => f > at.f);
        if (i < 0) i = pts.length;
        pts.splice(i, 0, [at.f, at.db]);
        created = true;
      }
    }
    capture(ev);
    const it = lane;
    drag = {
      kind: 'lane',
      pointerId: ev.pointerId,
      pts,
      i,
      created,
      moved: false,
      x0: ev.clientX,
      y0: ev.clientY,
      lastY: ev.clientY,
      rev: model.tl.rev,
      move(cx, cy = this.lastY) {
        this.lastY = cy;
        if (!this.moved && Math.hypot(cx - this.x0, cy - this.y0) < 3) return this.show();
        const a = laneAt(cx, cy);
        if (!a) return;
        const lo = this.i > 0 ? this.pts[this.i - 1][0] + 1 : 0;
        const hi = this.i < this.pts.length - 1 ? this.pts[this.i + 1][0] - 1 : it.dur_f;
        const next = [clamp(a.f, lo, hi), a.db];
        if (next[0] !== this.pts[this.i][0] || next[1] !== this.pts[this.i][1]) {
          this.pts[this.i] = next;
          this.moved = true;
        }
        renderLane(this.pts);
        this.show();
      },
      show() {
        const [f, db] = this.pts[this.i];
        showLabel((it.start_f + f) * ppf(), `${fmtDb(db)} at ${fmtAt((it.start_f + f) / fps())}`, false);
      },
      up() {
        endDrag();
        dragLabel.hidden = true;
        if (this.created || this.moved) return cb.onLaneCommit?.(it.id, this.pts, this.rev);
        renderLane();
      },
      cancel() {
        endDrag();
        dragLabel.hidden = true;
        renderLane();
      },
    };
    canvas.classList.add('is-dragging');
    renderLane(pts);
    drag.show();
  }

  /** Double-click: remove the point nearest the pointer (within reach). */
  function removeLanePoint(ev) {
    if (!lane) return;
    const why = laneRefused();
    if (why) return cb.onNotice?.(why);
    const box = laneRow.querySelector('.cut-lane')?.getBoundingClientRect();
    if (!box) return;
    const p = ppf();
    let best = -1;
    let bestD = ev.pointerType === 'touch' || matchMedia('(pointer: coarse)').matches ? LANE_HIT_PX + 16 : LANE_HIT_PX + 4;
    lane.points.forEach(([f, db], i) => {
      const d = Math.hypot(box.left + f * p - ev.clientX, box.top + laneY(db) - ev.clientY);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0) return;
    const pts = lane.points.filter((_, i) => i !== best);
    renderLane(pts);
    cb.onLaneCommit?.(lane.id, pts, model?.tl?.rev);
  }

  function setPlayhead(frame, follow) {
    lastFrame = frame;
    const x = frame * ppf();
    playhead.style.transform = `translateX(${x.toFixed(1)}px)`;
    knob.setAttribute('aria-valuenow', String(frame));
    if (follow) {
      const lo = scroll.scrollLeft + 40;
      const hi = scroll.scrollLeft + scroll.clientWidth - 60;
      if (x < lo || x > hi) scroll.scrollLeft = Math.max(0, x - scroll.clientWidth * 0.25);
    }
  }

  function zoom(step) {
    const anchor = lastFrame;
    const before = anchor * ppf() - scroll.scrollLeft;
    if (step === 0) fit = !fit;
    else {
      if (fit) {
        const cur = fitPpf();
        zi = ZOOMS.findIndex((z) => z >= cur);
        if (zi < 0) zi = ZOOMS.length - 1;
        fit = false;
      }
      zi = Math.max(0, Math.min(ZOOMS.length - 1, zi + step));
    }
    container.querySelector('[data-z="0"]').setAttribute('aria-pressed', String(fit));
    if (model) render(model);
    scroll.scrollLeft = Math.max(0, anchor * ppf() - before);
  }

  // ---- drags: one gesture at a time, pointer events (mouse + touch), pointer capture on the canvas ----
  const auto = { raf: 0, x: 0 };
  /** While a drag is held near either end of the strip, scroll it; the drag is re-measured after each step. */
  function autoScroll() {
    auto.raf = 0;
    if (!drag || drag.kind === 'arm') return;
    const r = scroll.getBoundingClientRect();
    let depth = 0;
    if (auto.x < r.left + EDGE_PX) depth = auto.x - (r.left + EDGE_PX);
    else if (auto.x > r.right - EDGE_PX) depth = auto.x - (r.right - EDGE_PX);
    if (!depth) return;
    const v = Math.sign(depth) * Math.min(28, Math.ceil(Math.abs(depth) / 2));
    const before = scroll.scrollLeft;
    scroll.scrollLeft = before + v;
    if (scroll.scrollLeft === before) return;
    drag.move(auto.x);
    auto.raf = requestAnimationFrame(autoScroll);
  }
  function trackPointer(clientX) {
    auto.x = clientX;
    if (!auto.raf) auto.raf = requestAnimationFrame(autoScroll);
  }

  function capture(ev) {
    try {
      canvas.setPointerCapture(ev.pointerId);
    } catch {
      /* the pointer is already gone */
    }
  }

  function endDrag() {
    if (!drag) return;
    clearTimeout(drag.timer);
    try {
      if (canvas.hasPointerCapture?.(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
    } catch {
      /* already released */
    }
    canvas.classList.remove('is-dragging', 'is-scrubbing');
    const was = drag.kind;
    drag = null;
    // after the up/cancel handler has made its own callback: the host may now draw a timeline that came meanwhile
    if (was !== 'arm') queueMicrotask(() => !drag && cb.onDragEnd?.());
  }

  function showLabel(x, text, warn) {
    dragLabel.hidden = false;
    dragLabel.textContent = text;
    dragLabel.classList.toggle('is-warn', Boolean(warn));
    const w = dragLabel.offsetWidth;
    const min = scroll.scrollLeft + 4;
    const max = scroll.scrollLeft + scroll.clientWidth - w - 4;
    dragLabel.style.left = `${clamp(x - w / 2, min, Math.max(min, max)).toFixed(1)}px`;
  }

  // scrub (knob or ruler)
  function startScrub(ev) {
    ev.preventDefault();
    capture(ev);
    drag = {
      kind: 'scrub',
      pointerId: ev.pointerId,
      frame: lastFrame,
      move(x) {
        const f = clamp(frameAt(x), 0, Math.max(0, (model?.total_f ?? 1) - 1));
        if (f === this.frame) return;
        this.frame = f;
        setPlayhead(f, false);
        cb.onScrub?.(f);
      },
      up() {
        const f = this.frame;
        endDrag();
        cb.onScrubEnd?.(f);
      },
      cancel() {
        this.up();
      },
    };
    canvas.classList.add('is-scrubbing');
    cb.onScrubStart?.();
    drag.move(ev.clientX);
    cb.onScrub?.(drag.frame); // the press itself seeks, even with no movement
  }

  // trim (handles on the selected tile)
  function startTrim(ev, h) {
    ev.preventDefault();
    ev.stopPropagation();
    const it = itemOf(h.dataset.id);
    const why = blockedWhy(it);
    if (why) return cb.onNotice?.(why);
    capture(ev);
    const slot = model.tl.slots[it.slot] ?? {};
    const takeLen = slot.candidates?.[slot.active]?.dur_f ?? null;
    const edge = h.dataset.edge;
    const tile = tileOf(it.id);
    drag = {
      kind: 'trim',
      pointerId: ev.pointerId,
      id: it.id,
      edge,
      it,
      x0: ev.clientX,
      scroll0: scroll.scrollLeft,
      r: { in_f: it.src_in_f, out_f: it.src_out_f, hold_f: it.hold_f || 0, dur_f: it.dur_f, why: '' },
      rev: model.tl.rev, // the edit is measured on this snapshot: the host sends it as base_rev
      floor: null,
      lastX: ev.clientX,
      move(x) {
        this.lastX = x;
        const p = ppf();
        const dt = Math.round((x - this.x0 + (scroll.scrollLeft - this.scroll0)) / p);
        this.r = trimRange(it, edge, dt, { fps: fps(), takeLen, floor: this.floor });
        const left = (edge === 'in' ? it.start_f + it.dur_f - this.r.dur_f : it.start_f) * p;
        const width = Math.max(2, this.r.dur_f * p);
        if (tile) {
          tile.style.left = `${left.toFixed(1)}px`;
          tile.style.width = `${width.toFixed(1)}px`;
        }
        placeHandles(left, width);
        const d = (this.r.dur_f - it.dur_f) / fps();
        const len = `${(this.r.dur_f / fps()).toFixed(1)} s`;
        const what = Math.abs(d) < 0.05 && this.r.dur_f === it.dur_f ? `Same length, ${len}` : `${Math.abs(d).toFixed(1)} s ${d < 0 ? 'shorter' : 'longer'}, ${len}`;
        showLabel(edge === 'in' ? left : left + width, this.r.why ? `${what}. ${this.r.why}` : what, this.r.why);
        // shortening: show the frame at the new edge (inside the shot, so the preview already has it)
        const sp = it.speed || 1;
        if (edge === 'out' && this.r.dur_f < it.dur_f) cb.onTrimPreview?.(it.start_f + Math.max(0, this.r.dur_f - 1));
        else if (edge === 'in' && this.r.in_f > it.src_in_f) cb.onTrimPreview?.(it.start_f + Math.round((this.r.in_f - it.src_in_f) / sp));
      },
      up() {
        const { r } = this;
        const changed = r.in_f !== it.src_in_f || r.out_f !== it.src_out_f || r.hold_f !== (it.hold_f || 0);
        endDrag();
        dragLabel.hidden = true;
        if (!changed) {
          restoreTile(tile, it);
          renderHandles();
          return cb.onTrimEnd?.(it.id, null);
        }
        tile?.classList.add('is-pending');
        for (const x of rows.v1.querySelectorAll('.cut-trim')) x.remove();
        cb.onTrimEnd?.(it.id, { in_f: r.in_f, out_f: r.out_f, hold_f: r.hold_f, hold0_f: it.hold_f || 0, edge, base_rev: this.rev });
      },
      cancel() {
        endDrag();
        dragLabel.hidden = true;
        restoreTile(tile, it);
        renderHandles();
        cb.onTrimEnd?.(it.id, null);
      },
    };
    canvas.classList.add('is-dragging');
    cb.onTrimStart?.();
    drag.move(ev.clientX);
    // the narration floor comes from the server; until it arrives only the 2 s floor applies (the server still refuses)
    const mine = drag;
    Promise.resolve(cb.onTrimRange?.(it.id))
      .then((range) => {
        if (drag !== mine || !range || !(range.min_dur_f > 0)) return;
        mine.floor = { min_dur_f: range.min_dur_f, why: range.min_dur_f > Math.round(MIN_SEC * fps()) ? NARRATION_WHY : '' };
        mine.move(mine.lastX);
      })
      .catch(() => {});
  }

  function restoreTile(tile, it) {
    if (!tile) return;
    const p = ppf();
    tile.style.left = `${(it.start_f * p).toFixed(1)}px`;
    tile.style.width = `${Math.max(2, it.dur_f * p).toFixed(1)}px`;
    tile.style.transform = '';
    tile.classList.remove('is-lifted', 'is-pending');
  }

  // reorder: press a picture, then drag sideways (mouse) or long-press then drag (touch)
  function armReorder(ev, tile) {
    const touch = ev.pointerType === 'touch' || ev.pointerType === 'pen';
    drag = {
      kind: 'arm',
      pointerId: ev.pointerId,
      touch,
      tile,
      x0: ev.clientX,
      y0: ev.clientY,
      timer: 0,
      move(x, y) {
        if (Math.abs(x - this.x0) > (touch ? TOUCH_SLOP : MOUSE_SLOP) || Math.abs(y - this.y0) > (touch ? TOUCH_SLOP : 40)) {
          if (touch) return endDrag(); // a swipe: the browser scrolls the strip
          lift(this, x);
        }
      },
      up: () => endDrag(), // a plain click: the click handler selects and seeks
      cancel: () => endDrag(),
    };
    if (touch) drag.timer = setTimeout(() => drag?.kind === 'arm' && lift(drag, drag.x0), LONG_PRESS_MS);
  }

  function lift(arm, x) {
    const it = itemOf(arm.tile.dataset.id);
    const why = blockedWhy(it);
    if (why) {
      endDrag();
      suppressClickUntil = performance.now() + 400;
      return cb.onNotice?.(why);
    }
    clearTimeout(arm.timer);
    const tile = tileOf(it.id) ?? arm.tile; // the strip may have been redrawn since the press
    const items = v1Items();
    const idx = items.findIndex((i) => i.id === it.id);
    try {
      canvas.setPointerCapture(arm.pointerId);
    } catch {
      /* gone */
    }
    drag = {
      kind: 'reorder',
      pointerId: arm.pointerId,
      id: it.id,
      it,
      tile,
      x0: arm.x0,
      scroll0: scroll.scrollLeft,
      before: undefined,
      same: true,
      rev: model.tl.rev,
      move(cx) {
        const p = ppf();
        const dx = cx - this.x0 + (scroll.scrollLeft - this.scroll0);
        tile.style.transform = `translate(${dx.toFixed(1)}px, -6px)`;
        // where it lands: in front of the first other picture whose middle is right of the pointer
        const f = (cx - canvas.getBoundingClientRect().left) / p;
        const others = items.filter((o) => o.id !== it.id);
        const at = others.findIndex((o) => f < o.start_f + o.dur_f / 2);
        const before = at < 0 ? null : others[at].id;
        const next = items[idx + 1]?.id ?? null;
        this.before = before;
        this.same = before === next;
        const lineF = this.same ? it.start_f : before ? itemOf(before).start_f : items.at(-1).start_f + items.at(-1).dur_f;
        const lx = lineF * p;
        insertEl.hidden = false;
        insertEl.style.left = `${lx.toFixed(1)}px`;
        insertEl.style.height = `${rows.v1.offsetTop + rows.v1.offsetHeight}px`;
        insertEl.classList.toggle('is-same', this.same);
        showLabel(lx, this.same ? 'Same place' : before ? `Move ${it.slot} here` : `Move ${it.slot} to the end`, false);
      },
      up() {
        const { before, same } = this;
        endDrag();
        insertEl.hidden = true;
        dragLabel.hidden = true;
        suppressClickUntil = performance.now() + 400;
        if (same || before === undefined) return restoreTile(tile, it);
        tile.classList.add('is-pending');
        cb.onReorder?.(it.id, before, this.rev);
      },
      cancel() {
        endDrag();
        insertEl.hidden = true;
        dragLabel.hidden = true;
        suppressClickUntil = performance.now() + 400;
        restoreTile(tile, it);
      },
    };
    tile.classList.add('is-lifted');
    canvas.classList.add('is-dragging');
    for (const h of rows.v1.querySelectorAll('.cut-trim')) h.remove();
    drag.move(x);
  }

  canvas.addEventListener('pointerdown', (ev) => {
    if (!model || drag) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (ev.target.closest('.cut-ph-knob, .cut-ruler')) return startScrub(ev);
    if (ev.target.closest('.cut-lane')) return startLane(ev);
    const h = ev.target.closest('.cut-trim');
    if (h) return startTrim(ev, h);
    const tile = ev.target.closest('.cut-tile');
    if (tile) armReorder(ev, tile);
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    if (drag.kind === 'arm') return drag.move(ev.clientX, ev.clientY);
    if (drag.kind !== 'lane') trackPointer(ev.clientX);
    drag.move(ev.clientX, ev.clientY);
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    if (drag.kind !== 'arm') suppressClickUntil = performance.now() + 400;
    drag.up();
  });
  canvas.addEventListener('pointercancel', (ev) => {
    if (drag && ev.pointerId === drag.pointerId) drag.cancel();
  });
  canvas.addEventListener('lostpointercapture', (ev) => {
    if (drag && drag.kind !== 'arm' && ev.pointerId === drag.pointerId) drag.cancel();
  });
  // once a picture is lifted by a long press, the finger moves it instead of scrolling the strip
  canvas.addEventListener(
    'touchmove',
    (ev) => {
      if (drag && drag.kind !== 'arm' && ev.cancelable) ev.preventDefault();
    },
    { passive: false },
  );
  canvas.addEventListener('contextmenu', (ev) => {
    if (drag || ev.target.closest('.cut-tile')) ev.preventDefault(); // long press on a phone is ours
  });
  window.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Escape' || !drag || drag.kind === 'arm') return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      drag.cancel();
    },
    true,
  );

  // ---- clicks ----
  laneHead.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-lane-act]')?.dataset.laneAct;
    if (!act || !lane) return;
    if (act === 'close') return cb.onLaneClose?.();
    const why = laneRefused();
    if (why) return cb.onNotice?.(why);
    if (lane.points.length) cb.onLaneReset?.(lane.id);
  });
  container.querySelector('.cut-strip-zoom').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-z]');
    if (b) zoom(Number(b.dataset.z));
  });

  canvas.addEventListener(
    'click',
    (ev) => {
      if (performance.now() < suppressClickUntil) {
        suppressClickUntil = 0;
        ev.stopImmediatePropagation();
        ev.preventDefault();
      }
    },
    true,
  );
  canvas.addEventListener('click', (ev) => {
    if (!model) return;
    if (ev.target.closest('.cut-trim, .cut-ph-knob, .cut-lane')) return;
    const el = ev.target.closest('[data-id]');
    const id = el?.dataset.id ?? null;
    // a click from the keyboard (Enter / Space on a focused tile) has no pointer position: go to the item's start
    const keyed = ev.detail === 0 && ev.clientX === 0 && ev.clientY === 0;
    const startOf = () => model.tl.tracks.flatMap((t) => t.items).find((i) => i.id === id)?.start_f;
    const frame = keyed && id && startOf() != null ? startOf() : frameAt(ev.clientX);
    if (el?.dataset.lane) cb.onSelectLane?.(id);
    if (el?.dataset.aux) cb.onSelectAux?.(id);
    else if (el && el.classList.contains('cut-tile')) cb.onSelectAux?.(null);
    if (ev.detail < 2) cb.onSeek?.(frame, id); // the second click of a double click (HD) does not seek again
  });
  canvas.addEventListener('dblclick', (ev) => {
    // the lane is redrawn between the two clicks and the canvas holds the pointer: test the place, not the target
    const lb = lane && laneRow.querySelector('.cut-lane')?.getBoundingClientRect();
    if (lb && ev.clientX >= lb.left - LANE_HIT_PX && ev.clientX <= lb.right + LANE_HIT_PX && ev.clientY >= lb.top && ev.clientY <= lb.bottom) return; // startLane saw it
    const el = ev.target.closest('.cut-tile');
    if (el) cb.onOpenHd?.(el.dataset.id);
  });
  new ResizeObserver(() => {
    if (fit && model && !drag) render(model);
  }).observe(scroll);

  return {
    render,
    /** Episode switch: no pictures, no handles, no drag, until the next render. */
    clear() {
      if (drag) drag.cancel?.();
      endDrag();
      model = null;
      lane = null;
      laneTap = null;
      bands = [];
      lastFrame = 0;
      for (const r of Object.values(rows)) r.innerHTML = '';
      ruler.innerHTML = '';
      bandsEl.innerHTML = '';
      laneRow.innerHTML = '';
      laneRow.hidden = laneLabel.hidden = laneHead.hidden = true;
      insertEl.hidden = dragLabel.hidden = true;
      canvas.style.width = '';
      playhead.style.transform = 'translateX(0px)';
      scroll.scrollLeft = 0;
    },
    setCurrent,
    setPlayhead,
    zoom,
    trimRange,
    isDragging: () => Boolean(drag && drag.kind !== 'arm'),
    setBusy(b) {
      busy = Boolean(b);
      container.classList.toggle('is-busy', busy);
      if (drag?.kind !== 'trim') renderHandles();
      if (drag?.kind !== 'lane') renderLane();
    },
    /** P4: show the volume lane of one item ({id, label, start_f, dur_f, points, locked}) or hide it (null). */
    setLane(next) {
      if (drag?.kind === 'lane') drag.cancel();
      laneTap = null;
      lane = next ?? null;
      renderLane();
      if (model) setCurrent(model.currentId, model.auxId);
      if (lane) {
        const x = lane.start_f * ppf();
        if (x + lane.dur_f * ppf() < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = Math.max(0, x - 60);
      }
    },
    /** P4: bands for the pieces of the selected Short ([] = none). */
    setBands(list) {
      bands = list ?? [];
      renderBands();
    },
    setEditMode(on) {
      if (editMode === Boolean(on)) return;
      editMode = Boolean(on);
      if (drag?.kind !== 'trim') renderHandles();
    },
    setQueue(map) {
      queue = map ?? new Map();
      applyQueue();
    },
    setFilter(fn) {
      filterFn = fn;
      applyFilter();
    },
    flash(ids) {
      for (const id of ids) {
        const el = canvas.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (!el) continue;
        el.classList.remove('is-flash');
        void el.offsetWidth;
        el.classList.add('is-flash');
        setTimeout(() => el.classList.remove('is-flash'), 2200);
      }
    },
    /** Scroll the item into view (selection from outside). */
    reveal(id) {
      const el = canvas.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (!el) return;
      const x = el.offsetLeft;
      if (x < scroll.scrollLeft || x > scroll.scrollLeft + scroll.clientWidth - 40) scroll.scrollLeft = Math.max(0, x - 60);
    },
  };
}
