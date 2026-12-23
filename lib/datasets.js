// Downloads of records and their cache: what one table of one form with one filter is, how it is brought up to
// date, and how long it is considered fresh. Used by the explorer, the dashboards and the scheduler.

const { DataCache } = require('../cache');
const { ALL: CONNECTORS } = require('../connectors');
const { httpError } = require('../connectors/common');

const connectorOf = sess => CONNECTORS[(sess && sess.platform) || 'odk'];
// Saved visualizations and transformations are shared per server ("scope"); ODK keeps its historical
// scope (the server URL) so existing data stays visible.
const scopeOf = sess => (sess.demo ? 'demo' : (sess.platform || 'odk') === 'odk' ? sess.server : `${sess.platform}:${sess.server}`);
// Cached rows: shared per server for ODK (project-level rights), per account elsewhere
const cacheScope = sess => (sess.demo || connectorOf(sess).sharedCache !== false ? scopeOf(sess) : `${scopeOf(sess)}|${sess.email}`);
const ensureAccess = (sess, pid, fid) => connectorOf(sess).access(sess, pid, fid);

function openDatasets(dataCache, { minutes, maxStaleHours, fullRefreshHours }) {
  // Brings a cache entry up to date. mode 'auto': cheap check first (small count queries), then only the
  // new/edited submissions, or a full reload (deletions, platforms without incremental queries...).
  // mode 'full': full reload. Repeat tables of IASO/CommCare are updated incrementally too: their rows carry
  // __root (id of the submission) and the entry remembers which submissions it covers (cache aux file).
  function refresh(key, ctx, mode = 'auto') {
    return dataCache.once(key, async () => {
      const { src, table, filter, C } = ctx;
      const m = dataCache.meta(key);
      const t0 = Date.now();
      const full = async reason => {
        const [res, rootSig] = await Promise.all([src.fetch(table, filter), src.rootSig().catch(() => null)]);
        const ms = Date.now() - t0;
        console.log(`cache: ${ctx.fid}/${table} chargement complet (${reason}) : ${res.rows.length} lignes en ${ms} ms`);
        const meta = await dataCache.set(key, {
          server: ctx.server, platform: C.id, pid: ctx.pid, fid: ctx.fid, table, filter, params: ctx.params,
          at: t0, dataAt: t0, fullAt: t0, rows: res.rows.length, rootSig, fetchMs: ms, mode: 'full',
          last: { kind: 'full', reason, rows: res.rows.length, ms },
          note: res.note || undefined, // what the source could not load (e.g. DHIS2 indicators it failed to compute)
        }, { rows: res.rows, filtered: res.filtered });
        if (res.roots) await dataCache.setAux(key, { roots: res.roots });
        return meta;
      };
      if (!m || mode === 'full') return full(m ? 'demandé' : 'premier chargement');
      // some sources cannot detect every change (mSupply: edits without a status change): reload them more often
      if (t0 - (m.fullAt || 0) > Math.min(fullRefreshHours, src.fullRefreshHours || Infinity) * 3600e3) return full('rechargement complet périodique');
      if (!C.incremental(ctx.server)) return full('serveur sans requêtes incrémentales');
      const since = new Date((m.at || 0) - 120_000).toISOString(); // 2 min overlap: clock skew, uploads in progress
      try {
        const [changed, rootSig] = await Promise.all([src.changedSince(since), src.rootSig()]);
        if (changed === 0 && rootSig === m.rootSig) {
          return dataCache.touch(key, { at: t0, checks: (m.checks || 0) + 1, last: { kind: 'check', ms: Date.now() - t0 } });
        }
        const child = table !== 'Submissions';
        if ((child && !src.childDelta) || !src.delta || !changed) return full(src.reloadReason || (changed ? `${changed} soumission(s) nouvelle(s) ou modifiée(s)` : 'suppression ou changement d\'état de revue'));
        const [delta, old, aux] = await Promise.all([src.delta(filter, since, table), dataCache.payload(key), child ? dataCache.aux(key) : null]);
        if (!old || (child && !aux)) return full('cache illisible');
        let rows, added = 0, updated = 0, removed = 0, covered;
        if (!child) {
          const byId = new Map(old.rows.map(r => [r.__id, r]));
          for (const r of delta.rows) { if (byId.has(r.__id)) updated++; else added++; byId.set(r.__id, r); }
          // sources that report deletions (DHIS2 aggregate data: includeDeleted)
          for (const id of delta.removed || []) if (byId.delete(id)) removed++;
          rows = [...byId.values()];
          covered = rows.length;
        } else {
          // replace the repeat rows of every changed submission
          const changedRoots = new Set(delta.roots);
          const kept = old.rows.filter(r => !changedRoots.has(r.__root));
          updated = old.rows.length - kept.length;
          added = delta.rows.length;
          rows = [...kept, ...delta.rows];
          const roots = new Set(aux.roots);
          for (const id of delta.roots) roots.add(id);
          aux.roots = [...roots];
          covered = roots.size;
        }
        // deletions or rows leaving the filter (e.g. now "rejected") are invisible to a delta: verify the total
        // (sources without a cheap count report deletions themselves: count = null)
        if (src.count && (await src.count('Submissions', filter)) !== covered) return full('suppression ou changement d\'état détecté');
        const ms = Date.now() - t0;
        console.log(`cache: ${ctx.fid}/${table} incrémental : +${added} nouvelles, ${updated} modifiées${removed ? `, ${removed} supprimées` : ''} en ${ms} ms`);
        const meta = await dataCache.set(key, { ...m, at: t0, dataAt: t0, rows: rows.length, rootSig, fetchMs: ms, mode: 'delta', last: { kind: 'delta', added, updated, removed, ms } }, { rows, filtered: old.filtered });
        if (child) await dataCache.setAux(key, aux);
        return meta;
      } catch (e) {
        if (e.status === 401 || e.status === 403 || e.relogin) throw e;
        if (e.status === 400 || e.status === 501) C.refuseIncremental(ctx.server); // e.g. no filter on __system/updatedAt
        return full('requête incrémentale refusée');
      }
    });
  }

  function contextFor(sess, pid, fid, table, q) {
    if (!/^[\w.-]+$/.test(table)) throw httpError(400, 'Nom de table invalide');
    const C = connectorOf(sess);
    const params = { from: q.from || '', to: q.to || '', reviewState: C.features.reviewState ? q.reviewState || '' : '' };
    const filter = C.filterKey(table, params);
    const scope = cacheScope(sess);
    return { key: DataCache.key([scope, String(pid), fid, table, filter]), ctx: { C, src: C.source(sess, pid, fid, params), table, filter, server: scope, pid: String(pid), fid, params } };
  }

  // Makes sure an entry exists and says how it was obtained: miss, hit, stale (being refreshed), refreshed.
  // refreshMode: '' | '1' | 'full' ; wait: do not answer with old data ; background: may start a refresh
  async function ensure({ key, ctx }, { refreshMode = '', wait = false, background = true } = {}) {
    const m = dataCache.meta(key), age = m ? Date.now() - m.at : Infinity;
    if (refreshMode) { await refresh(key, ctx, refreshMode === 'full' ? 'full' : 'auto'); return 'refreshed'; }
    if (!m) { await refresh(key, ctx); return 'miss'; }
    if (background && (age > maxStaleHours * 3600e3 || (age > minutes * 60e3 && wait))) { await refresh(key, ctx); return 'refreshed'; }
    if (background && age > minutes * 60e3) {
      refresh(key, ctx).catch(e => console.warn('cache: actualisation en arrière-plan :', e.message));
      return 'stale';
    }
    if (wait && dataCache.inflight.has(key)) { await dataCache.inflight.get(key); return 'refreshed'; }
    return 'hit';
  }

  return { refresh, contextFor, ensure, cache: dataCache };
}

module.exports = { openDatasets, connectorOf, scopeOf, cacheScope, ensureAccess, CONNECTORS };
