// Fahrzeug-Entität: Physik je Klasse (Auto/Motorrad/Kette/Boot/Flugzeug/Hubschrauber), Schaden, Verwaltung.
import * as THREE from 'three';
import { clamp, lerp, wrapPi, damp, TAU } from '../util.js';
import { createVehicleObject, VEHICLE_TYPES, vehicleDims, VMAT, makeBellows, ARTBUS } from './vehicle_models.js';
import { waveHeight } from '../render/water.js';
import { pierBerth } from '../world/piers.js';
import { driveRail, poseAhead } from '../ai/rail.js';

let NEXT_ID = 1;
const BURN_TIME = 5;            // brennendes Fahrzeug explodiert nach 5 s
const ACCEL_K = 0.37;           // Anteil der Typ-Beschleunigung: Autos beschleunigen gemächlich bis zur Höchstgeschwindigkeit
const GRAV_V = 14;              // Schwerkraft für Fahrzeuge in der Luft (leichter als vorher: Sprünge sieht man gut)
const HELI_LEVEL = 200 / 3.6;   // Hubschrauber: höchstens 200 km/h im Geradeausflug …
const HELI_DIVE = 220 / 3.6;    // … und 220 km/h im Sinkflug
const FUEL_RANGE = 15000;       // Meter mit einer Tankfüllung
const FUEL_IDLE = 2400;         // Sekunden Leerlauf bis leer
const _contacts = [];
const _bm = new THREE.Matrix4();
const HEAVY = new Set(['bus', 'artbus', 'dartbus', 'truck']);
const DAMAGE_K = 0.5;           // Fahrzeuge nehmen nur halb so viel Schaden (Nutzer: gingen zu schnell kaputt)
const CREST_JUMPS = false;     // Sprünge an Kuppen abgeschaltet: Fahrzeuge bleiben immer am Boden

export class Vehicle {
  constructor(game, typeKey, x, z, heading, opts = {}) {
    this.game = game;
    this.id = NEXT_ID++;
    this.type = typeKey;
    this.T = VEHICLE_TYPES[typeKey];
    this.cls = this.T.cls;
    this.dims = vehicleDims(typeKey);
    this.owner = opts.owner || 'traffic';   // traffic | parked | player | police | mission | static
    this.origOwner = this.owner;            // bleibt beim Einsteigen erhalten (Missionsfahrzeuge kann man nicht behalten)
    this.ownedIdx = null;                   // Index in game.owned.vehicles, wenn es dem Spieler gehört
    this.paintIdx = opts.paint ?? Math.floor(Math.random() * 8);
    const refs = createVehicleObject(typeKey, this.paintIdx);
    this.refs = refs;
    this.group = refs.group;
    this.x = x; this.z = z; this.h = heading;
    this.y = game.physics.groundHeight(x, z) + 0.05;
    this.vx = 0; this.vz = 0; this.vy = 0; this.yawRate = 0;
    this.pitch = 0; this.roll = 0; this.steerAngle = 0;
    this.ctl = { throttle: 0, steer: 0, brake: 0, handbrake: false, pitch: 0, roll: 0, yaw: 0, lift: 0 };
    this.hp = this.T.hp; this.maxHp = this.T.hp;
    this.driver = opts.driver || null;
    this.passengers = [];
    this.locked = false;
    this.alive = true;
    this.burning = 0; this.exploded = false; this.wreck = false;
    // Tank (nur Landfahrzeuge): 0..1. Fremde Autos sind unterschiedlich voll, eigene/neue voll
    this.usesFuel = this.cls === 'car' || this.cls === 'bike' || this.cls === 'tank';
    this.fuel = opts.fuel ?? (this.owner === 'traffic' || this.owner === 'parked' ? 0.35 + Math.random() * 0.65 : 1);
    this.grounded = true;
    this.airborne = 0;
    this.throttleAir = 0;
    this.engineOn = this.owner === 'traffic' || this.owner === 'police';
    this.sirenOn = false;
    this.lightsOn = false;
    this.horn = 0;
    this.mission = null;
    this.speed = 0;
    this.lastHit = null;
    this.wheelSpin = 0;
    this.suspY = 0; this.suspV = 0;
    this.bobT = Math.random() * 10;
    this.hw = this.dims.hw; this.hl = this.dims.hl;
    this.height = this.dims.h;
    this.impactSpeed = 0;
    this.blip = null;
    this.stuckT = 0;
    this.submerged = 0;
    this.ai = null;
    this.rail = null;      // geführte Fahrt auf der Fahrbahn (KI), siehe ai/rail.js
    // Gelenkbus: Der Vorderwagen erzeugt seinen Hinterwagen (tractor ↔ trailer), der am Gelenk nachgezogen wird
    this.tractor = opts.tractor || null;
    this.trailer = null;
    if (this.tractor) { this.usesFuel = false; this.engineOn = false; }
    game.scene.add(this.group);
    if (this.T.trailer) {   // Gelenkbus: Vorderwagen → Hinterwagen; Doppelgelenkbus: Vorderwagen → Mittelwagen → Hinterwagen
      const hx = x + Math.sin(heading) * this.dims.hinge, hz = z + Math.cos(heading) * this.dims.hinge;
      const hitch = vehicleDims(this.T.trailer).hitch;
      this.trailer = new Vehicle(game, this.T.trailer, hx - Math.sin(heading) * hitch, hz - Math.cos(heading) * hitch, heading, { owner: 'trailer', tractor: this, paint: this.paintIdx });
      this.bellows = makeBellows(this.dims.hinge, hitch);
      this.group.add(this.bellows.mesh);
    }
    this.syncVisual(0);
  }

  // Gelenkpunkt (Vorderwagen) in Weltkoordinaten
  hingeWorld() { return { x: this.x + Math.sin(this.h) * this.dims.hinge, z: this.z + Math.cos(this.h) * this.dims.hinge }; }

  // Hinterwagen: Seine Achse wird vom Gelenk nachgezogen (Schleppkurve), der Knickwinkel ist begrenzt. Stößt er an,
  // wird der ganze Bus (Vorderwagen) zurückgeschoben und abgebremst.
  _trail(dt) {
    const T = this.tractor, d = this.dims, physics = this.game.physics;
    const ox = this.x, oz = this.z, oh = this.h;
    const place = () => {
      const H = T.hingeWorld();
      const ax = this.x + Math.sin(this.h) * d.axle, az = this.z + Math.cos(this.h) * d.axle;
      let rel = wrapPi((Math.hypot(H.x - ax, H.z - az) > 1e-4 ? Math.atan2(H.x - ax, H.z - az) : this.h) - T.h);
      rel = clamp(rel, -ARTBUS.maxAngle, ARTBUS.maxAngle);
      this.rel = rel;
      const h = T.h + rel;
      this.h = h;
      this.x = H.x - Math.sin(h) * d.hitch; this.z = H.z - Math.cos(h) * d.hitch;
    };
    place();
    if (dt > 0) {
      const jump = Math.hypot(this.x - ox, this.z - oz) > 6;            // Teleport/Neuaufbau: Tempo vom Vorderwagen
      this.vx = jump ? T.vx : (this.x - ox) / dt; this.vz = jump ? T.vz : (this.z - oz) / dt;
      this.yawRate = jump ? 0 : wrapPi(this.h - oh) / dt;
    }
    this.speed = this.vx * Math.sin(this.h) + this.vz * Math.cos(this.h);
    // Anstoßen an Mauern, Häusern usw. (nur in der Fahrphysik; geführte Busse bleiben auf der Fahrbahn)
    const Rt = T.main;   // Vorderwagen (beim Doppelgelenkbus über den Mittelwagen hinweg)
    if (!Rt.rail && !Rt.remote && !Rt.exploded && dt > 0) {
      const rect = { x: this.x, z: this.z, hw: this.hw * 0.96, hl: this.hl * 0.96, h: this.h, y0: this.y - 0.1, y1: this.y + this.height };
      physics.vehicleContacts(rect, _contacts);
      let worst = 0, moved = false;
      for (const c of _contacts) {
        if (c.soft) continue;
        Rt.x += c.nx * c.pen * 0.85; Rt.z += c.nz * c.pen * 0.85; if (T !== Rt) { T.x += c.nx * c.pen * 0.85; T.z += c.nz * c.pen * 0.85; } moved = true;
        const vn = this.vx * c.nx + this.vz * c.nz;
        if (vn < 0) {
          const tn = Rt.vx * c.nx + Rt.vz * c.nz;
          if (tn < 0) { Rt.vx -= tn * 1.1 * c.nx; Rt.vz -= tn * 1.1 * c.nz; }
          worst = Math.max(worst, -vn);
        }
      }
      if (moved) place();
      if (worst > 4) {
        const dmg = Math.pow(worst - 3, 1.35) * 22;
        Rt.damage(Rt.hp > Rt.maxHp * 0.3 ? Math.min(dmg, Rt.maxHp * 0.74) : dmg);
        this.game.onVehicleCrash(Rt, worst);
      }
    }
    // Höhe und Neigung: Vorn hängt der Hinterwagen genau am Gelenkpunkt des Vorderwagens (wie gezeichnet, samt Federung),
    // hinten trägt ihn seine Achse auf dem Boden. Seitlich neigt er sich mit dem Vorderwagen – eigene Bodenproben ließen
    // ihn an Kuppen, Bordsteinen und Kreuzungskanten wegknicken.
    this.grounded = true;
    const pT = T.pitch - (T.cls === 'car' ? T.suspY * 0.2 : 0);
    const hingeY = T.y + T.suspY * 0.5 + T.dims.hinge * Math.sin(pT);
    const ax = this.x + Math.sin(this.h) * d.axle, az = this.z + Math.cos(this.h) * d.axle;
    const gA = physics.groundHeight(ax, az) + this.dims.wheelR * 0.18;
    const p = Math.atan2(hingeY - gA, d.hitch - d.axle);
    this.pitch = p;
    this.y = hingeY - d.hitch * Math.sin(p);
    this.roll += (T.roll - this.roll) * Math.min(1, dt * 12);
    this.suspY = 0; this.suspV = 0; this.vy = 0;
    for (const w of this.refs.wheels) w.spin += (this.speed * dt) / w.r;
    this.steerAngle = 0; this.steerVisual = 0;
    // Lichter und Zustand wie der Vorderwagen
    this.engineOn = T.engineOn; this.lightsOn = T.lightsOn;
    this.ctl.brake = T.ctl.brake; this.ctl.throttle = T.ctl.throttle;
    if (T.exploded && !this.exploded) this._wreckLook();
    if (T.main.burning > 0 && Math.random() < dt * 10) this.game.effects.fire(this.x + (Math.random() - 0.5) * this.hw * 1.6, this.y + 1.0, this.z + (Math.random() - 0.5) * this.hl * 1.6);
  }

  // fahrender Teil (bei Mittel-/Hinterwagen eines Gelenkbusses der Vorderwagen)
  get main() { let v = this; while (v.tractor) v = v.tractor; return v; }
  // alle angehängten Wagenteile (Mittel-, Hinterwagen)
  get sections() { const out = []; for (let t = this.trailer; t; t = t.trailer) out.push(t); return out; }
  get speedKmh() { return Math.abs(this.speed) * 3.6; }
  get fwd() { return { x: Math.sin(this.h), z: Math.cos(this.h) }; }
  get lat() { return { x: Math.cos(this.h), z: -Math.sin(this.h) }; }

  setPaint(idx) { this.paintIdx = idx; }

  // Sitzposition (Weltkoordinaten) für Fahrer (i=0) oder Beifahrer (i=1,...)
  seatWorld(i = 0, out = {}) {
    const s = this.dims.seat;
    const side = i === 0 ? 1 : -1;
    const lx = this.cls === 'bike' || this.cls === 'tank' || this.type === 'tractor' || this.type === 'forklift' ? s.x : s.x * side;
    const ly = s.y, lz = s.z - (i >= 2 ? 1.0 : 0);
    const c = Math.cos(this.h), sn = Math.sin(this.h);
    // lokale +x = lateral (c,-s) ; lokale +z = vorwärts (s,c)
    out.x = this.x + c * (-lx) + sn * lz;
    out.z = this.z - sn * (-lx) + c * lz;
    out.y = this.y + ly;
    return out;
  }

  // Tür-Position (links) für Ein-/Ausstieg
  doorWorld(side = 1, out = {}) {
    const c = Math.cos(this.h), sn = Math.sin(this.h);
    const off = this.hw + 0.9;
    const lz = this.dims.seat.z;
    out.x = this.x + c * off * side + sn * lz;
    out.z = this.z - sn * off * side + c * lz;
    return out;
  }

  damage(amount, source = null) {
    if (this.tractor) { this.tractor.damage(amount, source); return; }   // Hinterwagen: Schaden trägt der ganze Bus
    if (!this.alive || this.exploded) return;
    amount *= DAMAGE_K;
    if (this.game.godVehicles && this === this.game.player?.vehicle) return;
    this.hp -= amount;
    this.lastHit = source;
    if (this.hp <= 0 && !this.burning) {
      this.hp = 0;
      this.burning = BURN_TIME;
      const pl = this.game.player;
      if (pl && (this.driver === pl || this.passengers.includes(pl))) this.game.ui?.notify('Das Fahrzeug brennt – steig sofort aus, es explodiert gleich!', 'warn', 4500);
      this.engineOn = false;
      this.rail = null;
      if (this.driver && this.driver !== this.game.player) this.game.eject(this, this.driver);
    }
  }

  explode() {
    if (this.exploded) return;
    this.exploded = true; this.wreck = true; this.burning = 0; this.rail = null;
    this.game.effects.vehicleExplosion(this);
    // Insassen
    for (const o of [this.driver, ...this.passengers]) if (o && o.hurt) o.hurt(200, this.lastHit);
    this.driver = null; this.passengers = [];
    // Wrack: dunkel einfärben
    this.refs.group.traverse((m) => { if (m.isMesh && m !== this.refs.glassMesh) m.userData.wreck = true; });
    this.ctl.throttle = 0; this.ctl.brake = 1;
    this.vy = 6 + Math.random() * 3;
    this.vx += (Math.random() - 0.5) * 6; this.vz += (Math.random() - 0.5) * 6;
    this.yawRate += (Math.random() - 0.5) * 3;
    this.grounded = false;
    this.wreckT = 0;
    this._wreckLook();
    if (this.trailer) this.trailer._wreckLook();
  }

  _wreckLook() {
    this.exploded = true; this.wreck = true;
    this.refs.bodyMesh.material = this.game.wreckMat;
    if (this.refs.cabinMesh) this.refs.cabinMesh.material = this.game.wreckMat;
    this.refs.glassMesh.visible = false;          // Scheiben sind zersprungen
  }

  // ---------- Physik ----------
  update(dt) {
    if (!this.alive) return;
    this.bobT += dt;
    if (this.tractor) { this._trail(dt); this.syncVisual(dt); return; }
    const physics = this.game.physics;
    if (this.exploded) { this._updateWreck(dt); this.syncVisual(dt); return; }
    // Brand
    if (this.burning > 0) {
      this.burning -= dt;
      const fw = this.fwd, k = 1 - this.burning / BURN_TIME;
      if (Math.random() < dt * (16 + k * 30)) this.game.effects.fire(this.x + fw.x * this.hl * 0.55 + (Math.random() - 0.5) * this.hw, this.y + 0.9 + Math.random() * 0.3, this.z + fw.z * this.hl * 0.55 + (Math.random() - 0.5) * this.hw);
      if (Math.random() < dt * (6 + k * 18)) this.game.effects.fire(this.x + (Math.random() - 0.5) * this.hw * 1.6, this.y + 1.0, this.z + (Math.random() - 0.5) * this.hl * 1.6);
      if (Math.random() < dt * 5) this.game.effects.smoke(this.x + fw.x * this.hl * 0.5, this.y + 1.6, this.z + fw.z * this.hl * 0.5, 1.4);
      if (this.burning <= 0) this.explode();
    } else if (this.hp < this.maxHp * 0.3 && Math.random() < dt * 5) this.game.effects.smoke(this.x + this.fwd.x * this.hl * 0.6, this.y + 1.0, this.z + this.fwd.z * this.hl * 0.6, this.hp < this.maxHp * 0.15 ? 0.2 : 0.7);

    // Polizei-Hubschrauber wird von der KI direkt bewegt
    if (this.ai && this.ai.kind === 'heli') { this.syncVisual(dt); return; }
    if (this.rail) { this._guided(dt); this.syncVisual(dt); return; }
    // Ohne Fahrer: Motor aus, ausrollen
    const driven = !!this.driver || this.engineOn;
    if (!driven && this.cls !== 'plane' && this.cls !== 'heli') { this.ctl.throttle = 0; this.ctl.steer = 0; this.ctl.brake = 0.25; }
    if (!this.driver && this.owner === 'parked') { this.ctl.throttle = 0; this.ctl.brake = 1; this.ctl.handbrake = true; }

    switch (this.cls) {
      case 'boat': this._boat(dt); break;
      case 'plane': this._plane(dt); break;
      case 'heli': this._heli(dt); break;
      case 'tank': this._car(dt, true); break;
      default: this._car(dt, false);
    }
    this.speed = this.vx * Math.sin(this.h) + this.vz * Math.cos(this.h);
    if (this.usesFuel && this.driver && this.driver.isPlayer && this.fuel > 0) this.fuel = Math.max(0, this.fuel - (Math.abs(this.speed) * dt) / FUEL_RANGE - (this.engineOn ? dt / FUEL_IDLE : 0));
    this.syncVisual(dt);
    void physics;
  }

  _car(dt, tank) {
    const T = this.T, physics = this.game.physics, ctl = this.ctl;
    const fx = Math.sin(this.h), fz = Math.cos(this.h), lx = Math.cos(this.h), lz = -Math.sin(this.h);
    let vLong = this.vx * fx + this.vz * fz, vLat = this.vx * lx + this.vz * lz;
    const wet = this.game.atm ? this.game.atm.w.rain : 0;
    const gx = this.x, gz = this.z;
    const ground = physics.groundHeight(gx, gz);
    const pool = physics.poolAt(gx, gz);                     // im Schwimmbecken wie im Meer: bremsen, Schaden
    const inWater = ground < -0.55 || (!!pool && ground < physics.poolLevel(pool) - 0.55);
    if (inWater && this.grounded) {
      this.submerged += dt;
      vLong *= Math.exp(-1.8 * dt); vLat *= Math.exp(-3 * dt);
      ctl.throttle *= 0.15;
      if (this.submerged > 1.2 && this.hp > 0 && this.owner !== 'mission') this.damage(dt * 260);
    } else this.submerged = Math.max(0, this.submerged - dt);
    const maxS = T.maxSpeed * (this.cls === 'bike' ? 1 : 1);
    // Antrieb (mit leerem Tank kein Gas). Das Gas baut sich beim Drücken von W über eine halbe Sekunde auf, und die Kraft
    // lässt zur Höchstgeschwindigkeit hin nach: Die Autos beschleunigen spürbar langsamer, erreichen aber ihr Spitzentempo.
    const t0 = this.usesFuel && this.fuel <= 0 && this.driver && this.driver.isPlayer ? Math.min(0, ctl.throttle) * 0.3 : ctl.throttle;
    this.thr = (this.thr ?? 0) + (t0 - (this.thr ?? 0)) * (1 - Math.exp(-(Math.abs(t0) > Math.abs(this.thr ?? 0) ? 2.4 : 7) * dt));
    const t = Math.abs(t0) < 0.02 ? 0 : this.thr;
    let a = 0;
    const brakeAcc = T.brake;
    // Schwere Fahrzeuge (Busse, LKW) haben viel Drehmoment: mehr Zugkraft, und bergauf mit Gas zieht die Steigung sie
    // deutlich weniger zurück (sonst kamen sie steile Straßen kaum hoch). Bergab unverändert.
    const heavy = HEAVY.has(this.type);
    const ACC = T.accel * ACCEL_K * (heavy ? 1.4 : 1);
    // Bremsen (Gegengas) wirkt sofort, nur das Beschleunigen baut sich auf
    if (t0 > 0.02 && vLong < -0.6) a = brakeAcc * t0;
    else if (t0 < -0.02 && vLong > 0.6) a = brakeAcc * t0;
    else if (t > 0.02) { const k = clamp(vLong / maxS, 0, 1); a = ACC * t * (1 - k * k); }
    else if (t < -0.02) { const k = clamp(-vLong / (maxS * 0.3), 0, 1); a = ACC * 0.8 * t * (1 - k * k); }
    if (ctl.brake > 0.02) {
      const bk = brakeAcc * ctl.brake * Math.sign(vLong);
      const nv = vLong - bk * dt;
      vLong = Math.sign(nv) !== Math.sign(vLong) ? 0 : nv;
    }
    // Rollreibung + Luftwiderstand: mit Gas nur leicht (das Spitzentempo begrenzt die Antriebskurve), ohne Gas rollt der Wagen aus
    if (Math.abs(t) > 0.02) a -= vLong * 0.02;
    else a -= vLong * (0.12 + Math.abs(vLong) * 0.014);
    if (!this.grounded) a = 0;
    // Steigung bremst/beschleunigt
    const hF = physics.groundHeight(this.x + fx * 1.5, this.z + fz * 1.5), hB = physics.groundHeight(this.x - fx * 1.5, this.z - fz * 1.5);
    const slope = (hF - hB) / 3;
    const uphillPull = heavy && t > 0.02 && slope * Math.sign(vLong || 1) > 0;
    a -= 9.81 * slope * (uphillPull ? 0.4 : 0.8);
    vLong += a * dt;
    if (Math.abs(vLong) < 0.05 && Math.abs(t) < 0.02) vLong = 0;
    if (ctl.handbrake) vLong *= Math.exp(-0.9 * dt);

    // Seitliche Haftung
    let grip = T.grip * (1 - wet * 0.3) * (ctl.handbrake ? 0.12 : 1);
    if (this.cls === 'tank') grip = 14;
    // Gras/Gelände: Offroad-Fahrzeuge besser
    const lu = this.game.ctx.landuse.get(this.x, this.z);
    const onRoad = !!this.game.roadNear(this.x, this.z, 4.5);
    if (!onRoad && lu === 0 && !T.offroad && this.cls !== 'tank') { grip *= 0.8; vLong *= Math.exp(-0.18 * dt); }
    if (!this.grounded) grip = 0.2;
    vLat *= Math.exp(-grip * dt);
    // Lenkung
    // Bus und LKW lenken für den Spieler mit A/D deutlich stärker (großer Radeinschlag, schnelleres Einlenken); bei hohem Tempo
    // sinkt der Einschlag, damit er nicht ausbricht. Busse (auch Gelenkbus) noch etwas stärker als der LKW.
    // Alle anderen Fahrzeuge und Busse/LKW im Verkehr lenken wie bisher.
    const isBus = this.type === 'bus' || this.type === 'artbus' || this.type === 'dartbus';
    const playerBus = (isBus || this.type === 'truck') && !!this.driver && !!this.driver.isPlayer;
    const lock = playerBus ? (isBus ? 2.5 : 2.1) : 1;
    let maxSteer = (T.steer * lock) / (1 + Math.abs(vLong) * (this.cls === 'bike' ? 0.05 : playerBus ? (isBus ? 0.065 : 0.085) : 0.06));
    if (tank) maxSteer = T.steer;
    const steerTarget = ctl.steer * maxSteer;
    const steerRate = playerBus ? (Math.abs(steerTarget) > Math.abs(this.steerAngle) ? 11 : 13) : (Math.abs(steerTarget) > Math.abs(this.steerAngle) ? 7 : 11);
    this.steerAngle += (steerTarget - this.steerAngle) * (1 - Math.exp(-steerRate * dt));
    const wb = this.dims.wheelbase || Math.max(1.4, this.hl * 1.15);   // lange Fahrzeuge: echter Radstand
    let yawTarget;
    if (tank) yawTarget = this.steerAngle * (1.2 + Math.abs(vLong) * 0.05) * (this.grounded ? 1 : 0);
    else if (T.rearSteer) yawTarget = -(vLong * Math.tan(this.steerAngle)) / wb;
    else yawTarget = (vLong * Math.tan(this.steerAngle)) / wb;
    if (!this.grounded) yawTarget = this.yawRate;
    // Driften: bei Handbremse dreht das Heck stärker aus
    if (ctl.handbrake && Math.abs(vLong) > 5) yawTarget *= 1.45;
    this.yawRate += (yawTarget - this.yawRate) * (1 - Math.exp(-(tank ? 8 : 9) * dt));
    this.h += this.yawRate * dt;
    // Geschwindigkeit zurück in Weltkoordinaten (mit neuem Kurs)
    const nfx = Math.sin(this.h), nfz = Math.cos(this.h), nlx = Math.cos(this.h), nlz = -Math.sin(this.h);
    // Lange Fahrzeuge (Bus, Gelenkbus, LKW) drehen sich um die starre Hinterachse statt um die Mitte: Die Hinterräder rollen
    // nur geradeaus und laufen in der Kurve innen hinterher, die Front schwenkt außen herum – das Heck schert nicht aus.
    // (Beim Driften mit Handbremse und in der Luft bleibt es bei der Drehung um die Mitte.)
    const piv = this.dims.pivotR;
    if (piv && !tank && this.grounded && !ctl.handbrake) { this.x += (fx - nfx) * piv; this.z += (fz - nfz) * piv; }
    // Seitengeschwindigkeit bleibt beim Drehen erhalten (Impuls), Längsanteil folgt dem Kurs
    this.vx = nfx * vLong + nlx * vLat; this.vz = nfz * vLong + nlz * vLat;
    this.x += this.vx * dt; this.z += this.vz * dt;
    this._terrainAndWheels(dt);
    this._collideStatics(dt);
    // Räder drehen
    const spin = (vLong * dt);
    for (const w of this.refs.wheels) w.spin += spin / w.r;
    // Die Vorderräder von Bus und LKW schlagen für den Spieler sichtbar stärker ein
    this.steerVisual = playerBus ? clamp(this.steerAngle * (isBus ? 1.1 : 1.25), -1.0, 1.0) : this.steerAngle;
    // Stehengebliebene Hupen etc.
    if (this.horn > 0) this.horn -= dt;
  }

  // Geführte Fahrt: Ort und Kurs kommen von der Spur, Höhe und Neigung vom Boden
  _guided(dt) {
    const o = driveRail(this.game.ctx.net, this, dt);
    // Kurs = echte Fahrtrichtung: beim Spurwechsel zeigt die Nase schräg in die neue Spur (nie seitwärts rutschen)
    const r = this.rail, sp = r.speed, slip = Math.atan2(r.latV || 0, Math.max(0.5, Math.abs(sp)));
    let turn = wrapPi(Math.atan2(o.dx, o.dz) - (sp >= 0 ? 1 : -1) * slip - this.h) * Math.min(1, dt * 12);
    const d = this.dims;
    if (d.wheelbase) {
      // Lange Fahrzeuge: Die gelenkte Vorderachse fährt auf der Spur, die starre Hinterachse wird nachgezogen (Schleppkurve)
      // und läuft in Kurven innen – wie beim echten Bus, statt dass das Heck um die Mitte nach außen schwenkt. Immer so
      // (auch im Stand und im Abbiegebogen): Ein Wechsel zur Führung über die Mitte ließe den Bus seitlich springen.
      const F = poseAhead(this.game.ctx.net, r, d.axleF);
      let rx = this.x + Math.sin(this.h) * d.pivotR, rz = this.z + Math.cos(this.h) * d.pivotR;
      const L = Math.hypot(F.x - rx, F.z - rz);
      if (!(L > d.wheelbase * 0.3 && L < d.wheelbase * 3)) {
        // erst eingesetzt oder weit weg (Teleport): Hinterachse hinter die Vorderachse in Fahrtrichtung legen
        const dl = Math.hypot(F.dx, F.dz) || 1, sg = sp >= 0 ? 1 : -1;
        rx = F.x - (F.dx / dl) * sg * d.wheelbase; rz = F.z - (F.dz / dl) * sg * d.wheelbase;
      }
      turn = wrapPi(Math.atan2(F.x - rx, F.z - rz) - this.h);
      this.h += turn;
      this.x = F.x - Math.sin(this.h) * d.axleF; this.z = F.z - Math.cos(this.h) * d.axleF;
    } else { this.h += turn; this.x = o.x; this.z = o.z; }
    this.speed = this.rail.speed;
    this.vx = Math.sin(this.h) * this.speed; this.vz = Math.cos(this.h) * this.speed;
    this.yawRate = turn / Math.max(dt, 1e-3);
    this.steerAngle = clamp(Math.atan((this.yawRate * (this.dims.wheelbase || Math.max(1.4, this.hl * 1.15))) / Math.max(2, this.speed)), -0.6, 0.6);
    this.steerVisual = this.steerAngle;
    this.grounded = true;
    this._terrainAndWheels(dt);
    for (const w of this.refs.wheels) w.spin += (this.speed * dt) / w.r;
    if (this.horn > 0) this.horn -= dt;
  }

  // Höhe, Neigung und Sprünge
  _terrainAndWheels(dt) {
    const physics = this.game.physics;
    const fx = Math.sin(this.h), fz = Math.cos(this.h), lx = Math.cos(this.h), lz = -Math.sin(this.h);
    const L = this.hl * 0.78, Wd = this.hw * 0.85;
    const gF = physics.groundHeight(this.x + fx * L, this.z + fz * L), gB = physics.groundHeight(this.x - fx * L, this.z - fz * L);
    const gL = physics.groundHeight(this.x + lx * Wd, this.z + lz * Wd), gR = physics.groundHeight(this.x - lx * Wd, this.z - lz * Wd);
    const gC = physics.groundHeight(this.x, this.z);
    let g = (gF + gB + gL + gR) / 4 * 0.6 + gC * 0.4;
    g = Math.max(g, Math.max(gF, gB, gL, gR) - 0.35);
    const rideH = this.dims.wheelR * 0.18;
    const targetPitch = Math.atan2(gF - gB, 2 * L);
    const targetRoll = Math.atan2(gL - gR, 2 * Wd);
    // Sprünge: Wer schnell bergauf fährt, hebt an der Kuppe ab – dort, wo die Straße oben flacher wird oder wieder abfällt,
    // während der Wagen noch nach oben unterwegs ist. Beim Bergabfahren bleibt er immer am Boden (kein Schaden).
    const vL = this.vx * fx + this.vz * fz;
    if (this.grounded) {
      const ny = g + rideH;
      this.settleT = Math.max(0, (this.settleT || 0) - dt);
      let lift = false;
      if (CREST_JUMPS && !this.rail && !this.tractor && !this.trailer && Math.abs(vL) > 17 && this.settleT <= 0 && this.cls !== 'tank') {
        // Kuppe: Der Wagen fährt spürbar bergauf und voraus wird die Straße deutlich flacher oder fällt ab → er springt
        const sg = Math.sign(vL), spd = Math.abs(vL);
        const gAt = (d) => physics.groundHeight(this.x + fx * d * sg, this.z + fz * d * sg);
        const h0 = gAt(0), up = (h0 - gAt(-8)) / 8;
        if (up > 0.045) {
          const ahead = (gAt(15) - gAt(3)) / 12;
          if (up - ahead > 0.055 && ahead < 0.06) {
            lift = true; this.grounded = false; this.airborne = 0;
            this.vy = Math.min(10, Math.max(up, 0.08) * spd * 1.25 + 0.9);
            this.y = Math.max(this.y, ny);
          }
        }
      }
      if (!lift) { this.y += (ny - this.y) * Math.min(1, dt * 22); this.vy = 0; }
      this.pitch += (targetPitch - this.pitch) * Math.min(1, dt * 12);
      this.roll += (targetRoll - this.roll) * Math.min(1, dt * 12);
    } else {
      this.vy -= GRAV_V * dt;
      this.y += this.vy * dt;
      this.airborne += dt;
      this.pitch += (-this.vy * 0.012 - this.pitch) * Math.min(1, dt * 1.6);
      this.roll *= Math.exp(-2 * dt);
      // Aufprall gegenüber dem Boden: Landet man auf einer abfallenden Straße, fällt der Boden mit – das ist kein harter Aufprall
      const groundVy = Math.tan(targetPitch) * vL;
      if (this.y <= g + rideH && this.airborne < 0.25 && this.vy > groundVy) this.y = g + rideH;   // gerade abgehoben, Boden steigt noch
      else if (this.y <= g + rideH) {
        this.y = g + rideH;
        const impact = Math.max(0, groundVy - this.vy);
        this.grounded = true;
        this.settleT = 0.8;
        if (impact > 12) this.damage((impact - 12) * 14);
        if (impact > 4 || this.airborne > 0.35) this.game.effects.dust(this.x, this.y, this.z, 6);
        if (this.driver?.isPlayer && this.airborne > 0.35) this.game.effects.addShake(Math.min(0.5, impact / 30));
        this.vy = 0;
        this.suspV = -impact * 0.05;
      }
    }
    // Federung (Nicken beim Bremsen/Beschleunigen)
    const long = this.speed;
    this.suspV += (-this.suspY * 90 - this.suspV * 9) * dt;
    this.suspY += this.suspV * dt;
    void long;
  }

  _collideStatics(dt) {
    const physics = this.game.physics;
    const rect = { x: this.x, z: this.z, hw: this.hw * 0.96, hl: this.hl * 0.96, h: this.h, y0: this.y - 0.1, y1: this.y + this.height };
    if (this.cls === 'tank') { rect.hw = this.hw * 0.9; rect.hl = this.hl * 0.92; }
    physics.vehicleContacts(rect, _contacts);
    let worst = 0;
    for (const c of _contacts) {
      if (c.soft) { this.vx *= 0.99; this.vz *= 0.99; continue; }
      // Auf Plattform fahren erlaubt (Piers): nur Statik
      this.x += c.nx * c.pen * 0.85; this.z += c.nz * c.pen * 0.85;
      const vn = this.vx * c.nx + this.vz * c.nz;
      if (vn < 0) {
        const e = 0.14;
        const dvx = -vn * (1 + e) * c.nx, dvz = -vn * (1 + e) * c.nz;
        this.vx += dvx; this.vz += dvz;
        // Tangentialreibung
        const tx = this.vx - (this.vx * c.nx + this.vz * c.nz) * c.nx, tz = this.vz - (this.vx * c.nx + this.vz * c.nz) * c.nz;
        this.vx -= tx * 0.06; this.vz -= tz * 0.06;
        // Drehimpuls
        const rx = clamp(c.px - this.x, -this.hl, this.hl) * 0.5, rz = clamp(c.pz - this.z, -this.hl, this.hl) * 0.5;
        const k2 = (this.hw * this.hw + this.hl * this.hl) / 3;
        this.yawRate += clamp((rz * dvx - rx * dvz) / k2, -2.2, 2.2);
        worst = Math.max(worst, -vn);
        if (c.c && c.c.prop === 'palm' || (c.c && c.c.prop === 'pine')) this.vx *= 0.8, this.vz *= 0.8;
      }
    }
    if (worst > 4) {
      this.impactSpeed = worst;
      const dmg = Math.pow(worst - 3, 1.35) * 22 * (this.cls === 'bike' ? 1.5 : 1);
      // Ein einzelner Aufprall macht den Wagen nie sofort kaputt (der zweite schon) – so bleibt Zeit zum Aussteigen
      this.damage(this.hp > this.maxHp * 0.3 ? Math.min(dmg, this.maxHp * 0.74) : dmg);
      this.game.onVehicleCrash(this, worst);
    }
  }

  _boat(dt) {
    const T = this.T, physics = this.game.physics, ctl = this.ctl;
    const fx = Math.sin(this.h), fz = Math.cos(this.h), lx = Math.cos(this.h), lz = -Math.sin(this.h);
    let vLong = this.vx * fx + this.vz * fz, vLat = this.vx * lx + this.vz * lz;
    const t = ctl.throttle;
    const driven = !!this.driver;
    let a = 0;
    if (driven && t > 0.02) a = T.accel * t * (1 - clamp(vLong / T.maxSpeed, 0, 1) ** 2);
    else if (driven && t < -0.02) a = T.accel * 0.5 * t * (vLong > 0 ? 1.6 : 1) * (1 - clamp(-vLong / (T.maxSpeed * 0.25), 0, 1));
    a -= vLong * (0.35 + Math.abs(vLong) * 0.012);
    if (ctl.brake > 0.02) a -= Math.sign(vLong) * T.brake * ctl.brake;
    vLong += a * dt;
    vLat *= Math.exp(-T.grip * dt);
    const steerT = ctl.steer * T.steer;
    this.steerAngle += (steerT - this.steerAngle) * (1 - Math.exp(-6 * dt));
    const turn = (this.steerAngle * (0.25 + clamp(Math.abs(vLong) / 8, 0, 1) * 0.9)) * Math.sign(vLong || 1) * (Math.abs(vLong) > 0.4 ? 1 : 0);
    const turnLow = this.steerAngle * (driven && Math.abs(t) > 0.02 ? 0.5 : 0);
    const yawT = turn + (Math.abs(vLong) <= 0.4 ? turnLow : 0);
    this.yawRate += (yawT - this.yawRate) * (1 - Math.exp(-5 * dt));
    this.h += this.yawRate * dt;
    const nfx = Math.sin(this.h), nfz = Math.cos(this.h), nlx = Math.cos(this.h), nlz = -Math.sin(this.h);
    this.vx = nfx * vLong + nlx * vLat; this.vz = nfz * vLong + nlz * vLat;
    const px = this.x, pz = this.z;
    this.x += this.vx * dt; this.z += this.vz * dt;
    // Ufer: Bug/Heck/Mitte prüfen
    const probe = [[0, 0], [this.hl * 0.9, 0], [-this.hl * 0.9, 0]];
    let hitShore = false;
    for (const [pl, pw] of probe) {
      const qx = this.x + nfx * pl + nlx * pw, qz = this.z + nfz * pl + nlz * pw;
      if (physics.groundHeight(qx, qz) > -0.45) { hitShore = true; break; }
    }
    if (hitShore) {
      // Zurück und abbremsen
      const gx = physics.groundHeight(this.x + 3, this.z) - physics.groundHeight(this.x - 3, this.z), gz = physics.groundHeight(this.x, this.z + 3) - physics.groundHeight(this.x, this.z - 3);
      let nx = -gx, nz = -gz; const nl = Math.hypot(nx, nz) || 1; nx /= nl; nz /= nl;
      const impact = -(this.vx * nx + this.vz * nz);
      this.x = px + nx * 0.05; this.z = pz + nz * 0.05;
      this.vx += nx * Math.max(impact, 0.5) * 1.3; this.vz += nz * Math.max(impact, 0.5) * 1.3;
      if (impact > 6) this.damage((impact - 5) * 12);
      this.yawRate *= 0.5;
    }
    this.statics(dt);
    // Wellen
    const wt = physics.time;
    const wF = waveHeight(this.x + nfx * this.hl * 0.6, this.z + nfz * this.hl * 0.6, wt), wB = waveHeight(this.x - nfx * this.hl * 0.6, this.z - nfz * this.hl * 0.6, wt);
    const wL = waveHeight(this.x + nlx * this.hw, this.z + nlz * this.hw, wt), wR = waveHeight(this.x - nlx * this.hw, this.z - nlz * this.hw, wt);
    const speedF = clamp(Math.abs(vLong) / T.maxSpeed, 0, 1);
    const targetY = (wF + wB + wL + wR) / 4 - 0.05 + speedF * 0.1;
    this.y += (targetY - this.y) * Math.min(1, dt * 9);
    const tp = Math.atan2(wF - wB, this.hl * 1.2) - speedF * 0.14 * (this.type === 'yacht' ? 0.2 : 1);
    const tr = Math.atan2(wL - wR, this.hw * 2) + this.yawRate * -0.18 * speedF * 1.8;
    this.pitch += (tp - this.pitch) * Math.min(1, dt * 5);
    this.roll += (tr - this.roll) * Math.min(1, dt * 5);
    if (speedF > 0.3 && Math.random() < dt * 20 * speedF) this.game.effects.wake(this.x - nfx * this.hl * 0.9, this.z - nfz * this.hl * 0.9, this.vx * 0.2, this.vz * 0.2);
    this.grounded = true;
  }

  statics(dt) { this._collideStatics(dt); }

  _plane(dt) {
    const T = this.T, physics = this.game.physics, ctl = this.ctl;
    // Gas
    this.throttleAir = clamp(this.throttleAir + ctl.lift * dt * 0.6, 0, 1);
    if (!this.driver) this.throttleAir = Math.max(0, this.throttleAir - dt);
    const ground = physics.groundHeight(this.x, this.z);
    const clearance = this.y - ground;
    const onGround = clearance < 1.1 && this.vy <= 0.5;
    const fx = Math.sin(this.h), fz = Math.cos(this.h);
    let v = this.airSpeed || 0;
    const target = this.throttleAir * T.maxSpeed;
    const stall = 24;
    v += (target - v) * Math.min(1, dt * (target > v ? 0.35 : 0.2)) + (this.pitch > 0 ? -this.pitch * 12 * dt : -this.pitch * 12 * dt * 0.4);
    if (onGround && ctl.brake > 0.1) v -= 24 * ctl.brake * dt;
    v = Math.max(0, v);
    this.airSpeed = v;
    const lift = clamp((v - stall * 0.7) / (stall * 0.5), 0, 1);
    if (onGround) {
      // Rollen am Boden: Seitenruder lenkt, Nase hoch bei Fahrt über Abhebegeschwindigkeit
      this.yawRate += (ctl.steer * -1.0 * clamp(v / 8, 0, 1) - this.yawRate) * Math.min(1, dt * 4);
      this.h += this.yawRate * dt;
      this.roll += (0 - this.roll) * Math.min(1, dt * 5);
      const wantPitch = ctl.pitch > 0.1 && v > stall * 0.9 ? ctl.pitch * 0.35 : 0;
      this.pitch += (wantPitch - this.pitch) * Math.min(1, dt * 4);
      this.y += (ground + 1.0 - this.y) * Math.min(1, dt * 8);
      if (this.pitch > 0.12 && v > stall * 0.95) { this.vy = v * Math.sin(this.pitch); this.y += 0.2; }
      else this.vy = 0;
    } else {
      // Fluglage: Steuerknüppel
      this.pitch += ((ctl.pitch * 0.55) - this.pitch) * Math.min(1, dt * 1.8);
      this.roll += ((ctl.roll * 0.9) - this.roll) * Math.min(1, dt * 2.2);
      const turn = -this.roll * 0.9 * clamp(v / 40, 0, 1.2) + ctl.yaw * 0.35;
      this.h += turn * dt;
      this.yawRate = turn;
      const climb = Math.sin(this.pitch) * v * lift;
      const sink = (1 - lift) * 20;
      this.vy += ((climb - sink * (1 - lift)) - this.vy) * Math.min(1, dt * 1.6);
      if (lift < 0.5) this.pitch += (-0.25 - this.pitch) * Math.min(1, dt * 0.6);
      this.y += this.vy * dt;
    }
    const sp = v * Math.cos(this.pitch);
    this.vx = fx * sp; this.vz = fz * sp;
    this.x += this.vx * dt; this.z += this.vz * dt;
    // Landung / Absturz
    const g2 = physics.groundHeight(this.x, this.z);
    if (this.y < g2 + 1.0 && !onGround) {
      const vsink = -this.vy;
      if (vsink > 10 || Math.abs(this.roll) > 0.5 || this.pitch < -0.35) { this.damage(this.hp + 10); this.burning = 0.1; }
      else { this.y = g2 + 1.0; this.vy = 0; if (vsink > 4) this.damage(vsink * 30); }
    }
    if (g2 < -0.5 && this.y < 1.4) { this.damage(this.hp + 5); this.burning = 0.1; }
    this.statics(dt);
    this.grounded = onGround;
    this.speed = v;
    this.refs.prop && (this.refs.prop.rotation.z += dt * (6 + this.throttleAir * 70));
    // Räder
    for (const w of this.refs.wheels) w.spin += v * dt / w.r;
  }

  _heli(dt) {
    const ctl = this.ctl, physics = this.game.physics;
    const T = this.T;
    // Steuerung: lift = Steigen, pitch = vor/zurück, roll = seitlich, yaw
    const ground = physics.groundHeight(this.x, this.z);
    this.heliRotor = (this.heliRotor ?? 0);
    const power = this.driver || this.ai ? 1 : 0;
    this.heliRotor += ((power ? 1 : 0) - this.heliRotor) * Math.min(1, dt * 0.8);
    this.vy += ((ctl.lift * 9 * this.heliRotor) - this.vy) * Math.min(1, dt * 1.4);
    if (this.heliRotor < 0.8 && this.y > ground + 0.6) this.vy -= (1 - this.heliRotor) * 10 * dt;
    this.yawRate += ((-ctl.yaw * 1.4) - this.yawRate) * Math.min(1, dt * 2.5);
    this.h += this.yawRate * dt;
    const fx = Math.sin(this.h), fz = Math.cos(this.h), lx = Math.cos(this.h), lz = -Math.sin(this.h);
    // Geschwindigkeit längs (vf) und quer (vl): Nase runter beschleunigt bis 200 km/h, im Sinkflug bis 220 km/h;
    // Nase hoch bremst (dabei steigt der Hubschrauber leicht), erst im Schwebeflug geht es langsam rückwärts
    let vf = this.vx * fx + this.vz * fz, vl = this.vx * lx + this.vz * lz;
    const p = ctl.pitch * this.heliRotor;
    const sink = clamp((-this.vy - 1) / 4, 0, 1);                  // 0 = Geradeausflug, 1 = deutlicher Sinkflug
    const vMax = HELI_LEVEL + (HELI_DIVE - HELI_LEVEL) * sink;
    if (p > 0.05) {
      const want = vMax * Math.min(1, p);
      if (vf < want) vf = Math.min(want, vf + (8.5 * p * Math.max(0, 1 - (Math.max(0, vf) / vMax) ** 2) + 0.9 + 3 * sink) * dt);
      else vf += (want - vf) * Math.min(1, dt * 0.45);
    } else if (p < -0.05) {
      if (vf > 3) {
        const brake = (5 + 9 * -p) * dt;
        vf = Math.max(0, vf - brake);
        this.vy += -p * clamp(vf / HELI_LEVEL, 0, 1) * 7 * dt;     // Nase hoch: Fahrt wird ein wenig in Höhe umgesetzt
      } else vf += (12 * p - vf) * Math.min(1, dt * 0.8);
    } else {
      vf -= vf * Math.min(1, dt * 0.35);                            // ohne Eingabe langsam ausgleiten
      if (vf > vMax) vf += (vMax - vf) * Math.min(1, dt * 0.45);
    }
    vl += (-ctl.roll * 18 * this.heliRotor - vl) * Math.min(1, dt * 1.0);
    this.vx = fx * vf + lx * vl; this.vz = fz * vf + lz * vl;
    this.x += this.vx * dt; this.z += this.vz * dt; this.y += this.vy * dt;
    const g2 = physics.groundHeight(this.x, this.z);
    if (this.y < g2 + 0.9) { if (this.vy < -7) this.damage((-this.vy - 5) * 80); this.y = g2 + 0.9; this.vy = Math.max(0, this.vy); this.vx *= 0.9; this.vz *= 0.9; }
    // Neigung: vorwärts = Nase runter (bei hoher Fahrt etwas mehr), ziehen = Nase hoch
    const nose = -(ctl.pitch * 0.24 + clamp((this.vx * fx + this.vz * fz) / HELI_LEVEL, -0.3, 1) * 0.07) * this.heliRotor;
    this.pitch += (nose - this.pitch) * Math.min(1, dt * 3);
    this.roll += ((ctl.roll * 0.25) - this.roll) * Math.min(1, dt * 3);
    this.speed = Math.hypot(this.vx, this.vz);
    this.grounded = this.y < g2 + 1.2;
    this.statics(dt);
    if (this.refs.rotor) { this.refs.rotor.rotation.y += dt * 30 * this.heliRotor; }
    if (this.refs.tailRotor) this.refs.tailRotor.rotation.x += dt * 40 * this.heliRotor;
  }

  _updateWreck(dt) {
    this.wreckT += dt;
    const physics = this.game.physics;
    this.vy -= 24 * dt;
    this.y += this.vy * dt;
    const g = physics.groundHeight(this.x, this.z);
    if (this.y < g + 0.3) { this.y = g + 0.3; this.vy = Math.abs(this.vy) > 3 ? -this.vy * 0.25 : 0; this.vx *= Math.exp(-2 * dt); this.vz *= Math.exp(-2 * dt); this.yawRate *= Math.exp(-2 * dt); }
    this.x += this.vx * dt; this.z += this.vz * dt; this.h += this.yawRate * dt;
    if (Math.random() < dt * 6) this.game.effects.smoke(this.x, this.y + 0.8, this.z, 1.2);
    if (Math.random() < dt * 8 && this.wreckT < 40) this.game.effects.fire(this.x + (Math.random() - 0.5) * this.hw, this.y + 0.6, this.z + (Math.random() - 0.5) * this.hl);
    this.speed = 0;
  }

  syncVisual(dt) {
    const g = this.group;
    g.position.set(this.x, this.y + this.suspY * 0.5, this.z);
    // Reihenfolge: Kurs, dann Nicken (x) und Wanken (z) im lokalen System
    g.rotation.set(0, 0, 0);
    g.rotation.order = 'YXZ';
    let roll = this.roll;
    if (this.cls === 'bike') roll = -this.steerAngle * clamp(Math.abs(this.speed) / 12, 0, 1) * 1.2 + this.roll * 0.5;
    g.rotation.y = this.h;
    g.rotation.x = -this.pitch + (this.cls === 'car' ? this.suspY * 0.2 : 0);
    g.rotation.z = roll;
    // Räder: Die Felgen drehen sich mit. Pro Bild höchstens knapp eine halbe Speichenteilung weiter, sonst scheint
    // das Rad bei hohem Tempo stillzustehen oder rückwärts zu laufen (Stroboskop-Effekt)
    const sv = this.steerVisual ?? this.steerAngle;
    const cap = (0.42 * Math.PI * 2) / (this.refs.wheelSym || 5);
    for (const w of this.refs.wheels) {
      w.pivot.rotation.y = w.steer ? (this.T.rearSteer ? -sv : sv) : 0;
      const d = w.spin - (w.last ?? w.spin);
      w.last = w.spin;
      w.vis = ((w.vis ?? 0) + Math.max(-cap, Math.min(cap, d))) % (Math.PI * 2);
      w.mesh.rotation.x = w.vis;
    }
    // Gelenkbus: Der Faltenbalg (am vorderen Teil) verbindet genau dessen Ende mit dem Anfang dieses Wagenteils – samt
    // Knick, Nicken und Kippen. Ein angehängter Teil außerhalb der Verwaltung (Mitspieler) läuft hier mit.
    g.updateMatrix();
    if (this.tractor?.bellows) {
      const T = this.tractor;
      T.group.updateMatrix();
      _bm.copy(T.group.matrix).invert().multiply(g.matrix);
      T.bellows.update(_bm);
    }
    if (this.trailer && !this.trailer.managed) { this.trailer._trail(dt); this.trailer.syncVisual(dt); }
    // Lichter
    const night = this.game.atm ? this.game.atm.night : 0;
    const lightsOn = this.engineOn && (night > 0.25 || this.lightsOn) || (this.lightsOn);
    const hv = lightsOn ? 2.6 : 0.35;
    // Scheinwerfer: Basismaterial geteilt → nur Spieler/Nahe steuern über game.headMat
    const braking = this.ctl.brake > 0.1 || (this.ctl.throttle < -0.1 && this.speed > 0.5);
    this.refs.headMat.color.setRGB(hv, hv * 0.96, hv * 0.85);
    this.refs.tailMat.color.setRGB(braking ? 3.5 : lightsOn ? 1.4 : 0.35, braking ? 0.6 : 0.4, braking ? 0.6 : 0.4);
    if (this.refs.siren) {
      const on = this.sirenOn && !this.exploded;
      const ph = Math.floor((this.game.time * 5) % 2);
      this.refs.siren.red.color.setRGB(on && ph === 0 ? 3.5 : 0.25, 0.0, 0.0);
      this.refs.siren.blue.color.setRGB(0.0, on && ph === 1 ? 1.2 : 0.0, on && ph === 1 ? 3.5 : 0.25);
    }
    void hv; void dt;
  }

  setHeadlights(on) { this.lightsOn = on; }

  dispose() {
    this.alive = false;
    if (this.trailer) this.trailer.dispose();
    this.game.scene.remove(this.group);
    this.group.traverse((m) => { if (m.isMesh && m.material && m.material === this.refs.tailMat) m.material.dispose(); });
  }
}

// ---------- Verwaltung ----------
const body = (v) => v.main;                       // Mittel-/Hinterwagen → Vorderwagen (der fahrende Teil des Gelenkbusses)
const railOf = (v) => body(v).rail;
export class VehicleManager {
  constructor(game) {
    this.game = game;
    this.list = [];
    this._pairs = [];
  }

  spawn(typeKey, x, z, heading, opts = {}) {
    if (VEHICLE_TYPES[typeKey].cls === 'boat') {
      // an einem Steg liegt das Boot im Wasser hinter der Spitze, nicht auf den Planken
      const taken = (bx, bz) => this.list.some((v) => v.alive && Math.hypot(v.x - bx, v.z - bz) < 4);
      const berth = pierBerth(this.game.ctx, x, z, vehicleDims(typeKey).hl, taken);
      if (berth) ({ x, z, h: heading } = berth);
    }
    const v = new Vehicle(this.game, typeKey, x, z, heading, opts);
    this.list.push(v);
    for (const t of v.sections) { t.managed = true; this.list.push(t); }   // angehängte Teile nach dem Vorderwagen rechnen (in Reihenfolge)
    return v;
  }

  remove(v) {
    if (v.tractor && v.tractor.alive) return;            // Hinterwagen verschwindet nur mit dem Vorderwagen
    const i = this.list.indexOf(v);
    if (i >= 0) this.list.splice(i, 1);
    for (const t of v.sections) { const k = this.list.indexOf(t); if (k >= 0) this.list.splice(k, 1); }
    v.dispose();
  }

  nearest(x, z, maxD, filter = null) {
    let best = null, bd = maxD;
    for (const v of this.list) {
      if (filter && !filter(v)) continue;
      const d = Math.hypot(v.x - x, v.z - z) - Math.max(v.hw, v.hl) * 0.6;
      if (d < bd) { bd = d; best = v; }
    }
    return best;
  }

  update(dt) {
    const list = this.list;
    for (let i = 0; i < list.length; i++) list[i].update(dt);
    // Fahrzeug-Fahrzeug-Kollisionen (Spieler-/Polizei-/Parkfahrzeuge; Verkehr untereinander nicht)
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.cls === 'plane' && a.y > a.game.physics.groundHeight(a.x, a.z) + 3) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (Math.abs(a.x - b.x) > 14 || Math.abs(a.z - b.z) > 14) continue;
        if (a.cls === 'heli' || b.cls === 'heli' || a.exploded && b.exploded) continue;
        if (a.main === b.main && (a.tractor || b.tractor)) continue;   // Teile desselben Gelenkbusses
        if ((a.cls === 'boat') !== (b.cls === 'boat')) continue;
        if (a.cls === 'plane' && b.cls !== 'plane' && a.y > b.y + 5) continue;
        const aMoving = a.driver || a.ai?.moving || Math.abs(a.speed) > 2, bMoving = b.driver || b.ai?.moving || Math.abs(b.speed) > 2;
        if (!aMoving && !bMoving) { this._separate(a, b, true); continue; }
        // Geführte Fahrzeuge untereinander: nie durcheinander hindurch (siehe _railContact)
        if (railOf(a) && railOf(b)) { this._railContact(a, b); continue; }
        this._collide(a, b);
      }
    }
  }

  _separate(a, b) { this._collide(a, b, true); }

  // Zwei geführte Fahrzeuge berühren sich: Mit Schwung (z. B. Querverkehr in der Kreuzung) gibt es einen echten Unfall –
  // beide verlassen die Spur, die Fahrphysik übernimmt (Schaden, Abprall, Dreher). Langsam (Auffahren, Einfädeln) hält
  // das Fahrzeug an, das auf das andere zufährt, statt hindurchzufahren.
  _railContact(a, b) {
    const hit = this._overlap(a, b);
    if (!hit) return;
    const vn = (a.vx - b.vx) * hit.nx + (a.vz - b.vz) * hit.nz;   // < 0: aufeinander zu
    if (vn < -3.5 && (body(a).ai?.aggro || body(b).ai?.aggro)) {   // nur Rüpel-Rennfahrer bauen Unfälle im Verkehr
      body(a).rail = body(b).rail = null;
      this._collide(a, b);
      return;
    }
    for (const [c, o] of [[a, b], [b, a]]) {
      if (c.tractor) continue;                          // ein Hinterwagen hält nicht selbst an, das macht sein Vorderwagen
      const r = c.rail;
      const toward = Math.sin(c.h) * (o.x - c.x) + Math.cos(c.h) * (o.z - c.z);
      if ((r.speed > 0 && toward > 0) || (r.speed < 0 && toward < 0)) { r.speed = 0; c.speed = 0; c.vx = c.vz = 0; }
    }
  }

  // Überlappung zweier Fahrzeug-Rechtecke (SAT): { best, nx, nz } mit Normale von b nach a, sonst null
  _overlap(a, b) {
    const ax = Math.sin(a.h), az = Math.cos(a.h), alx = Math.cos(a.h), alz = -Math.sin(a.h);
    const bx = Math.sin(b.h), bz = Math.cos(b.h), blx = Math.cos(b.h), blz = -Math.sin(b.h);
    const dx = a.x - b.x, dz = a.z - b.z;
    let best = 1e9, nx = 0, nz = 0;
    for (const [px, pz] of [[ax, az], [alx, alz], [bx, bz], [blx, blz]]) {
      const rA = a.hl * Math.abs(px * ax + pz * az) + a.hw * Math.abs(px * alx + pz * alz);
      const rB = b.hl * Math.abs(px * bx + pz * bz) + b.hw * Math.abs(px * blx + pz * blz);
      const dist = dx * px + dz * pz;
      const ov = rA + rB - Math.abs(dist);
      if (ov <= 0) return null;
      if (ov < best) { best = ov; const s = dist >= 0 ? 1 : -1; nx = px * s; nz = pz * s; }
    }
    if (Math.abs(a.y - b.y) > 2.5 && a.cls !== 'boat') return null;
    return { best, nx, nz };
  }

  _collide(a, b, soft = false) {
    // SAT zweier Rechtecke
    const ax = Math.sin(a.h), az = Math.cos(a.h), alx = Math.cos(a.h), alz = -Math.sin(a.h);
    const bx = Math.sin(b.h), bz = Math.cos(b.h), blx = Math.cos(b.h), blz = -Math.sin(b.h);
    const dx = a.x - b.x, dz = a.z - b.z;
    const axes = [[ax, az], [alx, alz], [bx, bz], [blx, blz]];
    let best = 1e9, nx = 0, nz = 0;
    for (const [px, pz] of axes) {
      const rA = a.hl * Math.abs(px * ax + pz * az) + a.hw * Math.abs(px * alx + pz * alz);
      const rB = b.hl * Math.abs(px * bx + pz * bz) + b.hw * Math.abs(px * blx + pz * blz);
      const dist = dx * px + dz * pz;
      const ov = rA + rB - Math.abs(dist);
      if (ov <= 0) return;
      if (ov < best) { best = ov; const s = dist >= 0 ? 1 : -1; nx = px * s; nz = pz * s; }
    }
    if (Math.abs(a.y - b.y) > 2.5 && a.cls !== 'boat') return;
    // Hinterwagen eines Gelenkbusses: Stoß, Schub und Schaden gehen an den ganzen Bus (Vorderwagen); getroffen wird
    // aber der Hinterwagen selbst (Lage und Geschwindigkeit des Kontakts)
    const A = body(a), B = body(b);
    const ma = A.T.mass, mb = B.T.mass;
    const wa = A.owner === 'parked' && !A.driver ? 0.15 : 1, wb = B.owner === 'parked' && !B.driver ? 0.15 : 1;
    const ia = (1 / ma) * wa, ib = (1 / mb) * wb;
    const tot = ia + ib;
    const push = Math.min(best, 1.5) * (soft ? 0.3 : 0.6);
    A.x += nx * push * (ia / tot); A.z += nz * push * (ia / tot);
    B.x -= nx * push * (ib / tot); B.z -= nz * push * (ib / tot);
    if (a !== A) { a.x += nx * push * (ia / tot); a.z += nz * push * (ia / tot); }
    if (b !== B) { b.x -= nx * push * (ib / tot); b.z -= nz * push * (ib / tot); }
    const rvx = a.vx - b.vx, rvz = a.vz - b.vz;
    const vn = rvx * nx + rvz * nz;
    if (vn < 0) {
      // Gerammt: ein geführtes Fahrzeug gerät aus der Spur (beim Spieler genügt ein leichter Stoß)
      // (ohne Spieler erst ab 7 m/s – sonst stößt ein rollendes Wrack Kettenunfälle im ganzen Verkehr an)
      if (-vn > (A.driver?.isPlayer || B.driver?.isPlayer ? 1.2 : 7)) A.rail = B.rail = null;
      const e = 0.2;
      const j = -(1 + e) * vn / tot;
      A.vx += j * ia * nx; A.vz += j * ia * nz;
      B.vx -= j * ib * nx; B.vz -= j * ib * nz;
      const hx = (a.x + b.x) / 2, hy = Math.min(a.y, b.y) + 0.6, hz = (a.z + b.z) / 2;   // Kontaktstelle
      a = A; b = B;
      const imp = -vn;
      if (imp > 3 && !soft) {
        const dmgA = Math.pow(imp - 2, 1.3) * 20 * (mb / (ma + mb)) * 2, dmgB = Math.pow(imp - 2, 1.3) * 20 * (ma / (ma + mb)) * 2;
        // Gedeckelt: ein einzelner Crash zerstört einen gesunden Wagen nicht sofort (Spieler kann noch aussteigen)
        a.damage(a.hp > a.maxHp * 0.3 ? Math.min(dmgA, a.maxHp * 0.74) : dmgA, b.driver || b);
        b.damage(b.hp > b.maxHp * 0.3 ? Math.min(dmgB, b.maxHp * 0.74) : dmgB, a.driver || a);
        a.yawRate += clamp((Math.random() - 0.5) * imp * 0.12, -1.5, 1.5); b.yawRate += clamp((Math.random() - 0.5) * imp * 0.12, -1.5, 1.5);
        a.game.onVehicleCrash(a, imp, b);
        a.game.crashHurt(b, imp); a.game.effects.sparks(hx, hy, hz, 6);
      }
    }
  }

  dispose() { for (const v of [...this.list]) this.remove(v); }
}
