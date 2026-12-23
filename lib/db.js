// Application database: one SQLite file (data/datanet.db), read and written with the module built into Node
// (node:sqlite, Node 22.13+), so there is no extra service to run. It holds accounts, groups, rights, data
// sources (credentials encrypted, see secrets.js), visualizations, transformations, dashboards, schedules and
// their history, computed results of dashboards, sessions and the event journal. The downloaded records
// themselves stay in data/cache as compressed files (cache.js).

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

// Each entry brings the database from version i to i+1. Never edit an entry that was released: add one.
const MIGRATIONS = [`
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','editor','viewer')),
    active INTEGER NOT NULL DEFAULT 1, perms TEXT NOT NULL DEFAULT '{}', password TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER, password_at INTEGER) STRICT;
  CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE group_members (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)) STRICT, WITHOUT ROWID;
  CREATE INDEX group_members_user ON group_members(user_id);
  CREATE TABLE sources (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, server TEXT NOT NULL, login TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL DEFAULT '',
    created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_ok_at INTEGER, last_error TEXT, last_error_at INTEGER) STRICT;
  -- who may use a source ('use') or see / modify a dashboard ('view' / 'edit')
  CREATE TABLE grants (
    object_type TEXT NOT NULL CHECK (object_type IN ('source','dashboard')), object_id TEXT NOT NULL,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('user','group','all')), subject_id TEXT NOT NULL DEFAULT '',
    level TEXT NOT NULL CHECK (level IN ('use','view','edit')), PRIMARY KEY (object_type, object_id, subject_type, subject_id)) STRICT, WITHOUT ROWID;
  -- rows a user or the members of a group are limited to, on one form of one source
  CREATE TABLE restrictions (
    id TEXT PRIMARY KEY, subject_type TEXT NOT NULL CHECK (subject_type IN ('user','group')), subject_id TEXT NOT NULL,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, project_id TEXT NOT NULL, form_id TEXT NOT NULL, form_name TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', vals TEXT NOT NULL) STRICT;
  CREATE INDEX restrictions_subject ON restrictions(subject_type, subject_id);
  CREATE TABLE visualizations (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, source_id TEXT REFERENCES sources(id) ON DELETE SET NULL, owner TEXT NOT NULL, owner_name TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
  CREATE INDEX visualizations_scope ON visualizations(scope);
  CREATE TABLE transforms (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT NOT NULL, form_id TEXT NOT NULL, owner TEXT NOT NULL, owner_name TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
  CREATE INDEX transforms_form ON transforms(scope, project_id, form_id);
  CREATE TABLE dashboards (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT) STRICT;
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY, target_type TEXT NOT NULL CHECK (target_type IN ('dashboard','all')), target_id TEXT NOT NULL DEFAULT '', freq TEXT NOT NULL, tz TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'auto', enabled INTEGER NOT NULL DEFAULT 1, next_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER, last_status TEXT, last_error TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
  CREATE TABLE runs (
    id INTEGER PRIMARY KEY, schedule_id TEXT, target_type TEXT NOT NULL, target_id TEXT NOT NULL DEFAULT '', target_name TEXT NOT NULL DEFAULT '', cause TEXT NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, details TEXT NOT NULL DEFAULT '[]') STRICT;
  CREATE INDEX runs_started ON runs(started_at);
  -- what dashboards display, computed from the records: opens at once, and still opens when the platform is down
  CREATE TABLE results (
    key TEXT PRIMARY KEY, vis_id TEXT NOT NULL REFERENCES visualizations(id) ON DELETE CASCADE, sig TEXT NOT NULL, body BLOB NOT NULL,
    computed_at INTEGER NOT NULL, used_at INTEGER NOT NULL) STRICT;
  CREATE INDEX results_vis ON results(vis_id);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '') STRICT;
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, category TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '', actor_name TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '', session TEXT NOT NULL DEFAULT '',
    target_type TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT '', target_name TEXT NOT NULL DEFAULT '',
    ms INTEGER, details TEXT NOT NULL DEFAULT '{}', hash TEXT NOT NULL) STRICT;
  CREATE INDEX events_at ON events(at);
  CREATE INDEX events_actor ON events(actor, at);
  CREATE INDEX events_target ON events(target_type, target_id, at);
`];

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* volume without permissions */ }
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const cache = new Map();
  const stmt = sql => { let s = cache.get(sql); if (!s) { s = raw.prepare(sql); cache.set(sql, s); } return s; };
  let depth = 0;
  const db = {
    file,
    all: (sql, ...a) => stmt(sql).all(...a),
    get: (sql, ...a) => stmt(sql).get(...a) || null,
    run: (sql, ...a) => stmt(sql).run(...a),
    exec: sql => raw.exec(sql),
    // everything inside fn is written, or nothing
    tx(fn) {
      if (depth) return fn();
      raw.exec('BEGIN IMMEDIATE'); depth++;
      try { const r = fn(); raw.exec('COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; } finally { depth--; }
    },
    meta: (key, value) => (value === undefined ? db.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null
      : (db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value)), value)),
    close: () => { cache.clear(); raw.close(); },
    // consistent copy of the database while it is in use
    copyTo(dest) { fs.rmSync(dest, { force: true }); raw.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`); try { fs.chmodSync(dest, 0o600); } catch { /* idem */ } },
  };
  const version = raw.prepare('PRAGMA user_version').get().user_version;
  if (version > MIGRATIONS.length) throw new Error(`La base ${file} vient d'une version plus récente de l'application (${version} > ${MIGRATIONS.length}).`);
  for (let v = version; v < MIGRATIONS.length; v++) db.tx(() => { raw.exec(MIGRATIONS[v]); raw.exec(`PRAGMA user_version = ${v + 1}`); });
  return db;
}

// First start with the database: visualizations and transformations saved by earlier versions in JSON files
function importJson(db, dataDir) {
  const load = f => { try { const v = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); return Array.isArray(v) ? v : []; } catch { return null; } };
  const done = f => { try { fs.renameSync(path.join(dataDir, f), path.join(dataDir, `${f}.importe`)); } catch { /* read-only file: imported again only if the id is missing */ } };
  const at = x => new Date(x.updatedAt || Date.now()).getTime() || Date.now();
  let n = 0;
  const vis = load('visualizations.json'), trs = load('transforms.json');
  if (vis) {
    db.tx(() => { for (const v of vis) {
      const { id, server, owner, ownerName, updatedAt, mine, ...body } = v;
      if (id) n += db.run('INSERT OR IGNORE INTO visualizations (id, scope, owner, owner_name, name, type, body, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, server || 'demo', owner || '', ownerName || '', String(v.name || ''), String(v.type || ''), JSON.stringify(body), at(v)).changes;
    } });
    done('visualizations.json');
  }
  if (trs) {
    db.tx(() => { for (const t of trs) {
      const { id, server, pid, fid, owner, ownerName, updatedAt, mine, local, ...body } = t;
      if (id && fid) n += db.run('INSERT OR IGNORE INTO transforms (id, scope, project_id, form_id, owner, owner_name, body, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, server || 'demo', String(pid), fid, owner || '', ownerName || '', JSON.stringify(body), at(t)).changes;
    } });
    done('transforms.json');
  }
  return n;
}

// One copy a day in data/backups, the oldest ones removed. The copy of the current day is renewed during the
// day (a copy made just after the installation would otherwise be the only one, and empty).
const RENEW_AFTER = 5 * 3600e3;
function backup(db, dir, keep) {
  if (!(keep > 0)) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `datanet-${new Date().toISOString().slice(0, 10)}.db.gz`);
  if (!db.get('SELECT 1 AS n FROM users LIMIT 1')) return null; // nothing to keep yet
  try { if (Date.now() - fs.statSync(file).mtimeMs < RENEW_AFTER) return null; } catch { /* first copy of the day */ }
  const tmp = path.join(dir, 'en-cours.db');
  try {
    db.copyTo(tmp);
    fs.writeFileSync(`${tmp}.gz`, zlib.gzipSync(fs.readFileSync(tmp)), { mode: 0o600 });
    fs.renameSync(`${tmp}.gz`, file); // a copy is never replaced by a half-written one
  } finally { fs.rmSync(tmp, { force: true }); fs.rmSync(`${tmp}.gz`, { force: true }); }
  const old = fs.readdirSync(dir).filter(f => /^datanet-\d{4}-\d\d-\d\d\.db\.gz$/.test(f)).sort().slice(0, -keep);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

module.exports = { openDb, importJson, backup };
