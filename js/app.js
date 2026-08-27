import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.1.0/dist/maplibre-gl.mjs';

const COLORS = {
  'Térmica': '#d74c3f',
  'Hidráulica': '#2f78b7',
  'Nuclear': '#7656a5',
  'Eólica': '#4c9b68',
  'Solar': '#e9a72e',
  'Biomasa': '#857142',
  'Biogás': '#39a1a6',
  'Otra': '#7c8790'
};
const TYPE_ORDER = ['Térmica','Hidráulica','Nuclear','Eólica','Solar','Biomasa','Biogás','Otra'];
const QUALITY_ORDER = ['CONFIRMADA','ALTA','MEDIA','PROVISORIA','REVISAR','CONFLICTO'];
const QUALITY_LABEL = {
  CONFIRMADA:'Confirmada',
  ALTA:'Alta',
  MEDIA:'Media',
  PROVISORIA:'Provisoria / aproximada',
  REVISAR:'Provisoria a revisar',
  CONFLICTO:'Conflicto entre fuentes'
};

let geo = null;
let resumen = null;
let fuentes = null;
let siteCfg = null;
let missing = [];
let map = null;
let currentFiltered = [];

const $ = (s) => document.querySelector(s);
const escapeHtml = (x) => String(x ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const fmtNum = (n, digits=0) => Number.isFinite(Number(n)) ? Number(n).toLocaleString('es-AR',{maximumFractionDigits:digits}) : 's/d';
const qualityRank = q => {
  const i = QUALITY_ORDER.indexOf(q);
  return i === -1 ? 999 : i;
};

async function loadJson(path) {
  const r = await fetch(path, {cache:'no-store'});
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

async function loadOptionalJson(path) {
  try {
    const r = await fetch(path, {cache:'no-store'});
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  }
}

async function loadSiteConfig() {
  // Configuracion base del Geoeléctrico (mapa base, tiles, etc.).
  const baseCfg = await loadOptionalJson('./data/site_config.json') || {};

  // Configuracion de instancia generada por multi_sitio.
  // Geoeléctrico nacional normalmente no posee este archivo.
  const instanceCfg = await loadOptionalJson('./config_sitio.json') || {};

  const merged = {...baseCfg, ...instanceCfg};
  if (!Object.keys(merged).length) {
    throw new Error('No se encontro configuracion del sitio');
  }
  return merged;
}

function isProvincialSite() {
  return String(siteCfg?.ambito || '').toUpperCase() === 'PROVINCIAL' && Boolean(siteCfg?.provincia);
}

function configuredTitle() {
  if (isProvincialSite()) return siteCfg.titulo || siteCfg.site_title || siteCfg.id || 'Geoeléctrico';
  return siteCfg.site_title || siteCfg.titulo || 'Geoeléctrico';
}

function configuredSubtitle() {
  if (isProvincialSite()) {
    return siteCfg.subtitulo ||
      `Centrales eléctricas de la Provincia de ${siteCfg.provincia} — CAMMESA y fuentes geográficas públicas`;
  }
  return siteCfg.site_subtitle || '';
}

function featureCentralCode(featureOrProps) {
  const p = featureOrProps?.properties || featureOrProps || {};
  return p.CENTRAL || p.ID_CAMMESA || p.ID_CENTRAL_GEO || p.CODIGO_CENTRAL || null;
}

function uniqueCentralCodes(items) {
  const out = new Set();
  (items || []).forEach(item => {
    const code = featureCentralCode(item);
    if (code != null && String(code).trim()) out.add(String(code).trim());
  });
  return out;
}

function setupStats() {
  if (isProvincialSite()) {
    const mappedCodes = uniqueCentralCodes(geo.features);
    const provincialMissing = (missing || []).filter(p => !siteCfg.provincia || p.PROVINCIA === siteCfg.provincia);
    const missingCodes = uniqueCentralCodes(provincialMissing);

    // Si un codigo aparece cartografiado, no debe contarse ademas como faltante.
    mappedCodes.forEach(code => missingCodes.delete(code));

    const allCodes = new Set([...mappedCodes, ...missingCodes]);
    const total = allCodes.size;
    const mapped = mappedCodes.size;
    const missingCount = missingCodes.size;
    const coverage = total > 0 ? (mapped / total) * 100 : 0;

    $('#stat-cammesa').textContent = fmtNum(total);
    $('#stat-map').textContent = fmtNum(mapped);
    $('#stat-missing').textContent = fmtNum(missingCount);
    $('#stat-coverage').textContent = `${fmtNum(coverage,1)} %`;
    return;
  }

  const d = resumen.dataset || {};
  const c = resumen.cobertura || {};
  $('#stat-cammesa').textContent = fmtNum(d.codigos_central_unicos);
  $('#stat-map').textContent = fmtNum(c.codigos_central_con_alguna_coordenada ?? c.codigos_central_con_ubicacion_publicable);
  $('#stat-missing').textContent = fmtNum(c.codigos_central_sin_indicio_geografico ?? c.codigos_central_sin_ubicacion_publicable);
  $('#stat-coverage').textContent = `${fmtNum(c.porcentaje_cobertura_codigos,1)} %`;
}

function setupFilters() {
  const types = [...new Set(geo.features.map(f => f.properties.TIPO_MAPA).filter(Boolean))]
    .sort((a,b) => TYPE_ORDER.indexOf(a)-TYPE_ORDER.indexOf(b));
  $('#type-filters').innerHTML = types.map(t => `
    <label class="check-item"><input type="checkbox" value="${escapeHtml(t)}" checked data-type-filter>
    <span class="dot" style="background:${COLORS[t] || COLORS.Otra}"></span>${escapeHtml(t)}</label>`).join('');

  const qualities = [...new Set(geo.features.map(f => f.properties.CALIDAD_PUBLICACION).filter(Boolean))]
    .sort((a,b) => qualityRank(a)-qualityRank(b));
  $('#quality-filters').innerHTML = qualities.map(q => `
    <label class="check-item"><input type="checkbox" value="${escapeHtml(q)}" checked data-quality-filter>
    ${escapeHtml(QUALITY_LABEL[q] || q)}</label>`).join('');

  const provinces = [...new Set(geo.features.map(f => f.properties.PROVINCIA).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'es'));
  $('#province').innerHTML = '<option value="">Todas</option>' + provinces.map(p=>`<option>${escapeHtml(p)}</option>`).join('');

  const provincialMaxP = Math.max(
    0,
    ...geo.features.map(f => Number(f.properties?.POTENCIA_MW)).filter(Number.isFinite)
  );
  const maxBase = isProvincialSite() ? provincialMaxP : (resumen.potencia_maxima_osm_mw || 3000);
  const maxP = Math.max(100, Math.ceil(maxBase / 100) * 100);
  $('#capacity').max = maxP;

  $('#legend').innerHTML = `
    ${types.map(t=>`<div class="legend-row"><span class="dot" style="background:${COLORS[t]||COLORS.Otra}"></span>${escapeHtml(t)}</div>`).join('')}
    <div class="quality-key">
      <div class="quality-key-title">Calidad de la ubicación</div>
      <div class="legend-row"><span class="quality-symbol confirmed"></span>Confirmada / alta / media</div>
      <div class="legend-row"><span class="quality-symbol provisional"></span>Provisoria / aproximada</div>
      <div class="legend-row"><span class="quality-symbol review"></span>Provisoria a revisar</div>
      <div class="legend-row"><span class="quality-symbol conflict"></span>Conflicto entre fuentes</div>
    </div>`;

  document.querySelectorAll('[data-type-filter],[data-quality-filter]').forEach(el=>el.addEventListener('change', applyFilters));
  $('#province').addEventListener('change', applyFilters);
  $('#search').addEventListener('input', applyFilters);
  $('#capacity').addEventListener('input', ()=>{ $('#capacity-value').textContent = `${$('#capacity').value} MW`; applyFilters(); });
  $('#btn-reset').addEventListener('click', resetFilters);
}

function activeValues(selector) {
  return [...document.querySelectorAll(selector)].filter(x=>x.checked).map(x=>x.value);
}

function applyFilters() {
  const types = new Set(activeValues('[data-type-filter]'));
  const qs = new Set(activeValues('[data-quality-filter]'));
  const province = $('#province').value;
  const search = $('#search').value.trim().toLowerCase();
  const minPower = Number($('#capacity').value || 0);

  currentFiltered = geo.features.filter(f => {
    const p=f.properties;
    if (!types.has(p.TIPO_MAPA)) return false;
    if (!qs.has(p.CALIDAD_PUBLICACION)) return false;
    if (province && p.PROVINCIA !== province) return false;
    if (minPower > 0 && p.POTENCIA_MW != null && Number(p.POTENCIA_MW) < minPower) return false;
    if (search) {
      const hay = `${p.CENTRAL||''} ${p.NOMBRE||''} ${p.AGENTE_NEMO||''} ${p.DESCRIPCION_CAMMESA||''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
  $('#filtered-count').textContent = fmtNum(currentFiltered.length);
  if (map?.getSource('centrales')) {
    map.getSource('centrales').setData({type:'FeatureCollection',features:currentFiltered});
  }
}

function resetFilters() {
  document.querySelectorAll('[data-type-filter],[data-quality-filter]').forEach(x=>x.checked=true);
  $('#province').value='';
  $('#search').value='';
  $('#capacity').value=0;
  $('#capacity-value').textContent='0 MW';
  applyFilters();
}

function circleRadiusExpression() {
  return ['interpolate',['linear'],['coalesce',['to-number',['get','POTENCIA_MW']],1], 1,5, 50,6, 200,8, 500,11, 1000,15, 3000,22];
}
function circleColorExpression() {
  const exp=['match',['get','TIPO_MAPA']];
  Object.entries(COLORS).forEach(([k,v])=>{ exp.push(k,v); });
  exp.push('#7c8790');
  return exp;
}
function strokeWidthExpression() {
  return ['match',['get','CALIDAD_PUBLICACION'],
    'CONFIRMADA',1.25,
    'ALTA',0.9,
    'MEDIA',0.7,
    'PROVISORIA',1.5,
    'REVISAR',1.6,
    'CONFLICTO',2.0,
    0.75
  ];
}
function strokeColorExpression() {
  return ['match',['get','CALIDAD_PUBLICACION'],
    'PROVISORIA','#d18b16',
    'REVISAR','#e06f16',
    'CONFLICTO','#c73939',
    '#26323b'
  ];
}
function circleOpacityExpression() {
  return ['match',['get','CALIDAD_PUBLICACION'],
    'PROVISORIA',0.55,
    'REVISAR',0.52,
    'CONFLICTO',0.62,
    0.82
  ];
}

function buildBaseMapStyle() {
  if (siteCfg.map_base === 'argenmap_ign') {
    const tileUrl = siteCfg.argenmap_tile_url ||
      'https://wms.ign.gob.ar/geoserver/gwc/service/tms/1.0.0/capabaseargenmap@EPSG%3A3857@png/{z}/{x}/{y}.png';

    return {
      version: 8,
      sources: {
        'argenmap-ign': {
          type: 'raster',
          tiles: [tileUrl],
          tileSize: Number(siteCfg.argenmap_tile_size || 256),
          minzoom: Number(siteCfg.argenmap_minzoom || 3),
          maxzoom: Number(siteCfg.argenmap_maxzoom || 18),
          scheme: siteCfg.argenmap_scheme || 'tms',
          attribution: siteCfg.argenmap_attribution || 'Instituto Geográfico Nacional | OpenStreetMap'
        }
      },
      layers: [{
        id: 'argenmap-ign-base',
        type: 'raster',
        source: 'argenmap-ign'
      }]
    };
  }
  return siteCfg.map_style_url;
}

function initMap() {
  const initialCenter = siteCfg.map_center || siteCfg.centro_mapa || [-64,-38];
  const initialZoom = Number(siteCfg.map_zoom ?? siteCfg.zoom_inicial ?? 3.2);

  map = new maplibregl.Map({
    container:'map',
    style:buildBaseMapStyle(),
    center:initialCenter,
    zoom:initialZoom,
    attributionControl:true
  });
  map.addControl(new maplibregl.NavigationControl(), 'top-left');
  map.addControl(new maplibregl.ScaleControl({unit:'metric'}), 'bottom-right');
  map.on('load', ()=>{
    currentFiltered = [...geo.features];
    map.addSource('centrales',{type:'geojson',data:{type:'FeatureCollection',features:currentFiltered}});
    map.addLayer({
      id:'centrales', type:'circle', source:'centrales',
      paint:{
        'circle-color':circleColorExpression(),
        'circle-radius':circleRadiusExpression(),
        'circle-opacity':circleOpacityExpression(),
        'circle-stroke-width':strokeWidthExpression(),
        'circle-stroke-color':strokeColorExpression()
      }
    });
    map.on('mouseenter','centrales',()=>map.getCanvas().style.cursor='pointer');
    map.on('mouseleave','centrales',()=>map.getCanvas().style.cursor='');
    map.on('click','centrales',(e)=>{
      const bbox=[[e.point.x-4,e.point.y-4],[e.point.x+4,e.point.y+4]];
      const fs=map.queryRenderedFeatures(bbox,{layers:['centrales']});
      const uniq=[];
      const ids=new Set();
      fs.forEach(f=>{
        const id=f.properties.ID_CAMMESA;
        if(!ids.has(id)){
          ids.add(id);
          uniq.push(f.properties);
        }
      });
      renderDetails(uniq.length ? uniq : [e.features[0].properties]);
    });
    applyFilters();
  });
  map.on('error', e=>{
    console.error('MapLibre/Argenmap:', e?.error || e);
    if (!map.loaded()) {
      $('#map-error').textContent='No se pudo cargar Argenmap del IGN. Revise la conexión a Internet o la disponibilidad del geoservicio del IGN.';
      $('#map-error').classList.remove('hidden');
    }
  });
}

function coordWarning(p) {
  const q = p.CALIDAD_PUBLICACION;
  const criterio = escapeHtml(p.CRITERIO_COORDENADA_PUBLICADA || p.METODO_COORDENADA_PUBLICADA || 'Criterio no documentado');
  if (q === 'PROVISORIA') {
    return `<div class="coord-warning provisional"><strong>Ubicación provisoria / aproximada.</strong><br>${criterio}</div>`;
  }
  if (q === 'REVISAR') {
    return `<div class="coord-warning review"><strong>Ubicación provisoria pendiente de revisión.</strong><br>${criterio}</div>`;
  }
  if (q === 'CONFLICTO') {
    return `<div class="coord-warning conflict"><strong>Ubicación con conflicto entre fuentes.</strong><br>${criterio}</div>`;
  }
  if (q === 'CONFIRMADA') {
    return `<div class="coord-warning confirmed"><strong>Ubicación confirmada.</strong><br>${criterio}</div>`;
  }
  return '';
}

function renderDetails(items) {
  const html=items.map((p,i)=>`<div class="${i?'detail-group':''}">
    <h3>${escapeHtml(p.NOMBRE || 'Sin nombre')}</h3>
    <div class="detail-code">CAMMESA ${escapeHtml(p.CENTRAL)} · ${escapeHtml(p.AGENTE_NEMO)}</div>
    ${coordWarning(p)}
    <dl class="detail-grid">
      <dt>Tipo</dt><dd>${escapeHtml(p.TIPO_MAPA)} (${escapeHtml(p.SUBTIPO_CAMMESA)})</dd>
      <dt>Provincia</dt><dd>${escapeHtml(p.PROVINCIA || 's/d')}</dd>
      <dt>Región</dt><dd>${escapeHtml(p.REGION || 's/d')}</dd>
      <dt>Potencia OSM</dt><dd>${p.POTENCIA_MW ? fmtNum(p.POTENCIA_MW,2)+' MW' : 's/d'}</dd>
      <dt>Latitud</dt><dd>${fmtNum(p.LATITUD,6)}</dd>
      <dt>Longitud</dt><dd>${fmtNum(p.LONGITUD,6)}</dd>
      <dt>Fuente ubicación</dt><dd>${escapeHtml(p.FUENTE_COORDENADA_PUBLICADA || 's/d')}</dd>
      <dt>Detalle fuente</dt><dd class="coord-method">${escapeHtml(p.FUENTE_COORDENADA_DETALLE || 's/d')}</dd>
      <dt>Calidad</dt><dd>${escapeHtml(QUALITY_LABEL[p.CALIDAD_PUBLICACION] || p.CALIDAD_PUBLICACION || 's/d')}</dd>
      <dt>Calidad original</dt><dd>${escapeHtml(p.CALIDAD_COORDENADA || 's/d')}</dd>
      <dt>Método / criterio</dt><dd class="coord-method">${escapeHtml(p.METODO_COORDENADA_PUBLICADA || 's/d')}</dd>
      <dt>Observación</dt><dd class="coord-method">${escapeHtml(p.OBS_COORDENADA || 's/d')}</dd>
      <dt>Fuentes validación</dt><dd>${escapeHtml(p.FUENTES_VALIDACION || 's/d')}</dd>
      <dt>Match OSM</dt><dd>${escapeHtml(p.ESTADO_MATCH || 's/d')}</dd>
      <dt>Nombre OSM</dt><dd>${escapeHtml(p.OSM_NAME || 's/d')}</dd>
      <dt>Operador OSM</dt><dd>${escapeHtml(p.OSM_OPERATOR || 's/d')}</dd>
    </dl>
    <div class="detail-links">
      ${p.OSM_URL ? `<a href="${escapeHtml(p.OSM_URL)}" target="_blank" rel="noopener">OpenStreetMap ↗</a>`:''}
      ${p.OPENINFRAMAP_URL ? `<a href="${escapeHtml(p.OPENINFRAMAP_URL)}" target="_blank" rel="noopener">OpenInfraMap ↗</a>`:''}
    </div>
  </div>`).join('');
  $('#detail-content').innerHTML=html;
  $('#detail-panel').classList.remove('hidden');
}

function setupDisclaimer() {
  const d=resumen.dataset||{}, c=resumen.cobertura||{};
  const sourceRows = Object.entries(resumen.fuentes_coordenada_publicada||{}).sort((a,b)=>b[1].registros-a[1].registros);
  const qualityRows = Object.entries(resumen.calidad_publicada||{}).sort((a,b)=>qualityRank(a[0])-qualityRank(b[0]));
  const provisional = resumen.coordenadas_provisorias_revision || {};

  $('#disclaimer').innerHTML = `
    <p>Este portal parte de la información del <strong>Parte Post Operativo de CAMMESA</strong> y la complementa con fuentes geográficas y documentales públicas.</p>
    <div class="coverage-grid">
      <div class="coverage-card"><strong>${fmtNum(d.registros_central_agente)}</strong><span>registros CENTRAL–AGENTE</span></div>
      <div class="coverage-card"><strong>${fmtNum(d.codigos_central_unicos)}</strong><span>códigos CENTRAL únicos</span></div>
      <div class="coverage-card"><strong>${fmtNum(d.codigos_objetivo_cartografico)}</strong><span>códigos objetivo del mapa</span></div>
      <div class="coverage-card"><strong>${fmtNum(c.codigos_central_con_alguna_coordenada ?? c.codigos_central_con_ubicacion_publicable)}</strong><span>con alguna coordenada</span></div>
      <div class="coverage-card"><strong>${fmtNum(c.codigos_central_sin_indicio_geografico ?? c.codigos_central_sin_ubicacion_publicable)}</strong><span>sin ningún indicio geográfico</span></div>
      <div class="coverage-card"><strong>${fmtNum(c.porcentaje_cobertura_codigos,1)} %</strong><span>cobertura geográfica</span></div>
    </div>
    <div class="disclaimer-highlight">${escapeHtml(resumen.nota_clave)}</div>
    <p><strong>Coordenadas provisorias:</strong> ${escapeHtml(resumen.advertencia_provisorias || '')}</p>
    <p>El portal no oculta una central sólo porque su ubicación sea aproximada. Cuando existe un indicio geográfico se representa y la ficha informa expresamente la calidad, la fuente, el método y las observaciones del punto utilizado. Esto incluye, cuando corresponde, centroides territoriales, localidades o referencias de complejos homónimos.</p>
    <p><strong>${fmtNum(provisional.registros)}</strong> registros cartografiados están actualmente clasificados como provisorios, a revisar o con conflicto documentado.</p>
    <p>La información es una herramienta de consulta y análisis geográfico y no sustituye las publicaciones oficiales de CAMMESA, Secretaría de Energía u otros organismos competentes.</p>
    <h3>Origen principal de las coordenadas representadas</h3>
    <table><thead><tr><th>Fuente</th><th>Registros</th><th>Códigos CENTRAL</th></tr></thead><tbody>
      ${sourceRows.map(([k,v])=>`<tr><td>${escapeHtml(k)}</td><td>${fmtNum(v.registros)}</td><td>${fmtNum(v.codigos_central)}</td></tr>`).join('')}
    </tbody></table>
    <h3>Calidad geográfica de los registros representados</h3>
    <table><thead><tr><th>Calidad</th><th>Registros</th><th>Códigos CENTRAL</th></tr></thead><tbody>
      ${qualityRows.map(([k,v])=>`<tr><td>${escapeHtml(QUALITY_LABEL[k] || k)}</td><td>${fmtNum(v.registros)}</td><td>${fmtNum(v.codigos_central)}</td></tr>`).join('')}
    </tbody></table>`;

  $('#sources-list').innerHTML=(fuentes.fuentes||[]).map(s=>`<div class="source-card"><strong>${escapeHtml(s.nombre)}</strong><small>${escapeHtml(s.rol)}</small><p>${escapeHtml(s.descripcion)}</p>${s.url?`<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">Abrir fuente ↗</a>`:''}</div>`).join('');
}

function renderMissing(filter='') {
  const q=filter.toLowerCase().trim();
  const rows=missing.filter(p => {
    if (isProvincialSite() && p.PROVINCIA !== siteCfg.provincia) return false;
    return !q || `${p.CENTRAL} ${p.NOMBRE} ${p.PROVINCIA} ${p.TIPO_MAPA} ${p.MOTIVO_NO_PUBLICACION}`.toLowerCase().includes(q);
  });
  $('#missing-table').innerHTML=rows.map(p=>`<tr><td>${escapeHtml(p.CENTRAL)}</td><td>${escapeHtml(p.NOMBRE)}</td><td>${escapeHtml(p.PROVINCIA)}</td><td>${escapeHtml(p.TIPO_MAPA)}</td><td>Sin ningún indicio geográfico</td></tr>`).join('');
}

function setupUi() {
  const title = configuredTitle();
  const subtitle = configuredSubtitle();
  document.title = title;
  $('#site-title').textContent = title;
  $('#site-subtitle').textContent = subtitle;
  $('#btn-method').onclick=()=>$('#modal-method').classList.remove('hidden');
  $('#btn-missing').onclick=()=>{renderMissing();$('#modal-missing').classList.remove('hidden');};
  document.querySelectorAll('[data-close]').forEach(x=>x.onclick=()=>$('#'+x.dataset.close).classList.add('hidden'));
  document.querySelectorAll('.modal').forEach(m=>m.addEventListener('click',e=>{if(e.target===m)m.classList.add('hidden');}));
  $('#detail-close').onclick=()=>$('#detail-panel').classList.add('hidden');
  $('#missing-search').addEventListener('input',e=>renderMissing(e.target.value));
}

async function main() {
  try {
    [geo,resumen,fuentes,siteCfg] = await Promise.all([
      loadJson('./data/centrales.geojson'),
      loadJson('./data/resumen.json'),
      loadJson('./data/fuentes.json'),
      loadSiteConfig()
    ]);
    const m=await loadJson('./data/centrales_sin_coordenadas.json');
    missing=m.records||[];
    setupUi();
    setupStats();
    setupFilters();
    setupDisclaimer();
    initMap();
  } catch(err) {
    console.error(err);
    $('#map-error').textContent=`No se pudo iniciar el portal: ${err.message}. Genere los datos con 0_GENERAR_PORTAL.bat.`;
    $('#map-error').classList.remove('hidden');
  }
}
main();
