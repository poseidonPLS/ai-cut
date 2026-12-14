// ai-cut Director: a review page for the human editor (watch, switch takes, mark, approve). Hosted by ui/director.html, or mounted into another app with mount(panel, host).
// The editor watches the cut, switches takes, marks and approves; agents do the editing with the ai-cut CLI.
// Contract: docs/DESIGN.md "P1 contract". Every write sends baseRev and actor "editor".

import { createStrip, keepFocus, VERDICT_LABEL, LOCKED_TEXT, BUSY_TEXT } from './strip.js';
import { createViews } from './views.js';
import { createVersions } from './versions.js';
import { openStill } from './zoom.js';
import { createWork } from './work.js';
import { createGfx } from './gfx.js';

const ACTOR = 'editor';
const LS_ROOT = 'ai-cut-director-root';
const LS_CAPS = 'ai-cut-director-captions';
const LS_VIEW = 'ai-cut-director-view';
const FLAG = new Set(['snip', 'fix', 'reroll', 'reject']);
const KEY_VERDICT = { 1: 'approve', 2: 'snip', 3: 'fix', 4: 'reroll', 5: 'reject' };
const QUICK_TAGS = ['Good', 'Redo', 'Trim start', 'Trim end', 'Wrong take', 'Face/likeness', 'Hands/smile', 'Music/sound', 'Text/fact'];
const FILTERS = [
  ['review', 'To review'],
  ['flagged', 'Flagged for redo'],
  ['takes', 'Has takes to pick'],
  ['approved', 'Approved'],
  ['changed', 'Changed since you last watched'],
];
const ERR_TEXT = {
  E_LOCKED: 'This shot is approved and locked. Unlock it first.',
  E_BUSY: 'The preview maker is busy. Try again in a moment.',
  E_OVERLAP: 'That would overlap the next shot.',
  E_ROOT: 'That episode is not in a watched folder.',
  E_RUNNING: 'It is already rendering.',
};
const VIEW_MODES = [
  ['cut', 'Full cut'],
  ['shorts', 'Shorts'],
  ['dub', 'Dub'],
];
const SLIP_STEPS = [-5, -1, 1, 5];
const DUB_SYNC_S = 0.06; // the dub audio is put back on the picture clock when it drifts more than this

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function fmtTc(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  return `${String(m).padStart(2, '0')}:${(sec % 60).toFixed(2).padStart(5, '0')}`;
}
const fmtDelta = (sec) => (Math.abs(sec) < 0.05 ? 'same length' : `${sec > 0 ? '+' : '-'}${Math.abs(sec).toFixed(1)} s`);

/** Adds director.css once; resolves when it has loaded (or failed), so the first paint is styled. */
export function loadStyles() {
  const href = new URL('./director.css', import.meta.url).pathname;
  if (document.querySelector(`link[href="${href}"]`)) return Promise.resolve();
  return new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = link.onerror = () => resolve();
    document.head.appendChild(link);
  });
}

export function mount(panel, host = {}) {
  const apiUrl = host.apiUrl ?? ((p) => p);
  const renderMark = host.renderMark ?? window.renderMark;

  panel.innerHTML = `
  <div class="panel-inner cut-dir">
    <div class="cut-top">
      <div class="cut-top-left">
        <label class="sr-only" for="cut-ep">Episode</label>
        <select id="cut-ep" aria-label="Episode"></select>
        <div class="cut-viewsw" role="group" aria-label="What to work on">
          ${VIEW_MODES.map(([k, label]) => `<button type="button" class="cut-viewsw-btn" data-vmode="${k}" aria-pressed="${k === 'cut'}">${label}</button>`).join('')}
        </div>
      </div>
      <div class="cut-board" role="group" aria-label="Show only">
        ${FILTERS.map(([k, label]) => `<button type="button" class="cut-count" data-filter="${k}" aria-pressed="false"><span>${label}</span> <b class="tabular">0</b></button>`).join('')}
        <button type="button" id="cut-play-changed" class="btn-primary">Play what changed</button>
      </div>
      <div class="cut-top-right">
        <span class="cut-menus"></span>
        <button type="button" id="cut-undo" class="btn-ghost" title="Undo the last change to the cut (Cmd+Z)">Undo</button>
        <button type="button" id="cut-redo" class="btn-ghost" title="Redo (Shift+Cmd+Z)">Redo</button>
      </div>
    </div>
    <div id="cut-msg" class="cut-msg" role="status" aria-live="polite"></div>

    <div class="cut-layout">
      <section class="cut-main" aria-label="Player and timeline">
        <div id="cut-now" class="cut-now">
          <span class="cut-now-text"></span>
          <span id="cut-chip" class="cut-chip" hidden><span class="cut-chip-text"></span><button type="button" class="btn-ghost-sm" hidden>Update now</button></span>
          <span class="cut-now-actions"></span>
        </div>
        <div id="cut-stage" class="cut-stage">
          <video id="cut-video" width="640" height="360" playsinline preload="auto">
            <track kind="captions" srclang="en" label="Captions">
          </video>
          <canvas class="draw-canvas cut-canvas" hidden></canvas>
          <input type="text" class="draw-text-input" placeholder="Type label, Enter..." aria-label="On-frame label text" hidden>
          <span class="cut-hd-chip" hidden>HD</span>
          <span class="cut-dub-chip" hidden>Dub audio</span>
          <div class="cut-empty" hidden></div>
        </div>
        <div class="transport-bar cut-transport">
          <div class="transport-left">
            <button type="button" id="cut-play" class="btn-primary" title="Space">Play</button>
            <button type="button" id="cut-back" class="btn-ghost" title="Left arrow">-1f</button>
            <button type="button" id="cut-fwd" class="btn-ghost" title="Right arrow">+1f</button>
          </div>
          <div class="transport-mid tabular" id="cut-tc">00:00.00</div>
          <div class="transport-right">
            <button type="button" id="cut-caps" class="btn-ghost" aria-pressed="false">Captions</button>
            <button type="button" id="cut-zoom" class="btn-ghost" title="Full-size frame (when paused)">Zoom</button>
            <button type="button" id="cut-point" class="btn-ghost" aria-pressed="false" title="Click a word or a shape of a graphic to change it or comment on it">Point</button>
            <button type="button" id="cut-draw" class="btn-ghost cut-desk" aria-pressed="false" title="Draw on this frame (D)">Draw</button>
          </div>
        </div>
        <div class="draw-palette cut-palette" role="toolbar" aria-label="Drawing tools" hidden>
          <div class="tb-group" role="group" aria-label="Drawing tool">
            <button type="button" class="tool-btn" data-tool="pen" aria-pressed="true">Pen</button>
            <button type="button" class="tool-btn" data-tool="arrow" aria-pressed="false">Arrow</button>
            <button type="button" class="tool-btn" data-tool="box" aria-pressed="false">Box</button>
            <button type="button" class="tool-btn" data-tool="text" aria-pressed="false">Text</button>
          </div>
          <span class="tb-sep" role="separator" aria-orientation="vertical"></span>
          <div class="tb-group" role="group" aria-label="Ink color">
            <button type="button" class="swatch" data-color="#ff3b30" aria-label="Red" aria-pressed="true" style="background:#ff3b30"></button>
            <button type="button" class="swatch" data-color="#ffd60a" aria-label="Yellow" aria-pressed="false" style="background:#ffd60a"></button>
            <button type="button" class="swatch" data-color="#32d74b" aria-label="Green" aria-pressed="false" style="background:#32d74b"></button>
            <button type="button" class="swatch" data-color="#ffffff" aria-label="White" aria-pressed="false" style="background:#ffffff"></button>
          </div>
          <span class="tb-sep" role="separator" aria-orientation="vertical"></span>
          <div class="tb-group" role="group" aria-label="Stroke width">
            <button type="button" class="size-btn" data-size="4" aria-pressed="false">Thin</button>
            <button type="button" class="size-btn" data-size="8" aria-pressed="true">Med</button>
            <button type="button" class="size-btn" data-size="16" aria-pressed="false">Thick</button>
          </div>
          <span class="tb-sep" role="separator" aria-orientation="vertical"></span>
          <div class="tb-group" role="group" aria-label="Marks">
            <button type="button" class="btn-ghost" data-mark="undo">Undo mark</button>
            <button type="button" class="btn-ghost" data-mark="clear">Clear</button>
            <button type="button" class="btn-primary" data-mark="done">Done</button>
          </div>
        </div>
        <div id="cut-strip" class="cut-strip"></div>
        <section id="cut-views" class="cut-views" aria-label="Shorts and dub" hidden></section>
        <audio id="cut-dub-audio" preload="auto" hidden></audio>
        <div id="cut-work" class="cut-work"></div>
      </section>

      <aside class="cut-side" aria-label="Selected shot">
        <div class="side-section">
          <div class="row-between">
            <h2 id="cut-shot" class="cut-shot">No shot</h2>
            <span id="cut-shot-state" class="cut-state"></span>
          </div>
          <div id="cut-shot-meta" class="muted-meta tabular"></div>
        </div>
        <div class="side-section" id="cut-takes-sec">
          <h3>Takes</h3>
          <div id="cut-takes" class="take-bar cut-takes" role="group" aria-label="Video takes"></div>
          <div id="cut-vo-takes-wrap" hidden>
            <h3>Voice takes</h3>
            <div id="cut-vo-takes" class="take-bar cut-takes" role="group" aria-label="Voice takes"></div>
          </div>
        </div>
        <section class="side-section cut-gfx" id="cut-gfx" aria-label="Graphic" hidden></section>
        <div class="side-section">
          <h3>Verdict (keys 1 to 5)</h3>
          <div class="verdict-grid cut-verdicts" id="cut-verdicts">
            <button type="button" class="v-btn" data-verdict="approve">1. Approve</button>
            <button type="button" class="v-btn cut-desk" data-verdict="snip">2. Snip</button>
            <button type="button" class="v-btn cut-desk" data-verdict="fix">3. Fix</button>
            <button type="button" class="v-btn" data-verdict="reroll">4. Redo</button>
            <button type="button" class="v-btn cut-desk" data-verdict="reject">5. Reject</button>
          </div>
          <button type="button" id="cut-unlock" class="btn-ghost" hidden>Unlock to change it</button>
        </div>
        <div class="side-section cut-desk">
          <h3>Quick tags</h3>
          <div id="cut-tags" class="tag-grid" role="group" aria-label="Quick tags">
            ${QUICK_TAGS.map((t) => `<button type="button" class="tag-chip" data-tag="${esc(t)}" aria-pressed="false">${esc(t)}</button>`).join('')}
          </div>
        </div>
        <div class="side-section">
          <label for="cut-note">Note</label>
          <textarea id="cut-note" rows="3" placeholder="What to change, or keep..."></textarea>
        </div>
        <div class="side-section cut-desk">
          <label for="cut-comment">Comment at this moment</label>
          <form id="cut-comment-form" class="cut-comment-form">
            <input id="cut-comment" type="text" autocomplete="off" placeholder="e.g. cut before the blink">
            <button type="submit" class="btn-ghost">Add</button>
          </form>
          <ul id="cut-comments" class="cut-comments"></ul>
          <div id="cut-marks-info" class="muted-meta"></div>
        </div>
        <div class="side-section cut-edit" id="cut-edit">
          <h3>Small edits</h3>
          <div class="cut-edit-row">
            <button type="button" class="btn-ghost" data-trim="in">Trim start here</button>
            <button type="button" class="btn-ghost" data-trim="out">Trim end here</button>
          </div>
          <div class="cut-edit-row">
            <button type="button" class="btn-ghost" data-move="-1">Move earlier</button>
            <button type="button" class="btn-ghost" data-move="1">Move later</button>
            <button type="button" class="btn-ghost-sm" data-step="undo">Undo</button>
          </div>
          <div id="cut-slip" class="cut-edit-row cut-slip" hidden>
            <span class="cut-slip-label">Slip in the take</span>
            ${SLIP_STEPS.map((n) => `<button type="button" class="btn-ghost-sm" data-slip="${n}" aria-label="Show ${Math.abs(n)} frame${Math.abs(n) > 1 ? 's' : ''} ${n < 0 ? 'earlier' : 'later'} of the take">${n < 0 ? '' : '+'}${n}f</button>`).join('')}
            <span id="cut-slip-room" class="muted-meta cut-slip-room"></span>
          </div>
          <div class="cut-edit-row" id="cut-vol-row" hidden>
            <button type="button" class="btn-ghost" data-vol="clip">Clip sound volume</button>
          </div>
          <div id="cut-nudge" class="cut-edit-row cut-desk" hidden>
            <span id="cut-nudge-label" class="muted-meta"></span>
            <button type="button" class="btn-ghost-sm" data-nudge="-6" aria-label="Earlier by 6 frames">-6f</button>
            <button type="button" class="btn-ghost-sm" data-nudge="-1" aria-label="Earlier by 1 frame">-1f</button>
            <button type="button" class="btn-ghost-sm" data-nudge="1" aria-label="Later by 1 frame">+1f</button>
            <button type="button" class="btn-ghost-sm" data-nudge="6" aria-label="Later by 6 frames">+6f</button>
          </div>
          <div id="cut-edit-hint" class="muted-meta"></div>
        </div>
      </aside>
    </div>
  </div>`;

  const $ = (sel) => panel.querySelector(sel);
  const el = {
    ep: $('#cut-ep'),
    chip: $('#cut-chip'),
    msg: $('#cut-msg'),
    now: $('#cut-now'),
    stage: $('#cut-stage'),
    video: $('#cut-video'),
    track: $('#cut-video track'),
    canvas: $('.cut-canvas'),
    textIn: $('.draw-text-input'),
    hdChip: $('.cut-hd-chip'),
    empty: $('.cut-empty'),
    play: $('#cut-play'),
    tc: $('#cut-tc'),
    caps: $('#cut-caps'),
    zoom: $('#cut-zoom'),
    point: $('#cut-point'),
    gfx: $('#cut-gfx'),
    draw: $('#cut-draw'),
    palette: $('.cut-palette'),
    shot: $('#cut-shot'),
    shotState: $('#cut-shot-state'),
    shotMeta: $('#cut-shot-meta'),
    takes: $('#cut-takes'),
    voWrap: $('#cut-vo-takes-wrap'),
    voTakes: $('#cut-vo-takes'),
    verdicts: $('#cut-verdicts'),
    unlock: $('#cut-unlock'),
    tags: $('#cut-tags'),
    note: $('#cut-note'),
    commentForm: $('#cut-comment-form'),
    comment: $('#cut-comment'),
    comments: $('#cut-comments'),
    marksInfo: $('#cut-marks-info'),
    nudge: $('#cut-nudge'),
    nudgeLabel: $('#cut-nudge-label'),
    editHint: $('#cut-edit-hint'),
    views: $('#cut-views'),
    dubAudio: $('#cut-dub-audio'),
    dubChip: $('.cut-dub-chip'),
    slip: $('#cut-slip'),
    slipRoom: $('#cut-slip-room'),
    volRow: $('#cut-vol-row'),
  };

  const S = {
    episodes: [],
    root: '',
    tl: null,
    preview: null, // {built, stale, stale_items, manifest, building}
    build: null, // last cut:preview event for this root
    changed: new Set(),
    mode: 'cut', // 'cut' | 'audition' | 'hd'
    resume: null, // {tf, playing} to return to the cut
    audition: null,
    hd: null,
    manifestKey: '',
    currentId: null, // V1 item under the playhead
    auxId: null, // selected graphics / caption item (nudge)
    noteFor: null,
    filter: null,
    pc: null, // play what changed
    draw: { on: false, tool: 'pen', color: '#ff3b30', size: 8, marks: [], active: null, textPt: null, slot: null },
    shuttle: 0,
    shuttleTimer: null,
    visible: true,
    es: null,
    newTakes: new Map(), // slot or VO line id -> Set of take ids that came back after the editor asked for a redo
    queueIds: null, // V1 item ids in the redo queue (null until the queue has loaded)
    queueCount: null, // rows in the To redo list (slots and voice lines)
    writing: false, // a timeline edit from the strip or the Move / Trim buttons is on its way
    scrubTf: null, // while scrubbing or trimming: the frame the playhead shows (the video catches up)
    pointMode: false, // the Point toggle: a click on the picture (also while playing) points at a part of a graphic
    viewMode: 'cut', // P4: 'cut' | 'shorts' | 'dub' (the switch beside the episode picker)
    laneId: null, // P4: the music bed, VO item or V1 clip whose volume lane shows on the strip
    pp: null, // P4: playing a Short's pieces: {pieces: [{start_f, end_f}], i, jumping}
    dubUrl: '', // P4: the dub audio playing with the muted picture ('' = off)
    slip: null, // P4: {id, rev, earlier_f, later_f} room to slip the selected clip (GET /api/cut/trim-range)
  };

  const fps = () => S.tl?.fps || 24;
  const v1 = () => S.tl?.tracks.find((t) => t.id === 'V1')?.items ?? [];
  const mItems = () => S.preview?.manifest?.items ?? [];
  const totalF = () => Math.max(S.preview?.manifest?.total_f ?? 0, ...v1().map((i) => i.start_f + i.dur_f), 1);
  const mediaUrl = (rel) => apiUrl(`/api/cut/media?root=${encodeURIComponent(S.root)}&p=${encodeURIComponent(rel)}`);
  const withK = (url) => apiUrl(url);
  const itemById = (id) => v1().find((i) => i.id === id) ?? null;
  const itemAt = (tf) => v1().find((i) => tf >= i.start_f && tf < i.start_f + i.dur_f) ?? null;
  const isStale = () => Boolean(S.preview?.stale);
  const isChanged = (it) => S.changed.has(it.id) || S.changed.has(it.slot) || Boolean(it.vo_line && S.changed.has(it.vo_line));
  const anyDialogOpen = () => Boolean(document.querySelector('dialog[open]'));
  // the Versions / More menus and the point popover: while one is open the player keys stay off (Esc closes it)
  const POPOVERS = '#cut-versions-pop:not([hidden]), #cut-more-pop:not([hidden]), .cut-pt-pop:not([hidden])';
  const anyPopoverOpen = () => Boolean(panel.querySelector(POPOVERS));
  const isPhone = () => matchMedia('(max-width: 760px), (pointer: coarse)').matches;

  // ---- messages ----
  let msgTimer = null;
  let errorUntil = 0; // an error stays readable for a few seconds even if live updates come in
  function say(text, kind = 'info') {
    if (kind !== 'error' && text && Date.now() < errorUntil) return;
    if (kind === 'error') errorUntil = Date.now() + 4000;
    clearTimeout(msgTimer);
    el.msg.textContent = text;
    el.msg.dataset.kind = kind;
    if (text && kind !== 'error') msgTimer = setTimeout(() => (el.msg.textContent = ''), 6000);
  }

  // ---- api ----
  async function api(p, body) {
    const res = await fetch(apiUrl(p), body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const e = new Error(data?.message || data?.error || `HTTP ${res.status}`);
      e.status = res.status;
      e.code = data?.error;
      throw e;
    }
    return data;
  }

  // Writes run one after another so each one carries the rev the previous one produced.
  let chain = Promise.resolve();
  function queue(fn) {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  async function handleWriteError(e, ctx = null) {
    const here = !ctx?.root || ctx.root === S.root;
    if (e.status === 409) {
      if (here) await reload();
      say(ctx?.conflictText ?? 'Someone else changed the cut just now. It is reloaded, please try again.', 'error');
    } else if (e.code === 'E_NO_ROOM') say(e.message, 'error'); // the server's own plain words: which shot, which line
    else say(ERR_TEXT[e.code] ?? `Could not do that: ${e.message}`, 'error');
  }

  /**
   * One op. Returns the response or null on error (already reported).
   * ctx (optional): {root, rev} an op for the episode it was started in (a note flushed while switching episodes);
   * {baseRev, conflictText} an edit measured on an older snapshot (a strip drag) that must not slip past the 409 check.
   */
  function op(name, args, ctx = null) {
    return queue(async () => {
      const root = ctx?.root ?? S.root;
      const here = root === S.root;
      const baseRev = ctx?.baseRev ?? (here ? S.tl?.rev : ctx?.rev);
      if (!root || baseRev == null) return null;
      try {
        const r = await api('/api/cut/op', { root, baseRev, actor: ACTOR, op: name, args });
        if (root === S.root && S.tl && r.rev > S.tl.rev) S.tl.rev = r.rev;
        return r;
      } catch (e) {
        await handleWriteError(e, { ...ctx, root });
        return null;
      }
    });
  }

  async function ops(list, doneText) {
    for (const [name, args] of list) if (!(await op(name, args))) return reload();
    await reload();
    if (doneText) say(doneText);
  }

  function step(kind) {
    return queue(async () => {
      if (!S.tl) return;
      try {
        await api(`/api/cut/${kind}`, { root: S.root, baseRev: S.tl.rev, actor: ACTOR });
        await reload();
        say(kind === 'undo' ? 'Undone.' : 'Redone.');
      } catch (e) {
        if (e.code === 'E_NOT_FOUND') say(kind === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.');
        else await handleWriteError(e);
      }
    });
  }

  // ---- frame mapping: the preview file may lag behind the timeline until it rebuilds ----
  function previewToTimeline(pf) {
    if (!isStale()) return pf;
    const m = mItems().find((i) => pf >= i.start_f && pf < i.start_f + i.dur_f);
    const t = m && itemById(m.id);
    return t ? t.start_f + clamp(pf - m.start_f, 0, t.dur_f - 1) : pf;
  }
  function timelineToPreview(tf) {
    if (!isStale()) return tf;
    const t = itemAt(tf);
    const m = t && mItems().find((i) => i.id === t.id);
    return m ? m.start_f + clamp(tf - t.start_f, 0, m.dur_f - 1) : tf;
  }
  const curPf = () => Math.floor((el.video.currentTime || 0) * fps() + 1e-3);
  /** The timeline frame the editor is looking at, in any mode. */
  function curTf() {
    if (S.mode === 'hd' && S.hd) return S.hd.item.start_f + clamp(curPf(), 0, S.hd.item.dur_f - 1);
    if (S.mode === 'audition') return S.resume?.tf ?? 0;
    return previewToTimeline(curPf());
  }
  function seekTf(tf) {
    if (S.mode !== 'cut') return backToCut(tf);
    el.video.currentTime = (timelineToPreview(clamp(tf, 0, totalF() - 1)) + 0.1) / fps();
    tick();
  }

  // ---- loading ----
  async function loadEpisodes() {
    try {
      S.episodes = await api('/api/cut/episodes');
    } catch (e) {
      el.ep.innerHTML = '';
      showEmpty(`Could not list episodes: ${e.message}`);
      return;
    }
    const saved = localStorage.getItem(LS_ROOT);
    const usable = S.episodes.filter((e) => !e.error);
    el.ep.innerHTML = usable.length
      ? usable
          .map((e) => {
            const flagged = e.flagged ? `, ${e.flagged} flagged` : '';
            return `<option value="${esc(e.root)}">${esc(e.title || e.episode_id)} (${esc(e.episode_id)}${flagged})</option>`;
          })
          .join('')
      : '<option value="">No episodes yet</option>';
    if (!usable.length) {
      showEmpty('No episode has a timeline yet. An agent makes one with ai-cut import.');
      return;
    }
    const root = usable.some((e) => e.root === saved) ? saved : usable[0].root;
    el.ep.value = root;
    await openEpisode(root);
  }

  async function openEpisode(root) {
    // a note typed within the save delay belongs to the episode it was typed in: send it there first
    flushNote();
    S.noteFor = null;
    el.note.value = '';
    stopPlayChanged(false);
    leaveDraw();
    setShuttle(0);
    stopPieces();
    navSeq++; // a snippet / HD / still answer for the old episode is dropped
    S.root = root;
    S.tl = null;
    S.preview = null;
    S.changed = new Set();
    S.manifestKey = '';
    S.mode = 'cut';
    S.audition = S.hd = S.resume = null;
    S.build = null;
    S.currentId = null;
    S.auxId = null;
    S.lastTf = 0;
    S.trimFrom = null;
    S.filter = null;
    S.queueIds = S.queueCount = null;
    resetScrub();
    clearTimeout(reloadTimer);
    stripPending = false;
    strip.clear();
    strip.setFilter(null);
    S.newTakes = new Map();
    strip.setQueue(new Map());
    work.reset();
    gfx.reset();
    views.reset();
    versions.reset();
    dubAudition(null);
    S.laneId = null;
    S.slip = null;
    strip.setLane(null);
    // the old episode's picture must not stay on screen if this one fails to load
    srcAbort?.abort();
    el.video.pause();
    el.video.removeAttribute('src');
    el.video.load();
    el.track.removeAttribute('src');
    el.hdChip.hidden = true;
    el.canvas.hidden = true;
    showEmpty('Opening the episode...');
    renderBoard();
    renderChip();
    renderNow();
    renderInspector();
    localStorage.setItem(LS_ROOT, root);
    await reload({ first: true });
  }

  // One reload at a time per episode. A reload asked for while one runs makes one more run after it (its data may
  // predate an edit or an event); a reload for another episode starts fresh and the older run drops its answer.
  let reloadRun = null; // {root, gen, again, first, promise}
  let reloadGen = 0;
  function reload({ first = false } = {}) {
    const root = S.root;
    if (!root) return Promise.resolve();
    const cur = reloadRun;
    if (cur && cur.root === root && cur.gen === reloadGen) {
      cur.again = true;
      cur.first ||= first;
      return cur.promise;
    }
    const run = { root, gen: ++reloadGen, again: false, first };
    run.promise = (async () => {
      do {
        run.again = false;
        const f = run.first;
        run.first = false;
        await reloadOnce(run, f);
      } while (run.again && run.gen === reloadGen && run.root === S.root);
    })()
      .catch((e) => say(`Could not show the cut: ${problem(e)}`, 'error'))
      .finally(() => {
        if (reloadRun === run) reloadRun = null;
      });
    reloadRun = run;
    return run.promise;
  }

  async function reloadOnce(run, first) {
    const { root } = run;
    const live = () => run.gen === reloadGen && root === S.root;
    let data;
    try {
      data = await api(`/api/cut/timeline?root=${encodeURIComponent(root)}`);
    } catch (e) {
      if (live()) showEmpty(`Could not open this episode: ${e.message}`);
      return;
    }
    if (!live()) return;
    S.tl = data.timeline;
    S.preview = data.preview;
    S.changed = new Set(data.changed?.ids ?? []);
    if (S.preview?.building && S.build?.state !== 'building') S.build = { state: 'building', done: 0, total: 0 };
    if (!S.preview?.building && S.build?.state === 'building') S.build = null;
    syncPlayerSource(first);
    renderAll();
    work.refresh({ root, since: Math.min(data.changed?.since_rev ?? 0, S.tl.rev) });
  }

  let reloadTimer = null;
  function scheduleReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => reload(), 150);
  }

  // ---- player ----
  function showEmpty(text, action = null) {
    el.empty.hidden = !text;
    el.empty.innerHTML = text ? `<p>${esc(text)}</p>${action ? `<button type="button" class="btn-primary">${esc(action)}</button>` : ''}` : '';
    if (action) el.empty.querySelector('button').addEventListener('click', requestBuild);
  }

  // the newest loadSrc owns the player: an older one's loadedmetadata listener is removed, never fired on new media
  let srcAbort = null;
  /** Load a file into the player at a time. Resolves when it is ready, replaced by a newer load, or after 3 s. */
  function loadSrc(url, { time = 0, play = false } = {}) {
    const v = el.video;
    srcAbort?.abort();
    const ac = new AbortController();
    srcAbort = ac;
    v.pause();
    v.src = url;
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      ac.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
      v.addEventListener(
        'loadedmetadata',
        () => {
          clearTimeout(timer);
          if (srcAbort === ac) srcAbort = null;
          v.currentTime = time;
          if (play) v.play().catch(() => {});
          syncDub(true);
          tick();
          resolve();
        },
        { once: true, signal: ac.signal },
      );
    });
  }

  // Snippet, HD and still requests: only the newest one the editor asked for may change the player (or open the Zoom)
  let navSeq = 0;

  function previewUrl() {
    const m = S.preview?.manifest;
    return m?.file ? `${mediaUrl(m.file)}&v=${encodeURIComponent(m.built_at ?? '')}` : '';
  }

  function syncCaptions() {
    const m = S.preview?.manifest;
    // paths come from the manifest (content-addressed names change on every rebuild); older manifests: captions.vtt
    const vtt = m?.captions ?? (m?.file ? m.file.replace(/[^/]+$/, 'captions.vtt') : '');
    const want = vtt ? `${mediaUrl(vtt)}&v=${encodeURIComponent(m.built_at ?? '')}` : '';
    if (want && el.track.getAttribute('src') !== want) el.track.setAttribute('src', want);
    const on = localStorage.getItem(LS_CAPS) === '1';
    el.caps.setAttribute('aria-pressed', String(on));
    const tt = el.video.textTracks[0];
    if (tt) tt.mode = on && S.mode === 'cut' ? 'showing' : 'hidden';
  }

  /** Load or swap preview.mp4 when it was (re)built, keeping the timeline position. */
  function syncPlayerSource(first) {
    const m = S.preview?.manifest;
    if (!S.preview?.built || !m?.file) {
      el.video.removeAttribute('src');
      el.video.load();
      S.manifestKey = '';
      showEmpty(S.preview?.building ? 'Making the first preview...' : 'No preview yet.', S.preview?.building ? null : 'Make preview');
      return;
    }
    showEmpty('');
    const key = `${m.file}|${m.built_at}|${m.rev}`;
    if (key === S.manifestKey) return;
    const keepTf = first || !S.manifestKey ? 0 : S.mode === 'cut' ? S.lastTf ?? 0 : null;
    const wasPlaying = !el.video.paused;
    S.manifestKey = key;
    syncCaptions();
    if (S.mode !== 'cut') return; // picked up when the editor goes back to the cut
    loadSrc(previewUrl(), { time: (timelineToPreview(keepTf ?? 0) + 0.1) / fps(), play: wasPlaying && !first });
  }

  /** Back to the preview of the whole cut at a timeline frame. Resolves when the preview is loaded there. */
  function backToCut(tf = null, { play = false } = {}) {
    navSeq++; // a snippet / HD answer still on its way must not take the player back
    stopPieces();
    const target = tf ?? S.resume?.tf ?? 0;
    S.mode = 'cut';
    S.audition = S.hd = null;
    el.hdChip.hidden = true;
    S.resume = null;
    renderNow();
    renderInspector();
    syncDub(true);
    if (!previewUrl()) return Promise.resolve();
    const loaded = loadSrc(previewUrl(), { time: (timelineToPreview(target) + 0.1) / fps(), play: Boolean(play) });
    syncCaptions();
    return loaded;
  }

  function saveResume() {
    if (S.mode === 'cut') S.resume = { tf: curTf(), playing: !el.video.paused };
  }

  async function audition(kind, id, cand) {
    leaveDraw();
    stopPlayChanged(false);
    stopPieces();
    setShuttle(0);
    const seq = ++navSeq;
    const root = S.root;
    say(`Making the in-context preview of take ${cand}...`);
    saveResume();
    el.video.pause();
    let r;
    try {
      r = await api('/api/cut/snippet', { root, slot: id, cand, vo: kind === 'vo' });
    } catch (e) {
      if (seq === navSeq) say(`Could not play take ${cand}: ${ERR_TEXT[e.code] ?? e.message}`, 'error');
      return;
    }
    if (seq !== navSeq || root !== S.root) return; // the editor chose something else meanwhile
    say('');
    S.mode = 'audition';
    S.audition = { kind, id, cand, ...r };
    S.hd = null;
    el.hdChip.hidden = true;
    renderNow();
    renderInspector();
    syncCaptions();
    syncDub(true);
    loadSrc(withK(r.url), { time: 0, play: true });
  }

  let picking = false;
  async function pickAudition() {
    const a = S.audition;
    if (!a || picking) return; // a double click picks once
    picking = true;
    try {
      await pickNow(a);
    } finally {
      picking = false;
    }
  }
  async function pickNow(a) {
    const args = a.kind === 'vo' ? { vo_line: a.id, candidate: a.cand } : { slot: a.id, candidate: a.cand };
    const r = await op('pick-candidate', args);
    await reload();
    if (r) {
      say(`Picked take ${a.cand} for ${a.id}. The preview is updating.`);
      backToCut();
    }
  }

  async function openHd(itemId) {
    const it = itemById(itemId);
    if (!it) return;
    leaveDraw();
    stopPlayChanged(false);
    const tf = curTf();
    const offset = tf >= it.start_f && tf < it.start_f + it.dur_f ? tf - it.start_f : 0;
    const playing = !el.video.paused;
    stopPieces();
    setShuttle(0);
    const seq = ++navSeq;
    const root = S.root;
    if (S.mode === 'cut') saveResume();
    el.video.pause();
    say(`Loading ${it.slot} in HD...`);
    let r;
    try {
      r = await api('/api/cut/hd', { root, item: it.id });
    } catch (e) {
      if (seq === navSeq) say(`Could not load HD: ${ERR_TEXT[e.code] ?? e.message}`, 'error');
      return;
    }
    if (seq !== navSeq || root !== S.root) return; // the editor chose something else meanwhile
    say('');
    S.mode = 'hd';
    S.hd = { item: it, playing, ...r };
    S.audition = null;
    el.hdChip.hidden = false;
    renderNow();
    syncCaptions();
    syncDub(true);
    loadSrc(withK(r.url), { time: (offset + 0.1) / fps(), play: playing });
  }

  function leaveHd(ended) {
    if (S.mode !== 'hd' || !S.hd) return;
    const it = S.hd.item;
    const tf = ended ? it.start_f + it.dur_f : curTf();
    backToCut(Math.min(tf, totalF() - 1), { play: ended && S.hd.playing });
  }

  async function zoomStill() {
    if (!S.tl) return;
    if (!el.video.paused) return say('Pause first, then Zoom.');
    const tf = curTf();
    const seq = ++navSeq;
    const root = S.root;
    say('Loading the full-size frame...');
    try {
      const r = await api('/api/cut/still', { root, frame: tf });
      if (seq !== navSeq || root !== S.root || !el.video.paused) return; // the editor moved on meanwhile
      say('');
      const it = itemAt(tf);
      openStill(withK(r.url), `${it?.slot ?? 'Frame'} at ${fmtTc(tf / fps())}`);
    } catch (e) {
      if (seq === navSeq) say(`Could not load the frame: ${ERR_TEXT[e.code] ?? e.message}`, 'error');
    }
  }

  let buildAsked = false;
  async function requestBuild() {
    if (buildAsked) return;
    buildAsked = true;
    const root = S.root;
    for (const b of panel.querySelectorAll('.cut-empty button, #cut-chip button')) b.disabled = true;
    try {
      await api('/api/cut/preview', { root });
      if (root === S.root) {
        S.build = { state: 'building', done: 0, total: 0 };
        renderChip();
      }
    } catch (e) {
      say(`Could not start the preview: ${problem(e)}`, 'error');
    } finally {
      buildAsked = false;
      for (const b of panel.querySelectorAll('.cut-empty button, #cut-chip button')) b.disabled = false;
    }
  }

  // ---- shuttle (J K L) ----
  function setShuttle(n) {
    if (n !== 0) stopPieces(); // shuttling is the editor steering by hand: a Short's piece play stops
    S.shuttle = n;
    clearInterval(S.shuttleTimer);
    S.shuttleTimer = null;
    const v = el.video;
    if (n > 0) {
      v.playbackRate = n;
      v.play().catch(() => {});
    } else {
      v.pause();
      v.playbackRate = 1;
      if (n < 0) {
        S.shuttleTimer = setInterval(() => {
          v.currentTime = Math.max(0, v.currentTime + (n * 50) / 1000);
          tick();
          if (v.currentTime <= 0) setShuttle(0);
        }, 50);
      }
    }
  }

  function togglePlay() {
    if (S.shuttle !== 0) setShuttle(0);
    el.video.playbackRate = 1;
    if (el.video.paused) {
      leaveDraw();
      // Shorts: Play plays only the selected Short's pieces
      const short = S.viewMode === 'shorts' && S.mode === 'cut' ? views.selectedShort() : null;
      if (short?.pieces.length) return playPieces(short.pieces);
      el.video.play().catch(() => {});
    } else {
      stopPieces();
      el.video.pause();
    }
  }

  function stepFrames(n) {
    setShuttle(0);
    stopPieces();
    el.video.pause();
    const f = Math.max(0, curPf() + n);
    el.video.currentTime = (f + 0.1) / fps();
  }

  // ---- play what changed ----
  function changedItems() {
    return v1().filter(isChanged);
  }

  function startPlayChanged() {
    if (S.pc) return stopPlayChanged(false);
    const list = changedItems();
    if (!list.length) return say('Nothing new since you last watched.');
    leaveDraw();
    setShuttle(0);
    stopPieces();
    S.pc = { list, i: 0, rev: S.tl.rev };
    renderBoard();
    if (S.mode !== 'cut') {
      // from HD or an audition: the preview loads at the preroll of the first change and plays from there
      el.video.playbackRate = 1;
      backToCut(prerollOf(list[0]), { play: true });
      renderNow();
      return;
    }
    goChanged(0);
  }

  const prerollOf = (it) => Math.max(0, it.start_f - Math.round(fps() / 2));
  function goChanged(i) {
    const it = S.pc.list[i];
    S.pc.i = i;
    seekTf(prerollOf(it));
    el.video.playbackRate = 1;
    el.video.play().catch(() => {});
    renderNow();
  }

  async function stopPlayChanged(finished) {
    const pc = S.pc;
    if (!pc) return;
    S.pc = null;
    renderNow();
    renderBoard();
    if (!finished) return;
    el.video.pause();
    const r = await op('set-seen', { rev: pc.rev, actor: ACTOR });
    await reload();
    if (r) say('You are up to date.');
  }

  // ---- the frame loop ----
  let raf = 0;
  function loop() {
    raf = 0;
    tick();
    if (!el.video.paused && S.visible) raf = requestAnimationFrame(loop);
  }

  function tick() {
    if (!S.tl) return;
    const v = el.video;
    const tf = S.scrubTf ?? curTf();
    if (S.mode === 'cut') S.lastTf = tf;
    if (S.pc && S.mode === 'cut') {
      const it = S.pc.list[S.pc.i];
      if (it && tf >= it.start_f + it.dur_f - 1) {
        if (S.pc.i + 1 < S.pc.list.length) goChanged(S.pc.i + 1);
        else stopPlayChanged(true);
        return;
      }
    }
    const it = S.mode === 'hd' ? S.hd.item : itemAt(tf);
    if ((it?.id ?? null) !== S.currentId) {
      S.currentId = it?.id ?? null;
      strip.setCurrent(S.currentId, S.auxId);
      renderInspector();
    }
    strip.setPlayhead(tf, !v.paused && S.scrubTf == null);
    stepPieces(tf);
    if (S.dubUrl && !v.paused) syncDub();
    gfx.checkFrame();
    const sec = S.mode === 'cut' || S.scrubTf != null ? tf / fps() : v.currentTime;
    const label = S.mode === 'audition' ? `take ${S.audition.cand}` : it ? it.slot : '';
    el.tc.textContent = `${fmtTc(sec)}  ${label}`;
    el.play.textContent = v.paused ? (S.viewMode === 'shorts' && views.selectedShort()?.pieces.length && S.mode === 'cut' ? 'Play Short' : 'Play') : 'Pause';
    syncViewMarks();
  }

  el.video.addEventListener('play', () => {
    gfx.clearPoint();
    if (!raf) raf = requestAnimationFrame(loop);
  });
  for (const ev of ['pause', 'seeked', 'timeupdate', 'loadeddata']) el.video.addEventListener(ev, tick);
  el.video.addEventListener('ended', () => {
    stopPieces();
    if (S.mode === 'hd') leaveHd(true);
    else if (S.pc) stopPlayChanged(true);
    tick();
  });
  // a click on the picture points at a part of a paused graphic (or of any frame with Point on); the short wait
  // keeps double-click (HD) working: a double-click never points
  let clickTimer = 0;
  el.video.addEventListener('click', (ev) => {
    if (S.draw.on || !S.tl) return;
    if (!el.video.paused && !S.pointMode) return;
    const { clientX, clientY } = ev;
    const explicit = S.pointMode;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(async () => {
      if (!el.video.paused) {
        setShuttle(0);
        const paused = new Promise((r) => el.video.addEventListener('pause', r, { once: true }));
        el.video.pause();
        await paused;
        tick();
      }
      gfx.pointAt(clientX, clientY, { explicit });
    }, ev.pointerType === 'touch' || isPhone() ? 0 : 260);
  });
  el.video.addEventListener('dblclick', () => {
    clearTimeout(clickTimer);
    gfx.clearPoint();
    if (S.mode === 'hd') return leaveHd(false);
    if (S.mode === 'cut' && S.currentId) openHd(S.currentId);
  });
  el.video.addEventListener('error', () => {
    if (el.video.getAttribute('src')) say('The player could not load this file.', 'error');
  });

  // ---- drawing (0..10000 marks, drawn by host.renderMark) ----
  function videoBox() {
    const r = el.stage.getBoundingClientRect();
    const vw = el.video.videoWidth || 16;
    const vh = el.video.videoHeight || 9;
    const s = Math.min(r.width / vw, r.height / vh);
    return { left: (r.width - vw * s) / 2, top: (r.height - vh * s) / 2, width: vw * s, height: vh * s };
  }

  function placeCanvas() {
    const b = videoBox();
    Object.assign(el.canvas.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    el.canvas.width = Math.max(1, Math.round(b.width * dpr));
    el.canvas.height = Math.max(1, Math.round(b.height * dpr));
  }

  function paintMarks(list) {
    const ctx = el.canvas.getContext('2d');
    ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
    if (typeof renderMark !== 'function') return;
    for (const m of list) renderMark(ctx, m, 0, 0, el.canvas.width, el.canvas.height);
  }

  function redraw() {
    paintMarks(S.draw.active ? [...S.draw.marks, S.draw.active] : S.draw.marks);
  }

  /** Paused on the frame where a shot's marks were drawn: show them. */
  function syncViewMarks() {
    if (S.draw.on) return;
    const it = S.mode === 'cut' && el.video.paused ? itemById(S.currentId) : null;
    const rv = it ? S.tl.slots[it.slot]?.review : null;
    const show = Boolean(rv?.marks?.length && rv.marks_at_f != null && Math.abs(curTf() - rv.marks_at_f) <= 0);
    el.canvas.classList.toggle('is-view', show);
    el.canvas.hidden = !show;
    if (show && S.viewMarksFor !== `${it.slot}|${rv.marks_at_f}|${rv.marks.length}`) {
      S.viewMarksFor = `${it.slot}|${rv.marks_at_f}|${rv.marks.length}`;
      placeCanvas();
      paintMarks(rv.marks);
    }
    if (!show) S.viewMarksFor = '';
  }

  function enterDraw() {
    gfx.clearPoint();
    const it = itemById(S.currentId);
    if (!it || S.mode !== 'cut') return say('Go back to the cut to draw on a frame.');
    setShuttle(0);
    el.video.pause();
    stopPlayChanged(false);
    const rv = S.tl.slots[it.slot]?.review ?? {};
    S.draw.on = true;
    S.draw.slot = it.slot;
    S.draw.marks = structuredClone(rv.marks ?? []);
    S.draw.active = null;
    el.canvas.classList.remove('is-view');
    el.canvas.hidden = false;
    el.palette.hidden = false;
    el.draw.setAttribute('aria-pressed', 'true');
    placeCanvas();
    redraw();
  }

  function leaveDraw() {
    if (!S.draw.on) return;
    S.draw.on = false;
    S.draw.active = null;
    el.textIn.hidden = true;
    el.palette.hidden = true;
    el.canvas.hidden = true;
    el.draw.setAttribute('aria-pressed', 'false');
    syncViewMarks();
  }

  /**
   * Save the marks as `next`. They show at once; if the write is refused, the drawing goes back to what the
   * server has (the refusal is already reported).
   */
  let markSeq = 0;
  async function saveMarks(next) {
    const slot = S.draw.slot;
    const seq = ++markSeq;
    S.draw.marks = next;
    redraw();
    const r = await op('mark', { slot, marks: next, at_f: next.length ? curTf() : null });
    await reload();
    if (r) {
      say(next.length ? `Saved ${next.length} mark${next.length > 1 ? 's' : ''} on ${slot}.` : 'Marks cleared.');
      return;
    }
    if (seq === markSeq && S.draw.on && S.draw.slot === slot) {
      S.draw.marks = structuredClone(S.tl?.slots[slot]?.review?.marks ?? []);
      redraw();
    }
  }

  function normPt(ev) {
    const r = el.canvas.getBoundingClientRect();
    return [Math.round(clamp((ev.clientX - r.left) / (r.width || 1), 0, 1) * 10000), Math.round(clamp((ev.clientY - r.top) / (r.height || 1), 0, 1) * 10000)];
  }

  el.canvas.addEventListener('pointerdown', (ev) => {
    if (!S.draw.on) return;
    if (!el.textIn.hidden) commitText();
    const pt = normPt(ev);
    if (S.draw.tool === 'text') {
      const r = el.stage.getBoundingClientRect();
      S.draw.textPt = pt;
      el.textIn.style.left = `${clamp(ev.clientX - r.left, 8, Math.max(8, r.width - 170))}px`;
      el.textIn.style.top = `${clamp(ev.clientY - r.top, 8, Math.max(8, r.height - 40))}px`;
      el.textIn.value = '';
      el.textIn.hidden = false;
      el.textIn.focus();
      return;
    }
    el.canvas.setPointerCapture(ev.pointerId);
    const { tool, color, size } = S.draw;
    S.draw.active = tool === 'pen' ? { t: 'pen', c: color, w: size, p: [...pt] } : { t: tool, c: color, w: size, p: [...pt, ...pt] };
    redraw();
  });
  el.canvas.addEventListener('pointermove', (ev) => {
    const a = S.draw.active;
    if (!a) return;
    const pt = normPt(ev);
    if (a.t === 'pen') {
      const p = a.p;
      if (Math.hypot(pt[0] - p[p.length - 2], pt[1] - p[p.length - 1]) >= 30) p.push(...pt);
    } else {
      a.p[2] = pt[0];
      a.p[3] = pt[1];
    }
    redraw();
  });
  const finishStroke = async () => {
    const m = S.draw.active;
    if (!m) return;
    S.draw.active = null;
    const p = m.p;
    const ok = m.t === 'pen' ? p.length >= 2 : Math.hypot(p[2] - p[0], p[3] - p[1]) >= 60;
    if (ok) await saveMarks([...S.draw.marks, m]);
    else redraw();
  };
  el.canvas.addEventListener('pointerup', finishStroke);
  el.canvas.addEventListener('pointercancel', finishStroke);

  async function commitText() {
    if (el.textIn.hidden) return;
    const text = el.textIn.value.trim();
    el.textIn.hidden = true;
    if (!text) return;
    await saveMarks([...S.draw.marks, { t: 'text', c: S.draw.color, w: S.draw.size, p: S.draw.textPt ?? [5000, 5000], s: text.slice(0, 80) }]);
  }
  el.textIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      commitText();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      el.textIn.hidden = true;
    }
  });

  el.palette.addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    const group = (sel, attr) => {
      for (const x of el.palette.querySelectorAll(sel)) x.setAttribute('aria-pressed', String(x === b));
      return b.dataset[attr];
    };
    if (b.dataset.tool) S.draw.tool = group('[data-tool]', 'tool');
    else if (b.dataset.color) S.draw.color = group('[data-color]', 'color');
    else if (b.dataset.size) S.draw.size = Number(group('[data-size]', 'size'));
    else if (b.dataset.mark === 'undo') {
      if (!S.draw.marks.length) return;
      await saveMarks(S.draw.marks.slice(0, -1));
    } else if (b.dataset.mark === 'clear') {
      if (!S.draw.marks.length) return;
      await saveMarks([]);
    } else if (b.dataset.mark === 'done') leaveDraw();
  });

  new ResizeObserver(() => {
    if (el.canvas.hidden) return;
    placeCanvas();
    if (S.draw.on) redraw();
    else syncViewMarks();
  }).observe(el.stage);
  new ResizeObserver(() => gfx.layout()).observe(el.stage);

  // ---- work lists: seek and select ----
  /** Seek to a timeline frame and make the shot there the selected one (also with no preview loaded). */
  async function goTo(tf) {
    if (tf == null || !S.tl) return;
    if (S.pc) stopPlayChanged(false);
    leaveDraw();
    setShuttle(0);
    stopPieces();
    el.video.pause();
    if (S.mode !== 'cut') await backToCut(tf);
    else seekTf(tf);
    const it = itemAt(clamp(tf, 0, totalF() - 1));
    if (it && it.id !== S.currentId) {
      S.currentId = it.id;
      S.lastTf = tf;
      strip.setCurrent(S.currentId, S.auxId);
      renderInspector();
    }
    if (it) strip.reveal(it.id);
  }

  async function openRedo(e) {
    await goTo(e.at_f);
    if (e.status !== 'take_ready') return;
    const box = e.target === 'vo_line' ? el.voTakes : el.takes;
    const newest = (e.new_candidates ?? []).at(-1);
    const btn = newest && box.querySelector(`.cut-pill[data-cand="${CSS.escape(newest)}"][data-target="${CSS.escape(e.id)}"]`);
    box.closest('.side-section')?.scrollIntoView({ block: 'nearest' });
    if (btn) {
      btn.focus({ preventScroll: true });
      say(`New take ${newest} for ${e.id}. Click it to see it in place.`);
    }
  }

  async function markSeen() {
    if (!S.tl) return;
    stopPlayChanged(false);
    const r = await op('set-seen', { rev: S.tl.rev, actor: ACTOR });
    await reload();
    if (r) say('Marked as seen.');
  }

  // ---- rendering ----
  // While the editor drags on the strip (trim, move, volume point) it keeps the snapshot the drag started on; a new
  // timeline that arrives meanwhile is drawn right after the drag ends (strip onDragEnd).
  let stripPending = false;
  function renderStrip() {
    if (!S.tl) return;
    if (strip.isDragging()) {
      stripPending = true;
      return;
    }
    stripPending = false;
    strip.render({ tl: S.tl, thumbs: thumbMap(), changed: S.changed, currentId: S.currentId, auxId: S.auxId, total_f: totalF() });
    if (S.laneId) {
      const lane = laneModel();
      if (!lane) S.laneId = null;
      strip.setLane(lane);
    }
  }

  function renderAll() {
    renderBoard();
    renderChip();
    renderStrip();
    views.refresh();
    applyFilter();
    S.currentId = null; // force the inspector to refresh on the next tick
    tick();
    if (!S.currentId) renderInspector();
    renderNow();
  }

  function thumbMap() {
    const map = new Map();
    for (const it of mItems()) if (it.thumb) map.set(it.id, mediaUrl(it.thumb));
    return map;
  }

  function slotOf(it) {
    return it ? S.tl.slots[it.slot] ?? null : null;
  }

  const TESTS = {
    review: (it) => {
      const s = slotOf(it);
      return Boolean(s) && !s.review?.verdict && !s.locked;
    },
    flagged: (it) => (S.queueIds ? S.queueIds.has(it.id) : FLAG.has(slotOf(it)?.review?.verdict)),
    takes: (it) => {
      const s = slotOf(it);
      const vo = S.tl.vo_lines[it.vo_line];
      return Boolean(s) && !s.locked && (Object.keys(s.candidates ?? {}).length > 1 || Object.keys(vo?.candidates ?? {}).length > 1);
    },
    approved: (it) => slotOf(it)?.review?.verdict === 'approve',
    changed: (it) => isChanged(it),
  };

  function renderBoard() {
    const items = v1();
    for (const b of panel.querySelectorAll('.cut-count')) {
      const k = b.dataset.filter;
      const n = !S.tl ? 0 : k === 'flagged' && S.queueCount != null ? S.queueCount : items.filter(TESTS[k]).length; // = the To redo list
      b.querySelector('b').textContent = String(n);
      b.setAttribute('aria-pressed', String(S.filter === k));
    }
    const pcBtn = $('#cut-play-changed');
    const n = S.tl ? changedItems().length : 0;
    pcBtn.textContent = S.pc ? 'Stop' : 'Play what changed';
    pcBtn.disabled = !S.pc && n === 0;
    pcBtn.title = n ? `Plays the ${n} changed shot${n > 1 ? 's' : ''} back to back` : 'Nothing new since you last watched';
  }

  function applyFilter() {
    const test = S.filter ? TESTS[S.filter] : null;
    strip.setFilter(test ? (id) => test(itemById(id) ?? {}) : null);
  }

  function renderChip() {
    const chip = el.chip;
    const text = chip.querySelector('.cut-chip-text');
    const btn = chip.querySelector('button');
    const b = S.build;
    let t = '';
    let state = '';
    let showBtn = false;
    if (b?.state === 'building') {
      state = 'building';
      t = b.total ? `Updating preview ${b.done} of ${b.total}` : 'Updating preview...';
    } else if (b?.state === 'error') {
      state = 'error';
      t = 'Preview update failed';
      chip.title = b.message ?? '';
      showBtn = true;
    } else if (S.preview?.built && S.preview.stale) {
      state = 'stale';
      t = 'Preview is out of date';
      showBtn = true;
    }
    chip.hidden = !t;
    chip.dataset.state = state;
    text.textContent = t;
    btn.hidden = !showBtn;
    btn.textContent = state === 'error' ? 'Try again' : 'Update now';
  }

  function renderNow() {
    keepFocus(el.now, renderNowNow);
  }
  function renderNowNow() {
    const box = el.now;
    const text = box.querySelector('.cut-now-text');
    const actions = box.querySelector('.cut-now-actions');
    box.dataset.mode = S.pc ? 'changed' : S.mode;
    strip.setEditMode(S.mode === 'cut');
    if (S.mode === 'audition' && S.audition) {
      const a = S.audition;
      text.textContent = `Auditioning ${a.kind === 'vo' ? 'voice ' : ''}take ${a.cand} (${fmtDelta((a.delta_f ?? 0) / fps())})`;
      const locked = a.kind === 'vo' ? S.tl.vo_lines[a.id]?.locked : S.tl.slots[a.id]?.locked;
      actions.innerHTML = `${locked ? '<span class="cut-locked-note">Locked</span>' : '<button type="button" class="btn-primary" data-now="pick">Pick this take</button>'}<button type="button" class="btn-ghost" data-now="back">Back to cut</button>`;
    } else if (S.mode === 'hd' && S.hd) {
      text.textContent = `${S.hd.item.slot} in full size`;
      actions.innerHTML = '<button type="button" class="btn-ghost" data-now="back-hd">Back to cut [Esc]</button>';
    } else if (S.pc) {
      text.textContent = `Playing what changed: ${S.pc.i + 1} of ${S.pc.list.length}`;
      actions.innerHTML = '<button type="button" class="btn-ghost" data-now="stop-pc">Stop</button>';
    } else {
      const ep = S.tl ? `${S.tl.title || S.tl.episode_id}` : '';
      text.textContent = ep ? `${ep}, ${fmtTc(totalF() / fps())}` : '';
      actions.innerHTML = '';
    }
  }

  function pill(id, cand, active, kind, target) {
    const dur = cand?.dur_f ? ` ${(cand.dur_f / fps()).toFixed(1)}s` : '';
    const label = `${id}${cand?.kind ? ' ' + cand.kind : ''}`;
    const auditioning = S.mode === 'audition' && S.audition?.cand === id && S.audition?.id === target;
    const fresh = !active && Boolean(S.newTakes.get(target)?.has(id));
    return `<button type="button" class="take-pill cut-pill${auditioning ? ' is-audition' : ''}${fresh ? ' is-new' : ''}" data-kind="${kind}" data-target="${esc(target)}" data-cand="${esc(id)}"
      aria-pressed="${active}" title="${esc(cand?.file ?? '')}${active ? ' (in the cut)' : ' (click to hear it in place)'}">${esc(label)}<span class="cut-pill-dur">${esc(dur)}</span>${fresh ? '<span class="cut-pill-new">New</span>' : ''}</button>`;
  }

  /** The side panel; a control that had keyboard focus gets it back after the rebuild (by its data id). */
  function renderInspector() {
    keepFocus(panel.querySelector('.cut-side'), renderInspectorNow);
  }
  function renderInspectorNow() {
    const it = itemById(S.currentId);
    const slot = slotOf(it);
    const empty = !it || !slot;
    panel.querySelector('.cut-side').classList.toggle('is-empty', empty);
    if (empty) {
      el.shot.textContent = S.tl ? 'No shot here' : 'No shot';
      el.shotState.textContent = '';
      el.shotMeta.textContent = S.tl ? 'Play, or click a picture on the timeline.' : '';
      el.takes.innerHTML = '';
      el.voWrap.hidden = true;
      el.comments.innerHTML = '';
      el.marksInfo.textContent = '';
      syncVerdictButtons(null);
      renderEditTools(null);
      gfx.sync();
      return;
    }
    const active = slot.candidates?.[slot.active];
    const file = (active?.file ?? '').split('/').pop();
    el.shot.textContent = it.slot;
    const verdict = slot.review?.verdict ?? '';
    el.shotState.textContent = slot.locked ? 'Approved, locked' : verdict ? VERDICT_LABEL[verdict] ?? verdict : '';
    el.shotState.dataset.verdict = verdict;
    el.shotMeta.innerHTML = [slot.medium, `${(it.dur_f / fps()).toFixed(2)} s`, it.speed && it.speed !== 1 ? `x${it.speed}` : '', file]
      .filter(Boolean)
      .map((s) => `<span>${esc(s)}</span>`)
      .join(' · ');

    el.takes.innerHTML = Object.entries(slot.candidates ?? {})
      .map(([id, c]) => pill(id, c, id === slot.active, 'slot', it.slot))
      .join('');
    const vo = it.vo_line ? S.tl.vo_lines[it.vo_line] : null;
    const voC = Object.entries(vo?.candidates ?? {});
    el.voWrap.hidden = voC.length < 1;
    el.voTakes.innerHTML = voC.map(([id, c]) => pill(id, c, id === vo.active, 'vo', it.vo_line)).join('');

    syncVerdictButtons(slot);
    if (S.noteFor !== it.slot) {
      if (S.noteFor) saveNote(); // reads the old slot and text before it awaits
      el.note.value = slot.review?.note ?? '';
      S.noteFor = it.slot;
    } else if (document.activeElement !== el.note) el.note.value = slot.review?.note ?? '';
    el.comments.innerHTML = (slot.comments ?? [])
      .map((c, i) => {
        const on = c.hit ? `<span class="cut-c-on">on: ${esc(c.hit.label ?? c.hit.id)}</span> ` : '';
        const time = c.at_f == null ? '--' : fmtTc(c.at_f / fps());
        const act = c.hit && c.at_f != null ? `data-hitc="${i}" title="Show the part this comment is about"` : `data-seek="${c.at_f ?? ''}"`;
        return `<li><button type="button" class="btn-ghost-sm tabular" ${act} ${c.at_f == null ? 'disabled' : ''}>${time}</button><span>${on}<strong>${esc(c.actor)}</strong> ${esc(c.text)}</span></li>`;
      })
      .join('');
    const marks = slot.review?.marks ?? [];
    el.marksInfo.innerHTML = marks.length
      ? `${marks.length} mark${marks.length > 1 ? 's' : ''} drawn${slot.review.marks_at_f != null ? ` <button type="button" class="btn-ghost-sm tabular" data-seek="${slot.review.marks_at_f}">at ${fmtTc(slot.review.marks_at_f / fps())}</button>` : ''}`
      : '';
    renderEditTools(it);
    gfx.sync();
  }

  function syncVerdictButtons(slot) {
    const verdict = slot?.review?.verdict ?? '';
    for (const b of el.verdicts.querySelectorAll('.v-btn')) {
      b.classList.toggle('active', b.dataset.verdict === verdict);
      b.setAttribute('aria-pressed', String(b.dataset.verdict === verdict));
      b.disabled = !slot || Boolean(slot.locked && b.dataset.verdict !== 'approve');
    }
    el.unlock.hidden = !slot?.locked;
    const tags = new Set(slot?.review?.tags ?? []);
    for (const b of el.tags.querySelectorAll('.tag-chip')) {
      b.setAttribute('aria-pressed', String(tags.has(b.dataset.tag)));
      b.disabled = !slot;
    }
    el.note.disabled = !slot;
    el.comment.disabled = !slot;
  }

  /** Locked shot or locked voice line: no picture or timing edits. */
  const isLockedItem = (it) => Boolean(it && (S.tl.slots[it.slot]?.locked || S.tl.vo_lines[it.vo_line]?.locked));

  function renderEditTools(it) {
    const staleHere = Boolean(it && isStale() && (S.preview?.stale_items ?? []).includes(it.id));
    const locked = isLockedItem(it);
    let hint = '';
    if (!it) hint = '';
    else if (locked) hint = LOCKED_TEXT;
    else if (S.writing) hint = BUSY_TEXT;
    else if (S.mode !== 'cut') hint = 'Go back to the cut to trim here. Moving still works.';
    else if (staleHere) hint = 'Trim here waits for the preview to catch up. Dragging the edges and Move work now.';
    // "Trim here" depends on the exact frame in the player, so it also waits for the preview and the cut view
    const trimOff = !it || locked || S.writing || S.mode !== 'cut' || staleHere;
    for (const b of panel.querySelectorAll('[data-trim]')) b.disabled = trimOff;
    const items = v1();
    const idx = it ? items.findIndex((i) => i.id === it.id) : -1;
    for (const b of panel.querySelectorAll('[data-move]')) {
      const dir = Number(b.dataset.move);
      b.disabled = !it || locked || S.writing || idx < 0 || (dir < 0 ? idx === 0 : idx === items.length - 1);
    }
    el.editHint.textContent = hint;
    const aux = S.auxId ? findAux(S.auxId) : null;
    el.nudge.hidden = !aux;
    renderSlip(it);
    const sound = Boolean(it?.audio && typeof it.audio === 'object' && it.audio.enabled !== false);
    el.volRow.hidden = !sound;
    const vb = el.volRow.querySelector('[data-vol]');
    vb.setAttribute('aria-pressed', String(Boolean(it) && S.laneId === it.id));
    vb.textContent = it && S.laneId === it.id ? 'Hide clip sound volume' : 'Clip sound volume';
    views.onCurrent();
    if (aux) el.nudgeLabel.textContent = `Move ${aux.track.kind === 'captions' ? 'caption' : 'graphic'} ${aux.item.slot ?? aux.item.line ?? aux.item.id}`;
  }

  function findAux(id) {
    for (const t of S.tl?.tracks ?? []) {
      if (t.kind !== 'gfx' && t.kind !== 'captions') continue;
      const item = t.items.find((i) => i.id === id);
      if (item) return { track: t, item };
    }
    return null;
  }

  // ---- actions ----
  async function setVerdict(v) {
    const it = itemById(S.currentId);
    const slot = slotOf(it);
    if (!slot) return;
    const cur = slot.review?.verdict ?? '';
    if (v === 'approve') {
      if (slot.locked) return say(cur === 'approve' ? `${it.slot} is already approved. Unlock it to change it.` : ERR_TEXT.E_LOCKED);
      if (S.noteFor === it.slot) await saveNote(); // a note typed just before Approve is kept (its own undo step)
      return ops([['approve', { slot: it.slot }]], `Approved and locked ${it.slot}.`);
    }
    if (slot.locked) return say(ERR_TEXT.E_LOCKED);
    const next = cur === v ? '' : v;
    await ops([['set-verdict', { slot: it.slot, verdict: next, note: el.note.value }]], next ? `${it.slot}: ${VERDICT_LABEL[next]}.` : `${it.slot}: verdict cleared.`);
  }

  async function unlock() {
    const it = itemById(S.currentId);
    if (!it) return;
    await ops([['unlock', { slot: it.slot }]], `${it.slot} is unlocked.`);
  }

  async function toggleTag(tag) {
    const it = itemById(S.currentId);
    const slot = slotOf(it);
    if (!slot) return;
    const tags = new Set(slot.review?.tags ?? []);
    if (tags.has(tag)) tags.delete(tag);
    else tags.add(tag);
    await ops([['set-verdict', { slot: it.slot, verdict: slot.review?.verdict ?? '', tags: [...tags] }]]);
  }

  let noteTimer = null;
  function saveNoteSoon() {
    clearTimeout(noteTimer);
    noteTimer = setTimeout(saveNote, 900);
  }
  /**
   * Save the note box to the shot it was typed for. Reads the episode, shot and text before it waits, so a note
   * flushed while switching episodes or shots still lands where it was typed.
   */
  async function saveNote() {
    clearTimeout(noteTimer);
    const root = S.root;
    const slotId = S.noteFor;
    const slot = S.tl?.slots[slotId];
    const text = el.note.value;
    if (!slot || (slot.review?.note ?? '') === text) return;
    const r = await op('set-verdict', { slot: slotId, verdict: slot.review?.verdict ?? '', note: text }, { root, rev: S.tl.rev });
    if (root !== S.root) {
      if (r) say(`Note saved on ${slotId} in the episode you left.`);
      return;
    }
    await reload();
    if (r) say('Note saved.');
  }
  /** Switching episodes: a note still waiting for its save delay goes to the episode it was typed in. */
  function flushNote() {
    clearTimeout(noteTimer);
    if (S.noteFor && S.tl) saveNote().catch((e) => say(`Could not save the note: ${problem(e)}`, 'error'));
  }

  async function addComment(text) {
    const it = itemById(S.currentId);
    const clean = text.trim();
    if (!it || !clean) return;
    const btn = el.commentForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const r = await op('comment', { slot: it.slot, text: clean, at_f: curTf() });
      // the typed words stay in the box until the server has them (a refused write keeps them for a retry)
      if (r && el.comment.value.trim() === clean) el.comment.value = '';
      await reload();
      if (r) say('Comment added.');
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * One timeline edit from the strip or the Small edits buttons: one op, so one Undo step. One at a time: while it
   * is on its way the handles are hidden and the next drag waits. The strip redraws from the reloaded timeline at
   * once; the player keeps showing the same shot (the preview maps by item id) until the new preview arrives.
   */
  const DRAG_CONFLICT = 'An agent changed the cut while you were dragging. Nothing was changed; try again.';
  /** ctx: see op(). A strip drag passes {baseRev} = the rev its snapshot had when the drag started. */
  async function edit(name, args, doneText, ctx = null) {
    if (S.writing) {
      say(BUSY_TEXT);
      return null;
    }
    S.writing = true;
    let done;
    S.writePromise = new Promise((r) => (done = r));
    strip.setBusy(true);
    renderEditTools(itemById(S.currentId));
    try {
      const r = await op(name, args, ctx);
      await reload();
      if (r && S.tl && S.tl.rev < r.rev) await reload(); // a reload that started before the write returned old data
      if (r && doneText) say(doneText);
      return r;
    } finally {
      S.writing = false;
      done();
      strip.setBusy(false);
      renderEditTools(itemById(S.currentId));
    }
  }

  /** Like edit(), but waits for a write on its way instead of refusing (the Shorts / Dub panel: a note saved on blur, then a button). */
  async function editWhenFree(name, args, doneText) {
    while (S.writing) await S.writePromise;
    return edit(name, args, doneText);
  }

  async function moveBy(dir) {
    const it = itemById(S.currentId);
    if (!it) return;
    if (isLockedItem(it)) return say(LOCKED_TEXT);
    const items = v1();
    const idx = items.findIndex((i) => i.id === it.id);
    if (idx < 0 || (dir < 0 && idx === 0) || (dir > 0 && idx === items.length - 1)) return;
    const before = dir < 0 ? items[idx - 1].id : items[idx + 2]?.id ?? null;
    const r = await edit('reorder', { id: it.id, before }, `Moved ${it.slot} ${dir < 0 ? 'earlier' : 'later'}. The preview is updating.`);
    if (r) strip.reveal(it.id);
  }

  const dragCtx = (baseRev) => (Number.isInteger(baseRev) ? { baseRev, conflictText: DRAG_CONFLICT } : null);

  async function reorderTo(id, before, baseRev) {
    const it = itemById(id);
    if (!it) return renderStrip();
    const where = before ? `before ${itemById(before)?.slot ?? before}` : 'to the end';
    const r = await edit('reorder', { id, before }, `Moved ${it.slot} ${where}. The preview is updating.`, dragCtx(baseRev));
    if (r) strip.reveal(id);
    else renderStrip(); // refused or busy: the lifted picture goes back to where it is
  }

  async function trimDrag(id, args) {
    const it = itemById(id);
    if (!it) return renderStrip();
    const which = args.edge === 'in' ? 'start' : 'end';
    // hold_f as the drag measured it, against the snapshot it started on (the server checks base_rev)
    const hold = args.hold_f !== undefined && args.hold_f !== (args.hold0_f ?? it.hold_f ?? 0) ? { hold_f: args.hold_f } : {};
    const r = await edit('trim', { id, in_f: args.in_f, out_f: args.out_f, ...hold }, `Changed the ${which} of ${it.slot}. The preview is updating.`, dragCtx(args.base_rev));
    if (!r) renderStrip();
    const waiting = (r?.vo_moved ?? []).filter((m) => m.by_f > 0 && m.late_f > 0);
    if (waiting.length) {
      const [first, ...rest] = waiting;
      const later = (m) => `${(m.late_f / fps()).toFixed(1)} s later`;
      say(`Narration ${first.line} now starts ${later(first)}${rest.map((m) => `, ${m.line} ${later(m)}`).join('')}.`);
    }
  }

  /** The narration floor for a trim drag (GET /api/cut/trim-range); null when it cannot be read. */
  async function trimRangeFor(id) {
    if (!S.root) return null;
    try {
      return await api(`/api/cut/trim-range?root=${encodeURIComponent(S.root)}&id=${encodeURIComponent(id)}`);
    } catch {
      return null;
    }
  }

  // ---- scrubbing (playhead knob, ruler, trim-edge preview): seek only when the last seek finished ----
  const scrub = { want: null, busy: false, ending: false, resume: false, timer: 0 };
  function scrubSeek(tf) {
    S.scrubTf = tf;
    scrub.want = tf;
    if (!scrub.busy) issueSeek();
    tick();
  }
  function issueSeek() {
    const tf = scrub.want;
    scrub.want = null;
    if (tf == null || S.mode !== 'cut' || !el.video.getAttribute('src')) return finishScrub();
    scrub.busy = true;
    clearTimeout(scrub.timer);
    scrub.timer = setTimeout(onSeeked, 1500); // a seek that never reports back must not block the next one
    el.video.currentTime = (timelineToPreview(clamp(tf, 0, totalF() - 1)) + 0.1) / fps();
  }
  function onSeeked() {
    if (!scrub.busy) return;
    clearTimeout(scrub.timer);
    scrub.busy = false;
    if (scrub.want != null) issueSeek();
    else finishScrub();
  }
  /** The drag is over and the last seek landed: hand the playhead back to the video. */
  function finishScrub() {
    if (!scrub.ending || scrub.busy) return;
    scrub.ending = false;
    S.scrubTf = null;
    if (scrub.resume) el.video.play().catch(() => {});
    scrub.resume = false;
    tick();
  }
  el.video.addEventListener('seeked', onSeeked);
  /** Forget a scrub in progress (episode switch): the playhead belongs to the video again. */
  function resetScrub() {
    clearTimeout(scrub.timer);
    Object.assign(scrub, { want: null, busy: false, ending: false, resume: false, timer: 0 });
    S.scrubTf = null;
  }

  function beginScrub(resume) {
    if (S.pc) stopPlayChanged(false);
    stopPieces();
    leaveDraw();
    const playing = !el.video.paused;
    setShuttle(0);
    el.video.pause();
    scrub.resume = resume && playing;
    scrub.ending = false;
    S.scrubTf = S.lastTf ?? curTf();
  }
  function endScrub(tf) {
    scrub.ending = true;
    if (S.mode !== 'cut') {
      S.scrubTf = null;
      scrub.ending = false;
      const go = tf;
      return backToCut(go, { play: scrub.resume });
    }
    if (tf != null) scrubSeek(tf);
    else finishScrub();
  }

  async function trimHere(which) {
    const it = itemById(S.currentId);
    if (!it || S.mode !== 'cut' || S.writing) return;
    setShuttle(0);
    el.video.pause();
    const off = curTf() - it.start_f;
    const src = it.src_in_f + Math.round(off * (it.speed || 1));
    const moving = Math.round((it.src_out_f - it.src_in_f) / (it.speed || 1)); // timeline frames before the frozen frames
    if (which === 'out' && (it.hold_f || 0) > 0 && off >= moving) {
      // the playhead is on a frozen frame: end the shot here by shortening the hold only
      await edit('trim', { id: it.id, hold_f: off - moving }, `Trimmed the end of ${it.slot}. The preview is updating.`);
      return;
    }
    if (src >= it.src_out_f) return say('That point is on a held frame. Trim end a little earlier.');
    if (which === 'in') {
      if (src <= it.src_in_f) return say('Already starts here.');
      if (it.src_out_f - src < 2) return say('That would leave almost nothing of the shot.');
      await edit('trim', { id: it.id, in_f: src, out_f: it.src_out_f }, `Trimmed the start of ${it.slot}. The preview is updating.`);
      seekTf(it.start_f);
    } else {
      if (src - it.src_in_f < 2) return say('That would leave almost nothing of the shot.');
      // ending inside the moving picture cuts the frozen frames after it too
      await edit('trim', { id: it.id, in_f: it.src_in_f, out_f: src, ...((it.hold_f || 0) > 0 ? { hold_f: 0 } : {}) }, `Trimmed the end of ${it.slot}. The preview is updating.`);
    }
  }

  async function nudge(delta) {
    const aux = S.auxId ? findAux(S.auxId) : null;
    if (!aux) return;
    const start = Math.max(0, aux.item.start_f + delta);
    await ops([['move', { id: aux.item.id, start_f: start }]], `Moved ${delta > 0 ? 'later' : 'earlier'} by ${Math.abs(delta)} frame${Math.abs(delta) > 1 ? 's' : ''}.`);
  }

  // ---- live updates (own EventSource while the tab is visible: the host's connection is private) ----
  function openEvents() {
    if (S.es) return;
    const es = new EventSource(apiUrl('/api/events'));
    S.es = es;
    es.addEventListener('cut:updated', (ev) => {
      let d;
      try {
        d = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (d.root !== S.root) return;
      work.refresh();
      const mine = d.actor === ACTOR && !d.external;
      if (!mine) {
        const who = d.actor || 'Someone';
        const what = (d.ids ?? []).filter((x) => x !== 'markers').slice(0, 3).join(', ');
        say(`${who[0].toUpperCase()}${who.slice(1)} changed ${what || 'the cut'}${d.op ? ` (${d.op})` : ''}.`);
        reload()
          .then(() => strip.flash(d.ids ?? []))
          .catch(() => {});
      } else if (!S.tl || d.rev > S.tl.rev) scheduleReload();
    });
    es.addEventListener('cut:view', (ev) => {
      let d;
      try {
        d = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (d.root === S.root) views.onViewEvent(d);
    });
    es.addEventListener('cut:preview', (ev) => {
      let d;
      try {
        d = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (d.root !== S.root) return;
      S.build = d.state === 'ready' ? null : d;
      renderChip();
      if (d.state === 'ready') reload();
    });
    // EventSource reconnects by itself, but events sent while it was down (a daemon restart) are gone: read again
    let lost = false;
    es.onerror = () => {
      lost = true;
    };
    es.onopen = () => {
      if (!lost || S.es !== es) return;
      lost = false;
      catchUp();
    };
  }
  function closeEvents() {
    S.es?.close();
    S.es = null;
  }
  /** Read everything again: the timeline, the work lists, the Shorts / Dub panel. */
  function catchUp() {
    if (!S.root) return;
    reload();
    views.refresh();
  }

  /** Leaving the Director tab: nothing of it keeps playing, polling or listening. */
  function suspend() {
    flushNote();
    setShuttle(0);
    stopPieces();
    stopPlayChanged(false);
    leaveDraw();
    for (const m of panel.querySelectorAll('video, audio')) m.pause();
    gfx.clearPoint();
    versions.close();
    clearTimeout(reloadTimer);
    cancelAnimationFrame(raf);
    raf = 0;
    closeEvents();
  }

  // ---- graphics (P3): the Graphic group in the shot panel and click-to-point ----
  /** The take on screen for the selected shot: the one being auditioned, else the one in the cut. */
  function shownTake() {
    if (!S.tl) return null;
    if (S.mode === 'audition' && S.audition?.kind === 'slot') return { slot: S.audition.id, cand: S.audition.cand };
    const it = itemById(S.currentId);
    const slot = slotOf(it);
    return slot ? { slot: it.slot, cand: slot.active, item: it } : null;
  }
  /** The paused frame of a graphic in the player, as a timeline frame and the take that draws it. */
  function pointTarget() {
    if (!S.tl || !el.video.paused || S.draw.on || S.scrubTf != null || !el.video.getAttribute('src')) return null;
    if (S.mode === 'audition') {
      const a = S.audition;
      if (!a || a.kind !== 'slot') return null;
      const pf = curPf();
      if (pf < (a.lead_f ?? 0) || pf >= (a.lead_f ?? 0) + (a.dur_f ?? 0)) return null; // on a neighbour shot
      const at = itemAt(S.resume?.tf ?? -1);
      const item = at?.slot === a.id ? at : v1().find((i) => i.slot === a.id);
      if (!item) return null;
      return { slot: a.id, cand: a.cand, at_f: item.start_f + clamp(pf - (a.lead_f ?? 0), 0, item.dur_f - 1), item };
    }
    const tf = curTf();
    const item = S.mode === 'hd' ? S.hd?.item : itemAt(tf);
    const slot = slotOf(item);
    if (!slot || !gfx.isGraphic(item.slot)) return null;
    return { slot: item.slot, cand: slot.active, at_f: tf, item };
  }
  const gfx = createGfx({
    box: el.gfx,
    stage: el.stage,
    overlayRoot: panel.querySelector('.cut-dir'),
    api,
    root: () => S.root,
    tl: () => S.tl,
    fps,
    say,
    isPhone,
    shown: shownTake,
    pointTarget,
    videoRect: videoBox,
    reload: () => reload(),
    audition: (slot, cand) => audition('slot', slot, cand),
    async comment(args) {
      const r = await op('comment', args);
      await reload();
      return Boolean(r);
    },
    goTo: (tf) => goTo(tf),
    pause() {
      setShuttle(0);
      el.video.pause();
    },
    afterClose: () => (S.pointMode ? el.point : el.play).focus({ preventScroll: true }),
  });

  // ---- P4: Full cut | Shorts | Dub, volume lanes, slip, Short piece play, dub audition ----
  const problem = (e) => ERR_TEXT[e?.code] ?? e?.message ?? String(e);

  function setViewMode(mode) {
    if (!VIEW_MODES.some(([k]) => k === mode)) mode = 'cut';
    S.viewMode = mode;
    localStorage.setItem(LS_VIEW, mode);
    for (const b of panel.querySelectorAll('[data-vmode]')) b.setAttribute('aria-pressed', String(b.dataset.vmode === mode));
    panel.querySelector('.cut-dir').dataset.view = mode;
    if (mode !== 'shorts') stopPieces();
    views.setMode(mode);
    tick();
  }

  /** The item a volume lane is for, as {track, item}, or null. */
  function laneItem(id) {
    for (const t of S.tl?.tracks ?? []) {
      const item = t.items.find((i) => i.id === id);
      if (!item) continue;
      if (t.id === 'V1') return item.audio && typeof item.audio === 'object' ? { track: t, item } : null;
      if (t.kind === 'audio' && (t.role === 'dialogue' || t.role === 'music')) return { track: t, item };
    }
    return null;
  }

  function laneModel() {
    const found = S.laneId ? laneItem(S.laneId) : null;
    if (!found) return null;
    const { track, item } = found;
    const owner = track.id === 'V1' ? item.audio : item;
    const label = track.id === 'V1' ? `clip sound of ${item.slot}` : track.role === 'music' ? `music bed ${(item.file ?? item.id).split('/').pop()}` : `voice line ${item.line ?? item.id}`;
    const locked = Boolean(S.tl.slots[item.slot]?.locked || S.tl.vo_lines[item.vo_line ?? item.line]?.locked);
    return { id: item.id, label, start_f: item.start_f, dur_f: item.dur_f, points: (owner.gain_pts ?? []).map(([f, db]) => [f, db]), locked };
  }

  function showLane(id) {
    S.laneId = id;
    const lane = laneModel();
    if (!lane) {
      S.laneId = null;
      strip.setLane(null);
      return;
    }
    strip.setLane(lane);
    if (id) say(`Volume of the ${lane.label}: click the lane to add a point, drag a point to move it, double-click a point to remove it.`);
  }

  async function laneCommit(id, points, baseRev) {
    const lane = laneModel();
    const r = await edit('set-gain-points', { id, points }, points.length ? `Volume shape of the ${lane?.label ?? id} saved.` : `Volume shape of the ${lane?.label ?? id} removed.`, dragCtx(baseRev));
    if (!r) strip.setLane(laneModel()); // refused: show the shape as it is
  }

  // Short piece play: Play in Shorts mode plays only the selected Short's pieces from the main preview
  function playPieces(pieces) {
    if (!pieces?.length || !S.tl) return;
    if (S.pc) stopPlayChanged(false);
    leaveDraw();
    const tf = curTf();
    let i = pieces.findIndex((p) => tf >= p.start_f && tf < p.end_f - 1);
    const from = i >= 0 ? tf : pieces[0].start_f;
    if (i < 0) i = 0;
    setShuttle(0);
    el.video.playbackRate = 1;
    // backToCut clears any piece play, so S.pp is set after it
    if (S.mode !== 'cut') backToCut(from, { play: true });
    else {
      stopPieces();
      seekTf(from);
      el.video.play().catch(() => {});
    }
    S.pp = { pieces: pieces.map((p) => ({ start_f: p.start_f, end_f: p.end_f })), i, jumping: false, timer: 0 };
    say(`Playing Short pieces: ${pieces.length} piece${pieces.length > 1 ? 's' : ''}.`);
  }
  /** Any manual navigation or mode change ends a Short's piece play. */
  function stopPieces() {
    if (S.pp) clearTimeout(S.pp.timer);
    S.pp = null;
  }
  function stepPieces(tf) {
    const pp = S.pp;
    if (!pp || S.mode !== 'cut' || el.video.paused || pp.jumping) return;
    const cur = pp.pieces[pp.i];
    if (tf < cur.end_f - 1) return;
    if (pp.i + 1 >= pp.pieces.length) {
      stopPieces();
      el.video.pause();
      seekTf(cur.end_f - 1);
      return;
    }
    pp.i += 1;
    const to = pp.pieces[pp.i].start_f;
    if (Math.abs(to - tf) <= 1) return; // the next piece starts right here: no seek (it might never report back)
    pp.jumping = true;
    // a seek that never reports back must not wedge the play: give up waiting after 1.5 s
    const release = () => {
      clearTimeout(pp.timer);
      pp.jumping = false;
    };
    el.video.addEventListener('seeked', release, { once: true });
    pp.timer = setTimeout(release, 1500);
    seekTf(to);
  }

  // Dub audition: the main preview plays muted and the dub audio follows the picture clock
  let dubAbort = null;
  function dubAudition(url) {
    const a = el.dubAudio;
    if (!url) {
      dubAbort?.abort();
      dubAbort = null;
      if (!S.dubUrl) return;
      S.dubUrl = '';
      a.pause();
      a.removeAttribute('src');
      a.load();
      el.video.muted = false;
      el.dubChip.hidden = true;
      return;
    }
    if (url === S.dubUrl) return;
    S.dubUrl = url;
    dubAbort?.abort(); // the listener of a dub swapped out before it loaded never fires on the new one
    dubAbort = new AbortController();
    a.src = withK(url);
    a.addEventListener('loadedmetadata', () => syncDub(true), { once: true, signal: dubAbort.signal });
    syncDub(true);
  }
  function syncDub(force = false) {
    const a = el.dubAudio;
    if (!S.dubUrl) {
      if (el.video.muted) el.video.muted = false;
      el.dubChip.hidden = true;
      return;
    }
    const on = S.mode === 'cut';
    el.video.muted = on;
    el.dubChip.hidden = !on;
    a.playbackRate = el.video.playbackRate || 1; // J / L shuttle speeds the dub up with the picture
    const end = Number.isFinite(a.duration) ? a.duration : Infinity;
    if (!on || el.video.paused || S.scrubTf != null) {
      if (!a.paused) a.pause();
      const t = (S.scrubTf ?? curTf()) / fps() + 0.1 / fps();
      if (on && a.readyState >= 1 && t < end && (force || Math.abs(a.currentTime - t) > 0.02)) a.currentTime = t;
      return;
    }
    // the picture clock in timeline seconds (the preview may lag the timeline until it rebuilds: map by item)
    const vf = el.video.currentTime * fps();
    const pf = Math.floor(vf + 1e-3);
    const t = (previewToTimeline(pf) + Math.max(0, vf - pf)) / fps();
    if (t >= end - 0.05) {
      // the dub is shorter than the picture: it stays silent after its end instead of seeking and replaying there
      if (!a.paused) a.pause();
      return;
    }
    if (a.readyState >= 1 && (force || a.paused || Math.abs(a.currentTime - t) > DUB_SYNC_S)) a.currentTime = t;
    if (a.paused) a.play().catch(() => {});
  }
  for (const ev of ['play', 'pause', 'seeked', 'seeking', 'ratechange']) el.video.addEventListener(ev, () => syncDub(ev !== 'pause'));

  // Slip: the room comes from GET /api/cut/trim-range (slip: {earlier_f, later_f|null}), read once per shot and rev
  async function loadSlip(it) {
    if (!it || !S.root) return;
    const key = { id: it.id, rev: S.tl.rev };
    if (S.slip && S.slip.id === key.id && S.slip.rev === key.rev) return;
    S.slip = { ...key, loading: true };
    const r = await trimRangeFor(it.id);
    if (S.slip?.id !== key.id || S.slip.rev !== key.rev) return;
    S.slip = { ...key, earlier_f: r?.slip?.earlier_f ?? null, later_f: r?.slip?.later_f ?? null, known: Boolean(r?.slip) };
    renderSlip(itemById(S.currentId));
  }

  function renderSlip(it) {
    const show = Boolean(it && Number.isInteger(it.src_in_f));
    el.slip.hidden = !show;
    if (!show) return;
    const locked = isLockedItem(it);
    const room = S.slip?.id === it.id && S.slip.known ? S.slip : null;
    const fmt = (n) => (n == null ? 'to the end of the take' : `${n} frame${n === 1 ? '' : 's'}`);
    el.slipRoom.textContent = locked ? LOCKED_TEXT : room ? `Room: ${fmt(room.earlier_f)} earlier, ${fmt(room.later_f)} later` : 'Reading the room...';
    for (const b of el.slip.querySelectorAll('[data-slip]')) {
      const n = Number(b.dataset.slip);
      const left = room ? (n < 0 ? room.earlier_f : room.later_f) : null;
      b.disabled = locked || S.writing || S.mode !== 'cut' || (room != null && left === 0);
    }
    if (!room && !locked) loadSlip(it);
  }

  async function slipBy(n) {
    const it = itemById(S.currentId);
    if (!it) return;
    if (isLockedItem(it)) return say(LOCKED_TEXT);
    const room = S.slip?.id === it.id && S.slip.known ? S.slip : null;
    const left = room ? (n < 0 ? room.earlier_f : room.later_f) : null;
    if (left != null && Math.abs(n) > left) {
      return say(left === 0 ? `${it.slot} cannot slip ${n < 0 ? 'earlier' : 'later'}: the take ${n < 0 ? 'starts' : 'ends'} right there.` : `${it.slot} can slip only ${left} more frame${left === 1 ? '' : 's'} ${n < 0 ? 'earlier' : 'later'}: the take ${n < 0 ? 'starts' : 'ends'} there.`, 'error');
    }
    setShuttle(0);
    el.video.pause();
    const r = await edit('slip', { id: it.id, by_f: n }, `${it.slot} now shows ${Math.abs(n)} frame${Math.abs(n) > 1 ? 's' : ''} ${n < 0 ? 'earlier' : 'later'} of its take. Same length. The preview is updating.`);
    if (r) S.slip = null;
    renderSlip(itemById(S.currentId));
  }

  // ---- wiring ----
  const strip = createStrip($('#cut-strip'), {
    onSeek(tf, id) {
      if (S.pc) stopPlayChanged(false);
      stopPieces();
      leaveDraw();
      const it = id && itemById(id);
      seekTf(it ? clamp(tf, it.start_f, it.start_f + it.dur_f - 1) : tf);
    },
    onSelectAux(id) {
      S.auxId = id;
      strip.setCurrent(S.currentId, S.auxId);
      renderEditTools(itemById(S.currentId));
    },
    onOpenHd: (id) => openHd(id),
    onScrubStart: () => beginScrub(true),
    onScrub: (tf) => (S.mode === 'cut' ? scrubSeek(tf) : ((S.scrubTf = tf), tick())),
    onScrubEnd: (tf) => endScrub(tf),
    onTrimStart() {
      S.trimFrom = S.lastTf ?? curTf();
      beginScrub(false);
    },
    onTrimPreview: (tf) => scrubSeek(tf),
    onTrimRange: (id) => trimRangeFor(id),
    onTrimEnd(id, args) {
      if (!args) return endScrub(S.trimFrom ?? null); // cancelled: back to where the editor was
      endScrub(S.scrubTf);
      trimDrag(id, args);
    },
    onReorder: (id, before, baseRev) => reorderTo(id, before, baseRev),
    onNotice: (text) => say(text),
    onSelectLane: (id) => showLane(id),
    onLaneCommit: (id, points, baseRev) => laneCommit(id, points, baseRev),
    onLaneReset: (id) => laneCommit(id, []),
    onLaneClose: () => showLane(null),
    onDragEnd() {
      if (stripPending) renderStrip(); // a timeline that arrived during the drag
    },
  });

  const views = createViews(el.views, {
    api,
    root: () => S.root,
    tl: () => S.tl,
    fps,
    say,
    media: (url) => withK(url),
    edit: (name, args, doneText) => editWhenFree(name, args, doneText),
    current: () => itemById(S.currentId),
    goTo: (tf) => goTo(tf),
    setBands: (list) => strip.setBands(list ?? []),
    playPieces: (pieces) => playPieces(pieces),
    stopPieces,
    dubAudition: (url) => dubAudition(url),
    dubOn: () => Boolean(S.dubUrl),
    problem,
    changed: () => tick(),
  });

  const versions = createVersions($('.cut-menus'), {
    api,
    root: () => S.root,
    rev: () => S.tl?.rev,
    queue, // going back is a write: it waits for the edits before it, so it carries the rev they produced
    say,
    problem,
    async afterRestore(rev) {
      await reload();
      if (rev != null && S.tl && S.tl.rev < rev) await reload(); // a reload that started before the write returned old data
    },
  });

  const work = createWork($('#cut-work'), {
    get: (p) => api(p),
    fps,
    onSeek: (tf) => goTo(tf),
    onRedo: (e) => openRedo(e),
    onMarkSeen: markSeen,
    onQueue: (entries) => {
      S.newTakes = new Map();
      const marks = new Map();
      for (const e of entries ?? []) {
        if (e.status === 'take_ready') S.newTakes.set(e.id, new Set(e.new_candidates ?? []));
        const it = e.target === 'slot' ? v1().find((i) => i.slot === e.id) : v1().find((i) => i.vo_line === e.id) ?? itemAt(e.at_f ?? -1);
        if (it && marks.get(it.id) !== 'take_ready') marks.set(it.id, e.status);
      }
      strip.setQueue(marks);
      S.queueIds = entries ? new Set(marks.keys()) : null;
      S.queueCount = entries ? entries.length : null;
      renderBoard();
      applyFilter();
      if (S.mode !== 'audition') renderInspector();
    },
  });

  el.ep.addEventListener('change', () => el.ep.value && openEpisode(el.ep.value));
  panel.querySelector('.cut-viewsw').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-vmode]');
    if (b) setViewMode(b.dataset.vmode);
  });
  el.chip.querySelector('button').addEventListener('click', requestBuild);
  $('#cut-undo').addEventListener('click', () => step('undo'));
  $('#cut-redo').addEventListener('click', () => step('redo'));
  $('#cut-play-changed').addEventListener('click', () => (S.pc ? stopPlayChanged(false) : startPlayChanged()));
  panel.querySelector('.cut-board').addEventListener('click', (ev) => {
    const b = ev.target.closest('.cut-count');
    if (!b) return;
    S.filter = S.filter === b.dataset.filter ? null : b.dataset.filter;
    renderBoard();
    applyFilter();
  });
  el.now.addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-now]')?.dataset.now;
    if (a === 'pick') pickAudition();
    else if (a === 'back') backToCut();
    else if (a === 'back-hd') leaveHd(false);
    else if (a === 'stop-pc') stopPlayChanged(false);
  });
  el.play.addEventListener('click', togglePlay);
  $('#cut-back').addEventListener('click', () => stepFrames(-1));
  $('#cut-fwd').addEventListener('click', () => stepFrames(1));
  el.caps.addEventListener('click', () => {
    localStorage.setItem(LS_CAPS, localStorage.getItem(LS_CAPS) === '1' ? '0' : '1');
    syncCaptions();
  });
  el.zoom.addEventListener('click', zoomStill);
  el.point.addEventListener('click', () => {
    S.pointMode = !S.pointMode;
    el.point.setAttribute('aria-pressed', String(S.pointMode));
    el.stage.classList.toggle('is-pointing', S.pointMode);
    if (S.pointMode) {
      leaveDraw();
      say('Click a word or a shape of a graphic to change it or comment on it.');
    } else gfx.clearPoint();
  });
  el.draw.addEventListener('click', () => (S.draw.on ? leaveDraw() : enterDraw()));

  panel.querySelector('.cut-side').addEventListener('click', (ev) => {
    const p = ev.target.closest('.cut-pill');
    if (p) {
      if (p.getAttribute('aria-pressed') === 'true') {
        if (S.mode === 'audition') backToCut();
        return;
      }
      return audition(p.dataset.kind, p.dataset.target, p.dataset.cand);
    }
    const hc = ev.target.closest('[data-hitc]');
    if (hc) {
      const it = itemById(S.currentId);
      const c = it && S.tl.slots[it.slot]?.comments?.[Number(hc.dataset.hitc)];
      if (c?.hit) return gfx.reveal(it.slot, c.at_f, c.hit);
      return;
    }
    const seek = ev.target.closest('[data-seek]');
    if (seek && seek.dataset.seek !== '') {
      stopPieces();
      return seekTf(Number(seek.dataset.seek));
    }
    const st = ev.target.closest('[data-step]');
    if (st) return step(st.dataset.step);
    const t = ev.target.closest('[data-trim]');
    if (t) return trimHere(t.dataset.trim);
    const mv = ev.target.closest('[data-move]');
    if (mv) return moveBy(Number(mv.dataset.move));
    const n = ev.target.closest('[data-nudge]');
    if (n) return nudge(Number(n.dataset.nudge));
    const sl = ev.target.closest('[data-slip]');
    if (sl) return slipBy(Number(sl.dataset.slip));
    if (ev.target.closest('[data-vol="clip"]')) return showLane(S.laneId === S.currentId ? null : S.currentId);
  });
  el.verdicts.addEventListener('click', (ev) => {
    const b = ev.target.closest('.v-btn');
    if (b) setVerdict(b.dataset.verdict);
  });
  el.unlock.addEventListener('click', unlock);
  el.tags.addEventListener('click', (ev) => {
    const b = ev.target.closest('.tag-chip');
    if (b) toggleTag(b.dataset.tag);
  });
  el.note.addEventListener('input', saveNoteSoon);
  el.note.addEventListener('blur', saveNote);
  el.commentForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    addComment(el.comment.value);
  });

  document.addEventListener('keydown', (ev) => {
    if (!S.visible || panel.hidden || panel.hasAttribute('hidden') || anyDialogOpen()) return;
    if (anyPopoverOpen()) {
      // a menu or the point popover is open: Esc closes it (focus back to what opened it), other keys stay its own
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      ev.preventDefault();
      if (!panel.querySelector('.cut-pt-pop:not([hidden])')) versions.close({ refocus: true });
      else gfx.clearPoint(true);
      return;
    }
    if (!S.tl) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (document.activeElement?.isContentEditable) return;
    // Space on a focused button, summary or link is that control's own click, never Play
    if (ev.code === 'Space' && (tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'A')) return;
    if ((ev.code === 'Space' || ev.key === 'Enter') && document.activeElement?.closest?.('.cut-work')) return; // rows are buttons
    const k = ev.key;
    if ((ev.metaKey || ev.ctrlKey) && k.toLowerCase() === 'z') {
      ev.preventDefault();
      return step(ev.shiftKey ? 'redo' : 'undo');
    }
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      togglePlay();
    } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      ev.preventDefault();
      const dir = k === 'ArrowLeft' ? -1 : 1;
      stepFrames(ev.shiftKey ? dir * Math.round(fps() / 2) : dir);
    } else if (k === 'j' || k === 'J') {
      ev.preventDefault();
      setShuttle(S.shuttle >= 0 ? -1 : Math.max(-4, S.shuttle * 2));
    } else if (k === 'k' || k === 'K') {
      ev.preventDefault();
      setShuttle(0);
    } else if (k === 'l' || k === 'L') {
      ev.preventDefault();
      setShuttle(S.shuttle <= 0 ? 1 : Math.min(4, S.shuttle * 2));
    } else if (k === 'd' || k === 'D') {
      ev.preventDefault();
      S.draw.on ? leaveDraw() : enterDraw();
    } else if (k === 'Escape') {
      if (gfx.hasPoint()) gfx.clearPoint();
      else if (S.draw.on) leaveDraw();
      else if (S.mode === 'hd') leaveHd(false);
      else if (S.mode === 'audition') backToCut();
      else if (S.pc) stopPlayChanged(false);
      else if (S.laneId) showLane(null);
      else if (S.auxId) {
        S.auxId = null;
        strip.setCurrent(S.currentId, null);
        renderEditTools(itemById(S.currentId));
      }
    } else if (KEY_VERDICT[k]) {
      ev.preventDefault();
      setVerdict(KEY_VERDICT[k]);
    }
  });

  document.addEventListener('workspace:tab', (ev) => {
    const on = ev.detail?.tab === 'cut';
    S.visible = on;
    if (on) {
      openEvents();
      catchUp();
    } else suspend();
  });

  window.addEventListener('pagehide', closeEvents);
  if (isPhone()) panel.querySelector('.cut-dir').classList.add('is-phone');

  S.visible = !panel.hasAttribute('hidden');
  if (S.visible) openEvents();
  setViewMode(localStorage.getItem(LS_VIEW) || 'cut');
  loadEpisodes();
  return { reload };
}
