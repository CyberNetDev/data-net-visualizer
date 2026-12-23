/* Data Net Visualizer — calculation engine, shared by the browser (explorer) and the server (dashboards).
   From the rows of a form, its fields, its labels and the layout of a visualization, compute() returns a
   "model": plain JSON holding only what is drawn (labels, aggregated values). charts.js draws a model and
   export.js writes it to a file, so neither needs the rows. On dashboards the server computes the models:
   readers receive results, never the records behind them.

   create(X): X is the context, an object with
     state { type, table, rows, columns, filters, measure, options }, data (rows with __parent links),
     allFields, fields, fieldMap, tables, tableInfo, labels, transforms, compiled, displayFormats, memoStore,
     fallbackSystem (true: use ODK's metadata fields when the source sends none). */
(function (root) {
  'use strict';
  const T = typeof module !== 'undefined' && module.exports ? require('./transforms.js') : root.ODKT;

  const EMPTY = '(vide)';
  const SEP = ' · ';       // between labels
  const KS = '\u001f';     // between the parts of an internal key (never in data)
  const PERIODS = { day: 'Jour', week: 'Semaine', month: 'Mois', quarter: 'Trimestre', year: 'Année' };
  const NUM_TYPES = ['int', 'decimal', 'range'];
  const DATE_TYPES = ['date', 'dateTime', 'today', 'start', 'end'];

  const SYSTEM_FIELDS = [
    { path: '__system/submissionDate', name: 'Date de soumission', type: 'dateTime', system: true },
    { path: '__system/submitterName', name: 'Enquêteur', type: 'string', system: true },
    { path: '__system/reviewState', name: 'État de revue', type: 'string', system: true },
    { path: '__system/deviceId', name: 'Appareil', type: 'string', system: true },
    { path: '__system/formVersion', name: 'Version du formulaire', type: 'string', system: true },
  ];

  // Catalogue of visualizations. Groups follow Apache Superset's gallery categories.
  // raw: works on individual values of a numeric field (not on an aggregate)
  // noDims: can render without any field in Columns/Rows; needs: 'date' needs a date field
  const VIS = [
    { id: 'column', label: 'Colonnes', group: 'Comparaison' },
    { id: 'stackedColumn', label: 'Colonnes empilées', group: 'Comparaison' },
    { id: 'radar', label: 'Radar', group: 'Comparaison', superset: true, hint: 'Lignes = axes du radar · Colonnes = séries comparées.' },
    { id: 'bar', label: 'Barres', group: 'Classement' },
    { id: 'stackedBar', label: 'Barres empilées', group: 'Classement' },
    { id: 'funnel', label: 'Entonnoir', group: 'Classement', superset: true, hint: 'Les catégories des Lignes, de la plus grande à la plus petite.' },
    { id: 'line', label: 'Courbe', group: 'Évolution' },
    { id: 'area', label: 'Aires empilées', group: 'Évolution' },
    { id: 'calendar', label: 'Calendrier (carte de chaleur)', group: 'Évolution', superset: true, needs: 'date', noDims: true, hint: 'Valeur par jour. Utilise le premier champ date des Lignes/Colonnes, sinon la date de soumission.' },
    { id: 'pie', label: 'Secteurs', group: "Partie d'un tout" },
    { id: 'rose', label: 'Rose de Nightingale', group: "Partie d'un tout", superset: true },
    { id: 'treemap', label: 'Treemap', group: "Partie d'un tout", superset: true, hint: 'Les champs des Lignes puis des Colonnes forment les niveaux de la hiérarchie.' },
    { id: 'sunburst', label: 'Sunburst', group: "Partie d'un tout", superset: true, hint: 'Les champs des Lignes puis des Colonnes forment les anneaux, du centre vers l\'extérieur.' },
    { id: 'heatmap', label: 'Carte de chaleur', group: 'Corrélation', superset: true, hint: 'Lignes = axe vertical · Colonnes = axe horizontal · la couleur indique la valeur.' },
    { id: 'scatter', label: 'Nuage de points', group: 'Corrélation', superset: true, raw: true, hint: 'Un champ numérique en Lignes (axe X) et un champ numérique en Valeur (axe Y). Un champ en Colonnes colore les points.' },
    { id: 'boxplot', label: 'Boîte à moustaches', group: 'Distribution', superset: true, raw: true, hint: 'Distribution d\'un champ numérique (Valeur) pour chaque catégorie des Lignes ; les Colonnes séparent les séries.' },
    { id: 'histogram', label: 'Histogramme', group: 'Distribution', superset: true, raw: true, hint: 'Distribution d\'un champ numérique (Valeur) ; un champ en Colonnes ou Lignes sépare les séries.' },
    { id: 'sankey', label: 'Sankey (flux)', group: 'Flux', superset: true, hint: 'Au moins deux champs (Lignes puis Colonnes) : chaque champ est une étape du flux.' },
    { id: 'single', label: 'Grand nombre', group: 'KPI', noDims: true },
    { id: 'bigNumberTrend', label: 'Grand nombre + tendance', group: 'KPI', superset: true, needs: 'date', noDims: true, hint: 'Valeur de la dernière période et son évolution. Utilise le premier champ date (sinon la date de soumission).' },
    { id: 'gauge', label: 'Jauge', group: 'KPI', superset: true, noDims: true, hint: 'Valeur totale sur une jauge ; renseignez la Cible pour fixer le maximum.' },
    { id: 'pivot', label: 'Tableau croisé', group: 'Tableau' },
    { id: 'map', label: 'Carte (points GPS)', group: 'Carte', noDims: true },
  ];
  const visOf = type => VIS.find(v => v.id === type) || VIS[0];

  function blankState() {
    return {
      id: null, name: '', title: '', type: 'column',
      projectId: null, formId: null, table: 'Submissions', from: '', to: '', reviewState: '',
      columns: [], rows: [], filters: [],
      measure: { agg: 'count', field: '' },
      options: { showValues: false, lang: '', hideEmpty: false, sort: 'label', limit: 0, target: 0 },
    };
  }

  // ---------------------------------------------------------------- number formats (from a model: no context)
  const fmtNum = v => v == null || isNaN(v) ? '' : Number.isInteger(v) ? v.toLocaleString('fr-FR') : v.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
  const activeFormat = x => (x && Object.values(x).some(v => v !== '' && v != null && v !== false && v !== 1) ? x : null);
  // measure = { agg, format } → { fmt, compact }
  function formatters(measure) {
    const x = ['count', 'pct'].includes(measure.agg) ? null : activeFormat(measure.format);
    const fmt = v => {
      if (v == null) return '';
      if (measure.agg === 'pct') return v.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %';
      return x ? T.formatNumber(v, x) : fmtNum(v);
    };
    const big = v => Math.abs(v) >= 1e6 ? (v / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' M' : Math.abs(v) >= 1e4 ? (v / 1e3).toLocaleString('fr-FR', { maximumFractionDigits: 0 }) + ' k' : null;
    return { fmt, compact: v => (x ? T.formatNumber(v, x, true) : big(v) ?? fmt(v)) };
  }
  // format of a field's own values → { fmt, compact }
  function fieldFormatters(format) {
    const x = activeFormat(format), m = formatters({ agg: 'sum', format: x });
    return { fmt: v => (x ? T.formatNumber(v, x) : fmtNum(v)), compact: m.compact };
  }
  function niceStep(x) { if (!(x > 0)) return 1; const p = 10 ** Math.floor(Math.log10(x)); const f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }

  // ---------------------------------------------------------------- dates
  function isoWeek(d) {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
    const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return `${t.getUTCFullYear()}-S${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, '0')}`;
  }
  function periodKey(v, p) {
    const d = T.toDate(v); // wall-clock date/time as recorded on the device
    if (!d) return EMPTY;
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
    switch (p) {
      case 'day': return d.toISOString().slice(0, 10);
      case 'week': return isoWeek(d);
      case 'quarter': return `${y}-T${Math.ceil(m / 3)}`;
      case 'year': return String(y);
      default: return `${y}-${String(m).padStart(2, '0')}`;
    }
  }

  const cartesian = lists => lists.reduce((acc, l) => acc.flatMap(a => l.map(b => [...a, b])), [[]]);
  function quantile(sorted, p) {
    const pos = (sorted.length - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  // Links the rows of a chain of tables (root first): each row gets row.__parent = its parent row. Rows whose
  // parent is missing (e.g. outside the date filter) are dropped. results = [{ rows }, …] → rows of the last one
  function joinRows(results) {
    let parents = null, rows = [];
    results.forEach((res, k) => {
      rows = res.rows;
      if (k > 0) {
        const key = rows.length ? Object.keys(rows[0]).find(x => x !== '__id' && /^__.+-id$/.test(x)) : null;
        if (key) rows = rows.filter(r => { const p = parents.get(r[key]); if (!p) return false; r.__parent = p; return true; });
      }
      parents = new Map(rows.map(r => [r.__id, r]));
    });
    return rows;
  }

  function create(X) {
    // -------------------------------------------------------------- values & labels
    // Value of a path in a row. "__f/<id>" is a derived (transformed) field, computed on the row it is
    // attached to — so "__parent/__f/<id>" computes a parent-table transformation on the parent row.
    function get(obj, path) {
      const segs = path.split('/');
      let o = obj;
      for (let i = 0; i < segs.length; i++) {
        if (o == null) return undefined;
        if (segs[i] === '__f') return derivedValue(o, segs[i + 1]);
        o = o[segs[i]];
      }
      return o;
    }
    let derivedDepth = 0;
    function derivedValue(row, id) {
      const c = X.compiled.get(id);
      if (!c || !c.fn) return undefined;
      let wm = X.memoStore.get(id);
      if (!wm) X.memoStore.set(id, (wm = new WeakMap()));
      if (wm.has(row)) return wm.get(row);
      if (derivedDepth > 25) return null; // circular references
      derivedDepth++;
      let v;
      try { v = c.fn(row); } catch { v = null; } finally { derivedDepth--; }
      wm.set(row, v);
      return v;
    }
    const rawLabels = () => X.state.options.lang === '__raw';
    function pick(map) {
      if (!map || rawLabels()) return null;
      const L = X.labels, want = X.state.options.lang || L?.defaultLang || '';
      return map[want] ?? map[L?.defaultLang ?? ''] ?? map[''] ?? Object.values(map)[0] ?? null;
    }
    function tidy(s) {
      if (rawLabels() || s === EMPTY) return String(s);
      return String(s).replace(/_/g, ' ').replace(/^\p{Ll}/u, c => c.toUpperCase());
    }
    const choicesOf = f => (f && f.labelPath && X.labels?.choices?.[f.labelPath]) || null;
    const kindOf = f => !f ? 'text'
      : ['geopoint', 'geotrace', 'geoshape'].includes(f.type) ? 'geo'
      : NUM_TYPES.includes(f.type) ? 'num'
      : DATE_TYPES.includes(f.type) ? 'date'
      : f.selectMultiple ? 'multi'
      : f.type === 'select1' || f.type === 'select' || choicesOf(f) ? 'sel' : 'text';

    function fieldLabel(f) {
      if (!f) return '';
      if (f.derived) return f.derived.name || 'Champ transformé';
      if (f.system) return f.name;
      return pick(X.labels?.fields?.[f.labelPath]) || tidy(f.name);
    }
    // display format of a field (set in the formatter); null = default
    const fieldFormat = f => (f ? activeFormat(f.derived ? f.derived.format : X.displayFormats.get(f.labelPath)) : null);
    const fmtField = (f, v) => fieldFormatters(fieldFormat(f)).fmt(v);
    function valueLabel(dim, v) {
      if (v === EMPTY) return v;
      const f = dim && X.fieldMap.get(dim.path);
      if (!f) return tidy(v);
      if (kindOf(f) === 'date') return v;
      if (kindOf(f) === 'num') return fieldFormat(f) ? fmtField(f, Number(v)) : (f.derived ? String(v) : tidy(v));
      if (f.derived) return String(v);
      const ch = choicesOf(f);
      const one = x => (ch && pick(ch[x])) || tidy(x);
      if (f.selectMultiple && dim.split === false) return String(v).split(/\s+/).filter(Boolean).map(one).join(', ');
      return one(v);
    }
    const keyParts = (key, dims) => (dims && dims.length ? String(key).split(KS).map((p, i) => valueLabel(dims[i], p)) : [String(key)]);
    const keyLabel = (key, dims) => keyParts(key, dims).join(SEP);
    const groupLabel = path => pick(X.labels?.fields?.[path]) || tidy(path.split('/').pop());

    // -------------------------------------------------------------- tables
    const repeatPath = t => t.replace(/^Submissions\.?/, '').replace(/\./g, '/');
    // Some sources offer several versions of their main table instead of repeats (DHIS2 analytics: one per
    // organisation unit level). Such a "variant" has the fields of the main table and no parent table.
    const isVariant = t => !!X.tableInfo.get(t)?.variant;
    const canon = t => (isVariant(t) ? 'Submissions' : t);
    const isMain = t => canon(t) === 'Submissions';
    function tableLabel(t) {
      if (X.tableInfo.get(t)?.label) return X.tableInfo.get(t).label;
      if (t === 'Submissions') return 'Soumission';
      // show the chain of repeats only (groups are part of the path but are not tables)
      const chain = X.tables.filter(x => x !== 'Submissions' && (t === x || t.startsWith(x + '.')));
      return chain.map(x => groupLabel(repeatPath(x))).join(' › ') || groupLabel(repeatPath(t));
    }
    // Ancestors of a repeat table, root first: Submissions.a.b → [Submissions, Submissions.a]
    const ancestorsOf = t => (isVariant(t) ? [] : X.tables.filter(x => x !== t && (x === 'Submissions' || t.startsWith(x + '.'))).sort((a, b) => a.length - b.length));

    // a table is a name, or { id, label, variant, level, default } when the source describes it
    function setTables(list) {
      X.tableInfo = new Map(list.filter(t => t && typeof t === 'object').map(t => [t.id, t]));
      X.tables = list.map(t => (t && typeof t === 'object' ? t.id : t));
    }

    // Fields as seen from a table: its own fields + (for repeats) the fields of every parent table,
    // reachable through __parent/, + derived (transformed) fields of each level.
    function baseFieldsOf(t) {
      const repeats = X.allFields.filter(f => f.repeat).map(f => f.path);
      const owner = p => repeats.filter(r => p.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0] || '';
      const pre = isMain(t) ? '' : repeatPath(t);
      const list = X.allFields.filter(f => !f.repeat && !f.system && owner(f.path) === pre)
        .map(f => ({ ...f, path: pre ? f.path.slice(pre.length + 1) : f.path, labelPath: f.path, tablePrefix: pre }));
      // metadata fields come from the server (they differ per platform: submission metadata for ODK, IASO,
      // CommCare and DHIS2 programs; none for a stock snapshot). The ODK list is only a fallback for an older
      // server that sends no metadata at all.
      const sys = X.allFields.some(f => f.system) ? X.allFields.filter(f => f.system) : (X.fallbackSystem ? SYSTEM_FIELDS : []);
      // (a table of one org unit level has no values for the levels under it)
      const depth = X.tableInfo.get(t)?.level;
      return isMain(t) ? [...list, ...sys.filter(f => !(depth && f.hierarchy > depth)).map(f => ({ ...f, labelPath: f.path }))] : list;
    }
    function derivedFieldsOf(t) {
      const pre = isMain(t) ? '' : repeatPath(t);
      return X.transforms.filter(d => d.kind !== 'display' && (d.table || 'Submissions') === canon(t)).map(d => {
        const c = X.compiled.get(d.id) || {};
        return { path: '__f/' + d.id, name: d.name, type: c.type || 'string', derived: d, selectMultiple: !!c.multi, order: c.order, labelPath: null, tablePrefix: pre };
      });
    }
    function buildFields(table, withDerived = true) {
      const list = [...baseFieldsOf(table), ...(withDerived ? derivedFieldsOf(table) : [])];
      let prefix = '';
      for (const t of ancestorsOf(table).reverse()) {
        prefix += '__parent/';
        list.push(...[...baseFieldsOf(t), ...(withDerived ? derivedFieldsOf(t) : [])].map(f => ({ ...f, path: prefix + f.path, parentTable: t })));
      }
      return list;
    }
    function setFieldsForTable() {
      X.fields = buildFields(X.state.table);
      X.fieldMap = new Map(X.fields.map(f => [f.path, f]));
    }

    // -------------------------------------------------------------- field transformations
    // ctx used to compile a transformation defined on table t: resolves ${name} and knows the source field
    function transformCtx(def) {
      const table = def.table || 'Submissions';
      const list = buildFields(table);
      const byPath = new Map(list.map(f => [f.path, f]));
      const src = byPath.get(def.source);
      return {
        get,
        resolve: name => {
          const own = list.filter(f => !f.parentTable);
          const hit = own.find(f => f.name === name) || own.find(f => f.path === name) || list.find(f => f.name === name) || list.find(f => f.path === name)
            || list.find(f => f.derived && f.derived.name === name);
          return hit ? hit.path : null;
        },
        sourceIsInteger: src ? (src.type === 'int' || (src.derived && X.compiled.get(src.derived.id)?.type === 'int')) : false,
        sourceIsMulti: !!(src && src.selectMultiple),
        labelOf: (path, v) => { const f = byPath.get(path); if (!f) return v; const saveMap = X.fieldMap; X.fieldMap = byPath; try { return valueLabel({ path }, v); } finally { X.fieldMap = saveMap; } },
      };
    }
    function compileTransforms() {
      X.compiled = new Map(); X.memoStore = new Map(); X.displayFormats = new Map();
      for (const d of X.transforms) if (d.kind === 'display' && d.source) X.displayFormats.set(d.source, d.format || {});
      const defs = X.transforms.filter(d => d.kind !== 'display');
      // compile in dependency order: a formula may use another transformed field
      const pending = new Set(defs.map(d => d.id));
      const compileOne = (d, seen = new Set()) => {
        if (!pending.has(d.id)) return;
        if (seen.has(d.id)) { X.compiled.set(d.id, { error: 'référence circulaire' }); pending.delete(d.id); return; }
        seen.add(d.id);
        const deps = [d.source, ...((d.opts?.expr || '').match(/__f\/[\w-]+/g) || [])].filter(p => p && p.includes('__f/')).map(p => p.split('__f/').pop());
        for (const id of deps) { const dep = defs.find(x => x.id === id); if (dep) compileOne(dep, seen); }
        // provisional entry so that fields of this table know the types of already compiled transforms
        try { X.compiled.set(d.id, T.compile(d, transformCtx(d))); }
        catch (e) { X.compiled.set(d.id, { error: e.message }); }
        pending.delete(d.id);
      };
      for (const d of defs) compileOne(d);
    }

    // -------------------------------------------------------------- dimensions & filters
    // All values a row contributes for a dimension (array: select-multiple fields can yield several)
    function dimValues(row, dim) {
      const f = X.fieldMap.get(dim.path);
      const v = get(row, dim.path);
      let out;
      if (v == null || v === '') out = [EMPTY];
      else if (kindOf(f) === 'date') out = [periodKey(String(v), dim.period || 'month')];
      else if (Array.isArray(v)) out = v.length ? v.map(String) : [EMPTY];
      else if (f && f.selectMultiple && dim.split !== false) out = String(v).split(/\s+/).filter(Boolean);
      else if (typeof v === 'object') out = [JSON.stringify(v)];
      else out = [String(v)];
      if (dim.values && dim.values.length) out = out.filter(x => dim.values.includes(x));
      return out;
    }
    const passesFilters = r => X.state.filters.every(d => !d.values || !d.values.length || dimValues(r, d).length);
    const numVal = path => r => { const x = get(r, path); if (x == null || x === '') return null; const n = Number(x); return isNaN(n) ? null : n; };

    // Order keys like the form: choice order from the XLSForm, otherwise natural order; (vide) last
    function compareKeys(dims) {
      const orders = dims.map(d => {
        const f = X.fieldMap.get(d.path);
        if (f?.order) return f.order;
        const ch = choicesOf(f);
        return ch ? Object.keys(ch) : null;
      });
      const natural = (a, b) => a.localeCompare(b, 'fr', { numeric: true });
      return (A, B) => {
        const a = String(A).split(KS), b = String(B).split(KS);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
          if (a[i] === b[i]) continue;
          if (a[i] === EMPTY || b[i] === EMPTY) return (a[i] === EMPTY) - (b[i] === EMPTY);
          const o = orders[i];
          if (o) { const ia = o.indexOf(a[i]), ib = o.indexOf(b[i]); if (ia !== ib) return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); }
          return natural(a[i] ?? '', b[i] ?? '');
        }
        return 0;
      };
    }

    // Row restrictions (rights of the reader): rules = [{ path, values }] on fields of the MAIN table. A row is
    // kept when every rule accepts its (root) record. A rule on a field that no longer exists keeps nothing.
    // Works on joined rows of X.state.table, once the fields are set.
    function restrict(rows, rules) {
      if (!rules || !rules.length) return rows;
      const up = '__parent/'.repeat(ancestorsOf(X.state.table).length);
      const list = rules.map(r => ({ path: up + r.path, values: (r.values || []).map(String) }));
      if (list.some(r => !X.fieldMap.has(r.path) || !r.values.length)) return [];
      return rows.filter(row => list.every(r => dimValues(row, r).length));
    }

    // -------------------------------------------------------------- aggregation
    function newAcc() { return { n: 0, sum: 0, cnt: 0, min: Infinity, max: -Infinity }; }
    function addAcc(a, x) {
      a.n++;
      if (x != null && !isNaN(x)) { a.sum += x; a.cnt++; if (x < a.min) a.min = x; if (x > a.max) a.max = x; }
    }
    function accValue(a, agg) {
      if (!a) return null;
      switch (agg) {
        case 'count': case 'pct': return a.n;
        case 'sum': return a.cnt ? a.sum : null;
        case 'avg': return a.cnt ? a.sum / a.cnt : null;
        case 'min': return a.cnt ? a.min : null;
        case 'max': return a.cnt ? a.max : null;
      }
      return null;
    }

    // o: { rows, columns, sort, limit, hideEmpty } overrides (defaults come from the layout)
    function aggregate(o = {}) {
      const S = X.state, measure = S.measure;
      const rows = o.rows ?? (S.rows.length ? S.rows : S.columns);
      const columns = o.columns ?? (S.rows.length ? S.columns : []);
      const sort = o.sort ?? S.options.sort, limit = o.limit ?? S.options.limit, hideEmpty = o.hideEmpty ?? S.options.hideEmpty;
      const filtered = X.data.filter(passesFilters);
      const needsField = !['count', 'pct'].includes(measure.agg);
      const getX = needsField ? numVal(measure.field) : () => null;
      const cells = new Map(), rowTot = new Map(), colTot = new Map(), grand = newAcc();
      const rowKeys = new Set(), colKeys = new Set();

      for (const r of filtered) {
        const rk = cartesian(rows.map(d => dimValues(r, d))).map(k => k.join(KS));
        const ck = cartesian(columns.map(d => dimValues(r, d))).map(k => k.join(KS));
        if (!rk.length || !ck.length) continue;
        const x = getX(r);
        for (const a of rk) {
          rowKeys.add(a);
          for (const b of ck) {
            colKeys.add(b);
            const key = a + '\u0001' + b;
            if (!cells.has(key)) cells.set(key, newAcc());
            addAcc(cells.get(key), x);
          }
        }
        // totals count each row once per key (not per cell) so averages stay honest
        for (const a of rk) { if (!rowTot.has(a)) rowTot.set(a, newAcc()); addAcc(rowTot.get(a), x); }
        for (const b of ck) { if (!colTot.has(b)) colTot.set(b, newAcc()); addAcc(colTot.get(b), x); }
        addAcc(grand, x);
      }

      let R = [...rowKeys], C = [...colKeys];
      if (hideEmpty) {
        R = R.filter(k => !k.split(KS).includes(EMPTY));
        C = C.filter(k => !k.split(KS).includes(EMPTY));
      }
      C.sort(compareKeys(columns));
      const rv = k => accValue(rowTot.get(k), measure.agg) ?? -Infinity;
      if (sort === 'desc') R.sort((a, b) => rv(b) - rv(a));
      else if (sort === 'asc') R.sort((a, b) => rv(a) - rv(b));
      else R.sort(compareKeys(rows));
      if (limit > 0) R = R.slice(0, limit);

      const total = grand.n;
      const val = acc => {
        const v = accValue(acc, measure.agg);
        if (v == null) return null;
        return measure.agg === 'pct' ? (total ? (100 * v) / total : 0) : v;
      };
      return {
        rowKeys: R, colKeys: C, rowDims: rows, colDims: columns, hasSeries: columns.length > 0,
        matrix: R.map(a => C.map(b => val(cells.get(a + '\u0001' + b)))),
        rowTotals: R.map(a => val(rowTot.get(a))),
        colTotals: C.map(b => val(colTot.get(b))),
        grandTotal: val(grand),
        count: filtered.length,
      };
    }

    // Raw values of a numeric field grouped by row × column keys (box plot, histogram)
    function groupRaw(rowDims, colDims, valueOf) {
      const cells = new Map(), rk = new Set(), ck = new Set();
      for (const r of X.data) {
        if (!passesFilters(r)) continue;
        const v = valueOf(r);
        if (v == null) continue;
        for (const a of cartesian(rowDims.map(d => dimValues(r, d))).map(k => k.join(KS))) {
          for (const b of cartesian(colDims.map(d => dimValues(r, d))).map(k => k.join(KS))) {
            rk.add(a); ck.add(b);
            const key = a + '\u0001' + b;
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(v);
          }
        }
      }
      const clean = (keys, dims) => {
        let k = [...keys];
        if (X.state.options.hideEmpty) k = k.filter(x => !x.split(KS).includes(EMPTY));
        return k.sort(compareKeys(dims));
      };
      let R = clean(rk, rowDims);
      if (X.state.options.limit > 0) R = R.slice(0, X.state.options.limit);
      return { rowKeys: R, colKeys: clean(ck, colDims), cell: (a, b) => cells.get(a + '\u0001' + b) || [] };
    }

    function measureLabel() {
      const { agg, field } = X.state.measure;
      const name = fieldLabel(X.fieldMap.get(field));
      return { count: 'Nombre', pct: '% du total', sum: `Somme · ${name}`, avg: `Moyenne · ${name}`, min: `Min. · ${name}`, max: `Max. · ${name}` }[agg];
    }
    function dateDim() {
      const d = [...X.state.rows, ...X.state.columns].find(x => kindOf(X.fieldMap.get(x.path)) === 'date');
      if (d) return d;
      const f = X.fields.find(x => x.path.endsWith('__system/submissionDate')) || X.fields.find(x => kindOf(x) === 'date');
      return f ? { path: f.path, period: 'month' } : null;
    }

    // "Enquête ménage · du 2026-03-01 au 2026-06-30 · Région : Zinder, Maradi"
    function subtitle({ formName = '', reviewLabel = '' } = {}) {
      const S = X.state, parts = [formName || S.formId];
      if (S.table !== 'Submissions') parts.push(tableLabel(S.table));
      if (S.from || S.to) parts.push(S.from && S.to ? `du ${S.from} au ${S.to}` : S.from ? `depuis le ${S.from}` : `jusqu'au ${S.to}`);
      if (S.reviewState) parts.push(reviewLabel);
      for (const d of S.filters) {
        if (!d.values || !d.values.length) continue;
        const f = X.fieldMap.get(d.path);
        const vals = d.values.map(v => valueLabel(d, v));
        parts.push(`${fieldLabel(f)} : ${vals.length <= 3 ? vals.join(', ') : `${vals.slice(0, 2).join(', ')} +${vals.length - 2}`}`);
      }
      return parts.filter(Boolean).join(SEP);
    }

    // Why the current layout cannot be drawn (null = it can)
    function problem() {
      const S = X.state, v = visOf(S.type);
      const gone = [...S.rows, ...S.columns, ...S.filters].find(d => !X.fieldMap.has(d.path));
      if (gone) return 'Un champ utilisé par cette visualisation n\'existe plus dans le formulaire.';
      const needsField = v.raw || !['count', 'pct'].includes(S.measure.agg);
      if (needsField && !S.measure.field) return 'Aucun champ numérique n\'est choisi pour la Valeur.';
      if (needsField && !X.fieldMap.has(S.measure.field)) return 'Le champ de la Valeur n\'existe plus dans le formulaire.';
      if (v.needs === 'date' && !dateDim()) return 'Ce type de graphique a besoin d\'un champ date.';
      if (S.type === 'scatter' && kindOf(X.fieldMap.get(S.rows[0]?.path)) !== 'num') return 'Le nuage de points a besoin d\'un champ numérique en Lignes.';
      if (S.type === 'sankey' && S.rows.length + S.columns.length < 2) return 'Le Sankey a besoin d\'au moins deux champs.';
      if (!v.noDims && !v.raw && !S.rows.length && !S.columns.length) return 'Cette visualisation n\'a aucun champ.';
      return null;
    }

    // -------------------------------------------------------------- models: what each chart type draws
    // rows × columns → labels and values (also the source of every aggregated table)
    function matrixModel(res) {
      return {
        cats: res.rowKeys.map(k => keyLabel(k, res.rowDims)),
        catParts: res.rowDims.length > 1 ? res.rowKeys.map(k => keyParts(k, res.rowDims)) : undefined,
        rowHeads: res.rowDims.map(d => fieldLabel(X.fieldMap.get(d.path))),
        colHead: res.colDims.map(d => fieldLabel(X.fieldMap.get(d.path))).join(SEP),
        series: res.hasSeries ? res.colKeys.map(k => keyLabel(k, res.colDims)) : [measureLabel()],
        hasSeries: res.hasSeries, matrix: res.matrix, rowTotals: res.rowTotals, colTotals: res.colTotals, grandTotal: res.grandTotal,
        empty: !res.rowKeys.length,
      };
    }
    function hierarchyModel() {
      const dims = [...X.state.rows, ...X.state.columns];
      const res = aggregate({ rows: dims, columns: [], limit: 0 });
      const top = { children: [] }, idx = new Map();
      res.rowKeys.forEach((k, i) => {
        let node = top, acc = '';
        k.split(KS).forEach((p, lvl) => {
          acc += (lvl ? KS : '') + p;
          let ch = idx.get(acc);
          if (!ch) { ch = { name: valueLabel(dims[lvl], p), children: [] }; idx.set(acc, ch); node.children.push(ch); }
          node = ch;
        });
        node.value = res.rowTotals[i];
      });
      const clean = n => { if (n.children && !n.children.length) delete n.children; else (n.children || []).forEach(clean); };
      clean(top);
      return { ...matrixModel(res), tree: top.children || [], depth: dims.length };
    }
    function trendModel() {
      const dd = dateDim();
      const res = aggregate({ rows: [{ ...dd, values: null }], columns: [], sort: 'label', limit: 0, hideEmpty: true });
      return { ...matrixModel(res), cats: res.rowKeys, dateLabel: fieldLabel(X.fieldMap.get(dd.path)), total: aggregate({ rows: [], columns: [] }).grandTotal };
    }
    function calendarModel() {
      const dd = { ...dateDim(), period: 'day', values: null };
      const res = aggregate({ rows: [dd], columns: [], sort: 'label', limit: 0, hideEmpty: true });
      const points = res.rowKeys.map((k, i) => [k, res.rowTotals[i]]).filter(p => p[1] != null);
      return { points, dateLabel: fieldLabel(X.fieldMap.get(dd.path)), empty: !points.length };
    }
    function boxplotModel() {
      const S = X.state, f = X.fieldMap.get(S.measure.field), name = fieldLabel(f);
      const g = groupRaw(S.rows, S.columns, numVal(S.measure.field));
      const series = g.colKeys.map(ck => {
        const outliers = [];
        const boxes = g.rowKeys.map((rk, i) => {
          const vals = g.cell(rk, ck).slice().sort((a, b) => a - b);
          if (!vals.length) return null;
          const q1 = quantile(vals, 0.25), q2 = quantile(vals, 0.5), q3 = quantile(vals, 0.75), iqr = q3 - q1;
          const low = vals.find(v => v >= q1 - 1.5 * iqr);
          let high = vals[vals.length - 1];
          for (let j = vals.length - 1; j >= 0; j--) if (vals[j] <= q3 + 1.5 * iqr) { high = vals[j]; break; }
          vals.filter(v => v < low || v > high).slice(0, 300).forEach(v => outliers.push([i, v]));
          return { value: [low, q1, q2, q3, high], n: vals.length, mean: vals.reduce((a, b) => a + b, 0) / vals.length };
        });
        return { name: S.columns.length ? keyLabel(ck, S.columns) : name, boxes, outliers };
      });
      return { cats: S.rows.length ? g.rowKeys.map(k => keyLabel(k, S.rows)) : [name], rowHeads: [S.rows.map(d => fieldLabel(X.fieldMap.get(d.path))).join(SEP) || 'Champ'], boxSeries: series, hasSeries: S.columns.length > 0, field: { label: name, format: fieldFormat(f) }, empty: !g.rowKeys.length };
    }
    function histogramModel() {
      const S = X.state, f = X.fieldMap.get(S.measure.field), name = fieldLabel(f);
      const sdims = S.columns.length ? S.columns : S.rows;
      const g = groupRaw(sdims, [], numVal(S.measure.field));
      const all = g.rowKeys.flatMap(k => g.cell(k, ''));
      const field = { label: name, format: fieldFormat(f) };
      if (!all.length) return { empty: true, field };
      let min = Infinity, max = -Infinity;
      for (const v of all) { if (v < min) min = v; if (v > max) max = v; }
      const ints = all.every(Number.isInteger);
      let step, start;
      if (ints && max - min <= 40) { step = 1; start = min; }
      else { const k = Math.min(30, Math.max(6, Math.ceil(Math.log2(all.length) + 1))); step = niceStep((max - min) / k || 1); start = Math.floor(min / step) * step; }
      const nb = Math.max(1, Math.floor((max - start) / step) + 1);
      const F = v => fmtField(f, v);
      return {
        field,
        cats: Array.from({ length: nb }, (_, i) => ints && step === 1 ? F(start + i) : `${F(start + i * step)} – ${F(start + (i + 1) * step)}`),
        counts: g.rowKeys.map(k => {
          const counts = new Array(nb).fill(0);
          for (const v of g.cell(k, '')) counts[Math.min(nb - 1, Math.floor((v - start) / step))]++;
          return { name: sdims.length ? keyLabel(k, sdims) : name, values: counts };
        }),
      };
    }
    function scatterModel() {
      const S = X.state, xd = S.rows[0], fx = X.fieldMap.get(xd.path), fy = X.fieldMap.get(S.measure.field);
      const cdims = S.columns.length ? S.columns : S.rows.slice(1);
      const gx = numVal(xd.path), gy = numVal(S.measure.field);
      const groups = new Map(), pts = [];
      for (const r of X.data) {
        if (!passesFilters(r)) continue;
        const x = gx(r), y = gy(r);
        if (x == null || y == null) continue;
        const k = cdims.length ? cartesian(cdims.map(d => dimValues(r, d))).map(a => a.join(KS))[0] : '';
        if (k === undefined || (S.options.hideEmpty && k.split(KS).includes(EMPTY))) continue;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push([x, y]); pts.push([x, y]);
        if (pts.length >= 20000) break;
      }
      const m = { x: { label: fieldLabel(fx), format: fieldFormat(fx) }, y: { label: fieldLabel(fy), format: fieldFormat(fy) }, empty: !pts.length, colHead: cdims.map(d => fieldLabel(X.fieldMap.get(d.path))).join(SEP) };
      m.groups = [...groups.keys()].sort(compareKeys(cdims)).map(k => ({ name: cdims.length ? keyLabel(k, cdims) : 'Enregistrements', points: groups.get(k) }));
      // least-squares trend line over all points
      const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
      let sxy = 0, sxx = 0, syy = 0;
      for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
      if (sxx > 0 && pts.length > 2) {
        const b = sxy / sxx, a = my - b * mx;
        let x0 = Infinity, x1 = -Infinity;
        for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; }
        m.trend = { r2: syy ? (sxy * sxy) / (sxx * syy) : 0, line: [[x0, a + b * x0], [x1, a + b * x1]] };
      }
      return m;
    }
    function sankeyModel() {
      const dims = [...X.state.rows, ...X.state.columns];
      const nodes = new Map(), links = [];
      for (let i = 0; i < dims.length - 1; i++) {
        const res = aggregate({ rows: [dims[i]], columns: [dims[i + 1]], sort: 'label', limit: 0 });
        res.rowKeys.forEach((rk, a) => res.colKeys.forEach((ck, b) => {
          const v = res.matrix[a][b];
          if (!v) return;
          const s = `${i}\u0001${rk}`, t = `${i + 1}\u0001${ck}`;
          nodes.set(s, valueLabel(dims[i], rk)); nodes.set(t, valueLabel(dims[i + 1], ck));
          links.push({ source: s, target: t, value: v });
        }));
      }
      return { nodes: [...nodes].map(([id, label]) => ({ id, label })), links, steps: dims.map(d => fieldLabel(X.fieldMap.get(d.path))), empty: !links.length };
    }
    // detail: adds the record id and the author to each point (explorer only, never on dashboards)
    function mapModel(detail) {
      const S = X.state;
      const geo = [...S.rows, ...S.columns].map(d => X.fieldMap.get(d.path)).find(f => kindOf(f) === 'geo') || X.fields.find(f => kindOf(f) === 'geo');
      if (!geo) return { noGeo: true };
      const colorDim = [...S.columns, ...S.rows].find(d => kindOf(X.fieldMap.get(d.path)) !== 'geo');
      const cats = new Map(), points = [];
      for (const r of X.data) {
        if (!passesFilters(r)) continue;
        const g = get(r, geo.path);
        if (!g || !g.coordinates) continue;
        const [lon, lat] = g.coordinates;
        const cat = colorDim ? dimValues(r, colorDim)[0] ?? EMPTY : 'Enregistrements';
        if (!cats.has(cat)) cats.set(cat, cats.size);
        points.push(detail ? [lat, lon, cats.get(cat), r.__id || '', get(r, '__system/submitterName') || get(r, '__parent/__system/submitterName') || ''] : [lat, lon, cats.get(cat)]);
      }
      return { points, cats: [...cats.keys()].map(k => (colorDim ? valueLabel(colorDim, k) : k)), colHead: colorDim ? fieldLabel(X.fieldMap.get(colorDim.path)) : '' };
    }

    function compute({ detail = false } = {}) {
      const S = X.state, t = S.type;
      const base = {
        type: t, measure: { agg: S.measure.agg, label: measureLabel(), format: fieldFormat(X.fieldMap.get(S.measure.field)) },
        opts: { showValues: !!S.options.showValues, target: S.options.target > 0 ? S.options.target : 0 },
      };
      let m;
      switch (t) {
        case 'pie': case 'rose': case 'funnel': m = matrixModel(aggregate({ columns: [] })); break;
        case 'radar': m = matrixModel(aggregate({ sort: 'label' })); break;
        case 'single': { const r = aggregate(); m = { value: r.grandTotal, count: r.count }; break; }
        case 'gauge': m = { value: aggregate({ rows: [], columns: [] }).grandTotal ?? 0 }; break;
        case 'bigNumberTrend': m = trendModel(); break;
        case 'treemap': case 'sunburst': m = hierarchyModel(); break;
        case 'boxplot': m = boxplotModel(); break;
        case 'histogram': m = histogramModel(); break;
        case 'scatter': m = scatterModel(); break;
        case 'calendar': m = calendarModel(); break;
        case 'sankey': m = sankeyModel(); break;
        case 'map': m = mapModel(detail); break;
        default: m = matrixModel(aggregate());
      }
      return { ...base, ...m };
    }

    return {
      get, pick, tidy, rawLabels, numVal, choicesOf, kindOf, fieldLabel, fieldFormat, fmtField, valueLabel, keyLabel, groupLabel,
      repeatPath, isVariant, canon, isMain, tableLabel, ancestorsOf, setTables, baseFieldsOf, derivedFieldsOf, buildFields, setFieldsForTable,
      transformCtx, compileTransforms, dimValues, passesFilters, restrict, compareKeys, aggregate, measureLabel, dateDim, subtitle, problem, compute,
    };
  }

  // ---------------------------------------------------------------- aggregated table of a model (for exports)
  // → { columns: [{ label, num }], rows: [[…]], total: […] | null }
  function tableOf(m) {
    const txt = label => ({ label }), num = (label, format) => ({ label, num: true, format });
    const V = m.measure, vf = V.agg === 'pct' ? { suffix: ' %', decimals: 1 } : V.format;
    if (!m || m.empty || m.noGeo) return { columns: [], rows: [], total: null };
    switch (m.type) {
      case 'single': return { columns: [txt('Indicateur'), num('Valeur', vf)], rows: [[V.label, m.value], ['Enregistrements', m.count]], total: null };
      case 'gauge': return { columns: [txt('Indicateur'), num('Valeur', vf)], rows: [[V.label, m.value], ...(m.opts.target ? [['Cible', m.opts.target]] : [])], total: null };
      case 'calendar': return { columns: [txt(m.dateLabel), num(V.label, vf)], rows: m.points, total: null };
      case 'scatter': return { columns: [...(m.colHead ? [txt(m.colHead)] : []), num(m.x.label, m.x.format), num(m.y.label, m.y.format)], rows: m.groups.flatMap(g => g.points.map(p => [...(m.colHead ? [g.name] : []), ...p])), total: null };
      case 'boxplot': {
        const q = n => num(n, m.field.format);
        return { columns: [txt(m.rowHeads[0]), ...(m.hasSeries ? [txt('Série')] : []), num('Effectif'), q('Minimum (hors atypiques)'), q('1er quartile'), q('Médiane'), q('3e quartile'), q('Maximum (hors atypiques)'), q('Moyenne')],
          rows: m.cats.flatMap((c, i) => m.boxSeries.filter(s => s.boxes[i]).map(s => [c, ...(m.hasSeries ? [s.name] : []), s.boxes[i].n, ...s.boxes[i].value, s.boxes[i].mean])), total: null };
      }
      case 'histogram': return { columns: [txt(m.field.label), ...m.counts.map(s => num(m.counts.length > 1 ? s.name : 'Nombre'))], rows: m.cats.map((c, i) => [c, ...m.counts.map(s => s.values[i])]), total: null };
      case 'sankey': {
        const L = new Map(m.nodes.map(n => [n.id, n.label]));
        return { columns: [txt('Étape'), txt('De'), txt('Vers'), num(V.label, vf)], rows: m.links.map(l => { const i = Number(l.source.split('\u0001')[0]); return [`${m.steps[i]} → ${m.steps[i + 1]}`, L.get(l.source), L.get(l.target), l.value]; }), total: null };
      }
      case 'map': return { columns: [txt(m.colHead || 'Catégorie'), num('Latitude'), num('Longitude')], rows: m.points.map(p => [m.cats[p[2]], p[0], p[1]]), total: null };
      case 'bigNumberTrend': return { columns: [txt(m.dateLabel), num(V.label, vf)], rows: m.cats.map((c, i) => [c, m.rowTotals[i]]), total: null };
      default: {
        const parts = m.catParts || m.cats.map(c => [c]);
        const totals = ['pie', 'rose', 'funnel', 'treemap', 'sunburst'].includes(m.type) || !m.hasSeries;
        const heads = m.rowHeads.map(txt);
        const blank = Array(Math.max(0, heads.length - 1)).fill('');
        if (totals) return { columns: [...heads, num(V.label, vf)], rows: parts.map((p, i) => [...p, m.rowTotals[i]]), total: ['Total', ...blank, m.grandTotal] };
        return { columns: [...heads, ...m.series.map(s => num(s, vf)), num('Total', vf)], rows: parts.map((p, i) => [...p, ...m.matrix[i], m.rowTotals[i]]), total: ['Total', ...blank, ...m.colTotals, m.grandTotal] };
      }
    }
  }

  const api = { create, blankState, joinRows, tableOf, formatters, fieldFormatters, visOf, VIS, PERIODS, EMPTY, SEP, NUM_TYPES, DATE_TYPES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DNVEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
