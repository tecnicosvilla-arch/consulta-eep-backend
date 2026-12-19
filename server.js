require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cheerio = require('cheerio');
const pdfParse = require('pdf-parse/lib/pdf-parse.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection (servidor sigue corriendo):', err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (servidor sigue corriendo):', err);
});

// ---------- CONFIG ----------
// nius.json sigue siendo un archivo estático incluido en el backend — nunca se
// escribe desde la app.
const NIUS = JSON.parse(fs.readFileSync(path.join(__dirname, 'nius.json'), 'utf-8'));

// ---------- STATE: cola de jobs (solo UNA sesión HTTP corre a la vez, el resto se encola) ----------
let jobs = {}; // jobId -> job object
let queue = []; // array de { jobId, targetNius }
let processingQueue = false;

function makeJobId() {
  return 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function pruneOldJobs() {
  const ids = Object.keys(jobs).filter((id) => jobs[id].status === 'done' || jobs[id].status === 'error');
  if (ids.length > 25) {
    ids
      .sort((a, b) => new Date(jobs[a].finishedAt || 0) - new Date(jobs[b].finishedAt || 0))
      .slice(0, ids.length - 25)
      .forEach((id) => delete jobs[id]);
  }
}

function createJob(targetNius, label, credenciales, incluirConsumo) {
  const jobId = makeJobId();
  jobs[jobId] = {
    credenciales, // solo en memoria; se descarta al terminar el escaneo
    incluirConsumo: !!incluirConsumo,
    cancelado: false,
    id: jobId,
    status: 'queued',
    progress: 0,
    total: targetNius.length,
    results: [],
    queuedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: null,
    ruta: label || 'todas',
  };
  queue.push({ jobId, targetNius });
  processQueue();
  pruneOldJobs();
  return jobId;
}

function queuePosition(jobId) {
  const idx = queue.findIndex((q) => q.jobId === jobId);
  return idx === -1 ? null : idx + 1;
}

async function processQueue() {
  if (processingQueue) return;
  processingQueue = true;
  while (queue.length > 0) {
    const { jobId, targetNius } = queue.shift();
    const job = jobs[jobId];
    if (!job) continue;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    await runScanJob(job, targetNius);
    delete job.credenciales;
    job.status = job.error ? 'error' : 'done';
    job.finishedAt = new Date().toISOString();
  }
  processingQueue = false;
}

// ---------- APEX BASE ----------
const APEX_BASE = 'https://appthunder.conoracle.com/ords';
const LOGIN_PAGE_URL = process.env.PORTAL_LOGIN_URL || `${APEX_BASE}/r/enerputu/facturas-eep/login`;
const HOME_PAGE_URL_BASE = `${APEX_BASE}/r/enerputu/facturas-eep/home`;

// ---------- CACHÉ Y SESIÓN COMPARTIDA ----------
// Reutiliza la sesión del portal entre consultas para no hacer login cada vez,
// y guarda búsquedas, consumo de facturas y resultados recientes en memoria.
const SESION_TTL_MS = 15 * 60 * 1000;
const CACHE_BUSQUEDA_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_CONSUMO_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_RESULTADO_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE = 500;

let sesion = null; // { jar, state, huella, creadaEn }
const cacheBusqueda = new Map(); // niu -> { valor, guardadoEn }
const cacheConsumo = new Map(); // numero de factura -> { valor, guardadoEn }
const cacheResultado = new Map(); // niu -> { respuesta, guardadoEn }

// Solo una petición al portal a la vez: la sesión y su estado cambian en cada llamada.
let cadenaPortal = Promise.resolve();
function enPortal(tarea) {
  const turno = cadenaPortal.then(tarea, tarea);
  cadenaPortal = turno.catch(() => {});
  return turno;
}

function huellaCredenciales(cred) {
  return crypto.createHash('sha256').update(`${cred.usuario}\n${cred.clave}`).digest('hex');
}

function guardarEnCache(mapa, clave, valor) {
  if (mapa.size >= MAX_CACHE) mapa.delete(mapa.keys().next().value);
  mapa.set(clave, { valor, guardadoEn: Date.now() });
}

function leerCache(mapa, clave, ttl) {
  const x = mapa.get(clave);
  return x && Date.now() - x.guardadoEn < ttl ? x.valor : null;
}

// Devuelve la sesión abierta o hace login si no hay o si venció.
async function obtenerSesion(cred) {
  const huella = huellaCredenciales(cred);
  if (sesion && sesion.huella === huella && Date.now() - sesion.creadaEn < SESION_TTL_MS) return sesion;
  sesion = null;
  const jar = new CookieJar();
  try {
    const state = await httpLogin(jar, cred);
    sesion = { jar, state, huella, creadaEn: Date.now() };
    return sesion;
  } catch (e) {
    e.esLogin = true;
    throw e;
  }
}

async function buscarNiu(jar, state, niu) {
  const enCache = leerCache(cacheBusqueda, niu, CACHE_BUSQUEDA_TTL_MS);
  if (enCache) return enCache;
  const valor = await httpSearchNiu(jar, state, niu);
  if (valor) guardarEnCache(cacheBusqueda, niu, valor);
  return valor;
}

async function consumoDeFacturaCache(clave, jar, pdfUrl) {
  const enCache = leerCache(cacheConsumo, clave, CACHE_CONSUMO_TTL_MS);
  if (enCache) return enCache;
  const valor = await consumoDeFactura(jar, pdfUrl);
  if (valor) guardarEnCache(cacheConsumo, clave, valor);
  return valor;
}

// ---------- Minimal cookie jar (Node's fetch has no built-in cookie jar) ----------
class CookieJar {
  constructor() { this.cookies = []; }
  update(setCookieHeaders) {
    (setCookieHeaders || []).forEach((sc) => {
      const parts = sc.split(';').map((s) => s.trim());
      const idx = parts[0].indexOf('=');
      if (idx <= 0) return;
      const name = parts[0].slice(0, idx);
      const value = parts[0].slice(idx + 1);
      let cpath = '/';
      parts.slice(1).forEach((p) => {
        if (p.toLowerCase().startsWith('path=')) cpath = p.slice(5);
      });
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.path === cpath));
      this.cookies.push({ name, value, path: cpath });
    });
  }
  header() {
    return this.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }
}

async function httpRequest(url, options, jar) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
    Referer: 'https://appthunder.conoracle.com/',
    Origin: 'https://appthunder.conoracle.com',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    'sec-ch-ua': '"Not;A=Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    Cookie: jar.header(),
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers, redirect: 'manual' });
  if (typeof res.headers.getSetCookie === 'function') {
    jar.update(res.headers.getSetCookie());
  } else if (res.headers.raw) {
    jar.update(res.headers.raw()['set-cookie']);
  }
  return res;
}

async function followAndGetHtml(res, jar) {
  let current = res;
  let hops = 0;
  while (current.status >= 300 && current.status < 400 && hops < 5) {
    const location = current.headers.get('location');
    if (!location) break;
    const nextUrl = new URL(location, APEX_BASE).toString();
    current = await httpRequest(nextUrl, { method: 'GET' }, jar);
    hops++;
  }
  return current.text();
}

function decodeJsString(raw) {
  try {
    return JSON.parse('"' + raw + '"');
  } catch (e) {
    return raw.replace(/\\\//g, '/').replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
}

function parsePageState(html) {
  const $ = cheerio.load(html);
  const state = {
    flowId: $('#pFlowId').attr('value'),
    flowStepId: $('#pFlowStepId').attr('value'),
    instance: $('#pInstance').attr('value'),
    submissionId: $('#pPageSubmissionId').attr('value'),
    protectedVal: $('#pPageItemsProtected').attr('value'),
    salt: $('#pSalt').attr('value'),
    context: $('#pContext').attr('value'),
  };
  const scriptText = $('script').map((i, el) => $(el).html()).get().join('\n');
  const m = scriptText.match(/"itemId":"P1_INFOCLIE","ajaxIdentifier":"([^"]+)"/);
  state.ajaxIdentifier = m ? decodeJsString(m[1]) : null;
  const userMatch = scriptText.match(/APP_USER:\s*"([^"]+)"/);
  state.appUser = userMatch ? userMatch[1] : null;
  return state;
}

async function httpLogin(jar, { usuario: USERNAME, clave: PASSWORD }) {
  let res = await httpRequest(LOGIN_PAGE_URL, { method: 'GET' }, jar);
  const loginHtml = await followAndGetHtml(res, jar);
  const state = parsePageState(loginHtml);

  const body = new URLSearchParams();
  body.set('p_flow_id', state.flowId);
  body.set('p_flow_step_id', state.flowStepId);
  body.set('p_instance', state.instance);
  body.set('p_request', 'LOGIN');
  body.set('p_reload_on_submit', 'S');
  body.set('p_page_submission_id', state.submissionId);
  body.set('p_json', JSON.stringify({
    pageItems: {
      itemsToSubmit: [
        { n: 'P9999_USERNAME', v: USERNAME },
        { n: 'P9999_PASSWORD', v: PASSWORD },
        { n: 'P9999_REMEMBER', v: 'N' },
      ],
      protected: state.protectedVal,
      rowVersion: '',
      formRegionChecksums: [],
    },
    salt: state.salt,
  }));

  const acceptUrl = `${APEX_BASE}/wwv_flow.accept?p_context=${encodeURIComponent(state.context)}`;
  res = await httpRequest(acceptUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
    body: body.toString(),
  }, jar);

  if (res.status >= 400) {
    const errText = await res.text().catch(() => '');
    throw new Error(`El portal respondió ${res.status} al enviar el login. ${errText.slice(0, 200)}`);
  }

  const homeUrl = `${HOME_PAGE_URL_BASE}?session=${state.instance}`;
  const homeRes = await httpRequest(homeUrl, { method: 'GET' }, jar);
  const homeHtml = await followAndGetHtml(homeRes, jar);
  const homeState = parsePageState(homeHtml);

  if (!homeState.ajaxIdentifier || homeState.appUser === 'nobody' || !homeState.appUser) {
    const looksLikeLoginPage = /P9999_USERNAME/.test(homeHtml);
    if (looksLikeLoginPage || homeState.appUser === 'nobody') {
      throw new Error(`El portal no nos reconoce como autenticados (APP_USER="${homeState.appUser}") — revisa las credenciales (botón 🔑).`);
    }
    throw new Error('Login no confirmado — el portal no devolvió la página esperada (revisa la respuesta cruda si esto persiste).');
  }
  return homeState;
}

async function httpSearchNiu(jar, state, niu) {
  const body = new URLSearchParams();
  body.set('p_flow_id', state.flowId);
  body.set('p_flow_step_id', state.flowStepId);
  body.set('p_instance', state.instance);
  body.set('p_debug', '');
  body.set('p_json', JSON.stringify({
    regions: [{
      id: 'P1_INFOCLIE',
      ajaxIdentifier: state.ajaxIdentifier,
      fetchData: { search: String(niu), sortColumn: null, sortDirection: null, version: 1, firstRow: 1, maxRows: 100 },
    }],
    salt: state.salt,
  }));

  const url = `${APEX_BASE}/wwv_flow.ajax?p_context=${encodeURIComponent(state.context)}`;
  const res = await httpRequest(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
    body: body.toString(),
  }, jar);

  if (!res.ok) {
    const e = new Error(`El portal respondió ${res.status} en la búsqueda`);
    e.sesionVencida = res.status === 400 || res.status === 401 || res.status === 403;
    throw e;
  }
  const json = await res.json().catch(() => null);
  if (!json || !json.regions) {
    const e = new Error('El portal no devolvió resultados (sesión vencida)');
    e.sesionVencida = true;
    throw e;
  }
  const values = json.regions[0]?.fetchedData?.values || [];
  const match = values.find(([display]) => display && display.includes(`(${niu})`));
  return match ? { internalId: match[1], display: match[0] } : null;
}

async function httpConsultar(jar, state, internalId) {
  const body = new URLSearchParams();
  body.set('p_flow_id', state.flowId);
  body.set('p_flow_step_id', state.flowStepId);
  body.set('p_instance', state.instance);
  body.set('p_request', 'Consultar');
  body.set('p_reload_on_submit', 'S');
  body.set('p_page_submission_id', state.submissionId);
  body.set('p_json', JSON.stringify({
    pageItems: {
      itemsToSubmit: [{ n: 'P1_INFOCLIE', v: internalId }, { n: 'P1_FACTCONS', v: '' }],
      protected: state.protectedVal,
      rowVersion: '',
      formRegionChecksums: [],
    },
    salt: state.salt,
  }));

  const acceptUrl = `${APEX_BASE}/wwv_flow.accept?p_context=${encodeURIComponent(state.context)}`;
  const res = await httpRequest(acceptUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
    body: body.toString(),
  }, jar);

  const homeUrl = `${HOME_PAGE_URL_BASE}?session=${state.instance}`;
  const homeRes = await httpRequest(homeUrl, { method: 'GET' }, jar);
  const html = await followAndGetHtml(homeRes, jar);
  return html;
}

function extractPagoInfo(html) {
  const $ = cheerio.load(html);
  const container = $('[id^="R1694343654926727037"][id$="_data_panel"]');
  if (container.length === 0) return { empty: true };
  const rows = container.find('tr').filter((i, el) => $(el).find('td').length > 0);
  if (rows.length === 0) return { empty: true };
  const cells = $(rows[0]).find('td');
  const cellText = (i) => (cells.eq(i).text() || '').trim();
  const observaciones = cellText(8) || null;
  const facturaMatch = observaciones ? observaciones.match(/Pago Factura:\s*(\d+)/i) : null;
  return {
    empty: false,
    fechaRegistroPago: cellText(0) || null,
    estadoPago: cellText(1) || null,
    tipoPago: cellText(2) || null,
    fechaPago: cellText(3) || null,
    valorPagado: cellText(4) || null,
    medioPago: cellText(5) || null,
    entidadRecaudo: cellText(6) || null,
    numeroCuenta: cellText(7) || null,
    observaciones,
    numeroFactura: facturaMatch ? facturaMatch[1] : null,
  };
}

// Facturas generadas del NIU (tabla "Total Facturado" del portal). Las columnas se
// identifican por el id de cabecera que usa Oracle APEX en el atributo headers de cada celda.
const COL_FACTURA = {
  numero: 'C1683297112330620925',
  periodo: 'C1683297296423620926',
  total: 'C1683297630450620930',
  vencimiento: 'C1683298278603620936',
};

// "$11.513,00" -> 11513
function parseMonto(txt) {
  if (!txt) return null;
  const n = Number(String(txt).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function extractFacturas(html) {
  const $ = cheerio.load(html);
  const facturas = [];
  $(`td[headers="${COL_FACTURA.numero}"]`).each((i, el) => {
    const tr = $(el).closest('tr');
    const celda = (col) => tr.find(`td[headers="${col}"]`).first().text().trim();
    const total = celda(COL_FACTURA.total);
    const dialogo = (tr.find('a[href*="p2_factura"]').attr('href') || '').match(/dialog\('([^']+)'/);
    facturas.push({
      pdfUrl: dialogo ? new URL(decodeJsString(dialogo[1]), 'https://appthunder.conoracle.com').toString() : null,
      numero: celda(COL_FACTURA.numero),
      periodo: celda(COL_FACTURA.periodo),
      total,
      monto: parseMonto(total),
      vencimiento: celda(COL_FACTURA.vencimiento),
    });
  });
  return facturas;
}

// Facturas aún sin pagar: las posteriores a la última factura pagada (los números crecen con el tiempo).
// Sin pagos registrados, todas las facturas listadas están pendientes.
function facturasPendientes(facturas, numeroFacturaPagada) {
  const pagada = Number(numeroFacturaPagada);
  if (!numeroFacturaPagada || !Number.isFinite(pagada)) return facturas;
  return facturas.filter((f) => Number(f.numero) > pagada);
}
// Descarga el PDF de una factura (con la sesión ya abierta) y saca el consumo del mes en kWh,
// que aparece en la línea "VR. Consumo de Energía (19kWh x $937.46/kWh)", y las lecturas del medidor
// ("Lectura Actual" y "Lectura anterior"). Devuelve null si no se puede leer.
async function consumoDeFactura(jar, pdfUrl) {
  try {
    let res = await httpRequest(pdfUrl, { method: 'GET', headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' } }, jar);
    let hops = 0;
    while (res.status >= 300 && res.status < 400 && hops++ < 5) {
      res = await httpRequest(new URL(res.headers.get('location'), APEX_BASE).toString(), { method: 'GET' }, jar);
    }
    let tipo = res.headers.get('content-type') || '';
    // Si el diálogo devuelve una página HTML que apunta al PDF, se sigue ese enlace una vez.
    if (!/pdf/i.test(tipo)) {
      const html = await res.text();
      const $ = cheerio.load(html);
      const src = $('iframe[src], embed[src], object[data]').first().attr('src') || $('object[data]').first().attr('data');
      if (!src) return null;
      res = await httpRequest(new URL(src, pdfUrl).toString(), { method: 'GET' }, jar);
      tipo = res.headers.get('content-type') || '';
      if (!/pdf/i.test(tipo)) return null;
    }
    const { text } = await pdfParse(Buffer.from(await res.arrayBuffer()));
    const numero = (re) => {
      const x = text.match(re);
      return x ? Number(x[1].replace(',', '.')) : null;
    };
    return {
      consumoKwh: numero(/Consumo de Energ\S*\s*\(\s*(\d+(?:[.,]\d+)?)\s*kWh/i),
      lecturaActual: numero(/Lectura\s*Actual[\s:]*(\d+(?:[.,]\d+)?)/i),
      lecturaAnterior: numero(/Lectura\s*anterior[\s:]*(\d+(?:[.,]\d+)?)/i),
    };
  } catch (e) {
    console.error('No se pudo leer el consumo del PDF:', e.message);
    return null;
  }
}
function monthsEs() {
  return ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
}

function parseFechaPago(fechaStr) {
  if (!fechaStr) return null;
  const match = fechaStr.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  return { day: parseInt(match[1], 10), month: parseInt(match[2], 10) - 1, year: parseInt(match[3], 10) };
}

async function checkNiuHttp(jar, state, niu) {
  const found = await buscarNiu(jar, state, niu);
  if (!found) {
    return { encontrado: false, empty: true, seleccionMostrada: 'NO ENCONTRADO en la búsqueda', state };
  }
  const html = await httpConsultar(jar, state, found.internalId);
  const newState = parsePageState(html);
  // Si el portal devuelve la página de login, la sesión guardada ya no sirve.
  if (newState.appUser === 'nobody' || /P9999_USERNAME/.test(html)) {
    const e = new Error('La sesión del portal venció');
    e.sesionVencida = true;
    throw e;
  }
  const pago = extractPagoInfo(html);
  const facturas = extractFacturas(html);
  return { encontrado: true, seleccionMostrada: found.display, facturas, ...pago, state: newState.ajaxIdentifier ? newState : state };
}

// Lo que necesita Mi ruta de cada NIU: si no está al día, las facturas pendientes y el total de la más reciente.
function armarResumen(r, pagado) {
  let adeudado = null;
  let pendientes = [];
  if (!pagado) {
    pendientes = facturasPendientes(r.facturas || [], r.numeroFactura);
    const ultimaPendiente = pendientes.reduce(
      (ultima, factura) => !ultima || Number(factura.numero) > Number(ultima.numero) ? factura : ultima,
      null,
    );
    // El total de la última factura ya incluye los saldos anteriores; no sumar facturas más antiguas.
    adeudado = ultimaPendiente ? (ultimaPendiente.monto ?? 0) : 0;
  }
  return {
    adeudado,
    facturasPendientes: pendientes.map((f) => ({ periodo: f.periodo, total: f.total, vencimiento: f.vencimiento })),
  };
}
async function runScanJob(job, targetNius) {
  const cred = job.credenciales;
  if (!cred || !cred.usuario || !cred.clave) {
    job.error = 'Faltan las credenciales del portal — configúralas con el botón 🔑';
    return;
  }

  const now = new Date();

  for (const item of targetNius) {
    if (job.cancelado) break;
    try {
      // Reutiliza la sesión abierta; si el portal la rechaza, hace login una vez y reintenta.
      const r = await enPortal(async () => {
        for (let intento = 0; intento < 2; intento++) {
          const s = await obtenerSesion(cred);
          try {
            const res = await checkNiuHttp(s.jar, s.state, item.niu);
            if (res.state) s.state = res.state;
            if (job.incluirConsumo && res.facturas && res.facturas.length > 0) {
              const ultima = res.facturas.reduce((a, b) => (Number(b.numero) > Number(a.numero) ? b : a));
              if (ultima.pdfUrl) res.pdf = await consumoDeFacturaCache(ultima.numero || ultima.pdfUrl, s.jar, ultima.pdfUrl);
            }
            return res;
          } catch (e) {
            if (e.sesionVencida && intento === 0) {
              sesion = null;
              continue;
            }
            throw e;
          }
        }
      });
      const fecha = r.fechaPago ? parseFechaPago(r.fechaPago) : null;
      const pagado = !!(
        fecha &&
        fecha.year === now.getFullYear() &&
        fecha.month === now.getMonth() &&
        r.estadoPago &&
        r.estadoPago.toLowerCase().includes('aplicado')
      );
      let consumoKwh = null;
      let lecturaActual = null;
      let lecturaAnterior = null;
      if (r.pdf) ({ consumoKwh, lecturaActual, lecturaAnterior } = r.pdf);
      job.results.push({
        niu: item.niu,
        nombre: item.nombre,
        direccion: item.direccion,
        consumoKwh,
        lecturaActual,
        lecturaAnterior,
        ultimoPago: r.fechaPago || (r.empty ? 'Sin pagos registrados' : 'No disponible'),
        estadoPago: r.estadoPago || null,
        fechaRegistroPago: r.fechaRegistroPago || null,
        valorPagado: r.valorPagado || null,
        medioPago: r.medioPago || null,
        entidadRecaudo: r.entidadRecaudo || null,
        numeroCuenta: r.numeroCuenta || null,
        numeroFactura: r.numeroFactura || null,
        ...armarResumen(r, pagado),
        pagado,
        diagnostico_seleccion: r.seleccionMostrada || null,
      });
    } catch (e) {
      if (e.esLogin) {
        job.error = 'No se pudo iniciar sesión: ' + e.message;
        return;
      }
      job.results.push({
        niu: item.niu,
        nombre: item.nombre,
        direccion: item.direccion,
        ultimoPago: 'ERROR: ' + e.message,
        pagado: false,
      });
    }
    job.progress++;
  }
}

// ---------- ROUTES ----------
app.post('/api/scan/start', (req, res) => {
  let targetList;
  let label;

  if (req.body && Array.isArray(req.body.nius) && req.body.nius.length > 0) {
    targetList = req.body.nius.map((n) => (typeof n === 'string' ? { niu: n } : n));
    label = req.body.ruta || `lista personalizada (${targetList.length})`;
  } else {
    const ruta = (req.body && req.body.ruta) || (req.query && req.query.ruta) || null;
    targetList = ruta ? NIUS.filter((n) => String(n.ruta) === String(ruta)) : NIUS;
    label = ruta || 'todas';
  }

  if (targetList.length === 0) return res.json({ ok: false, message: 'La lista de matriculas está vacía' });

  const jobId = createJob(targetList, label, req.body && req.body.credenciales, req.body && req.body.incluirConsumo);
  const pos = queuePosition(jobId);
  const message = pos && pos > 1
    ? `En cola (posición ${pos}) — ${targetList.length} matriculas, alguien más está usando el servidor`
    : `Escaneo iniciado para ${targetList.length} matriculas`;

  res.json({ ok: true, jobId, message });
});

// Consulta puntual de un NIU (la usa Mi ruta): responde cuándo fue el último pago y si está al día.
// Las credenciales llegan en la petición, se usan en memoria y no se guardan.
app.post('/api/consulta', async (req, res) => {
  const { niu, credenciales } = req.body || {};
  if (!niu) return res.status(400).json({ ok: false, message: 'Se requiere el NIU' });
  const claveCache = String(niu);
  const enCache = leerCache(cacheResultado, claveCache, CACHE_RESULTADO_TTL_MS);
  if (enCache) return res.json(enCache);
  const job = { credenciales, incluirConsumo: true, results: [], progress: 0, error: null };
  try {
    await runScanJob(job, [{ niu: String(niu) }]);
  } catch (e) {
    job.error = e.message;
  }
  const r = job.results[0];
  if (job.error) return res.json({ ok: false, message: job.error });
  if (!r || String(r.ultimoPago || '').startsWith('ERROR:')) {
    return res.json({ ok: false, message: r ? r.ultimoPago : 'No se pudo consultar' });
  }
  const respuesta = {
    ok: true,
    ultimoPago: r.ultimoPago,
    alDia: r.pagado,
    valorPagado: r.valorPagado || null,
    estadoPago: r.estadoPago || null,
    adeudado: r.adeudado,
    consumoKwh: r.consumoKwh,
    lecturaActual: r.lecturaActual ?? null,
    lecturaAnterior: r.lecturaAnterior ?? null,
    facturasPendientes: r.facturasPendientes,
  };
  guardarEnCache(cacheResultado, claveCache, respuesta);
  res.json(respuesta);
});

app.get('/api/scan/status/:jobId', (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'Job no encontrado (puede haber expirado)' });
  res.json({
    status: job.status,
    progress: job.progress,
    total: job.total,
    queuePosition: job.status === 'queued' ? queuePosition(job.id) : null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
  });
});

app.post('/api/scan/cancel/:jobId', (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) return res.status(404).json({ ok: false });
  job.cancelado = true;
  delete job.credenciales;
  res.json({ ok: true });
});

app.get('/api/scan/results/:jobId', (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'Job no encontrado (puede haber expirado)' });
  res.json({ results: job.results, finishedAt: job.finishedAt, status: job.status, ruta: job.ruta });
});

app.get('/api/rutas', (req, res) => {
  const counts = {};
  NIUS.forEach((n) => { counts[n.ruta] = (counts[n.ruta] || 0) + 1; });
  const rutas = Object.keys(counts).sort((a, b) => Number(a) - Number(b)).map((r) => ({ ruta: r, cantidad: counts[r] }));
  res.json(rutas);
});

app.get('/api/nius', (req, res) => res.json(NIUS));

app.get('/health', (req, res) => res.json({ ok: true }));

// Middleware de errores
app.use((err, req, res, next) => {
  console.error('Error en la petición:', err);
  res.status(500).json({ ok: false, message: 'Error interno: ' + err.message });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Servidor corriendo en puerto ' + PORT));
