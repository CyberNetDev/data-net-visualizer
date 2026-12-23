// Runs in a separate thread: reads cached records, applies the reader's restrictions and computes what a chart
// draws (public/engine.js). The web server keeps answering meanwhile, and a formula or a regular expression
// that never ends is stopped with the thread (compute.js).

const { parentPort } = require('node:worker_threads');
const zlib = require('node:zlib');
const Engine = require('../public/engine.js');

// records of the last job: the charts of a dashboard often read the same tables one after the other
let last = { tag: '', results: null };

function load({ meta, vis, bufs, tag, rules }) {
  const X = { state: vis, data: [], allFields: meta.fields, fields: [], fieldMap: new Map(), tables: [], tableInfo: new Map(), labels: meta.labels, transforms: meta.transforms, compiled: new Map(), displayFormats: new Map(), memoStore: new Map(), fallbackSystem: false };
  const E = Engine.create(X);
  E.setTables(meta.tables);
  E.compileTransforms();
  E.setFieldsForTable();
  if (!tag || last.tag !== tag) { last = { tag: '', results: null }; last = { tag, results: bufs.map(b => JSON.parse(zlib.gunzipSync(b).toString('utf8'))) }; }
  const { results } = last;
  X.data = E.restrict(Engine.joinRows(results), rules);
  return { X, E, results };
}
const strip = r => { const { __parent, ...o } = r; return o; };

const JOBS = {
  // model of a visualization
  model(job) {
    const { X, E } = load(job);
    const subtitle = E.subtitle(job.names || {});
    const problem = E.problem();
    if (problem) return { problem, subtitle };
    return { model: E.compute(), subtitle, rows: X.data.length };
  },
  // rows of one table, limited to what the reader may see, in the shape of the cache (explorer)
  rows(job) {
    const { X, results } = load(job);
    return { gz: zlib.gzipSync(JSON.stringify({ rows: X.data.map(strip), filtered: results[results.length - 1].filtered }), { level: 4 }), count: X.data.length };
  },
  // records behind a visualization, with labels (raw export from a dashboard)
  records(job) {
    const { X, E } = load(job);
    const cols = X.fields.filter(f => E.kindOf(f) !== 'geo');
    const read = cols.map(f => {
      const k = E.kindOf(f);
      return r => { const v = E.get(r, f.path); if (v == null || v === '') return null; if (k === 'num' || k === 'date') return typeof v === 'object' ? JSON.stringify(v) : v; return E.valueLabel({ path: f.path, split: false }, Array.isArray(v) ? v.join(' ') : typeof v === 'object' ? JSON.stringify(v) : v); };
    });
    const rows = X.data.filter(E.passesFilters);
    return {
      columns: [{ label: 'Identifiant' }, ...cols.map(f => { const k = E.kindOf(f); return { label: E.fieldLabel(f), num: k === 'num', date: k === 'date' ? (['date', 'today'].includes(f.type) ? 'date' : 'datetime') : undefined, format: { thousands: false } }; })],
      rows: rows.slice(0, job.max).map(r => [r.__id, ...read.map(f => f(r))]), total: rows.length,
    };
  },
  // values present in a field of the main table (to define a restriction)
  values(job) {
    const { X, E } = load(job), f = X.fieldMap.get(job.path);
    if (!f) return { values: [] };
    const n = new Map();
    for (const r of X.data) for (const v of E.dimValues(r, { path: job.path })) n.set(v, (n.get(v) || 0) + 1);
    const cmp = E.compareKeys([{ path: job.path }]);
    return { values: [...n].sort((a, b) => cmp(a[0], b[0])).slice(0, 5000).map(([v, count]) => ({ value: v, label: E.valueLabel({ path: job.path }, v), count })) };
  },
};

parentPort.on('message', ({ id, kind, job }) => {
  try { parentPort.postMessage({ id, out: JOBS[kind](job) }); } catch (e) { parentPort.postMessage({ id, error: e.message }); }
});
