// Director tab, P4: the Versions menu (save the cut as it is, compare, go back) and the More menu (Export .otio).
// Contract: docs/DESIGN.md "P4 contract" section 1 (versions) and 5 (.otio). Going back is one restore op = one Undo step.
// The menus open on a click and stay put; nothing moves on its own.

import { keepFocus } from './strip.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** the editor's words -> a version name the server accepts: letters, digits, . _ -, starting with a letter or digit, 60 max. */
export function versionName(text) {
  return String(text ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/^[._-]+/, '')
    .slice(0, 60);
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/**
 * createVersions(anchor, host)
 * anchor: the element the two menu buttons go into.
 * host: {api(path, body?), root(), rev() -> current rev, queue(fn) -> Promise (the director's write queue),
 *        say(text, kind?), afterRestore() -> Promise, problem(e)}
 * returns {close({refocus}), reset()}
 */
export function createVersions(anchor, host) {
  anchor.insertAdjacentHTML(
    'beforeend',
    `<div class="cut-menu" data-menu="versions">
      <button type="button" class="btn-ghost cut-menu-btn" aria-expanded="false" aria-controls="cut-versions-pop">Versions</button>
      <div class="cut-pop" id="cut-versions-pop" role="dialog" aria-label="Versions" hidden>
        <form class="cut-vsave">
          <label class="cut-vlabel" for="cut-ver-name">Save the cut as it is now</label>
          <div class="cut-vrow">
            <input id="cut-ver-name" type="text" maxlength="60" autocomplete="off" placeholder="Name, e.g. before-trim">
            <button type="submit" class="btn-primary">Save version</button>
          </div>
          <input class="cut-ver-note" type="text" maxlength="200" autocomplete="off" placeholder="Note (optional)" aria-label="Note for this version">
          <div class="cut-ver-replace" hidden></div>
        </form>
        <h4>Saved versions</h4>
        <ul class="cut-ver-list" role="list"></ul>
        <div class="cut-ver-diff" hidden></div>
      </div>
    </div>
    <div class="cut-menu" data-menu="more">
      <button type="button" class="btn-ghost cut-menu-btn" aria-expanded="false" aria-controls="cut-more-pop">More</button>
      <div class="cut-pop" id="cut-more-pop" role="dialog" aria-label="More" hidden>
        <button type="button" class="btn-ghost" data-more="otio" title="A timeline file other editors (Resolve, Premiere through OTIO) can read">Export .otio</button>
        <div class="cut-otio-out muted-meta"></div>
      </div>
    </div>`,
  );
  const menus = [...anchor.querySelectorAll('.cut-menu')];
  const vPop = anchor.querySelector('#cut-versions-pop');
  const mPop = anchor.querySelector('#cut-more-pop');
  const form = vPop.querySelector('.cut-vsave');
  const nameIn = vPop.querySelector('#cut-ver-name');
  const noteIn = vPop.querySelector('.cut-ver-note');
  const replaceBox = vPop.querySelector('.cut-ver-replace');
  const list = vPop.querySelector('.cut-ver-list');
  const diffBox = vPop.querySelector('.cut-ver-diff');
  const otioOut = mPop.querySelector('.cut-otio-out');
  let versions = [];
  let compared = null;
  const pending = new Set(); // 'save' | 'restore' | 'delete' | 'compare' | 'otio': one request of each kind at a time
  let loadSeq = 0;

  /** Run one request of a kind; a second click while it is on its way does nothing (its button shows off). */
  async function once(kind, btn, fn) {
    if (pending.has(kind)) return;
    pending.add(kind);
    if (btn) btn.disabled = true;
    try {
      await fn();
    } catch (e) {
      host.say(`That did not work: ${host.problem(e)}`, 'error');
    } finally {
      pending.delete(kind);
      if (btn?.isConnected) btn.disabled = false;
    }
  }

  function open(menu, on) {
    const btn = menu.querySelector('.cut-menu-btn');
    const pop = menu.querySelector('.cut-pop');
    pop.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    if (on) {
      // open toward the side with room (the buttons wrap to the left on narrower windows)
      pop.style.left = '';
      pop.style.right = '';
      const r = pop.getBoundingClientRect();
      if (r.left < 8) {
        pop.style.left = '0';
        pop.style.right = 'auto';
      }
    }
    if (on && menu.dataset.menu === 'versions') load();
  }
  /** Close both menus; refocus: put focus back on the button of the menu that was open. */
  function close({ refocus = false } = {}) {
    const was = menus.find((m) => !m.querySelector('.cut-pop').hidden);
    for (const m of menus) open(m, false);
    if (refocus && was) was.querySelector('.cut-menu-btn').focus({ preventScroll: true });
  }

  for (const m of menus) {
    m.querySelector('.cut-menu-btn').addEventListener('click', () => {
      const on = m.querySelector('.cut-pop').hidden;
      close();
      open(m, on);
      if (!on) return;
      // focus goes into the menu: the name box of Versions, the first action of More
      if (m.dataset.menu === 'versions') nameIn.focus({ preventScroll: true });
      else m.querySelector('.cut-pop button')?.focus({ preventScroll: true });
    });
  }
  document.addEventListener('pointerdown', (ev) => {
    if (!menus.some((m) => m.contains(ev.target))) close();
  });
  anchor.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && menus.some((m) => !m.querySelector('.cut-pop').hidden)) {
      ev.preventDefault();
      ev.stopPropagation();
      close({ refocus: true });
    }
  });

  async function load() {
    const root = host.root();
    if (!root) return;
    const seq = ++loadSeq;
    let r;
    try {
      r = await host.api(`/api/cut/versions?root=${encodeURIComponent(root)}`);
    } catch (e) {
      if (seq !== loadSeq || root !== host.root()) return;
      versions = [];
      list.innerHTML = `<li class="cut-vquiet">Could not read the versions: ${esc(host.problem(e))}</li>`;
      return;
    }
    if (seq !== loadSeq || root !== host.root()) return; // a newer list, or another episode
    versions = r.versions ?? [];
    renderList();
  }

  function renderList() {
    keepFocus(list, renderListNow);
  }
  function renderListNow() {
    if (!versions.length) {
      list.innerHTML = '<li class="cut-vquiet">None yet.</li>';
      return;
    }
    list.innerHTML = [...versions]
      .reverse()
      .map((v) => {
        if (v.error) return `<li class="cut-ver"><span class="cut-ver-name">${esc(v.name)}</span><span class="cut-verror">${esc(v.error)}</span></li>`;
        return `<li class="cut-ver${compared === v.name ? ' is-on' : ''}">
          <div class="cut-ver-text"><span class="cut-ver-name">${esc(v.name)}</span><span class="muted-meta">${esc(when(v.saved_at))}${v.note ? `, ${esc(v.note)}` : ''}</span></div>
          <div class="cut-ver-acts">
            <button type="button" class="btn-ghost-sm" data-ver="compare" data-name="${esc(v.name)}" aria-pressed="${compared === v.name}">Compare</button>
            <button type="button" class="btn-ghost-sm" data-ver="restore" data-name="${esc(v.name)}">Go back</button>
            <button type="button" class="btn-ghost-sm" data-ver="delete" data-name="${esc(v.name)}" title="Moves it to edit/versions/.trash">Remove</button>
          </div>
        </li>`;
      })
      .join('');
  }

  async function save(force = false) {
    const name = versionName(nameIn.value);
    if (!name) return host.say('Give the version a name: letters and numbers.');
    try {
      await host.api('/api/cut/version/save', { root: host.root(), name, note: noteIn.value.trim(), force, actor: 'editor' });
      replaceBox.hidden = true;
      nameIn.value = '';
      noteIn.value = '';
      host.say(`Saved version ${name}.`);
      await load();
    } catch (e) {
      if (e.code === 'E_EXISTS') {
        replaceBox.hidden = false;
        replaceBox.innerHTML = `<span>There is already a version named ${esc(name)}.</span> <button type="button" class="btn-ghost-sm" data-ver="replace">Replace it</button>`;
        return;
      }
      host.say(`Could not save the version: ${host.problem(e)}`, 'error');
    }
  }

  async function compare(name) {
    if (compared === name) {
      compared = null;
      diffBox.hidden = true;
      return renderList();
    }
    try {
      const r = await host.api(`/api/cut/version/diff?root=${encodeURIComponent(host.root())}&name=${encodeURIComponent(name)}`);
      compared = name;
      const rows = r.changes ?? [];
      diffBox.hidden = false;
      diffBox.innerHTML = `<h4>Since ${esc(name)}</h4>${rows.length ? `<ul role="list">${rows.map((c) => `<li>${esc(c.text)}</li>`).join('')}</ul>` : '<p class="cut-vquiet">The cut is the same as this version.</p>'}`;
      renderList();
    } catch (e) {
      host.say(`Could not compare: ${host.problem(e)}`, 'error');
    }
  }

  async function restore(name) {
    try {
      // through the director's write queue: it goes after the edits before it, with the rev they produced
      const root = host.root();
      const r = await host.queue(() => host.api('/api/cut/version/restore', { root, name, baseRev: host.rev(), actor: 'editor' }));
      host.say(`Went back to version ${name}. Undo brings the cut you had back.`);
      compared = null;
      diffBox.hidden = true;
      await host.afterRestore(r.rev);
      await load();
    } catch (e) {
      if (e.code === 'E_INVALID' && /already matches/.test(e.message ?? '')) return host.say(`The cut is already the same as ${name}.`);
      if (e.status === 409) {
        await host.afterRestore();
        return host.say('Someone else changed the cut just now. It is reloaded, please try again.', 'error');
      }
      host.say(`Could not go back: ${host.problem(e)}`, 'error');
    }
  }

  async function remove(name) {
    try {
      await host.api('/api/cut/version/delete', { root: host.root(), name });
      if (compared === name) {
        compared = null;
        diffBox.hidden = true;
      }
      host.say(`Removed version ${name}. It is kept in edit/versions/.trash.`);
      await load();
    } catch (e) {
      host.say(`Could not remove it: ${host.problem(e)}`, 'error');
    }
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    once('save', form.querySelector('button[type="submit"]'), () => save(false));
  });
  nameIn.addEventListener('input', () => (replaceBox.hidden = true));
  vPop.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-ver]');
    if (!b) return;
    const act = b.dataset.ver;
    if (act === 'replace') return once('save', b, () => save(true));
    if (act === 'compare') return once('compare', b, () => compare(b.dataset.name));
    if (act === 'restore') return once('restore', b, () => restore(b.dataset.name));
    if (act === 'delete') return once('delete', b, () => remove(b.dataset.name));
  });

  mPop.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-more="otio"]');
    if (!b) return;
    once('otio', b, async () => {
      otioOut.textContent = 'Writing...';
      try {
        const r = await host.api('/api/cut/otio', { root: host.root() });
        otioOut.innerHTML = `Saved: <span class="cut-path">${esc(r.path ?? r.file)}</span>`;
        host.say('Exported the timeline as .otio.');
      } catch (e) {
        otioOut.textContent = '';
        host.say(`Could not export: ${host.problem(e)}`, 'error');
      }
    });
  });

  return {
    close,
    reset() {
      close();
      loadSeq++;
      versions = [];
      list.innerHTML = '';
      compared = null;
      diffBox.hidden = true;
      otioOut.textContent = '';
      replaceBox.hidden = true;
    },
  };
}
