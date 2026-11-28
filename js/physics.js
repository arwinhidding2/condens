// Basic physics: psychrometrics, sky radiation, convection correlations.
// Sources: see 01_literature_review.md (Berdahl & Martin 1984, Palyvos 2008,
// Pieters et al. 1994, De Zwart 1996 / Lewis analogy).

export const SIGMA = 5.670e-8;      // Stefan-Boltzmann [W m-2 K-4]
export const L_V = 2.45e6;          // latent heat of condensation [J kg-1]
export const CP_AIR = 1006;         // [J kg-1 K-1]
export const RHO_AIR = 1.2;         // [kg m-3]
export const LE23 = Math.pow(0.89, 2 / 3); // Lewis number^(2/3)
export const K = 273.15;

/** Saturation vapour pressure over water [Pa], T in °C (Buck 1981). */
export function pSat(T) {
  return 611.21 * Math.exp((18.678 - T / 234.5) * (T / (257.14 + T)));
}

/** Humidity ratio [kg/kg] from vapour pressure [Pa]. */
export function xFromPv(pv, p = 101325) {
  return 0.622 * pv / (p - pv);
}

export function pvFromX(x, p = 101325) {
  return x * p / (0.622 + x);
}

export function xSat(T, p = 101325) {
  return xFromPv(pSat(T), p);
}

/** Dew point [°C] from vapour pressure [Pa] (inverse Magnus). */
export function dewPoint(pv) {
  const a = 17.62, b = 243.12;
  const g = Math.log(Math.max(pv, 1) / 611.2);
  return b * g / (a - g);
}

/** Relative humidity [0-1]. */
export function rh(T, pv) {
  return pv / pSat(T);
}

/**
 * Effective sky temperature [°C].
 * Clear sky emissivity: Berdahl & Martin (1984), Td in °C.
 * Cloud correction: eps = epsClear + (1 - epsClear) * c * N, with low cloud
 * weighted fully and mid/high cloud partly (low cloud is warm and dense).
 */
export function skyTemp(Ta, Td, cloudTotal, cloudLow) {
  const t = Td / 100;
  const epsClear = Math.min(1, Math.max(0.5, 0.711 + 0.56 * t + 0.73 * t * t));
  const tot = (cloudTotal ?? 0) / 100;
  const low = (cloudLow ?? cloudTotal ?? 0) / 100;
  const nEff = Math.min(1, low + 0.5 * Math.max(0, tot - low));
  const eps = epsClear + (1 - epsClear) * 0.9 * nEff;
  return Math.pow(eps, 0.25) * (Ta + K) - K;
}

/** Outside wind convection, Palyvos (2008) leeward average. V = local wind [m/s]. */
export function hWind(V) {
  return 4.2 + 3.5 * Math.max(0, V);
}

/** Natural convection on a cold surface with air below (cold ceiling), Pieters et al. 1994. */
export function hCeilingCold(dT) {
  return 1.8 * Math.cbrt(Math.abs(dT));
}

/** Generic natural convection (vertical / upward-facing warm), ASHRAE simplified. */
export function hNatural(dT) {
  return 1.31 * Math.cbrt(Math.abs(dT));
}

/** Horizontal cylinder / small tube, laminar simplified: h = 1.32 (dT/D)^0.25. */
export function hTube(dT, D) {
  return 1.32 * Math.pow(Math.abs(dT) / D, 0.25);
}

/** Mass transfer coefficient on humidity-ratio basis [kg m-2 s-1 per kg/kg]. */
export function betaX(hc) {
  return hc / (CP_AIR * LE23);
}

/** Net long-wave flux into surface 1 from surface/environment 2 [W m-2]. */
export function lw(eps1, eps2, T1, T2) {
  const e = 1 / (1 / eps1 + 1 / eps2 - 1);
  return e * SIGMA * (Math.pow(T2 + K, 4) - Math.pow(T1 + K, 4));
}

/**
 * Beysens (2016) nightly dew estimate on an exposed planar condenser [mm per 12 h night].
 * Ta, Td in °C, N cloud cover in octa (0-8), V wind at 10 m [m/s], H elevation [km].
 */
export function beysensDew(Ta, Td, N, V, H = 0) {
  if (V > 4.4) return 0;
  const a = 1 + 0.204323 * H - 0.0238893 * H * H - (18.0132 - 1.04963 * H + 0.21891 * H * H) * 1e-3 * Td;
  const h = 0.37 * a * Math.pow((Td + K) / 285, 4) * (1 - N / 8) + 0.06 * (Td - Ta);
  return Math.max(0, h);
}

/**
 * Sun position (simplified NOAA / Astronomical Almanac formulas, accurate to ~0.5°).
 * t: time in ms (UTC). Returns elevation and azimuth in radians; azimuth from north, clockwise.
 */
export function sunPosition(t, latDeg, lonDeg) {
  const rad = Math.PI / 180;
  const d = t / 86400000 - 10957.5;                         // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
  const eps = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(eps) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = ((gmst * 15 + lonDeg) * rad) - ra;              // hour angle
  const lat = latDeg * rad;
  const elev = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(H));
  let az = Math.atan2(-Math.sin(H), Math.cos(lat) * Math.tan(dec) - Math.sin(lat) * Math.cos(H));
  if (az < 0) az += 2 * Math.PI;
  return { elev, az };
}

/**
 * Split global horizontal irradiance into beam (on the horizontal) and diffuse (Erbs et al. 1982).
 */
export function splitSolar(ghi, elev, t) {
  if (ghi <= 0) return { beamH: 0, diffuse: 0 };
  const doy = (t / 86400000) % 365.25;
  const i0 = 1361 * (1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365.25)) * Math.max(0.05, Math.sin(elev));
  const kt = Math.min(1, ghi / i0);
  let kd;
  if (elev < 0.05) kd = 1;
  else if (kt <= 0.22) kd = 1 - 0.09 * kt;
  else if (kt <= 0.8) kd = 0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4;
  else kd = 0.165;
  const diffuse = Math.min(ghi, kd * ghi);
  return { beamH: ghi - diffuse, diffuse };
}

/**
 * Sunlit share of a horizontal surface at height h inside the space, from the shadows of the high wall
 * at one end (height wallH, on side wallAzDeg as seen from the space: 180 = south) and the side
 * walls/containers (height sideH) along the length. Space size: width (across) x length (along).
 */
export function sunlitShare(sun, { h, wallH, sideH, width, length, wallAzDeg, wallExtent = 1e3 }) {
  if (sun.elev <= 0.01) return 0;
  const rel = sun.az - (wallAzDeg * Math.PI) / 180;
  const towardWall = Math.cos(rel);                         // > 0: sun is on the wall side
  const across = Math.abs(Math.sin(rel));
  const reach = 1 / Math.tan(sun.elev);                     // shadow length per metre of height
  // the wall only casts its shadow over the space if the sun is behind it, not past its ends:
  // seen from the middle of the space, the sun line meets the wall plane at a sideways offset
  const sideways = towardWall > 0 ? (length / 2) * Math.abs(Math.tan(rel)) : Infinity;
  const behindWall = sideways <= wallExtent + width / 2;
  const wallShadow = towardWall > 0 && behindWall ? Math.max(0, wallH - h) * reach * towardWall : 0;
  const sideShadow = Math.max(0, sideH - h) * reach * across;
  return Math.max(0, 1 - wallShadow / length) * Math.max(0, 1 - sideShadow / width);
}
