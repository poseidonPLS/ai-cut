// Director tab, P3: the "Graphic" group in the shot panel (words and colours of a code-made graphic, "Try it" makes a
// quick version as a new take, "Make final") and click-to-point on a paused graphic (outline + a small popover with
// that part's settings and "Comment on this"). director.js owns the player, the timeline and writes; this module
// asks it through `host`. Contract: docs/DESIGN.md "P3 contract" and its revisions. Nothing here moves on its own.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const SHOW_WORDS = 8;
const SHOW_COLOURS = 6;
const LABEL_MAX = 200; // ops: hit.label
const GRAPHIC_MEDIA = new Set(['GFX', '3D', 'MOGRAPH']);
const GRAPHIC_KINDS = new Set(['GFX', 'MOGRAPH']);

/** "color.P.red" -> "red", "color.PP.brownD" -> "brown dark", "color.B3.inkSoft" -> "ink soft". */
export function colourName(key) {
  const name = String(key).split('.').pop() ?? '';
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => ({ d: 'dark', l: 'light', bg: 'background', fg: 'front' })[w] ?? w);
  return words.join(' ') || 'colour';
}

let probe = null;
/** Any CSS colour -> #rrggbb for <input type=color> (alpha is dropped; unknown -> black). */
export function toHex(v) {
  const s = String(v ?? '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join('')}`.toLowerCase();
  if (/^#[0-9a-f]{8}$/i.test(s)) return s.slice(0, 7).toLowerCase();
  probe ??= document.createElement('canvas').getContext('2d');
  probe.fillStyle = '#000000';
  probe.fillStyle = s;
  const out = String(probe.fillStyle);
  if (out.startsWith('#')) return out.toLowerCase();
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(out);
  return m ? `#${m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}` : '#000000';
}

const sameValue = (entry, a, b) => (entry?.type === 'color' ? toHex(a) === toHex(b) : String(a) === String(b));

/** Plain words for a failed graphics request. */
function problemText(e, what) {
  switch (e?.code) {
    case 'E_STALE':
      return 'This graphic was changed by an agent since its settings were read. They are loaded again now: check your change and press Try it again.';
    case 'E_BUSY':
      return 'The graphics maker is busy with other quick versions. Wait a minute, then press Try it again.';
    case 'E_TIMEOUT':
      return `${what} took too long and was stopped. Try again; if it keeps happening, ask an agent to look.`;
    case 'E_NO_CHROME':
      return 'The graphics maker is not set up on this Mac. Ask an agent to look.';
    case 'E_CLOSED':
      return 'The review app is restarting. Try again in a moment.';
    case 'E_INVALID':
      if (/is not a colour/.test(e.message ?? '')) return 'That colour cannot be used. Pick it with the colour swatch.';
      if (/text over/.test(e.message ?? '')) return 'Those words are too long for one setting. Make them shorter.';
      return `${what} did not work: ${e.message}`;
    default:
      return `${what} did not work: ${e?.message ?? e}`;
  }
}

/**
 * createGfx(host)
 * host: {
 *   box: Element (side panel section), stage: Element (player box), overlayRoot: Element (popover parent),
 *   api(path, body?), root(), tl(), fps(), say(text, kind?), isPhone(),
 *   shown() -> {slot, cand, item} | null          take on screen for the selected shot (audition = that take)
 *   pointTarget() -> {slot, cand, at_f, item} | null   the paused frame of a graphic under the player
 *   videoRect() -> {left, top, width, height}      displayed picture, relative to the stage (letterbox included)
 *   reload(), audition(slot, cand), comment(args) -> Promise<ok>, goTo(tf), pause(), afterClose() (focus back)
 * }
 * returns {sync(), pointAt(x, y, {explicit}), clearPoint(), hasPoint(), layout(), checkFrame(), reveal(slot, at_f, hit),
 *          reset(), busy()}
 */
export function createGfx(host) {
  const box = host.box;
  const G = {
    key: '', // slot|cand|takes signature of what the panel shows
    slot: null,
    cand: null,
    info: null,
    err: null, // {quiet: bool, text}
    loading: false,
    seq: 0,
    staged: new Map(), // setting key -> value, relative to the take on screen
    moreOpen: false,
    job: null, // {kind: 'try'|'final', slot, t0, timer, label}
    status: null, // {text, kind} shown under the group after a job
    point: null, // {slot, cand, at_f, hit}
    pointSeq: 0,
    hitsCache: new Map(), // slot|cand|at_f -> hits
  };

  box.innerHTML = `
    <h3>Graphic</h3>
    <div class="cut-gfx-draft" hidden>
      <p>Quick version in the cut. Make final before posting.</p>
      <button type="button" class="btn-primary" data-gfx="final">Make final</button>
    </div>
    <p class="cut-gfx-status" role="status" aria-live="polite"></p>
    <p class="cut-gfx-quiet muted-meta" hidden></p>
    <form class="cut-gfx-form" hidden novalidate>
      <div class="cut-gfx-rows" data-part="main"></div>
      <details class="cut-gfx-more" hidden>
        <summary></summary>
        <div class="cut-gfx-rows" data-part="more"></div>
      </details>
      <div class="cut-gfx-actions">
        <button type="submit" class="btn-primary" data-gfx="try">Try it</button>
        <span class="cut-gfx-count muted-meta"></span>
        <button type="button" class="btn-ghost-sm" data-gfx="reset-all" hidden>Reset all</button>
      </div>
    </form>`;
  const q = (s) => box.querySelector(s);
  const el = {
    draft: q('.cut-gfx-draft'),
    finalBtn: q('[data-gfx="final"]'),
    status: q('.cut-gfx-status'),
    quiet: q('.cut-gfx-quiet'),
    form: q('.cut-gfx-form'),
    main: q('[data-part="main"]'),
    more: q('.cut-gfx-more'),
    moreRows: q('[data-part="more"]'),
    count: q('.cut-gfx-count'),
    tryBtn: q('[data-gfx="try"]'),
    resetAll: q('[data-gfx="reset-all"]'),
  };

  // overlay: outline, label, "nothing here" tip, live text, popover
  const ov = {
    box: Object.assign(document.createElement('div'), { className: 'cut-pt-box', hidden: true }),
    label: Object.assign(document.createElement('div'), { className: 'cut-pt-label', hidden: true }),
    tip: Object.assign(document.createElement('div'), { className: 'cut-pt-tip', hidden: true }),
    live: Object.assign(document.createElement('div'), { className: 'sr-only' }),
    pop: Object.assign(document.createElement('div'), { className: 'cut-pt-pop', hidden: true }),
  };
  ov.box.setAttribute('aria-hidden', 'true');
  ov.label.setAttribute('aria-hidden', 'true');
  ov.live.setAttribute('aria-live', 'polite');
  ov.live.setAttribute('role', 'status');
  ov.pop.setAttribute('role', 'dialog');
  host.stage.append(ov.box, ov.label, ov.tip);
  host.overlayRoot.append(ov.live, ov.pop);
  let tipTimer = 0;

  // ---- what the panel shows ----
  const slotObj = (id) => host.tl()?.slots?.[id] ?? null;
  function isGraphic(slotId, cand) {
    const s = slotObj(slotId);
    if (!s) return false;
    const c = s.candidates?.[cand ?? s.active];
    return GRAPHIC_MEDIA.has(s.medium) || GRAPHIC_KINDS.has(c?.kind) || c?.provenance?.engine === 'gfx';
  }
  const takesSig = (s) => `${s.active}:${Object.keys(s.candidates ?? {}).join(',')}`;
  const entry = (key) => G.info?.schema?.find((e) => e.key === key) ?? null;

  function sync() {
    const t = host.shown();
    if (!t || !isGraphic(t.slot, t.cand)) {
      box.hidden = true;
      if (G.slot) resetPanel();
      return;
    }
    box.hidden = false;
    const s = slotObj(t.slot);
    const key = `${t.slot}|${t.cand}|${takesSig(s)}`;
    renderDraft();
    if (key === G.key) return;
    const sameTake = G.slot === t.slot && G.cand === t.cand;
    if (G.slot !== t.slot) G.status = null; // "take c7 is ready" stays while that take is auditioned
    G.key = key;
    G.slot = t.slot;
    G.cand = t.cand;
    if (!sameTake) G.staged.clear();
    load();
  }

  function resetPanel() {
    G.key = '';
    G.slot = G.cand = null;
    G.info = G.err = null;
    G.staged.clear();
    G.seq++;
  }

  async function load() {
    const seq = ++G.seq;
    const { slot, cand } = G;
    if (slotObj(slot)?.medium === '3D') {
      // 3D scenes have no settings in P3 (docs/DESIGN.md revision 13): no request, no 404 in the console
      G.loading = false;
      G.info = null;
      G.err = { quiet: true, text: 'This graphic has no quick settings.' };
      renderBody();
      return;
    }
    G.loading = true;
    if (!G.info || G.info.slot !== slot) {
      G.info = null;
      G.err = null;
      renderBody();
    }
    let info = null;
    let err = null;
    try {
      info = await host.api(`/api/cut/gfx?root=${encodeURIComponent(host.root())}&slot=${encodeURIComponent(slot)}&cand=${encodeURIComponent(cand)}`);
    } catch (e) {
      err = e.status === 404 || e.code === 'E_NOT_FOUND' ? { quiet: true, text: 'This graphic has no quick settings.' } : { quiet: false, text: problemText(e, 'Reading the settings') };
    }
    if (seq !== G.seq) return;
    if (info && info.mapped === false) {
      // the daemon answers 200 {mapped:false} for a slot with no settings page (3D, video)
      info = null;
      err = { quiet: true, text: 'This graphic has no quick settings.' };
    }
    G.loading = false;
    G.info = info;
    G.err = err;
    // staged values that now equal the take's own value are no longer changes
    for (const [k, v] of [...G.staged]) {
      const e = entry(k);
      if (!e || sameValue(e, e.value, v)) G.staged.delete(k);
    }
    renderBody();
    syncPopover();
  }

  // ---- rendering ----
  function renderDraft() {
    const s = G.slot ? slotObj(G.slot) : null;
    const active = s?.candidates?.[s.active];
    const draft = active?.provenance?.draft === true;
    el.draft.hidden = !draft;
    el.finalBtn.disabled = Boolean(G.job);
  }

  function rowHtml(e, i) {
    const cur = G.staged.has(e.key) ? G.staged.get(e.key) : e.value;
    const id = `cut-gfx-${i}`;
    if (e.type === 'color') {
      const name = colourName(e.key);
      return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="color">
        <input type="color" id="${id}" class="cut-gfx-swatch" data-key="${esc(e.key)}" value="${esc(toHex(cur))}" aria-label="Colour: ${esc(name)}">
        <label for="${id}" class="cut-gfx-cname">${esc(name)}</label>
        <span class="cut-gfx-hex tabular">${esc(toHex(cur).toUpperCase())}</span>
        <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
        <span class="cut-gfx-was muted-meta" hidden></span>
      </div>`;
    }
    if (e.type === 'number') {
      return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="number">
        <label for="${id}" class="cut-gfx-cname">${esc(e.label ?? e.key)}</label>
        <input type="number" id="${id}" data-key="${esc(e.key)}" value="${esc(cur)}" step="any" ${e.min != null ? `min="${esc(e.min)}"` : ''} ${e.max != null ? `max="${esc(e.max)}"` : ''}>
        <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
        <span class="cut-gfx-was muted-meta" hidden></span>
      </div>`;
    }
    const short = String(e.default ?? '').slice(0, 40);
    return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="text">
      <input type="text" id="${id}" data-key="${esc(e.key)}" value="${esc(cur)}" placeholder="${esc(e.default)}" autocomplete="off" aria-label="Words: ${esc(short)}">
      <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
      <span class="cut-gfx-was muted-meta" hidden></span>
    </div>`;
  }

  function renderBody() {
    renderDraft();
    renderStatus();
    if (!G.info) {
      el.form.hidden = true;
      el.quiet.hidden = false;
      el.quiet.dataset.kind = G.err && !G.err.quiet ? 'error' : '';
      el.quiet.textContent = G.err ? G.err.text : G.loading ? 'Reading this graphic...' : '';
      el.quiet.hidden = !el.quiet.textContent;
      return;
    }
    const schema = G.info.schema ?? [];
    const texts = schema.filter((e) => e.type === 'text');
    const colours = schema.filter((e) => e.type === 'color');
    const others = schema.filter((e) => e.type !== 'text' && e.type !== 'color');
    if (!schema.length) {
      el.form.hidden = true;
      el.quiet.hidden = false;
      el.quiet.dataset.kind = '';
      el.quiet.textContent = 'This graphic has no quick settings.';
      return;
    }
    el.quiet.hidden = true;
    el.form.hidden = false;
    const main = [...texts.slice(0, SHOW_WORDS), ...colours.slice(0, SHOW_COLOURS)];
    const more = [...texts.slice(SHOW_WORDS), ...colours.slice(SHOW_COLOURS), ...others];
    // colour names: two palettes with the same name get a number
    const seen = new Map();
    let i = 0;
    const html = (list) =>
      list
        .map((e) => {
          let h = rowHtml(e, i++);
          if (e.type === 'color') {
            const n = colourName(e.key);
            const k = (seen.get(n) ?? 0) + 1;
            seen.set(n, k);
            if (k > 1) h = h.replaceAll(`>${esc(n)}<`, `>${esc(n)} ${k}<`).replace(`Colour: ${esc(n)}"`, `Colour: ${esc(n)} ${k}"`);
          }
          return h;
        })
        .join('');
    const groupHead = (title) => `<div class="cut-gfx-sub">${title}</div>`;
    const mainTexts = main.filter((e) => e.type === 'text');
    const mainCols = main.filter((e) => e.type === 'color');
    el.main.innerHTML =
      (mainTexts.length ? groupHead('Words') + html(mainTexts) : '') + (mainCols.length ? groupHead('Colours') + html(mainCols) : '');
    el.more.hidden = !more.length;
    el.more.open = G.moreOpen && more.length > 0;
    el.more.querySelector('summary').textContent = `More (${more.length})`;
    const mt = more.filter((e) => e.type === 'text');
    const mc = more.filter((e) => e.type === 'color');
    const mo = more.filter((e) => e.type !== 'text' && e.type !== 'color');
    el.moreRows.innerHTML =
      (mt.length ? groupHead('Words') + html(mt) : '') + (mc.length ? groupHead('Colours') + html(mc) : '') + (mo.length ? groupHead('Other settings') + html(mo) : '');
    for (const row of box.querySelectorAll('.cut-gfx-row')) renderRow(row);
    renderCount();
    if (G.point) markRows(G.point.hit.keys ?? []);
  }

  /** One row's changed / original state (no re-render: keeps focus while typing). */
  function renderRow(row) {
    const e = entry(row.dataset.key);
    if (!e) return;
    const staged = G.staged.has(e.key);
    const cur = staged ? G.staged.get(e.key) : e.value;
    row.classList.toggle('is-staged', staged);
    row.querySelector('[data-reset]').hidden = !staged;
    const was = row.querySelector('.cut-gfx-was');
    const off = !sameValue(e, cur, e.default);
    was.hidden = !off;
    if (off) was.textContent = e.type === 'color' ? `Original ${toHex(e.default).toUpperCase()}` : `Original: ${String(e.default).slice(0, 80)}`;
    const hex = row.querySelector('.cut-gfx-hex');
    if (hex) hex.textContent = toHex(cur).toUpperCase();
  }

  function renderCount() {
    const n = G.staged.size;
    el.count.textContent = G.job ? '' : n ? `${n} change${n > 1 ? 's' : ''} ready` : 'Change a word or a colour, then Try it';
    el.resetAll.hidden = n < 2 || Boolean(G.job);
    el.tryBtn.disabled = Boolean(G.job);
    for (const b of ov.pop.querySelectorAll('[data-gfx="try"]')) b.disabled = Boolean(G.job);
  }

  function renderStatus() {
    const s = G.job ? { text: `${G.job.label} ${Math.round((Date.now() - G.job.t0) / 1000)} s`, kind: 'busy' } : G.status;
    el.status.textContent = s?.text ?? '';
    el.status.dataset.kind = s?.kind ?? '';
    el.status.hidden = !s?.text;
    const ps = ov.pop.querySelector('.cut-pt-status');
    if (ps) {
      ps.textContent = s?.text ?? '';
      ps.dataset.kind = s?.kind ?? '';
      ps.hidden = !s?.text;
    }
  }

  // ---- staging ----
  function stage(key, value, source) {
    const e = entry(key);
    if (!e) return;
    if (sameValue(e, value, e.value)) G.staged.delete(key);
    else G.staged.set(key, e.type === 'color' ? toHex(value) : value);
    G.status = null;
    for (const inp of document.querySelectorAll(`.cut-dir [data-key="${CSS.escape(key)}"]:is(input)`)) {
      if (inp !== source) inp.value = e.type === 'color' ? toHex(value) : value;
    }
    for (const row of document.querySelectorAll(`.cut-dir .cut-gfx-row[data-key="${CSS.escape(key)}"]`)) renderRow(row);
    renderCount();
    renderStatus();
  }
  function unstage(key) {
    const e = entry(key);
    if (!e) return;
    stage(key, e.value, null);
  }

  function onInput(ev) {
    const inp = ev.target.closest('input[data-key]');
    if (!inp) return;
    stage(inp.dataset.key, inp.value, inp);
  }
  function onClick(ev) {
    const r = ev.target.closest('[data-reset]');
    if (r) {
      unstage(r.dataset.reset);
      r.closest('.cut-gfx-row')?.querySelector('input')?.focus();
      return;
    }
    const a = ev.target.closest('[data-gfx]')?.dataset.gfx;
    if (a === 'final') makeFinal();
    else if (a === 'reset-all') {
      for (const k of [...G.staged.keys()]) unstage(k);
    }
  }
  box.addEventListener('input', onInput);
  box.addEventListener('click', onClick);
  el.form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    tryIt();
  });
  el.more.addEventListener('toggle', () => (G.moreOpen = el.more.open));
  // Enter while a version is being made: the disabled Try it would swallow it silently, so say why
  const enterWhileBusy = (ev) => {
    if (ev.key === 'Enter' && G.job && ev.target.matches?.('input[data-key]')) {
      ev.preventDefault();
      tryIt();
    }
  };
  box.addEventListener('keydown', enterWhileBusy);

  // ---- jobs ----
  /** A bake belongs to the episode it started in; reset() (episode switch) drops it and its 1 s timer. */
  function startJob(kind, label, slot) {
    G.job = { kind, label, slot, root: host.root(), t0: Date.now(), timer: setInterval(renderStatus, 1000) };
    G.status = null;
    renderStatus();
    renderCount();
    renderDraft();
    return G.job;
  }
  /** True when the job's answer still belongs on screen: not dropped by reset(), same episode. */
  const current = (job) => G.job === job && job.root === host.root();
  function endJob(status) {
    if (G.job) clearInterval(G.job.timer);
    G.job = null;
    G.status = status;
    renderStatus();
    renderCount();
    renderDraft();
  }

  async function tryIt() {
    if (G.job) {
      G.status = null;
      host.say(G.job.kind === 'final' ? 'Still making the final version. Wait for it to finish.' : 'Still making the last quick version. Wait for it to finish.');
      return;
    }
    if (!G.info || !G.slot) return;
    if (!G.staged.size) {
      G.status = { text: 'Change a word or a colour first.', kind: '' };
      renderStatus();
      return;
    }
    const slot = G.slot;
    const base = G.cand;
    const baseTake = G.info.takes?.find((t) => t.cand === base);
    const set = Object.fromEntries(G.staged);
    const body = { root: host.root(), slot, set, actor: 'editor', ...(baseTake?.gfx ? { from: [base] } : {}) };
    const job = startJob('try', 'Making a quick version...', slot);
    host.say(`Making a quick version of ${slot}. It takes about half a minute.`);
    let r;
    try {
      r = await host.api('/api/cut/gfx/variant', body);
    } catch (e) {
      if (!current(job)) return; // the episode changed meanwhile: its panel is gone
      endJob({ text: problemText(e, 'The quick version'), kind: 'error' });
      host.say(problemText(e, 'The quick version'), 'error');
      if (e.code === 'E_STALE') {
        G.key = '';
        sync();
      }
      return;
    }
    if (!current(job)) return;
    endJob({ text: `Take ${r.candidate} is ready. It is playing in place now. Pick this take puts it in the cut.`, kind: 'ok' });
    if (G.slot === slot) G.staged.clear();
    clearPoint();
    await host.reload();
    if (job.root !== host.root()) return;
    await host.audition(slot, r.candidate);
    host.say(`Quick version ready: take ${r.candidate}. Nothing in the cut changed until you pick it.`);
  }

  async function makeFinal() {
    if (G.job) {
      host.say('Wait for the quick version that is being made to finish.');
      return;
    }
    const slot = G.slot;
    if (!slot) return;
    const job = startJob('final', 'Making the final version...', slot);
    host.say(`Making the final version of ${slot}. This can take a minute or two.`);
    try {
      await host.api('/api/cut/gfx/finalize', { root: job.root, slot, actor: 'editor' });
    } catch (e) {
      if (!current(job)) return;
      endJob({ text: problemText(e, 'Making it final'), kind: 'error' });
      host.say(problemText(e, 'Making it final'), 'error');
      return;
    }
    if (!current(job)) return;
    endJob({ text: `${slot} is final now. The preview is updating.`, kind: 'ok' });
    await host.reload();
    host.say(`${slot} is final now.`);
  }

  // ---- click to point ----
  async function hitsFor(t) {
    const k = `${t.slot}|${t.cand}|${t.at_f}`;
    if (G.hitsCache.has(k)) return G.hitsCache.get(k);
    const r = await host.api(
      `/api/cut/gfx/hits?root=${encodeURIComponent(host.root())}&slot=${encodeURIComponent(t.slot)}&cand=${encodeURIComponent(t.cand)}&at_f=${t.at_f}`,
    );
    if (G.hitsCache.size > 60) G.hitsCache.clear();
    G.hitsCache.set(k, r.hits ?? []);
    return r.hits ?? [];
  }

  /** A quiet note near the pointer for 2 s (no motion). */
  function tipAt(clientX, clientY, text, ms = 2000) {
    const sr = host.stage.getBoundingClientRect();
    ov.tip.textContent = text;
    ov.tip.hidden = false;
    const w = ov.tip.offsetWidth;
    const h = ov.tip.offsetHeight;
    ov.tip.style.left = `${Math.max(4, Math.min(sr.width - w - 4, clientX - sr.left + 10))}px`;
    ov.tip.style.top = `${Math.max(4, Math.min(sr.height - h - 4, clientY - sr.top + 12))}px`;
    clearTimeout(tipTimer);
    if (ms) tipTimer = setTimeout(() => (ov.tip.hidden = true), ms);
  }
  const hideTip = () => {
    clearTimeout(tipTimer);
    ov.tip.hidden = true;
  };

  /** Click at client (x, y) on the player. explicit = the Point toggle is on (say why when nothing can be picked). */
  async function pointAt(clientX, clientY, { explicit = false } = {}) {
    const t = host.pointTarget();
    if (!t) {
      clearPoint();
      if (explicit) tipAt(clientX, clientY, 'Pause on a graphic to point at a part of it.');
      return false;
    }
    const sr = host.stage.getBoundingClientRect();
    const v = host.videoRect();
    const nx = ((clientX - sr.left - v.left) / (v.width || 1)) * 10000;
    const ny = ((clientY - sr.top - v.top) / (v.height || 1)) * 10000;
    if (nx < 0 || ny < 0 || nx > 10000 || ny > 10000) {
      clearPoint();
      return false;
    }
    const seq = ++G.pointSeq;
    tipAt(clientX, clientY, 'Looking...', 0);
    let hits;
    try {
      hits = await hitsFor(t);
    } catch (e) {
      if (seq !== G.pointSeq) return false;
      hideTip();
      if (e.status === 404 || e.code === 'E_NOT_FOUND') tipAt(clientX, clientY, 'This graphic has no parts to pick.');
      else host.say(problemText(e, 'Pointing'), 'error');
      return false;
    }
    if (seq !== G.pointSeq) return false;
    hideTip();
    const now = host.pointTarget();
    if (!now || now.at_f !== t.at_f || now.cand !== t.cand) return false; // moved on meanwhile
    const under = hits
      .filter((h) => nx >= h.x0 && nx <= h.x1 && ny >= h.y0 && ny <= h.y1)
      .sort((a, b) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b.x1 - b.x0) * (b.y1 - b.y0))[0];
    if (!under) {
      clearPoint();
      tipAt(clientX, clientY, 'Nothing to pick here');
      return false;
    }
    await select(t, under);
    return true;
  }

  async function select(t, hit) {
    G.point = { slot: t.slot, cand: t.cand, at_f: t.at_f, hit };
    followPage(true);
    ov.live.textContent = `Selected: ${hit.label ?? hit.id}`;
    layout();
    // the panel shows the take on screen; make sure its settings are loaded before the popover reads them
    if (!(G.slot === t.slot && G.cand === t.cand && G.info)) {
      sync();
      if (G.loading) await waitLoaded();
    }
    if (G.point?.hit !== hit) return;
    openPopover();
    markRows(hit.keys ?? []);
  }

  function waitLoaded() {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const check = () => (!G.loading || Date.now() - t0 > 20000 ? resolve() : setTimeout(check, 60));
      check();
    });
  }

  function markRows(keys) {
    for (const r of box.querySelectorAll('.cut-gfx-row.is-pointed')) r.classList.remove('is-pointed');
    let first = null;
    for (const k of keys) {
      const row = box.querySelector(`.cut-gfx-row[data-key="${CSS.escape(k)}"]`);
      if (!row) continue;
      row.classList.add('is-pointed');
      if (row.closest('.cut-gfx-more') && !el.more.open) {
        el.more.open = true;
        G.moreOpen = true;
      }
      first ??= row;
    }
    if (first && !host.isPhone()) first.scrollIntoView({ block: 'nearest' });
  }

  function popRows(keys) {
    const list = keys.map(entry).filter(Boolean);
    return list
      .map((e, i) => {
        const cur = G.staged.has(e.key) ? G.staged.get(e.key) : e.value;
        const id = `cut-pt-in-${i}`;
        if (e.type === 'color') {
          const n = colourName(e.key);
          return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="color">
            <input type="color" id="${id}" class="cut-gfx-swatch" data-key="${esc(e.key)}" value="${esc(toHex(cur))}" aria-label="Colour: ${esc(n)}">
            <label for="${id}" class="cut-gfx-cname">Colour: ${esc(n)}</label>
            <span class="cut-gfx-hex tabular"></span>
            <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
            <span class="cut-gfx-was muted-meta" hidden></span>
          </div>`;
        }
        if (e.type === 'number') {
          return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="number">
            <label for="${id}" class="cut-gfx-cname">${esc(e.label ?? e.key)}</label>
            <input type="number" id="${id}" data-key="${esc(e.key)}" value="${esc(cur)}" step="any">
            <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
            <span class="cut-gfx-was muted-meta" hidden></span>
          </div>`;
        }
        return `<div class="cut-gfx-row" data-key="${esc(e.key)}" data-type="text">
          <label for="${id}" class="cut-gfx-cname">Words</label>
          <input type="text" id="${id}" data-key="${esc(e.key)}" value="${esc(cur)}" placeholder="${esc(e.default)}" autocomplete="off">
          <button type="button" class="btn-ghost-sm" data-reset="${esc(e.key)}" hidden>Reset</button>
          <span class="cut-gfx-was muted-meta" hidden></span>
        </div>`;
      })
      .join('');
  }

  function openPopover() {
    const p = G.point;
    if (!p) return;
    const label = p.hit.label ?? p.hit.id;
    const rows = G.info && G.slot === p.slot && G.cand === p.cand ? popRows(p.hit.keys ?? []) : '';
    ov.pop.setAttribute('aria-label', `Part: ${label}`);
    ov.pop.innerHTML = `
      <div class="cut-pt-head">
        <strong class="cut-pt-title">${esc(label)}</strong>
        <button type="button" class="btn-ghost-sm" data-pt="close" aria-label="Close (Esc)">Close</button>
      </div>
      ${rows ? `<form class="cut-pt-form" novalidate>${rows}
        <div class="cut-gfx-actions"><button type="submit" class="btn-primary" data-gfx="try">Try it</button></div></form>` : '<p class="muted-meta">No quick setting for this part. Comment on it instead.</p>'}
      <p class="cut-pt-status cut-gfx-status" hidden></p>
      <form class="cut-pt-comment" novalidate>
        <label class="sr-only" for="cut-pt-c">Comment on this</label>
        <input id="cut-pt-c" type="text" autocomplete="off" placeholder="Comment on this">
        <button type="submit" class="btn-ghost">Comment</button>
      </form>`;
    ov.pop.hidden = false;
    ov.pop.classList.toggle('is-sheet', host.isPhone());
    for (const row of ov.pop.querySelectorAll('.cut-gfx-row')) renderRow(row);
    renderStatus();
    renderCount();
    layout();
    const first = ov.pop.querySelector('.cut-pt-form input[type="text"], .cut-pt-form input') ?? ov.pop.querySelector('#cut-pt-c');
    first?.focus({ preventScroll: true });
    if (first?.type === 'text') first.select();
  }

  /** The popover's rows follow the panel when the take's settings reload. */
  function syncPopover() {
    if (!G.point || ov.pop.hidden) return;
    const form = ov.pop.querySelector('.cut-pt-form');
    if (!form && G.info) openPopover();
    else for (const row of ov.pop.querySelectorAll('.cut-gfx-row')) renderRow(row);
  }

  ov.pop.addEventListener('input', onInput);
  ov.pop.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-pt="close"]')) return clearPoint(true);
    const r = ev.target.closest('[data-reset]');
    if (r) {
      unstage(r.dataset.reset);
      return;
    }
  });
  ov.pop.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (ev.target.classList.contains('cut-pt-form')) return tryIt();
    if (ev.target.classList.contains('cut-pt-comment')) {
      const input = ev.target.querySelector('input');
      const text = input.value.trim();
      const p = G.point;
      if (!text || !p) return;
      const hit = { id: p.hit.id, label: String(p.hit.label ?? p.hit.id).slice(0, LABEL_MAX), keys: (p.hit.keys ?? []).slice(0, 20), cand: p.cand };
      input.disabled = true;
      let ok = false;
      try {
        ok = await host.comment({ slot: p.slot, text, at_f: p.at_f, hit });
      } catch (e) {
        host.say(problemText(e, 'The comment'), 'error');
      } finally {
        input.disabled = false;
      }
      if (ok) {
        input.value = '';
        input.placeholder = 'Saved. Add another, or Esc to close';
        host.say(`Comment added on ${hit.label}.`);
      }
      input.focus({ preventScroll: true });
    }
  });
  ov.pop.addEventListener('keydown', enterWhileBusy);
  ov.pop.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      clearPoint(true);
    }
  });

  /** Place the outline, its label and the popover over the displayed picture. */
  function layout() {
    const p = G.point;
    if (!p) return;
    const v = host.videoRect();
    const h = p.hit;
    const x = v.left + (h.x0 / 10000) * v.width;
    const y = v.top + (h.y0 / 10000) * v.height;
    const w = ((h.x1 - h.x0) / 10000) * v.width;
    const ht = ((h.y1 - h.y0) / 10000) * v.height;
    // 2 px outline drawn outside the part's box
    Object.assign(ov.box.style, { left: `${x - 2}px`, top: `${y - 2}px`, width: `${w + 4}px`, height: `${ht + 4}px` });
    ov.box.hidden = false;
    ov.label.textContent = h.label ?? h.id;
    ov.label.hidden = false;
    const lh = ov.label.offsetHeight || 20;
    const lw = ov.label.offsetWidth || 60;
    const sr = host.stage.getBoundingClientRect();
    ov.label.style.left = `${Math.max(2, Math.min(sr.width - lw - 2, x - 2))}px`;
    ov.label.style.top = `${y - lh - 6 >= 2 ? y - lh - 6 : Math.min(sr.height - lh - 2, y + ht + 6)}px`;
    if (ov.pop.hidden) return;
    if (ov.pop.classList.contains('is-sheet')) {
      ov.pop.style.left = ov.pop.style.top = '';
      return;
    }
    const pw = ov.pop.offsetWidth;
    const ph = ov.pop.offsetHeight;
    const bx = sr.left + x;
    const by = sr.top + y;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let top = by + ht + 10;
    if (top + ph > vh - 8) top = by - ph - 10;
    if (top < 8) top = Math.max(8, Math.min(vh - ph - 8, by + ht + 10));
    const left = Math.max(8, Math.min(vw - pw - 8, bx));
    ov.pop.style.left = `${Math.round(left)}px`;
    ov.pop.style.top = `${Math.round(top)}px`;
  }

  function clearPoint(refocus = false) {
    const had = Boolean(G.point) || !ov.pop.hidden;
    G.pointSeq++;
    G.point = null;
    followPage(false);
    ov.box.hidden = ov.label.hidden = true;
    const focusedInside = ov.pop.contains(document.activeElement);
    ov.pop.hidden = true;
    ov.pop.innerHTML = '';
    hideTip();
    if (had) ov.live.textContent = '';
    for (const r of box.querySelectorAll('.cut-gfx-row.is-pointed')) r.classList.remove('is-pointed');
    if (refocus && focusedInside) host.afterClose?.();
  }

  /** The player moved to another frame or take: the outline no longer belongs to the picture. */
  function checkFrame() {
    if (!G.point) return;
    const t = host.pointTarget();
    if (!t || t.at_f !== G.point.at_f || t.cand !== G.point.cand || t.slot !== G.point.slot) clearPoint();
  }

  /** Outline again a part a comment pointed at: seek to its frame, then find it by id (else by its words). */
  async function reveal(slot, atF, hit) {
    clearPoint();
    await host.goTo(atF);
    host.pause();
    await new Promise((r) => setTimeout(r, 120));
    const t = host.pointTarget();
    if (!t || t.slot !== slot) {
      host.say('That part is not on screen here any more.');
      return;
    }
    let hits;
    try {
      hits = await hitsFor(t);
    } catch (e) {
      host.say(problemText(e, 'Finding that part'), 'error');
      return;
    }
    const found = hits.find((h) => h.id === hit.id) ?? hits.find((h) => hit.label && h.label === hit.label);
    if (!found) {
      host.say(`${hit.label ?? 'That part'} is not on screen in this frame of the take in the cut.`);
      return;
    }
    await select(t, found);
  }

  // the outline follows the page only while one is shown: no window listeners while nothing is pointed at
  let follow = null;
  function followPage(on) {
    if (on && !follow) {
      follow = new AbortController();
      window.addEventListener('resize', () => G.point && layout(), { signal: follow.signal });
      window.addEventListener('scroll', () => G.point && layout(), { capture: true, passive: true, signal: follow.signal });
    } else if (!on && follow) {
      follow.abort();
      follow = null;
    }
  }

  return {
    sync,
    pointAt,
    clearPoint,
    hasPoint: () => Boolean(G.point),
    layout,
    checkFrame,
    reveal,
    busy: () => Boolean(G.job),
    isGraphic,
    reset() {
      clearPoint();
      if (G.job) clearInterval(G.job.timer);
      G.job = null; // a bake still running answers into nothing: current(job) is false from now
      G.status = null;
      resetPanel();
      renderStatus();
      renderCount();
      G.hitsCache.clear();
      box.hidden = true;
    },
    /** Timeline changed: cached hits of variant takes stay valid (content-addressed), but drop them on undo of a take. */
    forgetHits() {
      G.hitsCache.clear();
    },
  };
}
