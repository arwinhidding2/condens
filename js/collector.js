// Stand-alone exposed dew condenser: one inclined, insulated plate outdoors.
// Uses exactly the same physics functions as the skate-space model (sky
// temperature, Palyvos wind convection, Lewis-analogy mass transfer, grey-body
// long-wave). Used to check that chain against measured dew yields
// (Jacobs et al. 2008, Wageningen) and the Beysens (2016) dew formula.

import { pSat, xFromPv, xSat, skyTemp, hWind, betaX, lw, L_V } from './physics.js?v=20261129161727';

export const COLLECTOR_DEFAULTS = {
  tiltDeg: 30,          // Jacobs 2008 planar collector
  eps: 0.9,             // PVC / PE foil long-wave emissivity
  heatCap: 5600,        // J m-2 K-1: 4 mm PVC (1400 kg m-3 * 0.004 m * 1000 J kg-1 K-1)
  uBack: 1.0,           // W m-2 K-1: 3 cm styrofoam + back-side film
  windFactor: 0.65,     // wind at ~1 m over grass relative to 10 m (log profile, z0 = 3 cm)
  absorptance: 0.3,     // solar, light-coloured plate
  dt: 30,               // s
};

/**
 * Simulate the condenser over an hourly weather series.
 * Returns per "night" (12:00 UTC -> 12:00 UTC next day): peak stored water [mm],
 * gross condensation [mm], plus mean night weather.
 */
export function simulateCollector(weather, opts = {}) {
  const o = { ...COLLECTOR_DEFAULTS, ...opts };
  const svf = (1 + Math.cos((o.tiltDeg * Math.PI) / 180)) / 2;   // sky view factor
  let T = weather[0].T, W = 0;                                    // °C, kg m-2
  const nights = new Map();
  for (let i = 0; i < weather.length - 1; i++) {
    const a = weather[i], b = weather[i + 1];
    const key = nightKey(a.t);
    if (!nights.has(key)) nights.set(key, { key, peak: 0, gross: 0, precip: 0, hours: 0, To: 0, Td: 0, wind: 0, cloud: 0, dark: 0 });
    const n = nights.get(key);
    n.precip += a.precip ?? 0;
    if ((a.ghi ?? 0) < 1) { n.dark++; n.To += a.T; n.Td += a.Td; n.wind += a.wind; n.cloud += a.cloud; }
    const steps = Math.round((b.t - a.t) / 1000 / o.dt);
    for (let k = 0; k < steps; k++) {
      const f = k / steps;
      const To = a.T + (b.T - a.T) * f;
      const Td = a.Td + (b.Td - a.Td) * f;
      const V = (a.wind + (b.wind - a.wind) * f) * o.windFactor;
      const cloud = a.cloud + (b.cloud - a.cloud) * f;
      const cloudLow = (a.cloudLow ?? a.cloud) + ((b.cloudLow ?? b.cloud) - (a.cloudLow ?? a.cloud)) * f;
      const ghi = b.ghi ?? 0;                     // mean of the hour ending at b
      const p = ((a.p ?? 1013.25) * 100);
      const Tsky = skyTemp(To, Td, cloud, cloudLow);
      const h = hWind(V);
      const xo = xFromPv(pSat(Td), p);
      let g = betaX(h) * (xo - xSat(T, p));        // kg m-2 s-1, + = condensation
      if (g < 0) g = Math.max(g, -W / o.dt);
      if ((a.precip ?? 0) > 0.05) { g = 0; W = 0; }   // rain washes / disturbs the record
      const q = o.absorptance * ghi
        + svf * lw(o.eps, 1, T, Tsky) + (1 - svf) * lw(o.eps, 0.95, T, To)
        + h * (To - T) + o.uBack * (To - T) + L_V * g;
      T += (q / o.heatCap) * o.dt;
      W = Math.max(0, W + g * o.dt);
      if (g > 0) n.gross += g * o.dt;
      n.peak = Math.max(n.peak, W);
    }
    n.hours++;
    // the collector is scraped / drained at noon: start each night dry
    if (nightKey(b.t) !== key) W = 0;
  }
  return [...nights.values()].map((n) => ({
    key: n.key,
    peakMm: n.peak,            // kg m-2 == mm
    grossMm: n.gross,
    precip: n.precip,
    To: n.dark ? n.To / n.dark : null,
    Td: n.dark ? n.Td / n.dark : null,
    wind: n.dark ? n.wind / n.dark : null,
    cloud: n.dark ? n.cloud / n.dark : null,
    complete: n.hours >= 23,
  }));
}

/** Night label = date of the evening (12:00 UTC to 12:00 UTC). */
export function nightKey(t) {
  return new Date(t - 12 * 3600e3).toISOString().slice(0, 10);
}
