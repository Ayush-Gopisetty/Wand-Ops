import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { isOverRamp, pointInSolid } from './collision.js';

/**
 * Everything that dresses the arena: sky, the land beyond the walls, roofs, corner landmarks, props
 * and plants. scene.js builds the castle itself.
 *
 * Anything you can bump into is placed at fixed coordinates, because every player's copy of the map has
 * to match. Only looks (grass, clouds, distant trees) use random numbers. Solid pieces are laid out so
 * the map is the same from both ends, which keeps team modes fair.
 */

const rand = (min, max) => min + Math.random() * (max - min);
const _matrix = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _color = new THREE.Color();

const BLUE = 0x2f55c8;
const RED = 0xbf2f2f;
// West belongs to Blue and east to Red, like the banners in the courtyard
const sideColor = (x) => (x < 0 ? BLUE : RED);

/** One draw call for many copies; `items` are { x, y, z, sx, sy, sz, angle, color }. */
function addInstances(scene, geometry, material, items) {
  const mesh = new THREE.InstancedMesh(geometry, material, items.length);
  items.forEach((o, i) => {
    _quat.setFromAxisAngle(_up, o.angle ?? 0);
    mesh.setMatrixAt(i, _matrix.compose(_pos.set(o.x, o.y ?? 0, o.z), _quat, _scale.set(o.sx ?? 1, o.sy ?? 1, o.sz ?? o.sx ?? 1)));
    if (o.color !== undefined) mesh.setColorAt(i, _color.set(o.color));
  });
  mesh.computeBoundingSphere();
  scene.add(mesh);
  return mesh;
}

// ── Sky ─────────────────────────────────────────────────────────────────────

/** A painted sky wrapped around the world: gradient, sun haze and soft clouds. */
export function makeSky(sunDirection) {
  const W = 2048, H = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#3f8fd6');
  sky.addColorStop(0.3, '#74b9ea');
  sky.addColorStop(0.47, '#bfe0f3');
  sky.addColorStop(0.5, '#dcebf0');
  sky.addColorStop(1, '#b9d3c4');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Drawn at u and u ± 1 so nothing is cut off where the picture's edges meet
  const blob = (x, y, rx, ry, color, alpha) => {
    for (const shift of [-W, 0, W]) {
      if (x + shift + rx < 0 || x + shift - rx > W) continue;
      ctx.save();
      ctx.translate(x + shift, y);
      ctx.scale(rx, ry);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      g.addColorStop(0, `rgba(${color},${alpha})`);
      g.addColorStop(0.5, `rgba(${color},${alpha * 0.55})`);
      g.addColorStop(1, `rgba(${color},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
  };

  const d = sunDirection.clone().normalize();
  const sunX = (Math.atan2(d.z, d.x) / (Math.PI * 2) + 0.5) * W;
  const sunY = (0.5 - Math.asin(d.y) / Math.PI) * H;
  blob(sunX, sunY, 420, 300, '255,246,214', 0.55);
  blob(sunX, sunY, 90, 70, '255,252,238', 1);

  for (let i = 0; i < 26; i++) {
    const cx = (i / 26) * W + rand(-40, 40);
    const cy = H * rand(0.29, 0.455);
    const size = rand(0.6, 1.3) * (1 - (cy / H - 0.29) * 2.4); // smaller towards the horizon
    const puffs = 6 + Math.floor(Math.random() * 5);
    for (let p = 0; p < puffs; p++) {
      const t = p / (puffs - 1) - 0.5;
      const lift = (0.25 - t * t) * 60 * size;
      blob(cx + t * 210 * size, cy + 10 * size, 62 * size, 20 * size, '176,200,222', 0.35); // shaded base
      blob(cx + t * 190 * size + rand(-12, 12), cy - lift * rand(0.4, 1), rand(38, 62) * size, rand(18, 30) * size, '255,255,255', 0.75);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ── Beyond the walls ────────────────────────────────────────────────────────

function makePineGeometry() {
  const parts = [
    new THREE.CylinderGeometry(0.16, 0.24, 1.4, 5).translate(0, 0.7, 0),
    new THREE.ConeGeometry(1.5, 2.6, 7).translate(0, 2.4, 0),
    new THREE.ConeGeometry(1.15, 2.2, 7).translate(0, 3.8, 0),
    new THREE.ConeGeometry(0.75, 1.9, 7).translate(0, 5.1, 0),
  ];
  // Bark and needles share one material, told apart by vertex colour
  parts.forEach((g, i) => {
    _color.set(i === 0 ? 0x5a4028 : 0xffffff);
    g.setAttribute('color', new THREE.Float32BufferAttribute(
      Array.from({ length: g.attributes.position.count }, () => [_color.r, _color.g, _color.b]).flat(), 3));
  });
  return mergeGeometries(parts);
}

const PINE_GREENS = [0x2f5e34, 0x376b3a, 0x2a5533, 0x42753c];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function addBackdrop(scene, arena, grassMat, pineGeo, pineMat) {
  // The land carries on past the walls, so towers look out over something
  const landMat = grassMat.clone();
  landMat.map = grassMat.map.clone();
  landMat.map.repeat.set(70, 70);
  landMat.map.needsUpdate = true;
  landMat.color.set(0xc9d6b8);
  const land = new THREE.Mesh(new THREE.CircleGeometry(190, 48), landMat);
  land.rotation.x = -Math.PI / 2;
  land.position.y = -0.2;
  scene.add(land);

  const forest = [];
  while (forest.length < 260) {
    const x = rand(-115, 115), z = rand(-115, 115);
    const out = Math.max(Math.abs(x), Math.abs(z)) - arena;
    if (out < 6 || Math.hypot(x, z) > 125) continue;
    const s = rand(1.1, 1.9) + out * 0.008;
    forest.push({ x, y: -0.3, z, sx: s, sy: s * rand(0.9, 1.25), angle: rand(0, 6), color: pick(PINE_GREENS) });
  }
  addInstances(scene, pineGeo, pineMat, forest);

  const peaks = [];
  const caps = [];
  for (let i = 0; i < 34; i++) {
    const a = (i / 34) * Math.PI * 2 + rand(-0.06, 0.06);
    const r = rand(140, 175);
    const h = rand(22, 50);
    const w = h * rand(0.8, 1.15);
    const angle = rand(0, 6);
    const at = { x: Math.cos(a) * r, z: Math.sin(a) * r, angle };
    peaks.push({ ...at, y: -2, sx: w, sy: h, color: pick([0x6f86a0, 0x7b90a6, 0x66809a]) });
    // Snow on the tall ones: the same cone, scaled down to sit just over the summit
    if (h > 34) caps.push({ ...at, y: -2 + h * 0.7, sx: w * 0.31, sy: h * 0.31 });
  }
  const peakGeo = new THREE.ConeGeometry(1, 1, 6).translate(0, 0.5, 0);
  addInstances(scene, peakGeo, new THREE.MeshStandardMaterial({ roughness: 1, flatShading: true }), peaks);
  addInstances(scene, peakGeo, new THREE.MeshStandardMaterial({ color: 0xf2f7fb, roughness: 1, flatShading: true }), caps);
}

// ── Roofs and flags ─────────────────────────────────────────────────────────

/** Pointed roofs in each side's colour, with a flag on top. `towers` are { x, z, y, radius }. */
function addRoofs(scene, towers) {
  const roofMat = new THREE.MeshStandardMaterial({ roughness: 0.85, flatShading: true });
  addInstances(scene, new THREE.ConeGeometry(1, 1, 10).translate(0, 0.5, 0), roofMat,
    towers.map((t) => ({ x: t.x, y: t.y - 0.15, z: t.z, sx: t.radius + 0.6, sy: t.radius * 1.7, color: sideColor(t.x) })));
  const top = (t) => t.y - 0.15 + t.radius * 1.7;
  addInstances(scene, new THREE.CylinderGeometry(0.05, 0.05, 1, 5).translate(0, 0.5, 0),
    new THREE.MeshStandardMaterial({ color: 0x4a3826, roughness: 0.9 }),
    towers.map((t) => ({ x: t.x, y: top(t) - 0.3, z: t.z, sy: 2.3 })));
  const pennant = new THREE.BufferGeometry();
  pennant.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, -0.9, 0, 1.7, -0.45, 0.15], 3));
  pennant.computeVertexNormals();
  addInstances(scene, pennant, new THREE.MeshStandardMaterial({ roughness: 0.9, side: THREE.DoubleSide }),
    towers.map((t) => ({ x: t.x, y: top(t) + 1.95, z: t.z, angle: 0.5, color: sideColor(t.x) })));
}

// ── Gate torches ────────────────────────────────────────────────────────────

/** Torches either side of every gate, inside and out. Glow only: real lights here would cost every pixel. */
function addTorches(scene, ringHalf, wallHalf, gateHalf) {
  const spots = [];
  const along = gateHalf + 0.9;
  for (const face of [ringHalf + wallHalf + 0.18, ringHalf - wallHalf - 0.18]) {
    for (const s of [-1, 1]) {
      for (const g of [-1, 1]) spots.push([g * along, s * face], [s * face, g * along]);
    }
  }
  addInstances(scene, new THREE.CylinderGeometry(0.09, 0.05, 0.7, 6), new THREE.MeshStandardMaterial({ color: 0x3a2a1a, roughness: 0.9 }),
    spots.map(([x, z]) => ({ x, y: 2.7, z })));
  addInstances(scene, new THREE.ConeGeometry(0.13, 0.42, 6), new THREE.MeshBasicMaterial({ color: 0xffc257 }),
    spots.map(([x, z]) => ({ x, y: 3.24, z })));

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,190,90,0.9)');
  g.addColorStop(0.4, 'rgba(255,130,40,0.35)');
  g.addColorStop(1, 'rgba(255,110,20,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(spots.flatMap(([x, z]) => [x, 3.25, z]), 3));
  const glow = new THREE.Points(geometry, new THREE.PointsMaterial({
    map: new THREE.CanvasTexture(canvas), size: 1.7, transparent: true, depthWrite: false,
  }));
  glow.onBeforeRender = () => {
    const t = performance.now() / 1000;
    glow.material.size = 1.7 + 0.13 * Math.sin(t * 9) + 0.09 * Math.sin(t * 23);
  };
  scene.add(glow);
}

// ── Corner landmarks and props ──────────────────────────────────────────────

// Two themes, each in a pair of opposite corners, so you can tell at a glance which corner you're in
const CHAPEL_CORNERS = [1, -1];               // (45, 45) and (-45, -45)
const CIRCLE_CORNERS = [[1, -1], [-1, 1]];    // (45, -45) and (-45, 45)

/** A roofless chapel: two standing walls behind an altar, with broken pillars facing the castle. */
function addChapel(b, s) {
  b.cover(s * 50.5, s * 45, 0.9, 3.6, 7);
  b.cover(s * 50.5, s * 39.8, 0.9, 1.5, 2);
  b.cover(s * 45, s * 50.5, 7, 2.6, 0.9);
  b.cover(s * 39.8, s * 50.5, 2, 1.3, 0.9);
  b.cover(s * 47.8, s * 47.8, 1.6, 1.2, 1.6);
  b.pillar(s * 40.5, s * 40.5, 3.4);
  b.pillar(s * 45.5, s * 40.5, 1.7);
  b.pillar(s * 40.5, s * 45.5, 2.5);
  b.floor(s * 45.5, s * 45.5, 11, 11);
}

function makeRuneTexture() {
  const S = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext('2d');
  ctx.translate(S / 2, S / 2);
  ctx.strokeStyle = '#8ff5e0';
  ctx.shadowColor = '#4fe0c8';
  ctx.shadowBlur = 18;
  ctx.lineWidth = 7;
  for (const r of [235, 185]) { ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.stroke(); }
  // Two overlapping triangles inside, small marks between the rings
  for (const turn of [0, Math.PI]) {
    ctx.beginPath();
    for (let i = 0; i < 3; i++) ctx.lineTo(Math.cos(turn + i * 2.0944) * 180, Math.sin(turn + i * 2.0944) * 180);
    ctx.closePath();
    ctx.stroke();
  }
  ctx.lineWidth = 6;
  for (let i = 0; i < 12; i++) {
    ctx.save();
    ctx.rotate((i / 12) * Math.PI * 2);
    ctx.translate(210, 0);
    ctx.beginPath();
    ctx.moveTo(-12, -9); ctx.lineTo(12, 0); ctx.lineTo(-12, 9);
    if (i % 2) ctx.lineTo(12, 9);
    ctx.stroke();
    ctx.restore();
  }
  return new THREE.CanvasTexture(canvas);
}

/** Standing stones around a glowing rune, open enough to walk or shoot between. */
function addStoneCircles(scene, b, pineSpots) {
  const runeMat = new THREE.MeshBasicMaterial({
    map: makeRuneTexture(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const stones = [];
  for (const [sx, sz] of CIRCLE_CORNERS) {
    const cx = sx * 45, cz = sz * 45;
    const rune = new THREE.Mesh(new THREE.CircleGeometry(3, 40), runeMat);
    rune.rotation.x = -Math.PI / 2;
    rune.position.set(cx, 0.03, cz);
    scene.add(rune);
    for (let i = 0; i < 7; i++) {
      // Rotating one circle half a turn gives the other, so both corners play the same
      const a = (i / 7) * Math.PI * 2 + (sx < 0 ? Math.PI : 0) + 0.2;
      const h = [3.2, 2.4, 3.6, 1.6, 2.9, 3.4, 2.1][i];
      const x = cx + Math.cos(a) * 5.8, z = cz + Math.sin(a) * 5.8;
      stones.push({ x, z, sx: 0.8, sy: h, angle: a });
      b.trees.push({ x, z, radius: 0.72, maxY: h });
    }
    pineSpots.push([sx * 51.5, sz * 51.5]);
  }
  addInstances(scene, new THREE.CylinderGeometry(0.62, 1, 1, 5).translate(0, 0.5, 0),
    new THREE.MeshStandardMaterial({ color: 0x7d8288, roughness: 0.95, flatShading: true }), stones);
}

function makeCrateTexture() {
  const S = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext('2d');
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = `hsl(30,42%,${30 + (i % 2) * 5}%)`;
    ctx.fillRect(0, i * 32, S, 31);
    ctx.fillStyle = 'rgba(20,10,0,0.6)';
    ctx.fillRect(0, i * 32 + 30, S, 2);
  }
  ctx.strokeStyle = '#6e4a26';
  ctx.lineWidth = 18;
  ctx.strokeRect(6, 6, S - 12, S - 12);
  ctx.beginPath();
  ctx.moveTo(12, 12);
  ctx.lineTo(S - 12, S - 12);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(20,10,0,0.55)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, S - 2, S - 2);
  ctx.strokeRect(16, 16, S - 32, S - 32);
  return new THREE.CanvasTexture(canvas);
}

/** Stacks of crates and hay bales in the open lanes between the corners and the big platforms. */
function addProps(scene, b) {
  const CRATE = 1.4;
  const crates = [];
  const bales = [];
  for (const [x, z] of [[20, 42], [-20, -42], [42, -20], [-42, 20]]) {
    const s = Math.sign(x);
    crates.push({ x, y: CRATE / 2, z }, { x, y: CRATE * 1.5, z, angle: 0.12 }, { x: x + s * 1.5, y: CRATE / 2, z: z + 0.1 * s });
    b.coverCollider(x, z, CRATE, CRATE * 2, CRATE);
    b.coverCollider(x + s * 1.5, z + 0.1 * s, CRATE, CRATE, CRATE);
  }
  for (const [x, z] of [[-20, 42], [20, -42], [42, 20], [-42, -20]]) {
    const s = Math.sign(z);
    bales.push({ x, y: 0.6, z }, { x, y: 1.8, z, angle: 0.08 }, { x, y: 0.6, z: z - s * 1.35 });
    b.coverCollider(x, z, 2.4, 2.4, 1.25);
    b.coverCollider(x, z - s * 1.35, 2.4, 1.2, 1.25);
  }
  addInstances(scene, new THREE.BoxGeometry(CRATE, CRATE, CRATE), new THREE.MeshStandardMaterial({ map: makeCrateTexture(), roughness: 0.9 }), crates);
  addInstances(scene, new THREE.BoxGeometry(2.4, 1.2, 1.25), new THREE.MeshStandardMaterial({ color: 0xd2a94a, roughness: 1 }), bales);
  // Twine around each bale
  addInstances(scene, new THREE.BoxGeometry(0.09, 1.22, 1.27), new THREE.MeshStandardMaterial({ color: 0x7a5a26, roughness: 1 }),
    bales.flatMap((o) => [-0.6, 0.6].map((dx) => ({ ...o, x: o.x + dx * Math.cos(o.angle ?? 0), z: o.z - dx * Math.sin(o.angle ?? 0) }))));
}

// ── Grass and flowers ───────────────────────────────────────────────────────

/** Goes in last, once every solid piece is known, so nothing grows through stone. */
export function addMeadow(scene, colliders, castleHalf) {
  const open = (x, z) => {
    if (Math.max(Math.abs(x), Math.abs(z)) < castleHalf || Math.min(Math.abs(x), Math.abs(z)) < 3.4) return false;
    if (x * z > 0 && Math.abs(x) > 39.5 && Math.abs(z) > 39.5 && Math.max(Math.abs(x), Math.abs(z)) < 51.5) return false; // chapel floor
    return !pointInSolid(_pos.set(x, 0.2, z), colliders) && !isOverRamp(x, z, colliders);
  };
  const scatter = (count, make) => {
    const items = [];
    for (let tries = 0; items.length < count && tries < count * 6; tries++) {
      const x = rand(-53.5, 53.5), z = rand(-53.5, 53.5);
      if (open(x, z)) items.push(make(x, z));
    }
    return items;
  };
  const blade = (dx, dz, tilt) => new THREE.ConeGeometry(0.045, 0.42, 3, 1, true).translate(0, 0.21, 0).rotateZ(tilt).translate(dx, 0, dz);
  addInstances(scene, mergeGeometries([blade(0, 0, 0), blade(0.09, 0.05, -0.35), blade(-0.08, 0.06, 0.35)]),
    new THREE.MeshStandardMaterial({ roughness: 1 }),
    scatter(900, (x, z) => ({ x, z, sx: rand(0.8, 1.5), sy: rand(0.6, 1.3), angle: rand(0, 6), color: pick([0x5f8f3c, 0x6fa046, 0x7bab4c]) })));
  addInstances(scene, new THREE.IcosahedronGeometry(0.085, 0).translate(0, 0.32, 0), new THREE.MeshStandardMaterial({ roughness: 0.8 }),
    scatter(260, (x, z) => ({ x, z, sx: rand(0.8, 1.3), sy: 1, color: pick([0xffffff, 0xffd84d, 0xd98cff, 0xff8fa8]) })));
}

/**
 * Dresses the scene and adds its solid pieces through `b`, scene.js's own building helpers:
 * cover(x, z, w, h, d), coverCollider(x, z, w, h, d), pillar(x, z, h), floor(x, z, w, d) and trees.
 */
export function addScenery(scene, b, { arena, grassMat, roofs, ringHalf, wallHalf, gateHalf }) {
  const pineGeo = makePineGeometry();
  const pineMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true });
  addBackdrop(scene, arena, grassMat, pineGeo, pineMat);
  addRoofs(scene, roofs);
  addTorches(scene, ringHalf, wallHalf, gateHalf);

  const pineSpots = [[26, 51], [-26, -51], [51, -26], [-51, 26], [-33, 51], [33, -51], [51, 33], [-51, -33]];
  CHAPEL_CORNERS.forEach((s) => addChapel(b, s));
  addStoneCircles(scene, b, pineSpots);
  addProps(scene, b);
  addInstances(scene, pineGeo, pineMat, pineSpots.map(([x, z], i) => ({ x, z, sx: 1.05, sy: 1.1 + (i % 3) * 0.12, angle: i, color: pick(PINE_GREENS) })));
  pineSpots.forEach(([x, z]) => b.trees.push({ x, z, radius: 0.4 }));
}

/**
 * Bakes every mesh using `material` into one. The castle is hundreds of blocks that never move, and
 * drawing each on its own is slow, on phones most of all.
 */
export function mergeStatic(scene, material) {
  const meshes = [];
  scene.traverse((o) => { if (o.isMesh && !o.isInstancedMesh && o.material === material) meshes.push(o); });
  const geometries = meshes.map((m) => {
    m.updateWorldMatrix(true, false); // nothing has been drawn yet, so three.js hasn't worked it out
    return m.geometry.applyMatrix4(m.matrixWorld);
  });
  const merged = new THREE.Mesh(mergeGeometries(geometries), material);
  meshes.forEach((m) => scene.remove(m));
  geometries.forEach((g) => g.dispose());
  scene.add(merged);
  return merged;
}
