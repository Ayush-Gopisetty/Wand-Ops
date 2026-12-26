import * as THREE from 'three';
import { fitStoneUVs } from './scene.js';

/**
 * Ultimate abilities: one per spell, unlocked by filling the ultimate meter.
 * Gameplay (who gets hit) is decided in main.js on the caster's client, like regular spells;
 * this module holds the tuning and the visuals every client plays.
 */
export const ULTIMATES = {
  fire:      { name: 'Meteor',          icon: '☄️', damage: 45, radius: 5, delay: 1, range: 45 },
  ice:       { name: 'Frost Nova',      icon: '❄️', damage: 20, radius: 8 },
  lightning: { name: 'Chain Lightning', icon: '⚡', damage: 30, range: 35, jump: 10, maxTargets: 3, cone: 0.95 },
  air:       { name: 'Cyclone',         icon: '🌪️', damage: 15, radius: 7, launch: 15 },
  earth:     { name: 'Stone Wall',      icon: '🪨', width: 7, depth: 0.9, height: 3.2, distance: 3.5, duration: 6 },
};

// Meter fill: dealing 200 damage fills it, a kill adds a chunk, and taking hits fills it slowly
export const ULT_CHARGE = { perDamage: 1 / 200, perKill: 0.15, perDamageTaken: 0.3 / 200 };

export const ULT_MAX_DAMAGE = Math.max(...Object.values(ULTIMATES).map((u) => u.damage || 0));

function dispose(object) {
  object.traverse((o) => {
    o.geometry?.dispose();
    if (o.isInstancedMesh) o.dispose();
    // Shared materials (the castle stone) belong to the scene, not the effect
    if (o.material && !o.userData.sharedMaterial) [].concat(o.material).forEach((m) => m.dispose());
  });
}

const _up = new THREE.Vector3(0, 1, 0);
const _segDir = new THREE.Vector3();
const _jitter = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _axis = new THREE.Vector3();

const FEET = 0.7;          // effects centred on a wizard start from their feet, this far below their position
const DEBRIS_GRAVITY = 16;

const rand = (min, max) => min + Math.random() * (max - min);
const easeOut = (t) => 1 - (1 - t) ** 3;

const glowMaterial = (color, opacity = 0.9) => new THREE.MeshBasicMaterial({
  color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide,
});

// Ground marks sit just off the floor; the offset keeps them from flickering against it
const markMaterial = (map) => new THREE.MeshBasicMaterial({
  map, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
});

/** Soft round mark with ragged edges: `inner` colour fading through `outer` to nothing. */
function makeMarkTexture(inner, outer) {
  const S = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext('2d');
  const blob = (x, y, r, alpha) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${inner},${alpha})`);
    g.addColorStop(0.6, `rgba(${outer},${alpha * 0.8})`);
    g.addColorStop(1, `rgba(${outer},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  };
  blob(S / 2, S / 2, S * 0.4, 0.95);
  for (let i = 0; i < 18; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = S * rand(0.18, 0.34);
    blob(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d, S * rand(0.06, 0.14), 0.55);
  }
  return new THREE.CanvasTexture(canvas);
}

/**
 * Visuals for every client. `hooks` lets the effects reach the rest of the game:
 *   sound(kind, at)          play an ultimate's sound
 *   shake(at, strength)      rattle the camera, weaker with distance
 *   flash(at, color, alpha)  tint the screen, weaker with distance
 * Nothing here changes who gets hit.
 */
export class UltimateFx {
  constructor(scene, stoneMaterial, particles, hooks = {}) {
    this.scene = scene;
    this.stoneMaterial = stoneMaterial;
    this.particles = particles;
    this.hooks = hooks;
    this.effects = [];

    // Shared by every effect and never disposed, so their shaders are only compiled once
    this.iceMat = new THREE.MeshStandardMaterial({
      color: 0xa9e4ff, emissive: 0x2a86c8, emissiveIntensity: 0.55, roughness: 0.15, flatShading: true,
      transparent: true, opacity: 0.88,
    });
    this.rockMat = new THREE.MeshStandardMaterial({ color: 0x6d655c, roughness: 1, flatShading: true });
    this.emberMat = new THREE.MeshStandardMaterial({
      color: 0x4a1d0c, emissive: 0xff4a10, emissiveIntensity: 0.7, roughness: 1, flatShading: true,
    });
    this.scorchTex = makeMarkTexture('12,8,6', '30,20,14');
    this.frostTex = makeMarkTexture('235,250,255', '150,215,245');

    // One light moved to whichever ultimate went off last. It stays in the scene at zero brightness
    // because adding a light later makes three.js rebuild every material, which would freeze a frame.
    this.light = new THREE.PointLight(0xffffff, 0, 34, 1.4);
    this.light.position.set(0, -50, 0);
    scene.add(this.light);
    this.lightPeak = 0;
    this.lightAge = 0;
    this.lightLife = 1;
  }

  /** Compiles the shaders up front, so the first ultimate of a match doesn't stutter. */
  prewarm(renderer, camera) {
    const group = new THREE.Group();
    const geo = new THREE.TetrahedronGeometry(0.01);
    for (const mat of [this.iceMat, this.rockMat, this.emberMat]) {
      group.add(new THREE.InstancedMesh(geo, mat, 1), new THREE.Mesh(geo, mat));
    }
    this._warm = [glowMaterial(0xffffff), markMaterial(this.scorchTex)]; // kept, so the programs stay alive
    for (const mat of this._warm) group.add(new THREE.Mesh(geo, mat));
    this.scene.add(group);
    renderer.compile(this.scene, camera);
    this.scene.remove(group);
    geo.dispose();
  }

  /** `tick(t, delta)` runs every frame with t going 0 → 1 over `life`; `onEnd` runs once when it finishes. */
  _add(object, life, tick, onEnd) {
    this.scene.add(object);
    this.effects.push({ object, life, age: 0, tick, onEnd });
  }

  /** Runs `fn` after `seconds`, on the same clock as the effects. */
  _after(seconds, fn) {
    this._add(new THREE.Group(), seconds, null, fn);
  }

  update(delta) {
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      e.age += delta;
      e.tick?.(Math.min(1, e.age / e.life), delta);
      if (e.age < e.life) continue;
      this.scene.remove(e.object);
      dispose(e.object);
      this.effects.splice(i, 1);
      e.onEnd?.();
    }
    if (this.light.intensity > 0) {
      this.lightAge += delta;
      this.light.intensity = this.lightPeak * Math.max(0, 1 - this.lightAge / this.lightLife) ** 2;
    }
  }

  /** Drops everything in progress without its `onEnd`, so a meteor left behind never lands. */
  clear() {
    for (const { object } of this.effects) {
      this.scene.remove(object);
      dispose(object);
    }
    this.effects = [];
    this.light.intensity = 0;
  }

  // ── Building blocks ────────────────────────────────────────────────────────

  _flashLight(at, color, intensity, life) {
    this.light.color.setHex(color);
    this.light.position.set(at.x, at.y, at.z);
    this.light.intensity = this.lightPeak = intensity;
    this.lightAge = 0;
    this.lightLife = life;
  }

  /** `count` particles thrown out from `at`; `flat` 0 is a full sphere, 1 stays level with the ground. */
  _spray(at, count, colors, { speed = 6, rise = 0, flat = 0, spread = 0.3, life = 0.6, gravity = 0 } = {}) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const up = Math.random() * (1 - flat);
      const out = Math.sqrt(1 - up * up);
      const v = speed * rand(0.4, 1);
      this.particles.emit(
        at.x + rand(-spread, spread), at.y + rand(0, spread), at.z + rand(-spread, spread),
        Math.cos(a) * out * v, up * v + rise, Math.sin(a) * out * v,
        colors[i % colors.length], life * rand(0.6, 1.3), gravity,
      );
    }
  }

  /** Chunks of rock flung into the air that bounce once and shrink away. */
  _debris(at, count, material, { speed = 7, size = 0.28, life = 1.4, spreadX = 0.5, spreadZ = 0.5 } = {}) {
    const mesh = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), material, count);
    mesh.userData.sharedMaterial = true;
    mesh.frustumCulled = false;
    const floor = at.y;
    const chunks = Array.from({ length: count }, () => {
      const a = Math.random() * Math.PI * 2;
      const v = speed * rand(0.35, 1);
      return {
        p: new THREE.Vector3(at.x + rand(-spreadX, spreadX), at.y + 0.2, at.z + rand(-spreadZ, spreadZ)),
        v: new THREE.Vector3(Math.cos(a) * v * 0.7, v * rand(0.7, 1.3), Math.sin(a) * v * 0.7),
        axis: new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize(),
        angle: 0, spin: rand(4, 14), size: size * rand(0.5, 1.4),
      };
    });
    const tick = (t, delta) => {
      const shrink = t < 0.65 ? 1 : 1 - (t - 0.65) / 0.35;
      chunks.forEach((c, i) => {
        c.v.y -= DEBRIS_GRAVITY * delta;
        c.p.addScaledVector(c.v, delta);
        if (c.p.y < floor + c.size * 0.5 && c.v.y < 0) {
          c.p.y = floor + c.size * 0.5;
          c.v.set(c.v.x * 0.5, -c.v.y * 0.3, c.v.z * 0.5);
          c.spin *= 0.4;
        }
        c.angle += c.spin * delta;
        mesh.setMatrixAt(i, _matrix.compose(c.p, _quat.setFromAxisAngle(c.axis, c.angle), _scale.setScalar(Math.max(0.001, c.size * shrink))));
      });
      mesh.instanceMatrix.needsUpdate = true;
    };
    tick(0, 0);
    this._add(mesh, life, tick);
  }

  /** A mark left on the ground that lingers, then fades. */
  _mark(center, y, radius, texture, life) {
    const mark = new THREE.Mesh(new THREE.CircleGeometry(radius, 32), markMaterial(texture));
    mark.rotation.set(-Math.PI / 2, 0, Math.random() * Math.PI * 2);
    mark.position.set(center.x, y + 0.03, center.z);
    this._add(mark, life, (t) => { mark.material.opacity = t < 0.6 ? 1 : 1 - (t - 0.6) / 0.4; });
  }

  /** A flat shockwave ring expanding across the ground. */
  shockwave(center, radius, color, life = 0.6) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.82, 1, 64), glowMaterial(color));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(center.x, center.y + 0.08, center.z);
    this._add(ring, life, (t) => {
      ring.scale.setScalar(0.4 + easeOut(t) * radius);
      ring.material.opacity = 0.9 * (1 - t);
    });
  }

  /** A ball of light that swells and fades. */
  _fireball(at, radius, color, opacity, life) {
    const ball = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 2), glowMaterial(color, opacity));
    ball.position.set(at.x, at.y, at.z);
    this._add(ball, life, (t) => {
      ball.scale.setScalar(0.3 + easeOut(t) * radius);
      ball.material.opacity = opacity * (1 - t) ** 1.5;
    });
  }

  // ── Frost Nova: spikes burst out of the ground in a wave, over a sheet of frost ───────────────
  nova(center, radius) {
    const floor = center.y - FEET;
    const ground = { x: center.x, y: floor, z: center.z };
    this.hooks.sound?.('ice', center);
    this.hooks.shake?.(center, 0.6);
    this.hooks.flash?.(center, 0xbfeaff, 0.32);
    this._flashLight(center, 0x7fd0ff, 60, 0.9);

    this.shockwave(ground, radius, 0x9fe3ff, 0.55);
    this.shockwave(ground, radius * 0.7, 0xe8fbff, 0.4);
    this._mark(center, floor, radius, this.frostTex, 3.2);
    this._spray(center, 90, [0xe8fbff, 0x9fdcff, 0x5fbfff], { speed: 13, flat: 0.75, life: 0.8, gravity: 3 });

    const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), glowMaterial(0xbdeeff, 0.35));
    dome.position.set(center.x, floor, center.z);
    this._add(dome, 0.5, (t) => {
      dome.scale.setScalar(0.5 + easeOut(t) * radius);
      dome.material.opacity = 0.35 * (1 - t);
    });

    // Short near the caster so they can see over them, taller towards the rim, leaning outwards
    const spikes = [];
    [[0.32, 7], [0.55, 12], [0.76, 17], [0.95, 22]].forEach(([k, count]) => {
      for (let i = 0; i < count; i++) {
        const a = ((i + rand(-0.35, 0.35)) / count) * Math.PI * 2;
        const dist = radius * k + rand(-0.3, 0.3);
        _axis.set(Math.sin(a), 0, -Math.cos(a)); // tips the spike away from the middle
        spikes.push({
          p: new THREE.Vector3(center.x + Math.cos(a) * dist, floor, center.z + Math.sin(a) * dist),
          q: new THREE.Quaternion().setFromAxisAngle(_axis, -rand(0.15, 0.5)),
          height: (0.45 + k * 1.1) * rand(0.7, 1.25), width: rand(0.13, 0.24), delay: k * 0.22,
        });
      }
    });
    const mesh = new THREE.InstancedMesh(new THREE.ConeGeometry(1, 1, 5).translate(0, 0.5, 0), this.iceMat, spikes.length);
    mesh.userData.sharedMaterial = true;
    mesh.frustumCulled = false;
    const life = 1.7;
    const pose = (t) => {
      const age = t * life;
      spikes.forEach((s, i) => {
        const up = Math.min(1, Math.max(0, (age - s.delay) / 0.09));
        const down = Math.min(1, Math.max(0, (age - (life - 0.35)) / 0.35));
        const k = Math.max(0.001, up * (1 - down * down));
        mesh.setMatrixAt(i, _matrix.compose(s.p, s.q, _scale.set(s.width * k, s.height * k, s.width * k)));
      });
      mesh.instanceMatrix.needsUpdate = true;
    };
    pose(0);
    // As the ice gives way it breaks into falling splinters
    this._add(mesh, life, pose, () => {
      spikes.forEach((s, i) => {
        if (i % 2 === 0) this._spray(s.p, 1, [0xd8f4ff], { speed: 1.5, rise: 1, life: 0.5, gravity: 6 });
      });
    });
  }

  // ── Meteor ─────────────────────────────────────────────────────────────────────────────────────
  /** A warning zone fills in on the ground while a burning rock falls onto it; `onImpact` fires as it lands. */
  meteor(point, delay, radius, onImpact) {
    this.hooks.sound?.('meteorFall', point);
    const flat = (mesh, lift) => {
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(point.x, point.y + lift, point.z);
      return mesh;
    };
    const warn = flat(new THREE.Mesh(new THREE.RingGeometry(radius * 0.92, radius, 64), glowMaterial(0xff5a1a, 0.7)), 0.07);
    this._add(warn, delay, (t) => { warn.material.opacity = 0.5 + 0.4 * Math.abs(Math.sin(t * Math.PI * 4)); });
    // The disc reaches the ring exactly as the rock lands, so you can read how long you have
    const fill = flat(new THREE.Mesh(new THREE.CircleGeometry(radius * 0.92, 48), glowMaterial(0xff3a0a, 0.2)), 0.06);
    this._add(fill, delay, (t) => {
      fill.scale.setScalar(Math.max(0.001, t));
      fill.material.opacity = 0.15 + 0.25 * t;
    });

    const rock = new THREE.Group();
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(1.7, 0), this.emberMat);
    core.userData.sharedMaterial = true;
    rock.add(core);
    rock.add(new THREE.Mesh(new THREE.IcosahedronGeometry(2.2, 1), glowMaterial(0xff7a1a, 0.45)));
    rock.add(new THREE.Mesh(new THREE.IcosahedronGeometry(2.8, 1), glowMaterial(0xffc04a, 0.18)));
    const start = new THREE.Vector3(point.x + 15, point.y + 34, point.z + 10);
    const tail = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 2, 13, 10, 1, true).translate(0, 6.5, 0), glowMaterial(0xff6a10, 0.35));
    tail.quaternion.setFromUnitVectors(_up, _segDir.subVectors(start, point).normalize());
    const body = new THREE.Group();
    body.add(rock, tail);
    body.position.copy(start);
    let carry = 0;
    this._add(body, delay, (t, delta) => {
      body.position.lerpVectors(start, point, t ** 1.4);
      rock.rotation.x += 9 * delta;
      rock.rotation.y += 6 * delta;
      for (carry += 170 * delta; carry >= 1; carry -= 1) {
        const p = body.position;
        this.particles.emit(
          p.x + rand(-1.3, 1.3), p.y + rand(-1, 1.6), p.z + rand(-1.3, 1.3),
          rand(-1.5, 1.5) + 3, rand(2, 6), rand(-1.5, 1.5) + 2,
          [0xff6a10, 0xffc04a, 0x5a3a2c][Math.floor(Math.random() * 3)], rand(0.35, 0.8),
        );
      }
    }, () => {
      this._meteorImpact(point, radius);
      onImpact?.();
    });
  }

  _meteorImpact(point, radius) {
    const at = { x: point.x, y: point.y + 0.6, z: point.z };
    this.hooks.sound?.('meteorHit', point);
    this.hooks.shake?.(point, 1);
    this.hooks.flash?.(point, 0xff8a3a, 0.4);
    this._flashLight({ x: at.x, y: at.y + 2, z: at.z }, 0xff8a3a, 160, 0.9);

    this.shockwave(point, radius * 1.25, 0xff7a1a, 0.6);
    this.shockwave(point, radius * 0.7, 0xffd27a, 0.4);
    this._fireball(at, radius * 0.75, 0xff5a10, 0.55, 0.6);
    this._fireball(at, radius * 0.5, 0xffc04a, 0.6, 0.42);
    this._fireball(at, radius * 0.28, 0xfff6dc, 0.9, 0.26);
    this._mark(point, point.y, radius * 0.95, this.scorchTex, 7);

    // Column of fire
    const column = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 1.7, 1, 14, 1, true).translate(0, 0.5, 0), glowMaterial(0xff8a2a, 0.5));
    column.position.set(point.x, point.y, point.z);
    this._add(column, 0.7, (t) => {
      column.scale.set(1 + t * 0.6, 2 + easeOut(t) * 13, 1 + t * 0.6);
      column.material.opacity = 0.5 * (1 - t) ** 1.5;
    });

    this._debris(point, 18, this.emberMat, { speed: 11, size: 0.32, life: 1.6, spreadX: 1.2, spreadZ: 1.2 });
    this._spray(at, 130, [0xff6a10, 0xffc04a, 0xfff1c4], { speed: 15, spread: 0.8, life: 0.8, gravity: 9 });
    this._spray(at, 60, [0x4a382e, 0x6b574a], { speed: 6, rise: 2, flat: 0.5, spread: 1.6, life: 1.5 });
    // Embers keep drifting up from the crater
    let carry = 0;
    this._add(new THREE.Group(), 2.6, (t, delta) => {
      for (carry += 34 * (1 - t) * delta; carry >= 1; carry -= 1) {
        const a = Math.random() * Math.PI * 2;
        const d = radius * 0.7 * Math.sqrt(Math.random());
        this.particles.emit(point.x + Math.cos(a) * d, point.y + 0.1, point.z + Math.sin(a) * d,
          rand(-0.4, 0.4), rand(1.2, 3), rand(-0.4, 0.4), Math.random() < 0.6 ? 0xff7a1a : 0xffc04a, rand(0.6, 1.2));
      }
    });
  }

  // ── Chain Lightning ────────────────────────────────────────────────────────────────────────────
  /**
   * A crackling, re-jittered bolt through `points`. Built from thin cylinders rather than a line:
   * WebGL draws lines one pixel wide, which barely shows.
   */
  _bolt(points, { segs = 7, wobble = 0.5, core = 0.035, glow = 0.13, life = 0.45 } = {}) {
    const corners = [];
    for (let i = 0; i < points.length - 1; i++) {
      for (let s = 0; s < segs; s++) corners.push({ a: points[i], b: points[i + 1], f: s / segs, still: s === 0 });
    }
    corners.push({ a: points[points.length - 1], b: points[points.length - 1], f: 0, still: true });
    const coreMat = glowMaterial(0xffffff, 1);
    const glowMat = glowMaterial(0xffe14a, 0.45);
    const rod = new THREE.CylinderGeometry(1, 1, 1, 5, 1, true);
    const group = new THREE.Group();
    const pieces = corners.slice(1).map(() => {
      const inner = new THREE.Mesh(rod, coreMat);
      const outer = new THREE.Mesh(rod, glowMat);
      group.add(inner, outer);
      return { inner, outer };
    });
    const pts = corners.map(() => new THREE.Vector3());
    const jitter = () => {
      corners.forEach((c, i) => {
        pts[i].lerpVectors(c.a, c.b, c.f);
        if (!c.still) pts[i].add(_jitter.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(wobble));
      });
      pieces.forEach(({ inner, outer }, i) => {
        const from = pts[i], to = pts[i + 1];
        _segDir.subVectors(to, from);
        const len = _segDir.length() || 0.001;
        _segDir.divideScalar(len);
        inner.position.addVectors(from, to).multiplyScalar(0.5);
        inner.quaternion.setFromUnitVectors(_up, _segDir);
        inner.scale.set(core, len, core);
        outer.position.copy(inner.position);
        outer.quaternion.copy(inner.quaternion);
        outer.scale.set(glow, len, glow);
      });
    };
    jitter();
    this._add(group, life, (t) => {
      jitter();
      coreMat.opacity = 1 - t * t;
      glowMat.opacity = 0.45 * (1 - t);
    });
  }

  /** The bolt leaps through `points` (caster first), and the sky answers on each wizard it reaches. */
  chain(points) {
    this.hooks.sound?.('lightning', points[1]);
    this._bolt(points, { core: 0.05, glow: 0.2, life: 0.55 });
    points.slice(1).forEach((p, i) => {
      const strike = () => {
        const feet = { x: p.x, y: p.y - 0.6 - FEET, z: p.z };
        const sky = new THREE.Vector3(p.x + rand(-5, 5), p.y + 34, p.z + rand(-5, 5));
        const foot = new THREE.Vector3(feet.x, feet.y, feet.z);
        this._bolt([sky, foot], { segs: 14, wobble: 2.2, core: 0.09, glow: 0.38, life: 0.4 });
        // A fork that dies out on the way down
        const fork = new THREE.Vector3().lerpVectors(sky, foot, 0.45);
        this._bolt([fork, new THREE.Vector3(fork.x + rand(-6, 6), fork.y - rand(6, 11), fork.z + rand(-6, 6))],
          { segs: 6, wobble: 1.4, core: 0.04, glow: 0.16, life: 0.28 });
        this._fireball(p, 1.5, 0xfff6b0, 0.6, 0.25);
        this.shockwave(feet, 2.8, 0xfff27a, 0.4);
        this._mark(feet, feet.y, 1.5, this.scorchTex, 4);
        this._spray(p, 45, [0xfffbe0, 0xffe14a, 0xffd400], { speed: 12, life: 0.4, gravity: 8 });
        this._flashLight({ x: p.x, y: p.y + 2, z: p.z }, 0xfff0a0, 110, 0.45);
        this.hooks.shake?.(p, 0.65);
        // One flash for the whole chain: several in a row would strobe
        if (i === 0) this.hooks.flash?.(p, 0xfff8d0, 0.3);
      };
      if (i === 0) strike();
      else this._after(i * 0.09, strike);
    });
  }

  // ── Cyclone: a funnel of wind that whips dust round and round ──────────────────────────────────
  cyclone(center, radius) {
    const floor = center.y - FEET;
    const at = new THREE.Vector3(center.x, floor, center.z);
    const LAYERS = 11;
    const HEIGHT = 9;
    this.hooks.sound?.('air', center);
    this.hooks.shake?.(center, 0.55);
    this.hooks.flash?.(center, 0xd6f7ff, 0.2);

    const group = new THREE.Group();
    group.position.copy(at);
    const torus = new THREE.TorusGeometry(1, 0.05, 5, 36, Math.PI * 1.7); // open rings, so the spin shows
    const rings = Array.from({ length: LAYERS }, (_, i) => {
      const k = i / (LAYERS - 1);
      const mesh = new THREE.Mesh(torus, glowMaterial(i % 2 ? 0xffffff : 0xa8ecff, 0.7));
      mesh.rotation.set(Math.PI / 2 + rand(-0.12, 0.12), 0, Math.random() * Math.PI * 2);
      group.add(mesh);
      return { mesh, k, width: 0.7 + k * k * 3.4, spin: 16 - k * 7 };
    });
    let time = 0;
    let carry = 0;
    this._add(group, 1.5, (t, delta) => {
      time += delta;
      const grow = easeOut(Math.min(1, t * 3));
      const fade = t < 0.55 ? 1 : 1 - (t - 0.55) / 0.45;
      for (const r of rings) {
        r.mesh.rotation.z += r.spin * delta;
        r.mesh.position.set(Math.sin(time * 5 + r.k * 4) * r.k * 0.6, r.k * HEIGHT * grow, Math.cos(time * 5 + r.k * 4) * r.k * 0.6);
        r.mesh.scale.setScalar(r.width * (0.4 + 0.6 * grow) * (1 + t * 0.35));
        r.mesh.material.opacity = 0.65 * fade * (1 - r.k * 0.35);
      }
      for (carry += 190 * fade * delta; carry >= 1; carry -= 1) {
        const k = Math.random();
        const a = Math.random() * Math.PI * 2;
        const w = 0.9 + k * k * 3.4;
        const v = 9 + k * 4;
        this.particles.emit(at.x + Math.cos(a) * w, floor + k * HEIGHT * grow, at.z + Math.sin(a) * w,
          -Math.sin(a) * v, 3, Math.cos(a) * v,
          [0xffffff, 0xaee9f7, 0xb9a988][Math.floor(Math.random() * 3)], rand(0.25, 0.55));
      }
    });
    this.shockwave(at, radius, 0x9fefff, 0.45);
    this.shockwave(at, radius * 0.6, 0xffffff, 0.35);
    this._spray(at, 70, [0xe6fbff, 0xc9b994], { speed: 15, flat: 0.92, life: 0.7 });
  }

  // ── Stone Wall ─────────────────────────────────────────────────────────────────────────────────
  /**
   * Slabs that punch up out of the ground one after another, stand for `duration` seconds, then
   * crumble back down. `onRisen` fires once they're all up, `onSinking` as they start going down,
   * `onEnd` when they're gone.
   */
  wall(box, floorY, height, duration, { onRisen, onSinking, onEnd } = {}) {
    const w = box.xMax - box.xMin;
    const d = box.zMax - box.zMin;
    const x = (box.xMin + box.xMax) / 2;
    const z = (box.zMin + box.zMax) / 2;
    const alongX = w >= d;
    const long = Math.max(w, d);
    const base = { x, y: floorY, z };
    this.hooks.sound?.('earth', base);
    this.hooks.shake?.(base, 0.6);

    const SLABS = 5;
    const RISE = 0.25;
    const SINK = 0.4;
    const group = new THREE.Group();
    const slabs = Array.from({ length: SLABS }, (_, i) => {
      const extra = i % 2 ? 0.18 : 0; // an uneven top; never lower than what actually blocks you
      const h = height + extra;
      const len = long / SLABS;
      const off = (i + 0.5) * len - long / 2;
      const thick = Math.min(w, d) - (i % 2 ? 0 : 0.1);
      // Same stone as the castle walls, so it reads as part of the arena
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(alongX ? len : thick, h, alongX ? thick : len), this.stoneMaterial);
      mesh.userData.sharedMaterial = true;
      const up = floorY + h / 2;
      mesh.position.set(alongX ? x + off : x, up, alongX ? z : z + off);
      fitStoneUVs(mesh); // bricks matched to the castle's, measured where the wall will stand
      mesh.position.y = up - h;
      group.add(mesh);
      // From the middle outwards, all of them up by RISE
      return { mesh, up, h, delay: (Math.abs(i - (SLABS - 1) / 2) / SLABS) * RISE };
    });
    let phase = 'rising';
    this._add(group, duration, (t) => {
      const age = t * duration;
      const left = duration - age;
      for (const s of slabs) {
        const rise = Math.min(1, Math.max(0, (age - s.delay) / (RISE - s.delay)));
        const sink = Math.min(1, Math.max(0, left / SINK));
        s.mesh.position.y = s.up - s.h * (1 - Math.min(easeOut(rise), sink));
      }
      if (phase === 'rising' && age >= RISE) { phase = 'up'; onRisen?.(); }
      if (phase === 'up' && left < SINK) {
        phase = 'sinking';
        this.hooks.sound?.('crumble', base);
        this._dust(base, w, d, 40);
        onSinking?.();
      }
    }, onEnd);

    this.shockwave({ x, y: floorY, z }, 5, 0xb08a5a, 0.45);
    this._dust(base, w, d, 80);
    this._debris(base, 14, this.rockMat, { speed: 8, size: 0.24, life: 1.3, spreadX: w / 2, spreadZ: d / 2 });
  }

  /** Dust kicked up along the foot of a wall. */
  _dust(base, w, d, count) {
    for (let i = 0; i < count; i++) {
      _pos.set(base.x + rand(-w / 2, w / 2), base.y + 0.1, base.z + rand(-d / 2, d / 2));
      this.particles.emit(_pos.x, _pos.y, _pos.z, rand(-3.5, 3.5), rand(1, 5), rand(-3.5, 3.5),
        [0xa08a68, 0x7d6a4e, 0xc0ab86][i % 3], rand(0.6, 1.3), 3);
    }
  }
}
