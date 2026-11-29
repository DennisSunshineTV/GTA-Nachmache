// Straßen, die sich kreuzen, ohne einen gemeinsamen Knoten zu haben, liefen bisher einfach übereinander: Jede Straße
// zog ihren Gehweg quer über die Fahrbahn der anderen. Hier werden beide Straßen am Schnittpunkt geteilt und an einen
// gemeinsamen Knoten gehängt – daraus baut junction.js eine echte Kreuzung (Fläche, Bordstein- und Gehweg-Ecken).
// Läuft nach dem Straßenbau und closeDeadEnds, vor RoadNet.finalize (die Höhenprofile entstehen erst dort).
const SKIP = new Set(['runway', 'taxiway', 'deck']);
const SNAP = 6;         // liegt der Schnittpunkt so nah an einem Straßenende, wird dieser Knoten benutzt
const MIN_PIECE = 3;    // kürzere Reststücke entstehen nicht (dann ebenfalls auf den Endknoten)
const CELL = 40;

function crossing(p, q, a, b) {
  const rx = q[0] - p[0], rz = q[1] - p[1], sx = b[0] - a[0], sz = b[1] - a[1];
  const den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((a[0] - p[0]) * sz - (a[1] - p[1]) * sx) / den, u = ((a[0] - p[0]) * rz - (a[1] - p[1]) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { x: p[0] + rx * t, z: p[1] + rz * t, t, u } : null;
}

// Bogenlänge vom Anfang der Polylinie bis zum Punkt auf Segment i mit Anteil t
function arcAt(pts, i, t) {
  let s = 0;
  for (let k = 0; k < i; k++) s += Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]);
  return s + t * Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
}
const polyLen = (pts) => arcAt(pts, pts.length - 2, 1);

// Straße r an Segment i / Anteil t teilen; node = Knoten-ID am Schnitt. Der erste Teil behält r (und seine ID).
function splitRoad(net, r, i, t, node) {
  const n = net.nodes[node];
  const head = r.pts.slice(0, i + 1).concat([[n.x, n.z]]);
  const tail = [[n.x, n.z]].concat(r.pts.slice(i + 1));
  const oldB = r.b;
  const opts = { w: r.w, sw: r.sw, name: r.name, oneway: r.oneway, noTraffic: r.noTraffic, urban: r.urban, flat: r.flat, hidden: r.hidden };
  const nr = net.addRoad(r.kind, tail, node, oldB, opts);
  if (!nr) return false;
  // weitere Merkmale (z. B. Ortszugehörigkeit) übernehmen
  for (const k of Object.keys(r)) if (!(k in nr) || nr[k] === undefined) nr[k] = r[k];
  // r endet jetzt am Schnittknoten
  const nb = net.nodes[oldB];
  const idx = nb.roads.indexOf(r.id);
  if (idx >= 0) nb.roads.splice(idx, 1);
  // addRoad hat nr bereits bei oldB eingetragen; r am neuen Knoten eintragen
  r.pts = head; r.b = node;
  n.roads.push(r.id);
  return true;
}

// Ende von r, an dem der Schnittpunkt (Bogenlänge s) liegt, wenn er nah genug ist – sonst null
function nearEnd(net, r, s, len) {
  if (s < SNAP || s < MIN_PIECE) return r.a;
  if (len - s < SNAP || len - s < MIN_PIECE) return r.b;
  return null;
}

export function splitCrossings(net) {
  let made = 0;
  for (let pass = 0; pass < 6; pass++) {
    // Segment-Raster
    const grid = new Map();
    const key = (cx, cz) => cx * 73856093 ^ cz * 19349663;
    for (const r of net.roads) {
      if (SKIP.has(r.kind) || r.hidden) continue;
      for (let i = 0; i < r.pts.length - 1; i++) {
        const a = r.pts[i], b = r.pts[i + 1];
        const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
        const z0 = Math.floor(Math.min(a[1], b[1]) / CELL), z1 = Math.floor(Math.max(a[1], b[1]) / CELL);
        for (let cx = x0; cx <= x1; cx++) for (let cz = z0; cz <= z1; cz++) {
          const k = key(cx, cz);
          let l = grid.get(k); if (!l) grid.set(k, (l = []));
          l.push({ r, i });
        }
      }
    }
    // Schnittpunkte suchen (je Straßenpaar der erste)
    const found = [];
    const seen = new Set();
    for (const list of grid.values()) {
      for (let p = 0; p < list.length; p++) for (let q = p + 1; q < list.length; q++) {
        const A = list[p], B = list[q];
        if (A.r === B.r) continue;
        const pk = A.r.id < B.r.id ? A.r.id + ':' + B.r.id : B.r.id + ':' + A.r.id;
        if (seen.has(pk)) continue;
        const c = crossing(A.r.pts[A.i], A.r.pts[A.i + 1], B.r.pts[B.i], B.r.pts[B.i + 1]);
        if (!c) continue;
        seen.add(pk);
        found.push({ A, B, c });
      }
    }
    let changed = 0;
    const touched = new Set();
    for (const { A, B, c } of found) {
      const ra = A.r, rb = B.r;
      if (touched.has(ra.id) || touched.has(rb.id)) continue;     // Geometrie hat sich geändert: im nächsten Durchgang
      const la = polyLen(ra.pts), lb = polyLen(rb.pts);
      const sa = arcAt(ra.pts, A.i, c.t), sb = arcAt(rb.pts, B.i, c.u);
      const ea = nearEnd(net, ra, sa, la), eb = nearEnd(net, rb, sb, lb);
      // Schon verbunden (gemeinsamer Knoten am Schnitt)?
      const shared = [ra.a, ra.b].filter((n) => n === rb.a || n === rb.b);
      if (shared.length && (ea !== null || eb !== null)) continue;
      if (shared.length) {
        // treffen sich an einem Ende und kreuzen sich zusätzlich weiter weg: sehr flacher Winkel – nicht anfassen
        continue;
      }
      if (ea !== null && eb !== null) {
        // beide Enden liegen am Schnitt, aber auf verschiedenen Knoten: nahe beieinander → nichts teilen (closeDeadEnds)
        continue;
      }
      let node;
      if (ea !== null) node = ea;
      else if (eb !== null) node = eb;
      else node = net.addNode(c.x, c.z, 0.5);
      let ok = true;
      if (ea === null) ok = splitRoad(net, ra, A.i, c.t, node) && ok;
      if (eb === null) ok = splitRoad(net, rb, B.i, c.u, node) && ok;
      touched.add(ra.id); touched.add(rb.id);
      if (ok) { changed++; made++; }
    }
    if (!changed) break;
  }
  return made;
}
