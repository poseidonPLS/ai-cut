// Cut.app Export sheet (U5): Master (full-size compile), each Short and dub view, .otio, SRT. Progress comes from the
// render jobs (SSE cut:export and cut:view). Reveal in Finder / Open go to Cut.app's bridge (`reveal {path}`,
// `open {path}`); in a plain browser each file is a link.

const KIND_TEXT = { short: 'Short', dub: 'Dub' };

export function createExport(ctx) {
  const { S, el, esc } = ctx;
  let info = null;
  let views = [];
  const lines = new Map(); // what -> last progress line
  let open = false;

  const native = () => Boolean(ctx.viewer.native);
  const fileActs = (row) => {
    if (!row?.path || !(row.exists ?? Boolean(row.url))) return '';
    if (native()) return `<button type="button" class="btn-sm" data-reveal="${esc(row.path)}">Reveal in Finder</button>${/\.(mp4|mov|m4a|wav)$/i.test(row.path) ? `<button type="button" class="btn-sm" data-open="${esc(row.path)}">Open</button>` : ''}`;
    return row.url ? `<a href="${esc(row.url)}" target="_blank" rel="noopener">Open file</a>` : '';
  };
  const when = (iso) => {
    const d = new Date(iso ?? '');
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };

  function masterRow() {
    const m = info?.master ?? { state: 'none' };
    let sub = '';
    let cls = '';
    if (m.state === 'running') sub = lines.get('master') ?? m.line ?? 'Working';
    else if (m.state === 'failed') {
      sub = m.error ?? 'Failed';
      cls = 'bad';
    } else if (m.state === 'done') {
      sub = `Made ${when(m.built_at)}${m.stale ? '. The cut changed since: make it again for the latest.' : ''}`;
      if (m.stale) cls = 'warn';
    } else sub = 'Not made yet. Full size, final sound mix.';
    const btn = m.state === 'running' ? '<button type="button" class="btn-sm" disabled>Making...</button>' : `<button type="button" class="btn-sm primary" data-act="master">${m.state === 'done' ? 'Make again' : 'Make master'}</button>`;
    const path = m.path ? { path: m.path, url: m.url, exists: true } : null;
    return `<div class="ex-row"><div><b>Master</b> <span class="tabular">edit/cut/master.mp4</span><small class="${cls}">${esc(sub)}</small></div><div class="ex-acts">${m.state === 'done' ? fileActs(path) : ''}${btn}</div></div>`;
  }

  function viewRow(v) {
    const r = v.render ?? { state: 'none' };
    let sub = '';
    let cls = '';
    if (r.state === 'running') sub = r.queued ? 'Waiting for another render' : lines.get(`view:${v.id}`) ?? 'Rendering';
    else if (r.state === 'failed') {
      sub = r.error ?? 'Failed';
      cls = 'bad';
    } else if (r.state === 'done') {
      sub = `Made ${when(r.built_at)}${r.stale ? '. The cut changed since.' : ''}`;
      if (r.stale) cls = 'warn';
    } else sub = 'Not rendered yet.';
    const main = r.files?.short ?? r.files?.m4a ?? Object.values(r.files ?? {})[0];
    const abs = main ? `${info?.root ?? S.realRoot}/${main}` : null;
    const url = main ? r.urls?.[Object.keys(r.files).find((k) => r.files[k] === main)] ?? ctx.mediaUrl(main) : null;
    const btn = r.state === 'running' ? '<button type="button" class="btn-sm" disabled>Rendering...</button>' : `<button type="button" class="btn-sm primary" data-view="${esc(v.id)}">${r.state === 'done' ? 'Render again' : 'Render'}</button>`;
    return `<div class="ex-row"><div><b>${esc(KIND_TEXT[v.kind] ?? v.kind)} ${esc(v.id)}</b>${v.title ? ` ${esc(v.title)}` : ''}${v.view?.lang ? ` (${esc(v.view.lang)})` : ''}<small class="${cls}">${esc(sub)}</small></div><div class="ex-acts">${r.state === 'done' && abs ? fileActs({ path: abs, url, exists: true }) : ''}${btn}</div></div>`;
  }

  function render() {
    if (!open) return;
    if (!info) {
      el.exportBody.innerHTML = '<p class="insp-empty">Loading...</p>';
      return;
    }
    let html = '<div class="ex-sec">Video</div>' + masterRow();
    html += '<div class="ex-sec">Shorts and dubs</div>';
    html += views.length ? views.map(viewRow).join('') : '<p class="insp-empty">No Shorts or dubs yet (ai-cut view suggest makes some).</p>';
    html += '<div class="ex-sec">Captions and edit list</div>';
    for (const s of info.srt ?? []) {
      html += `<div class="ex-row"><div><b>Captions ${esc(s.lang)}</b> <span class="tabular">${esc(s.file)}</span><small>${s.exists ? `Written ${esc(when(s.built_at))}` : 'SubRip (.srt) from the caption track'}</small></div><div class="ex-acts">${fileActs(s)}<button type="button" class="btn-sm primary" data-srt="${esc(s.lang)}">${s.exists ? 'Write again' : 'Write SRT'}</button></div></div>`;
    }
    if (!(info.srt ?? []).length) html += '<p class="insp-empty">No captions in this cut.</p>';
    if (info.otio) {
      const o = info.otio;
      html += `<div class="ex-row"><div><b>OpenTimelineIO</b> <span class="tabular">${esc(o.file)}</span><small>${o.exists ? `Written ${esc(when(o.built_at))}` : 'For other editors (Resolve, Premiere)'}</small></div><div class="ex-acts">${fileActs(o)}<button type="button" class="btn-sm primary" data-act="otio">${o.exists ? 'Write again' : 'Write .otio'}</button></div></div>`;
    }
    el.exportBody.innerHTML = html;
  }

  async function load() {
    try {
      const [ex, vs] = await Promise.all([ctx.getJSON('/api/cut/export'), ctx.getJSON('/api/cut/views')]);
      info = ex;
      views = vs.views ?? [];
    } catch (e) {
      el.exportBody.innerHTML = `<p class="insp-empty">${esc(ctx.errText(e))}</p>`;
      return;
    }
    render();
  }

  function show() {
    if (!S.tl) return;
    open = true;
    el.exportBack.hidden = false;
    render();
    load();
    el.exportClose.focus();
  }
  function hide() {
    open = false;
    el.exportBack.hidden = true;
  }

  async function act(fn, okText) {
    try {
      const r = await fn();
      if (okText) ctx.say(typeof okText === 'function' ? okText(r) : okText);
    } catch (e) {
      ctx.say(ctx.errText(e), 'bad');
    }
    load();
  }

  el.exportBody.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.reveal) return ctx.viewer.post('reveal', { path: b.dataset.reveal });
    if (b.dataset.open) return ctx.viewer.post('open', { path: b.dataset.open });
    if (b.dataset.act === 'master') return act(() => ctx.postJSON('/api/cut/export/master', {}), 'Making the master. It keeps going if you close this.');
    if (b.dataset.act === 'otio') return act(() => ctx.postJSON('/api/cut/otio', {}), (r) => `Wrote ${r.file}.`);
    if (b.dataset.srt) return act(() => ctx.postJSON('/api/cut/export/srt', { lang: b.dataset.srt }), (r) => `Wrote ${r.file} (${r.cues} captions).`);
    if (b.dataset.view) return act(() => ctx.postJSON('/api/cut/view/render', { id: b.dataset.view }), `Rendering ${b.dataset.view}.`);
  });
  el.exportClose.addEventListener('click', hide);
  el.exportBack.addEventListener('click', (e) => {
    if (e.target === el.exportBack) hide();
  });
  el.exportBack.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hide();
    }
  });

  /** SSE cut:export {what, state, line} and cut:view {id, state}. */
  function onEvent(kind, d) {
    if (kind === 'export' && d.line) lines.set(d.what, d.line);
    if (kind === 'export' && d.state === 'done') ctx.say('The master is ready.', 'agent');
    if (kind === 'export' && d.state === 'failed') ctx.say(`Master failed: ${d.message ?? ''}`, 'bad');
    if (!open) return;
    if (d.state === 'running' && info) {
      if (kind === 'export' && info.master) info.master.state = 'running';
      render();
    } else load();
  }

  return { show, hide, load, onEvent, get open() { return open; } };
}
