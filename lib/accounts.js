// Accounts of the application, groups, privileges and rights on objects (sources, dashboards, rows).
// Every check used by the routes is here; the pages only hide what these functions would refuse.
//
// Roles:   admin   everything
//          editor  explores the sources granted to them, builds visualizations and dashboards
//          viewer  sees the dashboards shared with them, nothing else
// Privileges (on top of the role, adjustable per account): export, raw, share, schedule.

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { httpError } = require('../connectors/common');

const scrypt = promisify(crypto.scrypt);
const ROLES = { admin: 'Administrateur', editor: 'Éditeur', viewer: 'Lecteur' };
const PRIVILEGES = {
  export: { label: 'Télécharger les graphiques et les tableaux agrégés', roles: { admin: true, editor: true, viewer: true } },
  raw: { label: 'Télécharger les données brutes (enregistrements)', roles: { admin: true, editor: true, viewer: false } },
  share: { label: 'Partager ses tableaux de bord', roles: { admin: true, editor: true, viewer: false } },
  schedule: { label: 'Planifier l\'actualisation des données', roles: { admin: true, editor: true, viewer: false } },
};
// not adjustable: an administrator has everything; the explorer needs the records themselves, so an editor
// already has them; a viewer owns no dashboard to share or to schedule
const FIXED = { admin: ['export', 'raw', 'share', 'schedule'], editor: ['raw'], viewer: ['share', 'schedule'] };
const COMMON = new Set(['password', 'motdepasse', '12345678', '123456789', '1234567890', 'azertyuiop', 'qwertyuiop', 'administrateur', 'datanet123', 'password1', 'admin1234', 'bonjour123']);

const N = 32768;
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16), h = await scrypt(pw.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  return `scrypt:${N}:${salt.toString('base64')}:${h.toString('base64')}`;
}
async function checkPassword(pw, stored) {
  const [, n, salt, hash] = String(stored).split(':');
  const want = Buffer.from(hash || '', 'base64');
  const h = await scrypt(String(pw).normalize('NFKC'), Buffer.from(salt || '', 'base64'), 32, { N: Number(n) || N, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  return want.length === h.length && crypto.timingSafeEqual(want, h);
}
const tokenId = t => crypto.createHash('sha256').update(t).digest('hex');
// readable temporary password: no 0/O, 1/l/I
const randomPassword = (n = 12) => { const A = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from({ length: n }, () => A[crypto.randomInt(A.length)]).join(''); };

function openAccounts(db, { sessionHours = 12 } = {}) {
  const now = () => Date.now();
  const effective = u => Object.fromEntries(Object.entries(PRIVILEGES).map(([k, p]) => [k, FIXED[u.role].includes(k) || u.perms[k] === undefined ? p.roles[u.role] : !!u.perms[k]]));
  const shape = r => {
    if (!r) return null;
    const u = { id: r.id, email: r.email, name: r.name, role: r.role, active: !!r.active, perms: JSON.parse(r.perms || '{}'), mustChange: !!r.must_change, createdAt: r.created_at, lastLoginAt: r.last_login_at, passwordAt: r.password_at };
    u.can = effective(u);
    return u;
  };
  const clean = {
    email(v) { const s = String(v || '').trim(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 200) throw httpError(400, 'Adresse e-mail invalide.'); return s; },
    name(v) { const s = String(v || '').trim().replace(/\s+/g, ' '); if (!s || s.length > 120) throw httpError(400, 'Le nom est obligatoire (120 caractères au plus).'); return s; },
    role(v) { if (!Object.hasOwn(ROLES, String(v))) throw httpError(400, 'Rôle inconnu.'); return v; },
    perms(v, role) { const out = {}; for (const k of Object.keys(PRIVILEGES)) if (v && typeof v[k] === 'boolean' && !FIXED[role].includes(k) && v[k] !== PRIVILEGES[k].roles[role]) out[k] = v[k]; return out; },
    password(v, u = {}) {
      const s = String(v || '');
      if (s.length < 8) throw httpError(400, 'Le mot de passe doit avoir au moins 8 caractères.');
      if (s.length > 200) throw httpError(400, 'Le mot de passe est trop long.');
      const low = s.toLowerCase();
      if (COMMON.has(low) || /^(.)\1+$/.test(s) || low === String(u.email || '').toLowerCase() || low === String(u.name || '').toLowerCase().replace(/\s/g, '')) throw httpError(400, 'Ce mot de passe est trop facile à deviner.');
      return s;
    },
  };
  const byId = id => shape(db.get('SELECT * FROM users WHERE id = ?', id));
  const admins = () => db.get("SELECT count(*) AS n FROM users WHERE role = 'admin' AND active = 1").n;
  const groupIds = userId => db.all('SELECT group_id AS id FROM group_members WHERE user_id = ?', userId).map(r => r.id);
  const setGroups = (userId, ids) => { db.run('DELETE FROM group_members WHERE user_id = ?', userId); for (const g of new Set(ids || [])) if (db.get('SELECT 1 FROM groups WHERE id = ?', g)) db.run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', g, userId); };

  // ---------------------------------------------------------------- rights
  // highest level given to a user on an object, directly, through a group or to everyone
  const LEVELS = { use: 1, view: 1, edit: 2 };
  function granted(user, type, id) {
    const rows = db.all(`SELECT level FROM grants WHERE object_type = ? AND object_id = ? AND (subject_type = 'all' OR (subject_type = 'user' AND subject_id = ?)
      OR (subject_type = 'group' AND subject_id IN (SELECT group_id FROM group_members WHERE user_id = ?)))`, type, id, user.id, user.id);
    return rows.reduce((best, r) => (LEVELS[r.level] > (LEVELS[best] || 0) ? r.level : best), null);
  }
  const canUseSource = (user, sourceId) => user.role === 'admin' || (user.role === 'editor' && !!granted(user, 'source', sourceId));
  // 'edit' | 'view' | null
  function dashboardLevel(user, d) {
    if (!d) return null;
    if (user.role === 'admin' || (d.owner === user.id && user.role === 'editor')) return 'edit';
    if (d.owner === user.id) return 'view';
    const g = granted(user, 'dashboard', d.id);
    return g === 'edit' && user.role === 'viewer' ? 'view' : g;
  }
  const canManage = (user, d) => user.role === 'admin' || (user.role === 'editor' && d.owner === user.id); // share, delete

  // Rows a user is limited to on a form: [{ path, values }]. Rules on the same field add up (union), rules on
  // different fields must all be met. Administrators are never limited.
  function rulesFor(user, sourceId, pid, fid) {
    if (!user || user.role === 'admin') return [];
    const rows = db.all(`SELECT path, vals FROM restrictions WHERE source_id = ? AND project_id = ? AND form_id = ? AND ((subject_type = 'user' AND subject_id = ?)
      OR (subject_type = 'group' AND subject_id IN (SELECT group_id FROM group_members WHERE user_id = ?)))`, sourceId, String(pid), String(fid), user.id, user.id);
    const map = new Map();
    for (const r of rows) { if (!map.has(r.path)) map.set(r.path, new Set()); for (const v of JSON.parse(r.vals)) map.get(r.path).add(String(v)); }
    return [...map].map(([path, set]) => ({ path, values: [...set].sort() })).sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  return {
    ROLES, PRIVILEGES, FIXED, clean, byId, granted, canUseSource, dashboardLevel, canManage, rulesFor, randomPassword,
    count: () => db.get('SELECT count(*) AS n FROM users').n,
    users: () => { const g = new Map(); for (const r of db.all('SELECT user_id, group_id FROM group_members')) { if (!g.has(r.user_id)) g.set(r.user_id, []); g.get(r.user_id).push(r.group_id); } return db.all('SELECT * FROM users ORDER BY name COLLATE NOCASE').map(r => ({ ...shape(r), groups: g.get(r.id) || [] })); },
    groupsOf: groupIds,

    async createUser({ email, name, role, perms, groups, password }, { mustChange = true } = {}) {
      email = clean.email(email); name = clean.name(name); role = clean.role(role);
      const pw = clean.password(password, { email, name }), id = crypto.randomUUID(), hash = await hashPassword(pw), t = now();
      if (db.get('SELECT 1 FROM users WHERE email = ?', email)) throw httpError(409, 'Un compte existe déjà avec cette adresse e-mail.');
      db.tx(() => {
        db.run('INSERT INTO users (id, email, name, role, perms, password, must_change, created_at, updated_at, password_at) VALUES (?,?,?,?,?,?,?,?,?,?)', id, email, name, role, JSON.stringify(clean.perms(perms, role)), hash, mustChange ? 1 : 0, t, t, t);
        setGroups(id, groups);
      });
      return { ...byId(id), groups: groupIds(id) };
    },
    updateUser(id, patch, by) {
      const old = byId(id);
      if (!old) throw httpError(404, 'Compte introuvable.');
      const u = {
        email: patch.email === undefined ? old.email : clean.email(patch.email), name: patch.name === undefined ? old.name : clean.name(patch.name),
        role: patch.role === undefined ? old.role : clean.role(patch.role), active: patch.active === undefined ? old.active : !!patch.active,
      };
      u.perms = clean.perms(patch.perms === undefined ? old.perms : patch.perms, u.role);
      if (by === id && (!u.active || u.role !== old.role)) throw httpError(400, 'Vous ne pouvez pas retirer vos propres droits d\'administrateur ni désactiver votre compte.');
      if (old.role === 'admin' && old.active && (u.role !== 'admin' || !u.active) && admins() <= 1) throw httpError(400, 'Il doit rester au moins un administrateur actif.');
      if (db.get('SELECT 1 FROM users WHERE email = ? AND id <> ?', u.email, id)) throw httpError(409, 'Un autre compte utilise déjà cette adresse e-mail.');
      db.tx(() => {
        db.run('UPDATE users SET email = ?, name = ?, role = ?, active = ?, perms = ?, updated_at = ? WHERE id = ?', u.email, u.name, u.role, u.active ? 1 : 0, JSON.stringify(u.perms), now(), id);
        if (patch.groups !== undefined) setGroups(id, patch.groups);
        if (!u.active) db.run('DELETE FROM sessions WHERE user_id = ?', id); // signed out at once
      });
      return { ...byId(id), groups: groupIds(id) };
    },
    deleteUser(id, by) {
      const u = byId(id);
      if (!u) throw httpError(404, 'Compte introuvable.');
      if (id === by) throw httpError(400, 'Vous ne pouvez pas supprimer votre propre compte.');
      if (u.role === 'admin' && u.active && admins() <= 1) throw httpError(400, 'Il doit rester au moins un administrateur actif.');
      db.tx(() => {
        // what the account created stays, in the hands of the administrator who deletes it
        db.run('UPDATE dashboards SET owner = ? WHERE owner = ?', by, id);
        db.run('UPDATE visualizations SET owner = ? WHERE owner = ?', `user:${by}`, `user:${id}`);
        db.run('UPDATE transforms SET owner = ? WHERE owner = ?', `user:${by}`, `user:${id}`);
        db.run("DELETE FROM grants WHERE subject_type = 'user' AND subject_id = ?", id);
        db.run("DELETE FROM restrictions WHERE subject_type = 'user' AND subject_id = ?", id);
        db.run('DELETE FROM users WHERE id = ?', id);
      });
      return u;
    },
    // set by an administrator (temporary) or by the account's owner
    async setPassword(id, password, { mustChange = false, keepSession = null } = {}) {
      const u = byId(id);
      if (!u) throw httpError(404, 'Compte introuvable.');
      const hash = await hashPassword(clean.password(password, u));
      db.tx(() => {
        db.run('UPDATE users SET password = ?, must_change = ?, password_at = ?, updated_at = ? WHERE id = ?', hash, mustChange ? 1 : 0, now(), now(), id);
        db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', id, keepSession || ''); // other devices must sign in again
      });
    },
    async verify(email, password) {
      const r = db.get('SELECT * FROM users WHERE email = ?', String(email || '').trim());
      // same time for an unknown address: does not reveal which accounts exist
      const ok = await checkPassword(String(password || '').slice(0, 200), r ? r.password : `scrypt:${N}:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`);
      return { user: ok && r && r.active ? shape(r) : null, known: r ? shape(r) : null, reason: !r ? 'compte inconnu' : !ok ? 'mot de passe incorrect' : !r.active ? 'compte désactivé' : null };
    },

    // ---------------------------------------------------------------- sessions (only the hash of the cookie is stored)
    openSession(user, { ip, agent }) {
      const token = crypto.randomBytes(32).toString('base64url'), t = now(), expires = t + sessionHours * 3600e3;
      db.run('INSERT INTO sessions (id, user_id, created_at, expires_at, seen_at, ip, agent) VALUES (?,?,?,?,?,?,?)', tokenId(token), user.id, t, expires, t, ip || '', String(agent || '').slice(0, 300));
      db.run('UPDATE users SET last_login_at = ? WHERE id = ?', t, user.id);
      return { token, expires };
    },
    session(token) {
      const s = token && db.get('SELECT * FROM sessions WHERE id = ?', tokenId(token));
      if (!s) return null;
      if (s.expires_at < now()) { db.run('DELETE FROM sessions WHERE id = ?', s.id); return null; }
      const user = byId(s.user_id);
      if (!user || !user.active) return null;
      if (now() - s.seen_at > 60_000) db.run('UPDATE sessions SET seen_at = ? WHERE id = ?', now(), s.id);
      return { id: s.id, user, expiresAt: s.expires_at };
    },
    closeSession: id => db.run('DELETE FROM sessions WHERE id = ?', id),
    closeAll: userId => db.run('DELETE FROM sessions WHERE user_id = ?', userId).changes,
    sessions: userId => db.all('SELECT id, created_at AS createdAt, seen_at AS seenAt, expires_at AS expiresAt, ip, agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY seen_at DESC', userId, now()),
    purgeSessions: () => db.run('DELETE FROM sessions WHERE expires_at < ?', now()).changes,

    // ---------------------------------------------------------------- groups
    groups: () => { const m = new Map(); for (const r of db.all('SELECT group_id, user_id FROM group_members')) { if (!m.has(r.group_id)) m.set(r.group_id, []); m.get(r.group_id).push(r.user_id); } return db.all('SELECT id, name, description, created_at AS createdAt FROM groups ORDER BY name COLLATE NOCASE').map(g => ({ ...g, members: m.get(g.id) || [] })); },
    group: id => { const g = db.get('SELECT id, name, description FROM groups WHERE id = ?', id); return g && { ...g, members: db.all('SELECT user_id AS id FROM group_members WHERE group_id = ?', id).map(r => r.id).sort() }; },
    saveGroup(id, { name, description, members }) {
      name = clean.name(name);
      if (db.get('SELECT 1 FROM groups WHERE name = ? AND id <> ?', name, id || '')) throw httpError(409, 'Un groupe porte déjà ce nom.');
      const gid = id || crypto.randomUUID();
      db.tx(() => {
        if (id) db.run('UPDATE groups SET name = ?, description = ? WHERE id = ?', name, String(description || '').slice(0, 500), id);
        else db.run('INSERT INTO groups (id, name, description, created_at) VALUES (?,?,?,?)', gid, name, String(description || '').slice(0, 500), now());
        if (members !== undefined) { db.run('DELETE FROM group_members WHERE group_id = ?', gid); for (const u of new Set(members)) if (byId(u)) db.run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', gid, u); }
      });
      return this.group(gid);
    },
    deleteGroup(id) {
      db.tx(() => {
        db.run("DELETE FROM grants WHERE subject_type = 'group' AND subject_id = ?", id);
        db.run("DELETE FROM restrictions WHERE subject_type = 'group' AND subject_id = ?", id);
        db.run('DELETE FROM groups WHERE id = ?', id);
      });
    },

    // ---------------------------------------------------------------- grants & restrictions
    grants: (type, id) => db.all(`SELECT g.subject_type AS type, g.subject_id AS id, g.level, coalesce(u.name, gr.name, 'Tous les comptes') AS name, u.email AS email, u.role AS role FROM grants g
      LEFT JOIN users u ON g.subject_type = 'user' AND u.id = g.subject_id LEFT JOIN groups gr ON g.subject_type = 'group' AND gr.id = g.subject_id
      WHERE g.object_type = ? AND g.object_id = ? ORDER BY g.subject_type, name COLLATE NOCASE`, type, id).map(r => ({ ...r })),
    setGrants(type, id, list) {
      if (!Array.isArray(list) || list.length > 500) throw httpError(400, 'Liste de partage invalide.');
      const allowed = type === 'source' ? ['use'] : ['view', 'edit'];
      const seen = new Map();
      for (const g of list) {
        const t = String(g.type), sid = t === 'all' ? '' : String(g.id || ''), level = type === 'source' ? 'use' : String(g.level || 'view');
        if (!allowed.includes(level) || !['user', 'group', 'all'].includes(t)) throw httpError(400, 'Partage invalide.');
        if (t === 'user' && !byId(sid)) throw httpError(400, 'Un des comptes n\'existe plus.');
        if (t === 'group' && !db.get('SELECT 1 FROM groups WHERE id = ?', sid)) throw httpError(400, 'Un des groupes n\'existe plus.');
        seen.set(`${t}|${sid}`, [t, sid, level]);
      }
      db.tx(() => {
        db.run('DELETE FROM grants WHERE object_type = ? AND object_id = ?', type, id);
        for (const [t, sid, level] of seen.values()) db.run('INSERT INTO grants (object_type, object_id, subject_type, subject_id, level) VALUES (?,?,?,?,?)', type, id, t, sid, level);
      });
      return this.grants(type, id);
    },
    dropGrants: (type, id) => db.run('DELETE FROM grants WHERE object_type = ? AND object_id = ?', type, id),
    restrictions: (type, id) => db.all('SELECT r.*, s.name AS source_name FROM restrictions r LEFT JOIN sources s ON s.id = r.source_id WHERE subject_type = ? AND subject_id = ? ORDER BY r.rowid', type, id)
      .map(r => ({ id: r.id, sourceId: r.source_id, sourceName: r.source_name, projectId: r.project_id, formId: r.form_id, formName: r.form_name, path: r.path, label: r.label, values: JSON.parse(r.vals) })),
    setRestrictions(type, id, list) {
      if (!Array.isArray(list) || list.length > 200) throw httpError(400, 'Restrictions invalides.');
      const rows = list.map(r => {
        const values = [...new Set((r.values || []).map(v => String(v).slice(0, 500)))];
        if (!r.sourceId || !r.projectId || !r.formId || !r.path || !values.length) throw httpError(400, 'Chaque restriction a besoin d\'une source, d\'un formulaire, d\'un champ et d\'au moins une valeur.');
        if (!db.get('SELECT 1 FROM sources WHERE id = ?', String(r.sourceId))) throw httpError(400, 'Une des sources n\'existe plus.');
        if (/__parent|__f\//.test(r.path)) throw httpError(400, 'Une restriction porte sur un champ du formulaire principal.');
        return [crypto.randomUUID(), type, id, String(r.sourceId), String(r.projectId), String(r.formId), String(r.formName || '').slice(0, 300), String(r.path), String(r.label || '').slice(0, 300), JSON.stringify(values.slice(0, 5000))];
      });
      db.tx(() => {
        db.run('DELETE FROM restrictions WHERE subject_type = ? AND subject_id = ?', type, id);
        for (const r of rows) db.run('INSERT INTO restrictions (id, subject_type, subject_id, source_id, project_id, form_id, form_name, path, label, vals) VALUES (?,?,?,?,?,?,?,?,?,?)', ...r);
      });
      return this.restrictions(type, id);
    },
  };
}

module.exports = { openAccounts, randomPassword };
