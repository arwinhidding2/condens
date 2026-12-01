import { DEFAULTS, SHEETS, LOG_URL, deepMerge } from './config.js?v=20261201114528';
import { simulate } from './model.js?v=20261201114528';
import { getWeather, cachedWeather, fetchEnsemble } from './weather.js?v=20261201114528';
import { pSat } from './physics.js?v=20261201114528';

const TZ = 'Europe/Amsterdam';
const CFG_KEY = 'condens.cfg.v3';   // v3: only the user's own changes are stored
const OBS_KEY = 'condens.obs.v2';
const QUEUE_KEY = 'condens.obs.queue';
const MINE_KEY = 'condens.obs.mine';   // {id: saved at ms}: entries made on this device, which it may delete for a while
const DELETE_HOURS = 24;
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const PARTMAP_KEY = 'condens.partmap.v1';
const $ = (id) => document.getElementById(id);

const state = {
  cfg: loadCfg(),
  obs: loadObs(),
  obsDrip: null,
  partMap: loadJSON(PARTMAP_KEY, {}),
  weather: null,
  result: null,
  days: [],          // [{key, samples:[], summary}]
  dayIdx: 0,
  slot: 42,          // 10-min slot within the day (0..143)
  mode: 'cond',
  surface: 'truss',
  viewer: null,
  glbInfo: null,
};

// ---------------------------------------------------------------- storage
/** Observations: {t, dripping: true|false|null, wet: 0-10|null (null = swept before looking), note}. Old v1 entries are converted. */
function loadObs() {
  let list = loadJSON('condens.obs.v2', null);
  if (!list) {
    const v1 = loadJSON('condens.obs.v1', []);
    list = v1.map((o) => ({ t: o.t, dripping: o.state === 'drip', wet: o.state === 'dry' ? 0 : o.state === 'wet' ? 5 : null, note: '' }));
  }
  // entries made before the PC storage existed get an id and are queued for the PC
  const queue = loadJSON(QUEUE_KEY, []);
  for (const o of list) if (!o.id) { o.id = newId(); queue.push({ op: 'add', entry: o }); }
  saveJSON(QUEUE_KEY, queue);
  return list;
}

/**
 * Log storage: the PC (local server, folder ../data with automatic backups) is the record.
 * Changes are queued in this browser and sent when the PC can be reached, so nothing is lost
 * when the phone is out of Wi-Fi range or the PC is off.
 */
let syncing = false;
async function syncObs() {
  if (syncing) return;
  syncing = true;
  const el = $('obsSync');
  try {
    if (LOG_URL) { await syncSheet(el); return; }
    let queue = loadJSON(QUEUE_KEY, []);
    while (queue.length) {
      const job = queue[0];
      const res = job.op === 'add'
        ? await fetch('api/obs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job.entry) })
        : await fetch(`api/obs?id=${encodeURIComponent(job.id)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw new Error(`PC answered ${res.status}`);
      queue = loadJSON(QUEUE_KEY, []).slice(1);
      saveJSON(QUEUE_KEY, queue);
    }
    const res = await fetch('api/obs', { cache: 'no-store' });
    if (!res.ok) throw new Error(`PC answered ${res.status}`);
    const data = await res.json();
    state.obs = data.entries;
    saveJSON(OBS_KEY, state.obs);
    const st = data.backupStatus || {};
    const targets = data.backupTargets || [];
    const bad = targets.filter((t) => st[t] && !st[t].ok);
    el.className = `syncline ${bad.length ? 'wait' : 'ok'}`;
    el.textContent = bad.length ? `Saved on the PC · backup to ${bad[0]} failed` : `✓ ${state.obs.length ? 'Saved on the PC' : 'Connected to the PC'}${targets.length ? ' · backed up' : ''}`;
    el.title = `${data.dataDir}${targets.length ? ` → ${targets.join(', ')}` : ''}`;
    renderObs();
    renderAll();
  } catch {
    const n = loadJSON(QUEUE_KEY, []).length;
    el.className = 'syncline wait';
    el.textContent = n ? `${n} waiting for the PC · sent automatically later` : 'PC not reachable · entries are kept and sent later';
  } finally {
    syncing = false;
  }
}

/** Shared log in a Google Sheet (tools/google-sheet-log/Code.gs). Plain-text bodies avoid a CORS preflight. */
async function syncSheet(el) {
  try {
    let queue = loadJSON(QUEUE_KEY, []);
    while (queue.length) {
      const job = queue[0];
      const body = job.op === 'add' ? { action: 'add', entry: job.entry } : { action: 'delete', id: job.id };
      const res = await fetch(LOG_URL, { method: 'POST', body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`log answered ${res.status}`);
      const ans = await res.json();
      if (!ans.ok && job.op === 'add') throw new Error(ans.error || 'not saved');
      if (!ans.ok) toast(`Not deleted: ${ans.error}`);
      queue = loadJSON(QUEUE_KEY, []).slice(1);
      saveJSON(QUEUE_KEY, queue);
    }
    const res = await fetch(LOG_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`log answered ${res.status}`);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'log not readable');
    state.obs = data.entries.filter((o) => Number.isFinite(o.t));
    saveJSON(OBS_KEY, state.obs);
    el.className = 'syncline ok';
    el.textContent = `✓ Shared log · ${state.obs.length} entries`;
    renderObs();
    renderAll();
  } catch {
    const n = loadJSON(QUEUE_KEY, []).length;
    el.className = 'syncline wait';
    el.textContent = n ? `${n} waiting to be sent · sent automatically when online` : 'Log not reachable · showing the last copy';
  }
}

function loadJSON(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }
function loadCfg() { return deepMerge(DEFAULTS, loadJSON(CFG_KEY, {})); }
/** Store only what differs from the defaults, so improved defaults reach every browser. */
function cfgDiff(base, cur) {
  const out = {};
  for (const k of Object.keys(cur)) {
    const b = base?.[k], v = cur[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) { const d = cfgDiff(b ?? {}, v); if (Object.keys(d).length) out[k] = d; }
    else if (JSON.stringify(b) !== JSON.stringify(v)) out[k] = v;
  }
  return out;
}
function saveCfg() { saveJSON(CFG_KEY, cfgDiff(DEFAULTS, state.cfg)); }

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('condens', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbPut(key, val) {
  const db = await idb();
  return new Promise((res, rej) => { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').put(val, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
async function idbGet(key) {
  const db = await idb();
  return new Promise((res, rej) => { const q = db.transaction('files').objectStore('files').get(key); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}

// ---------------------------------------------------------------- formatting
const fmtParts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function localParts(t) {
  const p = Object.fromEntries(fmtParts.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { key: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute };
}
const fmtDay = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short' });
const fmtDate = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' });
const fmtTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const keyToDate = (key) => new Date(`${key}T12:00:00Z`);
const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const f1 = (v) => (v == null || !Number.isFinite(v) ? '–' : v.toFixed(1));
const signed = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1);

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 3500);
}

// ---------------------------------------------------------------- colours
const DRIP_FILL = '#2563EB';
const FILM_COL = '#0D9488';   // teal: damp film on the ramp itself   // blue: dripping water in the graphs
const C = { drip: '#7F1D1D', w3: '#B91C1C', w2: '#EF4444', w1: '#FCA5A5', dry: '#CBD5E1' };   // water scale: light -> dark red, drip = deep red
function condColor(w, dripping) {
  if (dripping) return C.drip;
  if (w == null) return null;
  if (w <= 0.5) return C.dry;
  if (w < 15) return C.w1;
  if (w < 40) return C.w2;
  return C.w3;
}
function lerpHex(a, b, t) {
  const pa = [1, 3, 5].map((k) => parseInt(a.slice(k, k + 2), 16));
  const pb = [1, 3, 5].map((k) => parseInt(b.slice(k, k + 2), 16));
  return '#' + pa.map((v, k) => Math.round(v + (pb[k] - v) * t).toString(16).padStart(2, '0')).join('');
}
/** Continuous colour scale: stops [value, colour]. */
function rampColor(v, stops) {
  if (v <= stops[0][0]) return stops[0][1];
  for (let k = 1; k < stops.length; k++) {
    if (v <= stops[k][0]) return lerpHex(stops[k - 1][1], stops[k][1], (v - stops[k - 1][0]) / (stops[k][0] - stops[k - 1][0]));
  }
  return stops[stops.length - 1][1];
}
// temperature: cold blue -> white around 8 °C -> warm orange/red, smooth (-5 ... 25 °C)
const TEMP_STOPS = [[-5, '#1E3A8A'], [0, '#2563EB'], [4, '#93C5FD'], [8, '#F1F5F9'], [13, '#FCD34D'], [18, '#F97316'], [25, '#B91C1C']];
function tempColor(t) { return rampColor(t, TEMP_STOPS); }

// ---------------------------------------------------------------- surfaces
const SURF = [
  { cat: 'truss', label: 'Trusses', sub: () => `top chords against the roof · 40×40 steel tube, rusty · ${(state.cfg.materials.tubeWall * 1000).toFixed(1)} mm wall`, T: 'truss', W: 'Wtruss', ret: () => state.cfg.calibration.retentionSteel * 1000, drip: 'dripTruss' },
  { cat: 'roof', label: 'Roof sheet (inner face)', sub: () => SHEETS[state.cfg.materials.roofSheet].label, T: 'roofI', W: 'Wroof', ret: () => state.cfg.calibration.retentionRoof * 1000 },
  { cat: 'front', label: 'Front sheet (inner face)', sub: () => SHEETS[state.cfg.materials.frontSheet].label, T: 'frontI', W: 'Wfront', ret: () => state.cfg.calibration.retentionRoof * 1000 },
  { cat: 'ramp', label: 'Miniramp', sub: () => '18 mm tempered hardboard (Masonite)', T: 'ramp' },
  { cat: 'floor', label: 'Floor', sub: () => 'Road tiles on sand', T: 'floor' },
  { cat: 'brick', label: 'Brick wall', sub: () => 'Back wall', T: 'brick' },
  { cat: 'container', label: 'Container walls', sub: () => 'Painted steel', T: 'cont' },
];
const surfByCat = Object.fromEntries(SURF.map((s) => [s.cat, s]));

function colorsFor(sm) {
  const out = {};
  for (const s of SURF) {
    const T = sm[s.T];
    if (state.mode === 'temp') out[s.cat] = tempColor(T);
    else out[s.cat] = s.W ? condColor(sm[s.W], s.cat === 'truss' ? sm.dripTruss > 0.5 : s.cat === 'roof' ? (sm.dripTotal - sm.dripTruss) > 0.5 : false) : null;
  }
  return out;
}

// ---------------------------------------------------------------- simulation
function run() {
  if (!state.weather?.records?.length) return;
  const t0 = performance.now();
  try {
    // copy the model state at the start of today: the weather scenarios start from there
    const todayKey0 = localParts(Date.now()).key;
    const tStartToday = state.weather.records.find((r) => localParts(r.t).key === todayKey0)?.t ?? null;
    state.result = simulate(state.weather.records, state.cfg, { snapshotAt: tStartToday });
    state.snapshot = state.result.snapshot ? { t0: tStartToday, s: state.result.snapshot.s } : null;
  } catch (e) {
    toast(`Model error: ${e.message}`);
    return;
  }
  const byKey = new Map();
  for (const sm of state.result.samples) {
    const p = localParts(sm.t);
    sm.slot = p.hour * 6 + Math.floor(p.minute / 10);
    sm.hour = p.hour;
    if (!byKey.has(p.key)) byKey.set(p.key, []);
    byKey.get(p.key).push(sm);
  }
  const summaries = Object.fromEntries(state.result.summary.map((d) => [d.key, d]));
  const todayKey = localParts(Date.now()).key;
  state.days = [...byKey.entries()]
    .filter(([key, arr]) => key >= todayKey || arr.length >= 100)
    .map(([key, samples]) => ({ key, samples, summary: summaries[key] }))
    .filter((d) => d.key >= todayKey && d.key <= shiftKey(todayKey, 14));   // today + 14 days ahead (the past only warms the model up)
  console.info(`simulated ${state.result.samples.length} samples in ${(performance.now() - t0).toFixed(0)} ms`);
  // open on today at the current time, and keep following "now" until a day or time is picked by hand
  if (!state._initialised || state.followNow) selectNow();
  state._initialised = true;
  state.dayIdx = Math.min(state.dayIdx, state.days.length - 1);
  renderAll();
  setTimeout(() => runEnsemble(), 50);
}

/** Select today and the current time (on opening the app, and on coming back to it after a while). */
function selectNow() {
  const now = localParts(Date.now());
  state.dayIdx = Math.max(0, state.days.findIndex((d) => d.key === now.key));
  state.slot = now.hour * 6 + Math.floor(now.minute / 10);
}

function shiftKey(key, days) {
  const d = new Date(`${key}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

let runTimer;
function runSoon() { clearTimeout(runTimer); runTimer = setTimeout(run, 250); }

// ---------------------------------------------------------------- certainty: weather scenarios
// 20 ECMWF ensemble members, each with its own draw of the uncertain site inputs, run in background workers.
// Result: per 10-min sample the 10/25/50/75/90 % values (bands in the charts) and per day the share of
// scenarios that drip or give a damp ramp (the percentages). Capped at 5-95 %: the model itself is not perfect.
const ENS_COUNT = 20, ENS_REFRESH_MS = 3 * 3600e3, ENS_RERUN_MS = 60 * 60e3;
// the last result is saved on the device, so the bands and "% sure" show at once on the next visit;
// a fresh run follows in the background when it is over an hour old. Older than 12 h or another app build: not used.
const ENS_KEY = 'condens-ens', ENS_MAX_AGE = 12 * 3600e3, ENS_VER = new URL(import.meta.url).search || 'dev';
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
function saveEns(e) {
  saveJSON(ENS_KEY, { ver: ENS_VER, ranAt: e.ranAt, n: e.n,
    stats: [...e.stats].map(([t, v]) => [t, Object.fromEntries(Object.entries(v).map(([k, a]) => [k, Array.isArray(a) ? a.map(r2) : r2(a)]))]),
    days: [...e.days] });
}
function loadEns() {
  const o = loadJSON(ENS_KEY, null);
  if (!o || o.ver !== ENS_VER || !(Date.now() - o.ranAt < ENS_MAX_AGE)) return null;
  const nan = (v) => (v == null ? NaN : v);
  return { ranAt: o.ranAt, n: o.n, days: new Map(o.days),
    stats: new Map(o.stats.map(([t, v]) => [t, Object.fromEntries(Object.entries(v).map(([k, a]) => [k, Array.isArray(a) ? a.map(nan) : nan(a)]))])) };
}
state.followNow = true;     // show today and the current time until a day or time is picked by hand
state.ens = loadEns();       // { stats: Map(t -> {...}), days: Map(key -> {pDrip, pFilm, n}), ranAt }
let ensBusy = false, ensData = null;
const quant = (arr, q) => { const a = arr.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return NaN; const i = (a.length - 1) * q; const lo = Math.floor(i); return a[lo] + (a[Math.min(a.length - 1, lo + 1)] - a[lo]) * (i - lo); };
const Q5 = (arr) => [0.1, 0.25, 0.5, 0.75, 0.9].map((q) => quant(arr, q));
const capP = (p) => Math.max(0.05, Math.min(0.95, p));

async function runEnsemble(force = false) {
  if (ensBusy || !state.snapshot || !window.Worker) return;
  if (!force && state.ens && Date.now() - state.ens.ranAt < ENS_RERUN_MS && (!ensData || Date.now() - ensData.fetched < ENS_REFRESH_MS)) { renderEnsStatus(null); return; }
  ensBusy = true;
  try {
    if (!ensData || Date.now() - ensData.fetched > ENS_REFRESH_MS) {
      const visByT = new Map(state.weather.records.map((r) => [r.t, r.vis]));
      const { lat, lon } = state.cfg.site;
      ensData = await fetchEnsemble(lat, lon, { days: 8, count: ENS_COUNT, visByT });
    }
    const { t0, s: initState } = state.snapshot;
    const nW = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    const results = [];
    let done = 0;
    renderEnsStatus(0);
    const workerUrl = new URL(`./ensemble-worker.js${new URL(import.meta.url).search}`, import.meta.url);
    await Promise.all(Array.from({ length: nW }, (_, w) => new Promise((resolve) => {
      const jobs = ensData.members.map((weather, idx) => ({ idx, weather })).filter((j) => j.idx % nW === w);
      if (!jobs.length) return resolve();
      const wk = new Worker(workerUrl, { type: 'module' });
      wk.onmessage = (e) => {
        if (e.data.done) { wk.terminate(); resolve(); return; }
        if (e.data.out) results.push(e.data.out);
        renderEnsStatus(++done);
      };
      wk.onerror = () => { wk.terminate(); resolve(); };
      wk.postMessage({ jobs, cfg: state.cfg, initState, t0 });
    })));
    if (results.length >= 5) { state.ens = summariseEns(results); saveEns(state.ens); }
  } catch (e) {
    console.warn('certainty not available', e);
  } finally {
    ensBusy = false;
    renderEnsStatus(null);
    renderAll();
  }
}

function summariseEns(results) {
  const stats = new Map();
  const n = results.length;
  const len = Math.min(...results.map((r) => r.t.length));
  const dayDrip = new Map(), dayFilm = new Map();
  for (let i = 0; i < len; i++) {
    const t = results[0].t[i];
    const col = (k) => results.map((r) => r[k][i]);
    const drip = col('drip');
    stats.set(t, { drip: Q5(drip), roofI: Q5(col('roofI')), Tdi: Q5(col('Tdi')), rhi: Q5(col('rhi')), ramp: Q5(col('ramp')),
      pDrip: drip.filter((v) => v > 0.5).length / n, pFilm: col('film').filter((v) => v > FILM_G).length / n });
    const key = localParts(t).key;
    if (!dayDrip.has(key)) { dayDrip.set(key, new Array(n).fill(0)); dayFilm.set(key, new Array(n).fill(false)); }
    results.forEach((r, m) => { dayDrip.get(key)[m] += r.drip[i] / 6; if (r.film[i] > FILM_G) dayFilm.get(key)[m] = true; });
  }
  const days = new Map();
  for (const [key, g] of dayDrip) days.set(key, { pDrip: g.filter((v) => v > 5).length / n, pFilm: dayFilm.get(key).filter(Boolean).length / n, n });
  return { stats, days, ranAt: Date.now(), n };
}

function renderEnsStatus(done) {
  const el = $('ensStatus');
  if (!el) return;
  el.textContent = done == null ? (state.ens ? `Certainty from ${state.ens.n} weather scenarios (ECMWF ensemble) · updated ${fmtTime.format(new Date(state.ens.ranAt))}` : '')
    : `${state.ens ? 'Updating' : 'Calculating'} certainty… ${done}/${ENS_COUNT} weather scenarios`;
}
const pct = (p) => `${Math.round(capP(p) * 100)} %`;
const ensDay = (key) => state.ens?.days.get(key) ?? null;


/** Fetch new weather and recompute every 10 minutes while the page is open (and on coming back to it). */
const AUTO_REFRESH_MS = 10 * 60e3;
const BACK_TO_NOW_MS = 30 * 60e3;   // away for longer than this: show today and the current time again
let hiddenAt = null;
async function autoRefresh() {
  if (document.hidden) { hiddenAt ??= Date.now(); return; }
  if (hiddenAt != null && Date.now() - hiddenAt > BACK_TO_NOW_MS && state.days.length) {
    hiddenAt = null;
    state.followNow = true;
    if (state.weather) run();   // recalculate the days at once, so "today" is the real today before new weather arrives
    await refresh(true);
    return;
  }
  hiddenAt = null;
  if (document.hidden || Date.now() - (state.weather?.fetched ?? 0) < AUTO_REFRESH_MS - 30e3) return;
  const key = state.days[state.dayIdx]?.key;   // stay on the day being looked at
  await refresh(true);
  const i = state.days.findIndex((d) => d.key === key);
  if (!state.followNow && i >= 0 && i !== state.dayIdx) { state.dayIdx = i; renderDayChips(); renderViewerTime(); }
}

async function refresh(quiet = false) {
  const { lat, lon } = state.cfg.site;
  if (!quiet) $('updated').textContent = 'Loading forecast…';
  try {
    // 14 past days only warm the model up (wet floor, ice, water on surfaces); 16 forecast days = today + 15
    state.weather = await getWeather(lat, lon, { pastDays: 14, forecastDays: 16 });
    if (state.weather.source === 'cache' && !quiet) toast('Offline – showing the last saved forecast');
  } catch (e) {
    if (quiet) return;   // keep showing what we have; try again later
    $('updated').textContent = 'No forecast available (offline?)';
    toast(`Forecast failed: ${e.message}`);
    return;
  }
  run();
}

// ---------------------------------------------------------------- rendering
function currentSample() {
  const d = state.days[state.dayIdx];
  if (!d) return null;
  let best = d.samples[0];
  for (const s of d.samples) if (Math.abs(s.slot - state.slot) < Math.abs(best.slot - state.slot)) best = s;
  return best;
}

function renderAll() {
  renderHeader();
  renderAlert();
  renderModes();
  renderDayChips();
  renderViewerTime();
  renderForecast();
  renderLogHint();
}

function renderHeader() {
  $('siteName').textContent = state.cfg.site.name;
  const w = state.weather;
  if (!w) return;
  const when = fmtTime.format(new Date(w.fetched));
  $('updated').textContent = `Oostdijk, Rotterdam · updated ${when}${w.measuredUntil ? ' · measured weather until ' + fmtDate.format(new Date(w.measuredUntil)) : ''}${w.source === 'cache' ? ' (offline)' : ''}`;
  const mu = w.measuredUntil ? `measured (KNMI 344) until ${fmtDay.format(new Date(w.measuredUntil))} ${fmtDate.format(new Date(w.measuredUntil))} ${fmtTime.format(new Date(w.measuredUntil))}, then forecast` : 'forecast weather (Open-Meteo)';
  $('fcSource').textContent = `Weather: ${mu} · updated ${when}`;
}

function nightReason(sum) {
  if (!sum) return '';
  const parts = [];
  if (sum.nightCloud != null) parts.push(sum.nightCloud < 30 ? 'clear night' : sum.nightCloud < 70 ? 'partly cloudy night' : 'cloudy night');
  if (sum.nightWind != null) parts.push(sum.nightWind < 3 ? 'calm' : `wind ${sum.nightWind.toFixed(0)} m/s`);
  parts.push(`Tmin ${sum.minTo.toFixed(0)} °C`);
  return parts.join(' · ');
}

const dripsOn = (s) => !!s && s.dripTotalG > 5 && s.firstDripSlot != null;   // the yes/no the model is for
/** Drip periods of a day as text, e.g. "00:00–13:40, 20:30–24:00" (gaps under 30 min are bridged). */
const FILM_G = 2;   // g/m2 condensed on the ramp deck itself: a thin damp film (slippery), separate from drips
const rampFilm = (sm) => (sm.Wramp ?? 0) > FILM_G;
const filmWin = (day) => dripWin(day, rampFilm);

/**
 * The verdict for a day. With the weather scenarios available, the majority decides (drips if at least half of
 * them drip), and "sure" is the share that agrees. Without them: the main forecast, no certainty.
 */
function verdict(d) {
  const det = dripsOn(d?.summary);
  const e = ensDay(d?.key);
  const detFilm = filmWin(d);
  if (!e) return { drip: det, sure: null, win: det ? dripWin(d) : '', film: !!detFilm, filmWin: detFilm, filmSure: null, states: d?.summary?.states ?? [], det };
  const st = (sm) => state.ens.stats.get(sm.t);
  const drip = e.pDrip >= 0.5, film = e.pFilm >= 0.5;
  // times: where at least half the scenarios drip; if they agree on the day but not on the hour, the likeliest hours
  const maxP = Math.max(0, ...(d.samples ?? []).map((sm) => st(sm)?.pDrip ?? 0));
  const thr = Math.min(0.5, maxP * 0.6);
  const onDrip = (sm) => (st(sm)?.pDrip ?? 0) >= thr && thr > 0;
  const maxF = Math.max(0, ...(d.samples ?? []).map((sm) => st(sm)?.pFilm ?? 0));
  const onFilm = (sm) => (st(sm)?.pFilm ?? 0) >= Math.min(0.5, maxF * 0.6) && maxF > 0;
  const states = (d.summary?.states ?? []).map((x, h) => {
    const hs = d.samples.filter((sm) => sm.hour === h);
    if (drip && hs.some(onDrip)) return 'drip';
    return x === 'drip' ? 'wet' : x;
  });
  return {
    drip, sure: drip ? e.pDrip : 1 - e.pDrip, win: drip ? dripWin(d, onDrip) : '',
    film, filmWin: film ? (detFilm || dripWin(d, onFilm)) : '', filmSure: film ? e.pFilm : 1 - e.pFilm,
    states, det, pDrip: e.pDrip, n: e.n,
  };
}
const sureTxt = (p) => `${Math.round(capP(p) * 100)} % sure`;
const UNSURE = 0.7;   // below 70 % sure (30-70 % of the scenarios drip): an observation helps the model most
const isUnsure = (V) => V.sure != null && V.sure < UNSURE;

/** Hint on the Log screen: on an unsure day a check is extra useful; on a sure day, a surprise is. */
function renderLogHint() {
  const el = $('logHint');
  if (!el) return;
  const todayKey = localParts(Date.now()).key;
  const d = state.days.find((x) => x.key === todayKey);
  const V = d ? verdict(d) : null;
  if (!V || V.sure == null) { el.hidden = true; return; }
  el.hidden = false;
  el.className = `loghint${isUnsure(V) ? ' ask' : ''}`;
  el.innerHTML = isUnsure(V)
    ? `<b>Today is a toss-up</b> (${V.drip ? 'drips' : 'no drips'}, only ${sureTxt(V.sure)}). Your check is extra useful, especially between 07:00 and 11:00. "Not dripping" counts just as much.`
    : `Today: <b>${V.drip ? `drips${V.win ? ` ${V.win}` : ''}` : 'no drips'}</b>, ${sureTxt(V.sure)}. If you see something different, please log it: surprises teach the model the most.`;
}
function dripWin(day, on = (sm) => sm.dripTotal > 0.5) {
  const runs = [];
  let start = null, last = null;
  for (const sm of day?.samples ?? []) {
    if (on(sm)) {
      if (start != null && sm.slot - last > 3) { runs.push([start, last + 1]); start = null; }
      if (start == null) start = sm.slot;
      last = sm.slot;
    }
  }
  if (start != null) runs.push([start, last + 1]);
  return runs.map(([a, b]) => `${slotTime(a)}–${slotTime(b)}`).join(', ');
}

const fmtLongDay = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });

/** Plain-language prediction for the selected day, with the main reasons (Forecast tab). */
function renderStory() {
  const el = $('dayStory');
  const d = state.days[state.dayIdx];
  if (!el || !d) return;
  const S = d.samples;
  const V = verdict(d);
  const dripping = V.drip;
  const wetS = S.filter((sm) => sm.Wroof > 2 || sm.Wtruss > 2);
  // the moments that matter: the dripping, else the wet spell, else the night (00-08)
  const drip = S.filter((sm) => sm.dripTotal > 0.5);
  const focus = drip.length ? drip : wetS.length ? wetS : S.filter((sm) => sm.slot < 48);
  const mean = (f, arr = focus) => arr.reduce((a, sm) => a + f(sm), 0) / Math.max(1, arr.length);
  const r0 = (v) => String(Math.round(v) || 0);   // no "-0"
  const rh = (sm) => Math.min(100, (pSat(sm.Tdo) / pSat(sm.To)) * 100);
  const run = (arr) => arr.length ? `${slotTime(arr[0].slot)}–${slotTime(Math.min(144, arr[arr.length - 1].slot + 1))}` : '';

  let head;
  if (dripping) head = `Dripping expected${V.win ? ` ${V.win}` : ''}.`;
  else if (wetS.length) head = `The roof is wet inside ${run(wetS)}, but it should not drip.`;
  else head = 'Dry: no condensation expected.';

  const film = V.film ? V.filmWin : '';
  const why = [];
  if (V.sure != null && V.det !== V.drip) why.push(V.drip
    ? `The main forecast keeps it just dry, but ${Math.round(V.pDrip * V.n)} of the ${V.n} weather scenarios drip: the air is only slightly too humid in most of them.`
    : `The main forecast drips, but only ${Math.round(V.pDrip * V.n)} of the ${V.n} weather scenarios do: it is close to the line.`);
  const T = mean((sm) => sm.To), Td = mean((sm) => sm.Tdo), RH = mean(rh), cloud = mean((sm) => sm.cloud ?? 0), wind = mean((sm) => sm.wind ?? 0);
  why.push(`Outside it is about ${r0(T)} °C with ${RH.toFixed(0)} % relative humidity (dew point ${r0(Td)} °C)${RH >= 92 ? ': the air is almost saturated' : RH < 75 ? ': fairly dry air' : ''}.`);
  const roofGap = mean((sm) => sm.Tdi - sm.roofI);
  if (dripping || wetS.length) {
    const roofT = r0(mean((sm) => sm.roofI));
    const below = roofGap >= 0.3 ? `${roofGap.toFixed(1)} °C below the dew point of the air under it` : 'right at the dew point of the air under it';
    why.push(dripping
      ? `The roof sheet cools to about ${roofT} °C on the inside, ${below}, so water condenses on it and runs to the purlins.`
      : `The roof sheet cools to about ${roofT} °C on the inside, ${below}: a thin film forms, but not enough to run off and drip.`);
  }
  else why.push(`The roof sheet stays above the dew point of the air under it (about ${(-roofGap).toFixed(1)} °C margin), so no water forms.`);
  {
    const fS = S.filter(rampFilm);
    if (fS.length) {
      const under = Math.max(...fS.map((sm) => sm.Tdi - sm.ramp));
      why.push(`The ramp deck itself ${under >= 0.3 ? `gets up to ${under.toFixed(1)} °C colder than the dew point` : 'drops to the dew point'}: it warms up more slowly than the humid air, so a thin damp film forms on it, also where nothing drips. It is slippery until it dries.`);
    }
    else {
      const m = Math.max(0, Math.min(...S.map((sm) => sm.ramp - sm.Tdi)));
      why.push(`The ramp deck itself stays ${m < 0.2 ? 'just ' : ''}above the dew point${m >= 0.2 && (dripping || wetS.length) ? ` (at least ${m.toFixed(1)} °C)` : ''}, so no film forms on it${dripping ? '; it only gets wet where it drips' : ''}.`);
    }
  }
  if (cloud < 35) why.push('Clear sky: the thin roof loses heat to the sky and gets colder than the air.');
  else if (cloud > 80) why.push(`Overcast: the roof stays close to the air temperature${dripping || wetS.length ? ', but the air is humid enough that even that is cold enough' : ''}.`);
  else why.push('Partly cloudy: the roof cools a little below the air temperature.');
  if (wind < 2) why.push('Little wind, so the cold roof is not warmed by the outside air.');
  else if (wind > 6) why.push(`Windy (${wind.toFixed(0)} m/s): air blows through the gaps and keeps surfaces closer to the outside temperature.`);
  if (focus.some((sm) => (sm.fogLwc ?? 0) > 0.01)) why.push('Fog: the air carries tiny droplets that add water to the roof.');
  if (S.some((sm) => sm.frozen)) {
    const thaw = S.find((sm, i) => i > 0 && S[i - 1].frozen && !sm.frozen);
    why.push(`Below zero: frost forms on the roof${thaw ? ` and drips off when it thaws, around ${slotTime(thaw.slot)}` : ''}.`);
  }
  const sunMax = Math.max(...S.map((sm) => sm.sunElev ?? 0));
  const sunlit = S.filter((sm) => (sm.roofSun ?? 0) > 0.05);
  if (sunlit.length) why.push(`The sun reaches the roof ${run(sunlit)} and helps it dry.`);
  else if (sunMax > 0) why.push(`The sun gets only ${sunMax.toFixed(0)}° above the horizon and the 10 m wall to the south keeps it off the roof, so it barely helps the roof dry.`);
  if (dripping && drip.length) {
    const last = drip[drip.length - 1];
    if (last.slot < 140) why.push(`It stops around ${slotTime(last.slot + 1)}, when the roof warms up above the dew point and the water has run off.`);
  }

  const ask = isUnsure(V) ? `<p class="ask">The model is unsure about this day. If you are at the ramp, please <a href="#log">log</a> whether it drips, especially between 07:00 and 11:00. Dry counts too.</p>` : '';
  el.innerHTML = `<div class="storyhead"><b>${fmtLongDay.format(keyToDate(d.key))}</b>
      <a href="#viewer" class="linkbtn" id="storyOpen">Hour by hour →</a></div>
    <p class="verdict${dripping ? ' drip' : ''}">${head}</p>
    ${film ? `<p class="verdict film">Damp film on the ramp ${film}.</p>` : ''}
    ${V.sure != null ? `<p class="chance"><b>${dripping ? 'Drips' : 'No drips'}: ${sureTxt(V.sure)}</b> · ${film ? 'damp ramp' : 'no damp ramp'}: ${sureTxt(V.filmSure)} <small>(${Math.round(V.pDrip * V.n)} of ${V.n} weather scenarios drip)</small></p>` : ''}
    ${ask}
    <ul>${why.map((w) => `<li>${w}</li>`).join('')}</ul>`;
}

function renderAlert() {
  const el = $('alert');
  if (!el) return;   // banner removed from the Forecast tab
  const todayKey = localParts(Date.now()).key;
  const next = state.days.find((d) => d.key >= todayKey && dripsOn(d.summary));
  const drop = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c3.5 4.5 6 7.8 6 11a6 6 0 0 1-12 0c0-3.2 2.5-6.5 6-11z"></path></svg>';
  if (next) {
    const s = next.summary;
    el.className = 'card alert warn';
    el.innerHTML = `${drop}<div><strong>Dripping ${next.key === todayKey ? 'today' : `${fmtDay.format(keyToDate(next.key))} ${fmtDate.format(keyToDate(next.key))}`}, ${dripWin(next)}</strong><span>${nightReason(s)}</span></div>`;
  } else {
    el.className = 'card alert ok';
    el.innerHTML = `${drop}<div><strong>No dripping expected</strong><span>in the coming days</span></div>`;
  }
}

function renderModes() {
  const defs = [['cond', 'Condensation'], ['temp', 'Temperature']];
  if (!defs.some(([k]) => k === state.mode)) state.mode = 'cond';
  $('modes').innerHTML = defs.map(([id, label]) => `<button class="chip${state.mode === id ? ' on' : ''}" data-mode="${id}" aria-pressed="${state.mode === id}">${label}</button>`).join('');
}

function renderDayChips() {
  const todayKey = localParts(Date.now()).key;
  $('daychips').innerHTML = state.days.map((d, i) => {
    const r = d.summary?.risk;
    const mark = verdict(d).drip ? C.drip : null;   // dark red dot = drips that day
    const cls = `daychip${i === state.dayIdx ? ' on' : ''}${d.key === todayKey ? ' today' : ''}`;
    return `<button class="${cls}" data-day="${i}"${d.key === todayKey ? ' aria-current="date"' : ''}>${fmtDay.format(keyToDate(d.key))} ${fmtDate.format(keyToDate(d.key))}${mark ? `<i class="mark" style="background:${mark}"></i>` : ''}</button>`;
  }).join('');
  $('dayPrev').disabled = state.dayIdx <= 0;
  $('dayNext').disabled = state.dayIdx >= state.days.length - 1;
  // keep the selected day in view
  const on = $('daychips').querySelector('.daychip.on');
  if (on) {
    const box = $('daychips');
    const r = on.getBoundingClientRect(), rb = box.getBoundingClientRect();
    box.scrollLeft += r.left - rb.left - (rb.width - r.width) / 2;
  }
}

const slotTime = (slot) => `${String(Math.floor(slot / 6)).padStart(2, '0')}:${String((slot % 6) * 10).padStart(2, '0')}`;
function durText(slots) {
  const m = slots * 10;
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** Predicted drying for a day summary: when drips stop, when the ramp and the roof/steel are dry again. */
const dryAt = (slot) => (slot >= 108 ? 'still wet at 18:00' : `≈ ${slotTime(slot)}`);
function dryingText(day) {
  const V = verdict(day);
  if (!V.drip) return `No dripping this day${V.sure != null ? ` (${sureTxt(V.sure)})` : ''}`;
  return `Dripping ${V.win}${V.sure != null ? ` (${sureTxt(V.sure)})` : ''}`;
}

/** First moment after the selected time with water landing on the ground. */
function nextDrip() {
  for (let i = state.dayIdx; i < state.days.length; i++) {
    const samples = state.days[i].samples || [];
    for (const sm of samples) {
      if (i === state.dayIdx && sm.slot <= state.slot) continue;
      if (sm.dripTotal > 0.5) return { day: i, slot: Math.min(143, sm.slot + 1) };
    }
  }
  return null;
}

function renderViewerTime() {
  const sm = currentSample();
  if (!sm) return;
  $('slider').value = state.slot;
  $('time3d').textContent = `${String(Math.floor(state.slot / 6)).padStart(2, '0')}:${String((state.slot % 6) * 10).padStart(2, '0')}`;
  renderChart();
  renderMiniChart();
  const status = sm.dripTotal > 0.5 ? 'dripping' : 'not dripping';
  const puddle = '';
  $('readout').textContent = `${fmtDay.format(new Date(sm.t))} ${fmtTime.format(new Date(sm.t))} · truss ${f1(sm.truss)} °C · roof ${f1(sm.roofI)} °C · dew pt ${f1(sm.Tdi)} °C · ${status}${puddle}`;
  $('readout3d').textContent = `${fmtDay.format(new Date(sm.t))} ${fmtDate.format(new Date(sm.t))} ${fmtTime.format(new Date(sm.t))} · ${status}`;
  $('drying').textContent = dryingText(state.days[state.dayIdx]);
  let label;
  if (state.mode === 'cond') label = `Truss water ${sm.Wtruss.toFixed(0)} g/m² · roof ${sm.Wroof.toFixed(0)} g/m²${(sm.puddle ?? 0) > 0.05 ? ` · ramp ${sm.puddle < 10 ? sm.puddle.toFixed(1) : Math.round(sm.puddle)} ml standing` : ''}`;
  else label = `Truss ${f1(sm.truss)} °C · roof ${f1(sm.roofI)} °C · outside ${f1(sm.To)} °C`;
  const col = colorsFor(sm);
  const grad = (stops) => `linear-gradient(90deg, ${stops.map(([v, c]) => `${c} ${(((v - stops[0][0]) / (stops.at(-1)[0] - stops[0][0])) * 100).toFixed(0)}%`).join(', ')})`;
  let legend = '';
  if (state.mode === 'temp') legend = `<div class="tempbar" style="background:${grad(TEMP_STOPS)}"></div><div class="scale"><span>−5 °C</span><span>8 °C</span><span>25 °C</span></div>`;
  if (state.mode === 'cond' && (sm.puddle ?? 0) <= 0.05) {
    // no drip water on the ground now: say so, and offer the next moment it drips
    const next = nextDrip();
    legend += `<div class="nodrip">No drips at this time, so no spots on the ground.${next
      ? ` <button type="button" class="linkbtn" data-jump="${next.day},${next.slot}">Next drips: ${fmtDay.format(keyToDate(state.days[next.day].key))} ${slotTime(next.slot)} ›</button>`
      : ' No drips in this forecast.'}</div>`;
  }
  // the 3D view shows no text overlay; only the colour scale when temperatures are shown
  $('layerLabel').innerHTML = state.mode === 'temp' ? legend : '';
  $('layerLabel').hidden = state.mode !== 'temp';
  void label;
  if (state.viewer) {
    const cal = state.cfg.calibration;
    if (state.mode === 'cond') {
      state.viewer.setSurfaceWater({
        roof: sm.Wroof / (cal.retentionRoof * 1000),
        front: sm.Wfront / (cal.retentionRoof * 1000),
        purlin: sm.Wtruss / (cal.retentionSteel * 1000),
        web: (sm.Wweb ?? sm.Wtruss) / (cal.retentionSteel * 1000),
        line: sm.lineFill ?? 0,
        lineRows: sm.lineFillRows,
        dripRows: sm.dripRows,
        dripping: sm.dripTruss > 0.5,
      });
    } else {
      state.viewer.setColors(col);
    }
    // red spots only while it is dripping: the drops landing in the last half hour, per purlin row
    const dripping = sm.dripTotal > 0.5;
    // spots: the drops that landed in the last half hour, per beam row; even light dripping shows a few spots
    const day = state.days[state.dayIdx]?.samples ?? [];
    const recent = day.filter((x) => x.slot <= state.slot && x.slot > state.slot - 3);
    const rows = (sm.dripRows ?? []).map((_, k) => recent.reduce((a, x) => a + (x.dripRows?.[k] ?? 0) / 6, 0) * state.cfg.geometry.rampFootprint);
    state.viewer.setRampWater?.(rows, cal.puddleFilm ?? 0.2);
    // ramp blue only while it is dripping; wood (hardboard) colour otherwise
    if (state.mode === 'cond') state.viewer.setRampWet?.(dripping ? 0.6 : 0);
  }
}

/**
 * Three stacked charts for the selected day, sharing the time axis and the draggable time bar:
 * temperature, humidity, and condensation / wetness (water on roof and steel, drips, ramp).
 */
/** Chart width in px (the chart is drawn 1:1, so it fills the screen and text keeps its size), and the x mapping. */
const CHART_X0 = 34, CHART_PAD_R = 10;
function chartGeom(el) {
  const W = Math.max(280, Math.round(el?.clientWidth || el?.parentElement?.clientWidth || 330));
  const XW = W - CHART_X0 - CHART_PAD_R;
  return { W, XW, x: (slot) => CHART_X0 + (slot / 144) * XW };
}

/** Time labels every 3 hours from 00:00 to 00:00, with faint vertical guide lines. x(slot) maps 10-min slots. */
function timeTicks(x, yTop, yBottom, yText, size) {
  let out = '';
  const tight = x(18) - x(0) < 40;   // narrow screen: "03" instead of "03:00"
  for (let h = 0; h <= 24; h += 3) {
    const xx = x(h * 6).toFixed(1);
    out += `<line x1="${xx}" y1="${yTop}" x2="${xx}" y2="${yBottom}" stroke="#EEF1F4" stroke-width="1"></line>`
      + `<text x="${xx}" y="${yText}" font-size="${size}" fill="#4B5563" text-anchor="${h === 24 ? 'end' : 'middle'}">${String(h % 24).padStart(2, '0')}${tight ? '' : ':00'}</text>`;
  }
  return out;
}

/** Red vertical line at the current time, only on today's chart. */
const NOW_COL = '#DC2626';
function nowLine(d, x, yTop, yBottom, label = true) {
  const p = localParts(Date.now());
  if (!d || d.key !== p.key) return '';
  const xn = x(p.hour * 6 + p.minute / 10).toFixed(1);
  return `<line x1="${xn}" y1="${yTop}" x2="${xn}" y2="${yBottom}" stroke="${NOW_COL}" stroke-width="1.5"><title>Now</title></line>`
    + (label ? `<text x="${(+xn + 3).toFixed(1)}" y="${yTop + 9}" font-size="9.5" font-weight="600" fill="${NOW_COL}">now</text>` : '');
}

/** Flat dripping graph for the 3D tab: same time axis as the Forecast charts, with the draggable time bar. */
function renderMiniChart() {
  const d = state.days[state.dayIdx];
  if (!d || !$('chart3d')?.offsetParent) return;   // hidden tab: drawn when it opens
  $('day3d').textContent = `${fmtDay.format(keyToDate(d.key))} ${fmtDate.format(keyToDate(d.key))}`;
  $('dayPrev3d').disabled = state.dayIdx <= 0;
  $('dayNext3d').disabled = state.dayIdx >= state.days.length - 1;
  const { W, x } = chartGeom($('chart3d'));
  const arr = d.samples, H = 60, top = 4, bottom = H - 16;
  const gMax = Math.max(...arr.map((sm) => sm.dripTotal), DRIP_LEVELS.at(-1)[1]) * 1.08;
  const y = (v) => bottom - (Math.min(v, gMax) / gMax) * (bottom - top);
  const pts = arr.map((sm) => `${x(sm.slot).toFixed(1)},${y(sm.dripTotal).toFixed(1)}`).join(' L');
  const area = arr.length ? `<path d="M${x(arr[0].slot).toFixed(1)},${bottom} L${pts} L${x(arr.at(-1).slot).toFixed(1)},${bottom} Z" fill="${DRIP_FILL}" fill-opacity="0.9"></path>` : '';
  const high = `<line x1="${x(0)}" y1="${y(DRIP_LEVELS.at(-1)[1]).toFixed(1)}" x2="${x(144)}" y2="${y(DRIP_LEVELS.at(-1)[1]).toFixed(1)}" stroke="#9CA3AF" stroke-dasharray="3 3"></line>`;
  const cx = x(state.slot);
  const ticks = timeTicks(x, top, bottom, H - 3, 8.5);
  $('chart3d').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Dripping for the selected day; drag to choose the time">
    <line x1="${x(0)}" y1="${bottom}" x2="${x(144)}" y2="${bottom}" stroke="#E2E6EA"></line>${ticks}${area}${high}${nowLine(d, x, 0, bottom, false)}
    <text x="2" y="${top + 8}" font-size="10" fill="${DRIP_FILL}">drips</text>
    <line x1="${cx}" y1="0" x2="${cx}" y2="${bottom}" stroke="#14181C" stroke-width="1.5"></line>
    <rect x="${cx - 5}" y="${bottom - 2}" width="10" height="12" rx="3" fill="#14181C"></rect></svg>`;
}

// reference levels for the dripping chart, g/h over the whole space (one drop ≈ 0.05 g)
const DRIP_LEVELS = [['Low', 5], ['Medium', 20], ['High', 40]];

function renderChart() {
  const d = state.days[state.dayIdx];
  if (!d || !$('chart').offsetParent) return;   // hidden tab: drawn when it opens
  const arr = d.samples;
  const { W, x } = chartGeom($('chart'));
  const cx = x(state.slot);
  // Two quantities, both in ml:
  //  - dripping (solid red area, left axis, g/h falling from the beams)
  //  - condensation held on the roof and steel (dotted line, right axis)
  const ground = (sm) => sm.dripTotal ?? 0;   // g/h dripping
  // one scale for all days, so the end of one day lines up with the start of the next
  // top of the chart just above the higher of: the day's peak dripping, or the High reference line
  const ensAt = (sm) => state.ens?.stats.get(sm.t);
  // scale: the main forecast, the High line and the scenario band, but one wild scenario may not squash the rest
  const mainTop = Math.max(...arr.map(ground), DRIP_LEVELS.at(-1)[1]);
  const bandTop = Math.max(0, ...arr.map((sm) => ensAt(sm)?.drip[4] ?? 0));
  const gMax = Math.max(mainTop, Math.min(3 * mainTop, bandTop)) * 1.08;
  const H = 150, top = 6, bottom = H - 18;
  const yG = (v) => bottom - (v / gMax) * (bottom - top);
  const pts = arr.map((sm) => `${x(sm.slot).toFixed(1)},${yG(Math.min(ground(sm), gMax)).toFixed(1)}`);
  // reference lines: how much dripping is a little or a lot
  const refs = DRIP_LEVELS.filter(([, v]) => v <= gMax).map(([name, v]) => `<line x1="${x(0)}" y1="${yG(v).toFixed(1)}" x2="${x(144)}" y2="${yG(v).toFixed(1)}" stroke="#6B7280" stroke-width="1" stroke-dasharray="4 3"></line>
    <text x="${(x(144) - 2).toFixed(1)}" y="${(yG(v) - 3).toFixed(1)}" font-size="10" fill="#374151" text-anchor="end">${name}</text>`).join('');
  const clampG = (v) => Math.min(v, gMax);
  // certainty: light blue = 8 in 10 scenarios fall inside, darker blue = the middle half; the solid area is the main forecast
  const ensArr = arr.filter(ensAt);
  const band = (iLo, iHi, fill) => ensArr.length > 1 ? `<path d="M${ensArr.map((sm) => `${x(sm.slot).toFixed(1)},${yG(Math.min(ensAt(sm).drip[iHi], gMax)).toFixed(1)}`).join(' L')} L${ensArr.slice().reverse().map((sm) => `${x(sm.slot).toFixed(1)},${yG(Math.min(ensAt(sm).drip[iLo], gMax)).toFixed(1)}`).join(' L')} Z" fill="${fill}"></path>` : '';
  const bands = band(0, 4, '#DBEAFE') + band(1, 3, '#93C5FD');
  const area = arr.length ? `<path d="M${x(arr[0].slot).toFixed(1)},${bottom} L${pts.join(' L')} L${x(arr[arr.length - 1].slot).toFixed(1)},${bottom} Z" fill="${DRIP_FILL}" fill-opacity="${ensArr.length ? 0.55 : 0.9}" stroke="${DRIP_FILL}" stroke-width="1.2"></path>` : '';
  const fmtMl = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} L` : `${v < 10 && v % 1 ? v.toFixed(1) : Math.round(v)} ml`);
  const axisL = [0, gMax / 2, gMax].map((v) => `<text x="2" y="${(yG(v) + 3).toFixed(1)}" font-size="10" fill="${DRIP_FILL}">${Math.round(v)} g/h</text>`).join('');
  const ticksX = timeTicks(x, top, bottom, H - 4, 8.5);
  const obs = state.obs.filter((o) => localParts(o.t).key === d.key).map((o) => {
    const p = localParts(o.t);
    const xs = x(p.hour * 6 + Math.floor(p.minute / 10));
    const col = o.dripping ? C.drip : o.wet == null ? '#64748B' : wetScaleColor(o.wet);
    const what = `${o.dripping ? 'dripping' : 'not dripping'}${o.wet != null ? `, ramp ${o.wet}/10` : ''}`;
    return `<path d="M${xs - 5} 0 L${xs + 5} 0 L${xs} 8 Z" fill="${col}" stroke="#fff" stroke-width="0.8"><title>You logged: ${what}</title></path>`;
  }).join('');
  // damp film on the ramp deck: a band along the bottom of the chart
  const filmBand = arr.filter(rampFilm).map((sm) => `<rect x="${x(sm.slot).toFixed(1)}" y="${bottom - 6}" width="${(x(sm.slot + 1) - x(sm.slot) + 0.3).toFixed(1)}" height="6" fill="${FILM_COL}"></rect>`).join('');
  const handle = `<line x1="${cx}" y1="0" x2="${cx}" y2="${bottom}" stroke="#14181C" stroke-width="1.5"></line>
    <rect x="${cx - 5}" y="${bottom - 2}" width="10" height="13" rx="3" fill="#14181C"></rect>
    <line x1="${cx - 1.5}" y1="${bottom + 1}" x2="${cx - 1.5}" y2="${bottom + 8}" stroke="#fff"></line><line x1="${cx + 1.5}" y1="${bottom + 1}" x2="${cx + 1.5}" y2="${bottom + 8}" stroke="#fff"></line>`;
  $('chart').innerHTML = `<div class="chartpanel"><div class="charttitle">Dripping</div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Dripping from the beams for the selected day, grams per hour">
      <line x1="${x(0)}" y1="${bottom}" x2="${x(144)}" y2="${bottom}" stroke="#E2E6EA"></line>
      ${ticksX}${bands}${area}${filmBand}${refs}${obs}${nowLine(d, x, 0, bottom)}${handle}${axisL}</svg>
    <div class="keys"><span><i class="sq" style="background:${DRIP_FILL}"></i>Predicted dripping, g/h</span>${ensArr.length ? '<span><i class="sq" style="background:#93C5FD"></i>likely range</span><span><i class="sq" style="background:#DBEAFE"></i>possible range</span>' : ''}<span><i class="sq" style="background:${FILM_COL}"></i>Damp film on the ramp</span><span><i class="sw" style="border-top:1px dashed #6B7280;height:0"></i>Low ≈ a couple of drops/min · Medium ≈ a steady few · High ≈ heavy (as on 22 Nov)</span></div></div>`;
  $('chartClimate').innerHTML = linePanel('Temperature', '°C', [
      { v: (sm) => sm.To, color: '#9CA3AF', w: 1.5, label: 'Outside' },
      { v: (sm) => sm.Ti, color: '#0F766E', label: 'Inside air' },
      { v: (sm) => sm.roofI, color: '#64748B', label: 'Roof (inner skin)', band: 'roofI' },
      { v: (sm) => sm.truss, color: '#B45309', label: 'Steel' },
      { v: (sm) => sm.ramp, color: '#8B5E34', label: 'Ramp deck' },
      { v: (sm) => sm.Tdi, color: '#1D4ED8', dash: '5 4', label: 'Dew point inside', band: 'Tdi' },
    ])
    + linePanel('Humidity', '%', [
      { v: (sm) => Math.min(100, (pSat(sm.Tdo) / pSat(sm.To)) * 100), color: '#9CA3AF', w: 1.5, label: 'Outside' },
      { v: (sm) => sm.rhi * 100, color: '#0E7490', label: 'Inside', band: 'rhi', scale: 100 },
    ], { lo: 40, hi: 100 });

  /** A line chart on the same time axis, with the time bar. Range fits the day unless lo/hi are given. */
  function linePanel(title, unit, series, fixed = {}) {
    const Hh = 110, t0 = 6, b0 = Hh - 16;
    const bandOf = (sr, sm, i) => { const e = state.ens?.stats.get(sm.t)?.[sr.band]; return e ? e[i] * (sr.scale ?? 1) : NaN; };
    const vals = arr.flatMap((sm) => series.flatMap((sr) => [sr.v(sm), ...(sr.band ? [bandOf(sr, sm, 0), bandOf(sr, sm, 4)] : [])])).filter(Number.isFinite);
    let lo = fixed.lo ?? Math.floor(Math.min(...vals) - 0.5), hi = fixed.hi ?? Math.ceil(Math.max(...vals) + 0.5);
    if (hi - lo < 4) hi = lo + 4;
    const yy = (v) => b0 - ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (b0 - t0);
    // certainty bands (10-90 % and 25-75 % of the weather scenarios), in shades of blue
    const shades = series.filter((sr) => sr.band).map((sr) => {
      const pts = arr.filter((sm) => Number.isFinite(bandOf(sr, sm, 0)));
      if (pts.length < 2) return '';
      const poly = (a, b, fill) => `<path d="M${pts.map((sm) => `${x(sm.slot).toFixed(1)},${yy(bandOf(sr, sm, b)).toFixed(1)}`).join(' L')} L${pts.slice().reverse().map((sm) => `${x(sm.slot).toFixed(1)},${yy(bandOf(sr, sm, a)).toFixed(1)}`).join(' L')} Z" fill="${fill}" fill-opacity="0.35"></path>`;
      return poly(0, 4, '#BFDBFE') + poly(1, 3, '#93C5FD');
    }).join('');
    const lines = series.map((sr) => `<polyline points="${arr.map((sm) => `${x(sm.slot).toFixed(1)},${yy(sr.v(sm)).toFixed(1)}`).join(' ')}" fill="none" stroke="${sr.color}" stroke-width="${sr.w ?? 2}"${sr.dash ? ` stroke-dasharray="${sr.dash}"` : ''}></polyline>`).join('');
    const axis = [lo, (lo + hi) / 2, hi].map((v) => `<text x="2" y="${(yy(v) + 3).toFixed(1)}" font-size="10" fill="#6B7280">${Math.round(v)}${unit}</text>`).join('');
    const tk = timeTicks(x, t0, b0, Hh - 3, 8.5);
    const bar = `<line x1="${cx}" y1="0" x2="${cx}" y2="${b0}" stroke="#14181C" stroke-width="1.5"></line>`;
    const keys = series.map((sr) => `<span><i class="sw" style="${sr.dash ? `border-top:2px dashed ${sr.color};height:0` : `background:${sr.color}`}"></i>${sr.label}</span>`).join('');
    return `<div class="chartpanel"><div class="charttitle">${title}</div>
      <svg viewBox="0 0 ${W} ${Hh}" role="img" aria-label="${title} for the selected day">
        ${tk}<line x1="${x(0)}" y1="${b0}" x2="${x(144)}" y2="${b0}" stroke="#E2E6EA"></line>${shades}${lines}${nowLine(d, x, 0, b0, false)}${bar}${axis}</svg>
      <div class="keys">${keys}</div></div>`;
  }
}

function renderForecast() {
  renderStory();
  const todayKey = localParts(Date.now()).key;
  const col = { drip: C.drip, wet: C.w1, dry: C.dry, none: '#EEF1F4' };
  $('daylist').innerHTML = state.days.filter((d) => d.key >= todayKey && d.key <= shiftKey(todayKey, 6)).map((d) => {
    const s = d.summary;
    const i = state.days.indexOf(d);
    const V = verdict(d);
    const strip = V.states.map((st) => `<span style="background:${col[st]}"></span>`).join('');
    const yes = V.drip;
    const riskCol = yes ? C.drip : '#374151';
    const amount = yes ? V.win : '';
    const nObs = state.obs.filter((o) => localParts(o.t).key === d.key).length;
    return `<button class="dayrow${d.key === todayKey ? ' today' : ''}${d.key < todayKey ? ' past' : ''}${i === state.dayIdx ? ' sel' : ''}" data-day="${i}" aria-pressed="${i === state.dayIdx}">
      <div class="d"><b>${fmtDay.format(keyToDate(d.key))}</b><small>${fmtDate.format(keyToDate(d.key))}</small>${d.key < todayKey ? '<small class="tag">past</small>' : d.key === todayKey ? '<small class="tag now">today</small>' : ''}${isUnsure(V) ? '<small class="tag ask" title="The model is unsure about this day: an observation helps it most">log it</small>' : ''}</div>
      <div class="mid"><div class="strip" aria-hidden="true">${strip}</div><small>${V.film && V.filmWin ? `<span class="film">Ramp damp ${V.filmWin}</span> · ` : ''}${nightReason(s)}${nObs ? ` · ${nObs} observation${nObs > 1 ? 's' : ''}` : ''}${s && !s.complete ? ' · partial day' : ''}</small></div>
      <div class="r"><b style="color:${riskCol}">${s ? (yes ? 'Drips' : 'No drips') : '–'}</b><small>${amount}</small>${V.sure != null ? `<small class="chance">${sureTxt(V.sure)}</small>` : ''}</div></button>`;
  }).join('');
}


// ---------------------------------------------------------------- model screen
const FIELDS = {
  geomFields: [
    ['geometry', 'floorArea', 'Floor area', 'm²', 5, 400, 1],
    ['geometry', 'roofArea', 'Roof sheet area', 'm²', 5, 400, 1],
    ['geometry', 'roofPitchDeg', 'Roof pitch', '°', 0, 45, 1],
    ['geometry', 'frontArea', 'Front sheet area', 'm²', 0, 200, 1],
    ['geometry', 'volume', 'Air volume', 'm³', 10, 2000, 5],
    ['geometry', 'trussTubeLength', 'Total length of 40×40 tube', 'm', 0, 1000, 5],
    ['geometry', 'rampArea', 'Ramp surface', 'm²', 0, 300, 1],
    ['geometry', 'rampFootprint', 'Floor share under the ramp', '', 0, 1, 0.05],
    ['geometry', 'brickArea', 'Brick wall area', 'm²', 0, 200, 1],
    ['geometry', 'containerArea', 'Container walls facing the space', 'm²', 0, 300, 1],
  ],
  calFields: [
    ['calibration', 'airChanges', 'Air changes through cracks', '/h', 0, 20, 0.5],
    ['calibration', 'airChangesWind', 'Extra air changes per m/s wind', '/h', 0, 5, 0.1],
    ['calibration', 'windShelter', 'Wind shelter (local ÷ 10 m wind)', '', 0.1, 1, 0.05],
    ['calibration', 'floorWetness', 'Floor moisture (wet share of tiles)', '', 0, 0.5, 0.01],
    ['calibration', 'retentionSteel', 'Rusty steel holds before dripping', 'kg/m²', 0.02, 0.4, 0.01],
    ['calibration', 'retentionRoof', 'Roof sheet holds before dripping', 'kg/m²', 0.01, 0.2, 0.005],
    ['calibration', 'cavityVent', 'Air through the sheet channels (0 closed, 1 open)', '', 0, 1, 0.1],
    ['calibration', 'purlinPass', 'Share of run-off that gets past a purlin', '', 0, 1, 0.05],
    ['calibration', 'puddleFilm', 'Puddle film on the ramp', 'kg/m²', 0.05, 1, 0.05],
    ['calibration', 'runoffToTruss', 'Share of roof run-off reaching trusses', '', 0, 1, 0.05],
    ['calibration', 'trussTopShare', 'Share of tube touching the roof sheet', '', 0, 1, 0.05],
    ['calibration', 'trussContactH', 'Contact conductance tube ↔ sheet', 'W/m²K', 0, 200, 5],
    ['calibration', 'roofSkyView', 'Roof sky view (buildings around)', '', 0.3, 1, 0.05],
  ],
};

function renderModelForm() {
  for (const [id, list] of Object.entries(FIELDS)) {
    $(id).innerHTML = list.map(([sec, key, label, unit, min, max, step]) => {
      const v = state.cfg[sec][key];
      return `<div class="field"><div class="row"><label for="f-${key}">${label}</label><b id="v-${key}">${fmtVal(v, step)} ${unit}</b></div>
        <input id="f-${key}" type="range" min="${min}" max="${max}" step="${step}" value="${v}" data-sec="${sec}" data-key="${key}" data-unit="${unit}" data-step="${step}"></div>`;
    }).join('');
  }
  const m = state.cfg.materials;
  const sheetOpts = (sel) => Object.entries(SHEETS).map(([k, s]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${s.label} · U ${s.U}</option>`).join('');
  $('matFields').innerHTML = `
    <div class="field"><label for="m-roof">Roof sheet</label><select id="m-roof" data-mat="roofSheet">${sheetOpts(m.roofSheet)}</select></div>
    <div class="field"><label for="m-front">Front sheet</label><select id="m-front" data-mat="frontSheet">${sheetOpts(m.frontSheet)}</select></div>
    <div class="field"><label for="m-wall">Tube wall thickness</label><select id="m-wall" data-mat="tubeWall">
      ${[0.0015, 0.002, 0.003, 0.004].map((v) => `<option value="${v}"${v === m.tubeWall ? ' selected' : ''}>${(v * 1000).toFixed(1)} mm</option>`).join('')}</select></div>`;
  $('lat').value = state.cfg.site.lat;
  $('lon').value = state.cfg.site.lon;
  renderObs();
  renderParts();
}

function fmtVal(v, step) {
  const dec = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  return Number(v).toFixed(dec);
}

function wetScaleColor(v) {
  const t = Math.max(0, Math.min(10, v)) / 10;
  return lerpHex('#CBD5E1', '#B91C1C', t);
}

/** Model state at a moment (nearest 10-min sample), for comparing with an observation. */
function modelAt(t) {
  const all = state.result?.samples;
  if (!all?.length || t < all[0].t || t > all[all.length - 1].t + 600e3) return null;
  let best = all[0];
  for (const s of all) { if (Math.abs(s.t - t) < Math.abs(best.t - t)) best = s; if (s.t > t) break; }
  return best;
}

function renderObs() {
  const items = [...state.obs].sort((a, b) => b.t - a.t).slice(0, 30);
  $('obsList').innerHTML = items.length ? items.map((o) => `<div class="logrow"><span>${fmtDay.format(new Date(o.t))} ${fmtDate.format(new Date(o.t))} ${fmtTime.format(new Date(o.t))} · ${o.dripping == null ? 'dripping not noted' : o.dripping ? 'dripping' : 'not dripping'} · ramp ${o.wet ?? '–'}/10${o.note ? `<small>${escapeHtml(o.note)}</small>` : ''}</span>
    ${canDelete(o) ? `<button class="x" data-delobs="${o.id}" aria-label="Delete entry">×</button>` : ''}</div>`).join('') : '<div class="logrow"><small>Nothing logged yet</small></div>';
}

/** On the PC every entry can be deleted; in the shared log only your own, shortly after saving. */
function canDelete(o) {
  if (!LOG_URL) return true;
  const at = loadJSON(MINE_KEY, {})[o.id];
  return at != null && Date.now() - at < DELETE_HOURS * 3600e3;
}

function escapeHtml(t) {
  return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}


function renderParts() {
  const info = state.glbInfo;
  const cats = ['roof', 'front', 'truss', 'ramp', 'floor', 'brick', 'container', 'other'];
  if (!info) {
    $('parts').innerHTML = '<div class="partrow"><small>No 3D model loaded. Load a .glb file, or put it in app/models/space.glb.</small></div>';
    $('useAreas').hidden = true;
    return;
  }
  // one summary row per category, all parts in a collapsible list below
  const groups = new Map(cats.map((c) => [c, { n: 0, area: 0 }]));
  const rows = info.parts.map((p) => ({ ...p, cat: state.partMap[p.name] ?? p.cat }));
  for (const p of rows) { const g = groups.get(p.cat) ?? groups.get('other'); g.n++; g.area += p.area; }
  const summary = [...groups.entries()].filter(([, g]) => g.n).map(([c, g]) =>
    `<div class="partrow"><span>${CAT_LABEL[c] ?? c}</span><small>${g.n} part${g.n > 1 ? 's' : ''}</small></div>`).join('');
  const detail = rows.map((p) => `<div class="partrow"><span title="${p.name}">${p.name}</span><small>${p.area.toFixed(1)} m²</small>
    <select aria-label="Category for ${p.name}" data-part="${encodeURIComponent(p.name)}">${cats.map((c) => `<option value="${c}"${c === p.cat ? ' selected' : ''}>${CAT_LABEL[c] ?? c}</option>`).join('')}</select></div>`).join('');
  $('parts').innerHTML = `${summary}<details class="partdetails"><summary class="partrow"><span>Check or change part categories (${rows.length})</span></summary>${detail}</details>`;
  $('useAreas').hidden = false;
}

const CAT_LABEL = { roof: 'Roof sheet', front: 'Front / side sheet', truss: 'Trusses and purlins', ramp: 'Miniramp', floor: 'Floor', brick: 'Brick wall', container: 'Containers', other: 'Other (not modelled)' };

function areasFromModel() {
  if (!state.glbInfo || !state.viewer) return;
  const m = state.viewer.measure((mesh) => state.partMap[mesh.name] ?? mesh.userData.cat);
  const g = state.cfg.geometry;
  const set = (k, v, d = 1) => { if (Number.isFinite(v) && v > 0) g[k] = +v.toFixed(d); };
  set('roofArea', m.roofArea);
  set('frontArea', m.frontArea);
  set('roofPitchDeg', m.roofPitchDeg);
  set('floorArea', m.floorArea);
  set('volume', m.volume, 0);
  if (Number.isFinite(m.tubeLength) && m.tubeLength > 0) g.trussTubeLength = Math.round(m.tubeLength);
  saveCfg();
  renderModelForm();
  runSoon();
  toast('Roof, front, pitch, tube length, floor and volume taken from the 3D model. Check them under Geometry.');
}

function applyPartMap() {
  if (!state.viewer) return;
  for (const m of state.viewer.meshes) {
    const name = m.name || m.parent?.name;
    if (state.partMap[name]) m.userData.cat = state.partMap[name];
  }
  renderViewerTime();
}

async function loadGLBBuffer(buf, name) {
  if (!state.viewer) { toast('3D viewer not available'); return; }
  try {
    state.glbInfo = await state.viewer.loadGLB(buf);
    state.glbInfo.name = name;
    $('glbName').textContent = name;
    $('viewMsg').textContent = '';
    applyPartMap();
    renderParts();
  } catch (e) {
    toast(`Could not read the model: ${e.message}`);
  }
}

// ---------------------------------------------------------------- routing & events
/** Opened from this PC or the home network? Only then the Log (saved on the PC) is available. */
const AT_HOME = /^(localhost|127\.|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname) || location.protocol === 'file:';
/** The Log tab: with a shared log (Google Sheet) for everyone, otherwise only at home (saved on the PC). */
const LOG_ON = Boolean(LOG_URL) || AT_HOME;

function route() {
  if (!LOG_ON && location.hash === '#log') { location.hash = '#forecast'; return; }
  const v = (location.hash || '#forecast').slice(1);   // the forecast opens first
  for (const el of document.querySelectorAll('.view')) el.classList.toggle('active', el.id === `view-${v}`);
  for (const a of document.querySelectorAll('nav.bottom a')) a.classList.toggle('on', a.dataset.view === v);
  if (v === 'log') { syncObs(); renderObs(); renderLogHint(); }
  if (v === 'viewer') { state.viewer?.resize(); renderDayChips(); renderChart(); }
  window.scrollTo(0, 0);
}

function bind() {
  window.addEventListener('hashchange', route);
  $('refresh').addEventListener('click', () => refresh());
  $('modes').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    state.mode = b.dataset.mode;
    renderModes();
    renderViewerTime();
  });
  const stepDay = (delta) => {
    const i = Math.max(0, Math.min(state.days.length - 1, state.dayIdx + delta));
    if (i === state.dayIdx) return;
    state.followNow = false; state.dayIdx = i;
    renderDayChips();
    renderViewerTime();
  };
  $('dayPrev').addEventListener('click', () => stepDay(-1));
  $('dayPrev3d')?.addEventListener('click', () => stepDay(-1));
  // Today: jump to today's date and the current time
  $('goToday').addEventListener('click', () => {
    const now = localParts(Date.now());
    const i = state.days.findIndex((d) => d.key === now.key);
    if (i < 0) return;
    state.followNow = true; state.dayIdx = i;
    state.slot = now.hour * 6 + Math.floor(now.minute / 10);
    renderDayChips();
    renderViewerTime();
  });
  $('dayNext3d')?.addEventListener('click', () => stepDay(1));
  $('dayNext').addEventListener('click', () => stepDay(1));
  // mouse wheel scrolls the day row sideways
  $('daychips').addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { $('daychips').scrollLeft += e.deltaY; e.preventDefault(); }
  }, { passive: false });
  $('daychips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-day]');
    if (!b) return;
    state.followNow = false; state.dayIdx = +b.dataset.day;
    renderDayChips();
    renderViewerTime();
  });
  $('slider').addEventListener('input', (e) => { state.followNow = false; state.slot = +e.target.value; renderViewerTime(); });
  // cut (none / horizontal / across / along) and projection (3D / flat)
  // 3D view: always cut across the space; the slider moves the cut (0 % = front, 100 % = brick wall)
  const applyView = () => {
    const f = 0.3;   // fixed cut: 30 % in from the side, through one container
    state.viewer?.setCut('along', f, false);
    if (!state.cutCamSet && state.viewer?.lookAcross) { state.viewer.lookAcross(f); state.cutCamSet = true; }
  };
  state.applyView = applyView;
  // the time slider on the 3D tab follows the one on the Forecast tab
  $('layerLabel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump]');
    if (!b) return;
    const [day, slot] = b.dataset.jump.split(',').map(Number);
    state.followNow = false; state.dayIdx = day; state.slot = slot;
    renderDayChips();
    renderViewerTime();
  });
  // drag the vertical time bar on a chart (mouse, pen or finger): the Forecast charts and the flat graph on the 3D tab
  // one redraw per animation frame while dragging (recolouring the 3D model on every mouse move stutters)
  let rafPending = false;
  const setSlot = (sl) => {
    if (sl == null || sl === state.slot) return;
    state.followNow = false; state.slot = sl;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; renderViewerTime(); });
  };
  const enableDrag = (el) => {
    const slotFromEvent = (e) => {
      const svg = el.querySelector('svg');
      if (!svg) return null;
      const r = svg.getBoundingClientRect();
      const vbW = svg.viewBox.baseVal?.width || r.width;               // chart coordinates, whatever size it is drawn at
      const vx = ((e.clientX - r.left) / r.width) * vbW;
      return Math.max(0, Math.min(143, Math.round(((vx - CHART_X0) / (vbW - CHART_X0 - CHART_PAD_R)) * 144)));
    };
    let dragging = false;
    el.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('svg')) return;
      e.preventDefault();
      dragging = true;
      el.setPointerCapture(e.pointerId);
      setSlot(slotFromEvent(e));
    });
    el.addEventListener('pointermove', (e) => { if (dragging) setSlot(slotFromEvent(e)); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => { dragging = false; });
  };
  enableDrag($('chart'));
  enableDrag($('chartClimate'));
  if ($('chart3d')) enableDrag($('chart3d'));
  $('daylist').addEventListener('click', (e) => {
    const b = e.target.closest('[data-day]');
    if (!b) return;
    state.followNow = false; state.dayIdx = +b.dataset.day;
    const w = state.days[state.dayIdx].summary?.dripWindow;
    state.slot = w ? w[0] * 6 + 6 : 7 * 6;
    renderDayChips();
    renderViewerTime();
    renderForecast();   // stay on the Forecast tab: show this day's explanation
    window.scrollTo({ top: 0, behavior: 'smooth' });   // charts are at the top of the same tab
  });
  for (const id of ['geomFields', 'calFields']) {
    $(id).addEventListener('input', (e) => {
      const el = e.target;
      if (!el.dataset.key) return;
      state.cfg[el.dataset.sec][el.dataset.key] = +el.value;
      $(`v-${el.dataset.key}`).textContent = `${fmtVal(el.value, +el.dataset.step)} ${el.dataset.unit}`;
      saveCfg();
      runSoon();
    });
  }
  $('matFields').addEventListener('change', (e) => {
    const el = e.target;
    if (!el.dataset.mat) return;
    state.cfg.materials[el.dataset.mat] = el.dataset.mat === 'tubeWall' ? +el.value : el.value;
    saveCfg();
    runSoon();
  });
  for (const id of ['lat', 'lon']) {
    $(id).addEventListener('change', () => {
      const lat = +$('lat').value, lon = +$('lon').value;
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        state.cfg.site.lat = lat; state.cfg.site.lon = lon;
        saveCfg();
        refresh();
      }
    });
  }
  $('reset').addEventListener('click', () => {
    if (!confirm('Reset all settings to the defaults? Observations are kept.')) return;
    state.cfg = deepMerge(DEFAULTS, {});
    saveCfg();
    renderModelForm();
    refresh();
  });
  $('obsWet').addEventListener('input', () => { $('obsWetVal').textContent = $('obsWet').value; });
  for (const b of document.querySelectorAll('[data-drip]')) {
    b.addEventListener('click', () => {
      state.obsDrip = b.dataset.drip === 'yes';
      for (const x of document.querySelectorAll('[data-drip]')) x.setAttribute('aria-checked', String(x === b));
    });
  }
  // time = when Save is pressed, unless changed
  const setNow = () => { const n = new Date(); $('obsTime').value = new Date(n.getTime() - n.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const timeMode = (manual) => {
    state.obsTimeManual = manual;
    $('obsTime').hidden = !manual; $('obsNow').hidden = !manual; $('obsTimeEdit').hidden = manual;
    $('obsTimeText').textContent = manual ? 'Time:' : 'Time: now';
  };
  $('obsTimeEdit').addEventListener('click', () => { setNow(); timeMode(true); $('obsTime').focus(); });
  $('obsNow').addEventListener('click', () => timeMode(false));
  $('obsSave').addEventListener('click', () => {
    const v = $('obsTime').value;
    const t = state.obsTimeManual && v ? new Date(v).getTime() : Date.now();
    if (state.obsDrip == null) { toast('Choose Dripping or Not dripping'); return; }
    const entry = { id: newId(), t, created: Date.now(), dripping: state.obsDrip, wet: +$('obsWet').value, note: $('obsNote').value.trim() };
    state.obs.push(entry);
    saveJSON(OBS_KEY, state.obs);
    saveJSON(MINE_KEY, { ...loadJSON(MINE_KEY, {}), [entry.id]: Date.now() });
    saveJSON(QUEUE_KEY, [...loadJSON(QUEUE_KEY, []), { op: 'add', entry }]);
    syncObs();
    $('obsNote').value = '';
    timeMode(false);
    state.obsDrip = null;
    for (const x of document.querySelectorAll('[data-drip]')) x.setAttribute('aria-checked', 'false');
    $('obsWet').value = 0; $('obsWetVal').textContent = '0';
    renderObs();
    renderAll();
    toast('Saved');
  });
  $('obsList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-delobs]');
    if (!b) return;
    if (!confirm('Delete this entry?')) return;
    const id = b.dataset.delobs;
    state.obs = state.obs.filter((o) => o.id !== id);
    saveJSON(OBS_KEY, state.obs);
    const queue = loadJSON(QUEUE_KEY, []);
    const pendingAdd = queue.findIndex((q) => q.op === 'add' && q.entry.id === id);
    if (pendingAdd >= 0) queue.splice(pendingAdd, 1); else queue.push({ op: 'del', id });
    saveJSON(QUEUE_KEY, queue);
    renderObs();
    renderAll();
    syncObs();
  });
  $('glbInput').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const buf = await f.arrayBuffer();
    await loadGLBBuffer(buf, f.name);
    try { await idbPut('glb', { name: f.name, buf }); } catch { /* storage full */ }
  });
  $('parts').addEventListener('change', (e) => {
    const el = e.target.closest('[data-part]');
    if (!el) return;
    state.partMap[decodeURIComponent(el.dataset.part)] = el.value;
    saveJSON(PARTMAP_KEY, state.partMap);
    applyPartMap();
  });
  $('useAreas').addEventListener('click', areasFromModel);
}

async function initViewer() {
  try {
    const { Viewer } = await import('./viewer3d.js?v=20261201114528');
    state.viewer = new Viewer($('three'), {
      onPick: () => {},
    });
    // 1) a model uploaded on this device, 2) the model shipped with the site (models/space.glb)
    const saved = await idbGet('glb').catch(() => null);
    if (saved?.buf) {
      await loadGLBBuffer(saved.buf, saved.name);
    } else {
      const res = await fetch('models/space.glb', { cache: 'no-cache' }).catch(() => null);
      if (res?.ok) await loadGLBBuffer(await res.arrayBuffer(), 'space.glb (site model)');
    }
    $('viewMsg').textContent = state.glbInfo ? '' : 'No 3D model yet. Add one on the Model screen.';
    if (state.glbInfo) state.applyView?.();   // default cut: 30 % in from the front
    renderViewerTime();
  } catch (e) {
    console.warn('3D viewer unavailable', e);
    $('viewMsg').textContent = '3D view unavailable (offline?)';
    $('layerLabel').textContent = '3D view unavailable (offline?)';
  }
}

function init() {
  let rz; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { renderChart(); renderMiniChart(); }, 150); });
  if (!LOG_ON) document.querySelector('nav.bottom a[data-view="log"]')?.remove();   // public site without a shared log
  else { setInterval(syncObs, 60000); window.addEventListener('online', syncObs); }
  setInterval(autoRefresh, 60e3);
  document.addEventListener('visibilitychange', autoRefresh);
  window.condens = state;   // handy for inspecting from the browser console
  bind();
  route();
  renderModes();
  renderModelForm();
  const now = new Date();
  const c = cachedWeather();
  if (c) { state.weather = { ...c, source: 'cache' }; run(); }
  initViewer();
  refresh();
  if (LOG_ON) syncObs();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // a new version of the site installs in the background; when it takes over, reload once to show it
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js').then((reg) => {
      setInterval(() => reg.update().catch(() => {}), 10 * 60e3);   // also look for a new version while left open
    }).catch(() => {});
  }
}

init();
