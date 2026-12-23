// Data Net Visualizer — zero-dependency Node (>= 22.13) server.
// Two ways to sign in:
// - with an account of a data platform (ODK Central, IASO, CommCare HQ, DHIS2, mSupply — connectors/): the
//   person explores what that account can see. The password is not stored: the platform's session token stays in
//   memory (for CommCare and DHIS2 Basic auth, the credentials themselves), linked to an HttpOnly cookie.
// - with an account of the application (lib/accounts.js), created by an administrator: dashboards shared with
//   the person, and for editors the explorer on the data sources granted to them (lib/sources.js).
// The server proxies the platform APIs, turns their records into one row shape (ODK Central's OData feed),
// caches them (cache.js, lib/datasets.js), computes dashboards (lib/compute.js), refreshes them on schedule
// (lib/scheduler.js), and records what happens (lib/events.js) in a SQLite database (lib/db.js).
// Every setting is optional (see .env.example): nothing is required to start the app.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

loadEnv(path.join(__dirname, '.env'));

const { DataCache, gunzip } = require('./cache');
const { ALL: CONNECTORS, PRESETS } = require('./connectors');
const { httpError } = require('./connectors/common');
const { openDb, importJson, backup } = require('./lib/db');
const { openSecrets } = require('./lib/secrets');
const { openEvents } = require('./lib/events');
const { openAccounts } = require('./lib/accounts');
const { openDatasets, connectorOf, scopeOf, cacheScope, ensureAccess } = require('./lib/datasets');
const { openSources } = require('./lib/sources');
const { openCompute } = require('./lib/compute');
const { openScheduler } = require('./lib/scheduler');
const { openApi } = require('./lib/api');
const VERSION = require('./package.json').version;

const PORT = Number(process.env.PORT || 3000);
// Data cache: entries younger than CACHE_MINUTES are served as-is; older ones are served immediately
// and refreshed in the background; beyond CACHE_MAX_STALE_HOURS the refresh is awaited.
const CACHE_MINUTES = Number(process.env.CACHE_MINUTES || 5);
const CACHE_MAX_STALE_HOURS = Number(process.env.CACHE_MAX_STALE_HOURS || 24);
const CACHE_FULL_REFRESH_HOURS = Number(process.env.CACHE_FULL_REFRESH_HOURS || 12); // full reload even if deltas work
const CACHE_PERSIST = !/^(0|false|no)$/i.test(process.env.CACHE_PERSIST || 'true');
const CACHE_MEMORY_MB = Number(process.env.CACHE_MEMORY_MB || 256);
const CACHE_DISK_MB = Number(process.env.CACHE_DISK_MB || 2048);
// Platforms offered on the login screen, in this order (comma separated: odk, iaso, commcare, dhis2, msupply)
const PLATFORMS = (process.env.PLATFORMS || 'odk,iaso,commcare,dhis2,msupply').split(',').map(s => s.trim().toLowerCase()).filter(p => CONNECTORS[p]);
if (!PLATFORMS.length) PLATFORMS.push('odk');
// Per platform: server pre-filled on the login screen, and optional lock (users cannot change it).
// ODK_URL kept for compatibility.
const ENV = { odk: 'ODK', iaso: 'IASO', commcare: 'COMMCARE', dhis2: 'DHIS2', msupply: 'MSUPPLY' };
const SERVERS = Object.fromEntries(PLATFORMS.map(p => {
  const C = CONNECTORS[p];
  const def = C.normalizeServer(process.env[`${ENV[p]}_DEFAULT_URL`] || (p === 'odk' ? process.env.ODK_URL : '') || '');
  return [p, { defaultServer: def, lockServer: /^(1|true|yes)$/i.test(process.env[`${ENV[p]}_LOCK_URL`] || '') && !!def }];
}));
// Optional allow-list of servers users may connect to (comma separated, any platform)
const ALLOWED_SERVERS = (process.env.ALLOWED_SERVERS || '').split(',').map(s => s.trim()).filter(Boolean);
const allowedServer = (C, server) => !ALLOWED_SERVERS.length || ALLOWED_SERVERS.some(a => C.normalizeServer(a) === server);
const isOff = v => /^(0|false|no|non)$/i.test(v || '');
const ALLOW_DEMO = !isOff(process.env.ALLOW_DEMO);
// false: only the accounts of the application can sign in (no more direct sign-in with a platform account)
const PLATFORM_LOGIN = !isOff(process.env.ALLOW_PLATFORM_LOGIN);
// Secure cookie: auto (when served over HTTPS / behind a proxy sending X-Forwarded-Proto), or force with true/false
const COOKIE_SECURE = (process.env.COOKIE_SECURE || 'auto').toLowerCase();
const COOKIE = 'dnv_sid';
// Address of the visitor behind a reverse proxy. auto: X-Forwarded-For is believed when the connection comes
// from a private address (nginx on the same machine, Docker network)
const TRUST_PROXY = (process.env.TRUST_PROXY || 'auto').toLowerCase();

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const dataCache = new DataCache({ dir: process.env.CACHE_DIR || path.join(DATA_DIR, 'cache'), persist: CACHE_PERSIST, memoryMB: CACHE_MEMORY_MB, diskMB: CACHE_DISK_MB });
const datasets = openDatasets(dataCache, { minutes: CACHE_MINUTES, maxStaleHours: CACHE_MAX_STALE_HOURS, fullRefreshHours: CACHE_FULL_REFRESH_HOURS });

// ---------------------------------------------------------------- env loader
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

// ---------------------------------------------------------------- database and services
const db = openDb(process.env.DB_FILE ? path.resolve(process.env.DB_FILE) : path.join(DATA_DIR, 'datanet.db'));
const imported = importJson(db, DATA_DIR);
const secrets = openSecrets({ dataDir: DATA_DIR, secret: process.env.APP_SECRET });
const events = openEvents(db, { retentionDays: Number(process.env.EVENTS_RETENTION_DAYS || 365), json: /^json$/i.test(process.env.LOG_FORMAT || ''), key: secrets.derive('journal') });
const accounts = openAccounts(db, { sessionHours: Number(process.env.SESSION_HOURS || 12) });
const sources = openSources(db, secrets, { platforms: PLATFORMS, allowedServer, allowDemo: ALLOW_DEMO });
const compute = openCompute(db, sources, datasets);
const scheduler = openScheduler(db, { sources, datasets, compute, events, minMinutes: Math.max(1, Number(process.env.SCHEDULE_MIN_MINUTES || 5)), enabled: !isOff(process.env.SCHEDULER) });
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP ?? 7);
const SYSTEM = { id: 'systeme', name: 'Application' };

// First start: without any account, the first administrator is created with this code, readable only by whoever
// can read the server's log (a visitor must not be able to appoint themselves).
const setupCode = Array.from(crypto.randomBytes(8), b => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('').replace(/(.{4})/, '$1-');
const setup = { matches: code => { const a = Buffer.from(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')), b = Buffer.from(setupCode.replace('-', '')); return a.length === b.length && crypto.timingSafeEqual(a, b); } };

// Brute-force protection: 10 failures in 10 minutes from one address, or 20 on one account from anywhere
const failures = new Map();
const recent = key => { const list = (failures.get(key) || []).filter(t => Date.now() - t < 10 * 60_000); if (list.length) failures.set(key, list); else failures.delete(key); return list; };
const limiter = {
  check(ip, account) {
    if (recent(`ip:${ip}`).length < 10 && recent(`id:${String(account || '').toLowerCase()}`).length < 20) return;
    throw Object.assign(httpError(429, 'Trop de tentatives échouées. Réessayez dans quelques minutes.'), { blocked: true });
  },
  fail(ip, account) { for (const k of [`ip:${ip}`, `id:${String(account || '').toLowerCase()}`]) failures.set(k, [...recent(k), Date.now()]); },
  clear: ip => failures.delete(`ip:${ip}`),
};
setInterval(() => { for (const k of failures.keys()) recent(k); }, 10 * 60_000).unref();

// ---------------------------------------------------------------- who is calling
// platform sessions: sid -> { platform, server, email (= login: e-mail or username), name, token, expiresAt, demo }
// (accounts of the application: table sessions)
const sessions = new Map();
setInterval(() => { for (const [k, s] of sessions) if (new Date(s.expiresAt).getTime() < Date.now()) sessions.delete(k); }, 10 * 60_000).unref();

function parseCookies(req) {
  const out = {};
  for (const c of (req.headers.cookie || '').split(';')) { const i = c.indexOf('='); if (i > 0) try { out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); } catch { /* not ours */ } }
  return out;
}
const PRIVATE = /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd])/i;
function clientIp(req) {
  const direct = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (TRUST_PROXY === 'false' || (TRUST_PROXY !== 'true' && !PRIVATE.test(direct))) return direct;
  // the last address is the one our own proxy saw; the ones before can be invented by the visitor
  return String(req.headers['x-forwarded-for'] || '').split(',').pop().trim().slice(0, 60) || direct;
}
function isSecure(req) {
  if (COOKIE_SECURE === 'true') return true;
  if (COOKIE_SECURE === 'false') return false;
  return req.socket.encrypted || /https/i.test(req.headers['x-forwarded-proto'] || '');
}
function setSessionCookie(req, res, sid, expires) {
  const parts = [`${COOKIE}=${sid || ''}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  parts.push(sid ? `Expires=${new Date(expires).toUTCString()}` : 'Max-Age=0');
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
// → { user, s } (account of the application), { plat } (platform account) or {}
function identify(req) {
  const sid = parseCookies(req)[COOKIE];
  if (!sid) return {};
  const p = sessions.get(sid);
  if (p) { if (new Date(p.expiresAt).getTime() < Date.now()) { sessions.delete(sid); return {}; } return { plat: { sid, ...p } }; }
  const s = accounts.session(sid);
  return s ? { user: s.user, s } : {};
}
const shortId = sid => (sid ? crypto.createHash('sha256').update(sid).digest('hex').slice(0, 10) : '');

// What the browser learns about a platform session (never the token)
const me = s => ({ kind: 'platform', platform: s.platform || 'odk', platformLabel: s.demo ? 'Démo' : connectorOf(s).label, features: s.demo ? CONNECTORS.odk.features : connectorOf(s).features,
  server: s.server, email: s.email, name: s.name, demo: s.demo, expiresAt: s.expiresAt });

async function platformLogin(body) {
  if (body.demo) {
    if (!ALLOW_DEMO) throw httpError(403, 'Le mode démo est désactivé sur ce serveur.');
    return { platform: 'odk', server: 'demo', email: 'demo', name: 'Démo', token: null, demo: true, expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString() };
  }
  if (!PLATFORM_LOGIN) throw httpError(403, 'Sur cette installation, connectez-vous avec un compte Data Net Visualizer.');
  const platform = String(body.platform || 'odk').toLowerCase();
  if (!PLATFORMS.includes(platform)) throw httpError(403, 'Cette plateforme n\'est pas activée sur cette installation.');
  const C = CONNECTORS[platform];
  const conf = SERVERS[platform];
  const server = conf.lockServer ? conf.defaultServer : C.normalizeServer(body.server);
  if (!server) throw httpError(400, `Adresse du serveur ${C.label} invalide.`);
  if (!allowedServer(C, server)) throw httpError(403, `Ce serveur ${C.label} n'est pas autorisé sur cette installation.`);
  const s = await C.login({ server, email: body.email, password: String(body.password || '') });
  return { platform, server, demo: false, ...s };
}

async function login(req, res, body, who) {
  const account = String(body.email || '').trim().slice(0, 200), local = body.kind === 'local';
  const where = local ? { type: 'application', name: 'Data Net Visualizer' } : { type: 'plateforme', name: body.demo ? 'Démonstration' : `${CONNECTORS[String(body.platform || 'odk').toLowerCase()]?.label || body.platform} ${String(body.server || '').slice(0, 200)}` };
  try { if (!body.demo) limiter.check(who.ip, account); } catch (e) {
    // logged once per address and per 10 minutes, so that an attack does not fill the journal
    if (!recent(`log:${who.ip}`).length) { failures.set(`log:${who.ip}`, [Date.now()]); events.log(who, { category: 'connexion', action: 'connexion bloquée', result: 'refuse', target: where, details: { identifiant: account, raison: 'trop de tentatives' } }); }
    throw e;
  }
  if (local) {
    const r = await accounts.verify(account, body.password);
    if (!r.user) {
      limiter.fail(who.ip, account);
      events.log({ ...who, id: r.known?.id || '', name: r.known?.name || account }, { category: 'connexion', action: 'connexion', result: 'refuse', target: where, details: { identifiant: account, raison: r.reason } });
      throw httpError(401, r.reason === 'compte désactivé' ? 'Ce compte est désactivé. Adressez-vous à votre administrateur.' : 'E-mail ou mot de passe incorrect.');
    }
    limiter.clear(who.ip);
    const { token, expires } = accounts.openSession(r.user, who);
    setSessionCookie(req, res, token, expires);
    events.log({ ...who, id: r.user.id, name: r.user.name, session: shortId(token) }, { category: 'connexion', action: 'connexion', target: where, details: { role: r.user.role } });
    return application.me(r.user, { expiresAt: expires });
  }
  let s;
  try { s = await platformLogin(body); } catch (e) {
    if (e.status === 401) limiter.fail(who.ip, account);
    events.log({ ...who, id: account, name: account }, { category: 'connexion', action: 'connexion', result: e.status === 401 || e.status === 403 ? 'refuse' : 'erreur', target: where, details: { identifiant: account, raison: e.message } });
    throw e;
  }
  limiter.clear(who.ip);
  const sid = crypto.randomBytes(32).toString('base64url');
  sessions.set(sid, s);
  setSessionCookie(req, res, sid, s.expiresAt);
  events.log({ ...who, id: s.email, name: s.name, session: shortId(sid) }, { category: 'connexion', action: 'connexion', target: where });
  return me(s);
}

// ---------------------------------------------------------------- explorer: projects, forms, records
const formNames = new Map(); // scope|pid|fid -> form title (for the cache panel)
const api = {
  projects: sess => connectorOf(sess).projects(sess),
  async forms(sess, pid) {
    const list = await connectorOf(sess).forms(sess, pid);
    for (const f of list) formNames.set(`${scopeOf(sess)}|${pid}|${f.id}`, f.name);
    return list;
  },
  tables: (sess, pid, fid) => connectorOf(sess).tables(sess, pid, fid),
  fields: (sess, pid, fid) => connectorOf(sess).fields(sess, pid, fid),
  labels: (sess, pid, fid) => connectorOf(sess).labels(sess, pid, fid),
};

async function sendRows(req, res, buf, h) {
  if (req.headers['if-none-match'] === h.ETag) { res.writeHead(304, h); return res.end(); }
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, { ...h, 'Content-Encoding': 'gzip', 'Content-Length': buf.length }); return res.end(buf); }
  const raw = await gunzip(buf);
  res.writeHead(200, { ...h, 'Content-Length': raw.length });
  res.end(raw);
}

async function serveData(ctx, sess, pid, fid) {
  const { req, res, q, user } = ctx, table = q.table || 'Submissions', t0 = Date.now();
  if (!/^[\w.-]+$/.test(table)) throw httpError(400, 'Nom de table invalide');
  await ensureAccess(sess, pid, fid);
  const opts = { refreshMode: q.refresh || '', wait: q.wait === '1' };
  const rules = user ? accounts.rulesFor(user, sess.sourceId, pid, fid) : [];
  let buf, m, state, refreshing, key, tag, count;
  if (rules.length) {
    // the account is limited to some records: they are filtered here, never in the page
    const r = await compute.limitedRows(sess, pid, fid, table, { from: q.from, to: q.to, reviewState: q.reviewState }, rules, opts);
    ({ state, refreshing, count } = r); m = r.meta; buf = Buffer.from(r.gz); key = m.key; tag = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20);
  } else {
    const c = datasets.contextFor(sess, pid, fid, table, q); key = c.key;
    state = await datasets.ensure(c, opts);
    buf = await dataCache.body(key);
    if (!buf) { await datasets.refresh(key, c.ctx, 'full'); buf = await dataCache.body(key); state = 'miss'; }
    m = dataCache.meta(key); refreshing = dataCache.inflight.has(key); count = m.rows; tag = `${key.slice(0, 12)}-${m.version}`;
  }
  if (q.wait !== '1') ctx.log({ category: 'donnees', action: q.refresh ? 'actualisation des données' : 'lecture des données', target: { type: 'formulaire', id: `${pid}/${fid}`, name: formNames.get(`${scopeOf(sess)}|${pid}|${fid}`) || fid }, ms: Date.now() - t0,
    details: { serveur: scopeOf(sess), table, lignes: count, cache: state, ...(q.from || q.to ? { periode: `${q.from || '…'} → ${q.to || '…'}` } : {}), ...(rules.length ? { restrictions: rules.map(r => `${r.path} : ${r.values.slice(0, 10).join(', ')}`) } : {}) } });
  const h = {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-cache', ETag: `"${tag}"`, Vary: 'Accept-Encoding, Cookie, X-Source',
    'X-Cache': state, 'X-Checked-At': String(m.at), 'X-Data-At': String(m.dataAt), 'X-Rows': String(count), 'X-Refreshing': refreshing ? '1' : '0', 'X-Cache-Key': key,
  };
  if (rules.length) h['X-Limited'] = '1';
  if (m.note) h['X-Note'] = encodeURIComponent(m.note);
  await sendRows(req, res, buf, h);
}

// Cache panel: entries of the user's server (and, for IASO/CommCare, of the user), for projects the
// account can see
async function cacheEntries(sess) {
  const scope = cacheScope(sess), fscope = scopeOf(sess);
  const allowed = new Set((await api.projects(sess)).map(p => String(p.id)));
  return [...dataCache.index.values()]
    .filter(m => m.server === scope && allowed.has(String(m.pid)))
    .map(m => ({
      key: m.key, projectId: m.pid, formId: m.fid, formName: formNames.get(`${fscope}|${m.pid}|${m.fid}`) || m.fid,
      table: m.table, params: m.params || {}, rows: m.rows, bytes: m.bytes, rawBytes: m.rawBytes,
      at: m.at, dataAt: m.dataAt, fullAt: m.fullAt, hits: m.hits || 0, checks: m.checks || 0, mode: m.mode,
      fetchMs: m.fetchMs, last: m.last, note: m.note, lastAccess: m.lastAccess, refreshing: dataCache.inflight.has(m.key),
    }))
    .sort((a, b) => (b.lastAccess || 0) - (a.lastAccess || 0));
}

const TRANSFORM_KINDS = ['number', 'bins', 'recode', 'text', 'date', 'datepart', 'duration', 'formula', 'display'];
function cleanTransform(body) {
  const t = { ...body };
  for (const k of ['server', 'pid', 'fid', 'owner', 'ownerName', 'updatedAt', 'mine', 'local']) delete t[k];
  if (!TRANSFORM_KINDS.includes(t.kind)) throw httpError(400, 'Type de transformation inconnu');
  t.name = String(t.name || '').slice(0, 120);
  if (JSON.stringify(t).length > 64000) throw httpError(413, 'Transformation trop volumineuse');
  return t;
}
const transformView = (r, actor) => ({ ...JSON.parse(r.body), id: r.id, pid: r.project_id, fid: r.form_id, owner: r.owner, ownerName: r.owner_name, updatedAt: new Date(r.updated_at).toISOString(), mine: r.owner === actor.id });
const visView = (r, actor) => ({ ...JSON.parse(r.body), id: r.id, name: r.name, type: r.type, sourceId: r.source_id, owner: r.owner, ownerName: r.owner_name, updatedAt: new Date(r.updated_at).toISOString(), mine: r.owner === actor.id });
function cleanVis(body) {
  const b = { ...body };
  for (const k of ['id', 'server', 'owner', 'ownerName', 'updatedAt', 'mine', 'sourceId']) delete b[k];
  if (!b.formId || !b.projectId) throw httpError(400, 'Visualisation incomplète : projet ou formulaire manquant.');
  if (!/^[\w.-]+$/.test(b.table || 'Submissions')) throw httpError(400, 'Nom de table invalide');
  if (JSON.stringify(b).length > 512000) throw httpError(413, 'Visualisation trop volumineuse');
  return b;
}
const dashboardsUsing = id => db.all('SELECT name, items FROM dashboards').filter(d => JSON.parse(d.items).some(i => i.visId === id)).map(d => d.name);

// Routes of the explorer. sess: platform session (the person's own, or the one of a data source);
// actor: who owns what is saved: the platform login, or "user:<id>" for an account of the application
async function explorer(ctx, sess, actor) {
  const { p, q, method, log } = ctx, scope = scopeOf(sess), sourceId = sess.sourceId || null;
  let m;
  if (method === 'GET' && p === '/api/projects') return api.projects(sess);
  if ((m = p.match(/^\/api\/projects\/([^/]+)\/forms(?:\/([^/]+)\/(tables|fields|labels|data|transforms)(?:\/([\w-]{6,64}))?)?$/))) {
    const pid = decodeURIComponent(m[1]), fid = m[2] && decodeURIComponent(m[2]), what = m[3], id = m[4];
    if (method === 'GET' && !id) {
      if (!what) return api.forms(sess, pid);
      if (what === 'data') { await serveData(ctx, sess, pid, fid); return undefined; }
      if (what !== 'transforms') return api[what](sess, pid, fid);
    }
    // Field transformations of a form: readable by anyone who can open the form, editable by their author
    if (what === 'transforms') {
      await ensureAccess(sess, pid, fid);
      if (!id && method === 'GET') return db.all('SELECT * FROM transforms WHERE scope = ? AND project_id = ? AND form_id = ? ORDER BY rowid', scope, pid, fid).map(r => transformView(r, actor));
      const T = t => ({ type: 'champ calculé', id: t.id, name: `${t.name} (${formNames.get(`${scope}|${pid}|${fid}`) || fid})` });
      if (!id && method === 'POST') {
        const t = cleanTransform(await ctx.body());
        if (!/^[\w-]{6,64}$/.test(t.id || '') || db.get('SELECT 1 FROM transforms WHERE id = ?', t.id)) t.id = crypto.randomUUID();
        db.run('INSERT INTO transforms (id, scope, project_id, form_id, owner, owner_name, body, updated_at) VALUES (?,?,?,?,?,?,?,?)', t.id, scope, pid, fid, actor.id, actor.name, JSON.stringify(t), Date.now());
        log({ category: 'visualisation', action: 'champ calculé créé', target: T(t), details: { type: t.kind } });
        return { status: 201, body: transformView(db.get('SELECT * FROM transforms WHERE id = ?', t.id), actor) };
      }
      const old = id && db.get('SELECT * FROM transforms WHERE id = ? AND scope = ? AND project_id = ? AND form_id = ?', id, scope, pid, fid);
      if (!old) throw httpError(404, 'Transformation introuvable');
      if (old.owner !== actor.id && !actor.admin) throw httpError(403, `Seul son auteur (${old.owner_name || old.owner}) peut modifier ou supprimer ce champ. Créez-en une copie.`);
      if (method === 'PUT') {
        const t = cleanTransform(await ctx.body());
        db.run('UPDATE transforms SET body = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...t, id }), Date.now(), id);
        log({ category: 'visualisation', action: 'champ calculé modifié', target: T({ ...t, id }) });
        return transformView(db.get('SELECT * FROM transforms WHERE id = ?', id), actor);
      }
      if (method === 'DELETE') { db.run('DELETE FROM transforms WHERE id = ?', id); log({ category: 'visualisation', action: 'champ calculé supprimé', target: T(JSON.parse(old.body)) }); return { ok: true }; }
    }
  }

  // Data cache panel
  const mayClear = !ctx.user || ctx.user.role === 'admin'; // a source's cache also feeds the dashboards of others
  if (p === '/api/cache' && method === 'GET') {
    return {
      settings: { freshMinutes: CACHE_MINUTES, maxStaleHours: CACHE_MAX_STALE_HOURS, fullRefreshHours: CACHE_FULL_REFRESH_HOURS, incremental: sess.demo || connectorOf(sess).incremental(cacheScope(sess)), perUser: !sess.demo && !sourceId && connectorOf(sess).sharedCache === false, platform: connectorOf(sess).label, mayClear },
      totals: dataCache.totals(), entries: await cacheEntries(sess),
    };
  }
  if (p === '/api/cache' && method === 'DELETE') {
    if (!mayClear) throw httpError(403, 'Seul un administrateur peut vider le cache d\'une source partagée.');
    const keys = new Set((await cacheEntries(sess)).filter(e => !e.refreshing).map(e => e.key)), deleted = dataCache.clear(x => keys.has(x.key));
    log({ category: 'donnees', action: 'cache vidé', details: { serveur: scope, entrees: deleted } });
    return { deleted };
  }
  if ((m = p.match(/^\/api\/cache\/([0-9a-f]{32})(\/refresh)?$/))) {
    const meta = dataCache.meta(m[1]);
    if (!meta || meta.server !== cacheScope(sess)) throw httpError(404, 'Entrée de cache introuvable');
    await ensureAccess(sess, meta.pid, meta.fid);
    if (m[2] && method === 'POST') {
      const body = await ctx.body();
      await datasets.refresh(m[1], datasets.contextFor(sess, meta.pid, meta.fid, meta.table, meta.params || {}).ctx, body.full ? 'full' : 'auto');
      return (await cacheEntries(sess)).find(e => e.key === m[1]) || {};
    }
    if (!m[2] && method === 'DELETE') { if (!mayClear) throw httpError(403, 'Seul un administrateur peut vider le cache d\'une source partagée.'); dataCache.delete(m[1]); return { ok: true }; }
  }

  // Saved visualizations: visible to everyone connected to the same server, editable by their owner.
  if (p === '/api/visualizations' && method === 'GET') {
    // only list visualizations whose project this account can access
    const allowed = new Set((await api.projects(sess)).map(x => String(x.id)));
    return db.all('SELECT id, name, type, owner, owner_name, updated_at, json_extract(body, \'$.projectId\') AS pid FROM visualizations WHERE scope = ?', scope).filter(v => !v.pid || allowed.has(String(v.pid)))
      .map(v => ({ id: v.id, name: v.name, type: v.type, updatedAt: new Date(v.updated_at).toISOString(), owner: v.owner, ownerName: v.owner_name, mine: v.owner === actor.id, editable: v.owner === actor.id || actor.admin }));
  }
  const V = v => ({ type: 'visualisation', id: v.id, name: v.name });
  if (p === '/api/visualizations' && method === 'POST') {
    const b = cleanVis(await ctx.body()), id = crypto.randomUUID();
    await ensureAccess(sess, b.projectId, b.formId);
    db.run('INSERT INTO visualizations (id, scope, source_id, owner, owner_name, name, type, body, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', id, scope, sourceId, actor.id, actor.name, String(b.name || ''), String(b.type || ''), JSON.stringify(b), Date.now());
    log({ category: 'visualisation', action: 'création', target: V({ id, name: b.name }), details: { type: b.type, formulaire: b.formId } });
    return { status: 201, body: visView(db.get('SELECT * FROM visualizations WHERE id = ?', id), actor) };
  }
  if ((m = p.match(/^\/api\/visualizations\/([\w-]+)$/))) {
    const old = db.get('SELECT * FROM visualizations WHERE id = ? AND scope = ?', m[1], scope);
    if (!old) throw httpError(404, 'Visualisation introuvable sur ce serveur.');
    if (method === 'GET') return visView(old, actor);
    if (old.owner && old.owner !== actor.id && !actor.admin) throw httpError(403, 'Seul son auteur peut modifier ou supprimer cette visualisation. Utilisez « Enregistrer sous ».');
    if (method === 'PUT') {
      const b = cleanVis(await ctx.body());
      await ensureAccess(sess, b.projectId, b.formId);
      const before = JSON.parse(old.body);
      db.run('UPDATE visualizations SET source_id = ?, owner = ?, owner_name = ?, name = ?, type = ?, body = ?, updated_at = ? WHERE id = ?', sourceId || old.source_id, old.owner || actor.id, old.owner_name || actor.name, String(b.name || ''), String(b.type || ''), JSON.stringify(b), Date.now(), old.id);
      const pub = dashboardsUsing(old.id);
      log({ category: 'visualisation', action: 'modification', target: V({ id: old.id, name: b.name }), details: { changements: events.diff(before, b, ['name', 'title', 'type', 'projectId', 'formId', 'table', 'from', 'to', 'reviewState', 'rows', 'columns', 'filters', 'measure', 'options']), ...(pub.length ? { tableaux: pub } : {}) } });
      return visView(db.get('SELECT * FROM visualizations WHERE id = ?', old.id), actor);
    }
    if (method === 'DELETE') {
      const pub = dashboardsUsing(old.id);
      if (pub.length && q.force !== '1') throw Object.assign(httpError(409, `Cette visualisation est affichée dans : ${pub.join(', ')}.`), { confirm: true });
      db.run('DELETE FROM visualizations WHERE id = ?', old.id);
      log({ category: 'visualisation', action: 'suppression', target: V(old), details: pub.length ? { tableaux: pub } : {} });
      return { ok: true };
    }
  }
  return null;
}

// ---------------------------------------------------------------- http plumbing

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
  const h = { 'Content-Type': type, 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
  if (typeof data === 'string' && data.length > 16384 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) {
    const gz = zlib.gzipSync(data);
    res.writeHead(status, { ...h, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    return res.end(gz);
  }
  res.writeHead(status, h);
  res.end(data);
}

async function readBody(req) {
  let data = '';
  for await (const chunk of req) { data += chunk; if (data.length > 2e6) throw httpError(413, 'Requête trop volumineuse'); }
  try { return data ? JSON.parse(data) : {}; } catch { throw httpError(400, 'JSON invalide'); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

// Libraries are bundled into public/vendor by the Docker build. If missing (plain `node server.js`), use the CDN.
const VENDOR_CDN = {
  '/vendor/echarts.min.js': 'https://cdnjs.cloudflare.com/ajax/libs/echarts/5.5.1/echarts.min.js',
  '/vendor/leaflet.min.js': 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  '/vendor/leaflet.min.css': 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
};

function serveStatic(req, res, pathname) {
  if (VENDOR_CDN[pathname] && !fs.existsSync(path.join(PUBLIC_DIR, pathname))) {
    res.writeHead(302, { Location: VENDOR_CDN[pathname] });
    return res.end();
  }
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return send(res, 404, 'Not found', 'text/plain');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const application = openApi({
  db, accounts, sources, datasets, compute, scheduler, events, limiter, setup,
  info() {
    const size = f => { try { return fs.statSync(f).size; } catch { return 0; } }, dir = path.join(path.dirname(db.file), 'backups');
    let backups = []; try { backups = fs.readdirSync(dir).filter(f => f.endsWith('.db.gz')).sort().reverse().map(f => ({ name: f, size: size(path.join(dir, f)) })); } catch { /* none yet */ }
    const n = t => db.get(`SELECT count(*) AS n FROM ${t}`).n;
    return { version: VERSION, node: process.version, startedAt: STARTED, database: { file: path.basename(db.file), size: size(db.file) + size(`${db.file}-wal`), backups, keep: BACKUP_KEEP, counts: { comptes: n('users'), groupes: n('groups'), sources: n('sources'), visualisations: n('visualizations'), tableaux: n('dashboards'), planifications: n('schedules'), evenements: n('events') } }, cache: dataCache.totals(), scheduler: scheduler.status(), keyOrigin: secrets.origin === 'APP_SECRET' ? 'APP_SECRET' : 'data/secret.key', platformLogin: PLATFORM_LOGIN, demo: ALLOW_DEMO, retentionDays: events.retentionDays };
  },
});
const STARTED = Date.now();

const reply = (res, out) => { if (out === undefined || res.writableEnded || res.headersSent) return; if (out && out.status >= 200 && out.status < 300 && 'body' in out) return send(res, out.status, out.body); send(res, 200, out); };

const server = http.createServer(async (req, res) => {
  let id = {}, who = { id: '', name: '', ip: '', agent: '', session: '' };
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname, method = req.method;
    const q = Object.fromEntries(url.searchParams);

    if (!p.startsWith('/api/')) return serveStatic(req, res, p);
    if (p === '/api/health') return send(res, 200, { ok: true });

    // CSRF guard for state-changing calls: require same-origin JSON requests
    if (method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json')) {
      return send(res, 415, { error: 'Content-Type application/json requis' });
    }
    who.ip = clientIp(req); who.agent = req.headers['user-agent'] || '';

    // ---------- public endpoints
    if (p === '/api/config') {
      const platforms = PLATFORMS.map(x => ({ id: x, label: CONNECTORS[x].label, ...SERVERS[x], presets: PRESETS[x] || [] }));
      return send(res, 200, { platforms, platformLogin: PLATFORM_LOGIN, needsSetup: accounts.count() === 0, allowedServers: ALLOWED_SERVERS, allowDemo: ALLOW_DEMO });
    }
    if (p === '/api/login' && method === 'POST') return send(res, 200, await login(req, res, await readBody(req), who));
    if (p === '/api/setup' && method === 'POST') {
      const u = await application.setup(await readBody(req), who), { token, expires } = accounts.openSession(u, who);
      setSessionCookie(req, res, token, expires);
      return send(res, 201, application.me(u, { expiresAt: expires }));
    }

    id = identify(req);
    const { user, s, plat } = id;
    if (user) who = { ...who, id: user.id, name: user.name, session: s.id.slice(0, 10) };
    else if (plat) who = { ...who, id: plat.email, name: plat.name, session: shortId(plat.sid) };
    const log = e => events.log(who, e);

    if (p === '/api/logout' && method === 'POST') {
      if (user) accounts.closeSession(s.id);
      if (plat) { sessions.delete(plat.sid); if (!plat.demo) connectorOf(plat).logout(plat).catch(() => {}); }
      if (user || plat) log({ category: 'connexion', action: 'déconnexion' });
      setSessionCookie(req, res, null);
      return send(res, 200, { ok: true });
    }
    if (!user && !plat) return send(res, 401, { error: p === '/api/me' ? 'Non connecté' : 'Veuillez vous connecter.', relogin: true });
    if (p === '/api/me') return send(res, 200, user ? application.me(user, s) : me(plat));

    // ---------- everything below requires a session
    // a temporary password only gives the right to choose another one
    if (user && user.mustChange && p !== '/api/account/password') return send(res, 403, { error: 'Choisissez d\'abord votre mot de passe.', mustChange: true });
    const ctx = { req, res, p, q, method, user, s, who, log, body: () => readBody(req) };

    if (/^\/api\/(projects|visualizations|cache)(\/|$)/.test(p)) {
      let out;
      if (plat) out = await explorer(ctx, plat, { id: plat.email, name: plat.name, admin: false });
      else {
        // account of the application: through a data source granted to it
        if (user.role === 'viewer') throw httpError(403, 'Votre compte donne accès aux tableaux de bord, pas à l\'explorateur.');
        const sourceId = String(req.headers['x-source'] || q.source || '');
        if (!sourceId) throw httpError(400, 'Choisissez une source de données.');
        if (!accounts.canUseSource(user, sourceId)) throw httpError(403, 'Vous n\'avez pas accès à cette source de données.');
        const body = method === 'GET' || method === 'DELETE' ? null : await readBody(req); // read once: use() may call again after a new sign-in
        out = await sources.use(sourceId, sess => explorer({ ...ctx, body: async () => body || {} }, sess, { id: `user:${user.id}`, name: user.name, admin: user.role === 'admin' }));
      }
      if (out === null) return send(res, 404, { error: 'Endpoint inconnu' });
      return reply(res, out);
    }
    if (plat && p === '/api/exports' && method === 'POST') { // (accounts of the application: lib/api.js)
      const b = await ctx.body();
      log({ category: 'export', action: String(b.kind).startsWith('raw') ? 'téléchargement de données brutes' : 'téléchargement de résultats', target: { type: 'visualisation', name: String(b.name || '') }, details: { format: String(b.kind || '').slice(0, 20), lignes: Number(b.rows) || undefined, serveur: scopeOf(plat) } });
      return send(res, 200, { ok: true });
    }
    const r = await application.handle(ctx);
    if (!r) return send(res, 404, { error: 'Endpoint inconnu' });
    reply(res, r.out);
  } catch (err) {
    if (!err.status || err.status >= 500) console.error(`${req.method} ${req.url} :`, err.status ? err.message : err);
    if (err.relogin && id.plat) sessions.delete(id.plat.sid); // the platform refused the token: sign in again
    if (err.status === 403 && who.id) events.log(who, { category: 'droit', action: 'accès refusé', result: 'refuse', target: { type: 'adresse', name: `${req.method} ${String(req.url).split('?')[0].slice(0, 200)}` }, details: { raison: err.message } });
    if (res.headersSent) return res.destroy();
    send(res, err.status && err.status < 600 ? err.status : 500, { error: err.status ? err.message : 'Erreur interne du serveur.', relogin: !!err.relogin && !id.user, ...(err.confirm ? { confirm: true } : {}) });
  }
});

// never let a stray promise take the whole server down
process.on('unhandledRejection', e => console.error('Erreur non gérée :', e && e.message ? e.message : e));

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  if (stopping) return; stopping = true;
  scheduler.stop(); events.log(SYSTEM, { category: 'systeme', action: 'arrêt de l\'application' });
  const end = () => { db.close(); process.exit(0); };
  server.close(end); server.closeIdleConnections(); setTimeout(end, 5000).unref();
});

function housekeeping() {
  try {
    const file = backup(db, path.join(path.dirname(db.file), 'backups'), BACKUP_KEEP);
    if (file) events.log(SYSTEM, { category: 'systeme', action: 'sauvegarde de la base', target: { type: 'fichier', name: path.basename(file) } });
    accounts.purgeSessions(); scheduler.purge(); compute.purge();
    const n = events.purge(); if (n) events.log(SYSTEM, { category: 'systeme', action: 'purge du journal', details: { evenements: n, conservation_jours: events.retentionDays } });
  } catch (e) { console.error('maintenance :', e.message); events.log(SYSTEM, { category: 'systeme', action: 'maintenance', result: 'erreur', details: { erreur: e.message } }); }
}

server.listen(PORT, () => {
  console.log(`Data Net Visualizer ${VERSION} running on http://localhost:${PORT}`);
  console.log(`Plateformes : ${PLATFORMS.map(p => CONNECTORS[p].label + (SERVERS[p].lockServer ? ` (limitée à ${SERVERS[p].defaultServer})` : '')).join(', ')}`);
  const t = dataCache.totals();
  console.log(`Cache: ${CACHE_PERSIST ? `disque (${t.entries} entrées, ${(t.diskBytes / 1048576).toFixed(1)} Mo)` : 'mémoire seulement'}, frais ${CACHE_MINUTES} min, max ${CACHE_MEMORY_MB} Mo en mémoire`);
  if (imported) console.log(`Base : ${imported} visualisation(s) et champ(s) calculé(s) repris des anciens fichiers JSON`);
  events.log(SYSTEM, { category: 'systeme', action: 'démarrage de l\'application', details: { version: VERSION, node: process.version, ...(imported ? { elements_repris: imported } : {}) } });
  if (!accounts.count()) console.log(`\n  ┌──────────────────────────────────────────────────────────────┐\n  │  Aucun compte administrateur. Ouvrez l'application, puis     │\n  │  « Créer le compte administrateur », avec ce code :          │\n  │                                                              │\n  │      Code d'installation : ${setupCode}                         │\n  └──────────────────────────────────────────────────────────────┘\n`);
  scheduler.start();
  setTimeout(housekeeping, 10_000).unref(); setInterval(housekeeping, 6 * 3600e3).unref();
});
