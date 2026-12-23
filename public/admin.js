/* Data Net Visualizer — administration: accounts, groups, data sources, schedules, event journal, system. */

const Admin = (() => {
  const TABS = [['comptes', 'Comptes'], ['groupes', 'Groupes'], ['sources', 'Sources de données'], ['actualisations', 'Actualisations'], ['journal', 'Journal'], ['systeme', 'Système']];
  const root = () => $('#adminRoot'), pane = () => $('#adPane');
  const ROLE_HELP = { viewer: 'Consulte les tableaux de bord partagés avec lui.', editor: 'Explore les sources qui lui sont attribuées, crée des visualisations et des tableaux de bord.', admin: 'Gère les comptes, les sources, les droits et voit toutes les données.' };

  async function open(tab, q = {}) {
    const t = TABS.some(x => x[0] === tab) ? tab : 'comptes';
    document.title = 'Administration — Data Net Visualizer';
    root().innerHTML = `<div class="page-in"><nav class="tabs" aria-label="Administration">${TABS.map(([id, l]) => `<a href="#/admin/${id}" class="${id === t ? 'on' : ''}" ${id === t ? 'aria-current="page"' : ''}>${l}</a>`).join('')}</nav><section id="adPane"><p class="muted">Chargement…</p></section></div>`;
    await ({ comptes, groupes, sources, actualisations, journal, systeme })[t](q);
  }
  const head = (title, text, actions = '') => `<div class="page-head"><div><h1>${title}</h1>${text ? `<p class="lead">${text}</p>` : ''}</div><span class="grow"></span>${actions}</div>`;
  const on = (id, fn) => { const b = $(id); if (b) b.onclick = guard(fn); };
  const rowButtons = (attr, map) => $$(`[data-${attr}]`, pane()).forEach(b => (b.onclick = guard(() => map[b.dataset.a](b.dataset[attr]))));

  // ------------------------------------------------------------------ accounts
  async function comptes() {
    const [r, groups] = await Promise.all([api('/api/users'), api('/api/groups')]), gname = id => groups.find(g => g.id === id)?.name || '';
    pane().innerHTML = head('Comptes', 'Les personnes autorisées à ouvrir l\'application avec un compte Data Net Visualizer.', '<button id="uNew">Nouveau compte</button>') + `
      <div class="table-wrap"><table class="list"><thead><tr><th>Personne</th><th>Rôle</th><th>Groupes</th><th>Données</th><th>Dernière connexion</th><th></th></tr></thead><tbody>${r.users.map(u => `<tr class="${u.active ? '' : 'off'}">
        <td><b>${esc(u.name)}</b>${u.id === Shell.me.id ? ' <span class="tag">vous</span>' : ''}${u.active ? '' : ' <span class="tag bad">désactivé</span>'}${u.mustChange && u.active ? ' <span class="tag warn">mot de passe provisoire</span>' : ''}<br><span class="muted">${esc(u.email)}</span></td>
        <td>${esc(r.roles[u.role])}</td><td>${esc(u.groups.map(gname).join(', ')) || '<span class="muted">—</span>'}</td>
        <td>${u.role === 'admin' ? 'Toutes' : u.restricted || u.groups.some(g => groups.find(x => x.id === g)?.restricted) ? '<span class="tag warn">limitées</span>' : 'Selon les partages'}</td>
        <td>${ago(u.lastLoginAt)}${u.sessions ? `<br><span class="muted">${plural(u.sessions, 'appareil connecté', 'appareils connectés')}</span>` : ''}</td>
        <td class="acts"><button class="ghost sm" data-u="${u.id}" data-a="edit">Modifier</button></td></tr>`).join('')}</tbody></table></div>`;
    on('#uNew', () => userDialog(null, r, groups));
    rowButtons('u', { edit: id => userDialog(r.users.find(u => u.id === id), r, groups) });
  }

  async function userDialog(u, r, groups) {
    const self = u && u.id === Shell.me.id, role = u?.role || 'viewer';
    const d = modal({
      title: u ? u.name : 'Nouveau compte', ok: u ? 'Enregistrer' : 'Créer le compte', wide: true,
      body: `<div class="cols2"><label>Nom <input name="name" maxlength="120" value="${esc(u?.name || '')}" required></label><label>E-mail (identifiant) <input name="email" type="email" value="${esc(u?.email || '')}" required></label></div>
        <h4>Rôle</h4><div class="radios">${Object.entries(r.roles).reverse().map(([k, l]) => `<label><input type="radio" name="role" value="${k}" ${k === role ? 'checked' : ''} ${self ? 'disabled' : ''}> <span><b>${esc(l)}</b><span class="muted">${ROLE_HELP[k]}</span></span></label>`).join('')}</div>
        <h4>Privilèges</h4><div class="checks" id="uPerms"></div>
        ${groups.length ? `<h4>Groupes</h4><div class="checks inline">${groups.map(g => `<label><input type="checkbox" name="groups" value="${g.id}" ${u?.groups.includes(g.id) ? 'checked' : ''}> ${esc(g.name)}</label>`).join('')}</div>` : ''}
        ${u && !self ? `<h4>Accès</h4><label class="switch"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Compte actif</label>
          <div class="btn-row"><button type="button" class="ghost" id="uRules">Restrictions de données${u.restricted ? ` (${u.restricted})` : ''}</button><button type="button" class="ghost" id="uReset">Réinitialiser le mot de passe</button>${u.sessions ? '<button type="button" class="ghost" id="uOut">Déconnecter ses appareils</button>' : ''}<button type="button" class="ghost" id="uLog">Voir son activité</button><button type="button" class="ghost danger" id="uDel">Supprimer le compte</button></div>` : ''}`,
      onSubmit: async f => {
        const v = formData(f), perms = Object.fromEntries($$('#uPerms input', f).filter(i => !i.disabled).map(i => [i.name, i.checked]));
        const body = { name: v.name, email: v.email, perms, groups: checked(f, 'groups'), ...(self ? {} : { role: v.role }), ...(u && !self ? { active: !!v.active } : {}) };
        return u ? send('PUT', `/api/users/${u.id}`, body) : send('POST', '/api/users', body);
      },
    });
    const perms = () => { const k = self ? role : $('input[name=role]:checked', d).value; $('#uPerms', d).innerHTML = r.privileges.map(p => { const fixed = r.fixed[k].includes(p.id), val = !fixed && u && k === u.role ? u.can[p.id] : p.roles[k]; return `<label class="${fixed ? 'fixed' : ''}"><input type="checkbox" name="${p.id}" ${val ? 'checked' : ''} ${fixed ? 'disabled' : ''}> ${esc(p.label)}${fixed ? ` <span class="muted">(${val ? 'toujours pour ce rôle' : 'pas pour ce rôle'})</span>` : ''}</label>`; }).join(''); };
    $$('input[name=role]', d).forEach(i => (i.onchange = perms)); perms();
    const btn = (id, fn) => { const b = $(id, d); if (b) b.onclick = guard(fn); };
    btn('#uRules', () => rulesDialog('users', u.id, u.name));
    btn('#uReset', async () => { if (!await ask('Réinitialiser le mot de passe', `${u.name} sera déconnecté et devra utiliser un nouveau mot de passe provisoire.`, 'Réinitialiser', false)) return; const x = await send('POST', `/api/users/${u.id}/password`); d.close(); await passwordDialog(u, x.temporaryPassword); });
    btn('#uOut', async () => { const x = await send('DELETE', `/api/users/${u.id}/sessions`); toast(plural(x.closed, 'appareil déconnecté', 'appareils déconnectés')); });
    btn('#uLog', () => { d.close(); location.hash = `#/admin/journal?actor=${u.id}`; });
    btn('#uDel', async () => { if (await removeWithCheck(`/api/users/${u.id}`, 'Supprimer le compte', `${u.name} n'aura plus accès à l'application. Ses tableaux de bord et visualisations vous seront attribués.`)) { d.close(); toast('Compte supprimé'); await comptes(); } });
    const saved = await d.done;
    if (!saved) return;
    if (saved.temporaryPassword) await passwordDialog(saved, saved.temporaryPassword); else toast('Compte enregistré');
    if (self) await Shell.reload();
    if ($('#uNew')) await comptes();
  }
  const passwordDialog = (u, pw) => {
    const text = `Bonjour ${u.name},\n\nVotre accès à Data Net Visualizer est prêt :\nAdresse : ${location.origin}${location.pathname}\nIdentifiant : ${u.email}\nMot de passe provisoire : ${pw}\n\nVous choisirez votre propre mot de passe à la première connexion.`;
    const d = modal({ title: 'Mot de passe provisoire', ok: null, cancel: 'Fermer', body: `<p>Transmettez ces informations à ${esc(u.name)}. Le mot de passe ne sera plus affiché.</p><p class="secret"><code>${esc(pw)}</code></p><textarea rows="9" readonly>${esc(text)}</textarea>`, extra: '<button type="button" id="cpPw">Copier le message</button>' });
    $('#cpPw', d).onclick = () => copyText(text);
    return d.done;
  };

  // ------------------------------------------------------------------ groups
  async function groupes() {
    const [groups, r] = await Promise.all([api('/api/groups'), api('/api/users')]);
    pane().innerHTML = head('Groupes', 'Un groupe reçoit les mêmes partages et les mêmes restrictions : une région, une équipe, un partenaire…', '<button id="gNew">Nouveau groupe</button>') + (groups.length ? `
      <div class="table-wrap"><table class="list"><thead><tr><th>Groupe</th><th>Membres</th><th>Données</th><th></th></tr></thead><tbody>${groups.map(g => `<tr><td><b>${esc(g.name)}</b>${g.description ? `<br><span class="muted">${esc(g.description)}</span>` : ''}</td><td>${esc(g.members.slice(0, 5).map(i => r.users.find(u => u.id === i)?.name).join(', '))}${g.members.length > 5 ? ` et ${g.members.length - 5} autres` : ''}${g.members.length ? '' : '<span class="muted">aucun</span>'}</td><td>${g.restricted ? `<span class="tag warn">${plural(g.restricted, 'restriction')}</span>` : 'Sans restriction'}</td>
        <td class="acts"><button class="ghost sm" data-g="${g.id}" data-a="rules">Restrictions</button><button class="ghost sm" data-g="${g.id}" data-a="edit">Modifier</button><button class="icon-btn" data-g="${g.id}" data-a="del" aria-label="Supprimer le groupe">✕</button></td></tr>`).join('')}</tbody></table></div>`
      : '<div class="blank"><strong>Aucun groupe</strong><p>Créez un groupe pour partager un tableau de bord avec toute une équipe, ou pour limiter ses membres aux données de leur région.</p></div>');
    const edit = async g => {
      const ok = await modal({ title: g ? g.name : 'Nouveau groupe', ok: g ? 'Enregistrer' : 'Créer', body: `<label>Nom <input name="name" maxlength="120" value="${esc(g?.name || '')}" required></label><label>Description <span class="muted">(facultatif)</span><input name="description" maxlength="500" value="${esc(g?.description || '')}"></label><h4>Membres</h4><div class="checks scroll">${r.users.map(u => `<label><input type="checkbox" name="members" value="${u.id}" ${g?.members.includes(u.id) ? 'checked' : ''}> ${esc(u.name)} <span class="muted">${esc(u.email)}</span></label>`).join('')}</div>`,
        onSubmit: f => { const v = formData(f), b = { name: v.name, description: v.description, members: checked(f, 'members') }; return g ? send('PUT', `/api/groups/${g.id}`, b) : send('POST', '/api/groups', b); } }).done;
      if (ok) await groupes();
    };
    on('#gNew', () => edit(null));
    const get = id => groups.find(g => g.id === id);
    rowButtons('g', { edit: id => edit(get(id)), rules: async id => { if (await rulesDialog('groups', id, get(id).name)) await groupes(); }, del: async id => { if (await removeWithCheck(`/api/groups/${id}`, 'Supprimer le groupe', `Les partages et restrictions donnés à « ${get(id).name} » seront retirés. Les comptes de ses membres sont conservés.`)) await groupes(); } });
  }

  // ------------------------------------------------------------------ restrictions: rows a person or a group may see
  async function rulesDialog(kind, id, name) {
    const [rules, srcs] = await Promise.all([api(`/api/${kind}/${id}/restrictions`), api('/api/sources')]);
    const d = modal({
      title: `Données visibles par ${name}`, wide: true,
      body: `<p>Sans restriction, ${kind === 'users' ? 'ce compte voit' : 'les membres voient'} toutes les données des tableaux de bord partagés. Une restriction ne laisse passer que les enregistrements dont le champ a l'une des valeurs choisies. Le tri est fait par le serveur, sur les tableaux de bord comme dans l'explorateur.</p>
        <ul class="pick small" id="rList"></ul>
        <h4>Ajouter une restriction</h4>
        ${srcs.length ? `<div class="cols2"><label>Source <select id="rSrc"><option value="">Choisir…</option>${srcs.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label><label>Projet <select id="rProj" disabled></select></label><label>Formulaire <select id="rForm" disabled></select></label><label>Champ <select id="rField" disabled></select></label></div>
        <div id="rVals"></div>` : '<p class="muted">Ajoutez d\'abord une source de données.</p>'}`,
      onSubmit: async () => { await send('PUT', `/api/${kind}/${id}/restrictions`, { restrictions: rules }); toast('Restrictions enregistrées'); return true; },
    });
    const draw = () => {
      $('#rList', d).innerHTML = rules.map((r, i) => `<li><div><b>${esc(r.label || r.path)} : ${esc((r.names || r.values).slice(0, 8).join(', '))}${r.values.length > 8 ? ` et ${r.values.length - 8} autres` : ''}</b><span class="muted">${esc(r.sourceName)} · ${esc(r.formName || r.formId)}</span></div><button type="button" class="icon-btn" data-r="${i}" aria-label="Retirer">✕</button></li>`).join('') || '<li class="muted">Aucune restriction.</li>';
      $$('[data-r]', d).forEach(b => (b.onclick = () => { rules.splice(b.dataset.r, 1); draw(); }));
    };
    draw();
    if (!srcs.length) return d.done;
    const S = $('#rSrc', d), P = $('#rProj', d), F = $('#rForm', d), C = $('#rField', d), V = $('#rVals', d);
    const h = () => ({ headers: { 'X-Source': S.value } }), base = () => `/api/projects/${encodeURIComponent(P.value)}/forms`;
    const fill = (el, l, first) => { el.innerHTML = `<option value="">${first}</option>` + l; el.disabled = !l; };
    const reset = els => els.forEach(e => fill(e, '', ''));
    let labels = null;
    S.onchange = guard(async () => { reset([P, F, C]); V.innerHTML = ''; if (S.value) fill(P, (await api('/api/projects', h())).map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join(''), 'Choisir…'); });
    P.onchange = guard(async () => { reset([F, C]); V.innerHTML = ''; if (P.value) fill(F, (await api(base(), h())).map(f => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join(''), 'Choisir…'); });
    F.onchange = guard(async () => {
      reset([C]); V.innerHTML = ''; if (!F.value) return;
      const u = `${base()}/${encodeURIComponent(F.value)}`, [fields, lbl] = await Promise.all([api(`${u}/fields`, h()), api(`${u}/labels`, h()).catch(() => null)]); labels = lbl;
      const reps = fields.filter(f => f.repeat).map(f => f.path), name1 = f => f.name && f.system ? f.name : (m => m && (m[labels.defaultLang] || m[''] || Object.values(m)[0]))(labels?.fields?.[f.path]) || f.name;
      const l = fields.filter(f => !f.repeat && !reps.some(r => f.path.startsWith(`${r}/`)) && !['geopoint', 'geotrace', 'geoshape', 'int', 'decimal', 'date', 'dateTime', 'time', 'today', 'start', 'end', 'binary'].includes(f.type));
      const opt = f => `<option value="${esc(f.path)}" data-n="${esc(name1(f))}">${esc(name1(f))}</option>`;
      fill(C, [['Unités d\'organisation', l.filter(f => f.hierarchy)], ['Champs', l.filter(f => !f.system)], ['Métadonnées', l.filter(f => f.system && !f.hierarchy)]].filter(g => g[1].length).map(([g, x]) => `<optgroup label="${g}">${x.map(opt).join('')}</optgroup>`).join(''), 'Choisir…');
    });
    C.onchange = guard(async () => {
      V.innerHTML = ''; if (!C.value) return;
      V.innerHTML = '<p class="muted">Lecture des valeurs… (le premier chargement d\'un gros formulaire peut prendre un moment)</p>';
      const { values } = await api(`/api/sources/${S.value}/values?${new URLSearchParams({ project: P.value, form: F.value, path: C.value })}`);
      V.innerHTML = values.length ? `<input type="search" placeholder="Rechercher parmi ${values.length} valeurs" aria-label="Rechercher une valeur"><div class="checks scroll">${values.map(v => `<label><input type="checkbox" value="${esc(v.value)}" data-l="${esc(v.label)}"> ${esc(v.label)} <span class="muted">${v.count.toLocaleString('fr-FR')}</span></label>`).join('')}</div><button type="button" class="ghost" id="rAdd">Ajouter cette restriction</button>` : '<p class="muted">Ce champ n\'a aucune valeur.</p>';
      if (!values.length) return;
      $('input[type=search]', V).oninput = e => { const q = e.target.value.toLowerCase(); $$('.checks label', V).forEach(l => (l.hidden = !l.textContent.toLowerCase().includes(q))); };
      $('#rAdd', V).onclick = () => {
        const sel = $$('.checks input:checked', V); if (!sel.length) return d.fail('Cochez au moins une valeur.');
        d.fail(''); rules.push({ sourceId: S.value, sourceName: S.selectedOptions[0].textContent, projectId: P.value, formId: F.value, formName: F.selectedOptions[0].textContent, path: C.value, label: C.selectedOptions[0].dataset.n, values: sel.map(i => i.value), names: sel.map(i => i.dataset.l) });
        V.innerHTML = ''; C.value = ''; draw();
      };
    });
    return d.done;
  }

  // ------------------------------------------------------------------ data sources
  async function sources() {
    const [l, r, groups] = await Promise.all([api('/api/sources'), api('/api/users'), api('/api/groups')]);
    pane().innerHTML = head('Sources de données', 'Le serveur et le compte que l\'application utilise pour lire les données des tableaux de bord et des actualisations planifiées.', '<button id="sNew">Ajouter une source</button>') + (l.length ? `
      <div class="table-wrap"><table class="list"><thead><tr><th>Source</th><th>Serveur</th><th>Éditeurs autorisés</th><th>État</th><th></th></tr></thead><tbody>${l.map(s => `<tr><td><b>${esc(s.name)}</b><br><span class="muted">${esc(s.platformLabel)} · ${plural(s.used, 'visualisation')}</span></td><td>${esc(s.platform === 'demo' ? 'Données fictives' : s.server)}${s.login ? `<br><span class="muted">${esc(s.login)}</span>` : ''}</td>
        <td>${esc(s.grants.map(g => g.name).join(', ')) || '<span class="muted">administrateurs seulement</span>'}</td><td>${s.lastError ? `<span class="tag bad">erreur</span><br><span class="bad">${esc(s.lastError)}</span>` : `<span class="tag ok">connectée</span><br><span class="muted">${ago(s.lastOkAt)}</span>`}</td>
        <td class="acts"><button class="ghost sm" data-s="${s.id}" data-a="grants">Accès</button><button class="ghost sm" data-s="${s.id}" data-a="test">Tester</button>${s.platform === 'demo' ? '' : `<button class="ghost sm" data-s="${s.id}" data-a="edit">Modifier</button>`}<button class="icon-btn" data-s="${s.id}" data-a="del" aria-label="Supprimer la source">✕</button></td></tr>`).join('')}</tbody></table></div>`
      : '<div class="blank"><strong>Aucune source</strong><p>Ajoutez un serveur ODK Central, IASO, CommCare, DHIS2 ou mSupply. Utilisez de préférence un compte en lecture seule, créé pour l\'application.</p></div>');
    const get = id => l.find(s => s.id === id), done = async () => { await Shell.reload(); await sources(); };
    on('#sNew', async () => { if (await sourceDialog(null)) await done(); });
    rowButtons('s', {
      edit: async id => { if (await sourceDialog(get(id))) await done(); },
      test: async id => { toast('Connexion…'); try { const x = await send('POST', `/api/sources/${id}/test`); toast(`Connexion réussie (${x.account})`); } finally { await sources(); } },
      del: async id => { if (await removeWithCheck(`/api/sources/${id}`, 'Supprimer la source', `L'application ne lira plus « ${get(id).name} ». Les identifiants enregistrés sont effacés.`)) await done(); },
      grants: async id => {
        const s = get(id), has = (t, i) => s.grants.some(g => g.type === t && g.id === i), eds = r.users.filter(u => u.role === 'editor');
        const ok = await modal({ title: `Accès à « ${s.name} »`, body: `<p>Les éditeurs cochés peuvent explorer cette source : ils voient ses enregistrements, dans la limite de leurs restrictions de données. Les lecteurs n'ont pas besoin d'accès ici : il suffit de leur partager un tableau de bord.</p>
          <div class="checks"><label><input type="checkbox" name="all" ${has('all', '') ? 'checked' : ''}> Tous les éditeurs</label></div>${groups.length ? `<h4>Groupes</h4><div class="checks">${groups.map(g => `<label><input type="checkbox" name="group" value="${g.id}" ${has('group', g.id) ? 'checked' : ''}> ${esc(g.name)}</label>`).join('')}</div>` : ''}<h4>Éditeurs</h4><div class="checks scroll">${eds.map(u => `<label><input type="checkbox" name="user" value="${u.id}" ${has('user', u.id) ? 'checked' : ''}> ${esc(u.name)} <span class="muted">${esc(u.email)}</span></label>`).join('') || '<p class="muted">Aucun compte n\'a le rôle Éditeur.</p>'}</div>`,
          onSubmit: f => send('PUT', `/api/sources/${id}/grants`, { grants: [...($('[name=all]', f).checked ? [{ type: 'all' }] : []), ...checked(f, 'group').map(i => ({ type: 'group', id: i })), ...checked(f, 'user').map(i => ({ type: 'user', id: i }))] }) }).done;
        if (ok) await sources();
      },
    });
  }
  function sourceDialog(s) {
    const list = [...platformsConf().map(p => [p.id, PLATFORM_UI[p.id]?.name || p.label]), ...(config.allowDemo ? [['demo', 'Données de démonstration']] : [])];
    const d = modal({
      title: s ? s.name : 'Ajouter une source', ok: s ? 'Tester et enregistrer' : 'Tester et ajouter',
      body: `${s ? '' : `<label>Plateforme <select name="platform">${list.map(([id, l]) => `<option value="${id}">${esc(l)}</option>`).join('')}</select></label>`}<label>Nom affiché <input name="name" maxlength="120" value="${esc(s?.name || '')}" placeholder="ODK Central, enquête nationale" required></label>
        <div id="sAuth"><label><span id="sServerL"></span><input name="server" value="${esc(s?.server || '')}"></label><label><span id="sLoginL"></span><input name="login" autocomplete="off" value="${esc(s?.login || '')}"></label><label><span id="sPwL"></span><input name="password" type="password" autocomplete="new-password" placeholder="${s ? 'Inchangé' : ''}"></label><p class="muted" id="sHelp"></p></div>
        <p class="muted">Les identifiants sont chiffrés dans la base et ne sont jamais renvoyés au navigateur. Préférez un compte en lecture seule.</p>`,
      onSubmit: f => { const v = formData(f); return s ? send('PUT', `/api/sources/${s.id}`, v) : send('POST', '/api/sources', v); },
    });
    const adapt = () => {
      const p = s?.platform || $('[name=platform]', d).value, ui = PLATFORM_UI[p];
      $('#sAuth', d).hidden = !ui; if (!ui) return;
      $('#sServerL', d).textContent = ui.server; $('[name=server]', d).placeholder = ui.placeholder; $('#sLoginL', d).textContent = ui.user; $('#sPwL', d).textContent = ui.pw; $('#sHelp', d).textContent = ui.pwHelp || '';
      if (!s && !$('[name=server]', d).value) { const c = platformsConf().find(x => x.id === p); $('[name=server]', d).value = c?.defaultServer || ''; }
    };
    if (!s) $('[name=platform]', d).onchange = () => { $('[name=server]', d).value = ''; adapt(); };
    adapt();
    return d.done;
  }

  // ------------------------------------------------------------------ schedules
  async function actualisations() {
    const r = await api('/api/schedules');
    pane().innerHTML = head('Actualisations', 'Les téléchargements planifiés des données, puis le recalcul des graphiques.', '<button class="ghost" id="aNow">Tout actualiser maintenant</button><button id="aNew">Nouvelle planification</button>')
      + `${r.status.enabled ? '' : '<div class="notice">Le planificateur est arrêté (SCHEDULER=false dans la configuration du serveur).</div>'}${r.status.current ? `<div class="notice">Actualisation en cours : ${esc(r.status.current.name)}${r.status.waiting ? `, ${r.status.waiting} en attente` : ''}.</div>` : ''}
      <ul class="pick" id="aList">${Dashboards.plansList(r.schedules, { target: true }) || '<li class="muted">Aucune planification.</li>'}</ul><h2>Historique</h2>${Dashboards.runsTable(r.runs)}`;
    Dashboards.bindPlans(pane(), r.schedules, actualisations);
    on('#aNew', async () => {
      const t = await modal({ title: 'Nouvelle planification', ok: 'Continuer', body: `<label>Que faut-il actualiser ? <select name="t"><option value="">Tous les tableaux de bord</option>${r.dashboards.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></label>`, onSubmit: formData }).done;
      if (t && await Dashboards.planEditor({ targetType: t.t ? 'dashboard' : 'all', targetId: t.t })) await actualisations();
    });
    on('#aNow', async () => {
      const b = $('#aNow'); b.disabled = true; b.textContent = 'Actualisation…';
      const l = r.dashboards; let bad = 0;
      try { for (const d of l) { const x = await send('POST', `/api/dashboards/${d.id}/refresh`); if (x.status !== 'ok') bad++; } } finally { if ($('#aNow')) await actualisations(); }
      toast(bad ? `${plural(bad, 'tableau')} sur ${l.length} avec des erreurs : voir l'historique` : 'Données à jour', bad > 0);
    });
  }

  // ------------------------------------------------------------------ event journal
  const LEVEL = { ok: 'ok', refuse: 'warn', erreur: 'bad' };
  const PER = { '1': 'Dernières 24 heures', '7': '7 derniers jours', '30': '30 derniers jours', '': 'Toute la période' };
  const val = v => (v == null || v === '' ? '—' : Array.isArray(v) ? v.map(val).join(', ') || '—' : typeof v === 'object' ? Object.entries(v).map(([k, x]) => `${k.replace(/_/g, ' ')} : ${val(x)}`).join(' ; ') : typeof v === 'boolean' ? (v ? 'oui' : 'non') : String(v));
  // before → after of a change, one line per field
  const detail = d => Object.entries(d).filter(([, v]) => !(v == null || (typeof v === 'object' && !Object.keys(v).length))).map(([k, v]) => (k === 'changements'
    ? Object.entries(v).map(([f, x]) => `<dt>${esc(f.replace(/_/g, ' '))}</dt><dd>${Array.isArray(x) && x.length === 2 ? `<del>${esc(val(x[0]))}</del> → <ins>${esc(val(x[1]))}</ins>` : esc(val(x))}</dd>`).join('')
    : `<dt>${esc(k.replace(/_/g, ' '))}</dt><dd>${esc(val(v))}</dd>`)).join('');
  async function journal(q) {
    const f = { days: q.days ?? (q.actor ? '' : '7'), category: q.category || '', result: q.result || '', actor: q.actor || '', text: q.text || '', page: 0 }, PAGE = 50;
    const sum = await api('/api/events/summary');
    const params = extra => { const p = new URLSearchParams(); for (const k of ['category', 'result', 'actor', 'text']) if (f[k]) p.set(k, f[k]); if (f.days) p.set('from', Date.now() - f.days * 864e5); for (const [k, v] of Object.entries(extra)) p.set(k, v); return p; };
    pane().innerHTML = head('Journal d\'événements', 'Qui a fait quoi, quand, depuis quelle adresse et avec quel résultat.', '<button class="ghost" id="jVerify">Vérifier l\'intégrité</button><div class="menu"><button class="ghost" id="jDown" aria-haspopup="true">Télécharger ▾</button><div class="menu-list" id="jMenu" hidden><button data-k="xlsx">Excel (XLSX)</button><button data-k="csv">CSV</button></div></div>') + `
      <form class="filters" id="jForm"><label>Période <select name="days">${Object.entries(PER).sort((a, b) => (a[0] === '') - (b[0] === '') || a[0] - b[0]).map(([k, l]) => `<option value="${k}" ${k === f.days ? 'selected' : ''}>${l}</option>`).join('')}</select></label><label>Catégorie <select name="category" id="jCat"><option value="">Toutes</option></select></label><label>Résultat <select name="result" id="jRes"><option value="">Tous</option></select></label>
        <label>Auteur <select name="actor"><option value="">Tous</option>${sum.actors.map(a => `<option value="${esc(a.id)}" ${a.id === f.actor ? 'selected' : ''}>${esc(a.name || a.id)}</option>`).join('')}</select></label><label class="wide">Recherche <input type="search" name="text" value="${esc(f.text)}" placeholder="Nom, adresse IP, tableau, action…"></label></form>
      <div id="jList"></div><div class="pager" id="jPager"></div>`;
    let filled = false;
    const draw = guard(async () => {
      const r = await api(`/api/events?${params({ limit: PAGE, offset: f.page * PAGE })}`);
      if (!filled) { filled = true; for (const [id, map, v] of [['#jCat', r.categories, f.category], ['#jRes', r.results, f.result]]) { $(id).insertAdjacentHTML('beforeend', Object.entries(map).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')); $(id).value = v; } }
      $('#jList').innerHTML = r.rows.length ? `<div class="table-wrap"><table class="list journal"><thead><tr><th>Date</th><th>Auteur</th><th>Événement</th><th>Cible</th><th>Résultat</th></tr></thead><tbody>${r.rows.map(e => `<tr data-e="${e.id}" tabindex="0" aria-expanded="false"><td>${new Date(e.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td><td>${esc(e.actor_name || '—')}<br><span class="muted">${esc(e.ip)}</span></td><td>${esc(e.action[0].toUpperCase() + e.action.slice(1))}<br><span class="muted">${esc(r.categories[e.category] || e.category)}</span></td><td>${esc(e.target_name)}</td><td><span class="tag ${LEVEL[e.result] || ''}">${esc(r.results[e.result] || e.result)}</span></td></tr>
        <tr class="more" hidden><td colspan="5"><dl class="facts">${detail(e.details)}${e.ms != null ? `<dt>durée</dt><dd>${(e.ms / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} s</dd>` : ''}${e.agent ? `<dt>appareil</dt><dd>${esc(device(e.agent))}</dd>` : ''}${e.session ? `<dt>session</dt><dd>${esc(e.session)}</dd>` : ''}<dt>n° d'événement</dt><dd>${e.id}</dd></dl></td></tr>`).join('')}</tbody></table></div>` : '<div class="blank"><strong>Aucun événement</strong><p>Élargissez la période ou retirez un filtre.</p></div>';
      const toggle = tr => { const m = tr.nextElementSibling; m.hidden = !m.hidden; tr.setAttribute('aria-expanded', String(!m.hidden)); };
      $$('[data-e]', pane()).forEach(tr => { tr.onclick = () => toggle(tr); tr.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(tr); } }; });
      const last = Math.max(0, Math.ceil(r.total / PAGE) - 1);
      $('#jPager').innerHTML = `<span class="muted">${plural(r.total, 'événement')}${r.retentionDays > 0 ? `, conservés ${r.retentionDays} jours` : ''}</span><span class="grow"></span>${last ? `<button class="ghost sm" data-p="-1" ${f.page ? '' : 'disabled'}>Plus récents</button><span class="muted">page ${f.page + 1} sur ${last + 1}</span><button class="ghost sm" data-p="1" ${f.page < last ? '' : 'disabled'}>Plus anciens</button>` : ''}`;
      $$('[data-p]', pane()).forEach(b => (b.onclick = () => { f.page += Number(b.dataset.p); draw(); }));
    });
    let wait = null; const form = $('#jForm');
    form.onsubmit = e => e.preventDefault();
    form.oninput = () => { clearTimeout(wait); wait = setTimeout(() => { Object.assign(f, formData(form), { page: 0 }); draw(); }, 250); };
    on('#jDown', () => { $('#jMenu').hidden = !$('#jMenu').hidden; });
    $$('#jMenu [data-k]').forEach(b => (b.onclick = guard(async () => {
      $('#jMenu').hidden = true; toast('Préparation du fichier…');
      const rows = []; let total = 1; while (rows.length < total && rows.length < 100000) { const r = await api(`/api/events/export?${params({ offset: rows.length })}`); total = r.total; if (!r.rows.length) break; rows.push(...r.rows); }
      const cats = (await api('/api/events?limit=1')), cols = [['Date', null, 'datetime'], ['Auteur'], ['Identifiant'], ['Adresse IP'], ['Catégorie'], ['Événement'], ['Résultat'], ['Type de cible'], ['Cible'], ['Durée (ms)', true], ['Détails'], ['Appareil'], ['Session'], ['N°', true]].map(([label, num, date]) => ({ label, num: !!num, date }));
      const local = t => { const d = new Date(t); return new Date(t - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19); };
      const lines = rows.map(e => [local(e.at), e.actor_name, e.actor, e.ip, cats.categories[e.category] || e.category, e.action, cats.results[e.result] || e.result, e.target_type, e.target_name, e.ms, val(e.details), device(e.agent), e.session, e.id]);
      const name = DNVExport.fileName(`journal ${new Date().toISOString().slice(0, 10)}`, b.dataset.k);
      DNVExport.saveBlob(b.dataset.k === 'csv' ? DNVExport.csv([cols.map(c => c.label), ...lines]) : await DNVExport.xlsx([{ name: 'Journal', columns: cols, rows: lines }]), name);
    })));
    on('#jVerify', async () => { const r = await send('POST', '/api/events/verify'); if (r.ok) toast(`Journal intact : ${plural(r.checked, 'événement vérifié', 'événements vérifiés')}`); else await modal({ title: 'Journal modifié', ok: null, cancel: 'Fermer', body: `<p>Le journal ne correspond plus à ce que l'application a écrit${r.brokenAt ? `, à partir de l'événement n° ${r.brokenAt.id} (${whenText(r.brokenAt.at)})` : ' : des événements récents ont été retirés'}. Des lignes ont été changées ou supprimées directement dans la base, ou la clé de l'application (APP_SECRET ou data/secret.key) a changé.</p>` }).done; });
    await draw();
  }

  // ------------------------------------------------------------------ system
  async function systeme() {
    const s = await api('/api/system'), c = s.database.counts;
    pane().innerHTML = head('Système', `Version ${esc(s.version)}, démarrée ${ago(s.startedAt)}.`) + `
      <div class="cols2 facts-cols"><section><h2>Base de données</h2><dl class="facts"><dt>Taille</dt><dd>${mb(s.database.size)}</dd>${Object.entries({ comptes: 'Comptes', groupes: 'Groupes', sources: 'Sources', visualisations: 'Visualisations', tableaux: 'Tableaux de bord', planifications: 'Planifications', evenements: 'Événements du journal' }).map(([k, l]) => `<dt>${l}</dt><dd>${c[k].toLocaleString('fr-FR')}</dd>`).join('')}</dl>
        <p class="muted">Une copie est faite chaque jour, les ${s.database.keep} dernières sont gardées. Dernière : ${s.database.backups[0] ? esc(s.database.backups[0].name) : 'aucune'}.</p><button class="ghost" id="syB">Télécharger une sauvegarde</button></section>
      <section><h2>Données téléchargées</h2><dl class="facts"><dt>Tables en cache</dt><dd>${s.cache.entries.toLocaleString('fr-FR')}</dd><dt>Sur le disque</dt><dd>${mb(s.cache.diskBytes)} sur ${mb(s.cache.diskMax)}</dd><dt>En mémoire</dt><dd>${mb(s.cache.memBytes)} sur ${mb(s.cache.memMax)}</dd></dl>
        <h2>Sécurité</h2><dl class="facts"><dt>Clé de chiffrement</dt><dd>${s.keyOrigin === 'APP_SECRET' ? 'fournie par APP_SECRET' : 'fichier data/secret.key'}</dd><dt>Connexion avec un compte de plateforme</dt><dd>${s.platformLogin ? 'autorisée' : 'désactivée'}</dd><dt>Données de démonstration</dt><dd>${s.demo ? 'proposées' : 'désactivées'}</dd></dl>
        ${s.keyOrigin === 'APP_SECRET' ? '' : '<p class="muted">La sauvegarde de la base ne contient pas la clé de chiffrement. Conservez aussi data/secret.key, sinon les identifiants des sources seront à ressaisir après une restauration.</p>'}</section></div>`;
    on('#syB', async () => {
      const r = await fetch('/api/system/backup'); if (!r.ok) throw new Error('Sauvegarde impossible.');
      DNVExport.saveBlob(await r.blob(), (r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'datanet.db.gz');
    });
  }

  return { open };
})();
