/* Data Net Visualizer — frontend.
   Layout model follows the DHIS2 Data Visualizer: Columns (series) × Rows (category) + Filter,
   with a value (count / sum / avg / ...) aggregated in the browser from the submissions of ODK Central,
   IASO or CommCare (the server turns every platform's records into the row shape of ODK's OData feed).
   Extra chart types are modelled on Apache Superset's gallery (big number + trendline, gauge,
   heatmap, treemap, sunburst, funnel, radar, box plot, histogram, scatter, calendar, sankey, rose). */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const { VIS, PERIODS, EMPTY, blankState, joinRows } = DNVEngine; // calculations: engine.js, drawing: charts.js
const TYPE_TAG = { num: ['123', 'num'], date: ['DATE', 'date'], multi: ['MULTI', 'sel'], sel: ['UN', 'sel'], geo: ['GPS', 'geo'], text: ['ABC', ''] };

let state = blankState();
let allFields = [];      // fields of the current form (from the platform, + metadata fields)
let fields = [];         // fields usable for the current table (incl. joined parent fields)
let fieldMap = new Map();
let tables = [];         // OData tables of the form
let tableInfo = new Map(); // table id → { label, variant, level, default } (only for tables the server describes)
let labels = null;       // { languages, defaultLang, fields, choices } from the XForm
let transforms = [];     // field transformations of the form (derived fields + display formats)
let compiled = new Map();      // transform id -> { fn, type, order, multi, refs } | { error }
let displayFormats = new Map(); // labelPath -> number display format
let memoStore = new Map();     // transform id -> WeakMap(row -> value)
let pendingTransforms = null;  // snapshot carried by an opened visualization
let dataStatus = null;         // cache headers of the last load
let loadSeq = 0;
let data = [];           // rows of the current table (with __parent links for repeats)
let visual = null;       // what is drawn now (charts.js handle: chart, map, resize, toCanvas)
let lastModel = null, lastFiltered = [];

// The engine works on this page's variables
const E = DNVEngine.create({
  get state() { return state; }, get data() { return data; }, get allFields() { return allFields; }, get transforms() { return transforms; }, get labels() { return labels; },
  get fields() { return fields; }, set fields(v) { fields = v; }, get fieldMap() { return fieldMap; }, set fieldMap(v) { fieldMap = v; },
  get tables() { return tables; }, set tables(v) { tables = v; }, get tableInfo() { return tableInfo; }, set tableInfo(v) { tableInfo = v; },
  get compiled() { return compiled; }, set compiled(v) { compiled = v; }, get displayFormats() { return displayFormats; }, set displayFormats(v) { displayFormats = v; },
  get memoStore() { return memoStore; }, set memoStore(v) { memoStore = v; },
  get fallbackSystem() { return (currentUser?.platform || 'odk') === 'odk' || !!currentUser?.demo; },
});
const { get, rawLabels, numVal, kindOf, fieldLabel, valueLabel, groupLabel, isVariant, canon, isMain, tableLabel, ancestorsOf,
  buildFields, setFieldsForTable, transformCtx, compileTransforms, dimValues, passesFilters, compareKeys, measureLabel, dateDim } = E;

// ------------------------------------------------------------------ API
// Account of the application: the explorer works on the data source chosen in the side panel (null: signed in
// with a platform account)
let explorerSource = null;
const headersFor = path => ({ 'Content-Type': 'application/json', ...(explorerSource && /^\/api\/(projects|visualizations|cache)\b/.test(path) ? { 'X-Source': explorerSource } : {}) });
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...headersFor(path), ...opts.headers } });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && body.relogin) showLogin(path === '/api/me' ? '' : (body.error || 'Session expirée, reconnectez-vous.'), 'info');
    if (body.mustChange) showPasswordChange();
    const err = new Error(body.error || `Erreur (${res.status})`); err.status = res.status; err.confirm = !!body.confirm; throw err;
  }
  return body;
}

function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => (t.hidden = true), err ? 6000 : 2500);
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ------------------------------------------------------------------ rendering
const visDef = () => VIS.find(v => v.id === state.type) || VIS[0];
function readiness() {
  const v = visDef();
  const hint = v.hint ? `<span>${esc(v.hint)}</span>` : '';
  if (!state.formId) return '<strong>Choisissez un formulaire.</strong>';
  if (!data.length) return '<strong>Aucune donnée pour cette sélection.</strong><span>Vérifiez la période ou le filtre d\'état de revue.</span>';
  if (v.raw && !state.measure.field) return `<strong>Choisissez un champ numérique pour la Valeur.</strong>${hint}`;
  if (!v.raw && !['count', 'pct'].includes(state.measure.agg) && !state.measure.field) return '<strong>Choisissez un champ numérique pour la valeur.</strong>';
  if (v.needs === 'date' && !dateDim()) return `<strong>Ce type a besoin d'un champ date.</strong>${hint}`;
  if (state.type === 'scatter' && kindOf(fieldMap.get(state.rows[0]?.path)) !== 'num') return `<strong>Placez un champ numérique en Lignes (axe X).</strong>${hint}`;
  if (state.type === 'sankey' && state.rows.length + state.columns.length < 2) return `<strong>Placez au moins deux champs.</strong>${hint}`;
  if (!v.noDims && !v.raw && !state.rows.length && !state.columns.length) {
    if (hint) return `<strong>Glissez des champs dans la mise en page.</strong>${hint}`;
    const ex = exampleFields();
    const n = data.length.toLocaleString('fr-FR');
    return `<div class="welcome">
      <strong>Les données sont chargées : ${n} ${isMain(state.table) ? rowUnit() : 'lignes'}. Créez votre premier graphique :</strong>
      <ol>
        <li>Dans le panneau de gauche, cliquez sur un champ${ex.cat ? `, par exemple <em>${esc(fieldLabel(ex.cat))}</em>` : ''}, puis sur <b>Ajouter aux Lignes</b> (ou glissez-le dans <b>Lignes</b>) : vous obtenez ${['count', 'pct'].includes(state.measure.agg) ? `le nombre de ${isMain(state.table) ? rowUnit() : 'lignes'}` : `la valeur « ${esc(measureLabel())} »`} par catégorie.</li>
        ${ex.date && ex.cat ? `<li>Pour suivre l'évolution, placez plutôt <em>${esc(fieldLabel(ex.date))}</em> en <b>Lignes</b> (par ${PERIODS[ex.date.period || 'month'].toLowerCase()}) et <em>${esc(fieldLabel(ex.cat))}</em> en <b>Colonnes</b>.</li>` : '<li>Ajoutez si besoin un 2ᵉ champ en <b>Colonnes</b> pour croiser deux variables.</li>'}
        <li>Choisissez le type de graphique dans la liste en haut de l'écran.</li>
      </ol>
      ${formInfo().hint ? `<p class="welcome-note">${esc(formInfo().hint)}</p>` : ''}
      <div class="welcome-actions">
        ${ex.cat || ex.date ? '<button type="button" id="btnExample">Montrer un exemple</button>' : ''}
        <a class="btn-like" href="aide.html#premiers-pas" target="_blank" rel="noopener">Guide d'utilisation</a>
      </div>
      <div class="welcome-hint">Astuces : <kbd>P</kbd> masque le panneau latéral, <kbd>F</kbd> affiche le graphique en plein écran, <kbd>?</kbd> ouvre l'aide.</div>
    </div>`;
  }
  return null;
}

function render() {
  syncControls();
  renderZones();
  renderFieldList();
  if (visual) { visual.dispose(); visual = null; }
  $('#canvas').innerHTML = '';
  lastModel = null; lastFiltered = [];
  $('#visSub').textContent = subtitle();
  const msg = readiness();
  $('#empty').innerHTML = msg || '';
  $('#empty').hidden = !msg;
  if (msg) return;
  lastFiltered = data.filter(passesFilters);
  try {
    lastModel = E.compute({ detail: true });
    visual = DNVCharts.draw($('#canvas'), lastModel);
  } catch (e) {
    console.error(e);
    $('#canvas').innerHTML = DNVCharts.message(`Impossible d'afficher ce graphique : ${e.message}`);
  }
}

// ------------------------------------------------------------------ first steps, subtitle, fullscreen, side panel
// Fields used by the welcome card and "Montrer un exemple": a categorical field with few values + a date
let exampleMemo = null;
function exampleFields() {
  if (exampleMemo && exampleMemo.data === data && exampleMemo.fields === fields) return exampleMemo.v;
  const own = fields.filter(f => !f.parentTable && !f.derived);
  let cat = null, best = Infinity;
  for (const f of own.filter(x => ['sel', 'text'].includes(kindOf(x)) && !x.system).slice(0, 40)) {
    const n = distinctValues({ path: f.path, values: null }).filter(([v]) => v !== EMPTY).length;
    const score = n >= 2 && n <= 12 ? (kindOf(f) === 'sel' ? 0 : 20) + Math.abs(n - 5) : Infinity;
    if (score < best) { best = score; cat = f; }
  }
  const date = fields.find(f => f.path.endsWith('__system/submissionDate')) || own.find(f => kindOf(f) === 'date') || null;
  exampleMemo = { data, fields, v: { cat, date } };
  return exampleMemo.v;
}
function showExample() {
  const { cat, date } = exampleFields();
  if (!cat && !date) return;
  state.rows = []; state.columns = []; state.filters = [];
  state.measure = defaultMeasure();
  const period = (date && date.period) || 'month', per = PERIODS[period].toLowerCase();
  const rate = state.measure.agg === 'avg'; // rates and indicators are compared, not stacked
  if (date && cat) {
    state.rows = [{ path: date.path, period }]; state.columns = [{ path: cat.path }]; state.type = rate ? 'line' : 'stackedColumn';
    state.title = `${fieldLabel(cat)} par ${per}`;
  } else if (cat) { state.rows = [{ path: cat.path }]; state.type = 'column'; state.title = fieldLabel(cat); }
  else { state.rows = [{ path: date.path, period }]; state.type = rate ? 'line' : 'column'; state.title = `${rowUnit()[0].toUpperCase()}${rowUnit().slice(1)} par ${per}`; }
  render();
  toast('Exemple créé : modifiez librement les champs, le type de graphique ou le titre.');
}

// "Enquête ménage · Soumissions · du 2026-03-01 au 2026-06-30 · Région : Zinder, Maradi"
const subtitle = () => (state.formId ? E.subtitle({
  formName: $('#form').selectedOptions[0]?.textContent.replace(/\s*\(\d[\d\s]*\)$/, '') || state.formId,
  reviewLabel: $('#reviewState').selectedOptions[0]?.textContent || '',
}) : '');

const isFullscreen = () => document.fullscreenElement === $('#canvasWrap') || document.webkitFullscreenElement === $('#canvasWrap') || $('#canvasWrap').classList.contains('pseudo-fs');
function setFsUi(on) {
  $('#canvasWrap').classList.toggle('is-fs', on);
  $('#btnFull').title = on ? 'Quitter le plein écran (Échap)' : 'Plein écran (F)';
  $('.fs-label', $('#btnFull')).textContent = on ? 'Quitter' : 'Plein écran';
  resizeVisual();
}
function setPseudoFs(on) {
  $('#canvasWrap').classList.toggle('pseudo-fs', on);
  document.body.classList.toggle('no-scroll', on);
  setFsUi(on);
}
function toggleFullscreen() {
  const el = $('#canvasWrap');
  if (isFullscreen()) {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.webkitFullscreenElement) document.webkitExitFullscreen();
    else setPseudoFs(false);
    return;
  }
  $('#popover').hidden = true;
  // native fullscreen where available (not on iPhone Safari): otherwise a full-window overlay
  if (el.requestFullscreen && document.fullscreenEnabled) el.requestFullscreen().catch(() => setPseudoFs(true));
  else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  else setPseudoFs(true);
}
for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(ev, () => setFsUi(document.fullscreenElement === $('#canvasWrap') || document.webkitFullscreenElement === $('#canvasWrap')));
}

const UI_KEY = 'dnv.ui';
const uiPrefs = {
  get() { try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch { return {}; } },
  set(p) { try { localStorage.setItem(UI_KEY, JSON.stringify({ ...uiPrefs.get(), ...p })); } catch { /* private mode */ } },
};
function setSidebar(hidden, save = true) {
  document.body.classList.toggle('sidebar-hidden', hidden);
  const b = $('#btnSidebar');
  b.setAttribute('aria-expanded', String(!hidden));
  b.title = hidden ? 'Afficher le panneau latéral (P)' : 'Masquer le panneau latéral (P)';
  if (save) uiPrefs.set({ sidebarHidden: hidden });
  resizeVisual();
}

let resizeTimer = null;
function resizeVisual() {
  // resize now and again after the side panel animation (200 ms)
  const doIt = () => visual && visual.resize();
  requestAnimationFrame(doIt);
  clearTimeout(resizeTimer); resizeTimer = setTimeout(doIt, 240);
}

function bindLayoutTools() {
  $('#btnSidebar').onclick = () => setSidebar(!document.body.classList.contains('sidebar-hidden'));
  $('#btnFull').onclick = toggleFullscreen;
  $('#empty').addEventListener('click', e => { if (e.target.closest('#btnExample')) showExample(); });
  if (window.ResizeObserver) new ResizeObserver(() => visual && visual.resize()).observe($('#canvas'));
  setSidebar(!!uiPrefs.get().sidebarHidden, false);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#canvasWrap').classList.contains('pseudo-fs')) { setPseudoFs(false); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || $('#appRoot').hidden) return;
    const t = e.target;
    if (t.closest('input, textarea, select, [contenteditable], dialog[open]') || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if (k === 'f') { e.preventDefault(); toggleFullscreen(); }
    else if (k === 'p') { e.preventDefault(); setSidebar(!document.body.classList.contains('sidebar-hidden')); }
    else if (e.key === '?') { e.preventDefault(); window.open('aide.html', '_blank', 'noopener'); }
  });
}

// ------------------------------------------------------------------ layout zones & chips
function chipText(d) {
  const f = fieldMap.get(d.path) || { name: d.path };
  let extra = '';
  if (kindOf(f) === 'date') extra = PERIODS[d.period || 'month'];
  if (d.values && d.values.length) extra += (extra ? ', ' : '') + `${d.values.length} sélectionné(s)`;
  return `<span class="cl">${f.parentTable ? '<span class="up" title="Champ parent">↑</span> ' : ''}${esc(fieldLabel(f))}</span>${extra ? ` <small>${esc(extra)}</small>` : ''}`;
}

function renderZones() {
  for (const zone of ['columns', 'rows', 'filters']) {
    const el = $(`.zone[data-zone=${zone}]`);
    el.innerHTML = '';
    state[zone].forEach((d, i) => {
      const f = fieldMap.get(d.path);
      const c = document.createElement('span');
      c.className = 'chip' + (f ? '' : ' missing'); c.draggable = true;
      c.title = f ? `${fieldLabel(f)} (${f.name})` : `Champ introuvable : ${d.path}`;
      c.innerHTML = chipText(d) + '<button class="x" title="Retirer">×</button>';
      c.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', JSON.stringify({ from: zone, index: i })));
      c.querySelector('.x').addEventListener('click', e => { e.stopPropagation(); state[zone].splice(i, 1); render(); });
      c.addEventListener('click', () => openDimPopover(zone, i, c));
      el.appendChild(c);
    });
  }
}

const usedPaths = () => new Set([...state.columns, ...state.rows, ...state.filters].map(d => d.path));

function addDim(zone, path, index) {
  for (const z of ['columns', 'rows', 'filters']) state[z] = state[z].filter(d => d.path !== path);
  const dim = { path };
  if (kindOf(fieldMap.get(path)) === 'date') dim.period = fieldMap.get(path).period || 'month'; // the source may suggest a finer period (temperature logs: by day)
  if (index == null) state[zone].push(dim); else state[zone].splice(index, 0, dim);
  render();
  if (zone === 'filters') setTimeout(() => { const c = $$('.zone[data-zone=filters] .chip')[state.filters.indexOf(dim)]; if (c) openDimPopover('filters', state.filters.indexOf(dim), c); }, 0);
}

function setupZones() {
  $$('.zone').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); z.classList.add('over'); });
    z.addEventListener('dragleave', () => z.classList.remove('over'));
    z.addEventListener('drop', e => {
      e.preventDefault(); z.classList.remove('over');
      const zone = z.dataset.zone;
      try {
        const p = JSON.parse(e.dataTransfer.getData('text/plain'));
        if (p.from) { const [d] = state[p.from].splice(p.index, 1); state[zone].push(d); render(); return; }
        if (p.path) addDim(zone, p.path);
      } catch { /* ignore */ }
    });
  });
}

// distinct values for a field across current data (respecting select-multiple splitting), in form order
function distinctValues(dim) {
  const counts = new Map();
  const probe = { ...dim, values: null };
  for (const r of data) for (const v of dimValues(r, probe)) counts.set(v, (counts.get(v) || 0) + 1);
  const cmp = compareKeys([dim]);
  return [...counts].sort((a, b) => cmp(a[0], b[0]));
}

function openDimPopover(zone, i, anchor) {
  const d = state[zone][i];
  const f = fieldMap.get(d.path) || { name: d.path };
  const pop = $('#popover');
  const vals = distinctValues(d);
  const sel = new Set(d.values || []);
  pop.innerHTML = `
    <h4>${esc(fieldLabel(f))}</h4>
    ${kindOf(f) === 'date' ? `<label>Regrouper par période <select id="pPeriod">${Object.entries(PERIODS).map(([v, l]) => `<option value="${v}" ${v === (d.period || 'month') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>` : ''}
    ${f.selectMultiple ? `<label class="inline"><input type="checkbox" id="pSplit" ${d.split !== false ? 'checked' : ''}> Compter chaque option cochée séparément</label>` : ''}
    <label>${zone === 'filters' ? 'Garder uniquement ces valeurs' : 'Afficher uniquement ces valeurs (aucune = toutes)'}</label>
    <input type="search" id="pSearch" placeholder="Rechercher parmi ${vals.length} valeurs">
    <div class="vals">${vals.slice(0, 500).map(([v, n]) => {
      const lab = valueLabel(d, v);
      return `<label><input type="checkbox" value="${esc(v)}" ${sel.has(v) ? 'checked' : ''}> <span>${esc(lab)}${lab !== v && v !== EMPTY && !rawLabels() ? ` <code>${esc(v)}</code>` : ''}</span><span class="n">${n.toLocaleString('fr-FR')}</span></label>`;
    }).join('')}</div>
    <div class="row"><span><button class="link" id="pAll">Tout</button> · <button class="link" id="pNone">Aucun</button></span>
      <span><button class="ghost" id="pCancel">Annuler</button> <button id="pApply">Appliquer</button></span></div>
    ${kindOf(f) !== 'geo' && fieldMap.has(d.path) ? `<div class="row"><button class="link" id="pFormat">ƒ ${f.derived ? 'Modifier la transformation' : 'Formater / transformer ce champ'}…</button></div>` : ''}`;
  place(pop, anchor);
  if ($('#pFormat', pop)) $('#pFormat', pop).onclick = () => { pop.hidden = true; openFormatter(f.derived ? { def: f.derived } : { field: f }); };
  $('#pSearch', pop).addEventListener('input', e => {
    const q = e.target.value.toLowerCase();
    $$('.vals label', pop).forEach(l => (l.hidden = !l.textContent.toLowerCase().includes(q)));
  });
  $('#pAll', pop).onclick = () => $$('.vals input', pop).forEach(x => !x.closest('label').hidden && (x.checked = true));
  $('#pNone', pop).onclick = () => $$('.vals input', pop).forEach(x => (x.checked = false));
  $('#pCancel', pop).onclick = () => (pop.hidden = true);
  $('#pApply', pop).onclick = () => {
    const checked = $$('.vals input:checked', pop).map(x => x.value);
    d.values = checked.length && checked.length < vals.length ? checked : null;
    if ($('#pPeriod', pop) && $('#pPeriod', pop).value !== (d.period || 'month')) { d.period = $('#pPeriod', pop).value; d.values = null; }
    if ($('#pSplit', pop)) d.split = $('#pSplit', pop).checked;
    pop.hidden = true; render();
  };
}

function openAddPopover(path, anchor) {
  const pop = $('#popover');
  const f = fieldMap.get(path);
  pop.innerHTML = `<h4>${esc(fieldLabel(f))}</h4><div class="addto">
    <button class="ghost" data-z="columns">Ajouter aux Colonnes</button>
    <button class="ghost" data-z="rows">Ajouter aux Lignes</button>
    <button class="ghost" data-z="filters">Ajouter au Filtre</button>
    ${kindOf(f) === 'num' ? '<button class="ghost" data-z="measure">Utiliser comme Valeur</button>' : ''}
    <hr>
    ${f.derived ? '<button class="ghost" data-z="edit">ƒ Modifier la transformation…</button><button class="ghost danger" data-z="delete">Supprimer ce champ</button>'
      : kindOf(f) === 'geo' ? '' : '<button class="ghost" data-z="format">ƒ Formater / transformer…</button>'}</div>`;
  place(pop, anchor);
  $$('[data-z]', pop).forEach(b => (b.onclick = () => {
    pop.hidden = true;
    if (b.dataset.z === 'format') return openFormatter({ field: f });
    if (b.dataset.z === 'edit') return openFormatter({ def: f.derived });
    if (b.dataset.z === 'delete') return deleteTransform(f.derived);
    if (b.dataset.z === 'measure') {
      const agg = visDef().raw || !['count', 'pct'].includes(state.measure.agg) ? state.measure.agg : 'sum';
      state.measure = { agg, field: path }; render();
    } else addDim(b.dataset.z, path);
  }));
}

function place(pop, anchor) {
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
  pop.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
}
document.addEventListener('mousedown', e => {
  const pop = $('#popover');
  if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('.chip, .field-list li')) pop.hidden = true;
  if (!e.target.closest('.menu')) { $('#downloadMenu').hidden = true; $('#userMenu').hidden = true; }
});

// ------------------------------------------------------------------ field list
function groupOf(f) {
  let own;
  if (f.derived) own = 'ƒ Champs transformés';
  else if (f.system) own = f.group || 'Métadonnées de soumission';
  else {
    const segs = f.labelPath.split('/').slice(0, -1);
    // the repeat prefix of the field's own table is not a sub-group
    const pre = f.tablePrefix ? f.tablePrefix.split('/').length : 0;
    const rest = segs.slice(pre);
    own = rest.length ? rest.map((_, i) => groupLabel(segs.slice(0, pre + i + 1).join('/'))).join(' › ') : rowUnit() === 'soumissions' ? 'Champs du formulaire' : 'Champs';
  }
  return f.parentTable ? `↑ ${tableLabel(f.parentTable)} — ${own}` : own;
}

function renderFieldList() {
  const q = $('#fieldSearch').value.toLowerCase();
  const used = usedPaths();
  const ul = $('#fieldList'); ul.innerHTML = '';
  const order = [...new Set(fields.map(groupOf))];
  const sorted = [...fields].sort((a, b) => order.indexOf(groupOf(a)) - order.indexOf(groupOf(b)));
  let lastGroup = null;
  for (const f of sorted) {
    const lab = fieldLabel(f);
    if (q && !(lab + ' ' + f.name + ' ' + f.path).toLowerCase().includes(q)) continue;
    const group = groupOf(f);
    if (group !== lastGroup) {
      const g = document.createElement('li'); g.className = 'group' + (f.parentTable ? ' parent' : ''); g.textContent = group; ul.appendChild(g); lastGroup = group;
    }
    const [tag, cls] = TYPE_TAG[kindOf(f)];
    const li = document.createElement('li');
    li.draggable = true; li.title = `${lab}\n${f.name}${f.parentTable ? ' — champ de « ' + tableLabel(f.parentTable) + ' »' : ''}`;
    if (used.has(f.path)) li.className = 'used';
    if (f.derived) li.classList.add('derived');
    if (f.derived && compiled.get(f.derived.id)?.error) li.title += `\n⚠ ${compiled.get(f.derived.id).error}`;
    const fmtMark = !f.derived && displayFormats.has(f.labelPath) ? '<span class="fmark" title="Format d\'affichage personnalisé">#</span>' : '';
    li.innerHTML = `<span class="ftype ${cls}">${tag}</span><span class="fname">${f.derived ? '<i>ƒ</i> ' : ''}${esc(lab)}</span>${fmtMark}${f.derived?.local ? '<span class="fmark" title="Restauré depuis la visualisation, pas encore enregistré pour le formulaire">●</span>' : ''}`;
    li.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', JSON.stringify({ path: f.path })));
    li.addEventListener('click', () => openAddPopover(f.path, li));
    ul.appendChild(li);
  }
}

// ------------------------------------------------------------------ controls <-> state
function renderVisTypeOptions() {
  const groups = [...new Set(VIS.map(v => v.group))];
  $('#visType').innerHTML = groups.map(g => `<optgroup label="${esc(g)}">${VIS.filter(v => v.group === g).map(v => `<option value="${v.id}">${esc(v.label)}${v.superset ? '  ✦' : ''}</option>`).join('')}</optgroup>`).join('');
}
// XLSForm languages are already readable ("Français (fr)"); CommCare and DHIS2 use codes ("fr", "por", "pt_BR")
function langName(l) {
  if (!/^[a-z]{2,3}([-_][A-Za-z]{2,4})?$/.test(l)) return l;
  try { const n = new Intl.DisplayNames(['fr'], { type: 'language' }).of(l.replace('_', '-')); if (n && n !== l) return `${n[0].toUpperCase()}${n.slice(1)} (${l})`; } catch { /* old browser */ }
  return l;
}
function renderLangOptions() {
  const langs = labels?.languages || [];
  const hasLabels = labels && (Object.keys(labels.fields || {}).length || Object.keys(labels.choices || {}).length);
  const opts = langs.length
    ? langs.map(l => `<option value="${l === labels.defaultLang ? '' : esc(l)}">${esc(langName(l))}</option>`)
    : [`<option value="">${hasLabels ? 'Du formulaire' : 'Lisibles'}</option>`];
  $('#optLang').innerHTML = opts.join('') + '<option value="__raw">Valeurs brutes</option>';
}
function renderTableOptions() {
  // ODK-like forms: "Soumissions" + "Répétition : …"; DHIS2 / mSupply: what the rows are (inscriptions, lines…)
  const unit = rowUnit(), odkLike = unit === 'soumissions';
  const main = `${unit[0].toUpperCase()}${unit.slice(1)} (principale)`;
  $('#table').innerHTML = tables.map(t => `<option value="${esc(t)}">${esc(isVariant(t) ? tableLabel(t) : t === 'Submissions' ? main : (odkLike ? 'Répétition : ' : '↳ ') + tableLabel(t))}</option>`).join('');
  $('#table').value = state.table;
  // what the menu chooses: a table (repeats, program stages) or, for DHIS2 analytics, the org unit level
  $('#tableLabel').textContent = formInfo().tablesLabel || 'Table';
}

function syncControls() {
  const v = visDef();
  $('#visType').value = state.type;
  $('#agg').value = state.measure.agg;
  $('#agg').hidden = !!v.raw;
  $('#measurePrefix').textContent = state.type === 'scatter' ? 'Axe Y :' : 'Champ :';
  $('#measurePrefix').hidden = !v.raw;
  const nums = fields.filter(f => kindOf(f) === 'num');
  $('#measureField').innerHTML = '<option value="">— champ numérique —</option>' + nums.map(f => `<option value="${esc(f.path)}">${f.parentTable ? '↑ ' : ''}${esc(fieldLabel(f))}</option>`).join('');
  $('#measureField').value = state.measure.field || '';
  $('#measureField').hidden = !v.raw && ['count', 'pct'].includes(state.measure.agg);
  const langVal = state.options.lang && state.options.lang !== labels?.defaultLang ? state.options.lang : '';
  $('#optLang').value = langVal;
  if ($('#optLang').value !== langVal) $('#optLang').value = '';
  $('#optValues').checked = state.options.showValues;
  $('#optHideEmpty').checked = state.options.hideEmpty;
  $('#optSort').value = state.options.sort;
  $('#optLimit').value = state.options.limit || '';
  $('#optTargetWrap').hidden = state.type !== 'gauge';
  $('#optTarget').value = state.options.target || '';
  $('#title').value = state.title || '';
  $('#visHint').textContent = v.hint || '';
  $('#visHint').hidden = !v.hint;
  $('#from').value = state.from || ''; $('#to').value = state.to || '';
  $('#reviewState').value = state.reviewState || '';
}

function firstNumeric() { const n = fields.find(f => kindOf(f) === 'num' && !f.parentTable) || fields.find(f => kindOf(f) === 'num'); return n ? n.path : ''; }

function bindControls() {
  renderVisTypeOptions();
  $('#visType').onchange = e => {
    state.type = e.target.value;
    if (visDef().raw && !state.measure.field) state.measure.field = firstNumeric();
    render();
  };
  $('#agg').onchange = e => {
    state.measure.agg = e.target.value;
    if (!['count', 'pct'].includes(state.measure.agg) && !state.measure.field) state.measure.field = firstNumeric();
    render();
  };
  $('#measureField').onchange = e => { state.measure.field = e.target.value; render(); };
  $('#optValues').onchange = e => { state.options.showValues = e.target.checked; render(); };
  $('#optLang').onchange = e => { state.options.lang = e.target.value; renderTableOptions(); render(); };
  $('#optHideEmpty').onchange = e => { state.options.hideEmpty = e.target.checked; render(); };
  $('#optSort').onchange = e => { state.options.sort = e.target.value; render(); };
  $('#optLimit').onchange = e => { state.options.limit = Math.max(0, parseInt(e.target.value) || 0); render(); };
  $('#optTarget').onchange = e => { state.options.target = Math.max(0, parseFloat(e.target.value) || 0); render(); };
  $('#title').oninput = e => { state.title = e.target.value; };
  $('#fieldSearch').oninput = renderFieldList;

  $('#source').onchange = e => Shell.openSource(e.target.value);
  $('#btnPin').onclick = () => Dashboards.pin();
  $('#project').onchange = async e => { state.projectId = e.target.value; state.formId = null; resetLayout(); await loadForms(); };
  $('#form').onchange = async e => { state.formId = e.target.value; state.table = 'Submissions'; resetLayout(); await loadForm(); };
  $('#table').onchange = async e => {
    const same = isVariant(state.table) && isVariant(e.target.value); // another level of the same data: the chart is kept
    state.table = e.target.value;
    if (!same) resetLayout();
    setFieldsForTable();
    if (same) { const gone = d => !fieldMap.has(d.path); for (const z of ['columns', 'rows', 'filters']) state[z] = state[z].filter(d => !gone(d)); }
    await loadData();
  };
  $('#from').onchange = e => { state.from = e.target.value; loadData(); };
  $('#to').onchange = e => { state.to = e.target.value; loadData(); };
  $('#reviewState').onchange = e => { state.reviewState = e.target.value; loadData(); };
  $('#btnRefresh').onclick = e => loadData(e.shiftKey ? 'full' : true);
  $('#btnCalc').onclick = () => (state.formId ? openFormatter({}) : toast('Choisissez d\'abord un formulaire', true));

  $('#btnNew').onclick = () => {
    const keep = { projectId: state.projectId, formId: state.formId, table: state.table, options: { ...blankState().options, lang: state.options.lang } };
    state = { ...blankState(), ...keep, measure: defaultMeasure() }; history.replaceState(null, '', visHash('')); render();
  };
  $('#btnSave').onclick = () => save(false);
  $('#btnSaveAs').onclick = () => save(true);
  $('#btnOpen').onclick = openDialog;
  $('#btnDownload').onclick = () => { $('#downloadMenu [data-dl=raw-geojson]').hidden = !geoField(); $('#downloadMenu').hidden = !$('#downloadMenu').hidden; };
  $$('#downloadMenu [data-dl]').forEach(b => (b.onclick = () => { $('#downloadMenu').hidden = true; download(b.dataset.dl).catch(e => { console.error(e); toast(`Export impossible : ${e.message}`, true); }); }));
  window.addEventListener('resize', resizeVisual);
}

function resetLayout() { state.columns = []; state.rows = []; state.filters = []; state.measure = { agg: 'count', field: '' }; }
// The value a new chart starts with: the number of rows, unless the source says its rows are values to
// average or to sum (DHIS2 analytics: counting indicator values means nothing).
function defaultMeasure() {
  const m = formInfo().measure;
  return m && m.field && fieldMap.has(m.field) ? { agg: m.agg || 'sum', field: m.field } : { agg: 'count', field: '' };
}
const untouched = () => !state.id && !state.rows.length && !state.columns.length && !state.filters.length && state.measure.agg === 'count' && !state.measure.field;

// ------------------------------------------------------------------ loading
async function loadProjects() {
  const list = await api('/api/projects');
  $('#project').innerHTML = list.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  if (!state.projectId || !list.some(p => String(p.id) === String(state.projectId))) state.projectId = list[0] && String(list[0].id);
  $('#project').value = state.projectId;
  await loadForms();
}

// what each form says about itself (DHIS2 / mSupply): name of its rows, meaning of the date filter
let formsList = [];
const formInfo = () => formsList.find(f => f.id === state.formId) || {};
// "1 234 soumissions", "1 234 lots en stock"... (main table)
const rowUnit = () => formInfo().unit || 'soumissions';
function applyFormInfo() {
  const info = formInfo();
  const ui = PLATFORM_UI[currentUser?.platform] || PLATFORM_UI.odk;
  // dates: false = the source has no date (a stock snapshot); a string = what the dates filter
  $('#from').closest('.row2').hidden = info.dates === false;
  if (info.dates === false && (state.from || state.to)) { state.from = state.to = ''; $('#from').value = $('#to').value = ''; }
  $('#fromLabel').textContent = typeof info.dates === 'string' ? info.dates : currentUser?.demo ? 'Soumis du' : ui.from;
}

async function loadForms() {
  if (!state.projectId) return;
  const pid = state.projectId;
  const list = await api(`/api/projects/${encodeURIComponent(pid)}/forms`);
  if (pid !== state.projectId) return; // another project was chosen meanwhile
  formsList = list;
  const option = f => `<option value="${esc(f.id)}">${esc(f.name)}${f.submissions != null ? ` (${f.submissions})` : ''}</option>`;
  // long lists (DHIS2 analytics) come in sections
  const sections = [...new Set(list.map(f => f.group || ''))];
  $('#form').innerHTML = sections.length > 1 || sections[0]
    ? sections.map(g => { const html = list.filter(f => (f.group || '') === g).map(option).join(''); return g ? `<optgroup label="${esc(g)}">${html}</optgroup>` : html; }).join('')
    : list.map(option).join('');
  if (!state.formId || !list.some(f => f.id === state.formId)) state.formId = list[0] && list[0].id;
  $('#form').value = state.formId || '';
  await loadForm();
}

let formSeq = 0;
async function loadForm() {
  const seq = ++formSeq;
  if (!state.formId) { data = []; fields = []; tables = []; labels = null; render(); return; }
  const base = `/api/projects/${encodeURIComponent(state.projectId)}/forms/${encodeURIComponent(state.formId)}`;
  const [tbls, flds, lbl, trs] = await Promise.all([
    api(base + '/tables'), api(base + '/fields'),
    api(base + '/labels').catch(e => { console.warn('Libellés indisponibles :', e.message); return null; }),
    api(base + '/transforms').catch(e => { console.warn('Transformations indisponibles :', e.message); return []; }),
  ]);
  if (seq !== formSeq) return; // another form was chosen meanwhile: its own loading takes over
  E.setTables(tbls);
  allFields = flds; labels = lbl; transforms = trs;
  // transformations carried by an opened visualization but missing from the form's library
  if (pendingTransforms && pendingTransforms.formId === state.formId) {
    for (const t of pendingTransforms.list) if (!transforms.some(x => x.id === t.id)) transforms.push({ ...t, local: true, mine: true });
  }
  pendingTransforms = null;
  compileTransforms();
  if (!tables.includes(state.table)) state.table = ([...tableInfo.values()].find(t => t.default) || {}).id || (tables.includes('Submissions') ? 'Submissions' : tables[0] || 'Submissions');
  applyFormInfo();
  renderLangOptions();
  renderTableOptions();
  setFieldsForTable();
  if (untouched()) state.measure = defaultMeasure();
  await loadData();
}

// ------------------------------------------------------------------ field transformations (formateur)
async function saveTransform(def, { copy = false } = {}) {
  const base = `/api/projects/${encodeURIComponent(state.projectId)}/forms/${encodeURIComponent(state.formId)}/transforms`;
  const body = JSON.stringify({ ...def, local: undefined, mine: undefined, ...(copy ? { id: undefined } : {}) });
  const existing = !copy && transforms.find(t => t.id === def.id && !t.local);
  const saved = existing ? await api(`${base}/${def.id}`, { method: 'PUT', body }) : await api(base, { method: 'POST', body });
  transforms = [...transforms.filter(t => t.id !== def.id && t.id !== saved.id), saved];
  compileTransforms(); setFieldsForTable(); render();
  return saved;
}

async function deleteTransform(def) {
  if (!def) return;
  const users = transforms.filter(t => t.id !== def.id && (t.source?.endsWith('__f/' + def.id) || (t.opts?.expr || '').includes(def.id)));
  if (!confirm(`Supprimer le champ « ${def.name} » ?${users.length ? `\n\nAttention : ${users.length} autre(s) champ(s) transformé(s) l'utilisent.` : ''}`)) return;
  try {
    if (!def.local) await api(`/api/projects/${encodeURIComponent(state.projectId)}/forms/${encodeURIComponent(state.formId)}/transforms/${def.id}`, { method: 'DELETE' });
  } catch (e) { return toast(e.message, true); }
  transforms = transforms.filter(t => t.id !== def.id);
  const gone = p => p.endsWith('__f/' + def.id);
  for (const z of ['columns', 'rows', 'filters']) state[z] = state[z].filter(d => !gone(d.path));
  if (gone(state.measure.field || '')) state.measure = { agg: 'count', field: '' };
  compileTransforms(); setFieldsForTable(); render();
  toast(`Champ « ${def.name} » supprimé`);
}

const FX_DECIMAL_DEFAULT = { number: '', duration: 0, formula: 2 };
// Opens the formatter: { field } to transform a field, { def } to edit a transformation, {} for a calculated field
function openFormatter({ field = null, def = null } = {}) {
  const dlg = $('#fmtDialog');
  const editing = !!def;
  const table = def ? def.table || 'Submissions' : canon(state.table);
  if (def && table !== canon(state.table) && !fieldMap.has('__parent/__f/' + def.id) && !fieldMap.has('__f/' + def.id)) return toast('Ouvrez la table de ce champ pour le modifier.', true);
  const tableFields = buildFields(table);
  const byPath = new Map(tableFields.map(f => [f.path, f]));
  if (def && def.kind === 'display') field = tableFields.find(f => f.labelPath === def.source && !f.parentTable) || tableFields.find(f => f.labelPath === def.source);
  else if (def && def.source) field = byPath.get(def.source) || null;
  const srcKind = field ? kindOf(field) : null;
  const kinds = !field ? ['formula']
    : srcKind === 'num' ? (field.derived ? ['bins', 'recode', 'number', 'formula'] : ['display', 'bins', 'number', 'recode', 'formula'])
    : srcKind === 'date' ? ['datepart', 'duration', 'formula']
    : srcKind === 'sel' || srcKind === 'multi' ? ['recode', 'text', 'formula']
    : ['text', 'number', 'date', 'recode', 'datepart', 'duration', 'formula'];
  const existingDisplay = field && !field.derived ? transforms.find(t => t.kind === 'display' && t.source === field.labelPath) : null;
  const cur = def ? JSON.parse(JSON.stringify(def)) : { id: null, kind: kinds[0], table, source: field?.path || null, name: '', opts: {}, format: {} };
  if (!def && cur.kind === 'display' && existingDisplay) Object.assign(cur, JSON.parse(JSON.stringify(existingDisplay)));
  const L = field ? fieldLabel(field) : '';
  const dateFields = tableFields.filter(f => kindOf(f) === 'date' && f.path !== cur.source);
  const subPath = tableFields.find(f => f.path.endsWith('__system/submissionDate'))?.path;

  dlg.innerHTML = `<form method="dialog" class="fmt-form">
    <header><h3>ƒ Formateur de champ</h3>
      <div class="fx-src">${field ? `Champ source : <b>${esc(L)}</b> <code>${esc(field.name)}</code> · ${esc(TYPE_TAG[srcKind][0])}${field.parentTable ? ' · ↑ ' + esc(tableLabel(field.parentTable)) : ''}` : `Nouveau champ calculé sur la table <b>${esc(tableLabel(table))}</b>`}</div></header>
    <div class="fmt-body">
      <div class="fmt-left">
        <label>Transformation <select id="fxKind">${kinds.map(k => `<option value="${k}">${esc(ODKT.KINDS[k])}</option>`).join('')}</select></label>
        <div id="fxOpts"></div>
        <fieldset id="fxFormatBox"><legend>Format d'affichage du nombre</legend>
          <div class="fx-grid">
            <label>Décimales <select id="fxDec"><option value="">auto</option>${[0, 1, 2, 3, 4].map(n => `<option value="${n}">${n}</option>`).join('')}</select></label>
            <label>Échelle <select id="fxScale"><option value="1">aucune</option><option value="1000">milliers (k)</option><option value="1000000">millions (M)</option><option value="auto">automatique</option></select></label>
            <label>Préfixe <input id="fxPrefix" placeholder="ex. $"></label>
            <label>Suffixe / unité <input id="fxSuffix" placeholder="ex. FCFA, kg, ans"></label>
          </div>
          <label class="inline"><input type="checkbox" id="fxPct"> Pourcentage (× 100, ajoute %)</label>
          <label class="inline"><input type="checkbox" id="fxThousands" checked> Séparateur de milliers</label>
        </fieldset>
        <label id="fxNameWrap">Nom du nouveau champ <input id="fxName" maxlength="120" placeholder="ex. Âge (classes)"></label>
      </div>
      <div class="fmt-right">
        <h4>Aperçu sur les données chargées</h4>
        <div id="fxStats" class="fx-stats"></div>
        <div class="fx-table-wrap"><table id="fxPreview" class="fx-table"></table></div>
        <div id="fxDist" class="fx-dist"></div>
        <p id="fxError" class="fx-error" hidden></p>
      </div>
    </div>
    <footer>
      ${editing && cur.kind !== 'display' ? '<button type="button" id="fxDelete" class="ghost danger">Supprimer</button>' : ''}
      ${editing && cur.kind === 'display' ? '<button type="button" id="fxReset" class="ghost danger">Revenir au format par défaut</button>' : ''}
      ${cur.kind === 'display' || !editing ? '' : `<span class="fx-owner">${def.local ? 'Restauré depuis la visualisation' : def.mine ? '' : 'Créé par ' + esc(def.ownerName || def.owner || '')}</span>`}
      <span class="grow"></span>
      <button value="cancel" class="ghost">Annuler</button>
      <button type="button" id="fxSave">${editing ? 'Enregistrer' : 'Créer le champ'}</button>
    </footer></form>`;
  $('#fxKind', dlg).value = cur.kind;
  $('#fxKind', dlg).disabled = editing;

  // ---- per-kind option panels
  const o = () => cur.opts || (cur.opts = {});
  const distinct = () => (field ? distinctValues({ path: field.path, values: null }) : []);
  const panels = {
    display: () => `<p class="fx-help">Change seulement l'affichage des valeurs de ce champ (graphiques, tableaux, info-bulles). Les données ne sont pas modifiées.</p>`,
    number: () => `<p class="fx-help">Convertit des valeurs (texte ou nombre) en nombre : « 1 234,5 », « 12 % », « 3000 FCFA »…</p>
      <div class="fx-grid">
        <label>Séparateur décimal <select data-o="decimalComma"><option value="auto">automatique</option><option value="yes">virgule (1 234,5)</option><option value="no">point (1,234.5)</option></select></label>
        <label>Arrondir à <select data-o="round"><option value="">ne pas arrondir</option>${[0, 1, 2, 3].map(n => `<option value="${n}">${n} décimale(s)</option>`).join('')}</select></label>
        <label>Multiplier par <input data-o="multiply" placeholder="1"></label>
        <label>Ajouter <input data-o="add" placeholder="0"></label>
      </div>
      <label class="inline"><input type="checkbox" data-o="emptyAsZero"> Valeurs vides = 0</label>`,
    bins: () => `<p class="fx-help">Range les nombres dans des classes, qui deviennent des catégories ordonnées.</p>
      <label>Méthode <select data-o="mode"><option value="breaks">Bornes personnalisées</option><option value="width">Classes de même largeur</option></select></label>
      <div data-show="breaks"><label>Bornes (séparées par des virgules) <input data-o="breaks" placeholder="5, 15, 50"></label>
        <p class="fx-help">« 5, 15, 50 » donne : &lt; 5 · 5 – 14 · 15 – 49 · 50 et +</p></div>
      <div data-show="width" class="fx-grid"><label>Largeur <input data-o="width" placeholder="10"></label><label>Début <input data-o="start" placeholder="0"></label><label>Nombre de classes <input data-o="count" placeholder="10"></label></div>
      <label>Libellés personnalisés (facultatif, séparés par |) <input data-o="labels" placeholder="Enfant | Adolescent | Adulte | Senior"></label>
      <label class="inline"><input type="checkbox" data-o="integer"> Valeurs entières (classes « 5 – 14 » au lieu de « 5 – &lt; 15 »)</label>`,
    recode: () => {
      const vals = distinct().slice(0, 300);
      const groups = [...new Set(Object.values(o().map || {}))];
      return `<p class="fx-help">Donnez un nom de groupe aux valeurs à regrouper (même nom = même groupe). L'ordre des groupes suit leur première apparition.</p>
        <div class="fx-row"><button type="button" class="link" id="fxUseLabels">Remplir avec les libellés</button> · <button type="button" class="link" id="fxClearMap">Tout vider</button></div>
        <div class="fx-map">${vals.map(([v, n]) => v === EMPTY ? '' : `<label class="fx-map-row"><span class="fx-map-v" title="${esc(v)}">${esc(valueLabel({ path: field.path }, v))}${valueLabel({ path: field.path }, v) !== v ? ` <code>${esc(v)}</code>` : ''}</span><span class="n">${n.toLocaleString('fr-FR')}</span><input data-map="${esc(v)}" list="fxGroups" placeholder="groupe…" value="${esc((o().map || {})[v] || '')}"></label>`).join('')}</div>
        <datalist id="fxGroups">${groups.map(g => `<option value="${esc(g)}">`).join('')}</datalist>
        <div class="fx-grid"><label>Valeurs non regroupées <select data-o="others"><option value="keep">gardées telles quelles</option><option value="other">regroupées dans « Autre »</option><option value="empty">ignorées (vides)</option></select></label>
        <label data-show-o="others=other">Nom du groupe « autre » <input data-o="otherLabel" placeholder="Autre"></label></div>`;
    },
    text: () => `<p class="fx-help">Nettoie un texte libre : utile pour regrouper « NIAMEY », « niamey » et « Niamey ».</p>
      <div class="fx-grid">
        <label>Casse <select data-o="case"><option value="none">inchangée</option><option value="title">Première Lettre De Chaque Mot</option><option value="sentence">Première lettre de la phrase</option><option value="upper">MAJUSCULES</option><option value="lower">minuscules</option></select></label>
        <label>Garder les N premiers caractères <input data-o="first" type="number" min="0" placeholder="tous"></label>
      </div>
      <label class="inline"><input type="checkbox" data-o="trim" checked> Supprimer les espaces au début et à la fin</label>
      <label class="inline"><input type="checkbox" data-o="collapse" checked> Remplacer les espaces multiples par un seul</label>
      <label class="inline"><input type="checkbox" data-o="accents"> Supprimer les accents (é → e)</label>
      <div class="fx-grid"><label>Remplacer <input data-r="0.find" placeholder="texte ou motif"></label><label>par <input data-r="0.by" placeholder="(rien)"></label></div>
      <label class="inline"><input type="checkbox" data-r="0.regex"> Le motif est une expression régulière</label>
      <label>Extraire (expression régulière, 1ᵉʳ groupe) <input data-o="extract" placeholder="ex. (\\d+)"></label>
      <label class="inline"><input type="checkbox" data-o="asCategory" checked> Traiter le résultat comme une catégorie</label>`,
    date: () => `<p class="fx-help">Transforme un texte en date, utilisable ensuite par jour, semaine, mois…</p>
      <label>Format du texte <select data-o="format"><option value="auto">détection automatique</option><option value="DD/MM/YYYY">JJ/MM/AAAA (25/12/2025)</option><option value="MM/DD/YYYY">MM/JJ/AAAA (12/25/2025)</option><option value="YYYY-MM-DD">AAAA-MM-JJ (2025-12-25)</option><option value="unix">horodatage Unix (secondes)</option><option value="unixms">horodatage Unix (millisecondes)</option><option value="excel">nombre de jours Excel</option></select></label>
      <label class="inline"><input type="checkbox" data-o="keepTime"> Garder l'heure</label>`,
    datepart: () => `<label>Partie à extraire <select data-o="part">${Object.entries(ODKT.DATE_PARTS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
      <p class="fx-help">Les jours, mois et trimestres sont classés dans l'ordre du calendrier.</p>`,
    duration: () => `<p class="fx-help">Calcule un âge à partir d'une date de naissance, ou une durée (par ex. la durée de l'entretien entre « start » et « end »).</p>
      <div class="fx-grid">
        <label>Jusqu'à <select data-o="toChoice"><option value="today">aujourd'hui</option>${dateFields.map(f => `<option value="${esc(f.path)}">${f.parentTable ? '↑ ' : ''}${esc(fieldLabel(f))}</option>`).join('')}</select></label>
        <label>Unité <select data-o="unit">${Object.entries(ODKT.UNITS).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
        <label>Décimales <select data-o="decimals">${[0, 1, 2].map(n => `<option value="${n}">${n}${n ? '' : ' (valeur entière)'}</option>`).join('')}</select></label>
      </div>
      <label class="inline"><input type="checkbox" data-o="abs"> Valeur absolue (ignorer le sens)</label>`,
    formula: () => `<p class="fx-help">Écrivez un calcul avec les champs entre <code>\${nom}</code>, comme dans un XLSForm. Exemples :<br>
      <code>\${monthly_income} / \${hh_size}</code> · <code>if(\${head_sex} = "female", 1, 0)</code> · <code>selected(\${illnesses}, "malaria")</code> · <code>round(\${head_age} / 10) * 10</code></p>
      <textarea data-o="expr" rows="4" spellcheck="false" placeholder="\${champ_a} + \${champ_b}"></textarea>
      <div class="fx-grid">
        <label>Insérer un champ <select id="fxInsField"><option value="">—</option>${tableFields.filter(f => kindOf(f) !== 'geo' && f.path !== '__f/' + cur.id).map(f => `<option value="${esc(f.derived || f.parentTable || !/^[\w.-]+$/.test(f.name) || tableFields.filter(x => x.name === f.name).length > 1 ? '{' + f.path + '}' : '${' + f.name + '}')}">${f.parentTable ? '↑ ' : ''}${f.derived ? 'ƒ ' : ''}${esc(fieldLabel(f))}</option>`).join('')}</select></label>
        <label>Insérer une fonction <select id="fxInsFn"><option value="">—</option>${ODKT.FUNCTIONS.map(fn => `<option>${fn}</option>`).join('')}</select></label>
        <label>Type du résultat <select data-o="output"><option value="number">nombre</option><option value="category">catégorie</option><option value="text">texte</option><option value="date">date</option></select></label>
      </div>
      <p class="fx-help">Opérateurs : + − * / % ^ · comparaisons = != &lt; &gt; &lt;= &gt;= · and, or, not · &amp; concatène du texte. Une valeur vide rend le résultat vide (sauf coalesce, if, concat…).</p>`,
  };

  const fillPanel = () => {
    cur.kind = $('#fxKind', dlg).value;
    $('#fxOpts', dlg).innerHTML = panels[cur.kind]();
    const numericOut = ['display', 'number', 'duration'].includes(cur.kind) || (cur.kind === 'formula' && (o().output || 'number') === 'number');
    $('#fxFormatBox', dlg).hidden = !numericOut;
    $('#fxNameWrap', dlg).hidden = cur.kind === 'display';
    // defaults
    if (cur.kind === 'bins') { o().mode ||= 'breaks'; if (o().integer == null) o().integer = field?.type === 'int'; }
    if (cur.kind === 'recode') o().others ||= 'keep';
    if (cur.kind === 'text') { for (const k of ['trim', 'collapse', 'asCategory']) if (o()[k] == null) o()[k] = true; o().case ||= 'none'; }
    if (cur.kind === 'datepart') o().part ||= 'month';
    if (cur.kind === 'duration') { o().unit ||= 'years'; if (o().decimals == null) o().decimals = 0; if (!o().toChoice) o().toChoice = o().to === 'today' ? 'today' : o().toField || subPath || 'today'; }
    if (cur.kind === 'formula') o().output ||= 'number';
    if (cur.kind === 'number') o().decimalComma ||= 'auto';
    // controls <- cur.opts
    $$('[data-o]', dlg).forEach(el => {
      const v = o()[el.dataset.o];
      if (el.type === 'checkbox') el.checked = !!v; else if (v != null) el.value = v;
    });
    $$('[data-r]', dlg).forEach(el => {
      const [i, k] = el.dataset.r.split('.'); const r = (o().replace || [])[i] || {};
      if (el.type === 'checkbox') el.checked = !!r[k]; else el.value = r[k] ?? '';
    });
    showHide();
    if (cur.kind === 'recode') {
      $('#fxUseLabels', dlg).onclick = () => { $$('[data-map]', dlg).forEach(i => { if (!i.value) i.value = valueLabel({ path: field.path }, i.dataset.map); }); readUI(); preview(); };
      $('#fxClearMap', dlg).onclick = () => { $$('[data-map]', dlg).forEach(i => (i.value = '')); readUI(); preview(); };
    }
    if (cur.kind === 'formula') {
      const ta = $('textarea[data-o=expr]', dlg);
      const insert = t => { const p = ta.selectionStart ?? ta.value.length; ta.value = ta.value.slice(0, p) + t + ta.value.slice(ta.selectionEnd ?? p); ta.focus(); ta.selectionStart = ta.selectionEnd = p + t.length; readUI(); preview(); };
      $('#fxInsField', dlg).onchange = e => { if (e.target.value) insert(e.target.value); e.target.value = ''; };
      $('#fxInsFn', dlg).onchange = e => { if (e.target.value) insert(e.target.value + '()'); e.target.value = ''; };
    }
    if (!cur.name || cur._autoName) { cur.name = defaultName(); cur._autoName = true; }
    $('#fxName', dlg).value = cur.name;
  };
  const showHide = () => {
    $$('[data-show]', dlg).forEach(el => (el.hidden = (o().mode || 'breaks') !== el.dataset.show));
    $$('[data-show-o]', dlg).forEach(el => { const [k, v] = el.dataset.showO.split('='); el.hidden = o()[k] !== v; });
    const numericOut = ['display', 'number', 'duration'].includes(cur.kind) || (cur.kind === 'formula' && (o().output || 'number') === 'number');
    $('#fxFormatBox', dlg).hidden = !numericOut;
  };
  const defaultName = () => {
    const unitL = ODKT.UNITS[o().unit || 'years'];
    switch (cur.kind) {
      case 'number': return `${L} (nombre)`;
      case 'bins': return `${L} (classes)`;
      case 'recode': return `${L} (regroupé)`;
      case 'text': return `${L} (texte nettoyé)`;
      case 'date': return `${L} (date)`;
      case 'datepart': return `${L} — ${(ODKT.DATE_PARTS[o().part || 'month'].label).replace(/\s*\(.*\)/, '').toLowerCase()}`;
      case 'duration': return /naiss|birth|dob|ddn/i.test(field?.name + L) ? 'Âge (années)' : `Durée en ${unitL} (${L})`;
      case 'formula': return 'Champ calculé';
      default: return L;
    }
  };
  // UI -> cur
  const readUI = () => {
    $$('[data-o]', dlg).forEach(el => { o()[el.dataset.o] = el.type === 'checkbox' ? el.checked : el.value; });
    if (cur.kind === 'text') {
      const r = {}; $$('[data-r]', dlg).forEach(el => { const k = el.dataset.r.split('.')[1]; r[k] = el.type === 'checkbox' ? el.checked : el.value; });
      o().replace = r.find ? [r] : [];
    }
    if (cur.kind === 'recode') {
      const map = {}, order = [];
      $$('[data-map]', dlg).forEach(i => { const g = i.value.trim(); if (g) { map[i.dataset.map] = g; if (!order.includes(g)) order.push(g); } });
      o().map = map; o().order = order;
      $('#fxGroups', dlg).innerHTML = order.map(g => `<option value="${esc(g)}">`).join('');
    }
    if (cur.kind === 'duration') { o().to = o().toChoice === 'today' ? 'today' : 'field'; o().toField = o().toChoice === 'today' ? null : o().toChoice; }
    if (cur.kind === 'bins' && o().integer === false && field?.type !== 'int') { /* keep */ }
    cur.format = { decimals: $('#fxDec', dlg).value, scale: $('#fxScale', dlg).value === 'auto' ? 'auto' : Number($('#fxScale', dlg).value), prefix: $('#fxPrefix', dlg).value, suffix: $('#fxSuffix', dlg).value, percent: $('#fxPct', dlg).checked, thousands: $('#fxThousands', dlg).checked };
    const nm = $('#fxName', dlg).value.trim();
    if (nm !== cur.name) { cur.name = nm; cur._autoName = false; }
    if (cur._autoName) { cur.name = defaultName(); $('#fxName', dlg).value = cur.name; }
    showHide();
  };
  // format controls <- cur.format
  const F = cur.format || {};
  $('#fxDec', dlg).value = F.decimals ?? (FX_DECIMAL_DEFAULT[cur.kind] ?? '');
  $('#fxScale', dlg).value = F.scale === 'auto' ? 'auto' : String(F.scale || 1);
  $('#fxPrefix', dlg).value = F.prefix || ''; $('#fxSuffix', dlg).value = F.suffix || (cur.kind === 'duration' && !def ? '' : '');
  $('#fxPct', dlg).checked = !!F.percent; $('#fxThousands', dlg).checked = F.thousands !== false;
  if (def) cur._autoName = false;

  // ---- live preview
  let timer = null;
  const preview = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const err = $('#fxError', dlg); err.hidden = true;
      let c = null;
      try {
        if (cur.kind === 'display') c = { type: 'decimal', fn: r => numVal(field.path)(r) };
        else {
          if (cur.kind === 'formula' && !String(o().expr || '').trim()) throw new Error('Écrivez une formule.');
          if (cur.kind === 'bins' && (o().mode || 'breaks') === 'breaks' && !String(o().breaks || '').trim()) throw new Error('Indiquez au moins une borne, par ex. « 5, 15, 50 ».');
          c = ODKT.compile({ ...cur, id: cur.id || '__preview' }, transformCtx({ ...cur, table }));
        }
      } catch (e) { err.hidden = false; err.textContent = '⚠ ' + e.message; $('#fxPreview', dlg).innerHTML = ''; $('#fxStats', dlg).textContent = ''; $('#fxDist', dlg).innerHTML = ''; return; }
      // rows of the current table, seen from the transformation's table
      const prefix = '__parent/'.repeat(Math.max(0, ancestorsOf(state.table).length - ancestorsOf(table).length));
      const rowsOf = prefix ? data.map(r => prefix.split('/').filter(Boolean).reduce(o2 => o2 && o2.__parent, r)).filter(Boolean) : data;
      const uniq = [...new Set(rowsOf)].slice(0, 20000);
      const srcVal = r => (cur.source ? get(r, cur.source) : null);
      const fmtOut = v => {
        if (v == null || v === '' || (Array.isArray(v) && !v.length)) return '<span class="muted">(vide)</span>';
        if (Array.isArray(v)) return esc(v.join(', '));
        if (['int', 'decimal'].includes(c.type)) return esc(ODKT.formatNumber(v, cur.format || {}));
        return esc(String(v));
      };
      let ok = 0, emptySrc = 0, failed = 0, min = Infinity, max = -Infinity, sum = 0, cnt = 0;
      const dist = new Map(), samples = [], seen = new Set();
      for (const r of uniq) {
        let v; try { v = c.fn(r); } catch { v = null; }
        const s0 = srcVal(r);
        const empty = v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'number' && isNaN(v));
        if (cur.source && (s0 == null || s0 === '')) emptySrc++;
        else if (empty) failed++; else ok++;
        if (!empty) {
          if (typeof v === 'number') { min = Math.min(min, v); max = Math.max(max, v); sum += v; cnt++; }
          else for (const x of Array.isArray(v) ? v : [v]) dist.set(String(x), (dist.get(String(x)) || 0) + 1);
        }
        const k = JSON.stringify(s0) + '|' + JSON.stringify(v);
        if (samples.length < 12 && !seen.has(k) && (s0 != null || !cur.source)) { seen.add(k); samples.push([s0, v, r]); }
      }
      const N = uniq.length;
      $('#fxStats', dlg).innerHTML = `<b>${N.toLocaleString('fr-FR')}</b> lignes · <span class="okc">${ok.toLocaleString('fr-FR')} transformées</span>${cur.source ? ` · ${emptySrc.toLocaleString('fr-FR')} vides` : ''}${failed ? ` · <span class="bad">${failed.toLocaleString('fr-FR')} non reconnues</span>` : ''}`
        + (cnt ? `<br>min ${esc(ODKT.formatNumber(min, cur.format || {}))} · moyenne ${esc(ODKT.formatNumber(sum / cnt, cur.format || {}))} · max ${esc(ODKT.formatNumber(max, cur.format || {}))}` : '');
      const srcCell = s0 => (s0 == null || s0 === '' ? '<span class="muted">(vide)</span>' : field && ['sel', 'multi'].includes(srcKind) ? esc(String(s0).split(/\s+/).map(x => valueLabel({ path: field.path, split: false }, x)).join(', ')) + ` <code>${esc(s0)}</code>` : esc(typeof s0 === 'object' ? JSON.stringify(s0) : s0));
      const refsHead = cur.kind === 'formula' ? 'Champs utilisés' : `Valeur d'origine`;
      const refCell = r => cur.kind === 'formula' ? esc((c.refs || []).map(p => `${(tableFields.find(f => f.path === p)?.name) || p} = ${get(r, p) ?? '∅'}`).join(' · ')) : srcCell(get(r, cur.source));
      $('#fxPreview', dlg).innerHTML = `<thead><tr><th>${refsHead}</th><th></th><th>Résultat</th></tr></thead><tbody>` +
        samples.map(([, v, r]) => `<tr><td>${refCell(r)}</td><td class="arrow">→</td><td>${fmtOut(v)}</td></tr>`).join('') + '</tbody>';
      const top = [...dist].sort((a, b) => {
        if (c.order) { const ia = c.order.indexOf(a[0]), ib = c.order.indexOf(b[0]); if (ia >= 0 || ib >= 0) return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); }
        return b[1] - a[1];
      }).slice(0, 14);
      $('#fxDist', dlg).innerHTML = top.length ? `<div class="fx-dist-h">${dist.size.toLocaleString('fr-FR')} valeur(s) distincte(s)${dist.size > 14 ? ' · les 14 premières' : ''}</div>` + top.map(([k, n]) => `<span class="fx-chip">${esc(k)} <b>${n.toLocaleString('fr-FR')}</b></span>`).join('') : '';
    }, 120);
  };

  fillPanel();
  readUI();
  dlg.oninput = e => { if (e.target.id === 'fxKind') return; readUI(); preview(); };
  dlg.onchange = e => { if (e.target.id === 'fxKind') { cur.opts = {}; cur._autoName = true; fillPanel(); readUI(); } else readUI(); preview(); };
  $('#fxSave', dlg).onclick = async () => {
    readUI();
    if (!$('#fxError', dlg).hidden) return toast('Corrigez d\'abord la transformation.', true);
    const out = { id: cur.id || undefined, kind: cur.kind, table, source: cur.source, name: cur.name || defaultName(), opts: cur.opts, format: cur.format };
    if (cur.kind === 'display') { out.source = field.labelPath; out.name = `Format : ${L}`; out.id = existingDisplay?.id || cur.id || undefined; }
    if (out.kind === 'duration') delete out.opts.toChoice;
    try {
      const copy = editing && def && !def.mine && !def.local;
      if (copy && !confirm(`Ce champ a été créé par ${def.ownerName || def.owner}. Enregistrer vos changements dans une copie ?`)) return;
      const saved = await saveTransform(out.kind === 'display' && existingDisplay && !existingDisplay.mine ? { ...out, id: undefined } : out, { copy });
      dlg.close();
      toast(out.kind === 'display' ? `Format d'affichage appliqué à « ${L} »` : `Champ « ${saved.name} » ${editing && !copy ? 'mis à jour' : 'créé'} — il est dans « ƒ Champs transformés »`);
    } catch (e) { toast(e.message, true); }
  };
  if ($('#fxDelete', dlg)) $('#fxDelete', dlg).onclick = () => { dlg.close(); deleteTransform(def); };
  if ($('#fxReset', dlg)) $('#fxReset', dlg).onclick = async () => {
    try { await api(`/api/projects/${encodeURIComponent(state.projectId)}/forms/${encodeURIComponent(state.formId)}/transforms/${def.id}`, { method: 'DELETE' }); }
    catch (e) { return toast(e.message, true); }
    transforms = transforms.filter(t => t.id !== def.id); compileTransforms(); setFieldsForTable(); render(); dlg.close();
  };
  dlg.showModal();
  preview();
}

async function fetchTable(table, { refresh = '', wait = false } = {}) {
  const p = new URLSearchParams({ table });
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  if (state.reviewState) p.set('reviewState', state.reviewState);
  if (refresh) p.set('refresh', refresh);
  if (wait) p.set('wait', '1');
  const url = `/api/projects/${encodeURIComponent(state.projectId)}/forms/${encodeURIComponent(state.formId)}/data?${p}`;
  const res = await fetch(url, { headers: headersFor(url) });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 && body.relogin) showLogin(body.error || 'Session expirée, reconnectez-vous.', 'info');
    const err = new Error(body.error || `Erreur (${res.status})`); err.status = res.status; throw err;
  }
  const body = await res.json();
  const h = k => res.headers.get(k);
  return { table, rows: body.rows, filtered: body.filtered, note: h('X-Note') ? decodeURIComponent(h('X-Note')) : '', limited: h('X-Limited') === '1', state: h('X-Cache') || 'hit', checkedAt: Number(h('X-Checked-At')) || Date.now(), dataAt: Number(h('X-Data-At')) || Date.now(), refreshing: h('X-Refreshing') === '1', key: h('X-Cache-Key') };
}

// Loads the current table and, for a repeat, its parent tables; each row gets row.__parent = its parent row.
// Rows whose parent is missing (e.g. outside the date filter) are dropped.
// Data may come straight from the server cache; if it was stale, the server refreshes it in the background
// and a second, silent request picks up the new version.
async function loadData(refresh = false, { wait = false, silent = false } = {}) {
  if (!state.formId) return;
  const seq = ++loadSeq;
  if (!silent) { $('#rowCount').textContent = refresh === 'full' ? 'Rechargement complet…' : refresh ? 'Actualisation…' : 'Chargement…'; }
  else $('#cacheState').className = 'cache-state busy';
  try {
    const chain = [...ancestorsOf(state.table), state.table];
    const results = await Promise.all(chain.map(t => fetchTable(t, { refresh: refresh === 'full' ? 'full' : refresh ? '1' : '', wait })));
    if (seq !== loadSeq) return; // a newer request superseded this one
    const unchanged = silent && dataStatus && results.every((r, i) => dataStatus.results[i] && r.key === dataStatus.results[i].key && r.dataAt === dataStatus.results[i].dataAt);
    dataStatus = { results, at: Date.now() };
    if (!unchanged) {
      data = joinRows(results);
      memoStore = new Map(); // derived values are memoized per row object
    }
    renderStatus();
    if (!unchanged) render();
    const note = [...new Set(results.map(r => r.note).filter(Boolean))].join(' ');
    if (note && !silent && !refresh) toast(note, true);
    if (!silent && results.some(r => r.refreshing || r.state === 'stale')) loadData(false, { wait: true, silent: true });
    if (refresh) {
      const r = results[results.length - 1];
      toast(r.state === 'refreshed' ? 'Données à jour' : 'Données chargées');
    }
  } catch (e) {
    if (seq !== loadSeq) return;
    if (!silent) { data = []; $('#rowCount').textContent = 'Échec du chargement'; render(); }
    if (e.status !== 401) toast(e.message, true);
  }
}

const hhmm = t => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
function renderStatus() {
  if (!dataStatus) return;
  const rs = dataStatus.results;
  const unit = isMain(state.table) ? rowUnit() : `lignes « ${tableLabel(state.table)} »`;
  const checked = Math.min(...rs.map(r => r.checkedAt)), changed = Math.max(...rs.map(r => r.dataAt));
  const st = rs.some(r => r.refreshing || r.state === 'stale') ? 'busy' : rs.some(r => r.state === 'hit') ? 'cached' : 'fresh';
  // what the source could not deliver (e.g. indicators DHIS2 failed to compute)
  const note = [...new Set(rs.map(r => r.note).filter(Boolean))].join(' ');
  $('#rowCount').innerHTML = `${data.length.toLocaleString('fr-FR')} ${esc(unit)}${note ? ` <span class="data-note" title="${esc(note)}">⚠ incomplet</span>` : ''}${rs.some(r => r.limited) ? ' <span class="data-note" title="Votre compte est limité à une partie des données de ce formulaire.">accès partiel</span>' : ''}`;
  const label = { busy: 'mise à jour…', cached: 'cache', fresh: 'à jour' }[st];
  $('#cacheState').className = `cache-state ${st}`;
  $('#cacheState').textContent = `${label} · ${hhmm(checked)}`;
  $('#cacheState').title = `Vérifié auprès de ${platformName()} à ${new Date(checked).toLocaleTimeString('fr-FR')}\nDonnées modifiées pour la dernière fois : ${new Date(changed).toLocaleString('fr-FR')}\n${st === 'cached' ? 'Servi depuis le cache du serveur.' : st === 'busy' ? 'Servi depuis le cache ; une mise à jour est en cours en arrière-plan.' : ''}\nCliquez sur « actualiser » pour ne charger que les nouveautés (Maj+clic : tout recharger).`;
}

// ------------------------------------------------------------------ cache panel
async function openCachePanel() {
  const dlg = $('#cacheDialog');
  const draw = async () => {
    let info;
    try { info = await api('/api/cache'); } catch (e) { return toast(e.message, true); }
    const mb = b => (b / 1048576).toLocaleString('fr-FR', { maximumFractionDigits: b < 10485760 ? 1 : 0 }) + ' Mo';
    const kb = b => b < 1048576 ? Math.max(1, Math.round(b / 1024)).toLocaleString('fr-FR') + ' ko' : mb(b);
    const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `il y a ${s} s` : s < 3600 ? `il y a ${Math.round(s / 60)} min` : s < 86400 ? `il y a ${Math.round(s / 3600)} h` : new Date(t).toLocaleDateString('fr-FR'); };
    const filt = p => [p.from && `du ${p.from}`, p.to && `au ${p.to}`, p.reviewState && $(`#reviewState option[value="${p.reviewState}"]`)?.textContent].filter(Boolean).join(', ') || 'toutes';
    const lastOp = l => !l ? '' : l.kind === 'full' ? `Complet · ${(l.rows || 0).toLocaleString('fr-FR')} lignes · ${(l.ms / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} s${l.reason ? ` <span class="muted">(${esc(l.reason)})</span>` : ''}`
      : l.kind === 'delta' ? `Incrémental · +${l.added} nouvelle(s), ${l.updated} modifiée(s) · ${l.ms} ms` : `Vérifié, aucun changement · ${l.ms} ms`;
    const t = info.totals, set = info.settings;
    dlg.innerHTML = `<form method="dialog" class="cache-form">
      <header><h3>Cache des données</h3>
        <p class="fx-help">Les téléchargements depuis ${esc(set.platform || platformName())} sont gardés ${t.persist ? 'en mémoire et sur le disque du serveur (compressés)' : 'en mémoire'}${set.perUser ? ' et réservés à votre compte : cette plateforme limite les soumissions visibles selon chaque utilisateur.' : ' et partagés entre les utilisateurs du même serveur, après vérification des droits de chacun.'}
        Les données de moins de <b>${set.freshMinutes} min</b> sont servies directement ; au-delà, elles s'affichent tout de suite puis se mettent à jour en arrière-plan.
        Une mise à jour ne télécharge que les soumissions nouvelles ou modifiées${set.incremental ? '' : ' <span class="bad">(non disponible sur ce serveur : ODK Central antérieur à 1.3)</span>'} ; un rechargement complet a lieu au moins toutes les ${set.fullRefreshHours} h.</p></header>
      <div class="cache-table-wrap"><table class="cache-table"><thead><tr><th>Formulaire</th><th>Table · filtre</th><th class="r">Lignes</th><th class="r">Taille</th><th>Données</th><th>Dernière opération</th><th class="r">Accès</th><th></th></tr></thead><tbody>
      ${info.entries.map(e => `<tr data-key="${e.key}">
        <td><b>${esc(e.formName)}</b><br><span class="muted">projet ${esc(e.projectId)}</span></td>
        <td>${esc(e.table === 'Submissions' ? 'Soumissions' : e.table.replace(/^Submissions\./, '↳ ').replace(/^niveau(\d+)$/, 'Niveau $1'))}<br><span class="muted">${esc(filt(e.params))}</span></td>
        <td class="r">${(e.rows || 0).toLocaleString('fr-FR')}</td>
        <td class="r" title="${kb(e.rawBytes)} non compressé">${kb(e.bytes)}<br><span class="muted">÷${Math.max(1, Math.round(e.rawBytes / Math.max(1, e.bytes)))}</span></td>
        <td>${e.refreshing ? '<span class="cache-state busy">mise à jour…</span>' : `vérifiées ${ago(e.at)}`}<br><span class="muted">modifiées ${ago(e.dataAt)}</span></td>
        <td>${lastOp(e.last)}${e.note ? `<br><span class="data-note">⚠ ${esc(e.note)}</span>` : ''}</td>
        <td class="r">${e.hits}</td>
        <td class="acts"><button type="button" class="ghost sm" data-act="refresh" title="Ne charger que les nouveautés">↻</button><button type="button" class="ghost sm" data-act="full" title="Tout recharger">⟳</button>${set.mayClear === false ? '' : '<button type="button" class="ghost sm" data-act="delete" title="Supprimer du cache">🗑</button>'}</td>
      </tr>`).join('') || '<tr><td colspan="8" class="muted">Le cache est vide pour ce serveur.</td></tr>'}
      </tbody></table></div>
      <footer><span class="muted">${t.entries} entrée(s) au total · mémoire ${mb(t.memBytes)} / ${mb(t.memMax)}${t.persist ? ` · disque ${mb(t.diskBytes)} / ${mb(t.diskMax)}` : ''}</span><span class="grow"></span>
        <button type="button" class="ghost danger" id="cacheClear" ${set.mayClear === false ? 'hidden' : ''}>Vider le cache de mes formulaires</button><button value="close" class="ghost">Fermer</button></footer></form>`;
    $$('[data-act]', dlg).forEach(b => (b.onclick = async () => {
      const key = b.closest('tr').dataset.key, act = b.dataset.act;
      b.disabled = true; b.textContent = '…';
      try {
        if (act === 'delete') await api(`/api/cache/${key}`, { method: 'DELETE' });
        else await api(`/api/cache/${key}/refresh`, { method: 'POST', body: JSON.stringify({ full: act === 'full' }) });
      } catch (e) { toast(e.message, true); }
      await draw();
      if (dataStatus?.results.some(r => r.key === key)) loadData(false, { silent: true });
    }));
    $('#cacheClear', dlg).onclick = async () => {
      if (!confirm(`Vider le cache de tous vos formulaires sur ce serveur ? Les prochains affichages rechargeront les données depuis ${platformName()}.`)) return;
      try { const r = await api('/api/cache', { method: 'DELETE' }); toast(`${r.deleted} entrée(s) supprimée(s)`); } catch (e) { toast(e.message, true); }
      draw();
    };
  };
  await draw();
  if (!dlg.open) dlg.showModal();
}

// ------------------------------------------------------------------ save / open
const visHash = id => (explorerSource ? `#/explorer${id ? `/${id}` : ''}?source=${explorerSource}` : id ? `#/${id}` : location.pathname);
async function save(asNew) {
  if (!state.formId) return toast('Choisissez d\'abord un formulaire', true);
  let name = state.name;
  if (asNew || !state.id) {
    name = prompt('Nom de la visualisation', state.title || state.name || '');
    if (!name) return;
  }
  const snapshot = transforms.map(({ server, pid, fid, owner, ownerName, updatedAt, mine, local, ...t }) => t);
  const body = JSON.stringify({ ...state, name, id: undefined, mine: undefined, transforms: snapshot });
  let saved;
  try {
    saved = state.id && !asNew
      ? await api(`/api/visualizations/${state.id}`, { method: 'PUT', body })
      : await api('/api/visualizations', { method: 'POST', body });
  } catch (e) { if (e.status === 403) return save(true); return toast(e.message, true); }
  state.id = saved.id; state.name = saved.name;
  history.replaceState(null, '', visHash(saved.id));
  toast(`« ${saved.name} » enregistrée`);
  return saved;
}

async function openDialog() {
  const dlg = $('#openDialog');
  let list;
  try { list = await api('/api/visualizations'); } catch (e) { return toast(e.message, true); }
  const typeName = id => VIS.find(v => v.id === id)?.label || id;
  const draw = () => {
    const q = $('#openSearch').value.toLowerCase();
    $('#openList').innerHTML = list.filter(v => v.name.toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(v => `<li data-id="${v.id}"><span>${esc(v.name)}<br><span class="owner">${v.mine ? 'Moi' : esc(v.ownerName || v.owner || '')}</span></span><small>${esc(typeName(v.type))} · ${new Date(v.updatedAt).toLocaleDateString('fr-FR')}</small>${v.editable ?? v.mine ? '<button type="button" class="del" title="Supprimer">🗑</button>' : ''}</li>`).join('')
      || '<li>Aucune visualisation enregistrée sur ce serveur.</li>';
  };
  $('#openSearch').value = ''; $('#openSearch').oninput = draw; draw();
  $('#openList').onclick = async e => {
    const li = e.target.closest('li[data-id]'); if (!li) return;
    if (e.target.classList.contains('del')) {
      if (!confirm('Supprimer cette visualisation ?')) return;
      try { await api(`/api/visualizations/${li.dataset.id}`, { method: 'DELETE' }); } catch (err) {
        if (!err.confirm || !confirm(`${err.message}\n\nLa supprimer quand même ?`)) return err.confirm ? undefined : toast(err.message, true);
        try { await api(`/api/visualizations/${li.dataset.id}?force=1`, { method: 'DELETE' }); } catch (e2) { return toast(e2.message, true); }
      }
      list.splice(list.findIndex(v => v.id === li.dataset.id), 1); draw(); return;
    }
    dlg.close(); await openVis(li.dataset.id);
  };
  dlg.showModal();
}

async function openVis(id) {
  try {
    const v = await api(`/api/visualizations/${id}`);
    const options = { ...blankState().options, ...v.options };
    if (v.options && v.options.pretty === false && v.options.lang == null) options.lang = '__raw'; // older saves
    pendingTransforms = { formId: v.formId, list: v.transforms || [] };
    const { transforms: _snap, ...rest } = v;
    state = { ...blankState(), ...rest, options };
    if (!v.mine) state.id = null; // someone else's: "Save" will create a copy
    history.replaceState(null, '', visHash(id));
    await loadProjects();
  } catch (e) { if (e.status !== 401) { toast(e.message, true); history.replaceState(null, '', visHash('')); await loadProjects().catch(() => {}); } }
}

// ------------------------------------------------------------------ downloads (export.js, downloads.js)
const visTitle = () => state.title || state.name || '';
// records as shown in the explorer: filtered, one column per field (labels of the chosen language)
function rawTable({ labelled }) {
  const rows = lastFiltered.length ? lastFiltered : data;
  const cols = fields.filter(f => kindOf(f) !== 'geo');
  const type = f => { const k = kindOf(f); return { label: fieldLabel(f), num: k === 'num', date: k === 'date' ? (['date', 'today'].includes(f.type) ? 'date' : 'datetime') : undefined, format: { thousands: false } }; };
  const value = f => {
    const k = kindOf(f);
    if (!labelled || k === 'num' || k === 'date') return r => { const v = get(r, f.path); return v != null && typeof v === 'object' ? JSON.stringify(v) : v; };
    return r => { const v = get(r, f.path); return v == null || v === '' ? null : valueLabel({ path: f.path, split: false }, Array.isArray(v) ? v.join(' ') : typeof v === 'object' ? JSON.stringify(v) : v); };
  };
  const vals = cols.map(value);
  return { rows, cols, columns: [{ label: 'Identifiant' }, ...cols.map(type)], line: r => [r.__id, ...vals.map(v => v(r))] };
}
const geoField = () => [...state.rows, ...state.columns].map(d => fieldMap.get(d.path)).find(f => kindOf(f) === 'geo') || fields.find(f => kindOf(f) === 'geo');

async function download(kind) {
  const rows = kind.startsWith('raw') ? (lastFiltered.length || data.length) : undefined;
  await api('/api/exports', { method: 'POST', body: JSON.stringify({ kind, name: visTitle() || subtitle(), rows }) }); // checked and recorded by the server
  const by = currentUser?.demo ? '' : currentUser?.name || '', X = DNVExport;
  const name = ext => X.fileName(visTitle() || 'donnees', ext);
  if (!kind.startsWith('raw')) {
    if (!lastModel) return toast('Rien à exporter pour l\'instant : créez d\'abord un graphique.', true);
    const ok = await DNVDownload.visual(kind, { title: visTitle(), subtitle: subtitle(), model: lastModel, visual }, { by });
    if (!ok) toast(kind === 'png' || kind === 'svg' ? 'Ce type n\'a pas d\'image dans ce format. Choisissez PDF ou Excel.' : 'Aucune donnée à exporter.', true);
    return;
  }
  const t = rawTable({ labelled: kind === 'raw-xlsx' });
  if (!t.rows.length) return toast('Rien à exporter pour l\'instant', true);
  if (kind === 'raw-csv') {
    // line 1 = technical path, line 2 = question label (in the chosen language)
    X.saveBlob(X.csv([['__id', ...t.cols.map(f => f.path)], ['', ...t.cols.map(f => fieldLabel(f))], ...t.rows.map(t.line)]), name('brut.csv'));
  } else if (kind === 'raw-xlsx') {
    if (t.rows.length > 1048000) return toast('Excel est limité à 1 048 576 lignes : utilisez le CSV ou réduisez la période.', true);
    const dict = t.cols.map(f => [fieldLabel(f), f.path, TYPE_NAMES[kindOf(f)] || '', f.parentTable ? tableLabel(f.parentTable) : tableLabel(state.table)]);
    X.saveBlob(await X.xlsx([
      { name: 'Données', columns: t.columns, rows: t.rows.map(t.line) },
      { name: 'Dictionnaire', columns: [{ label: 'Colonne' }, { label: 'Champ' }, { label: 'Type' }, { label: 'Table' }], rows: dict },
      { name: 'Informations', columns: [{ label: 'Élément', width: 26 }, { label: 'Détail', width: 90 }], rows: [['Source et filtres', subtitle()], ['Lignes', t.rows.length.toLocaleString('fr-FR')], ['Exporté par', by || '—'], ['Exporté le', new Date().toLocaleString('fr-FR')]] },
    ]), name('brut.xlsx'));
  } else if (kind === 'raw-json') {
    X.saveBlob(X.json({ source: subtitle(), exportedAt: new Date().toISOString(), fields: t.cols.map(f => ({ path: f.path, label: fieldLabel(f), type: f.type })), rows: t.rows.map(r => Object.fromEntries([['__id', r.__id], ...t.cols.map(f => [f.path, get(r, f.path) ?? null])])) }), name('json'));
  } else if (kind === 'raw-geojson') {
    const g = geoField();
    if (!g) return toast('Cette table n\'a pas de position GPS.', true);
    const feats = t.rows.map(r => { const p = get(r, g.path); if (!p || !p.coordinates) return null; const line = t.line(r); return { type: 'Feature', id: r.__id, geometry: { type: p.type, coordinates: p.coordinates }, properties: Object.fromEntries(t.cols.map((f, i) => [fieldLabel(f), line[i + 1] ?? null])) }; }).filter(Boolean);
    if (!feats.length) return toast('Aucune position GPS dans cette sélection.', true);
    X.saveBlob(X.geojson(feats), name('geojson'));
  }
}
const TYPE_NAMES = { num: 'Nombre', date: 'Date', multi: 'Choix multiple', sel: 'Choix unique', text: 'Texte' };

// ------------------------------------------------------------------ connexion (ODK Central, IASO, CommCare)
let config = {};
let currentUser = null;
let loginPlatform = 'odk';
const RECENT_KEY = 'dnv.recent';
// { servers, last } = ODK (historical format) ; platforms.<id> = { servers, last } ; platform = last choice
const store = {
  get() { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || { servers: [], last: {} }; } catch { return { servers: [], last: {} }; } },
  set(v) { try { localStorage.setItem(RECENT_KEY, JSON.stringify(v)); } catch { /* private mode */ } },
  of(platform) { const v = this.get(); return platform === 'odk' ? { servers: v.servers || [], last: v.last || {} } : (v.platforms && v.platforms[platform]) || { servers: [], last: {} }; },
  remember(platform, server, email) {
    const v = this.get();
    const cur = this.of(platform);
    const entry = { servers: [server, ...cur.servers.filter(s => s !== server)].slice(0, 8), last: { server, email } };
    if (platform === 'odk') Object.assign(v, entry); else (v.platforms ||= {})[platform] = entry;
    v.platform = platform;
    this.set(v);
  },
};

const PLATFORM_UI = {
  odk: {
    name: 'ODK Central', server: 'Serveur ODK Central', placeholder: 'https://central.monorg.org',
    serverHelp: 'L\'adresse que vous utilisez pour ouvrir ODK Central dans le navigateur.',
    user: 'E-mail', userType: 'email', pw: 'Mot de passe', remember: 'Mémoriser ce serveur et cet e-mail sur cet appareil',
    sub: 'Connectez-vous avec votre compte <b>ODK Central</b>. Vous verrez uniquement les projets auxquels votre compte a accès.',
    foot: 'Le mot de passe est transmis uniquement à votre serveur ODK Central et n\'est jamais enregistré.', from: 'Soumis du',
  },
  iaso: {
    name: 'IASO', server: 'Serveur IASO', placeholder: 'https://iaso.bluesquare.org',
    serverHelp: 'L\'adresse de votre tableau de bord IASO, par exemple https://iaso.bluesquare.org.',
    user: 'Nom d\'utilisateur', userType: 'text', pw: 'Mot de passe', remember: 'Mémoriser ce serveur et cet identifiant sur cet appareil',
    sub: 'Connectez-vous avec votre compte <b>IASO</b> (Bluesquare). Vous verrez uniquement les projets, formulaires et unités d\'organisation autorisés pour votre compte.',
    foot: 'Le mot de passe est transmis uniquement à votre serveur IASO et n\'est jamais enregistré.', from: 'Créées du',
  },
  commcare: {
    name: 'CommCare', server: 'Serveur CommCare HQ', placeholder: 'https://www.commcarehq.org',
    serverHelp: 'www.commcarehq.org, eu.commcarehq.org, india.commcarehq.org ou votre propre serveur.',
    user: 'E-mail (compte web CommCare HQ)', userType: 'email', pw: 'Clé API ou mot de passe', remember: 'Mémoriser ce serveur et cet e-mail sur cet appareil',
    pwHelp: 'Conseillé : une clé API, à créer dans CommCare HQ → Paramètres du compte → Clés API. Obligatoire avec la double authentification ou le SSO.',
    sub: 'Connectez-vous avec votre compte web <b>CommCare HQ</b>. Il lui faut les droits « Accès à l\'API » et « Modifier les données » du projet.',
    foot: 'La clé API ou le mot de passe est transmis uniquement à CommCare HQ et n\'est gardé qu\'en mémoire, le temps de votre session.', from: 'Reçues du',
    project: 'Projet (espace)',
  },
  dhis2: {
    name: 'DHIS2', server: 'Serveur DHIS2', placeholder: 'https://dhis2.monministere.org',
    serverHelp: 'L\'adresse de votre DHIS2, sans « /dhis-web-… » (par exemple https://play.im.dhis2.org/stable-2-41-3).',
    user: 'Nom d\'utilisateur', userType: 'text', pw: 'Mot de passe ou jeton d\'accès personnel', remember: 'Mémoriser ce serveur et cet identifiant sur cet appareil',
    pwHelp: 'Avec un jeton d\'accès personnel (d2pat_…, à créer dans DHIS2 → Profil → Jetons d\'accès personnels), le nom d\'utilisateur est facultatif.',
    sub: 'Connectez-vous avec votre compte <b>DHIS2</b> : programmes d\'événements, programmes tracker, données agrégées et indicateurs (analytics), limités à vos unités d\'organisation.',
    foot: 'Le mot de passe ou le jeton est transmis uniquement à votre DHIS2 et n\'est gardé qu\'en mémoire, le temps de votre session.', from: 'Du',
    project: 'Type de données', form: 'Programme, ensemble ou groupe',
  },
  msupply: {
    name: 'mSupply', server: 'Serveur mSupply', placeholder: 'https://msupply.monorg.org:8000',
    serverHelp: 'Open mSupply (serveur central ou site) ou serveur web de mSupply Desktop. L\'application reconnaît le type de serveur.',
    user: 'Nom d\'utilisateur', userType: 'text', pw: 'Mot de passe', remember: 'Mémoriser ce serveur et cet identifiant sur cet appareil',
    sub: 'Connectez-vous avec votre compte <b>mSupply</b> : stock, expéditions, réceptions, dispensations et réquisitions des magasins autorisés pour votre compte.',
    foot: 'Le mot de passe est transmis uniquement à votre serveur mSupply et n\'est jamais enregistré.', from: 'Créées du',
    project: 'Magasin', form: 'Données',
  },
};
const platformName = () => (currentUser?.demo ? 'la démo' : currentUser?.platformLabel || PLATFORM_UI[currentUser?.platform || 'odk']?.name || 'la plateforme');
const platformsConf = () => (config.platforms && config.platforms.length ? config.platforms : [{ id: 'odk', label: 'ODK Central', defaultServer: config.defaultServer || '', lockServer: !!config.lockServer, presets: [] }]);

function setLoginPlatform(id, { keepValues = false } = {}) {
  const list = platformsConf();
  const conf = list.find(p => p.id === id) || list[0];
  loginPlatform = conf.id;
  const ui = PLATFORM_UI[conf.id] || PLATFORM_UI.odk;
  const saved = store.of(conf.id);
  $$('#platformTabs [data-platform]').forEach(b => { const on = b.dataset.platform === conf.id; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
  $('#loginSub').innerHTML = ui.sub;
  $('#serverLabel').textContent = ui.server;
  $('#serverHelp').textContent = ui.serverHelp;
  $('#loginServer').placeholder = ui.placeholder;
  $('#userLabel').textContent = ui.user;
  $('#loginEmail').type = ui.userType;
  $('#pwLabel').textContent = ui.pw;
  $('#pwHelp').hidden = !ui.pwHelp; $('#pwHelp').textContent = ui.pwHelp || '';
  $('#rememberLabel').textContent = ui.remember;
  $('#loginFoot').textContent = ui.foot;
  const options = [...saved.servers, ...(conf.presets || []).map(p => p.url)].filter((x, i, a) => x && a.indexOf(x) === i);
  $('#recentServers').innerHTML = options.map(s => `<option value="${esc(s)}">`).join('');
  if (conf.lockServer) {
    $('#serverWrap').hidden = true; $('#loginServer').required = false;
    $('#serverLocked').hidden = false; $('#serverLocked').innerHTML = `${esc(ui.server)} : <b>${esc(conf.defaultServer)}</b>`;
  } else {
    $('#serverWrap').hidden = false; $('#loginServer').required = true; $('#serverLocked').hidden = true;
    if (!keepValues || !$('#loginServer').value) $('#loginServer').value = saved.last.server || conf.defaultServer || (conf.presets && conf.presets[0]?.url) || '';
  }
  if (!keepValues || !$('#loginEmail').value) $('#loginEmail').value = saved.last.email || '';
}

function renderPlatformTabs() {
  const list = platformsConf();
  const tabs = $('#platformTabs');
  tabs.hidden = list.length < 2;
  tabs.innerHTML = list.map(p => `<button type="button" role="radio" aria-checked="false" data-platform="${esc(p.id)}"><span class="pf-dot pf-${esc(p.id)}"></span>${esc(PLATFORM_UI[p.id]?.name || p.label)}</button>`).join('');
  $$('[data-platform]', tabs).forEach(b => (b.onclick = () => { $('#loginMsg').hidden = true; setLoginPlatform(b.dataset.platform); $('#loginPassword').value = ''; focusLogin(); }));
}

function focusLogin() {
  if (loginMode === 'local') return void setTimeout(() => ($('#loginEmail').value ? $('#loginPassword') : $('#loginEmail')).focus({ preventScroll: true }), 0);
  const conf = platformsConf().find(p => p.id === loginPlatform) || {};
  setTimeout(() => ($('#loginServer').value || conf.lockServer ? ($('#loginEmail').value ? $('#loginPassword') : $('#loginEmail')) : $('#loginServer')).focus({ preventScroll: true }), 0);
}

// 'local': account of the application; 'platform': account of ODK Central, IASO, CommCare, DHIS2 or mSupply
let loginMode = 'platform';
function setLoginMode(mode) {
  loginMode = config.platformLogin === false ? 'local' : mode;
  const local = loginMode === 'local';
  $('#loginForm').classList.toggle('local', local);
  $$('#loginModes [data-mode]').forEach(b => { const on = b.dataset.mode === loginMode; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
  if (local) {
    $('#loginSub').innerHTML = 'Connectez-vous avec le compte <b>Data Net Visualizer</b> créé par votre administrateur, pour voir les tableaux de bord partagés avec vous.';
    $('#serverWrap').hidden = $('#serverLocked').hidden = true; $('#loginServer').required = false;
    $('#userLabel').textContent = 'E-mail'; $('#loginEmail').type = 'email'; $('#pwLabel').textContent = 'Mot de passe'; $('#pwHelp').hidden = true;
    $('#rememberLabel').textContent = 'Mémoriser cet e-mail sur cet appareil';
    $('#loginFoot').textContent = 'Mot de passe oublié ? Demandez à votre administrateur de le réinitialiser.';
    $('#loginEmail').value = store.get().local?.email || '';
  } else setLoginPlatform(loginPlatform);
}

function showLogin(message = '', kind = 'error') {
  currentUser = null; explorerSource = null;
  $$('dialog[open]').forEach(d => d.close());
  Shell.leave();
  $('#appRoot').hidden = true; $('#login').hidden = false; $('#popover').hidden = true;
  $('#passwordForm').hidden = $('#setupForm').hidden = true; $('#loginForm').hidden = false;
  const msg = $('#loginMsg');
  msg.hidden = !message; msg.textContent = message; msg.className = 'login-msg' + (kind === 'info' ? ' info' : '');
  renderPlatformTabs();
  const v = store.get(), ids = platformsConf().map(p => p.id);
  loginPlatform = ids.includes(loginPlatform) && loginPlatform !== 'odk' ? loginPlatform : ids.includes(v.platform) ? v.platform : ids[0];
  $('#loginModes').hidden = config.platformLogin === false;
  $('#setupNote').hidden = !config.needsSetup;
  // people who used a platform account before find it again; a new visitor is more likely to have been invited
  setLoginMode(v.mode || (v.platform || (v.servers || []).length || config.needsSetup ? 'platform' : 'local'));
  $('#demoBtn').hidden = !config.allowDemo;
  $('#loginPassword').value = '';
  // focus the first empty field without scrolling: on a phone the description above must stay visible
  focusLogin();
  $('#login').scrollTop = 0;
}

async function doLogin(payload) {
  const btn = $('#loginBtn');
  btn.disabled = true; btn.textContent = 'Connexion…';
  $('#loginMsg').hidden = true;
  try {
    const me = await api('/api/login', { method: 'POST', body: JSON.stringify(payload) });
    if (!me.demo && $('#rememberServer').checked) { if (me.kind === 'local') store.set({ ...store.get(), mode: 'local', local: { email: me.email } }); else { store.remember(me.platform || 'odk', me.server, me.email); store.set({ ...store.get(), mode: 'platform' }); } }
    await start(me, true);
  } catch (e) {
    $('#loginMsg').hidden = false; $('#loginMsg').className = 'login-msg'; $('#loginMsg').textContent = e.message;
  } finally {
    btn.disabled = false; btn.textContent = 'Se connecter'; $('#loginPassword').value = '';
  }
}

// a temporary password must be replaced before anything else
function showPasswordChange() {
  $('#appRoot').hidden = true; Shell.leave(); $('#login').hidden = false; $('#login').scrollTop = 0;
  $('#loginForm').hidden = $('#setupForm').hidden = true; $('#passwordForm').hidden = false;
  $('#pwCurrent').focus({ preventScroll: true });
}
function showSetup(on = true) { $('#loginForm').hidden = on; $('#setupForm').hidden = !on; if (on) $('#setupCode').focus({ preventScroll: true }); else focusLogin(); }

async function start(me, fresh) {
  if (me.kind !== 'local') return startExplorer(me, fresh);
  if (me.mustChange) return showPasswordChange();
  $('#login').hidden = true;
  return Shell.start(me);
}

// adapts the source panel to the platform (review state exists only in ODK Central)
function applyPlatform(me) {
  const reviewState = !me.features || me.features.reviewState !== false;
  $('#reviewWrap').hidden = !reviewState;
  if (!reviewState) { state.reviewState = ''; $('#reviewState').value = ''; }
  const ui = PLATFORM_UI[me.platform] || PLATFORM_UI.odk;
  $('#fromLabel').textContent = ui.from;
  // what "project" and "form" mean on each platform
  $('#projectLabel').textContent = me.demo ? 'Projet' : ui.project || 'Projet';
  $('#formLabel').textContent = me.demo ? 'Formulaire' : ui.form || 'Formulaire';
}

async function startExplorer(me, fresh, open = (location.hash.match(/^#\/([\w-]+)/) || [])[1]) {
  const serverChanged = currentUser?.server !== me.server || (currentUser?.platform || 'odk') !== (me.platform || 'odk');
  currentUser = me;
  $('#login').hidden = true; $('#appRoot').hidden = false;
  $('#demoBadge').hidden = !me.demo;
  const initials = (me.name || me.email).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
  $('#userAvatar').textContent = initials || '?';
  $('#userName').textContent = me.demo ? 'Démo' : me.name;
  $('#userFull').textContent = me.demo ? 'Mode démonstration' : me.name === me.email ? me.name : `${me.name} (${me.email})`;
  $('#userServer').textContent = me.demo ? 'Données fictives' : `${me.platformLabel || 'ODK Central'} · ${me.server}`;
  if (fresh || serverChanged) {
    state = blankState(); data = []; allFields = []; fields = []; tables = []; labels = null; transforms = []; compiled = new Map(); displayFormats = new Map(); fieldMap = new Map(); dataStatus = null;
    // nothing from the previous account stays on screen while the new one loads
    for (const id of ['#project', '#form', '#table']) $(id).innerHTML = '';
    $('#rowCount').textContent = 'Chargement…'; $('#cacheState').textContent = ''; $('#cacheState').className = 'cache-state';
    renderLangOptions(); renderFieldList();
  }
  applyPlatform(me);
  render();
  try {
    if (open) await openVis(open); else await loadProjects();
  } catch (e) { if (e.status !== 401) { toast(e.message, true); $('#rowCount').textContent = 'Échec du chargement'; } }
}

async function logout() {
  await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
  showLogin('Vous êtes déconnecté.', 'info');
}

function bindLogin() {
  $('#loginForm').addEventListener('submit', e => {
    e.preventDefault();
    if (loginMode === 'local') return doLogin({ kind: 'local', email: $('#loginEmail').value, password: $('#loginPassword').value });
    doLogin({ platform: loginPlatform, server: $('#loginServer').value, email: $('#loginEmail').value, password: $('#loginPassword').value });
  });
  $('#demoBtn').onclick = () => doLogin({ demo: true });
  $$('#loginModes [data-mode]').forEach(b => (b.onclick = () => { $('#loginMsg').hidden = true; setLoginMode(b.dataset.mode); $('#loginPassword').value = ''; focusLogin(); }));
  $('#setupOpen').onclick = () => showSetup(true);
  $('#setupBack').onclick = () => showSetup(false);
  const submit = (form, msg, fn) => $(form).addEventListener('submit', async e => {
    e.preventDefault(); const b = $('button[type=submit]', e.target), m = $(msg); b.disabled = true; m.hidden = true;
    try { await fn(); } catch (err) { m.hidden = false; m.textContent = err.message; } finally { b.disabled = false; }
  });
  const same = (a, b) => { if ($(a).value !== $(b).value) throw new Error('Les deux mots de passe sont différents.'); };
  submit('#setupForm', '#setupMsg', async () => {
    same('#setupPw', '#setupPw2');
    const me = await api('/api/setup', { method: 'POST', body: JSON.stringify({ code: $('#setupCode').value, name: $('#setupName').value, email: $('#setupEmail').value, password: $('#setupPw').value }) });
    config.needsSetup = false; $('#setupForm').reset(); store.set({ ...store.get(), mode: 'local', local: { email: me.email } });
    await start(me, true);
  });
  submit('#passwordForm', '#passwordMsg', async () => {
    same('#pwNew', '#pwNew2');
    const me = await api('/api/account/password', { method: 'POST', body: JSON.stringify({ current: $('#pwCurrent').value, password: $('#pwNew').value }) });
    $('#passwordForm').reset(); await start(me, true); toast('Mot de passe enregistré');
  });
  $('#passwordOut').onclick = () => logout();
  $('#togglePw').onclick = () => {
    const i = $('#loginPassword'); const show = i.type === 'password';
    i.type = show ? 'text' : 'password'; $('#togglePw').textContent = show ? 'Masquer' : 'Afficher';
  };
  $('#btnUser').onclick = () => ($('#userMenu').hidden = !$('#userMenu').hidden);
  $('#btnLogout').onclick = () => { $('#userMenu').hidden = true; logout(); };
  $('#btnCache').onclick = () => { $('#userMenu').hidden = true; openCachePanel(); };
  $('#btnSwitch').onclick = async () => {
    $('#userMenu').hidden = true;
    await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
    $('#loginServer').value = ''; $('#loginEmail').value = '';
    history.replaceState(null, '', location.pathname);
    showLogin();
    $('#loginServer').value = ''; $('#loginEmail').value = '';
    focusLogin();
  };
}

// ------------------------------------------------------------------ boot
(async function init() {
  bindControls(); setupZones(); bindLogin(); bindLayoutTools(); Shell.bind();
  try { config = await api('/api/config'); } catch { config = {}; }
  try {
    const me = await api('/api/me');
    await start(me, false);
  } catch (e) {
    if (e.status !== 401) showLogin(e.message);
  }
})();
