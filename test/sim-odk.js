// Simulator of ODK Central (REST /v1 + OData feed), with the demonstration survey as data. Written from the
// documentation of the API (https://docs.getodk.org/central-api). Accounts: admin@odk.test / admin-odk (both
// projects), agent@odk.test / agent-odk (project 1 only).
//   node test/sim-odk.js [port]
// Controls: POST /sim/expire (ends every session), /sim/add?n=, /sim/down?on=1 (503 everywhere) ; GET /sim/stats

const http = require('node:http');
const crypto = require('node:crypto');
const demo = require('../demo-data');

const PORT = Number(process.argv[2] || 4650), FID = 'household_survey';
const USERS = { 'admin@odk.test': { password: 'admin-odk', name: 'Awa Admin', projects: [1, 2] }, 'agent@odk.test': { password: 'agent-odk', name: 'Koffi Agent', projects: [1] } };
const PROJECTS = [{ id: 1, name: 'Enquête nationale', archived: null }, { id: 2, name: 'Projet confidentiel', archived: null }];
const DATA = Object.fromEntries(demo.tables().map(t => [t, demo.data(FID, t, {}).rows.map(r => structuredClone(r))]));
const tokens = new Map();
let stats = { logins: 0, rows: 0, calls: 0 }, down = false;

const get = (o, p) => p.split('/').reduce((x, k) => (x == null ? x : x[k]), o);
const rootOf = (t, r) => { if (t === 'Submissions') return r; const id = r['__Submissions-id'] || DATA['Submissions.members'].find(m => m.__id === r['__Submissions-members-id'])?.['__Submissions-id']; return DATA.Submissions.find(s => s.__id === id); };
function passes(table, row, filter) {
  let s = filter.replace(/(\$root\/Submissions\/)?(__system\/\w+) (ge|gt|le|lt|eq) ('[^']*'|[^\s()]+)/g, (_, root, path, op, raw) => {
    const a = get(root ? rootOf(table, row) : row, path) ?? null, b = raw === 'null' ? null : raw.replace(/^'|'$/g, '');
    if (op === 'eq') return a === b ? 'T' : 'F';
    if (a == null) return 'F';
    const d = new Date(a) - new Date(b);
    return { ge: d >= 0, gt: d > 0, le: d <= 0, lt: d < 0 }[op] ? 'T' : 'F';
  });
  for (let p; p !== s;) { p = s; s = s.replace(/\(([TF])\)/g, '$1').replace(/([TF]) and ([TF])/g, (_, a, b) => (a === 'T' && b === 'T' ? 'T' : 'F')); if (p === s) s = s.replace(/([TF]) or ([TF])/, (_, a, b) => (a === 'T' || b === 'T' ? 'T' : 'F')); }
  if (!/^[TF]$/.test(s)) throw Object.assign(new Error(`Filtre non pris en charge : ${filter}`), { status: 501 });
  return s === 'T';
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = url.pathname, q = url.searchParams;
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
  const fail = (code, message) => send(code, { message, code });
  let raw = ''; for await (const c of req) raw += c;
  if (p === '/sim/stats') { const s = stats; stats = { logins: 0, rows: 0, calls: 0 }; return send(200, s); }
  if (p === '/sim/expire') { tokens.clear(); return send(200, {}); }
  if (p === '/sim/down') { down = q.get('on') === '1'; return send(200, { down }); }
  if (p === '/sim/add') {
    for (let i = 0; i < Number(q.get('n') || 1); i++) { const s = structuredClone(DATA.Submissions[i]); s.__id = `uuid:${crypto.randomUUID()}`; s.__system.submissionDate = new Date().toISOString(); s.__system.updatedAt = null; s.__system.reviewState = null; DATA.Submissions.push(s); }
    return send(200, { total: DATA.Submissions.length });
  }
  if (down) return fail(503, 'maintenance');
  stats.calls++;
  if (p === '/v1/sessions' && req.method === 'POST') {
    const b = JSON.parse(raw || '{}'), u = USERS[b.email];
    if (!u || u.password !== b.password) return fail(401, 'Could not authenticate with the provided credentials.');
    const token = crypto.randomBytes(16).toString('hex'); tokens.set(token, u); stats.logins++;
    return send(200, { token, expiresAt: new Date(Date.now() + 864e5).toISOString() });
  }
  const u = tokens.get((req.headers.authorization || '').replace('Bearer ', ''));
  if (!u) return fail(401, 'Could not authenticate with the provided credentials.');
  if (p.startsWith('/v1/sessions/')) return send(200, { success: true });
  if (p === '/v1/users/current') return send(200, { displayName: u.name });
  if (p === '/v1/projects') return send(200, PROJECTS.filter(x => u.projects.includes(x.id)));
  const m = p.match(/^\/v1\/projects\/(\d+)\/forms(?:\/([^/]+?))?(\.svc\/.+|\.xml|\/fields|\/attachments\/.+)?$/);
  if (!m) return fail(404, 'not found');
  if (!u.projects.includes(Number(m[1]))) return fail(403, 'The authenticated actor does not have rights to perform that action.');
  const form = { ...demo.forms()[0], xmlFormId: FID, submissions: DATA.Submissions.length };
  if (!m[2]) return send(200, [form]);
  if (decodeURIComponent(m[2]) !== FID) return fail(404, 'Could not find the resource you were looking for.');
  if (!m[3]) return send(200, form);
  if (m[3] === '.xml') return send(200, demo.formXml(), 'application/xml');
  if (m[3] === '/fields') return send(200, demo.fields().map(f => ({ ...f, path: `/${f.path}` })));
  if (m[3].startsWith('/attachments/')) return send(200, demo.attachment(decodeURIComponent(m[3].slice(13))), 'text/csv');
  const table = m[3].slice(5);
  if (table === '$metadata') return send(200, `<edmx>${demo.tables().map(t => `<EntitySet Name="${t}" EntityType="x"/>`).join('')}</edmx>`, 'application/xml');
  if (!DATA[table]) return fail(404, 'no such table');
  try {
    let rows = DATA[table]; const f = q.get('$filter');
    if (f) rows = rows.filter(r => passes(table, r, f));
    const skip = Number(q.get('$skip') || 0), top = Number(q.get('$top') || 1e9), page = rows.slice(skip, skip + top);
    stats.rows += page.length;
    return send(200, { value: page, '@odata.count': rows.length });
  } catch (e) { return fail(e.status || 500, e.message); }
}).listen(PORT, () => console.log(`ODK Central (simulateur) http://localhost:${PORT}`));
