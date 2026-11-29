// Default site, geometry, materials and calibration parameters.
// Values marked "cal" are meant to be tuned against observations.

// Shared observation log: the web-app address of the Google Sheet script (tools/google-sheet-log).
// Empty = the log is kept on this PC only (local server) and hidden on the public site.
export const LOG_URL = 'https://script.google.com/macros/s/AKfycbx7EO-wfhM6ZjermtW98pX7M70GTvDlKRFvqCCYn8AxzDgn0dKIRBLr_Lqcwj1Mgmm3/exec';

export const SHEETS = {
  single: { label: 'PC single-skin', U: 5.9, mass: 1.4, tau: 0.88 },
  mw6:    { label: 'PC multiwall 6 mm (2-wall)', U: 3.5, mass: 1.3, tau: 0.80 },
  mw10:   { label: 'PC multiwall 10 mm (2-wall)', U: 3.0, mass: 1.7, tau: 0.79 },
  mw16:   { label: 'PC multiwall 16 mm (3-wall)', U: 2.4, mass: 2.5, tau: 0.76 },
  // owner's sheets (28 Nov 2026): two PC skins with an air gap, ribs between them forming channels
  tw7:    { label: 'PC twin-wall 1 + 5 mm gap + 1 mm', U: 3.6, mass: 2.6, tau: 0.80 },
  tw11:   { label: 'PC twin-wall 1.5 + 8 mm gap + 1.5 mm', U: 3.4, mass: 3.8, tau: 0.78 },
  // measured on site (29 Nov 2026):
  // roof: one layer of polyester (GRP) sheet, 0.8-1 mm, ~1450 kg/m3; translucent, diffusing
  grp1:   { label: 'Polyester (GRP) sheet, single layer 0.8-1 mm', U: 6.0, mass: 1.3, tau: 0.75 },
  // front: channel sheet ("kanaalplaat") 15 mm, 0.5 mm skins, ribs every 12 mm, channels vertical
  cs15:   { label: 'Channel sheet 15 mm (0.5 mm skins, ribs every 12 mm)', U: 2.9, mass: 1.7, tau: 0.78 },
};

export const DEFAULTS = {
  site: {
    name: 'Velrome Miniramp',
    lat: 51.9005,   // Oostdijk 29, 3077 CP Rotterdam (Oud-IJsselmonde, on the Nieuwe Maas dike), PDOK
    lon: 4.5671,
    elevationKm: 0,
    historyFrom: '2026-11-20',  // show (hindcast) from this date; the day before is model spin-up
  },
  geometry: {           // measured from the 3D model (models/space.glb, 28 Nov 2026)
    floorArea: 27.6,      // m2 between the containers: 4.20 x 6.58 m
    roofArea: 32,         // m2 gable roof, two slopes of 2.37 x 6.74 m
    roofPitchDeg: 13.4,   // eaves 3.11 m, ridge 3.67 m
    frontArea: 21.5,      // m2 front gable + side strips above the containers + door
    volume: 94,           // m3 air under the roof
    trussTubeLength: 150, // m of tube: 5 trusses, 9 purlins, 2 eave beams, posts
    rampArea: 24,         // m2 riding surface (two transitions + flat), 3.4 m wide
    rampFootprint: 0.8,   // fraction of the floor under the ramp
    brickArea: 10.7,      // m2 back wall inside the space (window opening excluded)
    containerArea: 31.4,  // m2 two container sides facing the space (6.06 x 2.59 m)
    // orientation (owner, 28 Nov 2026): the ramp runs north-south; the high brick wall closes the south end
    wallAzimuthDeg: 180,  // direction of the high wall as seen from the space (180 = south)
    wallHeight: 10,       // m, brick wall (owner, 28 Nov 2026; the 3D model shows only the lower 6 m)
    wallExtent: 20,       // m the wall continues past the space on each side (owner)
    sideHeight: 2.59,     // m, containers along the east and west sides
    spaceWidth: 4.2,      // m between the containers
    spaceLength: 6.6,     // m, wall to front
    roofHeight: 3.4,      // m, mean height of the roof sheet
    // openings, measured on site (29 Nov 2026); all run the full 6.6 m length of the space
    gapEaves: 2 * 0.10 * 6.6,  // m2: 10 cm gap under the roof sheet on both sides, above the containers
    gapRidge: 0.02 * 6.6,      // m2: 20 mm gap along the ridge
    gapLow: 0.10 * 6.6,        // m2: 100 mm gap at floor level along the left container
    gapHeight: 3.0,            // m between the low gap and the high gaps (eaves ~3.1 m, ridge 3.7 m)
  },
  materials: {
    roofSheet: 'grp1',    // measured 29 Nov 2026: single polyester sheet, 0.8-1 mm, lying directly on the steel
    frontSheet: 'cs15',   // measured 29 Nov 2026: 15 mm channel sheet, vertical channels
    tubeSize: 0.03,       // m: trusses 30x30x3 mm (measured 29 Nov 2026)
    tubeWall: 0.003,      // m
    rampThickness: 0.018, // m, ramp deck: tempered hardboard (Masonite) (owner)
    rampDensity: 1010,    // kg/m3, high-density hardboard (ASHRAE Handbook)
    rampHeatCap: 1340,    // J/kgK, hardboard (ASHRAE Handbook)
    steelEmissivity: 0.9, // rusty steel
    steelAbsorptance: 0.8,
  },
  calibration: {
    // Ventilation through the measured gaps (ASHRAE Fundamentals, natural ventilation):
    //   wind:  Q = Cv * A_in * V_local,  A_in = half of all openings
    //   stack: Q = Cd * A_eff * sqrt(2 g H |Ti - To| / T), A_eff = low gap in series with the high gaps
    //   combined as sqrt(Qw^2 + Qs^2), plus a small base leak for other cracks
    airChanges: 0.5,        // h-1 base leak (door, front sheet joints)   cal
    ventCv: 0.3,            // wind effectiveness (ASHRAE: 0.25-0.35 for wind at an angle)   cal
    ventCd: 0.6,            // discharge coefficient of the gaps
    windShelter: 0.5,       // local / 10 m wind         cal
    floorWetness: 0.05,     // wet share of the floor when the sand under the tiles is dry   cal
    // Calibrated on 22 Nov 2026 (heavy dripping, slowing at 12:00, stopped about 13:00) after 25 mm of rain on 18-21 Nov:
    rainToFloor: 0,         // share of rain soaking into the sand under the floor (mechanism kept; not needed on measured weather)   cal KNMI 344
    soilCapacity: 5,        // kg/m2 of water at which the floor counts as fully wet
    soilDrainDays: 1.5,     // time constant for that water to seep away into the ground   cal on the logged observations
    soilInitial: 0.3,       // starting soil wetness (0-1) before the weather history
    outerConvection: 'palyvos', // outside of the sheets: Palyvos (2008); fits the measured weather better than Bot   cal KNMI 344
    roofResidual: 0.005,    // kg/m2 left on the sheet as a film that does not slide   cal 22 Nov
    frostMax: 0.03,         // kg/m2 of rime / frost the sheet can hold while frozen; it melts off when the sheet thaws   cal KNMI 344
    fogCapture: 0.5,        // share of fog droplets carried in by the air that lands on the roof underside   cal
    roofDrainTau: 1800,     // s: time constant for water (incl. meltwater) to slide down to the purlins   cal KNMI 344
    rampWetness: 0,         // ramp is a non-absorbing composite: no moisture buffer (owner, 28 Nov 2026)
    retentionRoof: 0.04,    // kg/m2 before drip (Pieters & Deltour 1999)
    retentionSteel: 0.08,   // kg/m2 rusty steel         cal
    critPitchDeg: 10,       // Gbiorczyk et al. 2004
    purlinRows: 4,          // purlin rows per roof slope below the ridge (3D model: 9 purlins = ridge + 2 x 4)
    purlinPass: 0.25,       // share of run-off that gets past a purlin row to the next one down  cal
    puddleFilm: 0.2,        // kg/m2: drip water spreads to a ~0.2 mm film on plywood  cal
    runoffToTruss: 1.0,     // share of roof run-off caught by the purlins (owner: all of it runs to the beams)  cal
    trussTopShare: 0.4,     // share of tube length pressed against the roof: the 9 purlins (59 of 150 m)  3D
    trussContactH: 30,      // W m-2 K-1 contact conductance tube top face <-> sheet; the sheet lies directly on the steel (29 Nov 2026)  cal
    roofSkyView: 0.9,
    frontSkyView: 0.45,
    backSpaceTauH: 24,      // h: the unheated space behind the brick wall follows outdoor temperature this slowly
    cavityVent: 0.5,        // front channel sheet: 0 = channels closed, 1 = air moves through them; not checked yet
    deepGroundT: 10.5,      // °C at ~1.5 m depth, Rotterdam
  },
};

export function sheet(key) {
  return SHEETS[key] ?? SHEETS.mw10;
}

export function deepMerge(base, over) {
  if (!over || typeof over !== 'object') return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const k of Object.keys(over)) {
    const b = base?.[k];
    const o = over[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && o && typeof o === 'object'
      ? deepMerge(b, o)
      : o;
  }
  return out;
}
