// Director tab: the "work" lists under the timeline (P2). To redo (the redo queue), Checks (errors and warnings),
// What changed (since the editor last watched, their own edits left out). Pure view + its own fetching; director.js owns
// seeking, selection and writes. Contract: docs/DESIGN.md "P2 contract", Director tab.

import { keepFocus } from './strip.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** What the editor asked for, in their words. */
export const ASK_LABEL = { snip: 'Trim', fix: 'Fix', reroll: 'Re-roll', reject: 'Replace' };
const STATUS_LABEL = { todo: 'With agents', take_ready: 'New take ready' };
const SEV_LABEL = { error: 'Must fix', warn: 'Check' };

// More than this many findings of one rule collapse into one row (the click goes to the first one).
const GROUP_OVER = 3;
const GROUP_TEXT = {
  unapproved: (n) => `${n} shots not approved yet`,
  'flagged-final': (n) => `${n} redo requests still open`,
  'short-piece': (n) => `${n} shots under 2 s`,
};

/** Errors and warnings only, repeats of one rule folded into one row. */
function lintRows(findings) {
  const shown = findings.filter((f) => f.severity === 'error' || f.severity === 'warn');
  const byRule = new Map();
  for (const f of shown) byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
  const out = [];
  const done = new Set();
  for (const f of shown) {
    const n = byRule.get(f.rule);
    if (n <= GROUP_OVER) out.push(f);
    else if (!done.has(f.rule)) {
      done.add(f.rule);
      out.push({ ...f, count: n, message: GROUP_TEXT[f.rule]?.(n) ?? `${f.message} (and ${n - 1} more like it)` });
    }
  }
  return out;
}

function fmtTc(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const m = Math.floor(sec / 60);
  return `${String(m).padStart(2, '0')}:${(sec % 60).toFixed(1).padStart(4, '0')}`;
}

/**
 * createWork(container, {get(path) -> Promise<json>, fps() -> number, onRedo(entry), onSeek(at_f), onMarkSeen(),
 *                        onQueue(entries)})
 * returns {refresh({root, since}), reset()}
 */
export function createWork(container, cb) {
  container.innerHTML = `
    <section class="cut-wlist" data-list="redo" aria-labelledby="cut-w-redo">
      <div class="cut-whead"><h3 id="cut-w-redo">To redo <span class="cut-wn tabular"></span></h3></div>
      <ul class="cut-wrows" role="list"></ul>
    </section>
    <section class="cut-wlist" data-list="lint" aria-labelledby="cut-w-lint">
      <div class="cut-whead">
        <h3 id="cut-w-lint"><span class="cut-wtitle">Checks</span> <span class="cut-wn tabular"></span></h3>
        <button type="button" class="btn-ghost-sm cut-wbtn" data-act="final">Ready to post?</button>
        <button type="button" class="btn-ghost-sm cut-wbtn" data-act="final-done" hidden>Done</button>
      </div>
      <ul class="cut-wrows" role="list"></ul>
    </section>
    <section class="cut-wlist" data-list="diff" aria-labelledby="cut-w-diff">
      <div class="cut-whead">
        <h3 id="cut-w-diff">What changed <span class="cut-wn tabular"></span></h3>
        <button type="button" class="btn-ghost-sm cut-wbtn" data-act="seen" hidden>Mark as seen</button>
      </div>
      <ul class="cut-wrows" role="list"></ul>
    </section>`;

  const sec = (k) => container.querySelector(`[data-list="${k}"]`);
  const L = {
    redo: { data: null, rows: [], inflight: false, again: false },
    lint: { data: null, rows: [], inflight: false, again: false },
    diff: { data: null, rows: [], inflight: false, again: false },
  };
  let ctx = { root: '', since: 0 };
  let final = false; // Checks shows the "Ready to post?" result until dismissed
  let timer = null;

  const url = (k) => {
    const r = encodeURIComponent(ctx.root);
    if (k === 'redo') return `/api/cut/queue?root=${r}`;
    if (k === 'lint') return `/api/cut/lint?root=${r}${final ? '&final=1' : ''}`;
    return `/api/cut/diff?root=${r}&from=${encodeURIComponent(ctx.since)}`;
  };

  async function fetchList(k) {
    const st = L[k];
    if (st.inflight) {
      st.again = true;
      return;
    }
    st.inflight = true;
    const asked = { root: ctx.root, final };
    try {
      const data = await cb.get(url(k));
      // stale: another episode, the Checks mode flipped, or a newer fetch is queued right behind this one
      if (asked.root === ctx.root && (k !== 'lint' || asked.final === final) && !st.again) {
        st.data = data;
        render(k);
      }
    } catch (e) {
      console.warn(`ai-cut: could not refresh ${k}: ${e?.message ?? e}`); // keep the old list
    } finally {
      st.inflight = false;
      if (st.again) {
        st.again = false;
        fetchList(k);
      }
    }
  }

  function refresh(next) {
    if (next) {
      if (next.root !== ctx.root) reset();
      ctx = { ...ctx, ...next };
    }
    if (!ctx.root) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const k of Object.keys(L)) fetchList(k);
    }, 120);
  }

  function reset() {
    clearTimeout(timer);
    final = false;
    for (const k of Object.keys(L)) {
      L[k].data = null;
      L[k].rows = [];
      render(k);
    }
  }

  // ---- rows ----
  const tcOf = (f) => (f == null ? '--:--' : fmtTc(f / (cb.fps() || 24)));

  function redoRow(e, i) {
    const who = e.target === 'vo_line' ? `Voice ${e.id}` : e.id;
    const ask = ASK_LABEL[e.verdict] ?? e.verdict;
    const ready = e.status === 'take_ready';
    // the parts of a graphic the editor pointed at (comments and marks with a hit), each named once
    const on = [...new Set((e.hits ?? []).map((h) => h.label ?? h.id).filter(Boolean))].join(', ');
    return `<li><button type="button" class="cut-wrow" data-i="${i}" ${e.at_f == null ? 'aria-disabled="true"' : ''}>
      <span class="cut-wtc tabular">${esc(tcOf(e.at_f))}</span>
      <span class="cut-wid">${esc(who)}</span>
      <span class="cut-wmain"><b>${esc(ask)}</b>${e.note ? `<span class="cut-wnote">${esc(e.note)}</span>` : ''}${on ? `<span class="cut-won">on: ${esc(on)}</span>` : ''}</span>
      <span class="cut-wchip" data-status="${esc(e.status)}">${esc(STATUS_LABEL[e.status] ?? e.status)}</span>
    </button></li>`;
  }

  function lintRow(f, i) {
    return `<li><button type="button" class="cut-wrow" data-i="${i}" ${f.at_f == null ? 'aria-disabled="true"' : ''}>
      <span class="cut-wtc tabular">${esc(tcOf(f.at_f))}</span>
      <span class="cut-wsev" data-sev="${esc(f.severity)}"><span class="cut-wdot" aria-hidden="true"></span>${esc(SEV_LABEL[f.severity] ?? f.severity)}</span>
      <span class="cut-wmain"><span class="cut-wtext">${esc(f.message)}</span></span>
    </button></li>`;
  }

  function diffRow(c, i) {
    return `<li><button type="button" class="cut-wrow" data-i="${i}" ${c.at_f == null ? 'aria-disabled="true"' : ''}>
      <span class="cut-wtc tabular">${esc(tcOf(c.at_f))}</span>
      <span class="cut-wmain"><span class="cut-wtext">${esc(c.text)}</span></span>
    </button></li>`;
  }

  function render(k) {
    keepFocus(sec(k), () => renderNow(k));
  }
  function renderNow(k) {
    const s = sec(k);
    const st = L[k];
    const ul = s.querySelector('.cut-wrows');
    const n = s.querySelector('.cut-wn');
    if (k === 'redo') {
      st.rows = st.data?.entries ?? [];
      cb.onQueue?.(st.data ? st.rows : null);
    } else if (k === 'lint') {
      st.rows = lintRows(st.data?.findings ?? []);
      s.querySelector('.cut-wtitle').textContent = final ? 'Before posting' : 'Checks';
      s.querySelector('[data-act="final"]').hidden = final;
      s.querySelector('[data-act="final-done"]').hidden = !final;
      s.dataset.final = String(final);
    } else {
      st.rows = (st.data?.changes ?? []).filter((c) => (c.actors ?? []).some((a) => a !== 'editor'));
      s.querySelector('[data-act="seen"]').hidden = !st.rows.length;
    }
    if (!st.data) {
      n.textContent = '';
      ul.innerHTML = '';
      s.dataset.empty = 'true';
      return;
    }
    n.textContent = `(${k === 'lint' ? st.rows.reduce((a, r) => a + (r.count ?? 1), 0) : st.rows.length})`;
    s.dataset.empty = String(!st.rows.length);
    if (!st.rows.length) {
      const quiet = k === 'redo' ? 'Nothing to redo' : k === 'lint' ? (final ? 'Ready to post. Nothing blocks it.' : 'No problems found') : 'Nothing new since you last watched';
      ul.innerHTML = `<li class="cut-wquiet">${quiet}</li>`;
      return;
    }
    const lead = k === 'lint' && final ? `<li class="cut-wquiet" data-ok="${st.data.ok}">${st.data.ok ? 'Ready to post. Only checks below.' : 'Not ready to post yet.'}</li>` : '';
    ul.innerHTML = lead + st.rows.map(k === 'redo' ? redoRow : k === 'lint' ? lintRow : diffRow).join('');
  }

  // ---- input ----
  container.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (act === 'final' || act === 'final-done') {
      final = act === 'final';
      L.lint.data = null;
      render('lint');
      fetchList('lint');
      if (!final) container.querySelector('[data-act="final"]').focus();
      return;
    }
    if (act === 'seen') return cb.onMarkSeen?.();
    const row = ev.target.closest('.cut-wrow');
    if (!row || row.getAttribute('aria-disabled') === 'true') return;
    const k = row.closest('[data-list]').dataset.list;
    const item = L[k].rows[Number(row.dataset.i)];
    if (!item) return;
    if (k === 'redo') cb.onRedo?.(item);
    else cb.onSeek?.(item.at_f);
  });

  reset();
  return { refresh, reset };
}
