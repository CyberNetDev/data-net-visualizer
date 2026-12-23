// Accounts, rights, sources, dashboards, schedules and journal, through the real server and simulators.
// Each check calls the API directly: what the pages hide must also be refused here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const port = 4100 + Math.floor(Math.random() * 300), ODK = `http://localhost:${port + 1}`, DHIS2 = `http://localhost:${port + 2}`, B = `http://localhost:${port}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dnv-app-'));
const procs = [];
let output = '';
const start = (args, env = {}) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p); let out = '';
  p.stdout.on('data', d => { out += d; if (args[0] === 'server.js') output += d; if (/http:\/\/localhost/.test(out)) resolve(p); });
  p.stderr.on('data', d => { out += d; if (args[0] === 'server.js') output += d; });
  p.on('exit', c => reject(new Error(`exit ${c}: ${out}`)));
});
const app = () => start(['server.js'], { PORT: String(port), DATA_DIR: DATA, CACHE_DIR: path.join(DATA, 'cache'), CACHE_MINUTES: '5', SCHEDULE_MIN_MINUTES: '1' });
test.after(() => { procs.forEach(p => p.kill()); fs.rmSync(DATA, { recursive: true, force: true }); });

// one browser per person
const person = () => {
  let cookie = '';
  const c = async (method, p, body, headers = {}) => {
    const r = await fetch(B + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: body && JSON.stringify(body) });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* binary */ }
    return { status: r.status, body: json, text, h: r.headers };
  };
  return { get: (p, h) => c('GET', p, null, h), post: (p, b = {}, h) => c('POST', p, b, h), put: (p, b, h) => c('PUT', p, b, h), del: (p, h) => c('DELETE', p, {}, h) };
};
const sim = p => fetch(ODK + p, { method: 'POST' }).then(r => r.json());
const LAYOUT = { projectId: '1', formId: 'household_survey', table: 'Submissions', type: 'column', name: 'Ménages par région', title: 'Ménages par région', rows: [{ path: 'location/region' }], columns: [], filters: [], measure: { agg: 'count', field: '' }, options: {} };

test('accounts, rights, dashboards, schedules, journal', async t => {
  fs.writeFileSync(path.join(DATA, 'visualizations.json'), JSON.stringify([{ ...LAYOUT, id: 'ancienne-visu', server: ODK, owner: 'agent@odk.test', ownerName: 'Koffi', name: 'Ancienne', updatedAt: '2026-01-01T00:00:00Z' }]));
  await start(['test/sim-odk.js', String(port + 1)]);
  await start(['test/sim-dhis2.js', String(port + 2), '2.41.3']);
  await app();
  const visitor = person(), admin = person(), editor = person(), viewer = person(), agent = person();
  let source, eid, vid, dash, item, visId, east;

  await t.test('first administrator: only with the code of the log, only once', async () => {
    assert.equal((await visitor.get('/api/config')).body.needsSetup, true);
    const me = { name: 'Awa Admin', email: 'awa@datanet.org', password: 'Mot-de-passe-1' };
    assert.equal((await visitor.post('/api/setup', { ...me, code: 'AAAA-AAAA' })).status, 400);
    const code = output.match(/installation : ([A-Z0-9]{4}-[A-Z0-9]{4})/)[1];
    const r = await admin.post('/api/setup', { ...me, code: code.toLowerCase() });
    assert.equal(r.status, 201); assert.equal(r.body.role, 'admin');
    assert.equal((await visitor.post('/api/setup', { ...me, code })).status, 409);
    assert.equal((await visitor.get('/api/users')).status, 401);
  });

  await t.test('data source: checked, encrypted, never sent back', async () => {
    assert.equal((await admin.post('/api/sources', { platform: 'odk', name: 'Central', server: ODK, login: 'admin@odk.test', password: 'faux' })).status, 400);
    const r = await admin.post('/api/sources', { platform: 'odk', name: 'Central', server: ODK, login: 'admin@odk.test', password: 'admin-odk' });
    assert.equal(r.status, 201, r.text); source = r.body.id;
    assert.ok(!r.text.includes('admin-odk') && !(await admin.get('/api/sources')).text.includes('admin-odk'));
    for (const f of ['datanet.db', 'datanet.db-wal']) if (fs.existsSync(path.join(DATA, f))) assert.ok(!fs.readFileSync(path.join(DATA, f)).includes('admin-odk'), 'not in clear in the database');
    // the stored password must not be sent to another address
    assert.equal((await admin.put(`/api/sources/${source}`, { server: 'https://pirate.example' })).status, 400);
  });

  await t.test('accounts: temporary password to change, roles', async () => {
    const e = await admin.post('/api/users', { name: 'Edi Teur', email: 'edi@datanet.org', role: 'editor' }), v = await admin.post('/api/users', { name: 'Lea Lectrice', email: 'lea@datanet.org', role: 'viewer' });
    eid = e.body.id; vid = v.body.id;
    for (const [who, r, pw] of [[editor, e, 'Edition-2026'], [viewer, v, 'Lecture-2026']]) {
      const s = await who.post('/api/login', { kind: 'local', email: r.body.email.toUpperCase(), password: r.body.temporaryPassword });
      assert.equal(s.body.mustChange, true);
      assert.equal((await who.get('/api/dashboards')).status, 403, 'nothing before the password is changed');
      assert.equal((await who.post('/api/account/password', { current: 'x', password: pw })).status, 400);
      assert.equal((await who.post('/api/account/password', { current: r.body.temporaryPassword, password: pw })).body.mustChange, false);
      assert.equal((await who.get('/api/dashboards')).status, 200);
    }
    assert.equal((await visitor.post('/api/login', { kind: 'local', email: 'lea@datanet.org', password: 'non' })).status, 401);
    const me = (await admin.get('/api/me')).body.id;
    assert.equal((await admin.put(`/api/users/${me}`, { role: 'viewer' })).status, 400);
  });

  await t.test('administration is closed to the other roles', async () => {
    for (const who of [editor, viewer]) for (const p of ['/api/users', '/api/groups', '/api/events', '/api/system', '/api/system/backup', `/api/users/${vid}/restrictions`, `/api/sources/${source}/values?project=1&form=household_survey&path=location/region`]) assert.equal((await who.get(p)).status, 403, p);
    for (const who of [editor, viewer]) { assert.equal((await who.post('/api/users', { name: 'x', email: 'x@y.zz', role: 'admin' })).status, 403); assert.equal((await who.put(`/api/users/${vid}`, { role: 'admin' })).status, 403); assert.equal((await who.put(`/api/sources/${source}/grants`, { grants: [{ type: 'user', id: eid }] })).status, 403); }
  });

  await t.test('explorer through a source: only when granted', async () => {
    const h = { 'X-Source': source };
    assert.equal((await editor.get('/api/projects', h)).status, 403);
    assert.equal((await editor.get('/api/projects')).status, 400);
    assert.equal((await viewer.get('/api/projects', h)).status, 403);
    assert.equal((await admin.put(`/api/sources/${source}/grants`, { grants: [{ type: 'user', id: eid }, { type: 'user', id: vid }] })).status, 200);
    assert.deepEqual((await editor.get('/api/projects', h)).body.map(p => p.id), [1, 2]);
    assert.equal((await viewer.get('/api/projects', h)).status, 403, 'a viewer never explores, even with a grant');
    assert.equal((await editor.get('/api/projects/1/forms/household_survey/data', h)).body.rows.length, 1200);
    const r = await editor.post('/api/visualizations', LAYOUT, h); assert.equal(r.status, 201); visId = r.body.id;
  });

  await t.test('dashboard: computed on the server, visible only once shared', async () => {
    dash = (await editor.post('/api/dashboards', { name: 'Suivi des ménages' })).body.id;
    const r = await editor.post(`/api/dashboards/${dash}/items`, { visId, sourceId: source }); assert.equal(r.status, 201, r.text);
    item = r.body.items[0].id; assert.equal(r.body.items[0].visId, visId, 'referenced, not copied');
    const w = await editor.get(`/api/dashboards/${dash}/items/${item}`);
    assert.equal(w.body.model.grandTotal, 1200); assert.ok(w.body.model.cats.includes('Zinder')); assert.ok(!w.text.includes('uuid:'), 'no record leaves the server');
    // a chart cannot be slipped in through the layout
    assert.equal((await editor.put(`/api/dashboards/${dash}`, { items: [{ visId: 'ancienne-visu', w: 6, h: 6 }] })).status, 400);
    for (const p of [`/api/dashboards/${dash}`, `/api/dashboards/${dash}/items/${item}`, `/api/dashboards/${dash}/items/${item}/rows`]) assert.equal((await viewer.get(p)).status, 403, p);
    assert.deepEqual((await viewer.get('/api/dashboards')).body, []);
    assert.equal((await viewer.put(`/api/dashboards/${dash}/grants`, { grants: [{ type: 'all', level: 'edit' }] })).status, 403);
    assert.equal((await editor.put(`/api/dashboards/${dash}/grants`, { grants: [{ type: 'user', id: vid, level: 'edit' }] })).status, 200);
    const d = await viewer.get(`/api/dashboards/${dash}`); assert.equal(d.body.level, 'view', 'a viewer reads, even when "edit" was granted');
    assert.equal((await viewer.get(`/api/dashboards/${dash}/items/${item}`)).body.model.grandTotal, 1200);
    for (const r2 of [await viewer.put(`/api/dashboards/${dash}`, { name: 'x' }), await viewer.del(`/api/dashboards/${dash}`), await viewer.post(`/api/dashboards/${dash}/refresh`), await viewer.get(`/api/dashboards/${dash}/items/${item}/rows`), await viewer.post('/api/schedules', { targetId: dash, freq: { every: 'day', at: '06:00' } })]) assert.equal(r2.status, 403);
  });

  await t.test('a visualization of a platform account is copied when published', async () => {
    await agent.post('/api/login', { platform: 'odk', server: ODK, email: 'agent@odk.test', password: 'agent-odk' });
    assert.equal((await agent.get('/api/visualizations/ancienne-visu')).body.mine, true, 'saved before the database existed');
    assert.equal((await agent.get('/api/dashboards')).status, 403);
    assert.equal((await agent.put(`/api/visualizations/${visId}`, LAYOUT)).status, 403);
    const r = await editor.post(`/api/dashboards/${dash}/items`, { visId: 'ancienne-visu', sourceId: source }), it = r.body.items.at(-1);
    assert.notEqual(it.visId, 'ancienne-visu');
    // project 2 is closed to this ODK account: it can neither open it nor publish it through its old visualization
    assert.equal((await agent.put('/api/visualizations/ancienne-visu', { ...LAYOUT, projectId: '2' })).status, 403);
    await agent.put('/api/visualizations/ancienne-visu', { ...LAYOUT, rows: [{ path: '__system/submitterName' }] });
    assert.ok((await editor.get(`/api/dashboards/${dash}/items/${it.id}`)).body.model.cats.includes('Zinder'));
    const cur = (await editor.get(`/api/dashboards/${dash}`)).body;
    assert.equal((await editor.put(`/api/dashboards/${dash}`, { items: cur.items.filter(i => i.id !== it.id), updatedAt: 1 })).status, 409, 'changed meanwhile');
    assert.equal((await editor.put(`/api/dashboards/${dash}`, { items: cur.items.filter(i => i.id !== it.id), updatedAt: cur.updatedAt })).body.items.length, 1);
  });

  await t.test('restrictions: rows filtered on the server, on dashboards and in the explorer', async () => {
    const values = (await admin.get(`/api/sources/${source}/values?project=1&form=household_survey&path=location/region`)).body.values;
    const zinder = values.find(v => v.value === 'zinder'); assert.equal(zinder.label, 'Zinder');
    const rule = { sourceId: source, projectId: '1', formId: 'household_survey', formName: 'Enquête', path: 'location/region', label: 'Région' };
    east = (await admin.post('/api/groups', { name: 'Équipe Zinder', members: [vid, eid] })).body.id;
    assert.equal((await admin.put(`/api/groups/${east}/restrictions`, { restrictions: [{ ...rule, values: ['zinder'] }] })).status, 200);
    let w = (await viewer.get(`/api/dashboards/${dash}/items/${item}`)).body;
    assert.deepEqual([w.model.cats, w.model.grandTotal, w.limited], [['Zinder'], zinder.count, true]);
    // an administrator sees everything, and can check what somebody else sees
    assert.equal((await admin.get(`/api/dashboards/${dash}/items/${item}`)).body.model.grandTotal, 1200);
    assert.equal((await admin.get(`/api/dashboards/${dash}/items/${item}?as=${vid}`)).body.model.grandTotal, zinder.count);
    assert.equal((await editor.get(`/api/dashboards/${dash}/items/${item}?as=${vid}`)).status, 403);
    const h = { 'X-Source': source }, rows = await editor.get('/api/projects/1/forms/household_survey/data', h);
    assert.ok(rows.body.rows.length === zinder.count && rows.body.rows.every(r => r.location.region === 'zinder')); assert.equal(rows.h.get('x-limited'), '1');
    const ids = new Set(rows.body.rows.map(r => r.__id)), kids = (await editor.get('/api/projects/1/forms/household_survey/data?table=Submissions.members', h)).body.rows;
    assert.ok(kids.length > 0 && kids.every(k => ids.has(k['__Submissions-id']) && !('__parent' in k)));
    // union of the person's rule and of the group's rule
    await admin.put(`/api/users/${vid}/restrictions`, { restrictions: [{ ...rule, values: ['maradi'] }] });
    w = (await viewer.get(`/api/dashboards/${dash}/items/${item}`)).body; assert.deepEqual([...w.model.cats].sort(), ['Maradi', 'Zinder']);
    await admin.put(`/api/users/${vid}/restrictions`, { restrictions: [] });
    await admin.put(`/api/groups/${east}`, { name: 'Équipe Zinder', members: [vid] });
  });

  await t.test('raw records and downloads follow the privileges', async () => {
    assert.equal((await viewer.post('/api/exports', { kind: 'xlsx', dashboardId: dash })).status, 200);
    await admin.put(`/api/users/${vid}`, { perms: { raw: true, export: false } });
    assert.equal((await viewer.post('/api/exports', { kind: 'xlsx', dashboardId: dash })).status, 403);
    const r = (await viewer.get(`/api/dashboards/${dash}/items/${item}/rows`)).body, region = r.columns.findIndex(c => c.label === 'Région');
    assert.ok(r.rows.length > 0 && r.rows.every(x => x[region] === 'Zinder'), 'restrictions apply to the records too');
    await admin.put(`/api/users/${vid}`, { perms: {} });
    assert.equal((await viewer.get(`/api/dashboards/${dash}/items/${item}/rows`)).status, 403);
  });

  await t.test('the platform ends the session or stops: the dashboard goes on', async () => {
    await sim('/sim/expire');
    assert.equal((await editor.post(`/api/dashboards/${dash}/refresh`)).body.status, 'ok', 'signed in again by itself');
    await sim('/sim/down?on=1');
    const r = await editor.post(`/api/dashboards/${dash}/refresh`, { full: true });
    assert.equal(r.body.status, 'erreur');
    assert.equal((await editor.get(`/api/dashboards/${dash}/items/${item}`)).body.model.grandTotal, 1200, 'last known result');
    await sim('/sim/down?on=0');
  });

  await t.test('schedule: refreshes by itself and keeps a history', async () => {
    assert.equal((await editor.post('/api/schedules', { targetType: 'all', freq: { every: 'day', at: '06:00' }, tz: 'Africa/Lagos' })).status, 403);
    const s = (await editor.post('/api/schedules', { targetId: dash, freq: { every: 'day', at: '06:00' }, tz: 'Africa/Lagos' })).body;
    assert.equal(s.text, 'chaque jour à 06:00'); assert.equal(new Date(s.nextAt).getUTCHours(), 5);
    await sim('/sim/add?n=7');
    // brought forward in the database, as if the time had come
    const raw = new DatabaseSync(path.join(DATA, 'datanet.db')); raw.exec('PRAGMA busy_timeout = 3000'); raw.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(Date.now() - 1000, s.id); raw.close();
    let list; for (let i = 0; i < 60; i++) { list = (await editor.get(`/api/schedules?dashboard=${dash}`)).body; if (list.schedules[0].lastAt) break; await new Promise(ok => setTimeout(ok, 500)); }
    assert.equal(list.schedules[0].lastStatus, 'ok'); assert.ok(list.schedules[0].nextAt > Date.now());
    assert.equal(list.runs[0].cause, 'planifiée'); assert.equal(list.runs[0].details[0].added, 7); assert.equal(list.runs[0].details[0].kind, 'delta');
    assert.equal((await admin.get(`/api/dashboards/${dash}/items/${item}`)).body.model.grandTotal, 1207);
  });

  await t.test('DHIS2 source: indicators on a dashboard', async () => {
    const s = (await admin.post('/api/sources', { platform: 'dhis2', name: 'DHIS2', server: DHIS2, login: 'admin', password: 'district' })).body, h = { 'X-Source': s.id };
    const v = (await admin.post('/api/visualizations', { ...LAYOUT, projectId: 'ana-mois', formId: 'ig-igSMI000001', table: 'niveau2', name: 'CPN1', type: 'line', rows: [{ path: '__system/submissionDate', period: 'month' }], columns: [{ path: '__system/level2' }], filters: [{ path: 'indicator', values: ['indCPN1Cov1'] }], measure: { agg: 'avg', field: 'value' } }, h)).body;
    const d = (await admin.post(`/api/dashboards/${dash}/items`, { visId: v.id, sourceId: s.id })).body, w = (await admin.get(`/api/dashboards/${dash}/items/${d.items.at(-1).id}`)).body;
    assert.equal(w.model.series.length, 5); assert.match(w.subtitle, /Niveau 2 · Région · Indicateur : Couverture CPN1/);
    // the editor has no right on this source: the chart shows, but cannot be opened in the explorer
    assert.equal((await editor.get(`/api/dashboards/${dash}`)).body.items.at(-1).openIn, null);
    assert.equal((await editor.get('/api/projects', h)).status, 403);
    assert.equal((await editor.post('/api/dashboards', { name: 'Autre' })).status, 201);
    const other = (await editor.get('/api/dashboards')).body.find(x => x.name === 'Autre').id;
    assert.equal((await editor.post(`/api/dashboards/${other}/items`, { visId: v.id, sourceId: s.id })).status, 403);
    assert.equal((await editor.post(`/api/dashboards/${dash}/copy`)).body.skipped, 1);
    assert.equal((await admin.del(`/api/sources/${s.id}`)).body.confirm, true);
  });

  await t.test('disabled account: signed out at once', async () => {
    await admin.put(`/api/users/${vid}`, { active: false });
    assert.equal((await viewer.get('/api/dashboards')).status, 401);
    assert.equal((await viewer.post('/api/login', { kind: 'local', email: 'lea@datanet.org', password: 'Lecture-2026' })).status, 401);
    await admin.put(`/api/users/${vid}`, { active: true });
  });

  await t.test('journal: complete, readable by administrators, no secret, tampering detected', async () => {
    const all = (await admin.get('/api/events?limit=5000')).body, has = (action, result = 'ok') => all.rows.some(e => e.action === action && e.result === result);
    for (const a of ['connexion', 'création du premier administrateur', 'partage d\'un tableau de bord', 'restrictions de données', 'accès à une source', 'consultation', 'lecture des données', 'téléchargement de données brutes', 'actualisation planifiée', 'planification créée', 'désactivation', 'ajout d\'une visualisation', 'changement de mot de passe']) assert.ok(has(a), a);
    assert.ok(has('connexion', 'refuse') && has('accès refusé', 'refuse') && has('création du premier administrateur', 'refuse') && has('actualisation manuelle', 'erreur'));
    const share = all.rows.find(e => e.action === 'partage d\'un tableau de bord'); assert.deepEqual([share.actor_name, share.target_name, share.details.apres], ['Edi Teur', 'Suivi des ménages', ['Lea Lectrice (modification)']]);
    assert.match(share.ip, /127\.0\.0\.1|::1/);
    for (const s of ['Mot-de-passe-1', 'Edition-2026', 'Lecture-2026', 'admin-odk', 'agent-odk']) assert.ok(!JSON.stringify(all).includes(s) && !output.includes(s), s);
    assert.equal((await admin.get('/api/events?category=connexion&result=refuse&text=lea')).body.rows.every(e => e.category === 'connexion' && e.result === 'refuse'), true);
    assert.equal((await admin.post('/api/events/verify')).body.ok, true);
  });

  await t.test('restart: sessions, dashboards and results are kept', async () => {
    const p = procs[2]; await new Promise(ok => { p.removeAllListeners('exit'); p.on('exit', ok); p.kill('SIGTERM'); });
    await sim('/sim/down?on=1');
    await app();
    assert.equal((await admin.get('/api/me')).body.name, 'Awa Admin');
    const w = (await admin.get(`/api/dashboards/${dash}/items/${item}`)).body; // the platform is down
    assert.equal(w.model.grandTotal, 1207); assert.match(w.error, /inaccessible/);
    await sim('/sim/down?on=0');
    assert.equal((await admin.post('/api/events/verify')).body.ok, true);
    const gz = await fetch(`${B}/api/system/backup`); assert.equal(gz.status, 401);
  });

  await t.test('repeated failures are blocked', async () => {
    let last; for (let i = 0; i < 12; i++) last = await visitor.post('/api/login', { kind: 'local', email: 'awa@datanet.org', password: `essai-${i}` });
    assert.equal(last.status, 429);
    assert.equal((await admin.get('/api/events?text=bloqu')).body.total, 1);
  });
});
