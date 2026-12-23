/* Data Net Visualizer — draws a model computed by engine.js (ECharts, Leaflet or HTML).
   DNVCharts.draw(container, model) → { chart, map, resize(), dispose(), toCanvas(scale) }
   Used by the explorer and by the dashboards: the drawing never needs the records. */
(function (root) {
  'use strict';
  const { formatters, fieldFormatters, SEP } = root.DNVEngine;
  const PALETTE = ['#1565c0', '#f57c00', '#2e7d32', '#c62828', '#6a1b9a', '#00838f', '#ad1457', '#5d4037', '#9e9d24', '#455a64'];
  const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const BLUES = ['#e3eefb', '#64a0e3', '#1565c0', '#0b2e59'];
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const niceCeil = x => { if (!(x > 0)) return 1; const p = 10 ** Math.floor(Math.log10(x)); return Math.ceil(x / p) * p; };
  const legendBottom = show => ({ show, type: 'scroll', bottom: 0 });
  const maxOf = (list, start) => { let m = start; for (const v of list) if (v != null && v > m) m = v; return m; };

  // ------------------------------------------------------------------ ECharts options, one per family
  function cartesian(m, F) {
    const t = m.type;
    const horizontal = t === 'bar' || t === 'stackedBar';
    const stack = t.startsWith('stacked') || t === 'area' ? 'total' : undefined;
    const type = t === 'line' || t === 'area' ? 'line' : 'bar';
    const series = m.series.map((name, j) => ({
      name, type, stack, data: m.matrix.map(r => r[j]),
      label: { show: m.opts.showValues, formatter: p => F.fmt(p.value), position: stack ? 'inside' : horizontal ? 'right' : 'top', fontSize: 11 },
      areaStyle: t === 'area' ? { opacity: 0.6 } : undefined, symbolSize: 6, barMaxWidth: 48, emphasis: { focus: 'series' },
    }));
    const cat = { type: 'category', data: m.cats, axisLabel: { interval: 0, rotate: !horizontal && m.cats.length > 8 ? 40 : 0, width: 150, overflow: 'truncate' } };
    const valAx = { type: 'value', axisLabel: { formatter: v => F.compact(v) } };
    return { option: {
      tooltip: { trigger: 'axis', axisPointer: { type: type === 'bar' ? 'shadow' : 'line' }, valueFormatter: F.fmt },
      legend: legendBottom(series.length > 1),
      grid: { left: 12, right: 24, top: 24, bottom: series.length > 1 ? 44 : 16, containLabel: true },
      xAxis: horizontal ? valAx : { ...cat, boundaryGap: type === 'bar' }, yAxis: horizontal ? { ...cat, inverse: true } : valAx,
      series,
    } };
  }

  function pie(m, F) {
    const rose = m.type === 'rose';
    return { option: {
      tooltip: { trigger: 'item', formatter: p => `${esc(p.name)}<br><b>${F.fmt(p.value)}</b> (${p.percent} %)` },
      legend: legendBottom(true),
      series: [{
        type: 'pie', radius: rose ? ['12%', '72%'] : ['35%', '68%'], roseType: rose ? 'area' : undefined,
        itemStyle: { borderColor: '#fff', borderWidth: 2, borderRadius: rose ? 4 : 0 },
        data: m.cats.map((name, i) => ({ name, value: m.rowTotals[i] })),
        label: { formatter: m.opts.showValues ? '{b} : {d} %' : '{b}' },
      }],
    } };
  }

  // compact (dashboard tile): thinner ring, no graduation under the value
  function gauge(m, F, compact) {
    const v = m.value, target = m.opts.target, k = compact ? 0.7 : 1;
    const max = target || (m.measure.agg === 'pct' ? 100 : niceCeil(v * 1.2));
    return { option: {
      series: [{
        type: 'gauge', min: 0, max, startAngle: 210, endAngle: -30, radius: '88%', center: ['50%', '58%'],
        progress: { show: true, width: 20 * k, roundCap: true }, axisLine: { roundCap: true, lineStyle: { width: 20 * k, color: [[1, '#e6ebf1']] } },
        pointer: { show: !compact, length: '55%', width: 5, itemStyle: { color: '#263238' } }, anchor: { show: !compact, size: 12, itemStyle: { color: '#263238' } },
        splitNumber: 5, axisTick: { show: !compact, distance: -28, length: 5, lineStyle: { color: '#919eab' } }, splitLine: { show: !compact, distance: -32, length: 12, lineStyle: { color: '#919eab' } },
        axisLabel: { show: !compact, distance: 44, color: '#637381', fontSize: 11, formatter: x => F.compact(x) },
        title: { offsetCenter: [0, compact ? '78%' : '72%'], fontSize: compact ? 12 : 13, color: '#637381' },
        detail: { valueAnimation: true, offsetCenter: [0, compact ? '0%' : '40%'], fontSize: compact ? 30 : 34, fontWeight: 700, color: '#1f2933', formatter: x => F.fmt(x) },
        data: [{ value: v, name: m.measure.label + (target ? `  ·  ${Math.round((v / target) * 100)} % de la cible (${F.fmt(target)})` : '') }],
      }],
    } };
  }

  function heatmap(m, F) {
    const cells = []; let mn = Infinity, mx = -Infinity;
    m.matrix.forEach((row, i) => row.forEach((v, j) => { if (v == null) return; cells.push([j, i, v]); mn = Math.min(mn, v); mx = Math.max(mx, v); }));
    // dark text on light cells, white text on dark cells
    const items = cells.map(c => ({ value: c, label: { color: mx > mn && (c[2] - mn) / (mx - mn) > 0.5 ? '#fff' : '#1f2933' } }));
    return { height: Math.max(380, m.cats.length * 30 + 130), option: {
      tooltip: { formatter: p => `${esc(m.cats[p.value[1]])}${SEP}${esc(m.series[p.value[0]])}<br><b>${F.fmt(p.value[2])}</b>` },
      grid: { left: 12, right: 24, top: 12, bottom: 64, containLabel: true },
      xAxis: { type: 'category', data: m.series, splitArea: { show: true }, axisLabel: { interval: 0, rotate: m.series.length > 8 ? 40 : 0, width: 120, overflow: 'truncate' } },
      yAxis: { type: 'category', data: m.cats, inverse: true, splitArea: { show: true }, axisLabel: { width: 160, overflow: 'truncate' } },
      visualMap: { min: mn === Infinity ? 0 : mn, max: mx === -Infinity ? 1 : mx, calculable: true, orient: 'horizontal', left: 'center', bottom: 0, itemWidth: 12, inRange: { color: BLUES }, formatter: v => F.compact(v) },
      series: [{
        type: 'heatmap', data: items,
        label: { show: m.opts.showValues || cells.length <= 160, formatter: p => F.fmt(p.value[2]), fontSize: 12, fontWeight: 600 },
        itemStyle: { borderColor: '#fff', borderWidth: 1 }, emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0,0,0,.3)' } },
      }],
    } };
  }

  const pathTooltip = F => p => `${(p.treePathInfo || []).slice(1).map(x => esc(x.name)).join(' › ')}<br><b>${F.fmt(p.value)}</b>`;
  function treemap(m, F) {
    return { height: 460, option: {
      tooltip: { formatter: pathTooltip(F) },
      series: [{
        type: 'treemap', name: m.measure.label, data: m.tree, roam: false, nodeClick: 'zoomToNode', leafDepth: m.depth > 2 ? 2 : undefined,
        top: 8, left: 4, right: 4, bottom: 34, breadcrumb: { show: true, bottom: 4 },
        label: { show: true, formatter: p => `${p.name}\n${F.fmt(p.value)}`, fontSize: 12, lineHeight: 16 },
        upperLabel: { show: m.depth > 1, height: 22, color: '#fff', fontWeight: 600 },
        levels: [
          { itemStyle: { borderColor: '#fff', borderWidth: 3, gapWidth: 3 } },
          { colorSaturation: [0.35, 0.6], itemStyle: { borderColorSaturation: 0.6, gapWidth: 2, borderWidth: 2 } },
          { colorSaturation: [0.3, 0.5], itemStyle: { borderColorSaturation: 0.7, gapWidth: 1, borderWidth: 1 } },
        ],
      }],
    } };
  }
  function sunburst(m, F) {
    return { height: 480, option: {
      tooltip: { formatter: pathTooltip(F) },
      series: [{
        type: 'sunburst', name: m.measure.label, data: m.tree, radius: ['10%', '92%'], sort: null, nodeClick: 'rootToNode',
        itemStyle: { borderColor: '#fff', borderWidth: 1.5 }, emphasis: { focus: 'ancestor' },
        label: { rotate: 'radial', minAngle: 6, overflow: 'truncate', width: 90, fontSize: 11, formatter: p => m.opts.showValues ? `${p.name} ${F.fmt(p.value)}` : p.name },
      }],
    } };
  }

  function funnel(m, F) {
    const items = m.cats.map((name, i) => ({ name, value: m.rowTotals[i] })).filter(x => x.value > 0);
    if (!items.length) return null;
    return { height: Math.max(380, items.length * 42 + 40), option: {
      tooltip: { trigger: 'item', formatter: p => `${esc(p.name)}<br><b>${F.fmt(p.value)}</b>` },
      series: [{
        type: 'funnel', left: '12%', right: '12%', top: 16, bottom: 16, minSize: '6%', sort: 'descending', gap: 2,
        label: { show: true, position: 'inside', formatter: p => `${p.name}  ${F.fmt(p.value)}`, color: '#fff', fontSize: 12, textBorderColor: 'rgba(0,0,0,.25)', textBorderWidth: 2 },
        itemStyle: { borderColor: '#fff', borderWidth: 1 }, data: items,
      }],
    } };
  }

  function radar(m) {
    const cats = m.cats.slice(0, 30), mx = maxOf(m.matrix.flat(), 1) * 1.1;
    return { height: 460, option: {
      tooltip: { trigger: 'item' },
      legend: legendBottom(m.series.length > 1),
      radar: { indicator: cats.map(name => ({ name, max: mx })), radius: '66%', center: ['50%', '48%'], axisName: { color: '#454f5b', fontSize: 12 }, splitArea: { areaStyle: { color: ['#fff', '#f6f8fa'] } } },
      series: [{ type: 'radar', symbolSize: 5, data: m.series.map((n, j) => ({ name: n, value: cats.map((_, i) => m.matrix[i][j] ?? 0), areaStyle: { opacity: 0.12 } })) }],
    } };
  }

  function boxplot(m) {
    const G = fieldFormatters(m.field.format), F = G.fmt, many = m.boxSeries.length > 1;
    const series = [];
    m.boxSeries.forEach((s, j) => {
      const color = PALETTE[j % PALETTE.length];
      series.push({ name: s.name, type: 'boxplot', data: s.boxes.map(b => b || { value: [] }), itemStyle: { color: color + '33', borderColor: color, borderWidth: 1.5 } });
      if (s.outliers.length) series.push({ name: s.name, type: 'scatter', data: s.outliers, symbolSize: 5, itemStyle: { color, opacity: 0.6 } });
    });
    return { option: {
      tooltip: {
        trigger: 'item', formatter: p => {
          if (p.seriesType === 'scatter') return `${esc(m.cats[p.value[0]])}<br>Valeur atypique : <b>${F(p.value[1])}</b>`;
          const d = p.data; if (!d.value.length) return '';
          return `${esc(p.name)}${many ? SEP + esc(p.seriesName) : ''}<br>Max : ${F(d.value[4])}<br>Q3 : ${F(d.value[3])}<br><b>Médiane : ${F(d.value[2])}</b><br>Q1 : ${F(d.value[1])}<br>Min : ${F(d.value[0])}<br>Moyenne : ${F(d.mean)} · n = ${d.n.toLocaleString('fr-FR')}`;
        },
      },
      legend: legendBottom(many),
      grid: { left: 12, right: 24, top: 24, bottom: many ? 44 : 16, containLabel: true },
      xAxis: { type: 'category', data: m.cats, axisLabel: { interval: 0, rotate: m.cats.length > 8 ? 40 : 0, width: 140, overflow: 'truncate' } },
      yAxis: { type: 'value', name: m.field.label, nameTextStyle: { align: 'left' }, scale: true, axisLabel: { formatter: v => G.compact(v) } },
      series,
    } };
  }

  function histogram(m) {
    const many = m.counts.length > 1;
    const series = m.counts.map(s => ({ name: s.name, type: 'bar', stack: 'h', data: s.values, barCategoryGap: '6%', emphasis: { focus: 'series' }, label: { show: m.opts.showValues && !many, position: 'top', fontSize: 11 } }));
    return { option: {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: legendBottom(many),
      grid: { left: 12, right: 24, top: 30, bottom: many ? 66 : 40, containLabel: true },
      xAxis: { type: 'category', data: m.cats, name: m.field.label, nameLocation: 'middle', nameGap: m.cats.length > 12 ? 52 : 28, axisLabel: { rotate: m.cats.length > 12 ? 40 : 0 } },
      yAxis: { type: 'value', name: 'Nombre', nameTextStyle: { align: 'left' } },
      series,
    } };
  }

  function scatter(m) {
    const X = fieldFormatters(m.x.format), Y = fieldFormatters(m.y.format);
    const n = m.groups.reduce((a, g) => a + g.points.length, 0);
    const series = m.groups.map(g => ({ name: g.name, type: 'scatter', data: g.points, symbolSize: 7, itemStyle: { opacity: 0.6 }, large: n > 5000 }));
    if (m.trend) series.push({ name: `Tendance (R² = ${m.trend.r2.toLocaleString('fr-FR', { maximumFractionDigits: 2 })})`, type: 'line', data: m.trend.line, symbol: 'none', lineStyle: { type: 'dashed', width: 2, color: '#263238' }, itemStyle: { color: '#263238' }, tooltip: { show: false }, z: 5 });
    return { option: {
      tooltip: { trigger: 'item', formatter: p => `${esc(p.seriesName)}<br>${esc(m.x.label)} : <b>${X.fmt(p.value[0])}</b><br>${esc(m.y.label)} : <b>${Y.fmt(p.value[1])}</b>` },
      legend: legendBottom(true),
      grid: { left: 16, right: 28, top: 36, bottom: 60, containLabel: true },
      xAxis: { type: 'value', name: m.x.label, nameLocation: 'middle', nameGap: 28, scale: true, axisLabel: { formatter: v => X.compact(v) } },
      yAxis: { type: 'value', name: m.y.label, nameTextStyle: { align: 'left' }, scale: true, axisLabel: { formatter: v => Y.compact(v) } },
      series,
    } };
  }

  function calendar(m, F) {
    const years = [...new Set(m.points.map(p => p[0].slice(0, 4)))].sort().slice(-3);
    const max = maxOf(m.points.map(p => p[1]), -Infinity);
    const fmtDay = d => new Date(d + 'T00:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return { height: years.length * 165 + 80, option: {
      tooltip: { formatter: p => `${esc(fmtDay(p.value[0]))}<br><b>${F.fmt(p.value[1])}</b>` },
      visualMap: { min: 0, max, calculable: true, orient: 'horizontal', left: 'center', top: 0, itemWidth: 12, inRange: { color: BLUES }, formatter: v => F.compact(v) },
      calendar: years.map((y, i) => ({
        range: y, top: 64 + i * 165, left: 48, right: 16, cellSize: ['auto', 15],
        itemStyle: { borderWidth: 2, borderColor: '#fff', color: '#f4f6f8' }, splitLine: { lineStyle: { color: '#c4cdd5', width: 1 } },
        yearLabel: { color: '#637381', fontSize: 14 }, dayLabel: { firstDay: 1, nameMap: ['D', 'L', 'M', 'M', 'J', 'V', 'S'], fontSize: 10, color: '#919eab' },
        monthLabel: { nameMap: MONTHS_FR, fontSize: 11, color: '#637381' },
      })),
      series: years.map((y, i) => ({ type: 'heatmap', coordinateSystem: 'calendar', calendarIndex: i, data: m.points.filter(p => p[0].startsWith(y)) })),
    } };
  }

  function sankey(m, F) {
    const L = new Map(m.nodes.map(n => [n.id, n.label]));
    return { height: Math.max(420, Math.min(900, m.nodes.length * 26)), option: {
      title: { text: m.steps.join('   →   '), left: 'center', top: 0, textStyle: { fontSize: 12, color: '#637381', fontWeight: 'normal' } },
      tooltip: {
        trigger: 'item', formatter: p => p.dataType === 'edge'
          ? `${esc(L.get(p.data.source))} → ${esc(L.get(p.data.target))}<br><b>${F.fmt(p.data.value)}</b>`
          : `${esc(L.get(p.name))}<br><b>${F.fmt(p.value)}</b>`,
      },
      series: [{
        type: 'sankey', left: 16, right: 150, top: 32, bottom: 12, nodeAlign: 'justify', nodeGap: 10, draggable: true, animationDuration: 400, layoutIterations: 0,
        data: m.nodes.map(n => ({ name: n.id })), links: m.links.map(l => ({ ...l })), emphasis: { focus: 'adjacency' },
        lineStyle: { color: 'gradient', curveness: 0.5, opacity: 0.35 },
        label: { formatter: p => L.get(p.name) + (m.opts.showValues ? ` (${F.fmt(p.value)})` : ''), fontSize: 12, color: '#1f2933' },
      }],
    } };
  }

  const OPTIONS = { pie, rose: pie, gauge, heatmap, treemap, sunburst, funnel, radar, boxplot, histogram, scatter, calendar, sankey };
  const BASE = { color: PALETTE, animationDuration: 300, animationDurationUpdate: 200, textStyle: { fontFamily: FONT } };
  // full ECharts option of a model (null: not an ECharts type, or nothing to draw)
  function optionOf(m, compact) {
    if (m.empty || ['pivot', 'single', 'bigNumberTrend', 'map'].includes(m.type)) return null;
    const r = (OPTIONS[m.type] || cartesian)(m, formatters(m.measure), compact);
    return r && { height: r.height, option: { ...BASE, ...r.option } };
  }

  // ------------------------------------------------------------------ HTML types
  function pivotHtml(m, F) {
    let h = '<table class="pivot"><thead><tr><th>' + esc(m.rowHeads.join(SEP)) + '</th>';
    for (const c of m.series) h += `<th>${esc(c)}</th>`;
    if (m.hasSeries) h += '<th>Total</th>';
    h += '</tr></thead><tbody>';
    const max = maxOf(m.matrix.flat(), 1);
    m.cats.forEach((cat, i) => {
      h += `<tr><th>${esc(cat)}</th>`;
      m.matrix[i].forEach(v => {
        const a = v == null ? 0 : (v / max) * 0.35;
        h += `<td style="background:rgba(21,101,192,${a.toFixed(3)})">${F.fmt(v)}</td>`;
      });
      if (m.hasSeries) h += `<td class="total">${F.fmt(m.rowTotals[i])}</td>`;
      h += '</tr>';
    });
    h += '<tr class="total"><th>Total</th>';
    (m.hasSeries ? m.colTotals : [m.grandTotal]).forEach(v => (h += `<td>${F.fmt(v)}</td>`));
    if (m.hasSeries) h += `<td>${F.fmt(m.grandTotal)}</td>`;
    return h + '</tr></tbody></table>';
  }
  function trendParts(m) {
    const vals = m.rowTotals, last = vals[vals.length - 1], prev = vals.length > 1 ? vals[vals.length - 2] : null;
    return { last, lastKey: m.cats.at(-1), prevKey: m.cats.at(-2), delta: prev ? ((last - prev) / Math.abs(prev)) * 100 : null };
  }
  const trendDelta = (t, up = '▲', down = '▼') => (t.delta == null ? '' : `${t.delta >= 0 ? up : down} ${Math.abs(t.delta).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} % par rapport à ${t.prevKey}`);
  const sparkOption = (m, F) => ({
    ...BASE,
    grid: { left: 28, right: 28, top: 10, bottom: 4, containLabel: true },
    tooltip: { trigger: 'axis', valueFormatter: F.fmt },
    xAxis: { type: 'category', data: m.cats, boundaryGap: false, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: '#919eab', fontSize: 11, hideOverlap: true } },
    yAxis: { type: 'value', show: false, scale: true },
    series: [{ type: 'line', data: m.rowTotals, smooth: true, symbol: 'none', lineStyle: { width: 2.5 }, areaStyle: { opacity: 0.12 } }],
  });

  const message = text => `<div class="single"><span class="sub">${esc(text)}</span></div>`;

  // ------------------------------------------------------------------ map
  function drawMap(el, m) {
    const box = document.createElement('div'); box.className = 'map'; el.appendChild(box);
    const map = L.map(box, { preferCanvas: m.points.length > 2000 });
    // crossOrigin: the tiles can then be copied into an image (PNG / PDF export)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: 'anonymous', attribution: '&copy; OpenStreetMap' }).addTo(map);
    const color = i => PALETTE[i % PALETTE.length];
    for (const [lat, lon, c, id, who] of m.points) {
      L.circleMarker([lat, lon], { radius: 5, weight: 1, color: '#fff', fillColor: color(c), fillOpacity: 0.85 })
        .bindPopup(`<b>${esc(m.cats[c])}</b>${id ? `<br>${esc(id)}` : ''}${who ? `<br>${esc(who)}` : ''}`).addTo(map);
    }
    if (m.points.length) map.fitBounds(m.points.map(p => [p[0], p[1]]), { padding: [20, 20] }); else map.setView([13.5, 8.9], 6);
    const legend = L.control({ position: 'bottomright' });
    legend.onAdd = () => {
      const d = L.DomUtil.create('div', 'map-legend');
      d.innerHTML = `<b>${m.points.length.toLocaleString('fr-FR')} points</b><br>` + m.cats.map((k, i) => `<span style="color:${color(i)}">●</span> ${esc(k)}`).join('<br>');
      return d;
    };
    legend.addTo(map);
    return { map, box };
  }
  // The visible part of the map as an image: tiles, then points, legend and attribution
  function mapCanvas(map, box, m, scale) {
    const w = box.clientWidth, h = box.clientHeight, c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    const paint = withTiles => {
      const g = c.getContext('2d');
      g.setTransform(scale, 0, 0, scale, 0, 0);
      g.fillStyle = '#eef1f4'; g.fillRect(0, 0, w, h);
      const o = box.getBoundingClientRect();
      if (withTiles) for (const img of box.querySelectorAll('.leaflet-tile-loaded')) { const r = img.getBoundingClientRect(); try { g.drawImage(img, r.left - o.left, r.top - o.top, r.width, r.height); } catch { /* tile not ready */ } }
      for (const [lat, lon, k] of m.points) {
        const p = map.latLngToContainerPoint([lat, lon]);
        if (p.x < -6 || p.y < -6 || p.x > w + 6 || p.y > h + 6) continue;
        g.beginPath(); g.arc(p.x, p.y, 5, 0, 7); g.fillStyle = PALETTE[k % PALETTE.length]; g.globalAlpha = 0.85; g.fill(); g.globalAlpha = 1; g.strokeStyle = '#fff'; g.lineWidth = 1; g.stroke();
      }
      g.font = `12px ${FONT}`; g.textBaseline = 'middle';
      const rows = [`${m.points.length.toLocaleString('fr-FR')} points`, ...m.cats.slice(0, 14)];
      const lw = Math.max(...rows.map(t => g.measureText(t).width)) + 34, lh = rows.length * 17 + 10;
      g.fillStyle = 'rgba(255,255,255,.93)'; g.fillRect(w - lw - 10, h - lh - 26, lw, lh);
      rows.forEach((t, i) => { const y = h - lh - 26 + 13 + i * 17; if (i) { g.fillStyle = PALETTE[(i - 1) % PALETTE.length]; g.beginPath(); g.arc(w - lw + 2, y, 4.5, 0, 7); g.fill(); } g.fillStyle = '#1f2933'; g.fillText(t, w - lw + (i ? 14 : -2), y); });
      if (withTiles) { g.fillStyle = 'rgba(255,255,255,.8)'; g.fillRect(w - 128, h - 18, 128, 18); g.fillStyle = '#333'; g.font = `11px ${FONT}`; g.fillText('© OpenStreetMap', w - 118, h - 9); }
    };
    paint(true);
    try { c.getContext('2d').getImageData(0, 0, 1, 1); } catch { c.width = w * scale; paint(false); } // tiles without CORS: points only
    return c;
  }

  const loadImage = src => new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = src; });
  async function chartCanvas(chart, scale) {
    const img = await loadImage(chart.getDataURL({ type: 'png', pixelRatio: scale, backgroundColor: '#fff' }));
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    return c;
  }
  // KPI as an image: big value, label, trend
  async function kpiCanvas(m, F, spark, scale) {
    const trend = m.type === 'bigNumberTrend', w = trend ? 640 : 520, h = trend ? 430 : 230, c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    const g = c.getContext('2d'); g.scale(scale, scale);
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.textAlign = 'center'; g.textBaseline = 'middle';
    const text = (s, y, font, color) => { g.font = `${font} ${FONT}`; g.fillStyle = color; g.fillText(s, w / 2, y, w - 40); };
    if (m.type === 'single') { text(F.fmt(m.value) || '—', h / 2 - 18, '700 84px', '#1565c0'); text(`${m.measure.label} · ${m.count.toLocaleString('fr-FR')} enregistrements`, h / 2 + 52, '20px', '#637381'); return c; }
    const t = trendParts(m);
    text(`${m.measure.label} · ${m.dateLabel} ${t.lastKey}`, 40, '19px', '#637381');
    text(F.fmt(t.last) || '—', 115, '700 88px', '#1f2933');
    if (t.delta != null) text(trendDelta(t), 184, '600 20px', t.delta >= 0 ? '#2e7d32' : '#c62828');
    text(`Total sur toute la période : ${F.fmt(m.total)}`, 218, '17px', '#637381');
    if (spark) { const s = await chartCanvas(spark, scale * 1.4); const sw = 580, sh = sw * s.height / s.width; g.drawImage(s, (w - sw) / 2, 246, sw, Math.min(sh, h - 250)); }
    return c;
  }

  // ------------------------------------------------------------------ entry point
  // compact: inside a dashboard tile (the chart fills the tile instead of keeping a minimum height)
  function draw(el, m, { compact = false } = {}) {
    const F = formatters(m.measure);
    const h = { chart: null, map: null, model: m, resize() { h.chart && h.chart.resize(); h.map && h.map.invalidateSize(); }, dispose() { h.ro && h.ro.disconnect(); h.chart && h.chart.dispose(); h.map && h.map.remove(); h.chart = h.map = null; el.innerHTML = ''; }, toCanvas: null };
    el.innerHTML = '';
    if (m.type === 'map') {
      if (m.noGeo) { el.innerHTML = message('Cette table n\'a pas de champ GPS (geopoint).'); return h; }
      const r = drawMap(el, m);
      h.map = r.map;
      setTimeout(() => h.map && h.map.invalidateSize(), 50); // (the map may be gone by then)
      h.toCanvas = async (scale = 2) => mapCanvas(r.map, r.box, m, scale);
      return h;
    }
    if (m.empty) { el.innerHTML = message('Aucune donnée ne correspond à la sélection.'); return h; }
    if (m.type === 'pivot') { el.innerHTML = pivotHtml(m, F); return h; }
    if (m.type === 'single') {
      el.innerHTML = `<div class="single"><div class="big">${F.fmt(m.value)}</div><div class="sub">${esc(m.measure.label)} · ${m.count.toLocaleString('fr-FR')} enregistrements</div></div>`;
      h.toCanvas = (scale = 2) => kpiCanvas(m, F, null, scale);
      return h;
    }
    if (m.type === 'bigNumberTrend') {
      const t = trendParts(m);
      el.innerHTML = `<div class="bignum">
    <div class="bn-label">${esc(m.measure.label)} · ${esc(m.dateLabel)} ${esc(t.lastKey)}</div>
    <div class="big">${F.fmt(t.last)}</div>
    ${t.delta != null ? `<div class="delta ${t.delta >= 0 ? 'up' : 'down'}">${esc(trendDelta(t))}</div>` : ''}
    <div class="sub">Total sur toute la période : <b>${F.fmt(m.total)}</b></div>
    <div class="spark"></div></div>`;
      h.chart = echarts.init(el.querySelector('.spark'));
      h.chart.setOption(sparkOption(m, F));
      h.toCanvas = (scale = 2) => kpiCanvas(m, F, h.chart, scale);
      return h;
    }
    const o = optionOf(m, compact);
    if (!o) { el.innerHTML = message('Aucune donnée ne correspond à la sélection.'); return h; }
    const box = document.createElement('div');
    box.className = 'chart';
    // tall charts (heat map with many rows…) keep their height and scroll
    if (o.height && (!compact || (['heatmap', 'calendar', 'sankey', 'funnel'].includes(m.type) && o.height > 460))) box.style.height = o.height + 'px';
    el.appendChild(box);
    h.chart = echarts.init(box);
    h.chart.setOption(o.option);
    h.toCanvas = (scale = 2) => chartCanvas(h.chart, scale);
    return h;
  }

  // vector image (SVG text) of an ECharts model, null for the other types
  function toSvg(m, width = 1000, height = 560) {
    const o = m.type === 'bigNumberTrend' ? { option: sparkOption(m, formatters(m.measure)) } : optionOf(m);
    if (!o) return null;
    const c = echarts.init(null, null, { renderer: 'svg', ssr: true, width, height: Math.max(height, o.height || 0) });
    c.setOption({ ...o.option, animation: false, backgroundColor: '#fff' });
    const svg = c.renderToSVGString();
    c.dispose();
    return svg;
  }

  root.DNVCharts = { draw, toSvg, optionOf, message, trendParts, trendDelta, PALETTE, FONT };
})(window);
