// Data sources registered by an administrator: a server plus the account the application uses to read it, so
// that dashboards and schedules work without anyone being signed in to the platform. Credentials are
// encrypted in the database; the platform session obtained with them stays in memory.

const crypto = require('node:crypto');
const { httpError } = require('../connectors/common');
const { CONNECTORS, scopeOf } = require('./datasets');

const RETRY_AFTER = 5 * 60_000; // after a refused login: never hammer a platform that locks accounts

function openSources(db, secrets, { platforms, allowedServer, allowDemo }) {
  const live = new Map(); // source id -> { stamp, sess, promise, refusedAt, error }
  const row = id => db.get('SELECT * FROM sources WHERE id = ?', id);
  const view = s => s && { id: s.id, name: s.name, platform: s.platform, platformLabel: s.platform === 'demo' ? 'Démonstration' : CONNECTORS[s.platform]?.label || s.platform, server: s.server, login: s.login, hasSecret: !!s.secret, createdAt: s.created_at, updatedAt: s.updated_at, lastOkAt: s.last_ok_at, lastError: s.last_error, lastErrorAt: s.last_error_at };
  const demoSession = () => ({ platform: 'odk', server: 'demo', email: 'demo', name: 'Démo', token: null, demo: true, expiresAt: new Date(Date.now() + 864e5).toISOString() });

  async function login(s) {
    if (s.platform === 'demo') { if (!allowDemo) throw httpError(403, 'Les données de démonstration sont désactivées sur ce serveur.'); return demoSession(); }
    const C = CONNECTORS[s.platform];
    if (!C) throw httpError(400, 'Plateforme inconnue.');
    if (!allowedServer(C, s.server)) throw httpError(403, `Ce serveur ${C.label} n'est pas autorisé sur cette installation.`);
    return { platform: s.platform, server: s.server, demo: false, ...await C.login({ server: s.server, email: s.login, password: secrets.decrypt(s.secret) }) };
  }

  // platform session of a source, opened when needed and shared by everyone who uses the source
  function session(id) {
    const s = row(id);
    if (!s) throw httpError(404, 'Cette source de données n\'existe plus.');
    let e = live.get(id);
    if (e && e.stamp !== s.updated_at) { live.delete(id); e = null; } // credentials changed
    if (e?.sess && new Date(e.sess.expiresAt).getTime() - Date.now() > 60_000) return Promise.resolve(e.sess);
    if (e?.promise) return e.promise;
    if (e?.refusedAt && Date.now() - e.refusedAt < RETRY_AFTER) return Promise.reject(httpError(502, e.error));
    e = { stamp: s.updated_at };
    live.set(id, e);
    e.promise = login(s).then(sess => {
      e.promise = null; e.sess = { ...sess, sourceId: id };
      db.run('UPDATE sources SET last_ok_at = ?, last_error = NULL, last_error_at = NULL WHERE id = ?', Date.now(), id);
      return e.sess;
    }, err => {
      e.promise = null;
      const refused = err.status === 401 || err.status === 403;
      e.error = `La source « ${s.name} » est inaccessible : ${err.message}`;
      if (refused) e.refusedAt = Date.now(); else live.delete(id);
      db.run('UPDATE sources SET last_error = ?, last_error_at = ? WHERE id = ?', String(err.message).slice(0, 500), Date.now(), id);
      throw httpError(err.status === 403 && !refused ? 403 : 502, e.error); // never 401: the reader's own session is fine
    });
    return e.promise;
  }

  // runs fn(session); if the platform ended the session meanwhile, signs in again and retries once
  async function use(id, fn) {
    const sess = await session(id);
    try { return await fn(sess); } catch (e) {
      if (!e.relogin && e.status !== 401) throw e;
      if (live.get(id)?.sess === sess) live.delete(id);
      const again = await session(id);
      try { return await fn(again); } catch (e2) { if (e2.relogin || e2.status === 401) throw httpError(502, `La source « ${row(id)?.name || id} » refuse l'accès : ${e2.message}`); throw e2; }
    }
  }

  function clean(body, old) {
    const platform = old ? old.platform : String(body.platform || '').toLowerCase();
    if (platform !== 'demo' && !platforms.includes(platform)) throw httpError(400, 'Cette plateforme n\'est pas activée sur cette installation.');
    if (platform === 'demo' && !allowDemo) throw httpError(400, 'Les données de démonstration sont désactivées sur ce serveur.');
    const name = String(body.name ?? old?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!name) throw httpError(400, 'Donnez un nom à la source.');
    if (platform === 'demo') return { platform, name, server: 'demo', login: '', secret: '' };
    const C = CONNECTORS[platform], server = C.normalizeServer(body.server ?? old?.server);
    if (!server) throw httpError(400, `Adresse du serveur ${C.label} invalide.`);
    if (!allowedServer(C, server)) throw httpError(403, `Ce serveur ${C.label} n'est pas autorisé sur cette installation.`);
    const login = String(body.login ?? old?.login ?? '').trim().slice(0, 300);
    const secret = body.password ? secrets.encrypt(body.password) : old?.secret || '';
    if (!secret) throw httpError(400, 'Le mot de passe ou la clé est obligatoire.');
    // the stored credentials must not be sent to another address without being typed again
    if (old && old.server !== server && !body.password) throw httpError(400, 'Le serveur change : saisissez de nouveau le mot de passe ou la clé.');
    return { platform, name, server, login, secret };
  }

  return {
    view: id => view(row(id)), row, session, use,
    list: () => db.all('SELECT * FROM sources ORDER BY name COLLATE NOCASE').map(view),
    scope: async id => scopeOf(await session(id)),
    // checks the credentials before saving them
    async save(id, body, by) {
      const old = id ? row(id) : null;
      if (id && !old) throw httpError(404, 'Source introuvable.');
      const s = clean(body, old), changed = !old || old.server !== s.server || old.login !== s.login || old.secret !== s.secret;
      let account = null;
      if (changed) {
        try { account = (await login({ ...s, id: id || 'essai' })).name; } catch (e) { throw httpError(e.status === 401 ? 400 : e.status || 502, e.status === 401 ? `Connexion refusée : ${e.message}` : e.message); }
      }
      const t = Date.now(), sid = id || crypto.randomUUID();
      if (old) {
        const before = old.platform === 'demo' ? 'demo' : scopeOf({ platform: old.platform, server: old.server }), after = s.platform === 'demo' ? 'demo' : scopeOf({ platform: s.platform, server: s.server });
        db.tx(() => {
          db.run('UPDATE sources SET name = ?, server = ?, login = ?, secret = ?, updated_at = ?, last_ok_at = coalesce(?, last_ok_at), last_error = NULL, last_error_at = NULL WHERE id = ?', s.name, s.server, s.login, s.secret, t, changed ? t : null, sid);
          if (before !== after) db.run('UPDATE visualizations SET scope = ? WHERE source_id = ?', after, sid); // the server moved
        });
      } else db.run('INSERT INTO sources (id, name, platform, server, login, secret, created_by, created_at, updated_at, last_ok_at) VALUES (?,?,?,?,?,?,?,?,?,?)', sid, s.name, s.platform, s.server, s.login, s.secret, by, t, t, t);
      live.delete(sid);
      return { ...view(row(sid)), account };
    },
    async test(id) { const s = row(id); if (!s) throw httpError(404, 'Source introuvable.'); live.delete(id); const sess = await session(id); return { ok: true, account: sess.name, expiresAt: sess.expiresAt }; },
    remove(id) { db.tx(() => { db.run("DELETE FROM grants WHERE object_type = 'source' AND object_id = ?", id); db.run('DELETE FROM sources WHERE id = ?', id); }); live.delete(id); },
  };
}

module.exports = { openSources };
