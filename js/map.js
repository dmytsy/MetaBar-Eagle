import { t, fmtInt, esc } from './i18n.js';
import { numAt, forEachCat, catLabels, stableTop } from './data.js';

const PAL3 = ['#338ced', '#e76624', '#00a888'];
const OTHER = '#8c8c8c', MISS = '#4d4d4d';
const SEQ = ['#84b9f3', '#519ced', '#257de0', '#1b64be', '#0e3d7e'], BINS = [1, 2, 5, 20, 50];
const binOf = (n) => { let k = 0; while (k < BINS.length - 1 && n >= BINS[k + 1]) k++; return k; };
const binLabel = (k) => (k === BINS.length - 1 ? `${BINS[k]}+` : BINS[k + 1] - 1 === BINS[k] ? `${BINS[k]}` : `${BINS[k]}–${BINS[k + 1] - 1}`);
const PREFERRED = ['study_id', 'country', 'sample_class', 'habitat_class', 'host_plant', 'lat_zone', 'primer_family', 'marker', 'metabarcode', 'platform'];
const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet';

let leafletP = null;
function loadLeaflet() {
  return (leafletP ||= new Promise((resolve, reject) => {
    document.head.append(
      Object.assign(document.createElement('link'), { rel: 'stylesheet', href: CDN + '.css', integrity: 'sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H', crossOrigin: 'anonymous' }),
      Object.assign(document.createElement('script'), {
        src: CDN + '.js', integrity: 'sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH', crossOrigin: 'anonymous',
        onload: () => resolve(window.L),
        onerror: () => { leafletP = null; reject(new Error('e_leaflet')); },
      }),
    );
  }));
}

const colorCandidates = (ds) => ds.cols.filter((c) => c.type === 'str' && c.group === 'main' && c.distinct >= 2 && c.distinct <= 500);

function countCats(c, rows) {
  const cnt = new Map();
  for (const i of rows) forEachCat(c, i, (x) => { cnt.set(x, (cnt.get(x) || 0) + 1); });
  return cnt;
}

export class MapView {
  constructor(el, opts) {
    this.opts = opts;
    this.colorBy = new Map();
    el.innerHTML = '<div class="map-tools"></div><div class="map-box"><div class="map"></div><div class="map-legend" hidden></div><div class="map-msg" hidden></div></div>';
    this.tools = el.querySelector('.map-tools');
    this.mapEl = el.querySelector('.map');
    this.msg = el.querySelector('.map-msg');
    this.legend = el.querySelector('.map-legend');
    this.tools.addEventListener('change', (e) => {
      if (e.target.name === 'color') { this.colorBy.set(this.ds.id, e.target.value); this.draw(false); }
    });
    this.tools.addEventListener('click', (e) => { if (e.target.closest('[data-act="fit"]')) this.fit(); });
    new ResizeObserver(() => this.map?.invalidateSize()).observe(this.mapEl);
    this.mapEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-site]');
      if (b) this.opts.onSite(...b.dataset.site.split(',').map(Number));
    });
  }

  async render(ds) {
    const first = this.ds !== ds;
    this.ds = ds;
    if (!ds.lat || !ds.lon) {
      this.tools.innerHTML = '';
      this.msg.hidden = false;
      this.msg.textContent = t('map_no_latlon');
      this.legend.hidden = true;
      if (this.layer) this.layer.clearLayers();
      return;
    }
    this.msg.hidden = true;
    let L;
    try { L = await loadLeaflet(); } catch (err) { this.msg.hidden = false; this.msg.textContent = t(err.message); return; }
    if (ds !== this.ds || !this.mapEl.offsetWidth) return;
    if (!this.map) {
      this.map = L.map(this.mapEl, { worldCopyJump: true, zoomSnap: 0.5, minZoom: 1 });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(this.map);
      this.renderer = L.canvas({ padding: 0.3 });
      this.layer = L.layerGroup().addTo(this.map);
      this.map.setView([20, 0], 2);
    }
    this.map.invalidateSize();
    this.draw(first || this.fittedId !== ds.id);
  }

  draw(fit) {
    const ds = this.ds, L = window.L;
    if (!ds || !this.map) return;
    const sel = this.colorBy.get(ds.id) || '';
    const C = sel ? ds.byName.get(sel) : null;
    const sites = new Map();
    let noCoord = 0;
    const v = ds.view, la = ds.lat, lo = ds.lon;
    for (let j = 0; j < v.length; j++) {
      const i = v[j], a = numAt(la, i), b = numAt(lo, i);
      if (!(isFinite(a) && isFinite(b))) { noCoord++; continue; }
      const key = a + ',' + b;
      let s = sites.get(key);
      if (!s) sites.set(key, (s = { a, b, rows: [] }));
      s.rows.push(i);
    }
    const labels = C && catLabels(C);
    const slot = C && new Map(stableTop(C, ds, 3).map((x, k) => [x, k]));
    const colorOf = (x) => (x < 0 ? MISS : slot.has(x) ? PAL3[slot.get(x)] : OTHER);
    const used = new Set();
    this.layer.clearLayers();
    const list = [...sites.values()].sort((p, q) => q.rows.length - p.rows.length);
    for (const s of list) {
      const n = s.rows.length;
      let fill = SEQ[binOf(n)], mix = '';
      if (!C) used.add(fill);
      else {
        const cnt = countCats(C, s.rows);
        const top = [...cnt.entries()].sort((p, q) => q[1] - p[1]);
        fill = colorOf(top[0][0]);
        for (const x of cnt.keys()) used.add(colorOf(x));
        mix = top.slice(0, 4).map(([x, k]) => `<br>${esc(x < 0 ? t('missing') : labels[x])}: ${fmtInt(k)}`).join('') + (top.length > 4 ? '<br>…' : '');
      }
      const m = L.circleMarker([s.a, s.b], {
        renderer: this.renderer, radius: Math.min(22, 4 + 1.6 * Math.sqrt(n)),
        color: '#fff', weight: 1, fillColor: fill, fillOpacity: 0.9,
      });
      m.bindTooltip(`<b>${esc(t('map_samples', fmtInt(n)))}</b><br>${s.a}, ${s.b}${mix}`, { direction: 'top', sticky: true });
      m.on('click', () => m.bindPopup(this.popup(s), { maxWidth: 340 }).openPopup());
      m.addTo(this.layer);
    }
    const opts = `<option value="">${esc(t('map_size'))}</option>` +
      colorCandidates(ds).map((c) => `<option value="${esc(c.name)}"${c.name === sel ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
    const info = [t('map_sites', fmtInt(sites.size), fmtInt(v.length - noCoord))];
    if (noCoord) info.push(t('map_nocoord', fmtInt(noCoord)));
    this.tools.innerHTML = `<label>${esc(t('map_color'))} <select name="color">${opts}</select></label>` +
      `<button data-act="fit">${esc(t('fit'))}</button><span class="muted">${esc(info.join(' · '))}</span>`;
    const items = C ? stableTop(C, ds, 3).map((x, k) => [PAL3[k], labels[x]]).concat([[OTHER, t('other')], [MISS, t('missing')]]) : SEQ.map((col, k) => [col, binLabel(k)]);
    this.legend.innerHTML = `<b>${esc(C ? C.name : t('map_size_lg'))}</b>` + items.filter(([col]) => used.has(col)).map(([col, lab]) => `<span><i style="background:${col}"></i>${esc(lab)}</span>`).join('');
    this.legend.hidden = !sites.size;
    this.sites = list;
    if (fit) this.fit();
  }

  fit() {
    if (!this.sites || !this.sites.length) return;
    this.map.fitBounds(window.L.latLngBounds(this.sites.map((s) => [s.a, s.b])).pad(0.15), { maxZoom: 8 });
    this.fittedId = this.ds.id;
  }

  popup(s) {
    const ds = this.ds;
    const cols = [];
    for (const nm of PREFERRED) { const c = ds.byName.get(nm); if (c && c.type === 'str') cols.push(c); }
    if (cols.length < 3) for (const c of colorCandidates(ds)) { if (cols.length >= 5) break; if (!cols.includes(c)) cols.push(c); }
    const rows = cols.slice(0, 6).map((c) => {
      const labels = catLabels(c), cnt = countCats(c, s.rows);
      const top = [...cnt.entries()].sort((p, q) => q[1] - p[1]).slice(0, 3)
        .map(([x, k]) => `${esc(x < 0 ? t('missing') : labels[x])} (${fmtInt(k)})`).join(', ');
      return `<tr><th>${esc(c.name)}</th><td>${top}${cnt.size > 3 ? ', …' : ''}</td></tr>`;
    }).join('');
    return `<div class="pop"><b>${esc(t('map_samples', fmtInt(s.rows.length)))}</b> · ${s.a}, ${s.b}<table>${rows}</table>` +
      `<button data-site="${s.a},${s.b}">${esc(t('map_only_site'))}</button></div>`;
  }
}
