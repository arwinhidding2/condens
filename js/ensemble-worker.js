// Runs weather scenarios through the model in the background (a Web Worker), so the page stays responsive.
// Each scenario = one ECMWF ensemble member (weather uncertainty) with its own random draw of the
// site and building inputs that matter most (see "How certain?" on the How page):
//   - dew point offset between the weather data and the space by the river: normal, sd 0.5 °C (max ±1)
//   - how much sky the roof sees: 0.8-1.0
//   - water the rusty steel holds before it drips: 0.05-0.15 kg/m2
//   - wind shelter of the space: 0.35-0.65
import { simulate } from './model.js?v=20261130122029';
import { deepMerge } from './config.js?v=20261130122029';

function rng(seed) {                       // small seeded random generator (mulberry32): same draws every run
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

self.onmessage = (e) => {
  const { jobs, cfg, initState, t0 } = e.data;
  for (const { idx, weather } of jobs) {
    const r = rng(1000 + idx * 7919);
    const dTd = Math.max(-1, Math.min(1, 0.5 * normal(r)));
    const over = { calibration: {
      roofSkyView: 0.8 + 0.2 * r(),
      retentionSteel: 0.05 + 0.1 * r(),
      windShelter: 0.35 + 0.3 * r(),
    } };
    const w = weather.filter((x) => x.t >= t0).map((x) => ({ ...x, Td: Math.min(x.T, x.Td + dTd) }));
    let out = null;
    try {
      // the steel can hold a different amount in this scenario: scale the water already on it, as if it had
      // always been so (otherwise the difference falls off in the first step as a huge false drip)
      const k = over.calibration.retentionSteel / (cfg.calibration.retentionSteel || over.calibration.retentionSteel);
      const init = structuredClone(initState);
      if (k < 1 && init.W) {
        init.W.truss *= k; init.W.web *= k;
        if (Array.isArray(init.W.lines)) init.W.lines = init.W.lines.map((v) => v * k);
      }
      const res = simulate(w, deepMerge(cfg, over), { initState: init });
      const S = res.samples;
      out = {
        t: S.map((s) => s.t), drip: S.map((s) => s.dripTotal), film: S.map((s) => s.Wramp),
        roofI: S.map((s) => s.roofI), Tdi: S.map((s) => s.Tdi), rhi: S.map((s) => s.rhi), ramp: S.map((s) => s.ramp),
      };
    } catch { /* bad member: skip */ }
    self.postMessage({ idx, out });
  }
  self.postMessage({ done: true });
};
