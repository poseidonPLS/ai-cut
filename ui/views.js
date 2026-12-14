// Director tab, P4: the Shorts and Dub panel (docs/DESIGN.md "P4 contract", section 6). Pure view + its own fetching of
// GET /api/cut/views; director.js owns the player, the strip and every write (host.edit = one op, one Undo step).
// Nothing here moves by itself: the panel changes only when the editor acts or a render / an edit lands.

import { keepFocus } from './strip.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const COLOURS = [
  ['WHITE', 'White'],
  ['YELLOW', 'Yellow'],
  ['CYAN', 'Cyan'],
  ['RED', 'Red'],
];
const MAX_LINES = 3;
const MAX_CHARS = 60;
const MAX_PIECES = 4;
const SEV_LABEL = { error: 'Must fix', warn: 'Check' };

const secs = (f, fps) => `${(f / fps).toFixed(1)} s`;
function fmtTc(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const m = Math.floor(sec / 60);
  return `${String(m).padStart(2, '0')}:${(sec % 60).toFixed(1).padStart(4, '0')}`;
}

/** Plain state of a view's render: [label, key] for the chip. */
export function renderState(r) {
  if (!r || r.state === 'none') return ['Not rendered', 'none'];
  if (r.state === 'running') return [r.queued ? 'Waiting for another render' : 'Rendering...', 'running'];
  if (r.state === 'failed') return ['Render failed', 'failed'];
  if (r.stale === true) return ['Out of date', 'stale'];
  return ['Ready', 'ready'];
}

/** A take's fit in its dub window, in words. */
export function fitText(p, fps) {
  if (!p) return ['Missing', 'missing'];
  if (p.over_f > 0) return [`Too long by ${secs(p.over_f, fps)}`, 'over'];
  if (p.speed > 1.001) return [`Sped up x${p.speed.toFixed(2)}`, 'fast'];
  return ['Fits', 'ok'];
}

/**
 * createViews(container, host)
 * host: {api(path, body?), root(), tl(), fps(), say(text, kind?), edit(op, args, doneText) -> Promise<r|null>,
 *        current() -> selected V1 item | null, goTo(tf), setBands(list|null), playPieces(pieces), stopPieces(),
 *        dubAudition(url|null), dubOn() -> bool, problem(e) -> plain text}
 * returns {setMode(mode), refresh(), onViewEvent(data), reset(), selectedShort() -> {id, pieces} | null, onCurrent()}
 */
export function createViews(container, host) {
  container.innerHTML = '<div class="cut-views-body"></div>';
  const body = container.querySelector('.cut-views-body');
  const pvEl = document.createElement('div');
  pvEl.className = 'cut-vpreview';
  const V = {
    pvEl,
    mode: 'cut',
    data: null, // GET /api/cut/views
    short: null, // selected Short id
    dub: null, // selected dub id
    piece: 0, // the piece Start / End act on
    formKey: '', // which view the form was built for (kept while the editor types)
    previewUrl: '',
    inflight: false,
    again: false,
    // ids asked to render from this tab -> when the server took the request (null while it is on its way); a
    // views answer read after that which does not say "running" ends it (a missed cut:view event cannot leave the
    // Render button stuck on "Rendering...")
    rendering: new Map(),
    busy: new Set(), // 'new' | 'suggest' while that request is on its way (a second click does nothing)
  };
  const fps = () => host.fps() || 24;
  const viewsOf = (kind) => (V.data?.views ?? []).filter((v) => v.kind === kind);
  const byId = (id) => (V.data?.views ?? []).find((v) => v.id === id) ?? null;

  // ---- data ----
  async function fetchViews() {
    if (!host.root() || V.mode === 'cut') return;
    if (V.inflight) {
      V.again = true;
      return;
    }
    V.inflight = true;
    const root = host.root();
    const asked = Date.now();
    try {
      const data = await host.api(`/api/cut/views?root=${encodeURIComponent(root)}`);
      if (root === host.root() && !V.again) {
        V.data = data;
        for (const [id, at] of [...V.rendering]) {
          const v = (data.views ?? []).find((x) => x.id === id);
          if (at != null && asked >= at && v?.render?.state !== 'running') V.rendering.delete(id);
        }
        render();
      }
    } catch (e) {
      if (!V.data && root === host.root()) body.innerHTML = `<p class="cut-vquiet">Could not read the Shorts and dubs: ${esc(host.problem(e))}</p>`;
    } finally {
      V.inflight = false;
      if (V.again) {
        V.again = false;
        fetchViews();
      }
    }
  }

  let timer = 0;
  function refresh() {
    clearTimeout(timer);
    timer = setTimeout(fetchViews, 150);
  }

  function reset() {
    V.data = null;
    V.short = V.dub = null;
    V.piece = 0;
    V.formKey = '';
    V.previewUrl = '';
    pvEl.querySelector('video')?.pause();
    pvEl.innerHTML = '';
    clearTimeout(timer);
    V.rendering.clear();
    V.busy.clear();
    host.setBands(null);
    host.dubAudition(null);
    body.innerHTML = '';
  }

  function setMode(mode) {
    V.mode = mode;
    container.hidden = mode === 'cut';
    container.dataset.mode = mode;
    V.formKey = '';
    if (mode !== 'dub') host.dubAudition(null);
    if (mode !== 'shorts') host.setBands(null);
    if (mode === 'cut') return;
    if (V.data) render();
    else body.innerHTML = '<p class="cut-vquiet">Loading...</p>';
    fetchViews();
  }

  // ---- render ----
  function render() {
    keepFocus(body, () => {
      if (V.mode === 'shorts') renderShorts();
      else if (V.mode === 'dub') renderDub();
    });
    host.changed?.();
  }

  function chip(r) {
    const [label, key] = renderState(r);
    return `<span class="cut-vstate" data-state="${key}">${esc(label)}</span>`;
  }

  function lintRows(v) {
    const rows = (v.lint ?? []).filter((f) => f.severity === 'error' || f.severity === 'warn');
    if (!rows.length) return '';
    return `<ul class="cut-vlint" role="list">${rows
      .map(
        (f) => `<li><button type="button" class="cut-wrow" data-seek="${f.at_f ?? ''}" ${f.at_f == null ? 'aria-disabled="true"' : ''}>
        <span class="cut-wtc tabular">${esc(f.at_f == null ? '--:--' : fmtTc(f.at_f / fps()))}</span>
        <span class="cut-wsev" data-sev="${esc(f.severity)}"><span class="cut-wdot" aria-hidden="true"></span>${esc(SEV_LABEL[f.severity] ?? f.severity)}</span>
        <span class="cut-wmain"><span class="cut-wtext">${esc(f.message)}</span></span></button></li>`,
      )
      .join('')}</ul>`;
  }

  function reviewBlock(v) {
    const verdict = v.view.review?.verdict ?? '';
    const note = v.view.review?.note ?? '';
    return `<div class="cut-vreview">
      <div class="cut-vrow">
        <button type="button" class="v-btn${verdict === 'approve' ? ' active' : ''}" data-vact="verdict" data-verdict="approve" aria-pressed="${verdict === 'approve'}">Approve</button>
        <button type="button" class="v-btn${verdict === 'redo' ? ' active' : ''}" data-vact="verdict" data-verdict="redo" aria-pressed="${verdict === 'redo'}">Redo</button>
      </div>
      <label class="cut-vlabel" for="cut-vnote-${esc(v.id)}">Note</label>
      <textarea id="cut-vnote-${esc(v.id)}" class="cut-vnote" data-vfield="note" rows="2" maxlength="2000" placeholder="What to change in this ${v.kind === 'dub' ? 'dub' : 'Short'}">${esc(note)}</textarea>
    </div>`;
  }

  function renderButton(v) {
    const running = v.render?.state === 'running' || V.rendering.has(v.id);
    const what = v.kind === 'dub' ? 'Render dub audio' : 'Render';
    return `<button type="button" class="btn-primary" data-vact="render" ${running ? 'disabled' : ''}>${running ? 'Rendering...' : what}</button>`;
  }

  function renderError(v) {
    return v.render?.state === 'failed' && v.render.error ? `<p class="cut-verror">${esc(v.render.error)}</p>` : '';
  }

  /** Keep the form while the editor types in it: rebuild only when the view changed and nothing in it has focus. */
  function formBusy() {
    const a = document.activeElement;
    return Boolean(a && body.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT'));
  }

  // ---- Shorts ----
  function renderShorts() {
    const list = viewsOf('short');
    if (V.short && !byId(V.short)) V.short = null;
    if (!V.short && list.length) V.short = list[0].id;
    const sel = V.short ? byId(V.short) : null;
    const key = sel ? `${sel.id}|${JSON.stringify(sel.view)}|${V.piece}` : 'none';
    if (key === V.formKey && formBusy()) return renderShortStatus(sel);
    if (formBusy() && V.formKey.startsWith(`${sel?.id}|`)) return renderShortStatus(sel); // typing: wait
    V.formKey = key;
    const items = list
      .map((v) => {
        const len = v.length_f ? secs(v.length_f, fps()) : '--';
        return `<li><button type="button" class="cut-vitem" data-vpick="${esc(v.id)}" aria-pressed="${v.id === V.short}">
          <span class="cut-vtitle">${esc(v.title || v.id)}</span><span class="cut-vlen tabular">${esc(len)}</span>${chip(v.render)}</button></li>`;
      })
      .join('');
    const cur = host.current();
    body.innerHTML = `
      <div class="cut-vhead">
        <h3>Shorts <span class="cut-wn tabular">(${list.length})</span></h3>
        <button type="button" class="btn-ghost-sm" data-vact="new" ${cur && !V.busy.has('new') ? '' : 'disabled'} title="${cur ? `A new Short that starts and ends at ${esc(cur.slot)}` : 'Pick a shot first'}">New Short</button>
        <button type="button" class="btn-ghost-sm" data-vact="suggest" ${V.busy.has('suggest') ? 'disabled' : ''} title="Adds up to three Shorts of 35 to 60 seconds picked from the cut. Each is one Undo step.">${V.busy.has('suggest') ? 'Looking...' : 'Suggest 3'}</button>
      </div>
      ${list.length ? `<ul class="cut-vlist" role="list">${items}</ul>` : `<p class="cut-vquiet">No Shorts yet. Pick the first shot, then New Short.</p>`}
      ${sel ? shortDetail(sel, cur) : ''}`;
    const slot = body.querySelector('.cut-vpreview');
    if (slot) slot.replaceWith(V.pvEl); // the 9:16 player survives a rebuild of the form (it keeps playing)
    else V.previewUrl = '';
    renderShortStatus(sel);
    syncCurrent();
    syncBands(sel);
  }

  /** The selected shot changed (playhead or click): only the "Selected shot" line and its buttons follow. */
  function syncCurrent() {
    if (V.mode !== 'shorts') return;
    const cur = host.current();
    const v = V.short ? byId(V.short) : null;
    const name = body.querySelector('.cut-vcur');
    if (name) name.textContent = cur ? cur.slot : 'none';
    for (const b of body.querySelectorAll('[data-vact="start"], [data-vact="end"]')) b.disabled = !cur;
    const add = body.querySelector('[data-vact="add-piece"]');
    if (add) add.disabled = !cur || (v?.view.pieces?.length ?? 0) >= MAX_PIECES;
    const nb = body.querySelector('[data-vact="new"]');
    if (nb) {
      nb.disabled = !cur || V.busy.has('new');
      nb.title = cur ? `A new Short that starts and ends at ${cur.slot}` : 'Pick a shot first';
    }
  }

  function lineRows(v, field) {
    const lines = v.view[field] ?? [];
    const rows = [];
    for (let i = 0; i < MAX_LINES; i++) {
      const [text, colour] = lines[i] ?? ['', i % 2 ? 'YELLOW' : 'WHITE'];
      rows.push(`<div class="cut-vline">
        <input type="text" maxlength="${MAX_CHARS}" data-vfield="${field}" data-i="${i}" value="${esc(text)}" placeholder="${field === 'hook' ? `Hook line ${i + 1}` : `End line ${i + 1}`}" aria-label="${field === 'hook' ? 'Hook' : 'End'} line ${i + 1}">
        <select data-vfield="${field}-colour" data-i="${i}" aria-label="Colour of ${field === 'hook' ? 'hook' : 'end'} line ${i + 1}" data-colour="${esc(colour)}">
          ${COLOURS.map(([k, label]) => `<option value="${k}"${k === colour ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
      </div>`);
    }
    return rows.join('');
  }

  function shortDetail(v, cur) {
    const pieces = v.pieces_f ?? [];
    const slotOf = (id) => host.tl()?.tracks.find((t) => t.id === 'V1')?.items.find((i) => i.id === id)?.slot ?? id;
    V.piece = clamp(V.piece, 0, Math.max(0, pieces.length - 1));
    const pieceRows = pieces
      .map(
        (p, i) => `<li class="cut-vpiece${i === V.piece ? ' is-on' : ''}${p.ok ? '' : ' is-broken'}">
        <button type="button" class="cut-vpiece-pick" data-vpiece="${i}" aria-pressed="${i === V.piece}">
          <span>${i + 1}. ${esc(slotOf(p.from))} to ${esc(slotOf(p.to))}</span>
          <span class="tabular">${p.ok ? esc(secs(p.end_f - p.start_f, fps())) : esc(p.why)}</span>
        </button>
        ${pieces.length > 1 ? `<button type="button" class="btn-ghost-sm" data-vact="drop-piece" data-i="${i}" aria-label="Remove piece ${i + 1}">Remove</button>` : ''}
      </li>`,
      )
      .join('');
    const curName = cur ? cur.slot : 'none';
    const canAdd = cur && pieces.length < MAX_PIECES;
    return `<div class="cut-vdetail" data-id="${esc(v.id)}">
      <div class="cut-vcols">
        <div class="cut-vform">
          <label class="cut-vlabel" for="cut-vt-${esc(v.id)}">Title</label>
          <input id="cut-vt-${esc(v.id)}" type="text" maxlength="200" data-vfield="title" value="${esc(v.view.title ?? '')}">
          <div class="cut-vsub">
            <h4>Pieces</h4>
            <ol class="cut-vpieces" role="list">${pieceRows}</ol>
            <div class="cut-vrow">
              <span class="muted-meta">Selected shot: <b class="cut-vcur">${esc(curName)}</b></span>
            </div>
            <div class="cut-vrow">
              <button type="button" class="btn-ghost-sm" data-vact="start" ${cur ? '' : 'disabled'}>Start at this shot</button>
              <button type="button" class="btn-ghost-sm" data-vact="end" ${cur ? '' : 'disabled'}>End at this shot</button>
              <button type="button" class="btn-ghost-sm" data-vact="add-piece" ${canAdd ? '' : 'disabled'} title="${pieces.length >= MAX_PIECES ? `At most ${MAX_PIECES} pieces` : 'Add the selected shot as another piece'}">Add as a piece</button>
            </div>
          </div>
          <div class="cut-vsub">
            <h4>Hook (top of the Short)</h4>
            ${lineRows(v, 'hook')}
          </div>
          <div class="cut-vsub">
            <h4>End card</h4>
            ${lineRows(v, 'end')}
          </div>
          <div class="cut-vsub">
            <label class="cut-vcheck"><input type="checkbox" data-vfield="captions" ${v.view.captions === false ? '' : 'checked'}> Captions on</label>
          </div>
        </div>
        <div class="cut-vside">
          <div class="cut-vrow cut-vrender"></div>
          <div class="cut-vpreview"></div>
          <div class="cut-vrow">
            <button type="button" class="btn-ghost" data-vact="play-pieces" title="Play only these pieces from the main preview">Play in the cut</button>
          </div>
          ${reviewBlock(v)}
          <div class="cut-vchecks"></div>
          <button type="button" class="btn-ghost-sm cut-vremove" data-vact="remove">Remove this Short</button>
        </div>
      </div>
    </div>`;
  }

  /** The parts that change with renders and lint: state, Render button, preview player, checks. */
  function renderShortStatus(v) {
    if (!v) return;
    const box = body.querySelector('.cut-vrender');
    if (box) box.innerHTML = `${renderButton(v)} ${chip(v.render)} <span class="muted-meta tabular">${esc(v.length_f ? `${secs(v.length_f, fps())} before the end card` : '')}</span>${renderError(v)}`;
    for (const b of body.querySelectorAll('[data-vpick]')) {
      const lv = byId(b.dataset.vpick);
      const c = b.querySelector('.cut-vstate');
      if (lv && c) c.outerHTML = chip(lv.render);
    }
    const checks = body.querySelector('.cut-vchecks');
    if (checks) checks.innerHTML = lintRows(v);
    const pv = body.contains(V.pvEl) ? V.pvEl : null;
    if (!pv) return;
    const url = v.render?.state === 'done' || v.render?.state === 'running' || v.render?.state === 'failed' ? v.render?.urls?.preview ?? '' : '';
    const stamp = v.render?.built_at ?? '';
    const want = url ? `${url}&v=${encodeURIComponent(stamp)}` : '';
    const video = pv.querySelector('video');
    if (!want) {
      V.previewUrl = '';
      pv.innerHTML = '<div class="cut-vpv-empty">The 9:16 preview shows here after Render.</div>';
      return;
    }
    if (video && V.previewUrl === want) {
      pv.querySelector('.cut-vpv-note').textContent = v.render.stale === true ? 'Out of date: the cut changed inside this Short since it was rendered.' : '';
      return;
    }
    V.previewUrl = want;
    pv.innerHTML = `<video class="cut-vpv" src="${esc(host.media(want))}" controls playsinline preload="metadata" width="180" height="320"></video>
      <div class="cut-vpv-note muted-meta">${v.render.stale === true ? 'Out of date: the cut changed inside this Short since it was rendered.' : ''}</div>
      <div class="cut-vfiles muted-meta">${['mp4', 'tiktok'].filter((k) => v.render.files?.[k]).map((k) => esc(v.render.files[k])).join('<br>')}</div>`;
  }

  function syncBands(v) {
    if (V.mode !== 'shorts' || !v) return host.setBands(null);
    host.setBands((v.pieces_f ?? []).map((p, i) => ({ start_f: p.start_f ?? 0, end_f: p.end_f ?? 0, ok: p.ok, label: `${v.title || v.id}: ${i + 1}` })).filter((b) => b.end_f > b.start_f));
  }

  // ---- Dub ----
  /** Narrated lines in cut order with where each starts (dialogue tracks, like lib/views.mjs narratedLines). */
  function narrated() {
    const seen = new Map();
    for (const t of host.tl()?.tracks ?? []) {
      if (t.kind !== 'audio' || t.role !== 'dialogue') continue;
      for (const i of t.items) {
        const l = i.line ?? i.vo_line;
        if (l != null && (!seen.has(l) || i.start_f < seen.get(l))) seen.set(l, i.start_f);
      }
    }
    return [...seen].sort((a, b) => a[1] - b[1]);
  }

  function renderDub() {
    const list = viewsOf('dub');
    if (V.dub && !byId(V.dub)) V.dub = null;
    if (!V.dub && list.length) V.dub = list[0].id;
    const v = V.dub ? byId(V.dub) : null;
    if (!v) {
      V.formKey = 'none';
      body.innerHTML = `<div class="cut-vhead"><h3>Dub</h3></div><p class="cut-vquiet">No dub yet. An agent adds one with ai-cut view add-dub.</p>`;
      host.dubAudition(null);
      return;
    }
    const key = `${v.id}|${JSON.stringify(v.view.review)}`;
    if (key === V.formKey && formBusy()) return renderDubStatus(v);
    V.formKey = key;
    const placed = new Map((v.lines ?? []).map((p) => [p.line, p]));
    const missing = new Set(v.missing ?? []);
    const order = narrated();
    const known = new Set(order.map(([l]) => l));
    const rows = [
      ...order.map(([line, at]) => ({ line, at: placed.get(line)?.start_f ?? at, p: placed.get(line) ?? null, missing: missing.has(line) })),
      // takes for lines the cut has no narration for (on-camera lines): placed by their shot
      ...(v.lines ?? []).filter((p) => !known.has(p.line)).map((p) => ({ line: p.line, at: p.start_f, p, missing: false })),
    ].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const have = rows.filter((r) => r.p).length;
    const over = rows.filter((r) => r.p?.over_f > 0).length;
    const fast = rows.filter((r) => r.p && !(r.p.over_f > 0) && r.p.speed > 1.001).length;
    const sel = list.length > 1
      ? `<select data-vfield="dub-pick" aria-label="Which dub">${list.map((d) => `<option value="${esc(d.id)}"${d.id === v.id ? ' selected' : ''}>${esc(d.title || d.id)} (${esc(d.view.lang)})</option>`).join('')}</select>`
      : `<span class="muted-meta">${esc(v.title || v.id)} (${esc(v.view.lang)})</span>`;
    body.innerHTML = `
      <div class="cut-vhead"><h3>Dub</h3>${sel}</div>
      <p class="cut-vsum">${have} of ${rows.length} lines have a take.${over ? ` ${over} too long.` : ''}${fast ? ` ${fast} sped up.` : ''}${rows.length - have ? ` ${rows.length - have} missing.` : ''}</p>
      <div class="cut-vcols">
        <div class="cut-vtable-wrap">
          <table class="cut-vtable">
            <thead><tr><th scope="col">Line</th><th scope="col">Starts</th><th scope="col">Take</th></tr></thead>
            <tbody>${rows
              .map((r) => {
                const [text, k] = fitText(r.p, fps());
                return `<tr data-fit="${k}"><td><button type="button" class="btn-ghost-sm" data-seek="${r.at ?? ''}">${esc(r.line)}</button></td>
                  <td class="tabular">${esc(r.at == null ? '--' : fmtTc(r.at / fps()))}</td><td><span class="cut-vfit" data-fit="${k}">${esc(text)}</span></td></tr>`;
              })
              .join('')}</tbody>
          </table>
        </div>
        <div class="cut-vside">
          <div class="cut-vrow cut-vrender"></div>
          <div class="cut-vrow cut-vlisten"></div>
          ${reviewBlock(v)}
          <div class="cut-vchecks"></div>
        </div>
      </div>`;
    renderDubStatus(v);
  }

  function renderDubStatus(v) {
    const box = body.querySelector('.cut-vrender');
    if (box) box.innerHTML = `${renderButton(v)} ${chip(v.render)}${renderError(v)}`;
    const checks = body.querySelector('.cut-vchecks');
    if (checks) checks.innerHTML = lintRows(v);
    const listen = body.querySelector('.cut-vlisten');
    const url = v.render?.urls?.m4a ?? v.render?.urls?.wav ?? '';
    const on = host.dubOn();
    if (listen) {
      listen.innerHTML = url
        ? `<button type="button" class="btn-ghost" data-vact="listen" aria-pressed="${on}">${on ? 'Stop the dub' : 'Play with the dub'}</button><span class="muted-meta">${on ? 'The cut plays muted, the dub follows the picture.' : 'The cut plays muted with this dub audio.'}</span>`
        : '<span class="muted-meta">Render the dub audio to hear it with the picture.</span>';
    }
    if (on && url) host.dubAudition(`${url}&v=${encodeURIComponent(v.render.built_at ?? '')}`); // a new render swaps in
  }

  // ---- writes ----
  const viewSet = (id, patch, done) => host.edit('view-set', { id, patch }, done);

  function linesFrom(field) {
    const out = [];
    for (let i = 0; i < MAX_LINES; i++) {
      const t = body.querySelector(`input[data-vfield="${field}"][data-i="${i}"]`)?.value.trim() ?? '';
      const c = body.querySelector(`select[data-vfield="${field}-colour"][data-i="${i}"]`)?.value ?? 'WHITE';
      if (t) out.push([t.slice(0, MAX_CHARS), c]);
    }
    return out;
  }

  /** One request of this kind at a time; its button is off while it is on its way. */
  async function once(kind, fn) {
    if (V.busy.has(kind)) return;
    V.busy.add(kind);
    const b = body.querySelector(`[data-vact="${kind}"]`);
    if (b) b.disabled = true;
    try {
      return await fn();
    } finally {
      V.busy.delete(kind);
      if (V.mode === 'shorts') {
        V.formKey = '';
        render();
      }
    }
  }

  const suggestShorts = () => once('suggest', suggestNow);
  async function suggestNow() {
    host.say('Looking for good ranges. This can take a minute if the cut has changed.');
    const root = host.root();
    try {
      const r = await host.api('/api/cut/view/suggest', { root, add: true, actor: 'editor' });
      if (root !== host.root()) return;
      const n = r.added?.length ?? 0;
      if (n) {
        V.short = r.added[0].id;
        V.piece = 0;
        V.formKey = '';
      }
      host.say(n ? `Added ${n} suggested Short${n === 1 ? '' : 's'}. Check the hook lines, then Render.` : 'No new suggestion: the cut has no free range of 35 to 60 seconds.');
      refresh();
    } catch (e) {
      host.say(`Could not suggest Shorts: ${host.problem(e)}`, 'error');
    }
  }

  const newShort = () => once('new', newShortNow);
  async function newShortNow() {
    const cur = host.current();
    if (!cur) return host.say('Pick the first shot of the Short on the timeline, then New Short.');
    const tl = host.tl();
    let n = 1;
    while (tl.views && Object.hasOwn(tl.views, `s${n}`)) n++;
    const id = `s${n}`;
    const view = { kind: 'short', title: `${tl.title || tl.episode_id} ${n}`.slice(0, 200), pieces: [[cur.id, cur.id]], hook: [], end: [], captions: true, review: { verdict: '', note: '' } };
    const r = await host.edit('view-add', { id, view }, `New Short ${id} starts and ends at ${cur.slot}. Pick its last shot, then End at this shot.`);
    if (r) {
      V.short = id;
      V.piece = 0;
      V.formKey = '';
      refresh();
    }
  }

  async function setEdge(which) {
    const v = byId(V.short);
    const cur = host.current();
    if (!v || !cur) return;
    const v1 = host.tl().tracks.find((t) => t.id === 'V1').items;
    const at = (id) => v1.find((i) => i.id === id)?.start_f ?? -1;
    const pieces = (v.view.pieces ?? []).map((p) => [...p]);
    const p = pieces[V.piece];
    if (!p) return;
    if (which === 'start') {
      p[0] = cur.id;
      if (at(p[1]) < cur.start_f) p[1] = cur.id; // a start after the end moves the end with it
    } else {
      p[1] = cur.id;
      if (at(p[0]) > cur.start_f) p[0] = cur.id;
    }
    await viewSet(v.id, { pieces }, `Short ${v.id}: piece ${V.piece + 1} now ${which === 'start' ? 'starts' : 'ends'} at ${cur.slot}.`);
  }

  async function addPiece() {
    const v = byId(V.short);
    const cur = host.current();
    if (!v || !cur) return;
    const pieces = [...(v.view.pieces ?? []).map((p) => [...p]), [cur.id, cur.id]];
    if (pieces.length > MAX_PIECES) return host.say(`A Short has at most ${MAX_PIECES} pieces.`);
    const r = await viewSet(v.id, { pieces }, `Short ${v.id}: added ${cur.slot} as piece ${pieces.length}.`);
    if (r) V.piece = pieces.length - 1;
  }

  async function dropPiece(i) {
    const v = byId(V.short);
    if (!v || (v.view.pieces ?? []).length < 2) return;
    const pieces = v.view.pieces.filter((_, k) => k !== i);
    V.piece = 0;
    await viewSet(v.id, { pieces }, `Short ${v.id}: piece ${i + 1} removed.`);
  }

  async function startRender(v) {
    if (V.rendering.has(v.id)) return;
    V.rendering.set(v.id, null);
    render();
    const root = host.root();
    try {
      const r = await host.api('/api/cut/view/render', { root, id: v.id });
      if (root !== host.root()) return;
      V.rendering.set(v.id, Date.now());
      host.say(r.queued ? `${v.kind === 'dub' ? 'Dub' : 'Short'} ${v.id} waits for the render before it.` : `Rendering ${v.kind === 'dub' ? 'the dub audio' : `Short ${v.id}`}. It takes about ${v.kind === 'dub' ? 'half a minute' : 'a minute'}.`);
    } catch (e) {
      V.rendering.delete(v.id);
      if (root !== host.root()) return;
      host.say(e.code === 'E_RUNNING' ? 'It is already rendering.' : `Could not start the render: ${host.problem(e)}`, e.code === 'E_RUNNING' ? 'info' : 'error');
    }
    fetchViews();
  }

  async function setVerdict(v, verdict) {
    const cur = v.view.review?.verdict ?? '';
    const next = cur === verdict ? '' : verdict;
    const note = body.querySelector('.cut-vnote')?.value ?? v.view.review?.note ?? '';
    const name = `${v.kind === 'dub' ? 'Dub' : 'Short'} ${v.id}`;
    await viewSet(v.id, { review: { verdict: next, note } }, next === 'approve' ? `${name} approved.` : next === 'redo' ? `${name} marked to redo.` : `${name}: verdict cleared.`);
  }

  function selectedView() {
    return V.mode === 'shorts' ? byId(V.short) : V.mode === 'dub' ? byId(V.dub) : null;
  }

  body.addEventListener('click', async (ev) => {
    const seek = ev.target.closest('[data-seek]');
    if (seek && seek.dataset.seek !== '' && seek.getAttribute('aria-disabled') !== 'true') return host.goTo(Number(seek.dataset.seek));
    const pick = ev.target.closest('[data-vpick]');
    if (pick) {
      if (V.short !== pick.dataset.vpick) {
        V.short = pick.dataset.vpick;
        V.piece = 0;
        V.formKey = '';
        host.stopPieces();
        render();
      }
      return;
    }
    const pc = ev.target.closest('[data-vpiece]');
    if (pc) {
      V.piece = Number(pc.dataset.vpiece);
      const p = byId(V.short)?.pieces_f?.[V.piece];
      V.formKey = '';
      render();
      if (p?.ok) host.goTo(p.start_f);
      return;
    }
    const act = ev.target.closest('[data-vact]')?.dataset.vact;
    if (!act) return;
    const v = selectedView();
    if (act === 'new') return newShort();
    if (act === 'suggest') return suggestShorts();
    if (!v) return;
    if (act === 'start' || act === 'end') return setEdge(act);
    if (act === 'add-piece') return addPiece();
    if (act === 'drop-piece') return dropPiece(Number(ev.target.closest('[data-i]').dataset.i));
    if (act === 'render') return startRender(v);
    if (act === 'verdict') return setVerdict(v, ev.target.closest('[data-verdict]').dataset.verdict);
    if (act === 'play-pieces') {
      const ok = (v.pieces_f ?? []).filter((p) => p.ok);
      if (!ok.length) return host.say('This Short has no piece that plays: check its pieces.');
      return host.playPieces(ok);
    }
    if (act === 'remove') {
      const b = ev.target.closest('[data-vact]');
      b.disabled = true;
      const r = await host.edit('view-remove', { id: v.id }, `Short ${v.id} removed. Undo brings it back.`);
      if (b.isConnected) b.disabled = false;
      if (r) {
        V.short = null;
        V.formKey = '';
        host.setBands(null);
        refresh();
      }
      return;
    }
    if (act === 'listen') {
      const url = v.render?.urls?.m4a ?? v.render?.urls?.wav;
      if (!url) return;
      host.dubAudition(host.dubOn() ? null : `${url}&v=${encodeURIComponent(v.render.built_at ?? '')}`);
      renderDubStatus(v);
    }
  });

  body.addEventListener('change', async (ev) => {
    const f = ev.target.dataset?.vfield;
    if (!f) return;
    if (f === 'dub-pick') {
      V.dub = ev.target.value;
      V.formKey = '';
      host.dubAudition(null);
      return render();
    }
    const v = selectedView();
    if (!v) return;
    if (f === 'title') {
      const title = ev.target.value.trim();
      if (title === (v.view.title ?? '')) return;
      return viewSet(v.id, { title }, 'Title saved.');
    }
    if (f === 'note') {
      const note = ev.target.value;
      if (note === (v.view.review?.note ?? '')) return;
      return viewSet(v.id, { review: { verdict: v.view.review?.verdict ?? '', note } }, 'Note saved.');
    }
    if (f === 'captions') return viewSet(v.id, { captions: ev.target.checked }, ev.target.checked ? 'Captions on.' : 'Captions off.');
    if (f === 'hook' || f === 'end' || f === 'hook-colour' || f === 'end-colour') {
      const field = f.startsWith('hook') ? 'hook' : 'end';
      if (ev.target.tagName === 'SELECT') ev.target.dataset.colour = ev.target.value;
      const lines = linesFrom(field);
      if (JSON.stringify(lines) === JSON.stringify(v.view[field] ?? [])) return;
      return viewSet(v.id, { [field]: lines }, field === 'hook' ? 'Hook saved.' : 'End card saved.');
    }
  });
  // Enter in a one-line field saves it (change fires on blur)
  body.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target.tagName === 'INPUT' && ev.target.type === 'text') {
      ev.preventDefault();
      ev.target.blur();
    }
  });

  return {
    setMode,
    refresh,
    reset,
    render: () => V.mode !== 'cut' && V.data && render(),
    /** A cut:view event: a render started, finished or failed. */
    onViewEvent(d) {
      if (d.state !== 'running') V.rendering.delete(d.id);
      if (d.state === 'done') host.say(`${byId(d.id)?.kind === 'dub' ? 'Dub audio' : `Short ${d.id}`} is rendered.`);
      else if (d.state === 'failed') host.say(`Render of ${d.id} failed: ${d.message ?? 'see the panel'}`, 'error');
      if (V.mode !== 'cut') fetchViews();
    },
    onCurrent: () => syncCurrent(),
    selectedShort() {
      const v = V.mode === 'shorts' && V.short ? byId(V.short) : null;
      return v ? { id: v.id, pieces: (v.pieces_f ?? []).filter((p) => p.ok) } : null;
    },
  };
}
