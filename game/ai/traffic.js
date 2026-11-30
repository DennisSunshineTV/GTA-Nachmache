// Straßenverkehr: Fahrzeuge folgen Fahrspuren, halten Abstand, bremsen für Hindernisse; geparkte Autos.
import { Character } from '../entities/character.js';
import { Router, laneTarget } from './router.js';
import { newRail, laneOffset, plan, poseAhead, curveLimit, attachRail } from './rail.js';

function pathsTouch(p, q, d) {
  const d2 = d * d;
  for (let i = 0; i < p.length; i += 2) for (let j = 0; j < q.length; j += 2) { const dx = p[i][0] - q[j][0], dz = p[i][1] - q[j][1]; if (dx * dx + dz * dz < d2) return true; }
  return false;
}

const URBAN = new Set(['street', 'avenue', 'promenade', 'alley', 'quay']);
const pickW = (rnd, table) => { let t = 0; for (const [, w] of table) t += w; let r = rnd() * t; for (const [k, w] of table) { r -= w; if (r <= 0) return k; } return table[0][0]; };

const TABLES = {
  highway: [['compact', 0.16], ['sports', 0.12], ['luxury', 0.1], ['suv', 0.14], ['van', 0.12], ['truck', 0.14], ['coupe', 0.08], ['pickup', 0.08], ['taxi', 0.03], ['bus', 0.03]],
  urban: [['compact', 0.22], ['taxi', 0.12], ['suv', 0.1], ['luxury', 0.08], ['sports', 0.07], ['coupe', 0.08], ['van', 0.07], ['econelo', 0.05], ['moto', 0.1], ['pickup', 0.04], ['bus', 0.06], ['artbus', 0.04], ['dartbus', 0.015], ['truck', 0.04]],
  avenue: [['compact', 0.18], ['taxi', 0.14], ['suv', 0.1], ['luxury', 0.1], ['sports', 0.08], ['coupe', 0.07], ['van', 0.08], ['econelo', 0.03], ['moto', 0.08], ['bus', 0.08], ['artbus', 0.07], ['dartbus', 0.04], ['truck', 0.05]],
  rural: [['compact', 0.2], ['suv', 0.16], ['pickup', 0.14], ['truck', 0.08], ['moto', 0.1], ['van', 0.1], ['tractor', 0.1], ['coupe', 0.06], ['sports', 0.06]],
  scenic: [['sports', 0.2], ['moto', 0.2], ['luxury', 0.12], ['coupe', 0.1], ['suv', 0.14], ['compact', 0.14], ['pickup', 0.06], ['bus', 0.04]],
};
const LOT_TYPES = [['compact', 0.3], ['suv', 0.18], ['sports', 0.07], ['luxury', 0.09], ['coupe', 0.1], ['van', 0.08], ['pickup', 0.07], ['taxi', 0.03], ['econelo', 0.08]];
const PARK_TYPES = [['compact', 0.3], ['suv', 0.16], ['sports', 0.1], ['luxury', 0.1], ['coupe', 0.1], ['van', 0.07], ['econelo', 0.05], ['pickup', 0.05], ['taxi', 0.05], ['moto', 0.04]];

export class TrafficManager {
  constructor(game) {
    this.game = game;
    this.router = new Router(game.ctx.net);
    this.cars = [];
    this.parked = [];
    this.target = game.quality.traffic;
    this.targetParked = game.quality.parked;
    this.spawnT = 0;
    this.parkT = 0;
    this._tmp = {};
    this._tmp2 = {};
    this.rnd = Math.random;
    this.lotCars = []; this.lotT = 0;
  }

  roadKindGroup(r) { return r.kind === 'highway' ? 'highway' : r.kind === 'avenue' ? 'avenue' : URBAN.has(r.kind) ? 'urban' : r.kind === 'scenic' ? 'scenic' : 'rural'; }

  trafficable(r) { return !r.noTraffic && r.kind !== 'track' && r.kind !== 'quay'; }

  // Zufälligen Verkehrspunkt in der Nähe des Spielers suchen
  _findSpot(px, pz, rMin, rMax) {
    const net = this.game.ctx.net;
    for (let k = 0; k < 14; k++) {
      const a = Math.random() * Math.PI * 2, d = rMin + Math.random() * (rMax - rMin);
      const x = px + Math.cos(a) * d, z = pz + Math.sin(a) * d;
      const nr = net.nearest(x, z, 70, (r) => this.trafficable(r));
      if (!nr) continue;
      const dist = Math.hypot(nr.x - px, nr.z - pz);
      if (dist < rMin * 0.9 || dist > rMax * 1.1) continue;
      return nr;
    }
    return null;
  }

  spawnCar(px, pz, rMin = 120, rMax = 270) {
    const g = this.game;
    const nr = this._findSpot(px, pz, rMin, rMax);
    if (!nr) return null;
    const r = nr.road;
    const grp = this.roadKindGroup(r);
    const fwd = r.oneway ? true : Math.random() < 0.5;   // Einbahn (Kreisverkehr) nur vorwärts
    const s = fwd ? r.cum[nr.i] + (r.cum[nr.i + 1] - r.cum[nr.i]) * nr.t : r.len - (r.cum[nr.i] + (r.cum[nr.i + 1] - r.cum[nr.i]) * nr.t);
    const lanes = laneOffset(r);
    const t = laneTarget(g.ctx.net, r, fwd, s, lanes, {});
    // Platz prüfen
    for (const v of g.vehicles.list) if (Math.hypot(v.x - t.px, v.z - t.pz) < 14) return null;
    if (g.player && Math.hypot(t.px - g.player.x, t.pz - g.player.z) < rMin * 0.8) return null;
    let type = pickW(Math.random, TABLES[grp]);
    // Gelenkbus: auch hinter dem Vorderwagen (Hinterwagen) muss Platz sein, sonst ein normaler Bus
    if (type === 'artbus' || type === 'dartbus') {
      const back = type === 'dartbus' ? [11, 19] : [11], tl = Math.hypot(t.tx, t.tz) || 1;
      const free = back.every((b) => { const bx = t.px - (t.tx / tl) * b, bz = t.pz - (t.tz / tl) * b; return !g.vehicles.list.some((v) => Math.hypot(v.x - bx, v.z - bz) < 12); });
      if (s < 8 + back[back.length - 1] || !free) type = 'bus';
    }
    const night = g.atm.night > 0.5;
    if (grp !== 'highway' && night && Math.random() < 0.3) return null;
    let owner = 'traffic', police = false;
    if ((grp === 'urban' || grp === 'avenue') && Math.random() < 0.06 && g.police) { type = 'police'; owner = 'police'; police = true; }
    const v = g.vehicles.spawn(type, t.px, t.pz, Math.atan2(t.tx, t.tz), { owner, paint: Math.floor(Math.random() * 12) });
    const drv = new Character(g, 'ped', v.x, v.z, { noHuman: true, outfit: police ? 'cop' : 'local' });
    drv.noHuman = true; drv.state = 'vehicle'; drv.vehicle = v; drv.seat = 0; drv.isDriver = true;
    v.driver = drv; v.engineOn = true;
    g.addCharacter(drv);
    // nie schneller als das Fahrzeug kann (Econelo: 45 km/h)
    const limit = Math.min(v.T.maxSpeed * 0.95, r.speed * (0.8 + Math.random() * 0.25) * (type === 'bus' || type === 'artbus' || type === 'dartbus' || type === 'truck' ? 0.85 : type === 'sports' ? 1.1 : 1));
    v.ai = { kind: 'traffic', limit, panic: 0, moving: true, blocked: 0, ghost: 0, pass: 0, loose: 0, group: grp, police, jwait: 0,
      aggro: type === 'sports' && Math.random() < 0.5 };   // Rennwagen-Fahrer benehmen sich manchmal daneben (Vorfahrt, Unfälle)
    v.rail = newRail(r, fwd, s, lanes, limit * 0.5);
    if (type === 'bus' || type === 'artbus' || type === 'dartbus') g.buses?.onSpawn(v);           // Linienbus mit Fahrgästen
    v.speed = limit * 0.5; v.vx = Math.sin(v.h) * limit * 0.5; v.vz = Math.cos(v.h) * limit * 0.5;
    this.cars.push(v);
    return v;
  }

  spawnParked(px, pz) {
    const g = this.game, net = g.ctx.net;
    for (let k = 0; k < 10; k++) {
      const a = Math.random() * Math.PI * 2, d = 25 + Math.random() * 140;
      const x = px + Math.cos(a) * d, z = pz + Math.sin(a) * d;
      const nr = net.nearest(x, z, 50, (r) => (r.kind === 'street' || r.kind === 'avenue' || r.kind === 'alley') && r.sw > 0 && r.ring === undefined);
      if (!nr) continue;
      const r = nr.road;
      const s = r.cum[nr.i] + (r.cum[nr.i + 1] - r.cum[nr.i]) * nr.t;
      if (s < 18 || s > r.len - 18) continue;
      const side = Math.random() < 0.5 ? 1 : -1;
      const p = net.pointAt(r, s, {});
      const off = (r.w / 2 - 1.15) * side;
      const px2 = p.x + (-p.dz) * off, pz2 = p.z + p.dx * off;
      if (g.physics.groundHeight(px2, pz2) < 0.2) continue;
      let bad = false;
      for (const v of g.vehicles.list) if (Math.hypot(v.x - px2, v.z - pz2) < 6) { bad = true; break; }
      if (bad) continue;
      const type = pickW(Math.random, PARK_TYPES);
      const hd = Math.atan2(p.dx * side, p.dz * side);
      const v = g.vehicles.spawn(type, px2, pz2, hd, { owner: 'parked', paint: Math.floor(Math.random() * 12) });
      v.locked = Math.random() < 0.0;
      this.parked.push(v);
      return v;
    }
    return null;
  }

  // Fahrzeug gehört nicht mehr dem Verkehr (Spieler übernimmt)
  release(v) {
    let i = this.cars.indexOf(v); if (i >= 0) this.cars.splice(i, 1);
    i = this.parked.indexOf(v); if (i >= 0) this.parked.splice(i, 1);
    v.ai = null; v.rail = null;
  }

  update(dt) {
    const g = this.game, p = g.player;
    const px = p.vehicle ? p.vehicle.x : p.x, pz = p.vehicle ? p.vehicle.z : p.z;
    // Spawnen
    this.spawnT -= dt;
    if (this.spawnT <= 0) {
      this.spawnT = 0.35;
      if (this.cars.length < this.target) this.spawnCar(px, pz);
    }
    this.parkT -= dt;
    if (this.parkT <= 0) {
      this.parkT = 0.6;
      if (this.parked.length < this.targetParked) this.spawnParked(px, pz);
    }
    this._lots(dt, px, pz);
    // KI + Entfernen
    for (let i = this.cars.length - 1; i >= 0; i--) {
      const v = this.cars[i];
      if (!v.alive || !v.ai) { this.cars.splice(i, 1); continue; }
      const d = Math.hypot(v.x - px, v.z - pz);
      // weit weg, ausgebrannt oder nach einem Unfall lange abseits der Straße liegen geblieben
      if (d > 340 || (v.exploded && v.wreckT > 45) || (v.ai.loose > 30 && d > 90) || v.ai.gone) { this._remove(v); this.cars.splice(i, 1); continue; }
      if (v.exploded || v.burning > 0) { v.ai.moving = false; continue; }
      if (!v.driver || !v.driver.alive) { v.ai.moving = false; v.rail = null; v.ctl.throttle = 0; v.ctl.brake = 1; continue; }
      this._drive(v, dt);
    }
    for (let i = this.parked.length - 1; i >= 0; i--) {
      const v = this.parked[i];
      if (!v.alive || v.owner !== 'parked' || v.driver) { this.parked.splice(i, 1); continue; }
      const d = Math.hypot(v.x - px, v.z - pz);
      if (d > 260 || (v.exploded && v.wreckT > 45)) { g.vehicles.remove(v); this.parked.splice(i, 1); }
    }
  }

  // Parkplätze: in der Nähe des Spielers parken Autos in gut der Hälfte der Buchten; weit weg wird geräumt
  _lots(dt, px, pz) {
    this.lotT -= dt;
    if (this.lotT > 0) return;
    this.lotT = 1;
    const g = this.game;
    for (const lot of g.ctx.parkingLots || []) {
      const d = Math.hypot(lot.x - px, lot.z - pz);
      if (!lot.filled && d < 220 && d > 50) {
        lot.filled = true;
        for (const b of lot.bays) {
          if (Math.random() > 0.55) continue;
          if (g.vehicles.list.some((v) => Math.abs(v.x - b.x) < 3 && Math.abs(v.z - b.z) < 3)) continue;
          const v = g.vehicles.spawn(pickW(Math.random, LOT_TYPES), b.x, b.z, b.h + (Math.random() - 0.5) * 0.05, { owner: 'parked', paint: Math.floor(Math.random() * 12) });
          v.lotId = lot.id;
          this.lotCars.push(v);
        }
      } else if (lot.filled && d > 340) {
        lot.filled = false;
        for (let i = this.lotCars.length - 1; i >= 0; i--) {
          const v = this.lotCars[i];
          if (v.lotId !== lot.id) continue;
          this.lotCars.splice(i, 1);
          if (v.owner === 'parked' && !v.driver && v.alive) g.vehicles.remove(v);
        }
      }
    }
  }

  // ---------- Vorfahrt: Reservierung der Fahrwege durch eine Kreuzung ----------
  // Wer in eine Kreuzung (oder einen Kreisverkehr-Knoten) einfährt, meldet seinen Bogen an. Kreuzt oder berührt der eigene
  // Bogen einen angemeldeten, hält das Fahrzeug an der Kreuzungskante, bis der andere durch ist. Hinterherfahren (gleicher
  // Arm) ist immer erlaubt. Nach 12 s Warten fährt man trotzdem (keine ewige Blockade). Rüpel-Rennfahrer ignorieren es oft.
  _yield(v, r, a, limit, dt) {
    const occ = this.occ || (this.occ = new Map()), net = this.game.ctx.net;
    if (a.occ) {
      const o = a.occ, node = net.nodes[o.node];
      const tail = v.sections?.length ? v.sections[v.sections.length - 1] : v;
      // Freigabe: Bogen verlassen und das Heck (auch Anhänger) aus der Kreuzung
      if (!v.rail || (!r.curve && Math.hypot(tail.x - node.x, tail.z - node.z) > o.rad + tail.hl + 1)) { this._release(v); return limit; }
      // Noch vor der Kreuzung stehen geblieben (Schlange vorn): Anmeldung zurückgeben, später neu anfragen
      if (!r.curve && r.next && Math.abs(r.speed) < 0.3) { o.idle = (o.idle || 0) + dt; if (o.idle > 1.5) this._release(v); } else o.idle = 0;
      if (a.occ) return limit;
    }
    const n = r.next;
    if (!n || r.curve || a.panic > 0) { a.jwait = 0; return limit; }
    const dist = r.road.len - n.room - r.s - v.hl - 0.5;          // Front bis zum Beginn des Bogens (Kreuzungskante)
    const stopD = (r.speed * r.speed) / (2 * v.T.brake * 0.55) + 4;
    if (dist > stopD) return limit;
    if (a.redWait) return limit;                                   // Ampel rot: erst die Ampel
    const nodeId = r.fwd ? r.road.b : r.road.a, from = r.road.id * 2 + (r.fwd ? 1 : 0), node = net.nodes[nodeId];
    const map = occ.get(nodeId);
    const pts = n.bend.pts, w = v.hw;
    let conflict = false;
    if (map) for (const [o, c] of map) {
      if (!o.alive || !o.rail || o.ai?.occ !== c) { map.delete(o); continue; }
      if (c.from === from) continue;                               // hinterher (gleicher Arm, gleiche Richtung)
      // nur wer wirklich in der Kreuzung ist oder hineinrollt, zählt (Wartende vor der Kreuzung nicht)
      if (!o.rail.curve && Math.abs(o.rail.speed) < 1) continue;
      if (pathsTouch(pts, c.pts, w + c.w + 0.7)) { conflict = true; break; }
    }
    // Fairness: Wer schon länger wartet und dessen Weg man kreuzt, fährt zuerst (sonst wartet die Nebenstraße ewig)
    const reqs = this.req || (this.req = new Map());
    let rq = reqs.get(nodeId);
    const now = this.game.time;
    if (!conflict && rq) for (const [o, q] of rq) {
      if (o === v) continue;
      if (!o.alive || !o.rail || !o.ai || o.ai.req !== q || now - q.seen > 1) { rq.delete(o); continue; }
      if (q.from === from || q.ts >= (a.req?.ts ?? now)) continue;
      if (pathsTouch(pts, q.pts, w + q.w + 0.7)) { conflict = true; break; }
    }
    // Kreuzung nicht zustellen: hinter dem Bogen muss Platz für das ganze Fahrzeug sein
    const len = v.hl * 2 + (v.sections || []).reduce((t, q) => t + q.hl * 2 + 0.8, 0);
    const ahead = this.blocker(v, Math.max(0, dist) + v.hl + n.bend.total + len + 3, false);
    const exitBlocked = !!(ahead && ahead.gap > dist + 1 && ahead.vehicle && Math.abs(ahead.vehicle.speed) < 1.5);
    const rude = a.aggro && (a.rudeAt === nodeId ? a.rude : (a.rudeAt = nodeId, a.rude = Math.random() < 0.35));
    if (rude || (!exitBlocked && (!conflict || a.jwait > 20))) {
      const c = { node: nodeId, from, pts, w, rad: 0 };
      for (const p of pts) c.rad = Math.max(c.rad, Math.hypot(p[0] - node.x, p[1] - node.z));
      if (!occ.has(nodeId)) occ.set(nodeId, new Map());
      occ.get(nodeId).set(v, c);
      a.occ = c; a.jwait = 0;
      if (a.req) { reqs.get(a.req.node)?.delete(v); a.req = null; }
      return limit;
    }
    if (conflict) {
      a.jwait += dt;
      if (!a.req || a.req.node !== nodeId) {
        if (!rq) reqs.set(nodeId, (rq = new Map()));
        a.req = { node: nodeId, from, pts, w, ts: now, seen: now };
        rq.set(v, a.req);
      }
      a.req.seen = now;
    }
    a.redWait = true;                                               // wer dahinter steht, wartet geduldig (keine Überholmanöver)
    return Math.min(limit, dist < 0.3 ? 0 : Math.sqrt(2 * 3 * (dist - 0.3)));
  }

  _release(v) {
    const o = v.ai?.occ;
    if (!o) return;
    this.occ?.get(o.node)?.delete(v);
    v.ai.occ = null;
  }

  _remove(v) {
    this._release(v);
    if (v.driver && v.driver.noHuman) { this.game.removeCharacter(v.driver); }
    for (const p of [...v.passengers]) if (!p.isPlayer) this.game.removeCharacter(p);   // Fahrgäste (Bus) verschwinden mit
    this.game.vehicles.remove(v);
  }

  _drive(v, dt) {
    const net = this.game.ctx.net, a = v.ai, ctl = v.ctl, r = v.rail;
    if (!r) { this._offRoad(v, dt); return; }
    a.loose = 0;
    a.redWait = false;
    plan(net, r, (rail) => this._chooseNext(rail));
    // Zielgeschwindigkeit
    const long = v.type === 'bus' || v.type === 'artbus' || v.type === 'dartbus' || v.type === 'truck';
    let limit = Math.min(a.limit * (a.panic > 0 ? 1.5 : 1), curveLimit(net, r, v.T.brake) * (long ? 0.8 : 1));
    // Hindernisse entlang der Spur (beim Vorbeifahren zählt das umfahrene Fahrzeug nicht)
    a.ghost = Math.max(0, a.ghost - dt); a.pass = Math.max(0, a.pass - dt);
    // Ampel: bei Rot und Rot-Gelb an der Haltelinie warten, bei Gelb nur, wenn das Anhalten bequem reicht.
    // Polizei mit Blaulicht und flüchtende Fahrer fahren durch.
    const lights = this.game.lights;
    if (!r.curve && lights && !(a.panic > 0)) {
      const ls = lights.stateFor(r.road, r.fwd ? 'b' : 'a');
      if (ls && ls.state !== 'g') {
        const dist = r.road.len - ls.arm.stopFromNode - r.s - v.hl;
        const v0 = Math.max(0, r.speed);
        if (dist > -0.8 && (ls.state !== 'y' || (v0 * v0) / 7 < dist)) { limit = Math.min(limit, dist < 0.4 ? 0 : Math.sqrt(5.2 * dist)); a.redWait = true; }
      }
    }
    if (v.busSeats && this.game.buses) limit = this.game.buses.drive(v, r, limit, dt);   // Linienbus: an Haltestellen halten
    limit = this._yield(v, r, a, limit, dt);                         // Vorfahrt an Kreuzungen und im Kreisverkehr
    const block = this.blocker(v, 7 + Math.max(0, r.speed) * 1.4, a.ghost > 0, a.pass > 0 ? a.passing : null);
    if (block) limit = block.gap < 2 ? 0 : Math.min(limit, (block.gap - 1.5) * 1.1);
    // Gegenseitige Blockade (z. B. Abbieger in der Kreuzung und Wartender an der Einmündung halten sich gegenseitig auf):
    // Nach 1,5 s fährt der, der schon in der Kreuzung ist (sonst die kleinere Nummer) – das andere Fahrzeug steht ja still
    if (block && block.vehicle && block.vehicle.main.rail && Math.abs(r.speed) < 0.5 && Math.abs(block.vehicle.main.speed) < 0.5) {
      const o = block.vehicle.main, ob = o.ai ? this.blocker(o, 7, false) : null;
      if (ob && ob.vehicle && ob.vehicle.main === v) {
        a.mutual = (a.mutual || 0) + dt;
        if (a.mutual > 1.5 && (a.occ || (!o.ai.occ && v.id < o.id))) { a.ghost = 2.5; a.mutual = 0; }
      } else a.mutual = 0;
    } else a.mutual = 0;
    // in der Schlange vor einer roten Ampel: geduldig warten (nicht durchmogeln, nicht verschwinden)
    if (block && block.vehicle && block.vehicle.ai?.redWait) { a.redWait = true; a.blocked = 0; a.waited = 0; }
    // Blockade lösen: unter geführten Fahrzeugen klärt die Nummer die Vorfahrt, an stehenden Hindernissen wird vorbeigefahren
    a.blocked = block && Math.abs(r.speed) < 0.6 && !a.redWait ? a.blocked + dt : Math.max(0, a.blocked - dt * 2);
    if (block && a.blocked > 4) {
      const o = block.vehicle;
      // nie durch das andere Fahrzeug hindurch: einer (kleinere Nummer, sonst nach längerem Warten) setzt zurück und weicht aus
      if (o && o.rail) { if (v.id < o.id || a.blocked > 10) { a.pass = 9; a.passing = o; a.blocked = 0; v.horn = 0.3; } }
      else if (o && a.blocked > 5) { a.pass = 9; a.passing = o; a.ghost = 0; a.blocked = 0; v.horn = 0.3; }
      else if (!o) {
        // Hupen: Passanten gehen aus dem Weg; um alle anderen wird nach längerem Warten herumgefahren
        const c = block.person;
        v.horn = 0.3;
        if (c.kind === 'ped' && c.ai) { this.game.peds.scare(c, v, 3); a.blocked = 2; }
        else if (a.blocked > 9) { a.pass = 9; a.passing = null; a.blocked = 0; }
      }
    }
    // Hoffnungslos festgefahren und weit weg vom Spieler: Das Fahrzeug verschwindet, damit kein Dauerstau bleibt
    a.waited = a.redWait ? 0 : block && Math.abs(r.speed) < 0.6 ? (a.waited || 0) + dt : Math.abs(r.speed) > 2 ? 0 : a.waited || 0;
    if (a.waited > 30 && Math.hypot(v.x - this.game.player.x, v.z - this.game.player.z) > 70) a.gone = true;
    a.panic = Math.max(0, a.panic - dt);
    r.offTarget = a.panic > 0 ? r.lane * 0.4 : r.lane;
    r.want = Math.max(0, limit);
    if (a.pass > 7) r.want = -2.2;                                   // erst ein Stück zurücksetzen …
    else if (a.pass > 0) { r.offTarget = r.lane > 0 ? -r.lane : -2.5; r.want = Math.min(r.want, 5); }   // … dann ausscheren
    // Pedale nur für Bremslichter und Geräusch
    ctl.throttle = r.want > r.speed + 0.3 ? 0.6 : 0;
    ctl.brake = r.speed > r.want + 1 || Math.abs(r.want) < 0.1 ? 0.7 : 0;
    ctl.steer = 0; ctl.handbrake = false;
    v.sirenOn = a.police && a.panic > 0;
  }

  // Nach einem Stoß: ausrollen lassen, dann zurück auf die Straße – wer weit abseits gelandet ist, bleibt dort stehen
  _offRoad(v, dt) {
    const a = v.ai, ctl = v.ctl;
    ctl.throttle = 0; ctl.steer = 0; ctl.brake = 0.7; ctl.handbrake = false;
    a.loose += dt;
    if (a.loose > 2.5 && Math.abs(v.speed) < 1 && v.grounded && attachRail(this.game.ctx.net, v, 14, (r) => this.trafficable(r))) a.panic = 4;
  }

  // Erstes Hindernis auf den nächsten Metern der Spur: { gap, vehicle } bzw. { gap, vehicle: null, person } oder null
  blocker(v, reach, ignoreGuided = false, skip = null) {
    const g = this.game, net = g.ctx.net, D = reach + v.hl;
    const near = (o) => Math.abs(o.x - v.x) < D + 10 && Math.abs(o.z - v.z) < D + 10 && Math.abs(o.y - v.y) < 3;
    const cars = g.vehicles.list.filter((o) => o !== v && o.main !== v && o !== skip && !(skip && o.main === skip) && o.alive && !(ignoreGuided && o.main.rail) && near(o));
    const people = g.allCharacters().filter((c) => c.alive && c.state !== 'vehicle' && near(c));
    if (!cars.length && !people.length) return null;
    for (let d = v.hl + 0.6; d <= D; d += 1.6) {
      const p = poseAhead(net, v.rail, d);
      for (const o of cars) {
        const dx = p.x - o.x, dz = p.z - o.z, s = Math.sin(o.h), c = Math.cos(o.h);
        if (Math.abs(dx * c - dz * s) < o.hw + v.hw * 0.75 && Math.abs(dx * s + dz * c) < o.hl + 0.6) return { gap: d - v.hl, vehicle: o.main };   // Hinterwagen zählt als sein Bus (Ampel-Schlange, Vorfahrt)
      }
      for (const c of people) if (Math.hypot(p.x - c.x, p.z - c.z) < v.hw + 0.7) return { gap: d - v.hl, vehicle: null, person: c };
    }
    return null;
  }

  _chooseNext(rail) {
    const road = rail.road;
    const node = rail.fwd ? road.b : road.a;
    const last = road.pts[rail.fwd ? road.pts.length - 1 : 0], prev = road.pts[rail.fwd ? road.pts.length - 2 : 1];
    const dx = last[0] - prev[0], dz = last[1] - prev[1], l = Math.hypot(dx, dz) || 1;
    const e = this.router.pickNext(node, road, { x: dx / l, z: dz / l });
    return e ? { road: e.road, fwd: e.fwd } : null;
  }

  // Auf Gefahr reagieren (Beschuss, Rammen): Fahrer flieht / hupt
  panic(v, secs = 8) { if (v.ai) v.ai.panic = Math.max(v.ai.panic, secs); }
}
