// Cut.app Agents panel and Ask box (U4): the editor types a request, the daemon runs one `claude -p` with only
// the ai-cut tools (POST /api/cut/agent/ask), status lines arrive as SSE `cut-ask`, the final answer shows here and its
// edits arrive as normal `cut` events (toast, tint, History). Stop kills the run.

const fmtTime = (iso) => {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const STATE_TEXT = { running: 'Working...', done: 'Done', failed: 'Did not finish', stopped: 'Stopped' };

export function createAgents(ctx) {
  const { S, el, esc } = ctx;
  let cur = null; // {id, text, state, lines, answer, error, started_at}
  const past = []; // finished asks this session, newest first

  function selection() {
    const r = S.range && Number.isInteger(S.range.in_f) && Number.isInteger(S.range.out_f) && S.range.out_f > S.range.in_f ? { in_f: S.range.in_f, out_f: S.range.out_f } : null;
    return { ids: [...S.sel].slice(0, 200), playhead_f: Math.max(0, Math.round(S.playhead || 0)), ...(r ? { range: r } : {}) };
  }

  function runHtml(r) {
    const lines = (r.lines ?? []).slice(-12);
    return `<div class="ask-run" data-id="${esc(r.id)}">
      <p class="q">${esc(r.text ?? '')}</p>
      <p class="st">${esc(fmtTime(r.started_at))} ${esc(STATE_TEXT[r.state] ?? r.state)}</p>
      ${r.state === 'running' && lines.length ? `<ol>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ol>` : ''}
      ${r.answer ? `<p class="a">${esc(r.answer)}</p>` : ''}
      ${r.error && r.state !== 'done' ? `<p class="err">${esc(r.error)}</p>` : ''}
    </div>`;
  }

  function render() {
    const runs = [...(cur ? [cur] : []), ...past.filter((p) => p.id !== cur?.id)];
    el.agents.innerHTML = runs.length
      ? runs.map(runHtml).join('')
      : '<p class="insp-empty">Ask Claude below. It sees what you selected and where the playhead is, edits only through the timeline, and answers here.</p>';
    const running = cur?.state === 'running';
    el.askStop.hidden = !running;
    el.askGo.disabled = running;
    el.askText.disabled = running;
  }

  function finish() {
    if (!cur || cur.state === 'running') return;
    past.unshift(cur);
    past.splice(20);
  }

  async function ask() {
    const text = el.askText.value.trim();
    if (!text || !S.tl) return;
    if (cur?.state === 'running') return;
    try {
      const r = await ctx.postJSON('/api/cut/agent/ask', { text, selection: selection() });
      cur = { id: r.id, text, state: r.state ?? 'running', lines: r.lines ?? [], answer: null, error: r.error ?? null, started_at: r.started_at };
      el.askText.value = '';
      ctx.showTab('agents');
      if (cur.state !== 'running') finish();
    } catch (e) {
      ctx.say(e.code === 'E_RUNNING' ? 'Claude is still working on the last ask.' : ctx.errText(e), 'bad');
    }
    render();
  }

  async function stop() {
    try {
      await ctx.postJSON('/api/cut/agent/stop', {});
    } catch (e) {
      ctx.say(ctx.errText(e), 'bad');
    }
  }

  /** SSE cut-ask {root, id, state, line?, answer?, error?} */
  function onEvent(d) {
    if (!cur || cur.id !== d.id) cur = { id: d.id, text: cur?.id === d.id ? cur.text : '', state: d.state, lines: [], answer: null, error: null, started_at: new Date().toISOString() };
    cur.state = d.state;
    if (d.line) cur.lines.push(d.line);
    if (d.answer != null) cur.answer = d.answer;
    if (d.error != null) cur.error = d.error;
    if (d.state !== 'running') {
      finish();
      ctx.say(d.state === 'done' ? `Claude: ${cur.answer ?? 'done.'}` : `Claude: ${cur.error ?? STATE_TEXT[d.state]}`, d.state === 'done' ? 'agent' : 'bad');
      ctx.reload();
    }
    render();
  }

  /** After a reload of the page: pick up an ask that is still running, or the last answer. */
  async function load() {
    try {
      const st = await ctx.getJSON('/api/cut/agent/status');
      if (st.id) {
        cur = { ...st };
        if (st.state !== 'running') finish();
      }
    } catch {
      /* no status: nothing to show */
    }
    render();
  }

  el.askForm.addEventListener('submit', (e) => {
    e.preventDefault();
    ask();
  });
  el.askText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      ask();
    }
  });
  el.askStop.addEventListener('click', stop);
  render();
  return { load, onEvent, render, ask, stop, focus: () => el.askText.focus() };
}
