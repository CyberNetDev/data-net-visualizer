/* Data Net Visualizer — files: Excel (.xlsx), PDF, CSV, JSON, GeoJSON, without any library.
   A table is { columns: [{ label, num, date: 'date'|'datetime', format, width }], rows: [[…]], total: […] | null }
   (engine.js tableOf() returns one for every chart type). xlsx() and csv() also run in Node (tests). */
(function (root) {
  'use strict';
  const enc = new TextEncoder();

  // ------------------------------------------------------------------ zip (deflate through the browser's CompressionStream)
  const CRC = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
  const crcAdd = (crc, b) => { for (let i = 0; i < b.length; i++) crc = CRC[(crc ^ b[i]) & 255] ^ (crc >>> 8); return crc; };
  const canDeflate = kind => { try { new CompressionStream(kind); return true; } catch { return false; } };
  const concat = list => { const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0)); let o = 0; for (const b of list) { out.set(b, o); o += b.length; } return out; };
  async function deflate(kind, chunks) {
    const cs = new CompressionStream(kind), w = cs.writable.getWriter();
    const out = new Response(cs.readable).arrayBuffer();
    for (const c of chunks) { await w.ready; w.write(c); }
    await w.close();
    return new Uint8Array(await out);
  }
  // files: [{ name, data: string | Uint8Array | iterable of strings }]
  async function zip(files, type) {
    const parts = [], central = [];
    let offset = 0;
    const deflates = canDeflate('deflate-raw');
    for (const f of files) {
      let crc = 0xffffffff, size = 0;
      const chunks = function* () {
        const src = typeof f.data === 'string' || f.data instanceof Uint8Array ? [f.data] : f.data;
        for (const s of src) { const b = typeof s === 'string' ? enc.encode(s) : s; crc = crcAdd(crc, b); size += b.length; yield b; }
      };
      const packed = deflates && !f.store ? await deflate('deflate-raw', chunks()) : concat([...chunks()]);
      crc = (crc ^ 0xffffffff) >>> 0;
      const name = enc.encode(f.name), method = deflates && !f.store ? 8 : 0;
      const head = (sig, extra) => {
        const v = new DataView(new ArrayBuffer(extra ? 46 : 30));
        v.setUint32(0, sig, true); let o = 4;
        if (extra) { v.setUint16(o, 20, true); o += 2; }
        v.setUint16(o, 20, true); v.setUint16(o + 2, 0x0800, true); v.setUint16(o + 4, method, true); v.setUint16(o + 6, 0, true); v.setUint16(o + 8, 0x21, true);
        v.setUint32(o + 10, crc, true); v.setUint32(o + 14, packed.length, true); v.setUint32(o + 18, size, true); v.setUint16(o + 22, name.length, true);
        if (extra) v.setUint32(42, offset, true);
        return new Uint8Array(v.buffer);
      };
      central.push(head(0x02014b50, true), name);
      const local = head(0x04034b50, false);
      parts.push(local, name, packed);
      offset += local.length + name.length + packed.length;
    }
    const dir = concat(central), end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, dir.length, true); end.setUint32(16, offset, true);
    return new Blob([...parts, dir, new Uint8Array(end.buffer)], { type });
  }

  // ------------------------------------------------------------------ Excel
  const xml = s => String(s).replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const colName = i => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
  const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const EPOCH = Date.UTC(1899, 11, 30);
  // "2026-03-01", "2026-03-01T10:20:00.000+01:00" → serial number of the date and time as written (no time zone shift)
  function serial(v, withTime) {
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m || +m[1] < 1900) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], withTime ? +m[4] || 0 : 0, withTime ? +m[5] || 0 : 0, withTime ? +m[6] || 0 : 0);
    return (t - EPOCH) / 86400000;
  }
  // display format of the application → Excel number format
  function numberFormat(col, rows, i) {
    const f = col.format || {};
    let dec = f.decimals === '' || f.decimals == null ? null : Number(f.decimals);
    if (dec == null) { let whole = true; for (let k = 0; k < rows.length && k < 5000; k++) { const v = rows[k][i]; if (typeof v === 'number' && !Number.isInteger(v)) { whole = false; break; } } dec = whole ? 0 : 2; }
    if (col.plain) return 'General';
    const lit = s => (s ? `"${String(s).replace(/"/g, '')}"` : '');
    return lit(f.prefix) + (f.thousands === false ? '0' : '#,##0') + (dec ? '.' + '0'.repeat(Math.min(dec, 8)) : '') + (f.percent ? '%' : '') + lit(f.suffix);
  }
  function sheetNames(sheets) {
    const used = new Set();
    return sheets.map(s => {
      const base = String(s.name || 'Feuille').replace(/[[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Feuille';
      let n = base, k = 2;
      while (used.has(n.toLowerCase())) { const sfx = ` (${k++})`; n = base.slice(0, 31 - sfx.length) + sfx; }
      used.add(n.toLowerCase());
      return n;
    });
  }
  // sheets: [{ name, title?, subtitle?, columns, rows, total?, image?: { data: Uint8Array (PNG), width, height } }]
  async function xlsx(sheets) {
    const names = sheetNames(sheets), formats = [], files = [], images = [];
    const xf = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>',
      '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>', '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
      '<xf numFmtId="0" fontId="4" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1"/>'];
    const styleOf = (code, bold) => {
      let i = formats.indexOf(code); if (i < 0) { formats.push(code); i = formats.length - 1; }
      const x = `<xf numFmtId="${code === 'General' ? 0 : 164 + i}" fontId="${bold ? 4 : 0}" fillId="0" borderId="${bold ? 2 : 0}" xfId="0" applyNumberFormat="1"${bold ? ' applyFont="1" applyBorder="1"' : ''}/>`;
      let k = xf.indexOf(x); if (k < 0) { xf.push(x); k = xf.length - 1; }
      return k;
    };
    sheets.forEach((s, si) => {
      const cols = s.columns, n = si + 1;
      const st = cols.map((c, i) => (c.num ? styleOf(numberFormat(c, s.rows, i)) : c.date ? styleOf(c.date === 'date' ? 'dd/mm/yyyy' : 'dd/mm/yyyy hh:mm') : 0));
      const stTotal = cols.map((c, i) => (c.num ? styleOf(numberFormat(c, s.rows, i), true) : 4));
      const str = (ref, v, style) => `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xml(String(v).slice(0, 32767))}</t></is></c>`;
      const cell = (v, i, r, style, bold) => {
        if (v == null || v === '') return bold ? `<c r="${colName(i)}${r}" s="${style}"/>` : '';
        const ref = colName(i) + r, c = cols[i] || {};
        if (c.date) { const x = serial(v, c.date !== 'date'); return x == null ? str(ref, v, 0) : `<c r="${ref}" s="${style}"><v>${x}</v></c>`; }
        if (typeof v === 'number') return isFinite(v) ? `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${v}</v></c>` : '';
        if (c.num && v !== '' && !isNaN(v)) return `<c r="${ref}" s="${style}"><v>${Number(v)}</v></c>`;
        return str(ref, typeof v === 'boolean' ? (v ? 'Oui' : 'Non') : v, c.num ? 0 : style);
      };
      const width = cols.map((c, i) => {
        if (c.width) return c.width;
        let w = Math.min(28, String(c.label ?? '').length + 2);
        for (let k = 0; k < s.rows.length && k < 200; k++) { const v = s.rows[k][i]; if (v != null) w = Math.max(w, c.num ? 11 : c.date ? 17 : String(v).length + 2); }
        return Math.min(60, Math.max(9, w));
      });
      const top = [s.title && [s.title, 2], s.subtitle && [s.subtitle, 3]].filter(Boolean);
      const hr = top.length ? top.length + 2 : 1; // header row
      const last = colName(Math.max(0, cols.length - 1));
      const body = function* () {
        yield `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
          + `<sheetViews><sheetView workbookViewId="0"${s.gridLines === false ? ' showGridLines="0"' : ''}${si === 0 ? ' tabSelected="1"' : ''}>${cols.length ? `<pane ySplit="${hr}" topLeftCell="A${hr + 1}" activePane="bottomLeft" state="frozen"/>` : ''}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>`
          + (cols.length ? `<cols>${width.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '') + '<sheetData>'
          + top.map(([t, style], i) => `<row r="${i + 1}">${str(`A${i + 1}`, t, style)}</row>`).join('')
          + (cols.length ? `<row r="${hr}">${cols.map((c, i) => str(colName(i) + hr, c.label ?? '', 1)).join('')}</row>` : '');
        let buf = '';
        for (let k = 0; k < s.rows.length; k++) {
          const r = hr + 1 + k;
          let line = '';
          for (let i = 0; i < cols.length; i++) line += cell(s.rows[k][i], i, r, st[i]);
          buf += `<row r="${r}">${line}</row>`;
          if (buf.length > 262144) { yield buf; buf = ''; }
        }
        if (s.total) { const r = hr + 1 + s.rows.length; buf += `<row r="${r}">${cols.map((c, i) => cell(s.total[i], i, r, stTotal[i], true)).join('')}</row>`; }
        yield buf + '</sheetData>'
          + (cols.length && s.rows.length ? `<autoFilter ref="A${hr}:${last}${hr + s.rows.length}"/>` : '')
          + '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="landscape" fitToHeight="0"/>'
          + (s.image ? '<drawing r:id="rId1"/>' : '') + '</worksheet>';
      };
      files.push({ name: `xl/worksheets/sheet${n}.xml`, data: { [Symbol.iterator]: body } });
      if (s.image) {
        images.push(n);
        const cx = Math.round(s.image.width * 9525), cy = Math.round(s.image.height * 9525), side = cols.length && cols.length <= 8, row = side || !cols.length ? hr : hr + s.rows.length + 2, col = side ? cols.length + 1 : 0; // beside a narrow table, under a wide one
        files.push({ name: `xl/worksheets/_rels/sheet${n}.xml.rels`, data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${n}.xml"/></Relationships>` });
        files.push({ name: `xl/drawings/drawing${n}.xml`, data: `${HEAD}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:oneCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Graphique" descr="${xml(s.title || s.name || 'Graphique')}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>` });
        files.push({ name: `xl/drawings/_rels/drawing${n}.xml.rels`, data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${n}.png"/></Relationships>` });
        files.push({ name: `xl/media/image${n}.png`, data: s.image.data, store: true });
      }
    });
    const styles = `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
      + `<numFmts count="${formats.length}">${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xml(f)}"/>`).join('')}</numFmts>`.replace(/<numFmts count="0"><\/numFmts>/, '')
      + `<fonts count="5"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="14"/><color rgb="FF1F2933"/><name val="Calibri"/><family val="2"/></font><font><i/><sz val="10"/><color rgb="FF637381"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>`
      + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1565C0"/><bgColor indexed="64"/></patternFill></fill></fills>'
      + '<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FF0D47A1"/></bottom><diagonal/></border><border><left/><right/><top style="thin"><color rgb="FF637381"/></top><bottom/><diagonal/></border></borders>'
      + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xf.length}">${xf.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const book = [
      { name: '[Content_Types].xml', data: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}${images.map(n => `<Override PartName="/xl/drawings/drawing${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` },
      { name: '_rels/.rels', data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
      { name: 'docProps/core.xml', data: `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Data Net Visualizer</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>` },
      { name: 'xl/workbook.xml', data: `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
      { name: 'xl/_rels/workbook.xml.rels', data: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>` },
      { name: 'xl/styles.xml', data: styles },
    ];
    return zip([...book, ...files], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  }

  // ------------------------------------------------------------------ CSV / JSON / GeoJSON
  // text starting with = + - @ would run as a formula in a spreadsheet: it gets a leading apostrophe
  const safeCsv = v => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) && isNaN(v.replace(',', '.')) ? `'${v}` : v);
  const csvCell = v => { if (v == null) return ''; const s = String(safeCsv(v)); return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csvText = lines => '\ufeff' + lines.map(l => l.map(csvCell).join(',')).join('\n');
  const csv = lines => new Blob([csvText(lines)], { type: 'text/csv;charset=utf-8' });
  const json = obj => new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' });
  const geojson = features => new Blob([JSON.stringify({ type: 'FeatureCollection', features })], { type: 'application/geo+json' });

  // ------------------------------------------------------------------ PDF (standard Helvetica; text outside Windows-1252 is drawn as an image)
  const unpack = s => { const w = []; for (const t of s.split(' ')) { const [v, n] = t.split('x').map(Number); for (let i = 0; i < (n || 1); i++) w.push(v); } return w; };
  const WIDTHS = {
    F1: unpack('278x2 355 556x2 889 667 191 333x2 389 584 278 333 278x2 556x10 278x2 584x3 556 1015 667x2 722x2 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667x2 611 278x3 469 556 333 556x2 500 556x2 278 556x2 222x2 500 222 833 556x4 333 500 278 556 500 722 500x3 334 260 334 584 350 556 350 222 556 333 1000 556x2 333 1000 667 333 1000 350 611 350x2 222x2 333x2 350 556 1000 333 1000 500 333 944 350 500 667 278 333 556x4 260 556 333 737 370 556 584 333 737 333 400 584 333x3 556 537 278 333x2 365 556 834x3 611 667x6 1000 722 667x4 278x4 722x2 778x5 584 778 722x4 667x2 611 556x6 889 500 556x4 278x4 556x7 584 611 556x4 500 556 500'),
    F2: unpack('278 333 474 556x2 889 722 238 333x2 389 584 278 333 278x2 556x10 333x2 584x3 611 975 722x4 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667x2 611 333 278 333 584 556 333 556 611 556 611 556 333 611x2 278x2 556 278 889 611x4 389 556 333 611 556 778 556x2 500 389 280 389 584 350 556 350 278 556 500 1000 556x2 333 1000 667 333 1000 350 611 350x2 278x2 500x2 350 556 1000 333 1000 556 333 944 350 500 667 278 333 556x4 280 556 333 737 370 556 584 333 737 333 400 584 333x3 611 556 278 333x2 365 556 834x3 611 722x6 1000 722 667x4 278x4 722x2 778x5 584 778 722x4 667x2 611 556x6 889 556x5 278x4 611x7 584 611x5 556 611 556'),
  };
  const CP = new Map([...'€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ'].map((c, i) => [c, 128 + i]).filter(([c]) => c !== '\0'));
  const SWAP = { '\u202f': ' ', '\u00a0': ' ', '\u2009': ' ', '\u2212': '-', '\u2010': '-', '\u2011': '-', '→': '->', '≥': '>=', '≤': '<=', '▲': '+', '▼': '-', '\t': ' ', '\n': ' ', '\r': ' ' };
  // text → Windows-1252 bytes, or null when a character is missing
  function toBytes(text) {
    const out = [];
    for (let ch of String(text)) {
      for (const c of SWAP[ch] ?? ch) {
        const code = c.codePointAt(0);
        if (code >= 32 && code < 127 || code >= 160 && code < 256) out.push(code);
        else if (CP.has(c)) out.push(CP.get(c));
        else return null;
      }
    }
    return out;
  }
  const FONT = 'Helvetica, Arial, "Noto Sans", system-ui, sans-serif';
  class Pdf {
    constructor({ width = 842, height = 595, footer = '' } = {}) { this.W = width; this.H = height; this.footer = footer; this.pages = []; this.images = []; this.texts = new Map(); }
    page() { this.cur = []; this.pages.push(this.cur); return this; }
    op(s) { this.cur.push(s); }
    static rgb(hex) { const n = parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255].map(x => (x / 255).toFixed(3)).join(' '); }
    widthOf(text, size, bold) {
      const b = toBytes(text), W = WIDTHS[bold ? 'F2' : 'F1'];
      if (b) { let w = 0; for (const c of b) w += W[c - 32]; return (w * size) / 1000; }
      const g = (this.ctx ||= document.createElement('canvas').getContext('2d')); g.font = `${bold ? 'bold ' : ''}20px ${FONT}`;
      return (g.measureText(String(text)).width * size) / 20;
    }
    fit(text, max, size, bold) {
      text = String(text);
      if (this.widthOf(text, size, bold) <= max) return text;
      let lo = 0, hi = text.length;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.widthOf(text.slice(0, mid) + '…', size, bold) <= max) lo = mid; else hi = mid - 1; }
      return lo ? text.slice(0, lo) + '…' : '';
    }
    wrap(text, max, size, bold, lines = 3) {
      const out = []; let line = '';
      for (const w of String(text).split(/\s+/)) {
        const t = line ? line + ' ' + w : w;
        if (line && this.widthOf(t, size, bold) > max) { out.push(line); line = w; } else line = t;
      }
      if (line) out.push(line);
      if (out.length > lines) { out.length = lines; out[lines - 1] += '…'; }
      return out.map(l => this.fit(l, max, size, bold));
    }
    // y is measured from the top of the page (baseline)
    text(text, x, y, { size = 10, bold = false, color = '#1f2933', align = 'left' } = {}) {
      text = String(text); if (!text) return;
      const w = align === 'left' ? 0 : this.widthOf(text, size, bold);
      if (align === 'right') x -= w; else if (align === 'center') x -= w / 2;
      const b = toBytes(text);
      if (b) return this.op(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${Pdf.rgb(color)} rg ${x.toFixed(2)} ${(this.H - y).toFixed(2)} Td <${b.map(c => c.toString(16).padStart(2, '0')).join('')}> Tj ET`);
      // characters outside the standard fonts (ɛ, ŋ, Arabic…): the text becomes a small transparent image
      const key = `${text}|${size}|${bold}|${color}`;
      let t = this.texts.get(key);
      if (!t) {
        const k = 4, c = document.createElement('canvas'), ww = this.widthOf(text, size, bold);
        c.width = Math.max(1, Math.ceil((ww + 2) * k)); c.height = Math.ceil(size * 1.5 * k);
        const g = c.getContext('2d'); g.scale(k, k); g.font = `${bold ? 'bold ' : ''}${size}px ${FONT}`; g.fillStyle = color; g.textBaseline = 'alphabetic'; g.fillText(text, 0, size * 1.1);
        t = { img: this.addRgba(c), w: c.width / k, h: c.height / k }; this.texts.set(key, t);
      }
      this.op(`q ${t.w.toFixed(2)} 0 0 ${t.h.toFixed(2)} ${x.toFixed(2)} ${(this.H - y - (t.h - size * 1.1)).toFixed(2)} cm /I${t.img} Do Q`);
    }
    rect(x, y, w, h, { fill, stroke, line = 0.5 } = {}) {
      if (fill) this.op(`${Pdf.rgb(fill)} rg ${x.toFixed(2)} ${(this.H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
      if (stroke) this.op(`${Pdf.rgb(stroke)} RG ${line} w ${x.toFixed(2)} ${(this.H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
    }
    line(x1, y1, x2, y2, color = '#dfe3e8', w = 0.5) { this.op(`${Pdf.rgb(color)} RG ${w} w ${x1.toFixed(2)} ${(this.H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(this.H - y2).toFixed(2)} l S`); }
    addRgba(canvas) {
      const { width, height } = canvas, d = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      const rgb = new Uint8Array(width * height * 3), a = new Uint8Array(width * height);
      for (let i = 0, j = 0; i < a.length; i++) { rgb[j++] = d[i * 4]; rgb[j++] = d[i * 4 + 1]; rgb[j++] = d[i * 4 + 2]; a[i] = d[i * 4 + 3]; }
      this.images.push({ width, height, rgb, alpha: a }); return this.images.length;
    }
    // canvas drawn in the box, keeping its proportions
    async image(canvas, x, y, w, h) {
      const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', 0.93));
      this.images.push({ width: canvas.width, height: canvas.height, jpeg: new Uint8Array(await blob.arrayBuffer()) });
      const k = Math.min(w / canvas.width, h / canvas.height), iw = canvas.width * k, ih = canvas.height * k;
      this.op(`q ${iw.toFixed(2)} 0 0 ${ih.toFixed(2)} ${(x + (w - iw) / 2).toFixed(2)} ${(this.H - y - ih - (h - ih) / 2).toFixed(2)} cm /I${this.images.length} Do Q`);
    }
    // Table in a box. cells: strings already formatted. Returns the number of rows drawn.
    tableBlock(t, x, y, w, h, { size = 8.5, from = 0, widths = null } = {}) {
      const pad = 4, rh = size * 1.75, cols = t.columns, ws = widths || this.columnWidths(t, w, size);
      const heads = cols.map((c, i) => this.wrap(c.label, ws[i] - 2 * pad, size, true, 3));
      const hh = Math.max(...heads.map(l => l.length), 1) * size * 1.2 + 6;
      this.rect(x, y, ws.reduce((a, b) => a + b, 0), hh, { fill: '#1565c0' });
      let cx = x;
      cols.forEach((c, i) => { heads[i].forEach((l, k) => this.text(l, c.num ? cx + ws[i] - pad : cx + pad, y + size + 3 + k * size * 1.2, { size, bold: true, color: '#ffffff', align: c.num ? 'right' : 'left' })); cx += ws[i]; });
      let cy = y + hh, n = 0;
      const all = t.total ? [...t.rows, t.total] : t.rows;
      for (let r = from; r < all.length && cy + rh <= y + h; r++, n++) {
        const isTotal = t.total && r === all.length - 1;
        if (isTotal || n % 2) this.rect(x, cy, ws.reduce((a, b) => a + b, 0), rh, { fill: isTotal ? '#e3eefb' : '#f6f8fa' });
        cx = x;
        all[r].forEach((v, i) => { if (v !== '' && v != null) this.text(this.fit(v, ws[i] - 2 * pad, size, isTotal), cols[i].num ? cx + ws[i] - pad : cx + pad, cy + rh - size * 0.55, { size, bold: isTotal, align: cols[i].num ? 'right' : 'left' }); cx += ws[i]; });
        cy += rh;
      }
      this.line(x, cy, x + ws.reduce((a, b) => a + b, 0), cy, '#c4cdd5');
      this.lastY = cy;
      return n;
    }
    columnWidths(t, w, size) {
      const want = t.columns.map((c, i) => {
        let m = Math.min(this.widthOf(c.label, size, true), c.num ? 90 : 160);
        const all = t.total ? [...t.rows.slice(0, 300), t.total] : t.rows.slice(0, 300);
        for (const r of all) if (r[i] != null) m = Math.max(m, Math.min(this.widthOf(r[i], size, false), 220));
        return Math.max(m + 10, 34);
      });
      const sum = want.reduce((a, b) => a + b, 0);
      return sum > w ? want.map(x => (x * w) / sum) : want.map(x => Math.min(x * (w / sum), x * 1.6));
    }
    // Whole table over as many pages as needed. Wide tables are cut in blocks of columns, the first one repeated.
    table(t, { title = '', y = 0, size = 8.5 } = {}) {
      const M = 36, w = this.W - 2 * M, bottom = this.H - 34;
      const want = this.columnWidths(t, 1e9, size).map(x => x / 1.6);
      const keep = t.columns.findIndex(c => c.num), lead = Math.max(1, keep < 0 ? 1 : Math.min(keep, 3));
      const blocks = []; let block = [], used = 0;
      const leadW = want.slice(0, lead).reduce((a, b) => a + Math.min(b, 200), 0);
      for (let i = lead; i < t.columns.length; i++) { const cw = Math.min(want[i], 140); if (block.length && leadW + used + cw > w) { blocks.push(block); block = []; used = 0; } block.push(i); used += cw; }
      blocks.push(block);
      const leads = Array.from({ length: Math.min(lead, t.columns.length) }, (_, i) => i);
      blocks.forEach((b, bi) => {
        const idx = [...leads, ...b], sub = { columns: idx.map(i => t.columns[i]), rows: t.rows.map(r => idx.map(i => r[i])), total: t.total && idx.map(i => t.total[i]) };
        const count = sub.rows.length + (sub.total ? 1 : 0), widths = this.columnWidths(sub, w, size);
        let from = 0, top = y && !bi ? y : 0;
        do {
          if (!top) { this.page(); top = 40; if (title) { this.text(this.fit(title + (blocks.length > 1 ? ` (colonnes ${bi + 1}/${blocks.length})` : ''), w, 11, true), M, 38, { size: 11, bold: true }); top = 50; } }
          const n = this.tableBlock(sub, M, top, w, bottom - top, { size, from, widths });
          if (!n && top <= 50) break; // cannot happen with real sizes; avoids an endless loop
          from += n; top = 0;
        } while (from < count);
      });
    }
    async blob(meta = {}) {
      const objs = [], add = (head, data) => { objs.push([head, data]); return objs.length; };
      const z = canDeflate('deflate');
      const stream = async (dict, bytes, raw) => (raw || !z ? add(`<<${dict}/Length ${bytes.length}>>`, bytes) : await (async () => { const d = await deflate('deflate', [bytes]); return add(`<<${dict}/Filter/FlateDecode/Length ${d.length}>>`, d); })());
      const n = this.pages.length;
      this.pages.forEach((p, i) => { this.cur = p; this.line(36, this.H - 26, this.W - 36, this.H - 26); this.text(this.fit(this.footer, this.W - 160, 8), 36, this.H - 14, { size: 8, color: '#637381' }); this.text(`${i + 1} / ${n}`, this.W - 36, this.H - 14, { size: 8, color: '#637381', align: 'right' }); });
      add('<</Type/Catalog/Pages 2 0 R/Lang(fr-FR)>>'); add(''); // 1 catalog, 2 pages (filled below)
      const f1 = add('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'), f2 = add('<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold/Encoding/WinAnsiEncoding>>');
      const xo = [];
      for (const [i, im] of this.images.entries()) {
        const size = `/Type/XObject/Subtype/Image/Width ${im.width}/Height ${im.height}/BitsPerComponent 8`;
        if (im.jpeg) xo.push(`/I${i + 1} ${await stream(`${size}/ColorSpace/DeviceRGB/Filter/DCTDecode`, im.jpeg, true)} 0 R`);
        else { const a = await stream(`${size}/ColorSpace/DeviceGray`, im.alpha); xo.push(`/I${i + 1} ${await stream(`${size}/ColorSpace/DeviceRGB/SMask ${a} 0 R`, im.rgb)} 0 R`); }
      }
      const res = add(`<</Font<</F1 ${f1} 0 R/F2 ${f2} 0 R>>/XObject<<${xo.join('')}>>>>`);
      const kids = [];
      for (const p of this.pages) { const c = await stream('', enc.encode(p.join('\n'))); kids.push(add(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${this.W} ${this.H}]/Resources ${res} 0 R/Contents ${c} 0 R>>`)); }
      objs[1][0] = `<</Type/Pages/Kids[${kids.map(k => `${k} 0 R`).join(' ')}]/Count ${kids.length}>>`;
      const hex = s => '<FEFF' + [...String(s)].flatMap(c => { const u = c.codePointAt(0) > 0xffff ? [c.charCodeAt(0), c.charCodeAt(1)] : [c.charCodeAt(0)]; return u.map(x => x.toString(16).padStart(4, '0')); }).join('') + '>';
      const d = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const info = add(`<</Title ${hex(meta.title || '')}/Author ${hex(meta.author || '')}/Creator(Data Net Visualizer)/Producer(Data Net Visualizer)/CreationDate(D:${d}Z)>>`);
      const parts = [enc.encode('%PDF-1.5\n'), new Uint8Array([37, 226, 227, 207, 211, 10])]; let pos = 15; const at = [];
      const push = b => { parts.push(b); pos += b.length; };
      objs.forEach(([h, data], i) => { at.push(pos); push(enc.encode(`${i + 1} 0 obj\n${h}\n${data ? 'stream\n' : ''}`)); if (data) { push(data); push(enc.encode('\nendstream\n')); } push(enc.encode('endobj\n')); });
      const start = pos;
      push(enc.encode(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objs.length + 1}/Root 1 0 R/Info ${info} 0 R>>\nstartxref\n${start}\n%%EOF`));
      return new Blob(parts, { type: 'application/pdf' });
    }
  }

  // table of numbers → table of formatted texts (what the PDF prints)
  function textTable(t, fmtOf) {
    const f = t.columns.map(c => (c.num ? fmtOf(c) : v => (v == null ? '' : String(v))));
    const line = r => r.map((v, i) => (typeof v === 'number' || t.columns[i].num ? (v == null || v === '' ? '' : f[i](v)) : v == null ? '' : String(v)));
    return { columns: t.columns, rows: t.rows.map(line), total: t.total && line(t.total) };
  }

  const fileName = (base, ext) => (String(base || 'visualisation').normalize('NFC').replace(/[^\p{L}\p{N}\- ]+/gu, ' ').trim().replace(/\s+/g, '_').slice(0, 80) || 'visualisation') + '.' + ext;
  function saveBlob(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000); }

  const api = { xlsx, csv, csvText, json, geojson, Pdf, textTable, fileName, saveBlob, serial };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DNVExport = api;
})(typeof window !== 'undefined' ? window : globalThis);
