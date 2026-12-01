// three.js viewer for the site model (GLB), coloured per surface category.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export const CATEGORIES = {
  roof: /roof|dak|sheet_top/i,
  front: /front|voor|facade/i,
  truss: /truss|spant|tube|buis|purlin|steel/i,
  ramp: /ramp|mini/i,
  floor: /floor|vloer|tile|tegel|ground/i,
  brick: /brick|wall|muur|baksteen/i,
  container: /container/i,
};

export function categorize(name) {
  for (const [cat, re] of Object.entries(CATEGORIES)) if (re.test(name)) return cat;
  return 'other';
}

const SPOT_MIN_R = 0.06;          // m: wet spots are drawn at least this size so single drops stay visible
const DROP_SPEED = 1.0;            // m/s on screen (slowed down so the drops can be followed)
const RAMP_COLOR = 0xa0703c;
const COPING_COLOR = 0xc0c6cc;    // steel coping pipe
const WALKWAY_COLOR = 0x1c1c1c;   // painted black walkway beside the ramp
const LABELS = { roof: 'Roof sheet', front: 'Front sheet', truss: 'Steel tube', ramp: 'Ramp part', floor: 'Floor', brick: 'Brick wall', container: 'Container', other: 'Other part' };

/** Round, slightly highlighted drop sprite (points are square by default). */
function dropTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(26, 24, 4, 32, 32, 30);
  g.addColorStop(0, '#ffffff');
  g.addColorStop(0.35, '#ffffff');
  g.addColorStop(1, '#bbbbbb');
  x.fillStyle = g;
  x.beginPath(); x.arc(32, 32, 30, 0, Math.PI * 2); x.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function isClear(o) {
  return [].concat(o.material).some((m) => m.transparent && (m.opacity ?? 1) < 0.9);
}

function forTriangles(mesh, fn) {
  const g = mesh.geometry, pos = g.attributes.position, idx = g.index, m = mesh.matrixWorld;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const count = idx ? idx.count : pos.count;
  for (let i = 0; i < count; i += 3) {
    a.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(m);
    b.fromBufferAttribute(pos, idx ? idx.getX(i + 1) : i + 1).applyMatrix4(m);
    c.fromBufferAttribute(pos, idx ? idx.getX(i + 2) : i + 2).applyMatrix4(m);
    fn(a, b, c);
  }
}

/** Area, enclosed volume, area-weighted |normal.y| and centroid height, in world units. */
export function meshStats(mesh) {
  const n = new THREE.Vector3(), t = new THREE.Vector3(), u = new THREE.Vector3();
  let area = 0, vol = 0, ny = 0, cy = 0;
  forTriangles(mesh, (a, b, c) => {
    n.subVectors(b, a).cross(t.subVectors(c, a));
    const ar = n.length() / 2;
    area += ar; ny += Math.abs(n.y) / 2; cy += ar * (a.y + b.y + c.y) / 3;
    vol += a.dot(u.crossVectors(b, c)) / 6;
  });
  return { area, vol: Math.abs(vol), ny: area ? ny / area : 0, cy: area ? cy / area : 0, box: new THREE.Box3().setFromObject(mesh) };
}

/**
 * Category from shape, for parts without a recognisable name (metres, y up):
 * - clear material: roof when mostly horizontal, else front/side sheet
 * - 40x40-like tube (volume/area ≈ 0.01 m) high up: truss/purlin; lower: other (door frame, coping)
 * - box ≈ 2.4 x 2.6 x 6 m: container; thin tall slab: brick wall; flat at the ground: floor; low parts: ramp
 */
export function categorizeByShape(o, st, y0, eave) {
  if (isClear(o)) return st.ny > 0.5 ? 'roof' : 'front';
  const s = st.box.getSize(new THREE.Vector3());
  const top = st.box.max.y - y0;
  const va = st.area ? st.vol / st.area : 0;
  if (va > 0.004 && va < 0.02 && Math.max(s.x, s.y, s.z) > 0.3) return st.cy - y0 >= 0.75 * eave ? 'truss' : 'other';
  if (s.y > 2 && s.y < 3.3 && Math.min(s.x, s.z) > 1.8 && va > 0.3) return 'container';
  if (Math.min(s.x, s.z) < 0.45 && s.y > 1 && Math.max(s.x, s.z) > 1 && va > 0.03) return 'brick';
  if (top < 0.15 && st.ny > 0.8) return 'floor';
  if (top < 1.6 && Math.max(s.x, s.z) > 0.5 && va > 0.02) return 'ramp';
  return 'other';
}

/**
 * One face of a sheet (multiwall ribs and extra skins ignored) and its plane normal.
 * The plane normal is taken from the largest triangle; faces parallel to it are summed and
 * divided by the number of distinct parallel layers (offsets clustered at 0.5 mm).
 */
function sheetFace(mesh) {
  const tris = [];
  const n = new THREE.Vector3(), t = new THREE.Vector3();
  forTriangles(mesh, (a, b, c) => {
    n.subVectors(b, a).cross(t.subVectors(c, a));
    const ar = n.length() / 2;
    if (ar) tris.push({ n: n.clone().normalize(), ar, p: a.clone() });
  });
  if (!tris.length) return { area: 0, normal: new THREE.Vector3(0, 1, 0) };
  const dom = tris.reduce((m, x) => (x.ar > m.ar ? x : m)).n.clone();
  if (dom.y < 0) dom.negate();
  let face = 0;
  const offs = [];
  for (const tr of tris) {
    if (Math.abs(tr.n.dot(dom)) < 0.995) continue;
    face += tr.ar;
    offs.push(tr.p.dot(dom));
  }
  offs.sort((x, y) => x - y);
  let layers = offs.length ? 1 : 0;
  for (let k = 1; k < offs.length; k++) if (offs[k] - offs[k - 1] > 0.0005) layers++;
  return { area: face / Math.max(1, layers), normal: dom };
}

/**
 * Drop overlapping duplicate copies, e.g. a merged "rust" copy of all steel on top of the
 * individual tubes. 1) Largest first: a mesh whose triangles (centroid + normal, 1 cm grid)
 * are ≥ 80 % present in the other remaining meshes is a copy. 2) A mesh lying inside another
 * mesh's box with ≥ 50 % of its area is a shorter copy of the same member.
 */
function withoutDuplicates(meshes) {
  const keysOf = (mesh) => {
    const keys = [];
    const n = new THREE.Vector3(), t = new THREE.Vector3();
    forTriangles(mesh, (a, b, c) => {
      n.subVectors(b, a).cross(t.subVectors(c, a));
      if (!n.lengthSq()) return;
      n.normalize();
      keys.push([(a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3].map((v) => Math.round(v * 100)).join(',')
        + '|' + [n.x, n.y, n.z].map((v) => Math.round(Math.abs(v) * 10)).join(','));
    });
    return keys;
  };
  const info = meshes.map((m) => ({ m, keys: keysOf(m), area: m.userData.stats.area, box: new THREE.Box3().setFromObject(m) }))
    .sort((a, b) => b.area - a.area);
  const count = new Map();
  for (const x of info) for (const k of new Set(x.keys)) count.set(k, (count.get(k) || 0) + 1);
  const kept = [];
  for (const x of info) {
    const uniq = new Set(x.keys);
    let shared = 0;
    for (const k of uniq) if (count.get(k) > 1) shared++;
    if (uniq.size && shared / uniq.size >= 0.8) {
      for (const k of uniq) count.set(k, count.get(k) - 1);   // remove the copy, keep the originals
      continue;
    }
    kept.push(x);
  }
  return kept.filter((a) => !kept.some((b) => b !== a && b.box.clone().expandByScalar(0.006).containsBox(a.box)
    && a.area >= 0.5 * b.area && a.area <= b.area)).map((x) => x.m);
}

export class Viewer {
  constructor(canvas, { onPick } = {}) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));   // sharper costs a lot on phones
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
    this.camera.position.set(9, 7, 11);
    this.ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.01, 200);   // plan and section views
    this.active = this.camera;
    this.view = '3d';
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 1.4, 0);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f80, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(6, 12, 4);
    this.scene.add(sun);
    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.meshes = [];
    this.drops = null;
    this.dripRate = 0;
    this.source = null;            // nothing is shown until the site model (GLB) is loaded
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => { this._down = [e.clientX, e.clientY]; });
    canvas.addEventListener('pointerup', (e) => this.pick(e));
    this.clock = new THREE.Clock();
    // draw only when needed: any change made through this viewer's methods marks the picture as out of date;
    // falling drops (and a free camera) keep it redrawing; a hidden 3D view is not drawn at all
    this.dirty = true;
    for (const name of Object.getOwnPropertyNames(Viewer.prototype)) {
      if (name === 'constructor' || name === 'tick' || typeof this[name] !== 'function') continue;
      const fn = this[name];
      this[name] = (...args) => { this.dirty = true; return fn.apply(this, args); };
    }
    this.controls.addEventListener('change', () => { this.dirty = true; });
    this.renderer.setAnimationLoop(() => this.tick());
  }

  resize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.view !== '3d') this.frameOrtho();
    if (this._lockF != null) this.lookAcross(this._lockF);   // keep the whole ramp in view at any size
  }

  clear() {
    this.root.clear();
    this.meshes = [];
    this.drops = null;
    this.drip = null;
  }

  /**
   * The walkway beside the ramp is painted black. In the model it is the part of the ramp's
   * base (the lowest, flattest ramp part) not covered by the ramp itself, so a black strip is
   * laid on top of the base wherever it sticks out sideways past the ramp.
   */
  paintWalkway() {
    const ramp = this.meshes.filter((m) => m.visible && m.userData.cat === 'ramp');
    if (ramp.length < 2) return;
    const box = (m) => new THREE.Box3().setFromObject(m);
    const base = ramp.reduce((a, b) => (box(b).max.y < box(a).max.y ? b : a));
    const bb = box(base);
    const rb = new THREE.Box3();
    for (const m of ramp) if (m !== base && box(m).max.y > bb.max.y + 0.1) rb.union(box(m));
    if (rb.isEmpty()) return;
    const mat = new THREE.MeshStandardMaterial({ color: WALKWAY_COLOR, roughness: 0.9 });
    const strip = (x0, x1) => {
      if (x1 - x0 < 0.15) return;
      const g = new THREE.PlaneGeometry(x1 - x0, bb.max.z - bb.min.z);
      g.rotateX(-Math.PI / 2);
      const m = new THREE.Mesh(g, mat);
      m.position.set((x0 + x1) / 2, bb.max.y + 0.002, (bb.min.z + bb.max.z) / 2);
      m.userData.walkway = true;
      this.root.add(m);
    };
    strip(bb.min.x, rb.min.x);
    strip(rb.max.x, bb.max.x);
    // decks: thin flat plates at the height of the ramp top belong to the ramp (wood colour)
    for (const m of this.meshes) {
      if (!m.visible || m.userData.cat !== 'other') continue;
      const b = box(m), sz = b.getSize(new THREE.Vector3());
      // coping: long thin pipe along the edge of the ramp top -> polished metal
      if (sz.y < 0.08 && Math.abs(b.max.y - rb.max.y) < 0.1 && Math.max(sz.x, sz.z) > 1.5 && Math.min(sz.x, sz.z) < 0.08) {
        m.userData.coping = true;
        m.userData.base = new THREE.Color(COPING_COLOR);
        for (const mat of [].concat(m.material)) {
          mat.color?.set(COPING_COLOR);
          if ('metalness' in mat) { mat.metalness = 0.25; mat.roughness = 0.35; }   // low metalness: no environment map to reflect
        }
        continue;
      }
      if (sz.y < 0.06 && Math.abs(b.max.y - rb.max.y) < 0.1 && sz.x * sz.z > 0.3) {
        m.userData.cat = 'ramp';
        m.userData.base = new THREE.Color(RAMP_COLOR);
        for (const mat of [].concat(m.material)) mat.color?.set(RAMP_COLOR);
      }
    }
  }

  /** Hide overlapping duplicate copies (e.g. a merged rust copy of all steel) so colours do not flicker. */
  hideDuplicates() {
    for (const cat of new Set(this.meshes.map((m) => m.userData.cat))) {
      const list = this.meshes.filter((m) => m.userData.cat === cat);
      const keep = new Set(withoutDuplicates(list));
      for (const m of list) if (!keep.has(m)) { m.visible = false; m.userData.duplicate = true; }
    }
  }

  /**
   * Drip geometry: purlins = horizontal tubes carrying the roof sheet (the sheet is found
   * within 10 cm straight above). Water running down the sheet gathers on their lower edge
   * (the drip line). Drops fall straight down from points along that edge; where they hit
   * the ramp (or floor) they leave spreading wet spots.
   */
  setupDrips() {
    const vis = this.meshes.filter((m) => m.visible);
    const roof = vis.filter((m) => m.userData.cat === 'roof');
    const targets = vis.filter((m) => !['roof', 'front', 'truss'].includes(m.userData.cat));
    const ray = new THREE.Raycaster();
    const up = new THREE.Vector3(0, 1, 0), down = new THREE.Vector3(0, -1, 0);
    const purlins = [];
    for (const m of this.meshes.filter((x) => x.userData.cat === 'truss')) {
      const b = new THREE.Box3().setFromObject(m);
      const sz = b.getSize(new THREE.Vector3());
      const c = b.getCenter(new THREE.Vector3());
      m.userData.part = 'web';
      if (sz.y > 0.08 || Math.max(sz.x, sz.z) < 1.5) continue;
      ray.set(new THREE.Vector3(c.x, b.max.y - 0.001, c.z), up);
      ray.far = 0.1;
      if (!ray.intersectObjects(roof, false).length) continue;
      m.userData.part = 'purlin';
      if (m.visible) purlins.push({ m, b, alongX: sz.x > sz.z });
    }
    // purlin rows by height: the highest is the ridge (no run-off reaches it), then row 0, 1, ...
    const heights = [...new Set(purlins.map((p) => Math.round(p.b.min.y * 30) / 30))].sort((a, b) => b - a);
    for (const p of purlins) p.row = heights.indexOf(Math.round(p.b.min.y * 30) / 30) - 1;
    const lineMat = new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.9 });
    const lines = [];
    const landings = [];
    for (const p of purlins) {
      const { b, alongX } = p;
      const len = alongX ? b.max.x - b.min.x : b.max.z - b.min.z;
      const c = b.getCenter(new THREE.Vector3());
      const geo = new THREE.CylinderGeometry(0.014, 0.014, len, 6);
      if (alongX) geo.rotateZ(Math.PI / 2); else geo.rotateX(Math.PI / 2);
      const line = new THREE.Mesh(geo, lineMat);
      line.position.set(c.x, b.min.y - 0.012, c.z);
      line.visible = false;
      line.userData.row = p.row;
      line.material = lineMat.clone();
      this.root.add(line);
      lines.push(line);
      for (let s = 0.06; s < len; s += 0.1) {
        const src = new THREE.Vector3(alongX ? b.min.x + s : c.x, b.min.y - 0.02, alongX ? c.z : b.min.z + s);
        ray.set(src, down);
        ray.far = 10;
        const hit = ray.intersectObjects(targets, false)[0];
        if (!hit) continue;
        const n = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : up.clone();
        if (n.y < 0) n.negate();
        landings.push({ src, hit: hit.point.clone(), n, cat: hit.object.userData.cat, row: p.row });
      }
    }
    // falling drops
    const nDrops = Math.min(600, landings.length * 2);
    const pos = new Float32Array(nDrops * 3);
    const which = new Uint16Array(nDrops);
    for (let i = 0; i < nDrops; i++) {
      which[i] = i % Math.max(1, landings.length);
      const L = landings[which[i]];
      if (!L) continue;
      pos[i * 3] = L.src.x; pos[i * 3 + 2] = L.src.z;
      pos[i * 3 + 1] = L.hit.y + Math.random() * (L.src.y - L.hit.y);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const drops = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xb91c1c, size: 0.08, map: dropTexture(), alphaTest: 0.4, transparent: true }));
    drops.visible = false;
    drops.frustumCulled = false;   // positions change every frame: a cached bounding sphere would hide them
    this.root.add(drops);
    // wet spots where drops land (ramp, floor): flat discs, radius set by setRampWater()
    // drops gather at discrete drip points (joints, bolts, rust bumps), roughly every 0.4 m along a purlin
    // drops land on the ramp and walkway, the floor, or (lowest beams, above the container walls) the container tops
    const spots = landings.filter((L) => L.cat === 'ramp' || L.cat === 'floor' || L.cat === 'container');
    const disc = new THREE.CircleGeometry(1, 20);
    const spotMat = new THREE.MeshBasicMaterial({ color: 0xb91c1c, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide });
    const inst = new THREE.InstancedMesh(disc, spotMat, Math.max(1, spots.length));
    // outline ring so small wet spots stand out against the ramp
    const ring = new THREE.InstancedMesh(new THREE.RingGeometry(1.0, 1.5, 24),
      new THREE.MeshBasicMaterial({ color: 0xf87171, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }), Math.max(1, spots.length));
    ring.count = spots.length;
    ring.visible = false;
    ring.frustumCulled = false;    // instance matrices change with time: never cull on a stale bounding sphere
    this.root.add(ring);
    inst.count = spots.length;
    inst.userData.jitter = spots.map(() => 0.6 + Math.random() * 0.8);
    inst.visible = false;
    inst.frustumCulled = false;
    this.root.add(inst);
    this.drip = { landings, which, drops, lines, lineMat, spots, inst, ring, nDrops, rowRates: [] };
  }

  /**
   * Water shown on the surfaces (condensation layer), with the spatial pattern the physics
   * implies: sheets wetter towards their lower edge (run-off), purlins carry the drip line on
   * their lower edge. Fill fractions 0..1 of the drip limit: {roof, front, purlin, web, line, dripping}.
   */
  setSurfaceWater(w) {
    const wetCol = (f) => {
      const c = new THREE.Color(0xe2e8f0);
      if (f <= 0.01) return c;
      if (f < 0.5) return c.lerp(new THREE.Color(0xfca5a5), f / 0.5);
      return new THREE.Color(0xfca5a5).lerp(new THREE.Color(0xb91c1c), Math.min(1, (f - 0.5) / 0.5));
    };
    const v = new THREE.Vector3();
    for (const m of this.meshes) {
      const cat = m.userData.cat;
      let f = null;
      if (cat === 'roof') f = w.roof;
      else if (cat === 'front') f = w.front;
      else if (cat === 'truss') f = m.userData.part === 'purlin' ? w.purlin : w.web;
      if (f != null && !Number.isFinite(f)) f = 0;
      const mats = [].concat(m.material);
      if (f == null) {
        for (const mat of mats) {
          if (mat.vertexColors) { mat.vertexColors = false; mat.needsUpdate = true; }
          if (mat.color) mat.color.copy(m.userData.base);
        }
        continue;
      }
      const geo = m.geometry;
      const posA = geo.attributes.position;
      if (!geo.attributes.color) geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(posA.count * 3), 3));
      const col = geo.attributes.color;
      const b = m.userData.box ?? (m.userData.box = new THREE.Box3().setFromObject(m));
      const h = Math.max(1e-6, b.max.y - b.min.y);
      for (let i = 0; i < posA.count; i++) {
        v.fromBufferAttribute(posA, i).applyMatrix4(m.matrixWorld);
        const rel = (v.y - b.min.y) / h;                       // 0 = lowest edge
        let k;
        if (m.userData.part === 'purlin') k = rel < 0.5 ? 1 + w.line : 0.8;   // drip line on the lower edge
        else k = cat === 'truss' ? 1 : 1.35 - 0.7 * rel;       // run-off: lower part wetter
        const c = w.dripping && m.userData.part === 'purlin' && rel < 0.5 ? new THREE.Color(0x7f1d1d) : wetCol(f * k);
        col.setXYZ(i, c.r, c.g, c.b);
      }
      col.needsUpdate = true;
      for (const mat of mats) {
        if (!mat.vertexColors) { mat.vertexColors = true; mat.needsUpdate = true; }
        mat.color.set(0xffffff);
      }
    }
    if (this.drip) {
      for (const L of this.drip.lines) L.visible = false;   // drip simulation not shown for now
    }
  }

  /**
   * Puddles on the ramp where drops land. rows = grams of standing water under each purlin row
   * (model), spread as a film of `film` kg/m2, so a spot's area grows with its volume.
   */
  /** Ramp colour from its wetness 0..1: wood brown (dry) -> blue (wet). */
  setRampWet(f) {
    // dry: wood; wet: light blue (nearly dry) to deep blue (very wet)
    const c = f <= 0 ? new THREE.Color(RAMP_COLOR) : new THREE.Color(0x93c5fd).lerp(new THREE.Color(0x1d4ed8), Math.min(1, f));
    for (const m of this.meshes) {
      if (m.userData.cat !== 'ramp') continue;
      for (const mat of [].concat(m.material)) { if (mat.vertexColors) { mat.vertexColors = false; mat.needsUpdate = true; } mat.color?.copy(c); }
    }
  }

  setRampWater(rows, film = 0.2) {
    const d = this.drip;
    if (!d || !d.spots.length) return;
    const arr = Array.isArray(rows) ? rows : [rows];
    const nRows = arr.length;
    const rowOf = (L) => (nRows === 1 ? 0 : Math.max(0, Math.min(nRows - 1, L.row)));
    // drip points of each row, in order along the beams (both roof slopes share a row)
    if (!d.order) {
      d.order = new Array(nRows).fill(0).map(() => []);
      d.spots.forEach((L, i) => d.order[rowOf(L)]?.push(i));
      for (const list of d.order) list.sort((a, b) => d.spots[a].hit.z - d.spots[b].hit.z || d.spots[a].hit.x - d.spots[b].hit.x);
    }
    // about one spot per drop (≈ 0.05 g), spread evenly along the row; more water -> more spots,
    // and when every point is wet the spots grow (water film of `film` kg/m²)
    const DROP_G = 0.05;
    const radius = new Float32Array(d.spots.length);
    let any = false;
    for (let k = 0; k < nRows; k++) {
      const g = arr[k] || 0, list = d.order[k] || [];
      if (g < 0.002 || !list.length) continue;          // practically nothing
      const n = Math.max(1, Math.min(list.length, Math.round(g / DROP_G)));
      const per = g / n;
      const r = Math.min(0.35, Math.sqrt(per / 1000 / film / Math.PI));
      for (let m = 0; m < n; m++) {
        const idx = list[Math.floor(((m + 0.5) * list.length) / n)];       // evenly spaced along the row
        radius[idx] = Math.max(SPOT_MIN_R, r * (0.8 + 0.4 * (d.inst.userData.jitter[idx] - 0.6) / 0.8));
      }
      any = true;
    }
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), z = new THREE.Vector3(0, 0, 1), sc = new THREE.Vector3();
    d.spots.forEach((L, i) => {
      const r = radius[i];
      q.setFromUnitVectors(z, L.n);
      m4.compose(L.hit.clone().addScaledVector(L.n, 0.004), q, sc.set(r, r, r));
      d.inst.setMatrixAt(i, m4);
      m4.compose(L.hit.clone().addScaledVector(L.n, 0.005), q, sc.set(r, r, r));
      d.ring.setMatrixAt(i, m4);
    });
    d.inst.visible = any;
    d.ring.visible = any;
    d.inst.instanceMatrix.needsUpdate = true;
    d.ring.instanceMatrix.needsUpdate = true;
  }



  /** Drop activity per purlin row (g/h), so lower rows that carry more run-off drip harder. */
  setDripRows(rates) {
    if (this.drip) this.drip.rowRates = rates || [];
  }




  async loadGLB(arrayBuffer) {
    const loader = new GLTFLoader();
    const gltf = await new Promise((res, rej) => loader.parse(arrayBuffer, '', res, rej));
    this.clear();
    gltf.scene.updateMatrixWorld(true);
    const all = [];
    gltf.scene.traverse((o) => {
      if (o.isMesh) all.push({ o, st: meshStats(o) });
      // edge outlines exported as lines: keep them faint so dense rib/corrugation edges don't paint surfaces black
      else if (o.isLine) {
        o.material = o.material.clone();
        o.material.transparent = true; o.material.opacity = 0.12; o.material.depthWrite = false;
      }
    });
    const box = new THREE.Box3().setFromObject(gltf.scene);
    const y0 = box.min.y;
    // eave height = lowest clear, mostly horizontal sheet (used by the shape rules)
    const roofs = all.filter((m) => isClear(m.o) && m.st.ny > 0.5);
    const eave = roofs.length ? Math.min(...roofs.map((m) => m.st.box.min.y)) - y0 : box.max.y - y0;
    const areas = {};
    const parts = [];
    const counters = {};
    for (const { o, st } of all) {
      const raw = o.name || o.parent?.name || '';
      const own = /^(mesh|node|object|cube|group)[_ ]?\d*$/i.test(raw) ? '' : raw;   // exporter defaults are not names
      let cat = categorize(own);
      if (cat === 'other') cat = categorizeByShape(o, st, y0, eave);
      counters[cat] = (counters[cat] || 0) + 1;
      const name = own || `${LABELS[cat] ?? cat} ${counters[cat]}`;
      o.name = name;
      o.material = Array.isArray(o.material) ? o.material.map((m) => m.clone()) : o.material.clone();
      if (cat === 'roof' || cat === 'front') {
        // depthWrite on: multiwall sheets have many stacked faces; without it they blend in random
        // order and show light/dark triangles. With it each pixel shows only the nearest face.
        for (const m of [].concat(o.material)) { m.transparent = true; m.opacity = 0.45; m.depthWrite = true; }
      }
      o.userData.cat = cat;
      o.userData.stats = st;
      o.userData.base = [].concat(o.material)[0].color?.clone() ?? new THREE.Color(0xcccccc);
      if (cat === 'ramp') {                         // the ramp is shown in a single wood brown
        o.userData.base = new THREE.Color(RAMP_COLOR);
        for (const m of [].concat(o.material)) m.color?.set(RAMP_COLOR);
      }
      this.meshes.push(o);
      areas[cat] = (areas[cat] || 0) + st.area;
      parts.push({ name, cat, area: st.area });
    }
    // centre and put the floor at y = 0
    const size = box.getSize(new THREE.Vector3());
    const centre = box.getCenter(new THREE.Vector3());
    gltf.scene.position.sub(new THREE.Vector3(centre.x, box.min.y, centre.z));
    this.root.add(gltf.scene);
    gltf.scene.updateMatrixWorld(true);
    // look in through the clear front (the side away from the brick wall), slightly from above
    const walls = this.meshes.filter((m) => m.userData.cat === 'brick');
    const wz = walls.length ? new THREE.Box3().setFromObject(walls[0]).getCenter(new THREE.Vector3()).z - centre.z : size.z;
    const front = wz > 0 ? -1 : 1;
    // stand just inside the clear front, looking along the space towards the back wall
    const rb = new THREE.Box3();
    for (const m of this.meshes) if (m.userData.cat === 'roof') rb.union(new THREE.Box3().setFromObject(m));
    const zIn = rb.isEmpty() ? front * size.z * 0.4 : (front < 0 ? rb.min.z + 0.6 : rb.max.z - 0.6);
    const xMid = rb.isEmpty() ? 0 : (rb.min.x + rb.max.x) / 2;
    this.controls.target.set(xMid, eave * 0.5, -zIn * 0.4);
    this.camera.position.set(xMid + 0.9, eave * 0.62, zIn);
    this.hideDuplicates();
    this.paintWalkway();
    this.setupDrips();
    this.source = 'glb';
    return { areas, parts, size: { x: size.x, y: size.y, z: size.z }, eave };
  }

  /**
   * Building measures from the model, given a function mesh -> category:
   * sheet areas (one face; ribs and second skins ignored), roof pitch, tube length
   * (overlapping duplicate copies counted once), floor area and air volume of the room
   * between the containers / walls under the roof.
   */
  measure(catOf) {
    const by = (c) => this.meshes.filter((m) => catOf(m) === c);
    const wb = (m) => new THREE.Box3().setFromObject(m);
    const roof = by('roof');
    const out = {
      roofArea: roof.reduce((a, m) => a + sheetFace(m).area, 0),
      frontArea: by('front').reduce((a, m) => a + sheetFace(m).area, 0),
      tubeLength: withoutDuplicates(by('truss')).reduce((a, m) => a + m.userData.stats.area, 0) / 0.16,
    };
    if (!roof.length) return out;
    let w = 0, ny = 0;
    for (const m of roof) { const f = sheetFace(m); ny += Math.abs(f.normal.y) * f.area; w += f.area; }
    out.roofPitchDeg = Math.acos(Math.min(1, ny / w)) * 180 / Math.PI;
    const rb = new THREE.Box3();
    for (const m of roof) rb.union(wb(m));
    let x0 = rb.min.x, x1 = rb.max.x, z0 = rb.min.z, z1 = rb.max.z;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    for (const m of [...by('container'), ...by('brick')]) {
      const b = wb(m);
      if (b.max.x - b.min.x < 0.6 || b.max.z - b.min.z < 0.6) continue;   // thin pieces handled below
      if (b.max.x <= cx + 0.01) x0 = Math.max(x0, b.max.x); else if (b.min.x >= cx - 0.01) x1 = Math.min(x1, b.min.x);
    }
    for (const m of [...by('front'), ...by('brick')]) {
      const b = wb(m);
      if (b.max.z - b.min.z > 0.4 || b.max.x - b.min.x < 1) continue;      // only walls across the length
      const z = (b.min.z + b.max.z) / 2;
      if (z < cz) z0 = Math.max(z0, b.max.z); else z1 = Math.min(z1, b.min.z);
    }
    const floorY = Math.min(...this.meshes.map((m) => wb(m).min.y));
    out.floorArea = Math.max(0, x1 - x0) * Math.max(0, z1 - z0);
    out.volume = out.floorArea * ((rb.min.y - floorY) + (rb.max.y - floorY)) / 2;
    return out;
  }

  /** Bounds of the building (visible meshes) in world space. */
  bounds() {
    const b = new THREE.Box3();
    for (const m of this.meshes) if (m.visible) b.union(new THREE.Box3().setFromObject(m));
    return b;
  }

  /**
   * Cut the model with a plane, in 3D or flat.
   *  cut:  'none' | 'plan' (horizontal, keep below `value` m above the floor)
   *        | 'across' (vertical across the width, keep the back part; `value` 0..1 of the length)
   *        | 'along'  (vertical along the length, keep one side; `value` 0..1 of the width)
   *  flat: false = perspective, free to rotate; true = straight orthographic plan / section drawing
   */
  setCut(cut, value, flat) {
    const b = this.bounds();
    if (b.isEmpty()) return;
    const prevFlat = this.flat;
    this.cutType = cut; this.cutValue = value; this.flat = flat && cut !== 'none';
    this.view = this.flat ? cut : '3d';
    // clipping plane (works the same in 3D and flat)
    if (cut === 'plan') this.renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, -1, 0), b.min.y + value)];
    // across: keep the part behind the cut (towards the brick wall), cut away the front part
    else if (cut === 'across') this.renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, 0, 1), -(b.min.z + value * (b.max.z - b.min.z)))];
    // along: cut through one container (the low-x side) and keep the rest, looking across to the other container
    else if (cut === 'along') this.renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(1, 0, 0), -(b.min.x + value * (b.max.x - b.min.x)))];
    else this.renderer.clippingPlanes = [];
    const c = b.getCenter(new THREE.Vector3());
    if (!this.flat) {
      if (prevFlat) {                     // back to the perspective camera where it was
        this.active = this.camera;
        this.controls.object = this.camera;
        if (this._saved) { this.camera.position.copy(this._saved.pos); this.controls.target.copy(this._saved.target); }
      }
      this.controls.enableRotate = true;
      this.controls.update();
      return;
    }
    if (!prevFlat || this._flatFor !== cut) {
      if (!prevFlat) this._saved = { pos: this.camera.position.clone(), target: this.controls.target.clone() };
      this._flatFor = cut;
      let pos, up = new THREE.Vector3(0, 1, 0);
      if (cut === 'plan') { pos = new THREE.Vector3(c.x, b.max.y + 20, c.z); up = new THREE.Vector3(0, 0, -1); }
      else if (cut === 'across') pos = new THREE.Vector3(c.x, c.y, b.max.z + 20);
      else pos = new THREE.Vector3(b.max.x + 20, c.y, c.z);
      this.ortho.position.copy(pos);
      this.ortho.up.copy(up);
      this.ortho.lookAt(c);
      this.ortho.zoom = 1;
      this.controls.target.copy(c);
    }
    this.active = this.ortho;
    this.controls.object = this.ortho;
    this.controls.enableRotate = false;   // pan and zoom only
    this.frameOrtho();
    this.controls.update();
  }

  /** Camera on the cut-away side, looking across the space to the other container. */
  lookAcross(f = 0.3) {
    const b = this.bounds();
    if (b.isEmpty()) return;
    this.active = this.camera;
    this.controls.object = this.camera;
    // fixed view chosen by the owner (28 Nov 2026): low, from the cut-away container, straight across the ramp.
    // On a wide screen exactly that; on narrower screens the camera backs off to keep the same width in view.
    const target = new THREE.Vector3(-0.822, 1.567, 0.281);
    const dir = new THREE.Vector3(-5.639, 0.487, 0.014).normalize();
    const REF_DIST = 5.66, REF_ASPECT = 896 / 612;
    const aspect = (this.canvas.clientWidth || 1) / (this.canvas.clientHeight || 1);
    const dist = REF_DIST * Math.max(1, REF_ASPECT / aspect);
    this.camera.position.copy(target).addScaledVector(dir, dist);
    this.controls.target.copy(target);
    this.controls.update();
    // locked: no rotating or zooming, and a finger on the 3D view scrolls the page on a phone
    this._lockF = f;
    this.controls.enabled = false;
    this.canvas.style.touchAction = 'pan-y';
  }

  /** Fit the orthographic camera to the building for the current view and canvas size. */
  frameOrtho() {
    const b = this.bounds();
    if (b.isEmpty()) return;
    const sz = b.getSize(new THREE.Vector3());
    const [wd, ht] = this.view === 'plan' ? [sz.x, sz.z] : this.view === 'across' ? [sz.x, sz.y] : [sz.z, sz.y];
    const aspect = (this.canvas.clientWidth || 1) / (this.canvas.clientHeight || 1);
    let hw = wd / 2 * 1.08, hh = ht / 2 * 1.08;
    if (hw / hh > aspect) hh = hw / aspect; else hw = hh * aspect;
    Object.assign(this.ortho, { left: -hw, right: hw, top: hh, bottom: -hh });
    this.ortho.updateProjectionMatrix();
  }

  /** colours: {cat: '#rrggbb' | null(=base)} */
  setColors(colors) {
    for (const m of this.meshes) {
      const c = colors[m.userData.cat];
      for (const mat of [].concat(m.material)) {
        if (!mat.color) continue;
        if (mat.vertexColors) { mat.vertexColors = false; mat.needsUpdate = true; }
        mat.color.set(c ? c : m.userData.base);
      }
    }
    if (this.drip) for (const L of this.drip.lines) L.visible = false;
  }

  setDrip(rate) {
    this.dripRate = rate;
    if (this.drops) this.drops.visible = rate > 0;
    if (this.drip) this.drip.drops.visible = rate > 0;
  }

  setHighlight(cat) {
    for (const m of this.meshes) {
      for (const mat of [].concat(m.material)) {
        if (mat.emissive) mat.emissive.set(cat && m.userData.cat === cat ? 0x333333 : 0x000000);
      }
    }
  }

  pick(e) {
    if (!this._down || Math.hypot(e.clientX - this._down[0], e.clientY - this._down[1]) > 6) return;
    const r = this.canvas.getBoundingClientRect();
    const p = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(p, this.active);
    const hit = ray.intersectObjects(this.meshes.filter((m) => m.visible), false)[0];
    if (hit && this.onPick) this.onPick(hit.object.userData.cat);
  }

  tick() {
    const dt = Math.min(0.05, this.clock.getDelta());
    if (!this.canvas.offsetParent) return;   // 3D tab not shown
    const moving = this.drops?.visible || this.drip?.drops.visible || this.controls.enabled;
    if (!moving && !this.dirty) return;
    this.dirty = false;
    this.controls.update();
    if (this.drops?.visible) {
      const pos = this.drops.geometry.attributes.position;
      const speed = 2.5;
      const { y0, n } = this.drops.userData;
      const active = Math.min(n, Math.max(8, Math.round(this.dripRate / 2)));
      for (let i = 0; i < n; i++) {
        let y = pos.getY(i) - speed * dt;
        if (y < 0) y = y0;
        pos.setY(i, i < active ? y : -10);
      }
      pos.needsUpdate = true;
    }
    const d = this.drip;
    if (d?.drops.visible && d.landings.length) {
      const pos = d.drops.geometry.attributes.position;
      const rr = d.rowRates;
      const maxR = Math.max(1e-6, ...rr);
      for (let i = 0; i < d.nDrops; i++) {
        const L = d.landings[d.which[i]];
        // share of this row's drip points that are active, from the row's drip rate
        const frac = rr.length ? Math.min(1, (rr[Math.max(0, Math.min(rr.length - 1, L.row))] || 0) / maxR) * Math.min(1, this.dripRate / 5) : Math.min(1, this.dripRate / 50);
        const on = ((i * 0.618034) % 1) < frac;
        let y = pos.getY(i) - DROP_SPEED * dt;
        if (y < L.hit.y || y < -50) y = L.src.y;
        pos.setY(i, on ? y : -100);
      }
      pos.needsUpdate = true;
    }
    this.renderer.render(this.scene, this.active);
  }
}

