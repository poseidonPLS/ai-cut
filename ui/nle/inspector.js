// Cut.app inspector (the selected item's fields, take pills, Approve) and History panel (who, what, when).

import { findItem, isDialogue, isMusic, isV1, itemEnd, tc } from './geom.js';
import { approveOps, inspectorOps, pickOps } from './opbuild.js';

const fmtTime = (iso) => {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export function createInspector(ctx) {
  const { S, el } = ctx;
  const fps = () => S.tl?.fps || 24;
  let histRows = [];

  function numRow(field, label, value, { step = 1, min = 0, suffix = '', disabled = false } = {}) {
    return `<div class="insp-row"><label for="f-${field}">${label}</label><span><input type="number" id="f-${field}" data-field="${field}" value="${value ?? ''}" step="${step}" min="${min}" ${disabled ? 'disabled' : ''}> ${suffix}</span></div>`;
  }
  const roRow = (label, value) => `<div class="insp-row"><label>${label}</label><span class="ro tabular">${ctx.esc(value)}</span></div>`;

  function render() {
    if (!S.tl) {
      el.insp.innerHTML = '';
      return;
    }
    const id = [...S.sel].at(-1);
    const hit = id ? findItem(S.tl, id) : null;
    if (!hit) {
      const src = S.source;
      el.insp.innerHTML = src
        ? `<p class="insp-title">${ctx.esc(src.label)}</p><p class="insp-sub">Browser source, ${ctx.esc(src.kind)}${src.dur_f ? `, ${(src.dur_f / fps()).toFixed(1)} s` : ''}</p>
           <p class="insp-empty">Double-click it in the browser to view it and set I and O. Then E appends, W inserts, D overwrites, Q connects at the playhead.</p>`
        : `<p class="insp-empty">Select a clip in the timeline to see and change it here.</p>
           <p class="insp-empty">${S.sel.size > 1 ? `${S.sel.size} clips selected.` : ''}</p>`;
      return;
    }
    const { track, item } = hit;
    const locked = Boolean(track.lock) || Boolean(item.slot && S.tl.slots?.[item.slot]?.locked);
    const dis = locked ? 'disabled' : '';
    const slot = item.slot ? S.tl.slots?.[item.slot] : null;
    const who = S.tint.get(item.id);
    let html = `<p class="insp-title">${ctx.esc(ctx.timeline.labelOf(track, item))}${locked ? '<span class="badge locked">approved</span>' : ''}${who ? `<span class="badge agent">changed by ${ctx.esc(who)}</span>` : ''}</p>
      <p class="insp-sub">${ctx.esc(item.id)} on ${ctx.esc(track.id)}${item.enabled === false ? ', switched off' : ''}</p>`;
    html += roRow('Starts', tc(item.start_f, fps()));
    html += roRow('Ends', tc(itemEnd(item), fps()));
    html += roRow('Length', `${item.dur_f} frames (${(item.dur_f / fps()).toFixed(2)} s)`);
    if (Number.isInteger(item.src_in_f) && isV1(track)) {
      html += '<div class="insp-sec">Picture</div>';
      html += numRow('src_in_f', 'Source in', item.src_in_f, { disabled: locked, suffix: 'frames' });
      html += numRow('src_out_f', 'Source out', item.src_out_f, { disabled: locked, suffix: 'frames' });
      html += numRow('speed', 'Speed', item.speed ?? 1, { step: 0.05, min: 0.1, disabled: locked, suffix: 'x' });
      html += numRow('hold_f', 'Hold last frame', item.hold_f ?? 0, { disabled: locked, suffix: 'frames' });
    } else if (!isV1(track) && track.kind !== 'captions' && !isDialogue(track) && !isMusic(track) && track.kind !== 'audio') {
      html += '<div class="insp-sec">Place</div>';
      html += numRow('start_f', 'Start', item.start_f, { disabled: locked, suffix: 'frames' });
    }
    if (track.kind === 'video' || track.kind === 'gfx') {
      html += `<div class="insp-row"><label for="f-enabled">Shown</label><span><input type="checkbox" id="f-enabled" data-field="enabled" ${item.enabled === false ? '' : 'checked'} ${dis}> Clip is on (V)</span></div>`;
    }
    if (track.kind === 'captions' || item.kind === 'text') {
      const text = track.kind === 'captions' ? item.en || item.zh || '' : item.text;
      html += `<div class="insp-sec">${track.kind === 'captions' ? 'Caption' : 'Text card'}</div><div class="insp-row"><label for="f-text">Text</label><textarea id="f-text" data-field="text" ${dis}>${ctx.esc(text)}</textarea></div>`;
    }
    // sound
    const soundOwner = track.kind === 'audio' ? item : item.audio && typeof item.audio === 'object' ? item.audio : null;
    if (soundOwner) {
      html += '<div class="insp-sec">Sound</div>';
      if (typeof item.gain_db === 'number') html += numRow('gain_db', 'Volume', item.gain_db, { step: 0.5, min: -60, disabled: locked, suffix: 'dB' });
      else html += numRow('gain', 'Volume', soundOwner.gain ?? item.gain ?? 1, { step: 0.05, disabled: locked, suffix: '(1 = as recorded)' });
      html += numRow('fade_in_f', 'Fade in', soundOwner.fade_in_f ?? 0, { disabled: locked, suffix: 'frames' });
      html += numRow('fade_out_f', 'Fade out', soundOwner.fade_out_f ?? 0, { disabled: locked, suffix: 'frames' });
    }
    if (slot) {
      const takes = Object.keys(slot.candidates ?? {});
      html += `<div class="insp-sec">Takes of ${ctx.esc(item.slot)}</div><div class="pills" role="group" aria-label="Takes">${takes
        .map((c) => `<button type="button" data-take="${ctx.esc(c)}" aria-pressed="${c === slot.active}" ${locked ? 'disabled' : ''} title="${ctx.esc(slot.candidates[c].file ?? '')}">${ctx.esc(c)}${slot.candidates[c].draft ? ' draft' : ''}</button>`)
        .join('')}</div>`;
      html += `<div class="insp-actions">${slot.locked ? '<span class="insp-empty">Approved and locked.</span>' : '<button type="button" data-act="approve">Approve and lock</button>'}<button type="button" data-act="view-take">View take</button></div>`;
    }
    el.insp.innerHTML = html;
  }

  el.insp.addEventListener('change', (e) => {
    const f = e.target.dataset?.field;
    const id = [...S.sel].at(-1);
    if (!f || !id) return;
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    try {
      ctx.edit(inspectorOps(S.tl, id, f, value), 'Changed.');
    } catch (err) {
      ctx.say(err.message);
      render();
    }
  });
  el.insp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur();
  });
  el.insp.addEventListener('click', (e) => {
    const id = [...S.sel].at(-1);
    const hit = id && findItem(S.tl, id);
    const take = e.target.closest('[data-take]');
    if (take && hit?.item.slot) {
      const slot = S.tl.slots[hit.item.slot];
      if (take.dataset.take !== slot.active) ctx.edit(pickOps(hit.item.slot, take.dataset.take), `Now using take ${take.dataset.take} of ${hit.item.slot}.`);
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'approve' && hit?.item.slot) ctx.edit(approveOps(hit.item.slot), `Approved and locked ${hit.item.slot}.`);
    if (act === 'view-take' && hit?.item.slot) ctx.openSlotSource(hit.item.slot, null, hit.item);
  });

  // ---- history ----
  async function loadHistory() {
    try {
      const r = await ctx.getJSON('/api/cut/log', { limit: 60 });
      histRows = r.rows ?? [];
      renderHistory();
    } catch (e) {
      el.hist.textContent = ctx.errText(e);
    }
  }
  function renderHistory() {
    const top = histRows.find((r) => r.op !== 'undo' && r.op !== 'redo');
    const mineTop = histRows.find((r) => r.actor === 'editor' && r.op !== 'undo' && r.op !== 'redo');
    el.hist.innerHTML = histRows.length
      ? histRows
          .map((r) => {
            const agent = r.actor && r.actor !== 'editor';
            const canUndo = r === histRows[0] && r === top ? 'plain' : r === mineTop ? 'mine' : '';
            return `<div class="hist-row" data-rev="${r.rev}" data-ids="${ctx.esc((r.ids ?? []).slice(0, 8).join(' '))}" tabindex="0">
              <time datetime="${ctx.esc(r.ts ?? '')}">${fmtTime(r.ts)}</time>
              <div><span class="who ${agent ? 'agent' : ''}">${ctx.esc(r.actor === 'editor' ? 'You' : r.actor ?? 'someone')}</span><span class="what">${ctx.esc(r.sentence || r.op)}</span>
              ${canUndo ? `<div><button type="button" class="btn-sm undo-this" data-undo="${canUndo}">Undo this</button></div>` : ''}</div></div>`;
          })
          .join('')
      : '<p class="insp-empty">No changes yet.</p>';
  }
  el.hist.addEventListener('click', (e) => {
    const u = e.target.closest('[data-undo]');
    if (u) return ctx.undo(u.dataset.undo === 'mine');
    const row = e.target.closest('.hist-row');
    if (!row) return;
    const ids = row.dataset.ids.split(' ').filter(Boolean);
    const hit = ids.map((id) => findItem(S.tl, id)).find(Boolean);
    if (hit) {
      ctx.select([hit.item.id], null);
      ctx.seek(hit.item.start_f);
    }
  });
  el.hist.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.closest('.hist-row')?.click();
  });

  function showTab(which) {
    const tabs = { inspector: [el.tabInsp, el.insp], history: [el.tabHist, el.hist], agents: [el.tabAgents, el.agents] };
    for (const [name, [tab, body]] of Object.entries(tabs)) {
      if (!tab || !body) continue;
      tab.setAttribute('aria-selected', String(name === which));
      body.hidden = name !== which;
    }
    if (which === 'history') loadHistory();
  }
  el.tabInsp.addEventListener('click', () => showTab('inspector'));
  el.tabHist.addEventListener('click', () => showTab('history'));
  el.tabAgents?.addEventListener('click', () => showTab('agents'));

  return { render, loadHistory, showTab, get historyOpen() { return !el.hist.hidden; } };
}
