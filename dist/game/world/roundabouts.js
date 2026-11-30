// Kreisverkehre an großen Kreuzungen (reine Weltdaten, ohne Three.js). Der Kreuzungsknoten wird durch einen Ring aus
// Einbahn-Bögen ersetzt: Jeder Arm endet an einem eigenen Ringknoten, zwischen zwei Armen liegt ein Bogen, befahren
// gegen den Uhrzeigersinn (Rechtsverkehr – die Mittelinsel liegt links). Der Ring ist zweispurig (gestrichelte
// Trennlinie), der Verkehr fährt außen; in der Mitte liegt eine Grünfläche mit Palmen. Läuft nach splitCrossings und
// vor finalize; die Höhen gleicht roadnet.js an (alle Ringknoten gleich hoch, Mittelinsel als Plateau).
import { LU } from './landuse.js';
import { SpatialHash } from '../util.js';

const MAJOR = new Set(['avenue', 'main', 'rural', 'highway']);
const OK_KINDS = new Set(['avenue', 'main', 'rural', 'highway', 'street', 'scenic']);
const RING_W = 9;              // Fahrbahnbreite des Rings (zwei Spuren)
const ISLAND = 8;              // Radius der Mittelinsel (bis zur Fahrbahnkante bzw. zum inneren Gehweg)
const SPACING = 320;           // Mindestabstand zweier Kreisverkehre
const MAX_R = 24;

// Arme eines Knotens nur aus der Lage (vor den Höhenprofilen): Richtung vom Knoten weg
function armsAt(net, node) {
  const arms = [];
  for (const id of node.roads) {
    const r = net.roads[id];
    if (r.a === r.b) return null;
    const n = r.pts.length, atA = r.a === node.id;
    const p0 = atA ? r.pts[0] : r.pts[n - 1], p1 = atA ? r.pts[1] : r.pts[n - 2];
    const dx = p1[0] - p0[0], dz = p1[1] - p0[1], l = Math.hypot(dx, dz) || 1;
    let len = 0;
    for (let i = 1; i < n; i++) len += Math.hypot(r.pts[i][0] - r.pts[i - 1][0], r.pts[i][1] - r.pts[i - 1][1]);
    arms.push({ r, atA, u: [dx / l, dz / l], th: Math.atan2(dz, dx), len });
  }
  return arms;
}

// Erster Punkt auf der Straße (vom Knotenende aus), der R vom Mittelpunkt entfernt ist: { i (Index dahinter), x, z }
function cutAt(arm, cx, cz, R) {
  const P = arm.atA ? arm.r.pts : [...arm.r.pts].reverse();
  for (let i = 1; i < P.length; i++) {
    const d0 = Math.hypot(P[i - 1][0] - cx, P[i - 1][1] - cz), d1 = Math.hypot(P[i][0] - cx, P[i][1] - cz);
    if (d0 < R && d1 >= R) {
      const t = (R - d0) / (d1 - d0 || 1);
      return { i, x: P[i - 1][0] + (P[i][0] - P[i - 1][0]) * t, z: P[i - 1][1] + (P[i][1] - P[i - 1][1]) * t, P };
    }
  }
  return null;
}

export function buildRoundabouts(ctx) {
  const net = ctx.net, rng = ctx.rng || { next: Math.random };
  net.rings = net.rings || [];
  // Segment-Index (der des Straßennetzes entsteht erst in finalize)
  const segs = new SpatialHash(48);
  for (const r of net.roads) for (let i = 0; i < r.pts.length - 1; i++) {
    const a = r.pts[i], b = r.pts[i + 1];
    segs.insert({ r, i }, Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]));
  }
  const nearestRaw = (x, z, maxd) => {
    let best = null;
    segs.query(x - maxd, z - maxd, x + maxd, z + maxd, ({ r, i }) => {
      const a = r.pts[i], b = r.pts[i + 1];
      if (!a || !b) return;
      const ex = b[0] - a[0], ez = b[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * ex + (z - a[1]) * ez) / (ex * ex + ez * ez || 1)));
      const d = Math.hypot(x - a[0] - ex * t, z - a[1] - ez * t);
      if (d < maxd && (!best || d < best.d)) best = { road: r, d };
    });
    return best;
  };
  // Knoten, die anderswo gebraucht werden (Ortseinfahrten, Autobahnanschlüsse), bleiben Kreuzungen
  const keep = new Set();
  for (const s of ctx.settlements || []) for (const g of s.gates || []) keep.add(g);
  for (const l of ctx.highwayLinks || []) { keep.add(l.a); keep.add(l.b); }
  const cands = [];
  for (const node of net.nodes) {
    if (node.roads.length < 3 || node.roads.length > 5 || keep.has(node.id)) continue;
    const arms = armsAt(net, node);
    if (!arms || arms.some((a) => !OK_KINDS.has(a.r.kind) || a.r.noTraffic || a.r.hidden || a.r.oneway || a.r.flat)) continue;
    const major = arms.filter((a) => MAJOR.has(a.r.kind)).length;
    if (major < 2 || (arms.length === 3 && major < 3)) continue;
    // Platz: kleinster Winkel zwischen zwei Armen bestimmt den Radius (der Ringbogen dazwischen braucht Länge)
    arms.sort((p, q) => p.th - q.th);
    let R = Math.max(...arms.map((a) => a.r.w / 2)) + 4.5 + ISLAND;
    for (let k = 0; k < arms.length; k++) {
      const A = arms[k], B = arms[(k + 1) % arms.length];
      const gap = ((B.th - A.th) + Math.PI * 2) % (Math.PI * 2) || Math.PI * 2;
      const need = A.r.w / 2 + Math.max(0, A.r.sw) + B.r.w / 2 + Math.max(0, B.r.sw) + 10;
      R = Math.max(R, need / gap);
    }
    const urban = arms.some((a) => a.r.sw > 0);
    if (urban) R += 3;
    if (R > MAX_R) continue;
    if (arms.some((a) => a.len < R + 30)) continue;
    const score = major * 20 + arms.length * 6 + arms.reduce((s, a) => s + a.r.w, 0);
    cands.push({ node, arms, R, urban, score });
  }
  cands.sort((a, b) => b.score - a.score);
  const placed = [];
  let made = 0;
  for (const c of cands) {
    const { node, arms, R, urban } = c;
    const cx = node.x, cz = node.z;
    if (placed.some((p) => Math.hypot(p[0] - cx, p[1] - cz) < SPACING)) continue;
    // Keine fremde Straße und kein anderer Knoten im Ring
    const outer = R + RING_W / 2 + (urban ? 3 : 0) + 2;
    let blocked = false;
    net.nodeHash.query(cx - outer, cz - outer, cx + outer, cz + outer, (n) => { if (n !== node && n.roads.length && Math.hypot(n.x - cx, n.z - cz) < outer) blocked = true; });
    if (blocked) continue;
    const mine = new Set(arms.map((a) => a.r));
    for (let k = 0; k < 24 && !blocked; k++) {
      const t = (k / 24) * Math.PI * 2;
      for (const rr of [R - RING_W / 2, R + RING_W / 2]) {
        const q = nearestRaw(cx + Math.cos(t) * rr, cz + Math.sin(t) * rr, 12);
        if (q && !mine.has(q.road) && q.d < q.road.w / 2 + 2) { blocked = true; break; }
      }
    }
    if (blocked) continue;
    const cuts = arms.map((a) => cutAt(a, cx, cz, R));
    if (cuts.some((q) => !q)) continue;
    // Arme kürzen: das Ende am alten Knoten wandert auf den Ring (eigener Ringknoten)
    const ringNodes = [];
    arms.forEach((a, k) => {
      const q = cuts[k], r = a.r;
      const id = net.addNode(q.x, q.z, 0.05);
      const rest = [[q.x, q.z], ...q.P.slice(q.i)];
      r.pts = a.atA ? rest : rest.reverse();
      if (a.atA) r.a = id; else r.b = id;
      net.nodes[id].roads.push(r.id);
      ringNodes.push({ id, th: Math.atan2(q.z - cz, q.x - cx) });
    });
    node.roads = [];
    // Ringbögen: von jedem Ringknoten zum nächsten mit kleinerem Winkel (gegen den Uhrzeigersinn auf der Karte)
    ringNodes.sort((p, q) => p.th - q.th);
    const m = ringNodes.length, ringRoads = [];
    const kind = urban ? 'street' : 'main';
    const name = arms.find((a) => a.r.name)?.r.name;
    for (let k = 0; k < m; k++) {
      const A = ringNodes[k], B = ringNodes[(k - 1 + m) % m];
      let t1 = B.th;
      while (t1 >= A.th) t1 -= Math.PI * 2;
      const steps = Math.max(4, Math.ceil(((A.th - t1) * R) / 2.5));
      const pts = [];
      for (let s = 0; s <= steps; s++) { const t = A.th + (t1 - A.th) * (s / steps); pts.push([cx + Math.cos(t) * R, cz + Math.sin(t) * R]); }
      const road = net.addRoad(kind, pts, A.id, B.id, { w: RING_W, sw: urban ? 3 : 0, urban, oneway: true, step: 2.5, name: name ? `Rotonda ${name.replace(/^(Carrer|Avinguda|Passeig|Carretera) (de |del |d')?/, '')}` : 'Rotonda' });
      if (road) { road.ring = net.rings.length; ringRoads.push(road); }
    }
    // Mittelinsel: Grünfläche mit Palmen
    const ri = R - RING_W / 2 - (urban ? 3 : 0);
    const circle = [];
    for (let k = 0; k < 28; k++) { const t = (k / 28) * Math.PI * 2; circle.push([cx + Math.cos(t) * ri, cz + Math.sin(t) * ri]); }
    ctx.landuse?.fillPoly(circle, LU.GARDEN);
    if (ctx.props) {
      ctx.props.push({ t: 'palm', x: cx, z: cz, r: rng.next() * 6.28, s: 1.15, v: 0 });
      for (let k = 0; k < 3; k++) {
        const t = (k / 3) * Math.PI * 2 + 0.4, d = Math.min(3.2, ri * 0.45);
        ctx.props.push({ t: 'palm', x: cx + Math.cos(t) * d, z: cz + Math.sin(t) * d, r: rng.next() * 6.28, s: 0.85 + rng.next() * 0.25, v: k % 2 });
      }
    }
    net.rings.push({ x: cx, z: cz, R, island: ri, nodes: ringNodes.map((q) => q.id), roads: ringRoads, urban });
    placed.push([cx, cz]);
    made++;
  }
  return made;
}
