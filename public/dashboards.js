/* Data Net Visualizer — dashboards: list, display, layout, sharing, schedules, downloads.
   Each chart arrives from the server as a model already computed for this reader (engine.js); charts.js draws it. */

const Dashboards = (() => {
  let cur = null;      // dashboard on screen
  let asUser = '';     // administrator looking with someone else's rights
  let editing = false;
  let tiles = new Map(); // item id -> { item, el, handle, out, busy }
  let seen = null, timer = null, loadNo = 0;
  const root = () => $('#dashRoot');
  const qs = extra => { const p = new URLSearchParams({ ...(asUser ? { as: asUser } : {}), ...extra }); return p.size ? `?${p}` : ''; };
  const typeLabel = t => DNVEngine.VIS.find(v => v.id === t)?.label || t;

  // ------------------------------------------------------------------ list
  async function list() {
    close();
    const me = Shell.me, all = await api('/api/dashboards'), can = me.role !== 'viewer';
    root().innerHTML = `<div class="page-in">
      <div class="page-head"><h1>Tableaux de bord</h1><span class="grow"></span>
        ${all.length > 6 ? '<input id="dbSearch" type="search" placeholder="Rechercher un tableau de bord" aria-label="Rechercher un tableau de bord">' : ''}
        ${can ? '<button id="dbNew">Nouveau tableau de bord</button>' : ''}</div>
      <div id="dbCards" class="cards"></div></div>`;
    const draw = q => {
      const l = all.filter(d => `${d.name} ${d.description} ${d.ownerName}`.toLowerCase().includes(q));
      $('#dbCards').innerHTML = l.map(d => `<a class="card" href="#/tableaux/${d.id}"><h2>${esc(d.name)}</h2>${d.description ? `<p>${esc(d.description)}</p>` : ''}
        <div class="card-foot"><span>${plural(d.charts, 'visualisation')}</span><span>${d.mine ? (d.shared ? `partagé avec ${plural(d.shared, 'destinataire')}` : 'pas encore partagé') : `par ${esc(d.ownerName || '—')}`}</span>${d.planned ? '<span>actualisation planifiée</span>' : ''}<span>modifié ${ago(d.updatedAt)}</span></div></a>`).join('')
        || `<div class="blank"><strong>${all.length ? 'Aucun résultat' : can ? 'Créez votre premier tableau de bord' : 'Aucun tableau de bord ne vous est partagé'}</strong><p>${all.length ? 'Essayez un autre mot.' : can ? 'Réunissez plusieurs visualisations sur une page, puis choisissez qui peut la consulter.' : 'Dès qu\'un tableau de bord vous sera partagé, il apparaîtra ici.'}</p></div>`;
    };
    draw('');
    if ($('#dbSearch')) $('#dbSearch').oninput = e => draw(e.target.value.trim().toLowerCase());
    if ($('#dbNew')) $('#dbNew').onclick = async () => { const d = await create(); if (d) { location.hash = `#/tableaux/${d.id}`; editing = true; } };
  }
  const create = () => modal({ title: 'Nouveau tableau de bord', ok: 'Créer', body: '<label>Nom <input name="name" maxlength="160" required autofocus></label><label>Description <span class="muted">(facultatif)</span><textarea name="description" rows="2" maxlength="1000"></textarea></label>', onSubmit: f => send('POST', '/api/dashboards', formData(f)) }).done;

  // ------------------------------------------------------------------ one dashboard
  function close() {
    clearInterval(timer); timer = null; loadNo++;
    if (seen) { seen.disconnect(); seen = null; }
    for (const t of tiles.values()) t.handle && t.handle.dispose();
    tiles = new Map(); cur = null; document.body.classList.remove('dash-editing');
  }
  async function open(id, as = '') {
    const keepEditing = editing; close(); asUser = as || ''; editing = keepEditing && !asUser;
    root().innerHTML = '<div class="page-in"><p class="muted">Chargement…</p></div>';
    try { cur = await api(`/api/dashboards/${id}${qs()}`); } catch (e) {
      root().innerHTML = `<div class="page-in"><div class="blank"><strong>${e.status === 404 ? 'Ce tableau de bord n\'existe plus' : 'Tableau de bord non disponible'}</strong><p>${esc(e.message)}</p><a class="btn-like" href="#/tableaux">Tous les tableaux de bord</a></div></div>`;
      return;
    }
    if (cur.level !== 'edit') editing = false;
    document.title = `${cur.name} — Data Net Visualizer`;
    frame(); grid();
    timer = setInterval(() => { if (!document.hidden && !editing) poll(); }, 5 * 60_000);
  }

  function frame() {
    const c = cur.can, more = cur.level === 'edit' || cur.canManage;
    root().innerHTML = `<div class="page-in dash">
      ${asUser ? `<div class="notice">Vous voyez ce tableau de bord avec les droits de <b id="asName"></b>. <a href="#/tableaux/${cur.id}">Revenir à votre vue</a></div>` : ''}
      <div class="page-head dash-head">
        <a class="icon-btn" href="#/tableaux" title="Tous les tableaux de bord" aria-label="Tous les tableaux de bord"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></a>
        <div class="dash-title">${editing ? `<input id="dName" value="${esc(cur.name)}" maxlength="160" aria-label="Nom"><input id="dDesc" value="${esc(cur.description)}" maxlength="1000" placeholder="Description (facultatif)" aria-label="Description">` : `<h1>${esc(cur.name)}</h1>${cur.description ? `<p>${esc(cur.description)}</p>` : ''}`}<p class="dash-meta" id="dMeta"></p></div>
        <div class="dash-actions">
          ${editing ? '<button class="ghost" id="dText">Ajouter un texte</button><button class="ghost" id="dAdd">Ajouter une visualisation</button><button id="dDone">Terminer</button>' : `
          ${c.refresh ? '<button class="ghost" id="dRefresh" title="Télécharger les nouveautés depuis les plateformes, pour tous les lecteurs">Actualiser</button>' : ''}
          ${c.export ? '<div class="menu"><button class="ghost" id="dDown" aria-haspopup="true">Télécharger ▾</button><div class="menu-list" id="dDownMenu" hidden><button data-k="pdf">Document PDF</button><button data-k="xlsx">Excel, une feuille par visualisation</button></div></div>' : ''}
          ${c.schedule ? '<button class="ghost" id="dPlan">Planifier</button>' : ''}
          ${c.share ? '<button class="ghost" id="dShare">Partager</button>' : ''}
          ${cur.level === 'edit' ? '<button class="ghost" id="dEdit">Modifier</button>' : ''}
          <button class="icon-btn" id="dFull" title="Plein écran" aria-label="Plein écran"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button>
          ${more && !asUser ? `<div class="menu"><button class="icon-btn" id="dMore" aria-label="Autres actions" aria-haspopup="true"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg></button><div class="menu-list" id="dMoreMenu" hidden><button data-m="copy">Dupliquer</button>${Shell.me.role === 'admin' ? '<button data-m="as">Voir en tant que…</button>' : ''}${cur.canManage ? '<button data-m="delete" class="danger">Supprimer</button>' : ''}</div></div>` : ''}`}
        </div></div>
      <div id="dGrid" class="dgrid"></div></div>`;
    const on = (id, fn) => { const b = $(id); if (b) b.onclick = guard(fn); };
    const menu = (b, m) => { const x = $(b); if (x) x.onclick = () => ($(m).hidden = !$(m).hidden); };
    menu('#dDown', '#dDownMenu'); menu('#dMore', '#dMoreMenu');
    on('#dEdit', () => setEditing(true)); on('#dDone', () => setEditing(false)); on('#dAdd', addChart); on('#dText', addText); on('#dRefresh', refresh); on('#dPlan', () => planDialog(cur.id)); on('#dShare', shareDialog);
    on('#dFull', () => (document.fullscreenElement ? document.exitFullscreen() : root().requestFullscreen()));
    $$('#dDownMenu [data-k]').forEach(b => (b.onclick = guard(async () => { $('#dDownMenu').hidden = true; await downloadAll(b.dataset.k); })));
    $$('#dMoreMenu [data-m]').forEach(b => (b.onclick = guard(async () => { $('#dMoreMenu').hidden = true; await ({ copy, delete: remove, as: viewAs })[b.dataset.m](); })));
    for (const id of ['#dName', '#dDesc']) if ($(id)) $(id).onchange = guard(async () => { await saveLayout({ name: $('#dName').value, description: $('#dDesc').value }); });
    if (asUser) api('/api/users').then(r => { const u = r.users.find(x => x.id === asUser); if (u && $('#asName')) $('#asName').textContent = `${u.name} (${r.roles[u.role].toLowerCase()})`; }).catch(() => {});
    meta();
  }
  function meta() {
    const outs = [...tiles.values()].map(t => t.out).filter(o => o && o.checkedAt), el = $('#dMeta');
    if (!el) return;
    const oldest = outs.length ? Math.min(...outs.map(o => o.checkedAt)) : 0, plan = cur.schedules[0];
    el.textContent = [oldest && `Données vérifiées ${ago(oldest)}`, plan ? `actualisation ${plan.text}` : cur.planned ? 'actualisation planifiée' : '', outs.some(o => o.limited) && 'limité aux données qui vous sont attribuées'].filter(Boolean).join(' · ');
  }
  function setEditing(v) { editing = v; document.body.classList.toggle('dash-editing', v); frame(); grid(); }

  // ------------------------------------------------------------------ grid
  function grid() {
    for (const t of tiles.values()) t.handle && t.handle.dispose();
    const old = tiles; tiles = new Map(); loadNo++;
    if (seen) seen.disconnect();
    document.body.classList.toggle('dash-editing', editing);
    const g = $('#dGrid'); g.innerHTML = '';
    if (!cur.items.length) {
      g.innerHTML = `<div class="blank"><strong>Ce tableau de bord est vide</strong><p>${cur.level === 'edit' ? 'Ajoutez des visualisations enregistrées, ou créez-en dans l\'explorateur avec « Ajouter à un tableau de bord ».' : 'Son auteur n\'y a encore rien placé.'}</p>${cur.level === 'edit' ? '<button id="dFirst">Ajouter une visualisation</button>' : ''}</div>`;
      if ($('#dFirst')) $('#dFirst').onclick = guard(async () => { if (!editing) setEditing(true); await addChart(); });
      return;
    }
    // charts are asked for when they come near the screen
    seen = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { seen.unobserve(e.target); load(tiles.get(e.target.dataset.id)); } }), { rootMargin: '400px' });
    for (const item of cur.items) {
      const el = document.createElement('section');
      el.className = `tile${item.visId ? '' : ' tile-text'}`; el.dataset.id = item.id;
      const t = { item, el, handle: null, out: old.get(item.id)?.out || null };
      tiles.set(item.id, t); size(t); g.appendChild(el); chrome(t);
      if (item.visId) { if (t.out) paint(t); else seen.observe(el); }
    }
  }
  const size = t => { t.el.style.setProperty('--w', t.item.w); t.el.style.setProperty('--h', t.item.h); };
  const titleOf = t => t.item.title || t.out?.title || t.item.name || '';

  function chrome(t) {
    const { item } = t;
    const tools = editing
      ? `<button class="tile-btn grab" data-a="grab" title="Glisser pour déplacer" aria-label="Déplacer"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg></button><button class="tile-btn" data-a="more" aria-haspopup="true" aria-label="Taille, titre et suppression">⋯</button>`
      : item.visId ? '<button class="tile-btn" data-a="more" aria-haspopup="true" aria-label="Actions">⋯</button>' : '';
    if (!item.visId) {
      t.el.innerHTML = `<div class="tile-head">${item.title ? `<h2>${esc(item.title)}</h2>` : '<span class="grow"></span>'}<div class="menu">${tools}<div class="menu-list" hidden></div></div></div><div class="tile-note">${esc(item.text)}</div>${editing ? '<span class="resize" title="Glisser pour redimensionner"></span>' : ''}`;
    } else {
      t.el.innerHTML = `<div class="tile-head"><div class="tile-names"><h2></h2><p></p></div><div class="menu">${tools}<div class="menu-list" hidden></div></div></div><div class="tile-body"><div class="skeleton" aria-label="Chargement"></div></div>${editing ? '<span class="resize" title="Glisser pour redimensionner"></span>' : ''}`;
      heads(t);
    }
    const m = $('.menu-list', t.el), more = $('[data-a=more]', t.el);
    if (more) more.onclick = () => { if (!m.hidden) { m.hidden = true; return; } m.innerHTML = editing ? editMenu(t) : viewMenu(t); m.hidden = false; $$('button', m).forEach(b => (b.onclick = guard(async () => { m.hidden = true; await tileAction(t, b.dataset.t, b.dataset.v); }))); };
    const grab = $('[data-a=grab]', t.el); if (grab) grab.onpointerdown = e => drag(e, t);
    const rs = $('.resize', t.el); if (rs) rs.onpointerdown = e => resize(e, t);
  }
  function heads(t) {
    $('h2', t.el).textContent = titleOf(t);
    const p = $('.tile-names p', t.el), o = t.out;
    p.textContent = o?.subtitle || ''; p.title = o?.subtitle || '';
    const old = $('.tile-flag', t.el); if (old) old.remove();
    const flag = o?.error ? ['dernière valeur connue', `${o.error} Résultat affiché : celui du ${whenText(o.checkedAt)}.`] : o?.note ? ['incomplet', o.note] : null;
    if (flag) { const s = document.createElement('span'); s.className = 'tile-flag'; s.textContent = `⚠ ${flag[0]}`; s.title = flag[1]; $('.tile-names', t.el).appendChild(s); }
  }

  async function load(t, { silent = false, wait = false } = {}) {
    if (!t || t.busy) return;
    const no = loadNo; t.busy = true;
    try {
      const out = await api(`/api/dashboards/${cur.id}/items/${t.item.id}${qs(wait ? { wait: '1' } : {})}`);
      if (no !== loadNo) return;
      const strip = o => o && { m: o.model, p: o.problem, e: o.error, n: o.note, s: o.subtitle, t: o.title };
      const changed = !t.out || !same(strip(t.out), strip(out));
      t.out = out;
      if (changed || !silent) paint(t);
      meta();
      if (out.refreshing && !wait) { t.busy = false; load(t, { silent: true, wait: true }); }
    } catch (e) {
      if (no !== loadNo || e.status === 401 || silent) return;
      const b = $('.tile-body', t.el);
      b.innerHTML = `<div class="tile-error"><p>${esc(e.message)}</p><button type="button" class="ghost sm">Réessayer</button></div>`;
      $('button', b).onclick = () => { b.innerHTML = '<div class="skeleton"></div>'; load(t); };
    } finally { t.busy = false; }
  }
  function paint(t) {
    heads(t);
    const b = $('.tile-body', t.el);
    if (t.handle) { t.handle.dispose(); t.handle = null; }
    if (t.out.problem) { b.innerHTML = `<div class="tile-error"><p>${esc(t.out.problem)}</p></div>`; return; }
    try { t.handle = DNVCharts.draw(b, t.out.model, { compact: true }); } catch (e) { console.error(e); b.innerHTML = DNVCharts.message(`Impossible d'afficher ce graphique : ${e.message}`); return; }
    if (window.ResizeObserver) { const o = new ResizeObserver(() => t.handle && t.handle.resize()); o.observe(b); t.handle.ro = o; }
  }
  const reload = () => Promise.all([...tiles.values()].filter(t => t.item.visId && t.out).map(t => load(t, { silent: true })));
  // the layout may have been changed by someone else, and the data refreshed
  const poll = async () => { try { const d = await api(`/api/dashboards/${cur.id}${qs({ poll: '1' })}`); if (d.updatedAt !== cur.updatedAt) { cur = d; frame(); grid(); } else { cur = d; await reload(); } } catch { /* next time */ } };

  // ------------------------------------------------------------------ actions on one chart
  const viewMenu = t => {
    const ok = t.out?.model, c = cur.can, img = ok && t.handle?.toCanvas;
    return `<button data-t="zoom">Agrandir</button>${t.item.openIn && !asUser ? '<button data-t="edit">Ouvrir dans l\'explorateur</button>' : ''}
      ${ok && c.export ? `<div class="menu-head">Télécharger</div>${img ? '<button data-t="dl" data-v="png">Image (PNG)</button>' : ''}${img && t.out.model.type !== 'map' && t.out.model.type !== 'single' ? '<button data-t="dl" data-v="svg">Image vectorielle (SVG)</button>' : ''}<button data-t="dl" data-v="pdf">PDF</button><button data-t="dl" data-v="xlsx">Excel (XLSX)</button><button data-t="dl" data-v="csv">CSV</button>` : ''}
      ${ok && c.raw ? '<div class="menu-head">Données brutes</div><button data-t="raw">Excel (XLSX)</button>' : ''}`;
  };
  const WIDTHS = [[3, 'Un quart'], [4, 'Un tiers'], [6, 'La moitié'], [8, 'Deux tiers'], [12, 'Toute la largeur']], HEIGHTS = [[5, 'Petite'], [8, 'Moyenne'], [12, 'Grande']];
  const editMenu = t => `<button data-t="title">${t.item.visId ? 'Changer le titre' : 'Modifier le texte'}</button><button data-t="move" data-v="-1">Avancer</button><button data-t="move" data-v="1">Reculer</button>
    <div class="menu-head">Largeur</div>${WIDTHS.map(([w, l]) => `<button data-t="w" data-v="${w}" class="${t.item.w === w ? 'on' : ''}">${l}</button>`).join('')}<div class="menu-head">Hauteur</div>${HEIGHTS.map(([h, l]) => `<button data-t="h" data-v="${h}" class="${t.item.h === h ? 'on' : ''}">${l}</button>`).join('')}
    <div class="menu-head"></div><button data-t="remove" class="danger">Retirer</button>`;
  const exportItem = t => ({ title: titleOf(t), subtitle: t.out?.subtitle || '', model: t.out?.model, visual: t.handle, error: t.out?.problem });
  async function tileAction(t, a, v) {
    if (a === 'dl') { await announce(v, titleOf(t)); if (!await DNVDownload.visual(v, exportItem(t), { by: Shell.me.name })) toast('Aucune donnée à exporter.', true); return; }
    if (a === 'raw') return raw(t);
    if (a === 'zoom') return zoom(t);
    if (a === 'edit') { location.hash = `#/explorer/${t.item.visId}?source=${t.item.openIn}`; return; }
    if (a === 'w' || a === 'h') { t.item[a] = Number(v); size(t); return saveLayout(); }
    if (a === 'move') { const i = cur.items.indexOf(t.item), j = i + Number(v); if (j < 0 || j >= cur.items.length) return; cur.items.splice(i, 1); cur.items.splice(j, 0, t.item); const n = tiles.get(cur.items[j + 1]?.id); $('#dGrid').insertBefore(t.el, n ? n.el : null); return saveLayout(); }
    if (a === 'title') return t.item.visId ? titleDialog(t) : textDialog(t);
    if (a === 'remove') {
      if (!await ask('Retirer du tableau de bord', t.item.visId ? `« ${titleOf(t)} » ne sera plus affichée ici. La visualisation enregistrée est conservée.` : 'Ce texte sera supprimé.', 'Retirer')) return;
      cur.items = cur.items.filter(i => i !== t.item); await saveLayout(); grid();
    }
  }
  const announce = (kind, item) => send('POST', '/api/exports', { kind, dashboardId: cur.id, item });
  async function raw(t) {
    toast('Préparation du fichier…');
    const r = await api(`/api/dashboards/${cur.id}/items/${t.item.id}/rows${qs()}`);
    if (!r.rows.length) return toast('Aucun enregistrement à exporter.', true);
    DNVDownload.saveBlob(await DNVExport.xlsx([{ name: 'Données', columns: r.columns, rows: r.rows }, { name: 'Informations', columns: [{ label: 'Élément', width: 26 }, { label: 'Détail', width: 90 }], rows: [['Visualisation', titleOf(t)], ['Source et filtres', t.out?.subtitle || ''], ['Lignes', r.rows.length.toLocaleString('fr-FR')], ...(r.total > r.rows.length ? [['Attention', `Fichier limité aux ${r.rows.length.toLocaleString('fr-FR')} premières lignes sur ${r.total.toLocaleString('fr-FR')}`]] : []), ['Exporté par', Shell.me.name], ['Exporté le', new Date().toLocaleString('fr-FR')]] }]), DNVDownload.fileName(`${titleOf(t)} données`, 'xlsx'));
    if (r.total > r.rows.length) toast(`Fichier limité aux ${r.rows.length.toLocaleString('fr-FR')} premières lignes sur ${r.total.toLocaleString('fr-FR')}.`, true);
  }
  function zoom(t) {
    if (!t.out?.model) return;
    const d = modal({ title: titleOf(t), ok: null, cancel: 'Fermer', body: `<p class="muted">${esc(t.out.subtitle || '')}</p><div class="zoom"></div>` });
    d.classList.add('modal-full');
    const h = DNVCharts.draw($('.zoom', d), t.out.model);
    requestAnimationFrame(() => h.resize());
    const on = () => h.resize(); window.addEventListener('resize', on);
    d.done.then(() => { window.removeEventListener('resize', on); h.dispose(); });
  }

  // ------------------------------------------------------------------ layout
  let saving = Promise.resolve();
  function saveLayout(patch = {}) {
    const id = cur.id;
    saving = saving.catch(() => {}).then(async () => {
      if (!cur || cur.id !== id) return;
      try {
        const d = await send('PUT', `/api/dashboards/${id}`, { ...patch, updatedAt: cur.updatedAt, items: cur.items.map(({ id: i, visId, w, h, title, text }) => ({ id: i, visId, w, h, title, ...(visId ? {} : { text }) })) });
        cur.updatedAt = d.updatedAt; cur.name = d.name; cur.description = d.description;
        for (const [k, i] of d.items.entries()) if (cur.items[k] && !cur.items[k].id) cur.items[k].id = i.id;
        const m = $('#dMeta'); if (m && editing) m.textContent = 'Modifications enregistrées';
      } catch (e) { if (e.status === 409) { toast(e.message, true); editing = false; await open(id); return; } throw e; }
    });
    return saving;
  }
  function drag(e, t) {
    if (e.button) return;
    e.preventDefault();
    const g = $('#dGrid'); t.el.classList.add('dragging'); e.target.setPointerCapture(e.pointerId);
    const move = ev => {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.tile');
      if (over && over !== t.el && over.parentElement === g) { const r = over.getBoundingClientRect(), before = ev.clientY < r.top + r.height / 2 && ev.clientX < r.left + r.width || ev.clientX < r.left + r.width / 2; g.insertBefore(t.el, before ? over : over.nextSibling); }
      if (ev.clientY < 90) window.scrollBy(0, -14); else if (ev.clientY > innerHeight - 60) window.scrollBy(0, 14);
      root().scrollBy(0, ev.clientY < 90 ? -14 : ev.clientY > innerHeight - 60 ? 14 : 0);
    };
    const up = guard(async () => {
      e.target.removeEventListener('pointermove', move); t.el.classList.remove('dragging');
      const order = $$('.tile', g).map(x => x.dataset.id), before = cur.items.map(i => i.id);
      if (same(order, before)) return;
      cur.items.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)); await saveLayout();
    });
    e.target.addEventListener('pointermove', move);
    e.target.addEventListener('pointerup', up, { once: true }); e.target.addEventListener('pointercancel', up, { once: true });
  }
  function resize(e, t) {
    e.preventDefault(); e.target.setPointerCapture(e.pointerId);
    const g = $('#dGrid'), cs = getComputedStyle(g), gap = parseFloat(cs.columnGap) || 12, col = (g.clientWidth + gap) / 12, row = (parseFloat(cs.gridAutoRows) || 40) + gap, r = t.el.getBoundingClientRect(), w0 = t.item.w, h0 = t.item.h;
    const narrow = g.clientWidth < 700; // on a phone every tile takes the whole width: only the height changes
    const move = ev => { if (!narrow) t.item.w = Math.min(12, Math.max(2, Math.round((ev.clientX - r.left + gap) / col))); t.item.h = Math.min(24, Math.max(3, Math.round((ev.clientY - r.top + gap) / row))); size(t); };
    const up = guard(async () => { e.target.removeEventListener('pointermove', move); if (t.item.w !== w0 || t.item.h !== h0) await saveLayout(); });
    e.target.addEventListener('pointermove', move);
    e.target.addEventListener('pointerup', up, { once: true }); e.target.addEventListener('pointercancel', up, { once: true });
  }
  async function titleDialog(t) {
    const v = await modal({ title: 'Titre affiché', body: `<label>Titre <input name="title" maxlength="200" value="${esc(t.item.title)}" placeholder="${esc(t.out?.title || t.item.name)}"></label><p class="muted">Laissez vide pour reprendre le titre de la visualisation.</p>`, onSubmit: f => ({ title: formData(f).title.trim() }) }).done;
    if (!v) return;
    t.item.title = v.title; if (t.out) t.out.title = v.title || t.item.name; heads(t); await saveLayout();
  }
  const textForm = i => `<label>Titre <span class="muted">(facultatif)</span><input name="title" maxlength="200" value="${esc(i.title || '')}"></label><label>Texte <textarea name="text" rows="6" maxlength="5000" required>${esc(i.text || '')}</textarea></label>`;
  async function textDialog(t) {
    const v = await modal({ title: 'Modifier le texte', body: textForm(t.item), onSubmit: formData }).done;
    if (!v) return;
    Object.assign(t.item, { title: v.title.trim(), text: v.text }); chrome(t); await saveLayout();
  }
  async function addText() {
    const v = await modal({ title: 'Ajouter un texte', ok: 'Ajouter', body: textForm({}), onSubmit: formData }).done;
    if (!v) return;
    cur.items.push({ id: '', visId: null, w: 12, h: 3, title: v.title.trim(), text: v.text }); await saveLayout(); grid();
  }
  async function addChart() {
    const lib = await api('/api/library'), used = new Set(cur.items.map(i => i.visId)), many = new Set(lib.map(v => v.sourceId)).size > 1;
    const d = modal({ title: 'Ajouter une visualisation', ok: null, cancel: 'Fermer', wide: true, body: `<input type="search" id="libQ" placeholder="Rechercher par nom, source ou auteur" aria-label="Rechercher"><ul class="pick" id="libList"></ul>` });
    const draw = () => {
      const q = $('#libQ', d).value.trim().toLowerCase(), l = lib.filter(v => `${v.name} ${v.sourceName} ${v.ownerName} ${typeLabel(v.type)}`.toLowerCase().includes(q));
      $('#libList', d).innerHTML = l.slice(0, 200).map(v => `<li><div><b>${esc(v.name || 'Sans nom')}</b><span class="muted">${esc([typeLabel(v.type), many && v.sourceName, v.mine ? 'par vous' : v.ownerName && `par ${v.ownerName}`, ago(v.updatedAt)].filter(Boolean).join(' · '))}</span></div><button type="button" class="ghost sm" data-id="${v.id}" data-s="${v.sourceId}">${used.has(v.id) ? 'Ajouter encore' : 'Ajouter'}</button></li>`).join('')
        || `<li class="muted">${lib.length ? 'Aucun résultat.' : 'Aucune visualisation enregistrée. Créez-en une dans l\'explorateur.'}</li>`;
    };
    $('#libQ', d).oninput = draw; draw();
    $('#libList', d).onclick = guard(async e => {
      const b = e.target.closest('[data-id]'); if (!b) return;
      b.disabled = true;
      const r = await send('POST', `/api/dashboards/${cur.id}/items`, { visId: b.dataset.id, sourceId: b.dataset.s });
      cur = { ...r }; used.add(b.dataset.id); b.textContent = 'Ajoutée'; grid();
    });
  }

  // ------------------------------------------------------------------ from the explorer: "Ajouter à un tableau de bord"
  const pin = guard(async () => {
    if (!lastModel) return toast('Créez d\'abord un graphique.', true);
    const saved = await save(false);
    if (!saved) return;
    const l = (await api('/api/dashboards')).filter(d => d.level === 'edit');
    const id = await modal({
      title: 'Ajouter à un tableau de bord', ok: 'Ajouter',
      body: `<div class="radios">${l.map((d, i) => `<label><input type="radio" name="d" value="${d.id}" ${i ? '' : 'checked'}> ${esc(d.name)}</label>`).join('')}<label><input type="radio" name="d" value="" ${l.length ? '' : 'checked'}> Nouveau tableau de bord</label></div><label id="pinNew">Nom du nouveau tableau de bord <input name="name" maxlength="160"></label>`,
      onSubmit: async f => {
        const v = formData(f), did = v.d || (await send('POST', '/api/dashboards', { name: v.name })).id;
        await send('POST', `/api/dashboards/${did}/items`, { visId: saved.id, sourceId: explorerSource });
        return did;
      },
    }).done;
    if (id) { toast('Visualisation ajoutée'); location.hash = `#/tableaux/${id}`; }
  });

  // ------------------------------------------------------------------ dashboard actions
  async function refresh() {
    const b = $('#dRefresh'); b.disabled = true; b.textContent = 'Actualisation…';
    try {
      const r = await send('POST', `/api/dashboards/${cur.id}/refresh`);
      await reload(); meta();
      toast(r.status === 'ok' ? 'Données à jour' : `Actualisation incomplète : ${r.errors[0]}`, r.status !== 'ok');
    } finally { if ($('#dRefresh')) { $('#dRefresh').disabled = false; $('#dRefresh').textContent = 'Actualiser'; } }
  }
  async function downloadAll(kind) {
    if (!cur.items.some(i => i.visId)) return toast('Ce tableau de bord est vide.', true);
    toast('Préparation du fichier…');
    await announce(kind, 'tableau de bord entier');
    // charts never scrolled to are not loaded yet
    for (const t of tiles.values()) if (t.item.visId && !t.out) { seen.unobserve(t.el); await load(t); }
    const items = cur.items.map(i => { const t = tiles.get(i.id); return i.visId ? { ...exportItem(t), w: i.w, h: i.h, error: t.out ? t.out.problem : 'Non disponible' } : { title: i.title, text: i.text, w: i.w, h: i.h }; });
    const d = { name: cur.name, description: cur.description, items }, blob = kind === 'pdf' ? await DNVDownload.dashboardPdf(d, { by: Shell.me.name }) : await DNVDownload.dashboardXlsx(d, { by: Shell.me.name });
    if (!blob) return toast('Aucune donnée à exporter.', true);
    DNVDownload.saveBlob(blob, DNVDownload.fileName(cur.name, kind));
  }
  async function copy() { const r = await send('POST', `/api/dashboards/${cur.id}/copy`); toast(r.skipped ? `Copie créée. ${plural(r.skipped, 'visualisation')} non reprise(s) : vous n'avez pas accès à leur source.` : 'Copie créée', !!r.skipped); location.hash = `#/tableaux/${r.id}`; }
  async function remove() { if (await removeWithCheck(`/api/dashboards/${cur.id}`, 'Supprimer le tableau de bord', `« ${cur.name} » ne sera plus visible pour personne. Les visualisations enregistrées sont conservées.`)) { toast('Tableau de bord supprimé'); location.hash = '#/tableaux'; } }
  async function viewAs() {
    const { users } = await api('/api/users'), id = cur.id;
    const v = await modal({ title: 'Voir en tant que…', ok: 'Voir', body: `<p>Affiche ce tableau de bord avec les droits et les restrictions de données d'un autre compte.</p><label>Compte <select name="u">${users.filter(u => u.active && u.role !== 'admin').map(u => `<option value="${u.id}">${esc(u.name)} (${esc(u.email)})</option>`).join('')}</select></label>`, onSubmit: formData }).done;
    if (v?.u) location.hash = `#/tableaux/${id}?as=${v.u}`;
  }

  // ------------------------------------------------------------------ sharing
  async function shareDialog() {
    const [dir, grants] = await Promise.all([api('/api/directory'), api(`/api/dashboards/${cur.id}/grants`)]);
    const l = grants.map(g => ({ type: g.type, id: g.id, level: g.level, name: g.name, email: g.email, role: g.role })), id = cur.id, name = cur.name;
    const d = modal({
      title: `Partager « ${name} »`,
      body: `<label>Ajouter une personne ou un groupe <input type="search" id="shQ" placeholder="Nom, e-mail ou groupe" autocomplete="off"></label><ul class="pick small" id="shFound" hidden></ul>
        <h4>Accès</h4><ul class="pick small" id="shList"></ul>
        <p class="muted">Les lecteurs voient les graphiques calculés par le serveur, jamais les enregistrements. Si un compte est limité à certaines données (une région, un district…), les graphiques sont calculés sur ces seules données.</p>`,
      onSubmit: async () => { await send('PUT', `/api/dashboards/${id}/grants`, { grants: l.map(({ type, id: i, level }) => ({ type, id: i, level })) }); toast('Partage enregistré'); },
    });
    const who = g => (g.type === 'all' ? '<b>Tous les comptes</b><span class="muted">y compris ceux créés plus tard</span>' : g.type === 'group' ? `<b>${esc(g.name)}</b><span class="muted">groupe</span>` : `<b>${esc(g.name)}</b><span class="muted">${esc(g.email || '')}</span>`);
    const draw = () => {
      $('#shList', d).innerHTML = l.map((g, i) => `<li><div>${who(g)}</div><select data-i="${i}" aria-label="Niveau d'accès"><option value="view" ${g.level === 'view' ? 'selected' : ''}>Peut consulter</option>${g.role === 'viewer' ? '' : `<option value="edit" ${g.level === 'edit' ? 'selected' : ''}>Peut modifier</option>`}</select><button type="button" class="icon-btn" data-del="${i}" aria-label="Retirer">✕</button></li>`).join('') || '<li class="muted">Visible par vous et les administrateurs seulement.</li>';
      $$('[data-i]', d).forEach(s => (s.onchange = () => (l[s.dataset.i].level = s.value)));
      $$('[data-del]', d).forEach(b => (b.onclick = () => { l.splice(b.dataset.del, 1); draw(); }));
    };
    const find = () => {
      const q = $('#shQ', d).value.trim().toLowerCase(), has = (t, i) => l.some(g => g.type === t && g.id === i), out = [];
      if (!has('all', '') && 'tous les comptes'.includes(q)) out.push({ type: 'all', id: '', name: 'Tous les comptes' });
      for (const g of dir.groups) if (!has('group', g.id) && g.name.toLowerCase().includes(q)) out.push({ type: 'group', id: g.id, name: g.name });
      for (const u of dir.users) if (!has('user', u.id) && u.id !== Shell.me.id && `${u.name} ${u.email}`.toLowerCase().includes(q)) out.push({ type: 'user', id: u.id, name: u.name, email: u.email, role: u.role });
      const box = $('#shFound', d); box.hidden = false;
      box.innerHTML = out.slice(0, 8).map((g, i) => `<li><div>${who(g)}</div><button type="button" class="ghost sm" data-add="${i}">Ajouter</button></li>`).join('') || '<li class="muted">Aucun résultat.</li>';
      $$('[data-add]', box).forEach(b => (b.onclick = () => { l.push({ ...out[b.dataset.add], level: 'view' }); $('#shQ', d).value = ''; box.hidden = true; draw(); }));
    };
    $('#shQ', d).oninput = find; $('#shQ', d).onfocus = find; draw();
    $('#shQ', d).onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); const b = $('#shFound [data-add]', d); if (b) b.click(); } };
  }

  // ------------------------------------------------------------------ schedules (also used by admin.js)
  const DAYS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
  const STATUS = { ok: ['ok', 'Réussie'], partiel: ['warn', 'Incomplète'], erreur: ['bad', 'Échec'], interrompu: ['warn', 'Interrompue'], 'en cours': ['', 'En cours'] };
  const statusTag = s => (s ? `<span class="tag ${STATUS[s]?.[0] ?? ''}">${STATUS[s]?.[1] ?? esc(s)}</span>` : '');
  const runsTable = runs => (runs.length ? `<div class="table-wrap"><table class="list"><thead><tr><th>Début</th><th>Cible</th><th>Résultat</th><th>Durée</th><th>Détail</th></tr></thead><tbody>${runs.map(r => {
    const err = [...new Set(r.details.filter(x => x.error).map(x => x.error))], n = r.details.filter(x => !x.error), add = n.reduce((a, x) => a + (x.added || 0), 0), up = n.reduce((a, x) => a + (x.updated || 0), 0), full = n.filter(x => x.kind === 'full').length;
    return `<tr><td>${whenText(r.startedAt)}<br><span class="muted">${esc(r.cause)}</span></td><td>${esc(r.targetName)}</td><td>${statusTag(r.status)}</td><td>${r.endedAt ? `${((r.endedAt - r.startedAt) / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} s` : '—'}</td><td>${err.length ? `<span class="bad">${esc(err.join(' '))}</span>` : [`${plural(n.length, 'table')} vérifiée${n.length > 1 ? 's' : ''}`, add && `${plural(add, 'nouvelle ligne', 'nouvelles lignes')}`, up && `${plural(up, 'ligne modifiée', 'lignes modifiées')}`, full && `${plural(full, 'rechargement complet', 'rechargements complets')}`].filter(Boolean).join(', ')}</td></tr>`;
  }).join('')}</tbody></table></div>` : '<p class="muted">Aucune actualisation pour l\'instant.</p>');
  function planForm(s = {}) {
    const f = s.freq || { every: 'day', at: '06:00' }, tz = s.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    let zones = []; try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* old browser */ }
    if (!zones.includes(tz)) zones.unshift(tz);
    return `<div class="plan"><label>Fréquence <select name="every"><option value="minutes" ${f.every === 'minutes' ? 'selected' : ''}>Plusieurs fois par jour</option><option value="day" ${f.every === 'day' ? 'selected' : ''}>Chaque jour</option><option value="week" ${f.every === 'week' ? 'selected' : ''}>Certains jours de la semaine</option><option value="month" ${f.every === 'month' ? 'selected' : ''}>Chaque mois</option></select></label>
      <label data-for="minutes">Toutes les <select name="n">${[[15, '15 minutes'], [30, '30 minutes'], [60, 'heures'], [120, '2 heures'], [180, '3 heures'], [360, '6 heures'], [720, '12 heures']].map(([n, l]) => `<option value="${n}" ${f.n === n || (!f.n && n === 60) ? 'selected' : ''}>${l}</option>`).join('')}${f.n && ![15, 30, 60, 120, 180, 360, 720].includes(f.n) ? `<option value="${f.n}" selected>${f.n} minutes</option>` : ''}</select></label>
      <fieldset data-for="week" class="days"><legend>Jours</legend>${DAYS.map((d, i) => `<label><input type="checkbox" name="days" value="${i + 1}" ${(f.days || [1, 2, 3, 4, 5]).includes(i + 1) ? 'checked' : ''}> ${d}</label>`).join('')}</fieldset>
      <label data-for="month">Jour du mois <input type="number" name="day" min="1" max="31" value="${f.day || 1}"></label>
      <label data-for="day week month">Heure <input type="time" name="at" value="${f.at || '06:00'}"></label>
      <label>Fuseau horaire <select name="tz">${zones.map(z => `<option ${z === tz ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
      <label>Données à télécharger <select name="mode"><option value="auto">Seulement les nouveautés (conseillé)</option><option value="full" ${s.mode === 'full' ? 'selected' : ''}>Tout recharger à chaque fois</option></select></label></div>`;
  }
  function bindPlan(el) { const s = $('[name=every]', el), f = () => $$('[data-for]', el).forEach(x => (x.hidden = !x.dataset.for.split(' ').includes(s.value))); s.onchange = f; f(); }
  const readPlan = form => { const v = formData(form); return { freq: { every: v.every, n: Number(v.n), days: checked(form, 'days').map(Number), day: Number(v.day), at: v.at }, tz: v.tz, mode: v.mode }; };
  // s: schedule to change, or { targetType, targetId } to create one
  const planEditor = s => { const d = modal({ title: s.id ? 'Modifier la planification' : 'Nouvelle planification', body: planForm(s), onSubmit: async f => (s.id ? send('PUT', `/api/schedules/${s.id}`, readPlan(f)) : send('POST', '/api/schedules', { ...readPlan(f), targetType: s.targetType, targetId: s.targetId })) }); bindPlan(d); return d.done; };
  const plansList = (l, { target = false } = {}) => l.map(s => `<li><div><b>${esc(target ? s.targetName : s.text[0].toUpperCase() + s.text.slice(1))}</b><span class="muted">${esc([target && s.text, s.tz, s.enabled ? `prochaine : ${whenText(s.nextAt)}` : 'suspendue', s.lastAt && `dernière : ${whenText(s.lastAt)}`].filter(Boolean).join(' · '))}</span>${s.lastStatus && s.lastStatus !== 'ok' ? `<span class="bad">${esc(s.lastError || '')}${s.attempts ? ' (nouvel essai prévu)' : ''}</span>` : ''}</div>${statusTag(s.lastStatus)}
    <button type="button" class="ghost sm" data-s="${s.id}" data-a="toggle">${s.enabled ? 'Suspendre' : 'Reprendre'}</button><button type="button" class="ghost sm" data-s="${s.id}" data-a="edit">Modifier</button><button type="button" class="icon-btn" data-s="${s.id}" data-a="del" aria-label="Supprimer la planification">✕</button></li>`).join('');
  // buttons of plansList inside el; done() redraws
  function bindPlans(el, l, done) {
    $$('[data-s]', el).forEach(b => (b.onclick = guard(async () => {
      const s = l.find(x => x.id === b.dataset.s);
      if (b.dataset.a === 'toggle') await send('PUT', `/api/schedules/${s.id}`, { enabled: !s.enabled });
      else if (b.dataset.a === 'edit') { if (!await planEditor(s)) return; } else { if (!await ask('Supprimer la planification', `L'actualisation ${s.text} n'aura plus lieu.`, 'Supprimer')) return; await send('DELETE', `/api/schedules/${s.id}`); }
      await done();
    })));
  }
  async function planDialog(id) {
    const d = modal({ title: 'Actualisation planifiée', ok: null, cancel: 'Fermer', wide: true, body: '<p>Aux moments choisis, l\'application télécharge les nouvelles données depuis les plateformes et recalcule les graphiques, même si personne n\'est connecté.</p><ul class="pick" id="plList"></ul><button type="button" id="plNew">Ajouter une planification</button><h4>Dernières actualisations</h4><div id="plRuns"></div>' });
    const draw = async () => {
      const r = await api(`/api/schedules?dashboard=${id}`);
      $('#plList', d).innerHTML = plansList(r.schedules) || '<li class="muted">Aucune planification. Les données se mettent à jour quand quelqu\'un ouvre le tableau de bord.</li>';
      $('#plRuns', d).innerHTML = runsTable(r.runs); bindPlans(d, r.schedules, draw);
    };
    $('#plNew', d).onclick = guard(async () => { if (await planEditor({ targetType: 'dashboard', targetId: id })) await draw(); });
    await draw();
    await d.done; if (cur?.id === id) { cur = await api(`/api/dashboards/${id}?poll=1`); meta(); }
  }

  return { list, open, close, pin, planEditor, plansList, bindPlans, runsTable, statusTag };
})();
