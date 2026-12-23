// Results of visualizations computed on the server, for dashboards: only what the chart draws leaves it.
//   metadata (fields, labels, tables) + cached records + the reader's restrictions → model (engine.js)
// Results are kept in the database with a signature of the data they come from: they are recomputed only when
// the records, the visualization or the restrictions change.

const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');
const { Worker } = require('node:worker_threads');
const Engine = require('../public/engine.js');
const { httpError } = require('../connectors/common');
const { connectorOf, scopeOf, ensureAccess } = require('./datasets');

const ENGINE = 1; // to change when a model changes shape: stored results are then recomputed
const TIMEOUT = Number(process.env.COMPUTE_TIMEOUT_SECONDS || 120) * 1000;
const hashes = new WeakMap(); // labels of a form: hashed once per loaded object
const shaOf = o => { if (!o) return ''; if (!hashes.has(o)) hashes.set(o, sha(o)); return hashes.get(o); };
const sha = v => crypto.createHash('sha1').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

// one thread at a time, jobs in order; replaced when a job takes too long
function openWorker() {
  let w = null, busy = null, seq = 0, idle = null;
  const queue = [];
  const stop = err => { const b = busy; busy = null; if (w) { w.removeAllListeners(); w.terminate(); w = null; } if (b) { clearTimeout(b.timer); b.reject(err); } next(); };
  function next() {
    if (busy || !queue.length) { if (!busy && w && !idle) idle = setTimeout(() => { idle = null; if (!busy && w) { w.terminate(); w = null; } }, 60_000).unref(); return; }
    clearTimeout(idle); idle = null;
    if (!w) {
      w = new Worker(path.join(__dirname, 'compute-worker.js'));
      w.unref();
      w.on('message', m => { if (!busy || m.id !== busy.id) return; const b = busy; busy = null; clearTimeout(b.timer); if (m.error) b.reject(httpError(500, `Calcul impossible : ${m.error}`)); else b.resolve(m.out); next(); });
      w.on('error', e => stop(httpError(500, `Calcul interrompu : ${e.message}`)));
    }
    busy = queue.shift();
    busy.timer = setTimeout(() => stop(httpError(503, 'Le calcul a été interrompu : il dure trop longtemps. Réduisez la période ou simplifiez la visualisation.')), TIMEOUT);
    w.postMessage({ id: busy.id, kind: busy.kind, job: busy.job });
  }
  return { run: (kind, job) => new Promise((resolve, reject) => { queue.push({ id: ++seq, kind, job, resolve, reject }); next(); }) };
}

function openCompute(db, sources, datasets) {
  const worker = openWorker();
  const inflight = new Map();

  // what the engine needs to know about a form; `snapshot`: transformations saved with the visualization, used
  // first so that a change made by somebody else in the form's library does not alter a published chart
  async function describe(sess, pid, fid, snapshot = []) {
    const C = connectorOf(sess);
    await ensureAccess(sess, pid, fid);
    const [tables, fields, labels, forms] = await Promise.all([C.tables(sess, pid, fid), C.fields(sess, pid, fid), C.labels(sess, pid, fid).catch(e => { if (e.relogin) throw e; return null; }), C.forms(sess, pid)]);
    const own = new Set(snapshot.map(t => t.id));
    const library = db.all('SELECT id, body FROM transforms WHERE scope = ? AND project_id = ? AND form_id = ?', scopeOf(sess), String(pid), fid).filter(t => !own.has(t.id)).map(t => ({ ...JSON.parse(t.body), id: t.id }));
    return { tables, fields, labels, transforms: [...snapshot, ...library], formName: forms.find(f => f.id === fid)?.name || fid };
  }
  function chainOf(meta, table) {
    const X = { tables: [], tableInfo: new Map(), state: {}, labels: null };
    const E = Engine.create(X);
    E.setTables(meta.tables);
    if (!X.tables.includes(table)) throw httpError(404, 'La table de cette visualisation n\'existe plus dans le formulaire.');
    return [...E.ancestorsOf(table), table];
  }
  // ordered cache entries of a table and its parents, up to date according to `opts` (datasets.ensure)
  async function records(sess, meta, { projectId, formId, table, from, to, reviewState }, opts) {
    const chain = chainOf(meta, table).map(t => datasets.contextFor(sess, projectId, formId, t, { from, to, reviewState }));
    const states = await Promise.all(chain.map(c => datasets.ensure(c, opts)));
    // used by a dashboard: the last to be removed when the disk space reserved for the cache is full
    const metas = chain.map(c => { const m = datasets.cache.meta(c.key), until = Date.now() + 30 * 864e5; return m && (m.keepUntil || 0) < until - 864e5 ? datasets.cache.touch(c.key, { keepUntil: until }) : m; });
    return { chain, states, metas };
  }
  // compressed records, with a tag that names their exact version (compute-worker.js reuses the last ones read)
  async function buffers(chain) {
    const bufs = await Promise.all(chain.map(async c => (await datasets.cache.body(c.key)) || (await datasets.refresh(c.key, c.ctx, 'full'), datasets.cache.body(c.key))));
    return { bufs, tag: sha(chain.map((c, i) => [c.key, datasets.cache.meta(c.key)?.version, bufs[i].length])) };
  }

  const norm = v => ({ ...Engine.blankState(), ...v, table: v.table || 'Submissions', options: { ...Engine.blankState().options, ...v.options, ...(v.options?.pretty === false && v.options.lang == null ? { lang: '__raw' } : {}) } });
  const REVIEW = { 'null,approved,edited,hasIssues': 'Sans les rejetées', approved: 'Approuvées uniquement' };

  // vis: row of the table visualizations. opts: { refreshMode, wait, background }
  // → { model | problem, subtitle, checkedAt, dataAt, refreshing, note, error }
  async function widget(vis, rules, opts = {}) {
    const key = sha([vis.id, rules]), stored = db.get('SELECT * FROM results WHERE key = ?', key);
    const unpack = r => JSON.parse(zlib.gunzipSync(r.body).toString('utf8'));
    if (!vis.source_id) return { problem: 'La source de données de cette visualisation a été supprimée.' };
    try {
      return await sources.use(vis.source_id, async sess => {
        const body = norm(JSON.parse(vis.body));
        const meta = await describe(sess, body.projectId, body.formId, body.transforms || []);
        const { chain, states, metas } = await records(sess, meta, body, opts);
        const info = {
          checkedAt: Math.min(...metas.map(m => m.at)), dataAt: Math.max(...metas.map(m => m.dataAt)),
          refreshing: states.includes('stale') || chain.some(c => datasets.cache.inflight.has(c.key)), note: metas.map(m => m.note).filter(Boolean).join(' ') || undefined,
        };
        const sig = sha([ENGINE, vis.updated_at, metas.map(m => [m.key, m.version]), meta.transforms, shaOf(meta.labels), meta.fields, meta.formName]);
        if (stored && stored.sig === sig) { if (Date.now() - stored.used_at > 3600e3) db.run('UPDATE results SET used_at = ? WHERE key = ?', Date.now(), key); return { ...unpack(stored), ...info }; }
        // the same chart asked by several readers at once is computed once
        const once = `${key}|${sig}`;
        if (!inflight.has(once)) {
          inflight.set(once, (async () => {
            const { transforms, ...state } = body;
            const out = await worker.run('model', { vis: state, meta: { tables: meta.tables, fields: meta.fields, labels: meta.labels, transforms: meta.transforms }, ...await buffers(chain), rules, names: { formName: meta.formName, reviewLabel: REVIEW[body.reviewState] || '' } });
            if (db.get('SELECT 1 FROM visualizations WHERE id = ?', vis.id)) db.run('INSERT INTO results (key, vis_id, sig, body, computed_at, used_at) VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET sig = excluded.sig, body = excluded.body, computed_at = excluded.computed_at, used_at = excluded.used_at', key, vis.id, sig, zlib.gzipSync(JSON.stringify(out)), Date.now(), Date.now());
            return out;
          })().finally(() => inflight.delete(once)));
        }
        return { ...await inflight.get(once), ...info };
      });
    } catch (e) {
      // platform down, credentials refused…: the last result stays on screen, with the reason
      if (stored && (e.status === 502 || e.status === 503 || e.status === 500 || !e.status)) return { ...unpack(stored), checkedAt: stored.computed_at, dataAt: stored.computed_at, error: e.message };
      throw e;
    }
  }

  return {
    widget,
    describe,
    // records behind a visualization, for a raw export
    recordsOf: (vis, rules, max) => sources.use(vis.source_id, async sess => {
      const body = norm(JSON.parse(vis.body)), meta = await describe(sess, body.projectId, body.formId, body.transforms || []);
      const { chain } = await records(sess, meta, body, { background: false });
      const { transforms, ...state } = body;
      return worker.run('records', { vis: state, meta: { tables: meta.tables, fields: meta.fields, labels: meta.labels, transforms: meta.transforms }, ...await buffers(chain), rules, max });
    }),
    // rows of a table limited by rules, as the explorer receives them (gzip)
    async limitedRows(sess, pid, fid, table, q, rules, opts) {
      const meta = await describe(sess, pid, fid);
      const { chain, states, metas } = await records(sess, meta, { projectId: pid, formId: fid, table, ...q }, opts);
      const out = await worker.run('rows', { vis: { ...Engine.blankState(), table }, meta: { tables: meta.tables, fields: meta.fields, labels: meta.labels, transforms: [] }, ...await buffers(chain), rules });
      return { ...out, state: states[states.length - 1], meta: metas[metas.length - 1], refreshing: chain.some(c => datasets.cache.inflight.has(c.key)) };
    },
    async fieldValues(sess, pid, fid, fieldPath) {
      const meta = await describe(sess, pid, fid), table = 'Submissions';
      const main = meta.tables.map(t => (typeof t === 'object' ? t : { id: t }));
      const deepest = main.filter(t => t.variant).pop(); // DHIS2 analytics: the lowest level knows all the others
      const { chain } = await records(sess, meta, { projectId: pid, formId: fid, table: deepest ? deepest.id : table }, { background: false });
      return worker.run('values', { vis: { ...Engine.blankState(), table: deepest ? deepest.id : table }, meta: { tables: meta.tables, fields: meta.fields, labels: meta.labels, transforms: [] }, ...await buffers(chain), rules: [], path: fieldPath });
    },
    // cache entries a visualization depends on (scheduler)
    async entriesOf(vis, sess) {
      const body = norm(JSON.parse(vis.body)), meta = await describe(sess, body.projectId, body.formId, body.transforms || []);
      return chainOf(meta, body.table).map(t => ({ ...datasets.contextFor(sess, body.projectId, body.formId, t, body), formName: meta.formName }));
    },
    purge: () => db.run('DELETE FROM results WHERE used_at < ?', Date.now() - 60 * 864e5).changes,
  };
}

module.exports = { openCompute };
