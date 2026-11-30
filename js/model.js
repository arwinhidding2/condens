// Lumped transient heat & moisture model of the skate space.
// See 02_model_specification.md. Pure module: no DOM, testable with node.

import {
  pSat, xFromPv, pvFromX, xSat, dewPoint, skyTemp, hWind, hCeilingCold,
  hNatural, hTube, betaX, lw, L_V, CP_AIR, RHO_AIR, sunPosition, splitSolar, sunlitShare,
} from './physics.js?v=20261130043753';
import { sheet } from './config.js?v=20261130043753';

const DT_DEFAULT = 10;    // s, explicit step (cfg.numerics.dt overrides)
const OUT_EVERY = 600;    // s, output resolution

const EPS_PC = 0.9;
const EPS_WOOD = 0.9;
const EPS_TILE = 0.93;
const EPS_BRICK = 0.93;
const EPS_PAINT = 0.9;
const C_PC = 1200;        // J kg-1 K-1

/** Linear interpolation of hourly weather at time t [ms]. */
function makeForcing(weather) {
  const n = weather.length;
  const t0 = weather[0].t;
  const step = n > 1 ? weather[1].t - weather[0].t : 3600e3;
  return function at(t) {
    let f = (t - t0) / step;
    f = Math.max(0, Math.min(n - 1, f));
    const i = Math.min(n - 2, Math.floor(f));
    const a = f - i;
    const w0 = weather[Math.max(0, i)], w1 = weather[Math.min(n - 1, i + 1)];
    const lerp = (k) => (w0[k] ?? 0) * (1 - a) + (w1[k] ?? 0) * a;
    // shortwave is the mean of the preceding hour -> evaluate half an hour later
    let fs = Math.max(0, Math.min(n - 1, f + 0.5));
    const is = Math.min(n - 2, Math.floor(fs));
    const as = fs - is;
    const ghi = (weather[is].ghi ?? 0) * (1 - as) + (weather[Math.min(n - 1, is + 1)].ghi ?? 0) * as;
    return {
      T: lerp('T'), Td: lerp('Td'), wind: lerp('wind'), cloud: lerp('cloud'),
      cloudLow: lerp('cloudLow'), ghi: Math.max(0, ghi), precip: lerp('precip'),
      // visibility [m]; missing = clear air (no fog)
      vis: (w0.vis ?? 99999) * (1 - a) + (w1.vis ?? 99999) * a,
      p: (lerp('p') || 1013.25) * 100,
    };
  };
}

/**
 * Run the simulation.
 * @param {Array} weather hourly records {t, T, Td, wind, cloud, cloudLow, ghi, precip, p}
 * @param {object} cfg merged DEFAULTS
 * @param {object} [opts] {initState: state to start from (skips the warm-up), snapshotAt: ms time to copy the state at}
 * @returns {{samples: Array, summary: object, snapshot?: object}}
 */
export function simulate(weather, cfg, opts = {}) {
  if (!weather || weather.length < 2) throw new Error('Need at least two weather records');
  const g = cfg.geometry, m = cfg.materials, c = cfg.calibration;
  const at = makeForcing(weather);
  const DT = cfg.numerics?.dt ?? DT_DEFAULT;

  // ---- derived properties -------------------------------------------------
  const roofSheet = sheet(m.roofSheet), frontSheet = sheet(m.frontSheet);
  const twoSkin = (s) => s.U < 5;
  // cavity resistance from the sheet's U-value; with open channel ends (cavityVent 0..1) outside air moves
  // through the channels, which short-circuits part of the insulating air gap
  const vent = Math.min(1, Math.max(0, c.cavityVent ?? 0));
  const rCav = (s) => Math.max(0.02, (1 / s.U - 0.17) * (1 - 0.6 * vent));
  const steelArea = g.trussTubeLength * 4 * m.tubeSize;              // m2
  const tubeSteel = (m.tubeSize ** 2 - (m.tubeSize - 2 * m.tubeWall) ** 2) * 7850; // kg/m
  const cSteel = (tubeSteel * 460) / (4 * m.tubeSize);               // J m-2 K-1
  // ramp deck: 18 mm tempered hardboard (Masonite), air on both faces; ASHRAE: 1010 kg/m3, 1340 J/kgK
  const cRampWood = (m.rampThickness ?? 0.018) * (m.rampDensity ?? 1010) * (m.rampHeatCap ?? 1340);   // J m-2 K-1
  const cContainer = 0.002 * 7850 * 460;
  const floorLayers = [
    { d: 0.06, lam: 1.3, rc: 2.0e6 },
    { d: 0.30, lam: 1.2, rc: 2.2e6 },
    { d: 0.60, lam: 1.2, rc: 2.4e6 },
  ];
  const brickLayers = [{ d: 0.1, lam: 0.8, rc: 1.6e6 }, { d: 0.1, lam: 0.8, rc: 1.6e6 }];
  const critPitch = g.roofPitchDeg >= c.critPitchDeg;
  // Truss split: top chords / purlins pressed against the roof sheet (node 'truss')
  // and the remaining web + bottom chords hanging in the air (node 'web').
  // Contact: the top face (1/4 of the tube perimeter) touches the inner skin through a
  // thin air gap; conductance h_c = λ_air/δ + radiation (Yovanovich contact model,
  // δ ≈ 1 mm -> ≈ 30 W m-2 K-1). Fin length of a 40x40x2 tube with h ≈ 5 W m-2 K-1 is
  // only ≈ 0.15 m, so the cold contact does not reach the web: hence two nodes.
  const fTop = Math.min(1, Math.max(0, c.trussTopShare ?? 0.35));
  const aTop = steelArea * fTop, aWeb = steelArea * (1 - fTop);
  const kContact = 0.25 * (c.trussContactH ?? 30);       // W per m2 top-chord surface per K
  const kTopWeb = 0.6;                                  // conduction through joints, W m-2 K-1 (top area)

  // ---- state ---------------------------------------------------------------
  const w0 = at(weather[0].t);
  const T0 = w0.T;
  const s = {
    roofO: T0, roofI: T0, frontO: T0, frontI: T0, truss: T0, web: T0, ramp: T0,
    floor: [T0, (T0 + c.deepGroundT) / 2, c.deepGroundT],
    brick: [T0, T0], cont: T0, contAir: T0, backAir: T0,
    Ti: T0, xi: xFromPv(pSat(w0.Td), w0.p),
    W: { roofO: 0, roofI: 0, frontO: 0, frontI: 0, truss: 0, web: 0, ramp: 0, floor: 0,
      lines: new Array(Math.max(1, Math.round(c.purlinRows ?? 4))).fill(0),
      puddles: new Array(Math.max(1, Math.round(c.purlinRows ?? 4))).fill(0),
      soil: (c.soilInitial ?? 0) * (c.soilCapacity ?? 5) },   // kg/m2 water in the sand under the tiles
      // puddles[k] [kg]: drip water standing on the ramp under purlin row k
      // lines[k] [kg]: run-off held on the lower edge of purlin row k (0 = just below the ridge)
  };

  if (opts.initState) Object.assign(s, structuredClone(opts.initState));
  let snapshot = null;
  const samples = [];
  const tStart = weather[0].t, tEnd = weather[weather.length - 1].t;
  let acc = { dripRoof: 0, dripTruss: 0, dripRamp: 0, condRoof: 0, condTruss: 0, n: 0, terms: null, eave: 0, dripRows: [] };

  for (let t = tStart, k = 0; t <= tEnd; t += DT * 1000, k++) {
    if (opts.snapshotAt != null && !snapshot && t >= opts.snapshotAt) snapshot = { t, s: structuredClone(s) };
    const w = at(t);
    const To = w.T;
    const xo = xFromPv(pSat(w.Td), w.p);
    const Tsky = skyTemp(w.T, w.Td, w.cloud, w.cloudLow);
    const Vloc = c.windShelter * w.wind;
    // outer convection on the sheets: 'bot' = greenhouse-cover correlation h = 2.8 + 1.2 V
    // (Bot 1983, used in greenhouse climate models); 'palyvos' = building facades (Palyvos 2008)
    const hOut = (c.outerConvection ?? 'palyvos') === 'bot' ? 2.8 + 1.2 * w.wind : hWind(Vloc);   // Bot: 10 m wind
    const raining = w.precip > 0.05;

    // ---- interior radiant environment ---------------------------------
    const aFloor = g.floorArea, aRamp = g.rampArea;
    const lowItems = [
      [aRamp, s.ramp], [aFloor * (1 - g.rampFootprint), s.floor[0]],
      [g.brickArea, s.brick[0]], [g.containerArea, s.cont], [g.frontArea, s.frontI],
    ];
    const lowA = lowItems.reduce((a, [A]) => a + A, 0);
    const Tlow = lowItems.reduce((a, [A, T]) => a + A * T, 0) / lowA;
    const allItems = [...lowItems, [g.roofArea, s.roofI], [aTop * 0.75, s.truss], [aWeb, s.web]];
    const allA = allItems.reduce((a, [A]) => a + A, 0);
    const Tmrt = allItems.reduce((a, [A, T]) => a + A * T, 0) / allA;

    // ---- solar ---------------------------------------------------------
    const wetRoof = Math.min(1, s.W.roofI / c.retentionRoof);
    const tauRoof = roofSheet.tau * (1 - 0.15 * wetRoof);
    // Sun: direct beam is shaded by the high wall at one end (south) and the containers along the sides;
    // diffuse light comes from the open sky (partly blocked by the same walls).
    const sun = sunPosition(t, cfg.site.lat, cfg.site.lon);
    const { beamH, diffuse } = splitSolar(w.ghi, sun.elev, t);
    const shadeGeo = { wallH: g.wallHeight ?? 6.0, sideH: g.sideHeight ?? 2.59, width: g.spaceWidth ?? 4.2,
      length: g.spaceLength ?? 6.6, wallAzDeg: g.wallAzimuthDeg ?? 180, wallExtent: g.wallExtent ?? 20 };
    const roofSun = sunlitShare(sun, { ...shadeGeo, h: g.roofHeight ?? 3.4 });
    const floorSun = sunlitShare(sun, { ...shadeGeo, h: 0.5 });
    const ghiRoof = beamH * roofSun + diffuse * 0.9;               // W/m2 on the roof sheet
    const Gin = (beamH * floorSun + diffuse * 0.75) * tauRoof * (c.solarInside ?? 1);   // W per m2 floor, inside
    const aSheet = 0.05;                             // absorptance per skin

    // ---- surface moisture helper --------------------------------------
    const ret = {
      roofO: c.retentionRoof, roofI: c.retentionRoof, frontO: c.retentionRoof,
      frontI: c.retentionRoof, truss: c.retentionSteel, web: c.retentionSteel, ramp: 0.05, floor: 0.2,
    };
    function flux(key, T, hc, xAir) {
      // + = condensation onto surface [kg m-2 s-1]
      let gk = betaX(hc) * (xAir - xSat(T, w.p));
      if (gk < 0) gk = Math.max(gk, -s.W[key] / DT);
      return gk;
    }

    // ---- roof sheet --------------------------------------------------
    const dRoofIn = s.Ti - s.roofI;
    const hRoofIn = hCeilingCold(dRoofIn) + 0.5;
    let gRoofO = raining ? 0 : flux('roofO', s.roofO, hOut, xo);
    if (raining) s.W.roofO = ret.roofO;
    const gRoofI = flux('roofI', s.roofI, hRoofIn, s.xi);
    const sv = c.roofSkyView;
    const qRoofOuterEnv = aSheet * ghiRoof
      + sv * lw(EPS_PC, 1, s.roofO, Tsky) + (1 - sv) * lw(EPS_PC, 0.9, s.roofO, To)
      + hOut * (To - s.roofO) + L_V * gRoofO;
    const qRoofInnerEnv = aSheet * ghiRoof * roofSheet.tau
      + hRoofIn * dRoofIn + lw(EPS_PC, 0.9, s.roofI, Tlow) + L_V * gRoofI
      + kContact * (s.truss - s.roofI) * aTop / g.roofArea;
    let dRoofO, dRoofI;
    if (twoSkin(roofSheet)) {
      const Ccav = (s.roofI - s.roofO) / rCav(roofSheet);
      const Cskin = roofSheet.mass * C_PC / 2;
      dRoofO = (qRoofOuterEnv + Ccav) / Cskin;
      dRoofI = (qRoofInnerEnv - Ccav) / Cskin;
    } else {
      const C = roofSheet.mass * C_PC;
      dRoofO = dRoofI = (qRoofOuterEnv + qRoofInnerEnv) / C;
    }

    // ---- front sheet -------------------------------------------------
    const dFrontIn = s.Ti - s.frontI;
    const hFrontIn = hNatural(dFrontIn) + 0.5;
    const gFrontO = raining ? 0 : flux('frontO', s.frontO, hOut, xo);
    const gFrontI = flux('frontI', s.frontI, hFrontIn, s.xi);
    const fv = c.frontSkyView;
    const qFrontOuter = aSheet * 0.4 * w.ghi
      + fv * lw(EPS_PC, 1, s.frontO, Tsky) + (1 - fv) * lw(EPS_PC, 0.9, s.frontO, To)
      + hOut * (To - s.frontO) + L_V * gFrontO;
    const qFrontInner = aSheet * 0.4 * w.ghi * frontSheet.tau + hFrontIn * dFrontIn
      + lw(EPS_PC, 0.9, s.frontI, Tmrt) + L_V * gFrontI;
    let dFrontO, dFrontI;
    if (twoSkin(frontSheet)) {
      const Ccav = (s.frontI - s.frontO) / rCav(frontSheet);
      const Cskin = frontSheet.mass * C_PC / 2;
      dFrontO = (qFrontOuter + Ccav) / Cskin;
      dFrontI = (qFrontInner - Ccav) / Cskin;
    } else {
      dFrontO = dFrontI = (qFrontOuter + qFrontInner) / (frontSheet.mass * C_PC);
    }

    // ---- trusses: top chords (touch the roof) and web ------------------
    // Interior long-wave: half of the view to the roof underside, half to the low surfaces.
    const sa = m.steelAbsorptance;
    const dTr = s.Ti - s.truss;
    const hTr = hTube(dTr, m.tubeSize) + 0.5;
    const gTr = flux('truss', s.truss, hTr, s.xi);
    const qTrRad = 0.75 * (0.6 * lw(m.steelEmissivity, EPS_PC, s.truss, s.roofI)
      + 0.4 * lw(m.steelEmissivity, 0.9, s.truss, Tlow));
    const qTrConv = 0.75 * hTr * dTr;
    const qTrCont = kContact * (s.roofI - s.truss) + kTopWeb * (s.web - s.truss);
    const qTrSol = sa * 0.25 * Gin;
    const qTrLat = 0.75 * L_V * gTr;
    const dTruss = (qTrRad + qTrConv + qTrCont + qTrSol + qTrLat) / cSteel;

    const dWe = s.Ti - s.web;
    const hWe = hTube(dWe, m.tubeSize) + 0.5;
    const gWe = flux('web', s.web, hWe, s.xi);
    const qWeRad = 0.5 * lw(m.steelEmissivity, EPS_PC, s.web, s.roofI)
      + 0.5 * lw(m.steelEmissivity, 0.9, s.web, Tlow);
    const qWe = qWeRad + hWe * dWe + sa * 0.25 * Gin + L_V * gWe
      + (aWeb > 0 ? kTopWeb * (s.truss - s.web) * aTop / aWeb : 0);
    const dWeb = qWe / cSteel;

    // ---- ramp (plywood, both faces in contact with air) ----------------
    const dRa = s.Ti - s.ramp;
    const hRa = hNatural(dRa) + 0.5;
    const gRa = flux('ramp', s.ramp, hRa, s.xi);
    const eRa = c.rampWetness * betaX(hRa) * Math.max(0, xSat(s.ramp, w.p) - s.xi);
    // Drip puddles: water spreads to a film of filmDepth (kg/m2), so the wetted area grows with
    // the volume; it evaporates from that area at the same Lewis-analogy rate as condensation,
    // driven by the ramp surface temperature and the indoor humidity.
    const film = c.puddleFilm ?? 0.2;
    const ePud = betaX(hRa) * Math.max(0, xSat(s.ramp, w.p) - s.xi);          // kg m-2 s-1
    const pudEvap = s.W.puddles.map((v) => Math.min(v / DT, ePud * v / film)); // kg/s per row
    const pudEvapSum = pudEvap.reduce((a, b) => a + b, 0);
    const qRa = 0.6 * Gin * g.rampFootprint * aFloor / aRamp
      + 2 * hRa * dRa + lw(EPS_WOOD, 0.9, s.ramp, Tmrt) + L_V * (gRa - eRa) - L_V * pudEvapSum / aRamp;
    const dRamp = qRa / cRampWood;   // qRa already includes both faces

    // ---- floor (tiles on sand) -----------------------------------------
    const f0 = s.floor[0];
    const dFl = s.Ti - f0;
    const hFl = hNatural(dFl) * 0.7 + 0.3;           // partly under the ramp
    const gFl = flux('floor', f0, hFl, s.xi);
    // Floor wetness follows the water in the sand under the tiles (rain soaks in through the cracks
    // and the ground, then drains away and evaporates into the room). With the soil model off it is
    // the fixed calibration value floorWetness.
    const soilOn = (c.rainToFloor ?? 0) > 0;
    const wetFloor = soilOn
      ? Math.min(1, c.floorWetness + (1 - c.floorWetness) * Math.min(1, s.W.soil / (c.soilCapacity ?? 5)))
      : c.floorWetness;
    const eFl = wetFloor * betaX(hFl) * Math.max(0, xSat(f0, w.p) - s.xi);
    const qFlSurf = 0.7 * Gin * (1 - g.rampFootprint)
      + hFl * dFl + lw(EPS_TILE, 0.9, f0, Tmrt) * (1 - 0.6 * g.rampFootprint)
      + L_V * (gFl - eFl);
    const dFloor = conductChain(s.floor, floorLayers, qFlSurf, c.deepGroundT, 0.5 / 1.2);

    // ---- brick wall --------------------------------------------------
    const b0 = s.brick[0];
    const hBr = hNatural(s.Ti - b0) + 0.5;
    const qBr = 0.1 * Gin + hBr * (s.Ti - b0) + lw(EPS_BRICK, 0.9, b0, Tmrt);
    // the other side of the brick wall is an unheated indoor space whose air follows outdoors slowly
    const dBrick = conductChain(s.brick, brickLayers, qBr, s.backAir, 1 / 8);
    const dBackAir = (To - s.backAir) / ((c.backSpaceTauH ?? 24) * 3600);

    // ---- container walls -----------------------------------------------
    const hCo = hNatural(s.Ti - s.cont) + 0.5;
    const qCo = 0.15 * Gin * 0.7 + hCo * (s.Ti - s.cont) + lw(EPS_PAINT, 0.9, s.cont, Tmrt)
      + 3 * (s.contAir - s.cont);
    const dCont = qCo / cContainer;
    const dContAir = (To - s.contAir) / (6 * 3600);

    // ---- indoor air: heat & moisture -----------------------------------
    // ventilation through the measured gaps (see config): wind and stack effect combined
    const gapAll = (g.gapEaves ?? 0) + (g.gapRidge ?? 0) + (g.gapLow ?? 0);
    const gapHigh = (g.gapEaves ?? 0) + (g.gapRidge ?? 0), gapLow = g.gapLow ?? 0;
    const aEff = gapHigh > 0 && gapLow > 0 ? 1 / Math.sqrt(1 / gapHigh ** 2 + 1 / gapLow ** 2) : 0;
    const qWind = (c.ventCv ?? 0.3) * (gapAll / 2) * Vloc;                                         // m3/s
    const qStack = (c.ventCd ?? 0.6) * aEff * Math.sqrt(2 * 9.81 * (g.gapHeight ?? 3) * Math.abs(s.Ti - To) / (To + 273.15));
    const n = (c.airChanges ?? 0) + (c.airChangesWind ?? 0) * Vloc + Math.hypot(qWind, qStack) * 3600 / g.volume;   // h-1
    const vent = RHO_AIR * g.volume * n / 3600;                // kg/s
    const Qconv = hRoofIn * g.roofArea * (s.roofI - s.Ti)
      + hFrontIn * g.frontArea * (s.frontI - s.Ti)
      + 0.75 * hTr * aTop * (s.truss - s.Ti) + hWe * aWeb * (s.web - s.Ti)
      + 2 * hRa * aRamp * (s.ramp - s.Ti)
      + hFl * aFloor * (f0 - s.Ti)
      + hBr * g.brickArea * (b0 - s.Ti)
      + hCo * g.containerArea * (s.cont - s.Ti);
    const dTi = (Qconv + vent * CP_AIR * (To - s.Ti)) / (RHO_AIR * CP_AIR * g.volume);
    const sink = gRoofI * g.roofArea + gFrontI * g.frontArea + gTr * aTop * 0.75 + gWe * aWeb
      + gRa * aRamp + gFl * aFloor;
    const source = eRa * aRamp + eFl * aFloor + pudEvapSum;
    const dxi = (vent * (xo - s.xi) + source - sink) / (RHO_AIR * g.volume);

    // ---- integrate -----------------------------------------------------
    s.roofO += dRoofO * DT; s.roofI += dRoofI * DT;
    s.frontO += dFrontO * DT; s.frontI += dFrontI * DT;
    s.truss += dTruss * DT; s.web += dWeb * DT; s.ramp += dRamp * DT;
    for (let i = 0; i < 3; i++) s.floor[i] += dFloor[i] * DT;
    for (let i = 0; i < 2; i++) s.brick[i] += dBrick[i] * DT;
    s.cont += dCont * DT; s.contAir += dContAir * DT; s.backAir += dBackAir * DT;
    s.Ti += dTi * DT;
    s.xi = Math.max(1e-4, s.xi + dxi * DT);

    // ---- fog: liquid droplets come in with the outside air ----------------
    // Fog liquid water content from visibility (Kunkel 1984: VIS[km] = 0.027 / LWC[g/m3]^0.88).
    // A share fogCapture of the droplets carried in by ventilation lands on the cold roof underside.
    const visKm = Math.max(0.03, w.vis / 1000);
    const lwc = visKm < 1 ? Math.min(0.5, Math.pow(0.027 / visKm, 1 / 0.88)) / 1000 : 0;   // kg/m3
    const fogIn = (g.volume * n / 3600) * lwc * (c.fogCapture ?? 0.5);                       // kg/s
    s.W.roofI += (fogIn * DT) / g.roofArea;
    acc.fog = (acc.fog || 0) + fogIn * DT;
    // ---- frozen water: below 0 °C condensate is rime / ice; it does not slide or drip until it thaws
    const roofFrozen = s.roofI < 0, steelFrozen = s.truss < 0;
    // rime / frost does not build up without limit: above frostMax (kg/m2) the excess falls or runs off
    const frostMax = c.frostMax ?? 0.15;
    if (roofFrozen && s.W.roofI > frostMax) s.W.roofI = frostMax;

    // ---- water stores, run-off and drip [kg] ---------------------------
    s.W.roofO += gRoofO * DT; s.W.frontO += gFrontO * DT;
    s.W.roofI += gRoofI * DT; s.W.frontI += gFrontI * DT;
    s.W.truss += gTr * DT; s.W.web += gWe * DT;
    s.W.ramp += gRa * DT; s.W.floor += gFl * DT;
    if (soilOn) {
      const rainKg = (w.precip / 3600) * c.rainToFloor;                    // mm/h -> kg m-2 s-1 into the sand
      const drain = s.W.soil / ((c.soilDrainDays ?? 3) * 86400);          // seeps away into the ground
      s.W.soil = Math.max(0, s.W.soil + (rainKg - drain - eFl) * DT);
    }
    for (const key of ['roofO', 'frontO', 'ramp', 'floor', 'frontI']) {
      s.W[key] = Math.min(Math.max(0, s.W[key]), ret[key]);
    }
    let dripRoof = 0, dripTruss = 0, runoffEave = 0;
    const dripRow = new Array(s.W.lines.length).fill(0);
    // Sheet drainage. Water above a thin residual film (roofResidual, drops too small to move)
    // slides off gradually with time constant roofDrainTau; above retentionRoof it runs off at
    // once. On a slope steeper than the critical angle this keeps feeding the purlins after
    // condensation has stopped, so dripping tails off instead of stopping abruptly.
    let sheetOut = 0;
    const wRes = c.roofResidual ?? ret.roofI;
    if (critPitch && !roofFrozen && s.W.roofI > wRes) {
      const drain = Math.min(s.W.roofI - wRes, ((s.W.roofI - wRes) / Math.max(60, c.roofDrainTau ?? 3600)) * DT);
      s.W.roofI -= drain;
      sheetOut += drain * g.roofArea;
    }
    if (!roofFrozen && s.W.roofI > ret.roofI) {
      sheetOut += (s.W.roofI - ret.roofI) * g.roofArea;
      s.W.roofI = ret.roofI;
    }
    if (sheetOut > 0) {
      const excess = sheetOut;                                // kg
      if (critPitch) {
        // Run-off along the underside meets the purlins that carry the sheet and gathers on
        // their lower edge (bottom face, 1/4 of the perimeter); the rest reaches the eaves.
        // Each purlin row catches the strip of sheet above it, plus whatever slipped past the
        // rows higher up (share purlinPass gets by where the sheet does not seal on the tube).
        // What passes the lowest row runs to the eaves and down the side sheets.
        const nR = s.W.lines.length, pass = Math.min(1, Math.max(0, c.purlinPass ?? 0.25));
        let carry = 0;
        for (let k = 0; k < nR; k++) {
          const inflow = excess * c.runoffToTruss / nR + carry;
          s.W.lines[k] += inflow * (1 - pass);
          carry = inflow * pass;
        }
        runoffEave += carry;
      } else {
        dripRoof = excess;
      }
    }
    s.W.roofI = Math.max(0, s.W.roofI);
    if (!steelFrozen && s.W.truss > ret.truss) {
      dripTruss += (s.W.truss - ret.truss) * aTop * 0.75;
      s.W.truss = ret.truss;
    }
    if (s.web >= 0 && s.W.web > ret.web) {
      dripTruss += (s.W.web - ret.web) * aWeb;
      s.W.web = ret.web;
    }
    s.W.truss = Math.max(0, s.W.truss); s.W.web = Math.max(0, s.W.web);
    // drip lines: each row's purlin edges (bottom face) hold retentionSteel per m2, then drip;
    // they evaporate when the steel is above the air's dew point
    const rowCap = c.retentionSteel * aTop / 4 / s.W.lines.length;     // kg per row
    const eLine = betaX(hTr) * Math.max(0, xSat(s.truss, w.p) - s.xi) * (aTop / 4 / s.W.lines.length) * DT;
    for (let k = 0; k < s.W.lines.length; k++) {
      if (steelFrozen && s.W.lines[k] > rowCap * 2) s.W.lines[k] = rowCap * 2;   // ice on the purlin edge: limited, the rest falls off
      if (!steelFrozen && s.W.lines[k] > rowCap) { dripRow[k] = s.W.lines[k] - rowCap; dripTruss += dripRow[k]; s.W.lines[k] = rowCap; }
      s.W.lines[k] = Math.max(0, s.W.lines[k] - eLine);
    }
    const lineTotal = s.W.lines.reduce((a, b) => a + b, 0);

    acc.dripRoof += dripRoof; acc.dripTruss += dripTruss; acc.eave += runoffEave;
    for (let k = 0; k < dripRow.length; k++) acc.dripRows[k] = (acc.dripRows[k] || 0) + dripRow[k];
    acc.dripRamp += (dripRoof + dripTruss) * g.rampFootprint;
    for (let k = 0; k < s.W.puddles.length; k++) {
      // drops from row k: the ramp covers rampFootprint of the floor under the purlins
      const fromRoof = critPitch ? 0 : dripRoof / s.W.puddles.length;
      s.W.puddles[k] = Math.max(0, s.W.puddles[k] + (dripRow[k] + fromRoof) * g.rampFootprint - pudEvap[k] * DT);
    }
    acc.condRoof += gRoofI * DT; acc.condTruss += gTr * DT;
    acc.n++;
    acc.terms = { rad: qTrRad, conv: qTrConv, contact: qTrCont, latent: qTrLat, solar: qTrSol };

    if ((k * DT) % OUT_EVERY === 0) {
      const hrs = (acc.n * DT) / 3600 || 1;
      const pvi = pvFromX(s.xi, w.p);
      samples.push({
        t,
        To, Tdo: w.Td, Tsky, sunElev: sun.elev * 180 / Math.PI, roofSun, floorSun, wind: w.wind, cloud: w.cloud, ghi: w.ghi, precip: w.precip,
        Ti: s.Ti, Tdi: dewPoint(pvi), rhi: Math.min(1, pvi / pSat(s.Ti)),
        roofO: s.roofO, roofI: s.roofI, frontI: s.frontI, truss: s.truss, web: s.web,
        ramp: s.ramp, floor: s.floor[0], brick: s.brick[0], cont: s.cont,
        Wroof: s.W.roofI * 1000, Wtruss: s.W.truss * 1000 + (aTop > 0 ? lineTotal / (aTop * 0.75) * 1000 : 0),
        lineFill: Math.min(1, Math.max(...s.W.lines) / Math.max(1e-9, rowCap)),        // fullest drip line 0..1
        lineFillRows: s.W.lines.map((v) => Math.min(1, v / Math.max(1e-9, rowCap))),  // per row, top -> bottom
        dripRows: s.W.lines.map((_, k) => ((acc.dripRows[k] || 0) * 1000) / hrs),    // g/h per row
        runoffEave: (acc.eave * 1000) / hrs,                                         // g/h to the eaves
        puddleRows: s.W.puddles.map((v) => v * 1000),                               // g on the ramp per row
        puddle: s.W.puddles.reduce((a, b) => a + b, 0) * 1000,
        floorWet: wetFloor,
        fogLwc: lwc * 1000,                                                         // g/m3 fog water outside
        frozen: roofFrozen,                                                         // 0..1 wet share of the floor                       // g on the ramp
        pudEvap: pudEvapSum * 3.6e6,                                                 // g/h drying
        Wweb: s.W.web * 1000, Wfront: s.W.frontI * 1000, Wramp: s.W.ramp * 1000,   // g/m2 condensed on the ramp itself
        WroofOut: s.W.roofO * 1000,
        condRoof: (acc.condRoof * 1000) / hrs,      // g m-2 h-1 (net)
        condTruss: (acc.condTruss * 1000) / hrs,
        dripTotal: ((acc.dripRoof + acc.dripTruss) * 1000) / hrs, // g/h
        dripTruss: (acc.dripTruss * 1000) / hrs,
        dripRamp: (acc.dripRamp * 1000) / hrs,
        terms: acc.terms,
        airChanges: n,
      });
      acc = { dripRoof: 0, dripTruss: 0, dripRamp: 0, condRoof: 0, condTruss: 0, n: 0, terms: null, eave: 0, dripRows: [] };
    }
  }
  return { samples, steelArea, summary: summarize(samples), snapshot };
}

/** 1-D conduction chain. Returns dT/dt per node. qSurf into node 0, far side to Tb through extra resistance rB. */
function conductChain(T, layers, qSurf, Tb, rB) {
  const n = layers.length;
  const d = new Array(n).fill(0);
  const cond = [];
  for (let i = 0; i < n - 1; i++) {
    const r = layers[i].d / (2 * layers[i].lam) + layers[i + 1].d / (2 * layers[i + 1].lam);
    cond.push((T[i + 1] - T[i]) / r);
  }
  const rLast = layers[n - 1].d / (2 * layers[n - 1].lam) + rB;
  const qB = (Tb - T[n - 1]) / rLast;
  const r0 = layers[0].d / (2 * layers[0].lam);
  // surface flux goes into the first node directly (thin surface approximation)
  void r0;
  for (let i = 0; i < n; i++) {
    let q = 0;
    if (i === 0) q += qSurf;
    if (i > 0) q -= cond[i - 1];
    if (i < n - 1) q += cond[i];
    if (i === n - 1) q += qB;
    d[i] = q / (layers[i].rc * layers[i].d);
  }
  return d;
}

/** Per-day summary keyed by local date (YYYY-MM-DD). */
export function summarize(samples, tz = 'Europe/Amsterdam') {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const days = new Map();
  for (const sm of samples) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(sm.t)).map((p) => [p.type, p.value]));
    const key = `${parts.year}-${parts.month}-${parts.day}`;
    const hour = parseInt(parts.hour, 10);
    if (!days.has(key)) {
      days.set(key, { key, hours: Array.from({ length: 24 }, () => ({ drip: 0, wet: 0, n: 0 })), dripRampG: 0, dripTotalG: 0, minTo: Infinity, maxWind: 0, cloudNight: [], n: 0, maxPuddle: 0, lastPuddle: null, lastSurfWet: null, lastDrip: null, firstDrip: null });
    }
    const d = days.get(key);
    const h = d.hours[hour];
    h.n++;
    h.drip = Math.max(h.drip, sm.dripTotal);
    h.wet = Math.max(h.wet, sm.Wroof, sm.Wtruss);
    d.dripRampG += sm.dripRamp * (OUT_EVERY / 3600);
    d.dripTotalG += sm.dripTotal * (OUT_EVERY / 3600);
    d.minTo = Math.min(d.minTo, sm.To);
    if (hour < 8) { d.cloudNight.push(sm.cloud); d.maxWind = Math.max(d.maxWind, sm.wind); }
    // drip window over the whole day (evening drips count too)
    {
      const slotAll = hour * 6 + Math.floor(parseInt(new Date(sm.t).toISOString().slice(14, 16), 10) / 10);
      if (sm.dripTotal > 0.5) { d.lastDrip = slotAll + 1; if (d.firstDrip == null) d.firstDrip = slotAll; }
    }
    // drying: last moment (before 18:00) that the ramp still has drip water / the roof or purlins are wet
    if (hour < 18) {
      const slot = hour * 6 + Math.floor(parseInt(new Date(sm.t).toISOString().slice(14, 16), 10) / 10);
      d.maxPuddle = Math.max(d.maxPuddle, sm.puddle ?? 0);
      if ((sm.puddle ?? 0) > 1) d.lastPuddle = slot + 1;
      if (sm.Wroof > 2 || sm.Wtruss > 2) d.lastSurfWet = slot + 1;
    }
    d.n++;
  }
  const out = [];
  for (const d of days.values()) {
    const states = d.hours.map((h) => (h.n === 0 ? 'none' : h.drip > 1 ? 'drip' : h.wet > 2 ? 'wet' : 'dry'));
    const cloud = d.cloudNight.length ? d.cloudNight.reduce((a, b) => a + b, 0) / d.cloudNight.length : null;
    const dripHours = states.map((st, i) => (st === 'drip' ? i : -1)).filter((i) => i >= 0);
    const risk = d.dripTotalG > 50 ? 'High' : d.dripTotalG > 5 ? 'Medium' : states.includes('wet') ? 'Wet' : 'Low';
    out.push({
      key: d.key, states, dripRampG: d.dripRampG, dripTotalG: d.dripTotalG, minTo: d.minTo,
      nightCloud: cloud, nightWind: d.maxWind, risk,
      dripWindow: dripHours.length ? [dripHours[0], dripHours[dripHours.length - 1] + 1] : null,
      complete: d.n >= 140,
      // predicted drying (10-min slot of the local day when it is dry again; null = stays dry)
      maxPuddleG: d.maxPuddle,
      rampDrySlot: d.maxPuddle > 1 ? d.lastPuddle : null,
      surfDrySlot: d.lastSurfWet,
      lastDripSlot: d.lastDrip,
      firstDripSlot: d.firstDrip ?? null,
    });
  }
  return out;
}
