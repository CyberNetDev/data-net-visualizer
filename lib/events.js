// Event journal: who did what, when, from where, on what, with which result. Each event carries a keyed hash
// that covers the previous one, so a line changed or removed in the database afterwards is detected by verify().
// Never put a password, a token or a record of a form in the details.

const crypto = require('node:crypto');

const CATEGORIES = {
  connexion: 'Connexions', compte: 'Comptes', groupe: 'Groupes', droit: 'Droits et restrictions', source: 'Sources de données', donnees: 'Consultation des données',
  visualisation: 'Visualisations', tableau: 'Tableaux de bord', export: 'Exports', actualisation: 'Actualisations', systeme: 'Système',
};
const RESULTS = { ok: 'Réussi', refuse: 'Refusé', erreur: 'Erreur' };
const COLS = ['at', 'level', 'category', 'action', 'result', 'actor', 'actor_name', 'ip', 'agent', 'session', 'target_type', 'target_id', 'target_name', 'ms', 'details'];
const HIDDEN = /pass|secret|token|jeton|motdepasse/i;

const digestWith = key => (prev, e) => crypto.createHmac('sha256', key).update(prev).update(JSON.stringify(COLS.map(c => e[c] ?? null))).digest('hex');

// { a: [before, after] } for the fields that changed (secrets: only the fact that they changed)
function diff(before, after, keys = Object.keys(after)) {
  const out = {};
  for (const k of keys) {
    const a = before?.[k], b = after?.[k];
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    out[k] = HIDDEN.test(k) ? 'modifié' : [a ?? null, b ?? null];
  }
  return out;
}
const scrub = v => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, HIDDEN.test(k) && typeof x === 'string' && x !== 'modifié' ? '•••' : scrub(x)])) : typeof v === 'string' ? v.slice(0, 2000) : v);

function openEvents(db, { retentionDays = 365, json = false, key = 'journal' } = {}) {
  const digest = digestWith(key);
  // last event written: kept apart, so that removing the most recent lines shows too
  let last = db.meta('events_head') || '';

  // who: { id, name, ip, agent, session } (see server.js); e: { category, action, result, target, details, ms, level }
  function log(who, { category, action, result = 'ok', target = {}, details = {}, ms = null, level }) {
    const e = {
      at: Date.now(), level: level || (result === 'ok' ? 'info' : result === 'refuse' ? 'alerte' : 'erreur'), category, action, result,
      actor: String(who?.id || ''), actor_name: String(who?.name || ''), ip: String(who?.ip || ''), agent: String(who?.agent || '').slice(0, 300), session: String(who?.session || ''),
      target_type: String(target.type || ''), target_id: String(target.id || ''), target_name: String(target.name || '').slice(0, 300),
      ms: ms == null ? null : Math.round(ms), details: JSON.stringify(scrub(details) || {}).slice(0, 16000),
    };
    try {
      e.hash = digest(last, e);
      db.run(`INSERT INTO events (${COLS.join(', ')}, hash) VALUES (${COLS.map(() => '?').join(', ')}, ?)`, ...COLS.map(c => e[c]), e.hash);
      last = e.hash; db.meta('events_head', last);
    } catch (err) { console.error('journal : écriture impossible :', err.message); }
    if (json) console.log(JSON.stringify({ ...e, at: new Date(e.at).toISOString(), details: JSON.parse(e.details.length < 16000 ? e.details : '{}'), hash: undefined }));
    else console.log(`[${e.category}] ${e.action} ${e.result}${e.actor_name ? ` par ${e.actor_name}` : ''}${e.ip ? ` (${e.ip})` : ''}${e.target_name ? ` : ${e.target_name}` : ''}`);
  }

  function where(q) {
    const w = [], a = [];
    const add = (sql, ...v) => { w.push(sql); a.push(...v); };
    if (q.from) add('at >= ?', Number(q.from));
    if (q.to) add('at < ?', Number(q.to));
    for (const k of ['category', 'result', 'level', 'actor', 'action', 'ip']) if (q[k]) add(`${k} = ?`, String(q[k]));
    if (q.target) add('target_id = ?', String(q.target));
    if (q.text) {
      const t = `%${String(q.text).replace(/[\\%_]/g, '\\$&')}%`;
      add("(actor_name LIKE ? ESCAPE '\\' OR target_name LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\')", t, t, t, t, t);
    }
    return [w.length ? `WHERE ${w.join(' AND ')}` : '', a];
  }
  const view = e => { let details = {}; try { details = JSON.parse(e.details); } catch { /* cut */ } return { ...e, details, hash: undefined }; };

  return {
    log, diff, CATEGORIES, RESULTS,
    list(q = {}) {
      const [w, a] = where(q), limit = Math.min(Math.max(1, Number(q.limit) || 50), 5000), offset = Math.max(0, Number(q.offset) || 0);
      return { total: db.get(`SELECT count(*) AS n FROM events ${w}`, ...a).n, rows: db.all(`SELECT * FROM events ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, ...a, limit, offset).map(view) };
    },
    actors: () => db.all("SELECT actor AS id, max(actor_name) AS name, count(*) AS n FROM events WHERE actor <> '' GROUP BY actor ORDER BY name COLLATE NOCASE"),
    // events per day and per result, for the overview
    daily: since => db.all("SELECT date(at / 1000, 'unixepoch') AS day, result, count(*) AS n FROM events WHERE at >= ? GROUP BY day, result ORDER BY day", since),
    // walks the chain: { ok, checked, brokenAt }
    verify() {
      const anchor = JSON.parse(db.meta('events_anchor') || '{}');
      let prev = anchor.hash || '', n = 0, after = 0;
      for (;;) {
        const rows = db.all('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 2000', after);
        for (const e of rows) { if (digest(prev, e) !== e.hash) return { ok: false, checked: n, brokenAt: { id: e.id, at: e.at } }; prev = e.hash; n++; }
        if (rows.length < 2000) break;
        after = rows[rows.length - 1].id;
      }
      return { ok: prev === last, checked: n, brokenAt: null, since: anchor.at || null };
    },
    purge() {
      if (!(retentionDays > 0)) return 0;
      const cut = db.get('SELECT id, at, hash FROM events WHERE at < ? ORDER BY id DESC LIMIT 1', Date.now() - retentionDays * 864e5);
      if (!cut) return 0;
      return db.tx(() => { db.meta('events_anchor', JSON.stringify({ at: cut.at, hash: cut.hash })); return db.run('DELETE FROM events WHERE id <= ?', cut.id).changes; });
    },
    retentionDays,
  };
}

module.exports = { openEvents, diff };
