// Cut.app keymap (ui/nle/keymap.js): Final Cut keys, modifiers, text fields, native menu names.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMANDS, commandFor, menuCommand, MENU_ALIASES, REPEATABLE } from '../ui/nle/keymap.js';

const k = (key, mods = {}) => commandFor({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });

test('plain Final Cut keys', () => {
  const want = {
    ' ': 'play-pause', j: 'shuttle-back', k: 'shuttle-stop', l: 'shuttle-forward', i: 'mark-in', o: 'mark-out',
    a: 'tool-select', b: 'tool-blade', t: 'tool-trim', p: 'tool-position', r: 'tool-range',
    e: 'append', w: 'insert', d: 'overwrite', q: 'connect', n: 'toggle-snapping', s: 'toggle-skimming', v: 'toggle-enabled',
    ',': 'nudge-left', '.': 'nudge-right', ArrowLeft: 'step-back', ArrowRight: 'step-forward', ArrowUp: 'prev-edit', ArrowDown: 'next-edit',
    Home: 'go-start', End: 'go-end', Backspace: 'ripple-delete', Delete: 'ripple-delete', Escape: 'escape',
  };
  for (const [key, cmd] of Object.entries(want)) assert.equal(k(key), cmd, key);
  assert.equal(k('E'), 'append', 'caps lock does not matter');
  assert.equal(k('x'), null);
});

test('modifiers: Shift, Cmd (or Ctrl), Cmd+Shift, Option', () => {
  assert.equal(k('Delete', { shiftKey: true }), 'lift');
  assert.equal(k('Backspace', { shiftKey: true }), 'lift');
  assert.equal(k('Z', { shiftKey: true }), 'zoom-fit');
  assert.equal(k('ArrowRight', { shiftKey: true }), 'step-forward-10');
  assert.equal(k('b', { metaKey: true }), 'blade-at-playhead');
  assert.equal(k('b', { ctrlKey: true }), 'blade-at-playhead');
  assert.equal(k('z', { metaKey: true }), 'undo');
  assert.equal(k('z', { metaKey: true, shiftKey: true }), 'redo');
  assert.equal(k('B', { metaKey: true, shiftKey: true }), 'blade-all-at-playhead');
  assert.equal(k('=', { metaKey: true }), 'zoom-in');
  assert.equal(k('-', { metaKey: true }), 'zoom-out');
  assert.equal(commandFor({ key: '≈', code: 'KeyX', altKey: true }), 'clear-range', 'Option+X by key code');
  assert.equal(k('b', { altKey: true, metaKey: true }), null);
});

test('in a text field only Escape reaches the editor', () => {
  assert.equal(commandFor({ key: 'e' }, { inField: true }), null);
  assert.equal(commandFor({ key: 'z', metaKey: true }, { inField: true }), null);
  assert.equal(commandFor({ key: 'Escape' }, { inField: true }), 'escape');
});

test('every key command and menu alias names a known command with a label', () => {
  const keys = 'abdeijklmnopqrstvw,.'.split('').map((c) => k(c));
  for (const c of keys) assert.ok(Object.hasOwn(COMMANDS, c), c);
  for (const [alias, cmd] of Object.entries(MENU_ALIASES)) {
    assert.ok(Object.hasOwn(COMMANDS, cmd), `${alias} -> ${cmd}`);
    assert.equal(menuCommand(alias), cmd);
  }
  assert.equal(menuCommand('undo'), 'undo');
  assert.equal(menuCommand('nope'), null);
  for (const c of REPEATABLE) assert.ok(Object.hasOwn(COMMANDS, c) || /-10$/.test(c), c);
  for (const label of Object.values(COMMANDS)) assert.ok(!/[—]/.test(label), 'no em dashes in labels');
});

test('Stream Deck menu commands (8 Dec 2026) are commands the page runs', () => {
  for (const name of ['next-take', 'previous-take', 'add-comment', 'add-marker', 'play-changed', 'ask-agent', 'approve']) {
    assert.equal(menuCommand(name), name);
  }
  assert.equal(k('m'), 'add-marker');
});
