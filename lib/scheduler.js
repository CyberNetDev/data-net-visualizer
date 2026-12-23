// Planned refreshes: brings the data of a dashboard (or of every dashboard) up to date at the times chosen,
// then recomputes its charts, so that readers open it instantly with recent data. One run at a time.

const crypto = require('node:crypto');
const { httpError } = require('../connectors/common');

const RETRY_MINUTES = [5, 20]; // after a failure, before the next planned time
const SYSTEM = { id: 'systeme', name: 'Planificateur' };

// ------------------------------------------------------------------ times in a time zone
const fmts = new Map();
const partsIn = (t, tz) => {
  if (!fmts.has(tz)) fmts.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return Object.fromEntries(fmts.get(tz).formatToParts(new Date(t)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
};
// UTC time of a wall-clock time in tz (an hour skipped by a change to summer time becomes the hour beside it)
function wallToUtc(y, mo, d, h, mi, tz) {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) { const p = partsIn(t, tz), diff = want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); if (!diff) break; t += diff; }
  return t;
}
const validTz = tz => { try { new Intl.DateTimeFormat('fr', { timeZone: tz }); return true; } catch { return false; } };

// freq: { every: 'minutes', n } | { every: 'day', at } | { every: 'week', days: [1 (monday) … 7], at } | { every: 'month', day, at }
function nextRun(freq, tz, after = Date.now()) {
  if (freq.every === 'minutes') { const step = freq.n * 60_000; return Math.floor(after / step) * step + step; }
  const [h, mi] = freq.at.split(':').map(Number), p = partsIn(after, tz);
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + i)), dow = day.getUTCDay() || 7, dom = day.getUTCDate();
    if (freq.every === 'week' && !freq.days.includes(dow)) continue;
    if (freq.every === 'month') { const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate(); if (dom !== Math.min(freq.day, last)) continue; }
    const t = wallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, dom, h, mi, tz);
    if (t > after) return t;
  }
  return null;
}
function cleanFreq(f, minMinutes) {
  const every = String(f?.every || ''), at = String(f?.at || '');
  if (every === 'minutes') {
    const n = Math.round(Number(f.n));
    if (!(n >= minMinutes && n <= 1440)) throw httpError(400, `L'intervalle doit être compris entre ${minMinutes} et 1440 minutes.`);
    return { every, n };
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw httpError(400, 'Heure invalide (attendu : HH:MM).');
  if (every === 'day') return { every, at };
  if (every === 'week') { const days = [...new Set((f.days || []).map(Number))].filter(d => d >= 1 && d <= 7).sort(); if (!days.length) throw httpError(400, 'Choisissez au moins un jour.'); return { every, days, at }; }
  if (every === 'month') { const day = Math.round(Number(f.day)); if (!(day >= 1 && day <= 31)) throw httpError(400, 'Jour du mois invalide.'); return { every, day, at }; }
  throw httpError(400, 'Fréquence inconnue.');
}
const DAYS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
// [1,2,3,4,5] → « du lundi au vendredi » ; [1,3] → « chaque lundi et mercredi »
function dayText(days) {
  if (days.length === 7) return 'chaque jour';
  if (days.length > 2 && days.every((d, i) => !i || d === days[i - 1] + 1)) return `du ${DAYS[days[0]]} au ${DAYS[days[days.length - 1]]}`;
  const l = days.map(d => DAYS[d]);
  return `chaque ${l.length > 1 ? `${l.slice(0, -1).join(', ')} et ${l[l.length - 1]}` : l[0]}`;
}
function describe(f) {
  if (f.every === 'minutes') return f.n % 60 === 0 ? (f.n === 60 ? 'toutes les heures' : `toutes les ${f.n / 60} heures`) : `toutes les ${f.n} minutes`;
  if (f.every === 'day') return `chaque jour à ${f.at}`;
  if (f.every === 'week') return `${dayText(f.days)} à ${f.at}`;
  return `le ${f.day === 1 ? '1er' : f.day} du mois à ${f.at}`;
}

function openScheduler(db, { sources, datasets, compute, events, minMinutes = 5, enabled = true }) {
  let timer = null, current = null;
  const queue = [];
  const view = s => s && { id: s.id, targetType: s.target_type, targetId: s.target_id, targetName: s.target_type === 'all' ? 'Tous les tableaux de bord' : db.get('SELECT name FROM dashboards WHERE id = ?', s.target_id)?.name || '(supprimé)', freq: JSON.parse(s.freq), text: describe(JSON.parse(s.freq)), tz: s.tz, mode: s.mode, enabled: !!s.enabled, nextAt: s.enabled ? s.next_at : null, lastAt: s.last_at, lastStatus: s.last_status, lastError: s.last_error, attempts: s.attempts, createdBy: s.created_by };
  const runView = r => ({ id: r.id, scheduleId: r.schedule_id, targetType: r.target_type, targetId: r.target_id, targetName: r.target_name, cause: r.cause, startedAt: r.started_at, endedAt: r.ended_at, status: r.status, details: JSON.parse(r.details) });

  const visOf = d => JSON.parse(d.items).filter(i => i.visId).map(i => db.get('SELECT * FROM visualizations WHERE id = ?', i.visId)).filter(v => v && v.source_id);

  // Downloads what changed for each table used by the target, then recomputes the charts
  async function execute({ targetType, targetId, mode, cause, scheduleId, who }) {
    const t0 = Date.now();
    const boards = targetType === 'all' ? db.all('SELECT * FROM dashboards') : [db.get('SELECT * FROM dashboards WHERE id = ?', targetId)].filter(Boolean);
    const name = targetType === 'all' ? 'Tous les tableaux de bord' : boards[0]?.name || '';
    if (targetType === 'dashboard' && !boards.length) throw httpError(404, 'Ce tableau de bord n\'existe plus.');
    const id = Number(db.run('INSERT INTO runs (schedule_id, target_type, target_id, target_name, cause, started_at, status) VALUES (?,?,?,?,?,?,?)', scheduleId || null, targetType, targetId || '', name, cause, t0, 'en cours').lastInsertRowid);
    current = { runId: id, targetType, targetId, name, startedAt: t0 };
    const all = [...new Map(boards.flatMap(visOf).map(v => [v.id, v])).values()], done = new Map(), details = [];
    try {
      for (const v of all) {
        try {
          await sources.use(v.source_id, async sess => {
            for (const e of await compute.entriesOf(v, sess)) {
              if (done.has(e.key)) continue; // the same table feeds several charts
              const line = { form: e.formName, table: e.ctx.table, source: db.get('SELECT name FROM sources WHERE id = ?', v.source_id)?.name };
              done.set(e.key, line); details.push(line);
              try {
                const t = Date.now(), m = await datasets.refresh(e.key, e.ctx, mode === 'full' ? 'full' : 'auto');
                Object.assign(line, { ms: Date.now() - t, rows: m.rows, kind: m.last?.kind, added: m.last?.added, updated: m.last?.updated, removed: m.last?.removed });
              } catch (err) { if (err.relogin || err.status === 401) { done.delete(e.key); details.pop(); throw err; } line.error = err.message; }
            }
          });
        } catch (err) { details.push({ vis: v.name, error: err.message }); }
        // chart of the readers without restrictions, ready before anyone opens the dashboard
        const w = await compute.widget(v, [], { background: false }).catch(err => ({ error: err.message }));
        if (w.error && !details.some(d => d.error === w.error)) details.push({ vis: v.name, error: w.error });
        db.run('UPDATE runs SET details = ? WHERE id = ?', JSON.stringify(details), id);
      }
      const errors = details.filter(d => d.error), status = !errors.length ? 'ok' : errors.length < details.length ? 'partiel' : 'erreur';
      db.run('UPDATE runs SET ended_at = ?, status = ?, details = ? WHERE id = ?', Date.now(), status, JSON.stringify(details), id);
      events.log(who || SYSTEM, { category: 'actualisation', action: cause === 'planifiée' ? 'actualisation planifiée' : 'actualisation manuelle', result: status === 'ok' ? 'ok' : 'erreur', target: { type: targetType === 'all' ? 'tous' : 'tableau', id: targetId, name }, ms: Date.now() - t0,
        details: { visualisations: all.length, tables: done.size, mode, statut: status, lignes: details.reduce((n, d) => n + (d.rows || 0), 0), nouvelles: details.reduce((n, d) => n + (d.added || 0), 0), modifiees: details.reduce((n, d) => n + (d.updated || 0), 0), ...(errors.length ? { erreurs: [...new Set(errors.map(e => e.error))].slice(0, 5) } : {}) } });
      return { id, status, errors: [...new Set(errors.map(e => e.error))] };
    } catch (e) {
      db.run('UPDATE runs SET ended_at = ?, status = ?, details = ? WHERE id = ?', Date.now(), 'erreur', JSON.stringify([...details, { error: e.message }]), id);
      throw e;
    } finally { current = null; }
  }
  function pump() {
    if (current || !queue.length) return;
    const j = queue.shift();
    current = { targetType: j.targetType, targetId: j.targetId, name: '', startedAt: Date.now() };
    execute(j).then(j.resolve, j.reject).finally(() => { current = null; setImmediate(pump); });
  }
  // the same target asked twice while waiting runs once
  function run(job) {
    const same = queue.find(q => q.targetType === job.targetType && q.targetId === job.targetId && q.mode === job.mode);
    if (same) return same.promise;
    let resolve, reject;
    const promise = new Promise((ok, ko) => { resolve = ok; reject = ko; });
    queue.push({ ...job, resolve, reject, promise });
    pump();
    return promise;
  }

  function due() {
    for (const s of db.all('SELECT * FROM schedules WHERE enabled = 1 AND next_at <= ?', Date.now())) {
      const freq = JSON.parse(s.freq), planned = nextRun(freq, s.tz);
      db.run('UPDATE schedules SET next_at = ? WHERE id = ?', planned, s.id); // a late start catches up once, not once per missed time
      const done = (status, error) => {
        const cur = db.get('SELECT attempts, next_at FROM schedules WHERE id = ?', s.id);
        if (!cur) return;
        // failure: try again a little later, unless the next planned time comes first
        const wait = status === 'erreur' && cur.attempts < RETRY_MINUTES.length ? Date.now() + RETRY_MINUTES[cur.attempts] * 60_000 : null, retry = wait && (!cur.next_at || wait < cur.next_at);
        db.run('UPDATE schedules SET last_at = ?, last_status = ?, last_error = ?, attempts = ?, next_at = ? WHERE id = ?', Date.now(), status, error || null, status === 'erreur' && retry ? cur.attempts + 1 : 0, retry ? wait : cur.next_at, s.id);
      };
      run({ targetType: s.target_type, targetId: s.target_id, mode: s.mode, cause: 'planifiée', scheduleId: s.id }).then(r => done(r.status, r.errors[0]), e => done('erreur', e.message));
    }
  }

  return {
    describe, nextRun, view, run, runView,
    list: () => db.all('SELECT * FROM schedules ORDER BY target_type, created_at').map(view),
    of: dashboardId => db.all("SELECT * FROM schedules WHERE target_type = 'dashboard' AND target_id = ? ORDER BY created_at", dashboardId).map(view),
    get: id => view(db.get('SELECT * FROM schedules WHERE id = ?', id)),
    // a dashboard with an active schedule is refreshed by it, not by its readers
    covers: dashboardId => !!db.get("SELECT 1 FROM schedules WHERE enabled = 1 AND (target_type = 'all' OR target_id = ?)", dashboardId),
    save(id, { targetType, targetId, freq, tz, mode, enabled: on }, by) {
      const old = id && db.get('SELECT * FROM schedules WHERE id = ?', id);
      if (id && !old) throw httpError(404, 'Planification introuvable.');
      const f = cleanFreq(freq ?? JSON.parse(old?.freq || '{}'), minMinutes), z = String(tz || old?.tz || 'UTC');
      if (!validTz(z)) throw httpError(400, 'Fuseau horaire inconnu.');
      const active = on === undefined ? (old ? !!old.enabled : true) : !!on, m = (mode ?? old?.mode) === 'full' ? 'full' : 'auto', t = Date.now(), sid = id || crypto.randomUUID(), next = active ? nextRun(f, z) : null;
      if (old) db.run('UPDATE schedules SET freq = ?, tz = ?, mode = ?, enabled = ?, next_at = ?, attempts = 0, updated_at = ? WHERE id = ?', JSON.stringify(f), z, m, active ? 1 : 0, next, t, sid);
      else db.run('INSERT INTO schedules (id, target_type, target_id, freq, tz, mode, enabled, next_at, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', sid, targetType, targetId || '', JSON.stringify(f), z, m, active ? 1 : 0, next, by, t, t);
      return this.get(sid);
    },
    remove: id => db.run('DELETE FROM schedules WHERE id = ?', id),
    runs: ({ dashboardId, limit = 50 } = {}) => (dashboardId ? db.all("SELECT * FROM runs WHERE target_type = 'all' OR target_id = ? ORDER BY id DESC LIMIT ?", dashboardId, limit) : db.all('SELECT * FROM runs ORDER BY id DESC LIMIT ?', limit)).map(runView),
    status: () => ({ current, waiting: queue.length, enabled }),
    start() {
      db.run("UPDATE runs SET status = 'interrompu', ended_at = started_at WHERE status = 'en cours'"); // the server stopped during a run
      if (!enabled) return;
      timer = setInterval(due, 15_000); timer.unref();
      setTimeout(due, 3000).unref();
    },
    stop: () => clearInterval(timer),
    purge: () => db.run('DELETE FROM runs WHERE started_at < ?', Date.now() - 90 * 864e5).changes,
  };
}

module.exports = { openScheduler, nextRun, cleanFreq, describe };
