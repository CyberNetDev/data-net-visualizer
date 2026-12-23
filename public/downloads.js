/* Data Net Visualizer — what the "Télécharger" menus produce, for one visualization or a whole dashboard.
   item = { title, subtitle, model (engine.js), visual (charts.js handle, may be null) } */
(function (root) {
  'use strict';
  const { tableOf, formatters, fieldFormatters } = root.DNVEngine;
  const { Pdf, xlsx, csv, textTable, fileName, saveBlob } = root.DNVExport;
  const C = root.DNVCharts;
  const now = () => new Date().toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' });
  const footer = by => `Data Net Visualizer · exporté le ${now()}${by ? ` par ${by}` : ''}`;

  // aggregated table; codes such as "2026-03" stay text
  const tableFor = it => tableOf(it.model);
  const cellFormat = m => col => {
    if (col.format && col.format.suffix === ' %' && m.measure.agg === 'pct') return formatters({ agg: 'pct' }).fmt;
    return fieldFormatters(col.format).fmt;
  };
  const textOf = it => textTable(tableFor(it), cellFormat(it.model));

  // drawn image with the title and the subtitle above
  async function picture(it, scale = 2) {
    if (!it.visual || !it.visual.toCanvas) return null;
    return it.visual.toCanvas(scale);
  }
  async function framed(it, scale = 2) {
    const img = await picture(it, scale);
    if (!img) return null;
    const pad = 20 * scale, th = it.title ? 28 * scale : 0, sh = it.subtitle ? 20 * scale : 0;
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height + (th || sh ? pad + th + sh : 0);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.textAlign = 'center'; g.textBaseline = 'top';
    if (it.title) { g.fillStyle = '#1f2933'; g.font = `600 ${20 * scale}px ${C.FONT}`; g.fillText(it.title, c.width / 2, pad, c.width - 2 * pad); }
    if (it.subtitle) { g.fillStyle = '#637381'; g.font = `${13 * scale}px ${C.FONT}`; g.fillText(it.subtitle, c.width / 2, pad + th, c.width - 2 * pad); }
    g.drawImage(img, 0, c.height - img.height);
    return c;
  }
  const pngOf = canvas => new Promise(ok => canvas.toBlob(ok, 'image/png'));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function svgOf(it) {
    const svg = C.toSvg(it.model, 1000, 560);
    if (!svg) return null;
    const m = svg.match(/<svg[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"/), w = m ? +m[1] : 1000, h = m ? +m[2] : 560, top = (it.title ? 34 : 0) + (it.subtitle ? 22 : 0) + 12;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h + top}" viewBox="0 0 ${w} ${h + top}"><rect width="100%" height="100%" fill="#fff"/>`
      + (it.title ? `<text x="${w / 2}" y="30" text-anchor="middle" font-family='${C.FONT}' font-size="20" font-weight="600" fill="#1f2933">${esc(it.title)}</text>` : '')
      + (it.subtitle ? `<text x="${w / 2}" y="${it.title ? 52 : 24}" text-anchor="middle" font-family='${C.FONT}' font-size="13" fill="#637381">${esc(it.subtitle)}</text>` : '')
      + svg.replace('<svg', `<svg y="${top}"`) + '</svg>';
  }

  // rows printed at most: beyond that a PDF is unreadable, the Excel file has everything
  const PDF_ROWS = 2000;
  const capped = t => (t.rows.length > PDF_ROWS ? { ...t, rows: t.rows.slice(0, PDF_ROWS), total: null, cut: t.rows.length } : t);

  async function pdfOf(it, by) {
    const pdf = new Pdf({ footer: footer(by) });
    const t = textOf(it), M = 36, W = pdf.W - 2 * M;
    pdf.page();
    let y = 44;
    for (const l of pdf.wrap(it.title || 'Visualisation', W, 17, true, 2)) { pdf.text(l, M, y, { size: 17, bold: true }); y += 21; }
    for (const l of pdf.wrap(it.subtitle || '', W, 10, false, 3)) { pdf.text(l, M, y, { size: 10, color: '#637381' }); y += 14; }
    y += 4;
    const img = await picture(it, 2.5);
    if (img) await pdf.image(img, M, y, W, pdf.H - y - 40);
    const wanted = !['single', 'gauge', 'map', 'scatter'].includes(it.model.type) && t.rows.length;
    if (wanted) {
      const k = capped(t);
      if (!img) pdf.table(k, { title: it.title, y: y + 4 });
      else pdf.table(k, { title: `${it.title || 'Visualisation'} — tableau` });
      if (k.cut) pdf.text(`${PDF_ROWS.toLocaleString('fr-FR')} premières lignes sur ${k.cut.toLocaleString('fr-FR')} : le fichier Excel contient toutes les lignes.`, M, Math.min(pdf.lastY + 16, pdf.H - 30), { size: 9, color: '#637381' });
    }
    return pdf.blob({ title: it.title, author: by });
  }

  const infoSheet = (title, lines) => ({ name: 'Informations', columns: [{ label: 'Élément', width: 26 }, { label: 'Détail', width: 90 }], rows: [['Titre', title], ...lines.filter(l => l[1]), ['Exporté le', now()], ['Application', 'Data Net Visualizer']] });
  // "2026-03" etc. are labels; numbers keep their value and format
  async function sheetOf(it, { image = true } = {}) {
    const t = tableFor(it);
    if (it.model.type === 'map') t.columns.forEach(c => { if (c.num) c.plain = true; });
    const s = { name: it.title || 'Tableau', title: it.title || 'Visualisation', subtitle: it.subtitle, columns: t.columns, rows: t.rows, total: t.total };
    const img = image && await picture(it, 1.5).catch(() => null);
    if (img) { const w = Math.min(860, img.width / 1.5); s.image = { data: new Uint8Array(await (await pngOf(img)).arrayBuffer()), width: w, height: (w * img.height) / img.width }; }
    return s;
  }

  // kind: png, svg, pdf, xlsx, csv. Returns false when the format does not exist for this type.
  async function visual(kind, it, { by = '' } = {}) {
    const name = ext => fileName(it.title, ext);
    if (kind === 'png') { const c = await framed(it); if (!c) return false; saveBlob(await pngOf(c), name('png')); return true; }
    if (kind === 'svg') { const s = svgOf(it); if (!s) return false; saveBlob(new Blob([s], { type: 'image/svg+xml' }), name('svg')); return true; }
    if (kind === 'pdf') { saveBlob(await pdfOf(it, by), name('pdf')); return true; }
    const t = tableFor(it);
    if (!t.columns.length) return false;
    if (kind === 'csv') { saveBlob(csv([t.columns.map(c => c.label), ...t.rows]), name('csv')); return true; }
    if (kind === 'xlsx') { saveBlob(await xlsx([await sheetOf(it), infoSheet(it.title || 'Visualisation', [['Source et filtres', it.subtitle], ['Exporté par', by]])]), name('xlsx')); return true; }
    return false;
  }

  // ------------------------------------------------------------------ dashboards
  // d = { name, description, items: [{ …item, w (1-12 columns), h (rows), text? }] } in display order
  async function dashboardPdf(d, { by = '' } = {}) {
    const pdf = new Pdf({ footer: footer(by) }), M = 30, W = pdf.W - 2 * M, gap = 10, bottom = pdf.H - 34;
    const unit = (W + gap) / 12, rowH = 29; // two lines of standard tiles (8 rows) per page
    const annex = [];
    let y = 0;
    const start = first => {
      pdf.page(); y = 40;
      if (!first) return;
      pdf.text(pdf.fit(d.name, W, 18, true), M, y, { size: 18, bold: true }); y += 16;
      if (d.description) for (const l of pdf.wrap(d.description, W, 10, false, 2)) { pdf.text(l, M, y, { size: 10, color: '#637381' }); y += 13; }
      y += 2;
    };
    start(true);
    // same flow as on screen: tiles fill lines of 12 columns
    const lines = []; let line = [], used = 0;
    for (const it of d.items) { if (used + it.w > 12) { lines.push(line); line = []; used = 0; } line.push(it); used += it.w; }
    if (line.length) lines.push(line);
    for (const l of lines) {
      const lh = Math.min(Math.max(...l.map(i => i.h * rowH)), bottom - 40);
      if (y + lh > bottom && y > 60) start(false);
      const bh = Math.min(lh, bottom - y);
      let x = M;
      for (const it of l) {
        const w = it.w * unit - gap;
        if (it.text != null) {
          let ty = y + 14;
          if (it.title) { pdf.text(pdf.fit(it.title, w, 13, true), x, ty, { size: 13, bold: true }); ty += 15; }
          for (const para of String(it.text).split('\n')) for (const s of pdf.wrap(para, w, 10, false, 40)) { if (ty > y + bh) break; pdf.text(s, x, ty, { size: 10 }); ty += 13; }
        } else {
          pdf.rect(x, y, w, bh, { stroke: '#dfe3e8', line: 0.7 });
          pdf.text(pdf.fit(it.title || '', w - 16, 10.5, true), x + 8, y + 15, { size: 10.5, bold: true });
          pdf.text(pdf.fit(it.subtitle || '', w - 16, 7.5), x + 8, y + 25, { size: 7.5, color: '#637381' });
          const top = y + 31, ih = bh - 36;
          if (it.error || !it.model) pdf.text(pdf.fit(it.error || 'Non disponible', w - 16, 9), x + 8, top + 14, { size: 9, color: '#c62828' });
          else {
            const img = await picture(it, 2).catch(() => null);
            if (img) await pdf.image(img, x + 6, top, w - 12, ih);
            else {
              const t = textOf(it);
              if (t.columns.length) {
                const n = pdf.tableBlock(t, x + 6, top, w - 12, ih, { size: 7.5 });
                if (n < t.rows.length + (t.total ? 1 : 0) || t.columns.length > 9) annex.push([it, capped(t)]);
              } else pdf.text('Aucune donnée', x + 8, top + 14, { size: 9, color: '#637381' });
            }
          }
        }
        x += it.w * unit;
      }
      y += bh + gap;
    }
    for (const [it, t] of annex) pdf.table(t, { title: `${it.title} — tableau complet` });
    return pdf.blob({ title: d.name, author: by });
  }
  async function dashboardXlsx(d, { by = '' } = {}) {
    const sheets = [];
    for (const it of d.items) if (it.model && !it.error && tableFor(it).columns.length) sheets.push(await sheetOf(it, { image: true }));
    if (!sheets.length) return null;
    return xlsx([infoSheet(d.name, [['Description', d.description], ['Exporté par', by], ...sheets.map((s, i) => [`Feuille ${i + 2}`, `${s.title}${s.subtitle ? ` — ${s.subtitle}` : ''}`])]), ...sheets]);
  }

  root.DNVDownload = { visual, dashboardPdf, dashboardXlsx, framed, saveBlob, fileName };
})(window);
