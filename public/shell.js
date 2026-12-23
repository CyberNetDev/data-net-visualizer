/* Data Net Visualizer — pages of the application's own accounts: navigation, addresses, "Mon compte",
   and the small tools shared by dashboards.js and admin.js. Uses $, $$, api, esc, toast from app.js.
   What is hidden here is also refused by the server: the page only avoids offering dead ends. */

const send = (method, path, body = {}) => api(path, { method, body: JSON.stringify(body) });
const whenText = t => (t ? new Date(t).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const ago = t => { if (!t) return 'jamais'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'à l\'instant' : s < 3600 ? `il y a ${Math.round(s / 60)} min` : s < 86400 ? `il y a ${Math.round(s / 3600)} h` : s < 86400 * 7 ? `il y a ${Math.round(s / 86400)} j` : new Date(t).toLocaleDateString('fr-FR'); };
const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString('fr-FR')} ${n > 1 ? many : one}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const mb = b => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024)).toLocaleString('fr-FR')} ko` : `${(b / 1048576).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`);

// Dialog: modal({ title, body: html, wide, buttons: [{ label, kind, value }] }) → element with .done (promise of the
// value of the button used, null when closed). onSubmit(form) may throw: the message is shown and the dialog stays.
function modal({ title, body, wide = false, ok = 'Enregistrer', cancel = 'Annuler', danger = false, onSubmit = null, extra = '' }) {
  const d = document.createElement('dialog');
  d.className = `modal${wide ? ' modal-wide' : ''}`;
  d.innerHTML = `<form method="dialog"><header><h3>${esc(title)}</h3><button type="button" class="icon-btn" data-x aria-label="Fermer">✕</button></header>
    <div class="modal-body">${body}</div><p class="form-error" role="alert" hidden></p>
    <footer>${extra}<span class="grow"></span>${cancel ? `<button type="button" class="ghost" data-x>${esc(cancel)}</button>` : ''}${ok ? `<button type="submit" class="${danger ? 'danger-fill' : ''}">${esc(ok)}</button>` : ''}</footer></form>`;
  document.body.appendChild(d);
  let value = null;
  d.done = new Promise(resolve => d.addEventListener('close', () => { d.remove(); resolve(value); }));
  d.finish = v => { value = v; d.close(); };
  d.fail = m => { const e = $('.form-error', d); e.textContent = m; e.hidden = !m; };
  $$('[data-x]', d).forEach(b => (b.onclick = () => d.close()));
  $('form', d).addEventListener('submit', async e => {
    e.preventDefault();
    const b = $('footer button[type=submit]', d); if (b) b.disabled = true;
    d.fail('');
    try { d.finish(onSubmit ? (await onSubmit($('form', d))) ?? true : true); } catch (err) { if (err.status !== 401) d.fail(err.message); } finally { if (b) b.disabled = false; }
  });
  d.showModal();
  return d;
}
const ask = (title, text, ok = 'Confirmer', danger = true) => modal({ title, body: `<p>${esc(text)}</p>`, ok, danger }).done;
// a request the server wants confirmed (409 with confirm) is asked again with ?force=1
async function removeWithCheck(path, title, text, ok = 'Supprimer') {
  if (!await ask(title, text, ok)) return false;
  try { await send('DELETE', path); } catch (e) { if (!e.confirm) throw e; if (!await ask(title, `${e.message} Continuer ?`, ok)) return false; await send('DELETE', `${path}?force=1`); }
  return true;
}
const formData = form => Object.fromEntries(new FormData(form));
const checked = (root, name) => $$(`input[name="${name}"]:checked`, root).map(i => i.value);
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { if (e.status !== 401) { console.error(e); toast(e.message, true); } return undefined; } };
async function copyText(text) { try { await navigator.clipboard.writeText(text); toast('Copié'); } catch { toast('Copie impossible : sélectionnez le texte', true); } }
// menus "▾": one open at a time, closed by a click elsewhere or Escape
document.addEventListener('click', e => { for (const m of document.querySelectorAll('.menu-list:not([hidden])')) if (!m.parentElement.contains(e.target)) m.hidden = true; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') for (const m of document.querySelectorAll('.menu-list:not([hidden])')) m.hidden = true; });

const Shell = (() => {
  let me = null, explorerReady = false;
  const roots = () => ({ tableaux: $('#dashRoot'), explorer: $('#appRoot'), admin: $('#adminRoot') });

  function show(name) {
    for (const [k, el] of Object.entries(roots())) el.hidden = k !== name;
    $$('.main-nav a').forEach(a => { const on = a.dataset.nav === name; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    if (name !== 'tableaux') Dashboards.close();
  }

  // #/tableaux, #/tableaux/<id>[?as=<compte>], #/explorer[/<visualisation>][?source=<id>], #/admin/<onglet>
  const route = guard(async () => {
    if (!me) return;
    const [path, query] = location.hash.replace(/^#\/?/, '').split('?'), [view, id] = path.split('/'), q = Object.fromEntries(new URLSearchParams(query));
    if (view === 'admin' && me.role === 'admin') { show('admin'); return Admin.open(id || 'comptes', q); }
    if (view === 'explorer' && me.role !== 'viewer') { show('explorer'); return openExplorer(id, q.source); }
    show('tableaux');
    document.title = 'Data Net Visualizer';
    return id ? Dashboards.open(id, q.as) : Dashboards.list();
  });

  async function openExplorer(visId, sourceId) {
    const none = !me.sources.length;
    $('#appRoot').classList.toggle('no-source', none);
    if (none) {
      $('#canvas').innerHTML = ''; $('#rowCount').textContent = '—';
      $('#empty').hidden = false;
      $('#empty').innerHTML = `<div class="welcome"><strong>Aucune source de données</strong><p>${me.role === 'admin' ? 'Ajoutez d\'abord une source : un serveur ODK Central, IASO, CommCare, DHIS2 ou mSupply et le compte à utiliser pour le lire.' : 'Aucune source de données ne vous est attribuée. Demandez à votre administrateur de vous donner accès à l\'une d\'elles.'}</p>${me.role === 'admin' ? '<div class="welcome-actions"><a class="btn-like" href="#/admin/sources">Ajouter une source</a></div>' : ''}</div>`;
      return;
    }
    const pick = me.sources.find(s => s.id === sourceId) || me.sources.find(s => s.id === (explorerSource || uiPrefs.get().source)) || me.sources[0];
    if (sourceId && pick.id !== sourceId) toast('Vous n\'avez pas accès à cette source de données.', true);
    // coming back to the explorer: what was being built is still there
    if (explorerReady && explorerSource === pick.id && !visId) { history.replaceState(null, '', visHash(state.id || '')); if (visual) visual.resize(); return; }
    await useSource(pick, visId);
  }
  async function useSource(src, visId) {
    explorerSource = src.id; explorerReady = true;
    uiPrefs.set({ source: src.id });
    $('#source').innerHTML = me.sources.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    $('#source').value = src.id;
    await startExplorer({ ...me, demo: false, platform: src.platform === 'demo' ? 'odk' : src.platform, platformLabel: src.platformLabel, features: src.features, server: src.id }, true, visId || '');
    history.replaceState(null, '', visHash(visId && state.id !== null ? visId : visId || ''));
  }

  async function start(account) {
    me = account; explorerReady = false; explorerSource = null;
    document.body.classList.add('is-local');
    $('#navbar').hidden = false; $('#sourceWrap').hidden = false; $('#btnPin').hidden = false;
    $('.main-nav [data-nav=explorer]').hidden = me.role === 'viewer';
    $('.main-nav [data-nav=admin]').hidden = me.role !== 'admin';
    $('#navName').textContent = me.name; $('#navFull').textContent = me.name; $('#navRole').textContent = `${me.roleLabel} · ${me.email}`;
    $('#navAvatar').textContent = me.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';
    $$('#downloadMenu [data-dl]').forEach(b => { if (!b.dataset.dl.startsWith('raw')) b.hidden = !me.can.export; });
    $$('#downloadMenu .menu-head:not(.raw-only)').forEach(b => (b.hidden = !me.can.export));
    if (!/^#\/(tableaux|explorer|admin)/.test(location.hash)) history.replaceState(null, '', '#/tableaux');
    await route();
  }
  function leave() {
    if (me) { me = null; Dashboards.close(); }
    document.body.classList.remove('is-local');
    for (const id of ['#navbar', '#dashRoot', '#adminRoot', '#sourceWrap', '#btnPin']) $(id).hidden = true;
    $$('#downloadMenu [data-dl], #downloadMenu .menu-head').forEach(b => (b.hidden = false));
  }

  // rights, sources and privileges may have changed
  async function reload() { me = await api('/api/me'); return me; }

  async function accountDialog() {
    const a = await api('/api/account');
    const d = modal({
      title: 'Mon compte', ok: 'Changer le mot de passe', cancel: 'Fermer',
      body: `<dl class="facts"><dt>Nom</dt><dd>${esc(a.user.name)}</dd><dt>E-mail</dt><dd>${esc(a.user.email)}</dd><dt>Rôle</dt><dd>${esc(a.user.roleLabel)}</dd></dl>
        <ul class="ticks">${a.privileges.map(p => `<li class="${p.on ? 'yes' : 'no'}">${esc(p.label)}</li>`).join('')}</ul>
        <h4>Changer de mot de passe</h4>
        <label>Mot de passe actuel <input type="password" name="current" autocomplete="current-password" required></label>
        <div class="cols2"><label>Nouveau mot de passe <input type="password" name="password" autocomplete="new-password" minlength="8" required></label><label>Confirmer <input type="password" name="again" autocomplete="new-password" required></label></div>
        <h4>Appareils connectés</h4>
        <ul class="plain">${a.sessions.map(s => `<li><b>${esc(device(s.agent))}</b>${s.current ? ' <span class="tag ok">cet appareil</span>' : ''}<br><span class="muted">${esc(s.ip)} · actif ${ago(s.seenAt)}</span></li>`).join('')}</ul>
        ${a.sessions.length > 1 ? '<button type="button" class="ghost" id="closeOthers">Déconnecter les autres appareils</button>' : ''}`,
      onSubmit: async f => {
        const v = formData(f);
        if (v.password !== v.again) throw new Error('Les deux mots de passe sont différents.');
        await send('POST', '/api/account/password', { current: v.current, password: v.password });
        toast('Mot de passe changé. Vos autres appareils ont été déconnectés.');
      },
    });
    const b = $('#closeOthers', d);
    if (b) b.onclick = guard(async () => { const r = await send('DELETE', '/api/account/sessions'); d.close(); toast(`${plural(r.closed, 'appareil déconnecté', 'appareils déconnectés')}`); });
  }

  function bind() {
    window.addEventListener('hashchange', route);
    $('#navUser').onclick = () => ($('#navMenu').hidden = !$('#navMenu').hidden);
    $('#navLogout').onclick = () => { $('#navMenu').hidden = true; history.replaceState(null, '', location.pathname); logout(); };
    $('#navAccount').onclick = guard(async () => { $('#navMenu').hidden = true; await accountDialog(); });
  }

  return { start, leave, route, bind, reload, get me() { return me; }, openSource: id => { history.replaceState(null, '', `#/explorer?source=${id}`); return guard(useSource)(me.sources.find(s => s.id === id)); } };
})();

// "Chrome · Windows" from a user agent
function device(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua.split(/[/ ]/)[0] || 'Navigateur inconnu';
  const o = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return o ? `${b} · ${o}` : b;
}
