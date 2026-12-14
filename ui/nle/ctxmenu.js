// Cut.app right-click menu: everything the editor can give feedback on or change for what is under the pointer.
// menuFor() is pure (tested in test/nle-ctxmenu.test.mjs); createContextMenu() draws it and runs the picks.
// An entry is {label, ops?, done?, cmd?, act?, sub?, input?, checked?, disabled?, thumb?, hint?} or {sep: true}
// or {head: text}. ops are ai-cut ops [[op, args]]; cmd is a page command name; act is a page action
// ('view-take', 'ask', 'seek', 'select'); input opens a text box whose text goes to input.make(text) -> ops.

import { findItem, isDialogue, itemEnd, tc, trackLabel } from './geom.js';

export const VERDICT_LABELS = [
  ['snip', 'Trim it'],
  ['fix', 'Fix'],
  ['reroll', 'Re-roll'],
  ['reject', 'Reject'],
  ['', 'No verdict'],
];
const FLAGS = [
  ['mute', 'Mute'],
  ['solo', 'Solo'],
  ['lock', 'Lock'],
  ['hidden', 'Hide'],
];

/** Feedback entries for a slot or narration line (target = {slot} or {vo_line}). */
function feedback(tl, target, obj, f, name) {
  const out = [{ head: `Feedback on ${name}` }];
  if (obj.locked) out.push({ label: 'Unlock (approved)', ops: [['unlock', target]], done: `Unlocked ${name}.` });
  else out.push({ label: 'Approve and lock', ops: [['approve', target]], done: `Approved and locked ${name}.` });
  const cur = obj.review?.verdict ?? '';
  out.push({
    label: 'Needs a fix',
    disabled: Boolean(obj.locked),
    sub: VERDICT_LABELS.filter(([v]) => target.slot != null || ['reroll', 'reject', ''].includes(v)).map(([v, l]) => ({
      label: l,
      checked: cur === v,
      ops: [['set-verdict', { ...target, verdict: v }]],
      done: v ? `${name}: ${l.toLowerCase()}.` : `${name}: verdict cleared.`,
    })),
  });
  out.push({
    label: 'Comment on this frame...',
    input: {
      placeholder: `What should change in ${name}?`,
      make: (text) => [['comment', { ...target, text, at_f: f }]],
      done: `Comment saved on ${name}.`,
    },
  });
  const cands = Object.keys(obj.candidates ?? {});
  if (cands.length) out.push({ label: `Takes (${cands.length})`, sub: takeEntries(target, obj, name) });
  return out;
}

/** One block per take: thumbnail, View, Use this take (or In the cut). */
function takeEntries(target, obj, name) {
  return Object.keys(obj.candidates ?? {}).flatMap((c) => {
    const cand = obj.candidates[c];
    const on = c === obj.active;
    return [
      { head: `${c}${on ? ' (in the cut)' : ''}${cand.draft || cand.provenance?.draft ? ' draft' : ''}`, thumb: target.slot != null ? cand.file : null },
      { label: 'View', act: 'view-take', args: { ...target, cand: c } },
      on ? { label: 'In the cut', disabled: true, checked: true } : { label: 'Use this take', disabled: Boolean(obj.locked), ops: [['pick-candidate', { ...target, candidate: c }]], done: `${name}: now using ${c}.` },
    ];
  });
}

/** The takes of a timeline item (shot or narration line), for the takes badge on its clip. */
export function takesMenuFor(tl, id) {
  const hit = findItem(tl, id);
  if (!hit) return [];
  const { item } = hit;
  if (item.slot && tl.slots?.[item.slot]) return [{ head: `Takes of ${item.slot}` }, ...takeEntries({ slot: item.slot }, tl.slots[item.slot], item.slot)];
  if (item.line && tl.vo_lines?.[item.line]) return [{ head: `Takes of line ${item.line}` }, ...takeEntries({ vo_line: item.line }, tl.vo_lines[item.line], `line ${item.line}`)];
  return [];
}

/** How many takes a timeline item has (0 when it is not a shot or narration line). */
export function takeCount(tl, item) {
  const obj = item.slot ? tl.slots?.[item.slot] : item.line ? tl.vo_lines?.[item.line] : null;
  return Object.keys(obj?.candidates ?? {}).length;
}

/** What to show for a right-click. info = {kind: 'clip'|'track'|'lane', id?, track?, f, playhead}. */
export function menuFor(tl, info) {
  const fps = tl?.fps || 24;
  const f = Math.max(0, Math.round(info.f ?? 0));
  const at = tc(f, fps);
  if (info.kind === 'track') {
    const t = (tl.tracks ?? []).find((x) => x.id === info.track);
    if (!t) return [];
    return [
      { head: trackLabel(t) },
      ...FLAGS.filter(([k]) => !(k === 'hidden' && t.kind === 'audio') && !(k === 'mute' && t.kind !== 'audio')).map(([k, l]) => ({
        label: l,
        checked: Boolean(t[k]),
        ops: [['track_set', { track: t.id, [k]: !t[k] }]],
        done: `${trackLabel(t)}: ${l.toLowerCase()} ${t[k] ? 'off' : 'on'}.`,
      })),
    ];
  }
  if (info.kind === 'lane' || !info.id) {
    return [
      { head: `At ${at}` },
      { label: 'Move playhead here', act: 'seek', args: { f } },
      { label: 'Add marker here', ops: [['add-marker', { at_f: f }]], done: `Marker at ${at}.` },
      { label: 'Add text card here', ops: [['add_text', { at_f: f, dur_f: Math.round(fps * 3), text: 'Title' }]], done: 'Added a text card. Change its words in the inspector.' },
      { label: 'Blade all tracks here', ops: [['blade_all', { at_f: f }]], done: `Cut everything at ${at}.` },
      { sep: true },
      { label: 'Zoom to fit', cmd: 'zoom-fit' },
    ];
  }
  const hit = findItem(tl, info.id);
  if (!hit) return [];
  const { track, item } = hit;
  const name = item.slot ?? item.line ?? item.id;
  const inside = f > item.start_f && f < itemEnd(item);
  const out = [];
  if (item.slot && tl.slots?.[item.slot]) out.push(...feedback(tl, { slot: item.slot }, tl.slots[item.slot], f, item.slot));
  else if (item.line && tl.vo_lines?.[item.line]) out.push(...feedback(tl, { vo_line: item.line }, tl.vo_lines[item.line], f, `line ${item.line}`));
  out.push({ label: `Ask Claude about ${name}...`, act: 'ask', args: { id: item.id } });
  out.push({ sep: true }, { head: 'Edit' });
  if (track.kind === 'captions') {
    out.push({
      label: 'Change caption words...',
      input: { placeholder: 'New caption', value: item.en ?? item.zh ?? '', make: (text) => [['caption_set', { item: item.id, text }]], done: 'Caption changed.' },
    });
  }
  if (!isDialogue(track)) out.push({ label: `Blade here (${at})`, disabled: !inside, ops: [['blade', { item: item.id, at_f: f }]], done: `Cut ${name} at ${at}.` });
  const off = item.enabled === false;
  out.push({ label: off ? 'Enable clip' : 'Disable clip', ops: [['enable', { item: item.id, on: off }]], done: off ? 'Clip on.' : 'Clip off.' });
  const half = Math.round(fps / 2);
  out.push({
    label: 'Fade',
    sub: [
      { label: 'Fade in, half a second', ops: [['fade', { item: item.id, in_f: half }]], done: 'Fade in added.' },
      { label: 'Fade in, 1 second', ops: [['fade', { item: item.id, in_f: fps }]], done: 'Fade in added.' },
      { label: 'Fade out, half a second', ops: [['fade', { item: item.id, out_f: half }]], done: 'Fade out added.' },
      { label: 'Fade out, 1 second', ops: [['fade', { item: item.id, out_f: fps }]], done: 'Fade out added.' },
      { label: 'No fades', checked: !item.fade_in_f && !item.fade_out_f, ops: [['fade', { item: item.id, in_f: 0, out_f: 0 }]], done: 'Fades removed.' },
    ],
  });
  out.push({ label: 'Delete (close the gap)', ops: [['remove', { id: item.id }]], done: 'Deleted.' });
  if (!isDialogue(track)) out.push({ label: 'Delete, leave a gap', ops: [['lift', { item: item.id }]], done: 'Lifted, gap left.' });
  out.push({ sep: true });
  if (item.slot) out.push({ label: 'View this clip in the viewer', act: 'view-take', args: { slot: item.slot, cand: null } });
  out.push({ label: 'Show in the inspector', act: 'select', args: { id: item.id } });
  out.push({ label: 'Reveal in Finder', act: 'select', args: { id: item.id }, cmd: 'reveal-in-finder' });
  out.push({ label: 'Add marker here', ops: [['add-marker', { at_f: f }]], done: `Marker at ${at}.` });
  return out;
}

/** Right-click on a browser item (row = the browser's row: {key, label, slot?, ...}). */
export function binMenuFor(tl, row) {
  const out = [];
  if (row.slot && tl.slots?.[row.slot]) out.push(...feedback(tl, { slot: row.slot }, tl.slots[row.slot], null, row.slot));
  else out.push({ head: row.label });
  const uses = itemsForRow(tl, row);
  const fps = tl.fps || 24;
  const at = (i) => tcOf(i.start_f, fps);
  out.push({ sep: true });
  if (!uses.length) out.push({ label: 'Show in timeline (not in the cut)', disabled: true });
  else if (uses.length === 1) out.push({ label: `Show in timeline (${at(uses[0])})`, act: 'show-in-tl', args: { ids: [uses[0].id], f: uses[0].start_f } });
  else {
    out.push({
      label: `Show in timeline (${uses.length} uses)`,
      sub: [
        { label: 'Select all uses', act: 'show-in-tl', args: { ids: uses.map((i) => i.id), f: uses[0].start_f } },
        { sep: true },
        ...uses.map((i, n) => ({ label: `Use ${n + 1} at ${at(i)}`, act: 'show-in-tl', args: { ids: [i.id], f: i.start_f } })),
      ],
    });
  }
  out.push(
    { label: 'View in the viewer', act: 'bin-open', args: { key: row.key } },
    { label: 'Append to the end (E)', act: 'bin-pick', args: { key: row.key }, cmd: 'append' },
    { label: 'Insert at playhead (W)', act: 'bin-pick', args: { key: row.key }, cmd: 'insert' },
    { label: 'Overwrite at playhead (D)', act: 'bin-pick', args: { key: row.key }, cmd: 'overwrite' },
    { label: 'Connect above at playhead (Q)', act: 'bin-pick', args: { key: row.key }, cmd: 'connect' },
  );
  return out;
}

/** Timeline items that use a browser row: a shot by its slot, narration/music by item id, other media by file. Sorted by time. */
export function itemsForRow(tl, row) {
  const out = [];
  for (const t of tl?.tracks ?? []) {
    for (const i of t.items ?? []) {
      if ((row.slot && i.slot === row.slot) || (row.item && i.id === row.item) || (!row.slot && !row.item && row.file && i.file === row.file)) out.push(i);
    }
  }
  return out.sort((a, b) => a.start_f - b.start_f);
}

function tcOf(f, fps) {
  const s = Math.floor(f / fps);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f % fps)}`;
}

/** The DOM side: one menu at a time; submenus open on hover; Esc, a click outside or a scroll closes it. */
export function createContextMenu(ctx, run) {
  let root = null;
  const close = () => {
    root?.remove();
    root = null;
  };

  function place(box, x, y, flipFrom = null) {
    const r = box.getBoundingClientRect();
    let left = x;
    let top = y;
    if (left + r.width > innerWidth - 4) left = flipFrom != null ? flipFrom - r.width : innerWidth - r.width - 4;
    if (top + r.height > innerHeight - 4) top = Math.max(4, innerHeight - r.height - 4);
    box.style.left = `${Math.max(4, left)}px`;
    box.style.top = `${top}px`;
  }

  function askText(box, entry) {
    box.innerHTML = `<form class="ctx-input"><textarea rows="3" placeholder="${ctx.esc(entry.input.placeholder ?? '')}">${ctx.esc(entry.input.value ?? '')}</textarea><div><button type="button" class="btn-sm" data-x="cancel">Cancel</button><button type="submit" class="btn-sm primary">Save</button></div></form>`;
    const form = box.querySelector('form');
    const ta = form.querySelector('textarea');
    ta.focus();
    ta.select();
    const submit = () => {
      const text = ta.value.trim();
      if (!text) return;
      close();
      run({ ops: entry.input.make(text), done: entry.input.done });
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
      if (e.key === 'Escape') close();
      e.stopPropagation();
    });
    form.querySelector('[data-x="cancel"]').addEventListener('click', close);
  }

  function build(entries) {
    const box = document.createElement('div');
    box.className = 'ctxmenu';
    box.setAttribute('role', 'menu');
    let openSub = null;
    for (const en of entries) {
      if (en.sep) {
        box.insertAdjacentHTML('beforeend', '<div class="ctx-sep" role="separator"></div>');
        continue;
      }
      if (en.head != null) {
        const h = document.createElement('div');
        h.className = 'ctx-head';
        h.innerHTML = `${en.thumb ? `<img src="${ctx.thumbUrl(en.thumb, null, 72)}" alt="" loading="lazy">` : ''}<span>${ctx.esc(en.head)}</span>`;
        box.append(h);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item';
      b.setAttribute('role', 'menuitem');
      b.disabled = Boolean(en.disabled);
      b.innerHTML = `<span class="ctx-check">${en.checked ? '&#10003;' : ''}</span><span class="ctx-label">${ctx.esc(en.label)}</span>${en.sub ? '<span class="ctx-more">&#9656;</span>' : ''}`;
      if (en.sub) {
        b.addEventListener('mouseenter', () => {
          openSub?.remove();
          const sub = build(en.sub);
          sub.classList.add('ctx-sub');
          root.append(sub);
          const r = b.getBoundingClientRect();
          place(sub, r.right - 2, r.top - 4, r.left + 2);
          openSub = sub;
        });
      } else {
        b.addEventListener('mouseenter', () => {
          openSub?.remove();
          openSub = null;
        });
        b.addEventListener('click', () => {
          if (en.input) return askText(box, en);
          close();
          run(en);
        });
      }
      box.append(b);
    }
    return box;
  }

  function open(entries, x, y) {
    close();
    if (!entries.length) return;
    root = document.createElement('div');
    root.className = 'ctx-root';
    const box = build(entries);
    root.append(box);
    document.body.append(root);
    place(box, x, y);
  }

  document.addEventListener('mousedown', (e) => {
    if (root && !e.target.closest('.ctxmenu')) close();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (root && e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      close();
    }
  }, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);

  /** Open just the text box of an `input` entry at (x, y): keyboard Add Comment (Cmd+K, Stream Deck). */
  function prompt(entry, x, y) {
    close();
    root = document.createElement('div');
    root.className = 'ctx-root';
    const box = document.createElement('div');
    box.className = 'ctxmenu';
    root.append(box);
    document.body.append(root);
    askText(box, entry);
    place(box, x, y);
  }

  return { open, close, prompt, get isOpen() { return Boolean(root); } };
}
