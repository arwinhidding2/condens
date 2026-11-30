// Weather forecast from Open-Meteo (free, no key). Cached in localStorage for offline use.

const CACHE_KEY = 'condens.weather.v1';
const VARS = [
  'temperature_2m', 'dew_point_2m', 'wind_speed_10m', 'cloud_cover', 'cloud_cover_low',
  'shortwave_radiation', 'precipitation', 'surface_pressure', 'visibility',
];

export async function fetchWeather(lat, lon, { pastDays = 3, forecastDays = 7 } = {}) {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: lat.toFixed(2),
    longitude: lon.toFixed(2),
    hourly: VARS.join(','),
    past_days: String(pastDays),
    forecast_days: String(forecastDays),
    wind_speed_unit: 'ms',
    timezone: 'GMT',
    timeformat: 'unixtime',
  }).toString();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
  const j = await res.json();
  const h = j.hourly;
  const records = h.time.map((ts, i) => ({
    t: ts * 1000,
    T: h.temperature_2m[i],
    Td: h.dew_point_2m[i],
    wind: h.wind_speed_10m[i],
    cloud: h.cloud_cover[i],
    cloudLow: h.cloud_cover_low[i],
    ghi: h.shortwave_radiation[i],
    precip: h.precipitation[i],
    p: h.surface_pressure[i],
    vis: h.visibility?.[i] ?? undefined,
    source: 'forecast',
  })).filter((r) => r.T != null && r.Td != null);
  // Measured weather from KNMI station 344 for the past hours it has published.
  // Replaces the forecast-model values there.
  let measuredUntil = null;
  try {
    const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
    // straight from KNMI (it allows browser requests), so this also works on the public site;
    // the local server's relay is the fallback
    let measured = await fetchKnmi(ymd(records[0].t), ymd(Date.now())).catch(() => null);
    if (!measured) {
      const res = await fetch(`api/knmi?start=${ymd(records[0].t)}&end=${ymd(Date.now())}`).catch(() => null);
      if (res?.ok) measured = (await res.json()).records;
    }
    if (measured) {
      const byT = new Map(measured.filter((r) => r.T != null && r.Td != null).map((r) => [r.t, r]));
      for (let i = 0; i < records.length; i++) {
        const m = byT.get(records[i].t);
        if (!m) continue;
        records[i] = { ...records[i], ...Object.fromEntries(Object.entries(m).filter(([, v]) => v != null)), source: 'KNMI 344' };
        measuredUntil = records[i].t;
      }
    }
  } catch { /* no local server or KNMI unreachable: forecast-model weather only */ }
  const payload = { fetched: Date.now(), lat, lon, records, measuredUntil };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(payload)); } catch { /* quota */ }
  return payload;
}

export function cachedWeather() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Fetch, falling back to the cache when offline. */
export async function getWeather(lat, lon, opts) {
  try {
    return { ...(await fetchWeather(lat, lon, opts)), source: 'live' };
  } catch (err) {
    const c = cachedWeather();
    if (c) return { ...c, source: 'cache', error: String(err) };
    throw err;
  }
}

/**
 * Measured hourly weather from KNMI station 344 (Rotterdam The Hague Airport), straight from the
 * KNMI climatology service (no key; published with ~1.5 days delay). Same conversion as tools/knmi.py.
 * KNMI hour HH (1-24) is the hour ending at HH:00 UTC.
 */
export async function fetchKnmi(start, end, station = 344) {
  const body = new URLSearchParams({ stns: String(station), vars: 'T:TD:FH:N:Q:RH:P:VV', start: `${start}01`, end: `${end}24` });
  const res = await fetch('https://www.daggegevens.knmi.nl/klimatologie/uurgegevens', { method: 'POST', body });
  if (!res.ok) throw new Error(`KNMI ${res.status}`);
  const visM = (code) => {
    if (code === '' || code == null) return undefined;
    const v = +code;
    if (v <= 49) return Math.max(50, v * 100);
    if (v <= 55) return 5500;
    if (v <= 80) return (v - 50) * 1000;
    return Math.min(70000, 30000 + (v - 80) * 5000);
  };
  const out = [];
  for (const line of (await res.text()).split(String.fromCharCode(10))) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const f = line.split(',').map((x) => x.trim());
    if (f.length < 10) continue;
    const [, ymd, hh, T, TD, FH, N, Q, RH, P, VV] = f;
    if (T === '' || TD === '') continue;
    const t = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)) + (+hh) * 3600e3;
    const n = N === '' ? null : +N;
    const cloud = n == null ? null : n >= 8 ? 100 : (n / 8) * 100;              // 9 = sky invisible (fog): overcast
    out.push({
      t, T: +T / 10, Td: +TD / 10, wind: FH === '' ? null : +FH / 10, cloud, cloudLow: cloud,
      ghi: Q === '' ? 0 : (+Q * 1e4) / 3600, precip: RH === '' ? 0 : (+RH === -1 ? 0.02 : +RH / 10),
      p: P === '' ? null : +P / 10, vis: visM(VV), source: `KNMI ${station}`,
    });
  }
  return out;
}

/**
 * ECMWF ensemble forecast (51 scenarios, 0.25°) from Open-Meteo: the weather run many times from slightly
 * different starting points. Their spread is the weather uncertainty. Returns up to `count` scenarios
 * (control + evenly picked members), each an array of hourly records like fetchWeather's.
 * Visibility is not in the ensemble: it is taken from `visByT` (the normal forecast) where available.
 */
export async function fetchEnsemble(lat, lon, { days = 8, count = 20, visByT = new Map() } = {}) {
  const vars = ['temperature_2m', 'dew_point_2m', 'cloud_cover', 'wind_speed_10m', 'shortwave_radiation', 'precipitation', 'surface_pressure'];
  const url = new URL('https://ensemble-api.open-meteo.com/v1/ensemble');
  url.search = new URLSearchParams({
    latitude: lat.toFixed(2), longitude: lon.toFixed(2), hourly: vars.join(','), models: 'ecmwf_ifs025',
    past_days: '1', forecast_days: String(days), wind_speed_unit: 'ms', timezone: 'GMT', timeformat: 'unixtime',
  }).toString();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ensemble ${res.status}`);
  const h = (await res.json()).hourly;
  const ids = Object.keys(h).filter((k) => /^temperature_2m(_member\d+)?$/.test(k)).map((k) => k.replace('temperature_2m', ''));
  const step = Math.max(1, ids.length / count);
  const pick = [...new Set(Array.from({ length: Math.min(count, ids.length) }, (_, i) => ids[Math.floor(i * step)]))];
  return {
    fetched: Date.now(),
    members: pick.map((m) => h.time.map((ts, i) => {
      const t = ts * 1000;
      const cloud = h[`cloud_cover${m}`][i];
      return {
        t, T: h[`temperature_2m${m}`][i], Td: h[`dew_point_2m${m}`][i], wind: h[`wind_speed_10m${m}`][i],
        cloud, cloudLow: cloud, ghi: h[`shortwave_radiation${m}`][i], precip: h[`precipitation${m}`][i],
        p: h[`surface_pressure${m}`][i], vis: visByT.get(t),
      };
    }).filter((r) => r.T != null && r.Td != null)),
  };
}
