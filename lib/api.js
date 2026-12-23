// Routes of the application's own accounts: sign-in, users, groups, sources, rights, dashboards, schedules and
// event journal. Every route checks the rights itself (accounts.js): hiding a button in the page is never the
// protection. A route is [method, path, minimum role, handler]; ':id' matches one path segment.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { httpError } = require('../connectors/common');
const { scopeOf, ensureAccess, connectorOf } = require('./datasets');
const { diff } = require('./events');

const RANK = { viewer: 1, editor: 2, admin: 3 };
const RAW_MAX = 200_000;

function openApi({ db, accounts, sources, datasets, compute, scheduler, events, limiter, setup, info }) {
  const vis = id => db.get('SELECT * FROM visualizations WHERE id = ?', id);
  const board = id => { const d = db.get('SELECT * FROM dashboards WHERE id = ?', id); if (!d) throw httpError(404, 'Tableau de bord introuvable.'); return { ...d, items: JSON.parse(d.items) }; };
  const target = d => ({ type: 'tableau', id: d.id, name: d.name });
  const need = (ok, message) => { if (!ok) throw httpError(403, message); };
  const visible = (user, id) => { const d = board(id), level = accounts.dashboardLevel(user, d); need(level, 'Ce tableau de bord n\'est pas partagé avec vous.'); return { d, level }; };
  const editable = (user, id) => { const x = visible(user, id); need(x.level === 'edit', 'Vous pouvez consulter ce tableau de bord, mais pas le modifier.'); return x.d; };
  const managed = (user, id) => { const d = board(id); need(accounts.canManage(user, d), 'Seuls le propriétaire du tableau de bord et les administrateurs peuvent faire cette action.'); return d; };
  const usable = (user, id) => { need(accounts.canUseSource(user, id), 'Vous n\'avez pas accès à cette source de données.'); return id; };
  const ownerName = id => accounts.byId(id)?.name || '';

  const me = (user, s) => ({ kind: 'local', id: user.id, name: user.name, email: user.email, role: user.role, roleLabel: accounts.ROLES[user.role], can: user.can, mustChange: user.mustChange, expiresAt: new Date(s.expiresAt).toISOString(),
    sources: user.role === 'viewer' ? [] : sources.list().filter(x => accounts.canUseSource(user, x.id)).map(x => ({ id: x.id, name: x.name, platform: x.platform, platformLabel: x.platformLabel, server: x.server, features: connectorOf({ platform: x.platform === 'demo' ? 'odk' : x.platform }).features })) });

  // ---------------------------------------------------------------- dashboards
  const clampItem = i => ({ id: String(i.id), visId: i.visId ? String(i.visId) : null, w: Math.min(12, Math.max(2, Math.round(Number(i.w) || 6))), h: Math.min(24, Math.max(2, Math.round(Number(i.h) || 8))), title: String(i.title || '').slice(0, 200), ...(i.visId ? {} : { text: String(i.text || '').slice(0, 5000) }) });
  const boardView = (user, d, level) => ({
    id: d.id, name: d.name, description: d.description, level, canManage: accounts.canManage(user, d), ownerName: ownerName(d.owner), mine: d.owner === user.id, createdAt: d.created_at, updatedAt: d.updated_at,
    can: { export: user.can.export, raw: user.can.raw, share: user.can.share && accounts.canManage(user, d), schedule: user.can.schedule && level === 'edit', refresh: level === 'edit' },
    items: d.items.map(i => {
      if (!i.visId) return i;
      const v = vis(i.visId), body = v ? JSON.parse(v.body) : {};
      return { ...i, name: v ? body.title || v.name : '', type: v?.type || '', missing: !v, openIn: v && v.source_id && accounts.canUseSource(user, v.source_id) ? v.source_id : null };
    }),
    schedules: scheduler.of(d.id).filter(s => s.enabled).map(s => ({ text: s.text, nextAt: s.nextAt })), planned: scheduler.covers(d.id),
  });
  // reader whose rights are applied; an administrator may look through someone else's eyes (?as=)
  function reader(ctx) {
    if (!ctx.q.as) return ctx.user;
    need(ctx.user.role === 'admin', 'Seul un administrateur peut voir un tableau de bord en tant qu\'un autre compte.');
    const u = accounts.byId(ctx.q.as);
    if (!u) throw httpError(404, 'Compte introuvable.');
    return u;
  }
  const rulesOf = (user, v) => { const b = JSON.parse(v.body); return accounts.rulesFor(user, v.source_id, b.projectId, b.formId); };
  function itemOf(ctx) {
    const user = reader(ctx), { d } = visible(user, ctx.id), item = d.items.find(i => i.id === ctx.params[1]);
    if (!item || !item.visId) throw httpError(404, 'Cette visualisation n\'est plus dans le tableau de bord.');
    const v = vis(item.visId);
    if (!v) throw httpError(404, 'Cette visualisation a été supprimée.');
    return { user, d, item, v };
  }

  const R = [];
  const on = (method, pattern, role, fn) => R.push({ method, role, fn, re: new RegExp(`^${pattern.replace(/:[a-z]+/g, '([\\w-]{1,64})')}$`) });

  // ---------------------------------------------------------------- own account
  on('GET', '/api/account', 'viewer', ({ user, s }) => ({ user: { name: user.name, email: user.email, roleLabel: accounts.ROLES[user.role], can: user.can, lastLoginAt: user.lastLoginAt, passwordAt: user.passwordAt }, sessions: accounts.sessions(user.id).map(x => ({ ...x, current: x.id === s.id })), privileges: Object.entries(accounts.PRIVILEGES).map(([id, p]) => ({ id, label: p.label, on: user.can[id] })) }));
  on('POST', '/api/account/password', 'viewer', async ctx => {
    const { current, password } = await ctx.body();
    limiter.check(ctx.who.ip, ctx.user.email);
    if (!(await accounts.verify(ctx.user.email, current)).user) { limiter.fail(ctx.who.ip, ctx.user.email); ctx.log({ category: 'compte', action: 'changement de mot de passe', result: 'refuse', target: { type: 'compte', id: ctx.user.id, name: ctx.user.name }, details: { raison: 'mot de passe actuel incorrect' } }); throw httpError(400, 'Le mot de passe actuel est incorrect.'); }
    if (current === password) throw httpError(400, 'Choisissez un mot de passe différent de l\'actuel.');
    await accounts.setPassword(ctx.user.id, password, { keepSession: ctx.s.id });
    ctx.log({ category: 'compte', action: 'changement de mot de passe', target: { type: 'compte', id: ctx.user.id, name: ctx.user.name } });
    return me(accounts.byId(ctx.user.id), ctx.s);
  });
  on('DELETE', '/api/account/sessions', 'viewer', ({ user, s, log }) => { const n = accounts.sessions(user.id).filter(x => x.id !== s.id).map(x => accounts.closeSession(x.id)).length; log({ category: 'connexion', action: 'fermeture des autres sessions', details: { sessions: n } }); return { closed: n }; });

  // ---------------------------------------------------------------- users
  const T = u => ({ type: 'compte', id: u.id, name: `${u.name} <${u.email}>` });
  const groupNames = ids => accounts.groups().filter(g => (ids || []).includes(g.id)).map(g => g.name);
  on('GET', '/api/users', 'admin', () => ({ users: accounts.users().map(u => ({ ...u, sessions: accounts.sessions(u.id).length, restricted: accounts.restrictions('user', u.id).length })), roles: accounts.ROLES, fixed: accounts.FIXED, privileges: Object.entries(accounts.PRIVILEGES).map(([id, p]) => ({ id, label: p.label, roles: p.roles })) }));
  on('POST', '/api/users', 'admin', async ({ body, log }) => {
    const b = await body(), password = b.password || accounts.randomPassword();
    const u = await accounts.createUser({ ...b, password });
    log({ category: 'compte', action: 'création', target: T(u), details: { role: u.role, privileges: u.can, groupes: groupNames(u.groups) } });
    return { status: 201, body: { ...u, temporaryPassword: password } }; // shown once, never stored in clear
  });
  on('PUT', '/api/users/:id', 'admin', async ({ id, user, body, log }) => {
    const before = accounts.byId(id), bg = accounts.groupsOf(id), u = accounts.updateUser(id, await body(), user.id);
    log({ category: 'compte', action: before.active && !u.active ? 'désactivation' : !before.active && u.active ? 'réactivation' : 'modification', target: T(u),
      details: { changements: diff({ ...before, privileges: before.can, groupes: groupNames(bg) }, { email: u.email, name: u.name, role: u.role, active: u.active, privileges: u.can, groupes: groupNames(u.groups) }) } });
    return u;
  });
  on('DELETE', '/api/users/:id', 'admin', ({ id, user, log }) => { const u = accounts.deleteUser(id, user.id); log({ category: 'compte', action: 'suppression', target: T(u), details: { role: u.role } }); return { ok: true }; });
  on('POST', '/api/users/:id/password', 'admin', async ({ id, user, body, log }) => {
    if (id === user.id) throw httpError(400, 'Changez votre propre mot de passe dans « Mon compte ».');
    const password = (await body()).password || accounts.randomPassword();
    await accounts.setPassword(id, password, { mustChange: true });
    log({ category: 'compte', action: 'réinitialisation du mot de passe', target: T(accounts.byId(id)) });
    return { temporaryPassword: password };
  });
  on('DELETE', '/api/users/:id/sessions', 'admin', ({ id, log }) => { const u = accounts.byId(id); if (!u) throw httpError(404, 'Compte introuvable.'); const n = accounts.closeAll(id); log({ category: 'connexion', action: 'déconnexion forcée', target: T(u), details: { sessions: n } }); return { closed: n }; });

  // ---------------------------------------------------------------- groups
  on('GET', '/api/groups', 'admin', () => accounts.groups().map(g => ({ ...g, restricted: accounts.restrictions('group', g.id).length })));
  const names = ids => ids.map(i => accounts.byId(i)?.name).filter(Boolean).sort();
  on('POST', '/api/groups', 'admin', async ({ body, log }) => { const g = accounts.saveGroup(null, { members: [], ...await body() }); log({ category: 'groupe', action: 'création', target: { type: 'groupe', id: g.id, name: g.name }, details: { membres: names(g.members) } }); return { status: 201, body: g }; });
  on('PUT', '/api/groups/:id', 'admin', async ({ id, body, log }) => {
    const before = accounts.group(id); if (!before) throw httpError(404, 'Groupe introuvable.');
    const g = accounts.saveGroup(id, await body());
    log({ category: 'groupe', action: 'modification', target: { type: 'groupe', id, name: g.name }, details: { changements: diff({ nom: before.name, description: before.description }, { nom: g.name, description: g.description }), ajoutes: names(g.members.filter(m => !before.members.includes(m))), retires: names(before.members.filter(m => !g.members.includes(m))) } });
    return g;
  });
  on('DELETE', '/api/groups/:id', 'admin', ({ id, log }) => { const g = accounts.group(id); if (!g) throw httpError(404, 'Groupe introuvable.'); accounts.deleteGroup(id); log({ category: 'groupe', action: 'suppression', target: { type: 'groupe', id, name: g.name }, details: { membres: names(g.members) } }); return { ok: true }; });

  // rows a user or a group is limited to
  for (const [seg, type] of [['users', 'user'], ['groups', 'group']]) {
    const who = id => { const x = type === 'user' ? accounts.byId(id) : accounts.group(id); if (!x) throw httpError(404, 'Introuvable.'); return { type: type === 'user' ? 'compte' : 'groupe', id, name: x.name }; };
    on('GET', `/api/${seg}/:id/restrictions`, 'admin', ({ id }) => { who(id); return accounts.restrictions(type, id); });
    on('PUT', `/api/${seg}/:id/restrictions`, 'admin', async ({ id, body, log }) => {
      const t = who(id), short = l => l.map(r => `${r.sourceName} · ${r.formName || r.formId} · ${r.label || r.path} : ${r.values.slice(0, 20).join(', ')}${r.values.length > 20 ? '…' : ''}`);
      const before = accounts.restrictions(type, id), after = accounts.setRestrictions(type, id, (await body()).restrictions);
      log({ category: 'droit', action: 'restrictions de données', target: t, details: { avant: short(before), apres: short(after) } });
      return after;
    });
  }
  // people and groups a dashboard can be shared with
  on('GET', '/api/directory', 'editor', ({ user }) => {
    need(user.can.share, 'Votre compte n\'a pas le privilège de partage.');
    return { users: accounts.users().filter(u => u.active).map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role })), groups: accounts.groups().map(g => ({ id: g.id, name: g.name, count: g.members.length })) };
  });

  // ---------------------------------------------------------------- data sources
  const S = s => ({ type: 'source', id: s.id, name: s.name });
  on('GET', '/api/sources', 'editor', ({ user }) => (user.role === 'admin'
    ? sources.list().map(s => ({ ...s, grants: accounts.grants('source', s.id), used: db.get('SELECT count(*) AS n FROM visualizations WHERE source_id = ?', s.id).n }))
    : sources.list().filter(s => accounts.canUseSource(user, s.id)).map(({ id, name, platform, platformLabel, server }) => ({ id, name, platform, platformLabel, server }))));
  on('POST', '/api/sources', 'admin', async ({ body, user, log }) => { const s = await sources.save(null, await body(), user.id); log({ category: 'source', action: 'création', target: S(s), details: { plateforme: s.platformLabel, serveur: s.server, identifiant: s.login } }); return { status: 201, body: s }; });
  on('PUT', '/api/sources/:id', 'admin', async ({ id, body, user, log }) => {
    const before = sources.view(id), b = await body(), s = await sources.save(id, b, user.id);
    log({ category: 'source', action: 'modification', target: S(s), details: { changements: { ...diff({ nom: before.name, serveur: before.server, identifiant: before.login }, { nom: s.name, serveur: s.server, identifiant: s.login }), ...(b.password ? { mot_de_passe: 'modifié' } : {}) } } });
    return s;
  });
  on('DELETE', '/api/sources/:id', 'admin', ({ id, q, log }) => {
    const s = sources.view(id); if (!s) throw httpError(404, 'Source introuvable.');
    const n = db.get('SELECT count(*) AS n FROM visualizations WHERE source_id = ?', id).n;
    if (n && q.force !== '1') throw Object.assign(httpError(409, `${n} visualisation(s) utilisent cette source : elles n'afficheront plus rien.`), { confirm: true });
    sources.remove(id); log({ category: 'source', action: 'suppression', target: S(s), details: { visualisations: n } }); return { ok: true };
  });
  on('POST', '/api/sources/:id/test', 'admin', async ({ id, log }) => {
    const s = sources.view(id); if (!s) throw httpError(404, 'Source introuvable.');
    const t0 = Date.now();
    try { const r = await sources.test(id); log({ category: 'source', action: 'test de connexion', target: S(s), ms: Date.now() - t0 }); return r; }
    catch (e) { log({ category: 'source', action: 'test de connexion', result: 'erreur', target: S(s), ms: Date.now() - t0, details: { erreur: e.message } }); throw e; }
  });
  const grantText = l => l.map(g => `${g.name}${g.level === 'edit' ? ' (modification)' : g.level === 'view' ? ' (lecture)' : ''}`);
  on('PUT', '/api/sources/:id/grants', 'admin', async ({ id, body, log }) => {
    const s = sources.view(id); if (!s) throw httpError(404, 'Source introuvable.');
    const before = accounts.grants('source', id), after = accounts.setGrants('source', id, (await body()).grants);
    log({ category: 'droit', action: 'accès à une source', target: S(s), details: { avant: grantText(before), apres: grantText(after) } });
    return after;
  });
  // distinct values of a field, to define a restriction
  on('GET', '/api/sources/:id/values', 'admin', ({ id, q }) => {
    if (!q.project || !q.form || !q.path || /__parent|__f\//.test(q.path)) throw httpError(400, 'Projet, formulaire et champ obligatoires.');
    return sources.use(id, sess => compute.fieldValues(sess, q.project, q.form, q.path));
  });

  // ---------------------------------------------------------------- dashboards
  on('GET', '/api/dashboards', 'viewer', ctx => {
    const user = reader(ctx);
    return db.all('SELECT * FROM dashboards ORDER BY name COLLATE NOCASE').map(d => ({ d, level: accounts.dashboardLevel(user, d) })).filter(x => x.level)
      .map(({ d, level }) => { const items = JSON.parse(d.items); return { id: d.id, name: d.name, description: d.description, level, mine: d.owner === user.id, ownerName: ownerName(d.owner), updatedAt: d.updated_at, charts: items.filter(i => i.visId).length, types: [...new Set(items.filter(i => i.visId).map(i => vis(i.visId)?.type).filter(Boolean))].slice(0, 6), shared: accounts.canManage(user, d) ? accounts.grants('dashboard', d.id).length : undefined, planned: scheduler.covers(d.id) }; });
  });
  const boardFields = b => { const name = String(b.name || '').trim().slice(0, 160); if (!name) throw httpError(400, 'Donnez un nom au tableau de bord.'); return { name, description: String(b.description || '').trim().slice(0, 1000) }; };
  on('POST', '/api/dashboards', 'editor', async ({ user, body, log }) => {
    const { name, description } = boardFields(await body()), id = crypto.randomUUID(), t = Date.now();
    db.run('INSERT INTO dashboards (id, name, description, owner, created_at, updated_at, updated_by) VALUES (?,?,?,?,?,?,?)', id, name, description, user.id, t, t, user.id);
    const d = board(id); log({ category: 'tableau', action: 'création', target: target(d) });
    return { status: 201, body: boardView(user, d, 'edit') };
  });
  on('GET', '/api/dashboards/:id', 'viewer', ctx => {
    const user = reader(ctx), { d, level } = visible(user, ctx.id);
    if (!ctx.q.poll) ctx.log({ category: 'tableau', action: 'consultation', target: target(d), ...(ctx.q.as ? { details: { en_tant_que: user.name } } : {}) });
    return boardView(user, d, ctx.q.as && level === 'edit' ? 'view' : level);
  });
  // name, description, order, size and titles. Charts are added through /items only: an unknown one is refused.
  on('PUT', '/api/dashboards/:id', 'editor', async ({ id, user, body, log }) => {
    const d = editable(user, id), b = await body(), { name, description } = boardFields({ name: b.name ?? d.name, description: b.description ?? d.description });
    if (b.updatedAt && Number(b.updatedAt) !== d.updated_at) throw httpError(409, `Ce tableau de bord a été modifié entre-temps par ${ownerName(d.updated_by) || 'quelqu\'un d\'autre'}. Rouvrez-le avant de le modifier.`);
    let items = d.items;
    if (b.items !== undefined) {
      if (!Array.isArray(b.items) || b.items.length > 60) throw httpError(400, 'Un tableau de bord contient au plus 60 éléments.');
      const known = new Map(d.items.map(i => [i.id, i]));
      items = b.items.map(i => { const old = known.get(String(i.id)); if ((i.visId || old?.visId) && (!old || old.visId !== i.visId)) throw httpError(400, 'Visualisation inconnue dans ce tableau de bord.'); return clampItem({ ...i, id: old ? old.id : crypto.randomUUID() }); });
      if (new Set(items.map(i => i.id)).size !== items.length) throw httpError(400, 'Élément en double.');
    }
    db.run('UPDATE dashboards SET name = ?, description = ?, items = ?, updated_at = ?, updated_by = ? WHERE id = ?', name, description, JSON.stringify(items), Date.now(), user.id, id);
    const n = board(id), label = i => i.title || vis(i.visId)?.name || (i.text != null ? 'texte' : i.id);
    log({ category: 'tableau', action: 'modification', target: target(n), details: { changements: diff({ nom: d.name, description: d.description }, { nom: name, description }), retires: d.items.filter(i => !items.some(x => x.id === i.id)).map(label), elements: items.length, disposition: JSON.stringify(d.items.map(i => [i.id, i.w, i.h])) !== JSON.stringify(items.map(i => [i.id, i.w, i.h])) ? 'modifiée' : 'inchangée' } });
    return boardView(user, n, 'edit');
  });
  on('DELETE', '/api/dashboards/:id', 'editor', ({ id, user, log }) => {
    const d = managed(user, id);
    db.tx(() => { accounts.dropGrants('dashboard', id); db.run("DELETE FROM schedules WHERE target_type = 'dashboard' AND target_id = ?", id); db.run('DELETE FROM dashboards WHERE id = ?', id); });
    log({ category: 'tableau', action: 'suppression', target: target(d), details: { elements: d.items.length } });
    return { ok: true };
  });
  on('POST', '/api/dashboards/:id/copy', 'editor', async ({ id, user, body, log }) => {
    const { d } = visible(user, id);
    // a copy gives its author the hand on the charts: only those of the sources they may use are copied
    const items = d.items.filter(i => { const v = i.visId && vis(i.visId); return !i.visId || (v && v.source_id && accounts.canUseSource(user, v.source_id)); }).map(i => ({ ...i, id: crypto.randomUUID() }));
    const nid = crypto.randomUUID(), t = Date.now(), name = String((await body()).name || `${d.name} (copie)`).slice(0, 160);
    db.run('INSERT INTO dashboards (id, name, description, owner, items, created_at, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?)', nid, name, d.description, user.id, JSON.stringify(items), t, t, user.id);
    const n = board(nid); log({ category: 'tableau', action: 'copie', target: target(n), details: { origine: d.name, laisses_de_cote: d.items.length - items.length } });
    return { status: 201, body: { ...boardView(user, n, 'edit'), skipped: d.items.length - items.length } };
  });
  // Publishes a visualization. It is referenced when it belongs to an account of the application on the same
  // source; otherwise (saved by someone signed in with a platform account) it is copied, so that its author
  // cannot change afterwards what the dashboard shows with the rights of the source.
  on('POST', '/api/dashboards/:id/items', 'editor', async ({ id, user, body, log }) => {
    const d = editable(user, id), b = await body();
    if (d.items.length >= 60) throw httpError(400, 'Un tableau de bord contient au plus 60 éléments.');
    const sourceId = usable(user, String(b.sourceId || '')), v = vis(String(b.visId || ''));
    if (!v) throw httpError(404, 'Visualisation introuvable.');
    const content = JSON.parse(v.body);
    await sources.use(sourceId, async sess => {
      if (v.scope !== scopeOf(sess)) throw httpError(400, 'Cette visualisation vient d\'un autre serveur que la source choisie.');
      await ensureAccess(sess, content.projectId, content.formId);
    });
    let visId = v.id;
    const copied = v.source_id !== sourceId || !v.owner.startsWith('user:');
    if (copied) { visId = crypto.randomUUID(); db.run('INSERT INTO visualizations (id, scope, source_id, owner, owner_name, name, type, body, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', visId, v.scope, sourceId, `user:${user.id}`, user.name, v.name, v.type, v.body, Date.now()); }
    const small = ['single', 'gauge', 'bigNumberTrend'].includes(v.type);
    const item = clampItem({ id: crypto.randomUUID(), visId, w: b.w || (small ? 3 : 6), h: b.h || (small ? 6 : 8), title: '' });
    db.run('UPDATE dashboards SET items = ?, updated_at = ?, updated_by = ? WHERE id = ?', JSON.stringify([...board(id).items, item]), Date.now(), user.id, id);
    const n = board(id); log({ category: 'tableau', action: 'ajout d\'une visualisation', target: target(n), details: { visualisation: v.name, type: v.type, source: sources.view(sourceId).name, copie: copied } });
    return { status: 201, body: boardView(user, n, 'edit') };
  });
  // what a chart draws, for this reader
  on('GET', '/api/dashboards/:id/items/:item', 'viewer', async ctx => {
    const { user, d, item, v } = itemOf(ctx), rules = rulesOf(user, v);
    const out = await compute.widget(v, rules, { wait: ctx.q.wait === '1', background: !scheduler.covers(d.id) });
    return { ...out, title: item.title || JSON.parse(v.body).title || v.name, limited: rules.length > 0 || undefined };
  });
  on('GET', '/api/dashboards/:id/items/:item/rows', 'viewer', async ctx => {
    const { user, d, v } = itemOf(ctx);
    need(user.can.raw && ctx.user.can.raw, 'Votre compte n\'a pas le privilège de télécharger les données brutes.');
    if (!v.source_id) throw httpError(404, 'La source de données de cette visualisation a été supprimée.');
    const t0 = Date.now(), out = await compute.recordsOf(v, rulesOf(user, v), RAW_MAX);
    ctx.log({ category: 'export', action: 'téléchargement de données brutes', target: target(d), ms: Date.now() - t0, details: { visualisation: v.name, lignes: out.rows.length, total: out.total } });
    return out;
  });
  on('GET', '/api/dashboards/:id/grants', 'editor', ({ id, user }) => { managed(user, id); return accounts.grants('dashboard', id); });
  on('PUT', '/api/dashboards/:id/grants', 'editor', async ({ id, user, body, log }) => {
    const d = managed(user, id); need(user.can.share, 'Votre compte n\'a pas le privilège de partage.');
    const before = accounts.grants('dashboard', id), after = accounts.setGrants('dashboard', id, (await body()).grants);
    log({ category: 'droit', action: 'partage d\'un tableau de bord', target: target(d), details: { avant: grantText(before), apres: grantText(after) } });
    return after;
  });
  on('POST', '/api/dashboards/:id/refresh', 'editor', async ({ id, user, body, who }) => { const d = editable(user, id), b = await body(); return scheduler.run({ targetType: 'dashboard', targetId: d.id, mode: b.full ? 'full' : 'auto', cause: 'manuelle', who }); });

  // visualizations that can be placed on a dashboard, for every source the user may use
  on('GET', '/api/library', 'editor', ({ user }) => {
    const out = [];
    for (const s of sources.list().filter(x => accounts.canUseSource(user, x.id))) {
      const scope = s.platform === 'demo' ? 'demo' : scopeOf({ platform: s.platform, server: s.server });
      for (const v of db.all('SELECT id, name, type, owner, owner_name, source_id, updated_at FROM visualizations WHERE scope = ? AND (source_id = ? OR source_id IS NULL) ORDER BY updated_at DESC LIMIT 1000', scope, s.id)) out.push({ id: v.id, name: v.name, type: v.type, ownerName: v.owner_name, mine: v.owner === `user:${user.id}`, updatedAt: v.updated_at, sourceId: s.id, sourceName: s.name });
    }
    return out;
  });

  // the page announces a download of aggregated results (the records have their own route above)
  on('POST', '/api/exports', 'viewer', async ({ user, body, log }) => {
    need(user.can.export, 'Votre compte n\'a pas le privilège de téléchargement.');
    const b = await body(), d = b.dashboardId ? visible(user, String(b.dashboardId)).d : null;
    if (String(b.kind).startsWith('raw')) need(user.can.raw, 'Votre compte n\'a pas le privilège de télécharger les données brutes.');
    log({ category: 'export', action: String(b.kind).startsWith('raw') ? 'téléchargement de données brutes' : 'téléchargement de résultats', target: d ? target(d) : { type: 'visualisation', name: String(b.name || '') }, details: { format: String(b.kind || '').slice(0, 20), element: String(b.item || '').slice(0, 200), lignes: Number(b.rows) || undefined } });
    return { ok: true };
  });

  // ---------------------------------------------------------------- schedules
  const planRight = (user, s) => { need(user.can.schedule, 'Votre compte n\'a pas le privilège de planification.'); if (s.targetType === 'all') need(user.role === 'admin', 'Seul un administrateur peut planifier l\'actualisation de tous les tableaux de bord.'); else editable(user, s.targetId); };
  on('GET', '/api/schedules', 'editor', ({ user, q }) => { if (q.dashboard) { visible(user, q.dashboard); return { schedules: scheduler.of(q.dashboard), runs: scheduler.runs({ dashboardId: q.dashboard, limit: 15 }) }; } need(user.role === 'admin', 'Réservé aux administrateurs.'); return { schedules: scheduler.list(), runs: scheduler.runs({ limit: 60 }), status: scheduler.status(), dashboards: db.all('SELECT id, name FROM dashboards ORDER BY name COLLATE NOCASE') }; });
  const P = s => ({ type: 'planification', id: s.id, name: `${s.targetName} — ${s.text}` });
  on('POST', '/api/schedules', 'editor', async ({ user, body, log }) => {
    const b = await body(), s = { ...b, targetType: b.targetType === 'all' ? 'all' : 'dashboard', targetId: b.targetType === 'all' ? '' : String(b.targetId || '') };
    planRight(user, s); const r = scheduler.save(null, s, user.id); log({ category: 'actualisation', action: 'planification créée', target: P(r), details: { fuseau: r.tz, mode: r.mode } }); return { status: 201, body: r };
  });
  on('PUT', '/api/schedules/:id', 'editor', async ({ id, user, body, log }) => {
    const old = scheduler.get(id); if (!old) throw httpError(404, 'Planification introuvable.');
    planRight(user, old); const r = scheduler.save(id, await body(), user.id);
    log({ category: 'actualisation', action: 'planification modifiée', target: P(r), details: { changements: diff({ frequence: old.text, fuseau: old.tz, mode: old.mode, active: old.enabled }, { frequence: r.text, fuseau: r.tz, mode: r.mode, active: r.enabled }) } }); return r;
  });
  on('DELETE', '/api/schedules/:id', 'editor', ({ id, user, log }) => { const s = scheduler.get(id); if (!s) throw httpError(404, 'Planification introuvable.'); planRight(user, s); scheduler.remove(id); log({ category: 'actualisation', action: 'planification supprimée', target: P(s) }); return { ok: true }; });
  on('POST', '/api/schedules/:id/run', 'editor', ({ id, user, who }) => { const s = scheduler.get(id); if (!s) throw httpError(404, 'Planification introuvable.'); planRight(user, s); return scheduler.run({ targetType: s.targetType, targetId: s.targetId, mode: s.mode, cause: 'manuelle', scheduleId: id, who }); });

  // ---------------------------------------------------------------- event journal & system
  on('GET', '/api/events', 'admin', ({ q }) => ({ ...events.list(q), categories: events.CATEGORIES, results: events.RESULTS, retentionDays: events.retentionDays }));
  on('GET', '/api/events/summary', 'admin', () => ({ daily: events.daily(Date.now() - 30 * 864e5), actors: events.actors() }));
  on('POST', '/api/events/verify', 'admin', ({ log }) => { const r = events.verify(); log({ category: 'systeme', action: 'vérification du journal', result: r.ok ? 'ok' : 'erreur', details: { evenements: r.checked, ...(r.brokenAt ? { rupture: r.brokenAt } : {}) } }); return r; });
  on('GET', '/api/events/export', 'admin', ({ q, log }) => { const r = events.list({ ...q, limit: 5000, offset: q.offset || 0 }); if (!Number(q.offset)) log({ category: 'export', action: 'téléchargement du journal', details: { evenements: r.total } }); return r; });
  on('GET', '/api/system', 'admin', () => info());
  on('GET', '/api/system/backup', 'admin', ctx => {
    const tmp = path.join(path.dirname(db.file), `export-${crypto.randomUUID()}.db`);
    try {
      db.copyTo(tmp); const gz = zlib.gzipSync(fs.readFileSync(tmp));
      ctx.log({ category: 'systeme', action: 'téléchargement d\'une sauvegarde', details: { octets: gz.length } });
      ctx.res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': gz.length, 'Content-Disposition': `attachment; filename="datanet-${new Date().toISOString().slice(0, 10)}.db.gz"`, 'Cache-Control': 'no-store' });
      ctx.res.end(gz);
    } finally { fs.rmSync(tmp, { force: true }); }
    return undefined;
  });

  return {
    me,
    // first administrator: only while there is no account, with the code printed in the server's log
    async setup(body, who) {
      if (accounts.count()) throw httpError(409, 'L\'application est déjà configurée.');
      limiter.check(who.ip, 'installation');
      if (!setup.matches(body.code)) { limiter.fail(who.ip, 'installation'); events.log(who, { category: 'compte', action: 'création du premier administrateur', result: 'refuse', details: { raison: 'code d\'installation incorrect' } }); throw httpError(400, 'Code d\'installation incorrect.'); }
      const u = await accounts.createUser({ email: body.email, name: body.name, password: body.password, role: 'admin' }, { mustChange: false });
      events.log({ ...who, id: u.id, name: u.name }, { category: 'compte', action: 'création du premier administrateur', target: T(u) });
      return u;
    },
    // ctx: { method, p, q, user, s, who, body(), log(), res } → handled result, or null when no route matches
    async handle(ctx) {
      for (const r of R) {
        if (r.method !== ctx.method) continue;
        const m = ctx.p.match(r.re);
        if (!m) continue;
        if (!ctx.user) throw httpError(403, 'Cette page est réservée aux comptes Data Net Visualizer.');
        need(RANK[ctx.user.role] >= RANK[r.role], r.role === 'admin' ? 'Réservé aux administrateurs.' : 'Votre compte n\'a pas accès à cette fonction.');
        const out = await r.fn({ ...ctx, params: m.slice(1), id: m[1] });
        return { out };
      }
      return null;
    },
  };
}

module.exports = { openApi };
