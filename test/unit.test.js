// Units: calculation engine, Excel files, schedule times, accounts, journal, encryption
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Engine = require('../public/engine.js');
const X = require('../public/export.js');
const demo = require('../demo-data');
const { extractLabels } = require('../xform');
const { nextRun, cleanFreq, describe } = require('../lib/scheduler');
const { openDb, importJson, backup } = require('../lib/db');
const { openEvents } = require('../lib/events');
const { openSecrets } = require('../lib/secrets');
const { openAccounts } = require('../lib/accounts');

const FID = 'household_survey';
function engine(state, { table = 'Submissions', rules = [], transforms = [] } = {}) {
  const x = { state: { ...Engine.blankState(), ...state, table, options: { ...Engine.blankState().options, ...state.options } }, data: [], allFields: demo.fields().filter(f => f.type !== 'structure').map(f => ({ ...f, repeat: f.type === 'repeat' })), labels: extractLabels(demo.formXml()), transforms, compiled: new Map(), displayFormats: new Map(), memoStore: new Map(), fallbackSystem: true };
  const E = Engine.create(x);
  E.setTables(demo.tables()); E.compileTransforms(); E.setFieldsForTable();
  x.data = E.restrict(Engine.joinRows([...E.ancestorsOf(table), table].map(t => ({ rows: structuredClone(demo.data(FID, t, {}).rows) }))), rules);
  return { E, x };
}

test('engine: a model holds results and labels, not records', () => {
  const { E, x } = engine({ type: 'column', rows: [{ path: 'location/region' }], columns: [{ path: 'household/water_source' }] });
  const m = E.compute();
  assert.equal(m.grandTotal, x.data.length);
  assert.equal(m.rowTotals.reduce((a, b) => a + b, 0), x.data.length);
  assert.ok(m.cats.includes('Zinder') && m.series.includes('Forage'));
  assert.ok(!JSON.stringify(m).includes('uuid:'));
  const t = Engine.tableOf(m);
  assert.deepEqual(t.columns.map(c => c.label), ['Région', ...m.series, 'Total']);
  assert.equal(t.total.at(-1), x.data.length);
  // a map keeps positions and categories only; ids and authors are added for the explorer alone
  const map = engine({ type: 'map', columns: [{ path: 'location/region' }] }).E;
  assert.equal(map.compute().points[0].length, 3);
  assert.equal(map.compute({ detail: true }).points[0].length, 5);
});

test('engine: every chart type gives a table that can be exported', () => {
  const num = { agg: 'avg', field: 'household/monthly_income' };
  for (const { id } of Engine.VIS) {
    const { E } = engine({ type: id, rows: [{ path: id === 'scatter' ? 'household/hh_size' : 'location/region' }], columns: [{ path: 'household/water_source' }], measure: num });
    assert.equal(E.problem(), null, id);
    const t = Engine.tableOf(E.compute());
    assert.ok(t.columns.length >= 2 && t.rows.length >= 1, id);
    assert.ok(t.rows.every(r => r.length === t.columns.length), `${id}: as many cells as columns`);
  }
});

test('engine: restrictions apply to the record and to its repeats, and fail closed', () => {
  const rules = [{ path: 'location/region', values: ['zinder'] }];
  const all = engine({}).x.data.filter(r => r.location.region === 'zinder').length;
  const main = engine({}, { rules }).x.data;
  assert.ok(all > 0 && main.length === all && main.every(r => r.location.region === 'zinder'));
  const kids = engine({}, { table: 'Submissions.members.vaccines', rules }).x.data;
  assert.ok(kids.length > 0 && kids.every(v => v.__parent.__parent.location.region === 'zinder'));
  assert.equal(engine({}, { rules: [{ path: 'location/ancien_champ', values: ['x'] }] }).x.data.length, 0, 'unknown field: nothing');
  assert.equal(engine({}, { rules: [{ path: 'location/region', values: [] }] }).x.data.length, 0, 'no value: nothing');
  assert.equal(engine({}, { rules: [...rules, { path: 'location/region', values: ['maradi'] }] }).x.data.length, 0, 'every rule must be met');
});

test('engine: labels containing the separator are not split', () => {
  const { E, x } = engine({ type: 'column', rows: [{ path: '__system/submitterName' }] });
  x.data.forEach((r, i) => { r.__system.submitterName = i % 2 ? 'A · B' : 'C'; });
  assert.deepEqual(E.compute().cats, ['A · B', 'C']);
});

test('exports: Excel file and CSV protection', async () => {
  const b = await X.xlsx([{ name: 'A/B', columns: [{ label: 'x' }, { label: 'n', num: true }], rows: [['é & <b>', 1.5]], total: ['Total', 1.5] }]);
  const buf = Buffer.from(await b.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK');
  assert.ok(buf.includes('xl/worksheets/sheet1.xml'));
  assert.equal(X.serial('2026-03-01', false), 46082);
  assert.equal(X.csvText([['=1+1', '-5', '-x', 'a,b']]), '\ufeff\'=1+1,-5,\'-x,"a,b"');
});

test('schedules: next run in the time zone', () => {
  const at = Date.parse('2026-12-23T18:31:00Z'), iso = (f, tz, t = at) => new Date(nextRun(f, tz, t)).toISOString();
  assert.equal(iso({ every: 'day', at: '06:00' }, 'Africa/Lagos'), '2026-12-24T05:00:00.000Z');
  assert.equal(iso({ every: 'day', at: '19:32' }, 'Africa/Lagos'), '2026-12-23T18:32:00.000Z');
  assert.equal(iso({ every: 'week', days: [1, 3], at: '07:30' }, 'Africa/Lagos'), '2026-12-28T06:30:00.000Z');
  assert.equal(iso({ every: 'month', day: 31, at: '01:00' }, 'Africa/Niamey', Date.parse('2027-02-01T00:00:00Z')), '2027-02-28T00:00:00.000Z');
  assert.equal(iso({ every: 'day', at: '12:00' }, 'Europe/Paris', Date.parse('2027-03-28T11:00:00Z')), '2027-03-29T10:00:00.000Z');
  assert.equal(describe({ every: 'minutes', n: 120 }), 'toutes les 2 heures');
  for (const f of [{ every: 'minutes', n: 1 }, { every: 'day', at: '25:00' }, { every: 'week', days: [], at: '06:00' }, { every: 'x' }]) assert.throws(() => cleanFreq(f, 5));
});

test('database: import of earlier files, encryption, journal, last administrator', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnv-u-'));
  fs.writeFileSync(path.join(dir, 'visualizations.json'), JSON.stringify([{ id: 'v1-abcdef', server: 'https://c.org', owner: 'a@b.c', name: 'Ancienne', type: 'bar', projectId: '1', formId: 'f', updatedAt: '2026-01-02T00:00:00Z' }]));
  const db = openDb(path.join(dir, 'x.db'));
  assert.equal(importJson(db, dir), 1);
  assert.equal(importJson(db, dir), 0);
  assert.equal(db.get('SELECT scope FROM visualizations').scope, 'https://c.org');
  const s = openSecrets({ dataDir: dir }), c = s.encrypt('clé API');
  assert.ok(!c.includes('clé')); assert.equal(s.decrypt(c), 'clé API');
  assert.throws(() => openSecrets({ dataDir: dir, secret: 'autre' }).decrypt(c), /déchiffrés/);
  const silence = console.log; console.log = () => {};
  try {
    const ev = openEvents(db, { key: s.derive('journal') });
    for (let i = 0; i < 5; i++) ev.log({ id: 'u', name: 'U', ip: '1.2.3.4' }, { category: 'connexion', action: 'connexion', details: { password: 'x', n: i } });
    assert.equal(ev.verify().ok, true);
    assert.ok(!JSON.stringify(ev.list().rows).includes('"x"'));
    assert.equal(ev.list({ text: '1.2.3', result: 'ok', limit: 2 }).rows.length, 2);
    db.run("UPDATE events SET actor_name = 'V' WHERE id = 3");
    assert.equal(ev.verify().brokenAt.id, 3);
    db.run("UPDATE events SET actor_name = 'U' WHERE id = 3"); assert.equal(ev.verify().ok, true);
    db.run('DELETE FROM events WHERE id = 5'); assert.equal(openEvents(db, { key: s.derive('journal') }).verify().ok, false, 'removing the end shows too');
  } finally { console.log = silence; }
  const bk = path.join(dir, 'b');
  assert.equal(backup(db, bk, 3), null, 'nothing to keep before the first account');
  const A = openAccounts(db), a = await A.createUser({ email: 'a@b.org', name: 'A', role: 'admin', password: 'Un-secret-1' });
  assert.throws(() => A.updateUser(a.id, { active: false }, 'autre'), /administrateur/);
  await assert.rejects(A.createUser({ email: 'c@b.org', name: 'C', role: 'admin', password: '12345678' }), /facile/);
  await assert.rejects(A.createUser({ email: 'A@B.org', name: 'C', role: 'viewer', password: 'Un-secret-1' }), /existe déjà/);
  const f = backup(db, bk, 3); assert.ok(fs.existsSync(f));
  assert.equal(backup(db, bk, 3), null, 'just made');
  await A.createUser({ email: 'd@b.org', name: 'D', role: 'viewer', password: 'Un-secret-1' });
  fs.utimesSync(f, new Date(Date.now() - 6 * 3600e3), new Date(Date.now() - 6 * 3600e3));
  assert.equal(backup(db, bk, 3), f, 'the copy of the day is renewed');
  fs.writeFileSync(path.join(dir, 'r.db'), require('node:zlib').gunzipSync(fs.readFileSync(f)));
  const r = openDb(path.join(dir, 'r.db')); assert.equal(r.get('SELECT COUNT(*) AS n FROM users').n, 2); r.close();
  for (const d of ['01', '02', '03']) fs.writeFileSync(path.join(bk, `datanet-2026-01-${d}.db.gz`), '');
  fs.utimesSync(f, 0, 0); backup(db, bk, 3);
  assert.deepEqual(fs.readdirSync(bk).sort().slice(0, 2), ['datanet-2026-01-02.db.gz', 'datanet-2026-01-03.db.gz']);
  db.close();
});
