// Cut.app keyboard map (Final Cut Pro shortcuts) and the command names native menus send as `menu {command}`.
// Pure (no DOM): commandFor() takes a KeyboardEvent-like object. Tested in test/nle-keymap.test.mjs.

/** Every command the page knows, with a plain label. Native menu items send these names (`menu {command}`). */
export const COMMANDS = {
  'play-pause': 'Play or pause',
  'shuttle-back': 'Play backwards (J)',
  'shuttle-stop': 'Stop (K)',
  'shuttle-forward': 'Play forwards (L)',
  'step-back': 'Back one frame',
  'step-forward': 'Forward one frame',
  'step-back-10': 'Back ten frames',
  'step-forward-10': 'Forward ten frames',
  'prev-edit': 'Previous edit',
  'next-edit': 'Next edit',
  'go-start': 'Go to start',
  'go-end': 'Go to end',
  'mark-in': 'Set start of range (I)',
  'mark-out': 'Set end of range (O)',
  'clear-range': 'Clear range',
  'tool-select': 'Select tool (A)',
  'tool-blade': 'Blade tool (B)',
  'tool-trim': 'Trim tool (T)',
  'tool-position': 'Position tool (P)',
  'tool-range': 'Range tool (R)',
  append: 'Append to storyline (E)',
  insert: 'Insert at playhead (W)',
  overwrite: 'Overwrite at playhead (D)',
  connect: 'Connect at playhead (Q)',
  'toggle-snapping': 'Snapping (N)',
  'toggle-skimming': 'Skimming (S)',
  'toggle-enabled': 'Enable or disable clip (V)',
  'nudge-left': 'Nudge left one frame',
  'nudge-right': 'Nudge right one frame',
  'nudge-left-10': 'Nudge left ten frames',
  'nudge-right-10': 'Nudge right ten frames',
  'ripple-delete': 'Delete (ripple)',
  lift: 'Delete and leave a gap',
  'blade-at-playhead': 'Blade at playhead',
  'blade-all-at-playhead': 'Blade all at playhead',
  undo: 'Undo my last change',
  redo: 'Redo',
  'zoom-in': 'Zoom in',
  'zoom-out': 'Zoom out',
  'zoom-fit': 'Zoom to fit',
  'select-all': 'Select all',
  escape: 'Back to the timeline / clear selection',
  'open-episode': 'Open episode',
  'import-media': 'Import media',
  export: 'Export',
  'reveal-in-finder': 'Reveal in Finder',
  'add-text': 'Add text card at playhead',
  approve: 'Approve the selected shot',
  'add-comment': 'Comment on the selected shot at the playhead',
  'add-marker': 'Add marker at playhead (M)',
  'next-take': 'Next take of the selected shot',
  'previous-take': 'Previous take of the selected shot',
  'play-changed': 'Play the next clip an agent changed',
  'ask-agent': 'Ask an agent',
  'toggle-history': 'Show history',
  'toggle-browser': 'Show browser',
  'toggle-inspector': 'Show inspector',
};

/** Aliases a native menu may send (Final Cut menu wording); mapped to the names above. */
export const MENU_ALIASES = {
  'play': 'play-pause', 'blade': 'blade-at-playhead', 'blade-all': 'blade-all-at-playhead', delete: 'ripple-delete',
  'delete-ripple': 'ripple-delete', 'zoom-to-fit': 'zoom-fit', snapping: 'toggle-snapping', skimming: 'toggle-skimming',
  'enable-disable': 'toggle-enabled', 'open': 'open-episode', import: 'import-media', 'set-range-start': 'mark-in',
  'set-range-end': 'mark-out', 'clear-selected-range': 'clear-range',
};

export const menuCommand = (name) => (Object.hasOwn(COMMANDS, name) ? name : MENU_ALIASES[name] ?? null);

const PLAIN = {
  ' ': 'play-pause', j: 'shuttle-back', k: 'shuttle-stop', l: 'shuttle-forward',
  i: 'mark-in', o: 'mark-out',
  a: 'tool-select', b: 'tool-blade', t: 'tool-trim', p: 'tool-position', r: 'tool-range',
  e: 'append', w: 'insert', d: 'overwrite', q: 'connect',
  m: 'add-marker', n: 'toggle-snapping', s: 'toggle-skimming', v: 'toggle-enabled',
  ',': 'nudge-left', '.': 'nudge-right',
  arrowleft: 'step-back', arrowright: 'step-forward', arrowup: 'prev-edit', arrowdown: 'next-edit',
  home: 'go-start', end: 'go-end', backspace: 'ripple-delete', delete: 'ripple-delete', escape: 'escape',
};
const SHIFT = {
  arrowleft: 'step-back-10', arrowright: 'step-forward-10', ',': 'nudge-left-10', '<': 'nudge-left-10', '.': 'nudge-right-10', '>': 'nudge-right-10',
  backspace: 'lift', delete: 'lift', z: 'zoom-fit',
};
const CMD = { b: 'blade-at-playhead', z: 'undo', '=': 'zoom-in', '+': 'zoom-in', '-': 'zoom-out', a: 'select-all', o: 'open-episode', i: 'import-media', e: 'export', t: 'add-text' };
const CMD_SHIFT = { b: 'blade-all-at-playhead', z: 'redo', '=': 'zoom-in', '+': 'zoom-in', '_': 'zoom-out', '-': 'zoom-out', r: 'reveal-in-finder' };

/**
 * The command for a key event, or null. ev: {key, metaKey, ctrlKey, shiftKey, altKey}. `inField`: focus is in a text
 * field, where only Escape and Cmd+Z / Shift+Cmd+Z-free keys pass to the page (the field keeps its own editing keys).
 */
export function commandFor(ev, { inField = false } = {}) {
  const key = String(ev.key ?? '').toLowerCase();
  const cmd = Boolean(ev.metaKey || ev.ctrlKey);
  if (inField) return key === 'escape' ? 'escape' : null;
  if (ev.altKey && !cmd) return key === 'x' || ev.code === 'KeyX' ? 'clear-range' : null;
  if (ev.altKey) return null;
  if (cmd && ev.shiftKey) return CMD_SHIFT[key] ?? null;
  if (cmd) return CMD[key] ?? null;
  if (ev.shiftKey) return SHIFT[key] ?? (key === ' ' ? 'play-pause' : null);
  return PLAIN[key] ?? null;
}

/** Commands that also act while the key is held (auto-repeat): stepping and nudging. Others ignore repeats. */
export const REPEATABLE = new Set(['step-back', 'step-forward', 'step-back-10', 'step-forward-10', 'nudge-left', 'nudge-right', 'nudge-left-10', 'nudge-right-10', 'prev-edit', 'next-edit']);
