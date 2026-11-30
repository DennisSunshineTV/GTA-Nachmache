// Erzeugt alle Weltdaten (ohne Rendering). Läuft asynchron in Phasen, damit die Ladeanzeige lebt.
import { ISLANDS, WORLD, RIDGES, WETLANDS, LINKS } from './map.js';
import { Coast } from './coast.js';
import { HeightField } from './heightfield.js';
import { Landuse } from './landuse.js';
import { RoadNet, routeLinks } from './roadnet.js';
import { closeDeadEnds } from './deadends.js';
import { splitCrossings } from './crossings.js';
import { buildRoundabouts } from './roundabouts.js';
import { clearRoads } from './clearroads.js';
import { fitPiers } from './piers.js';
import { SignList } from './signs.js';
import { generateSettlements } from './settlements.js';
import { generateRural } from './rural.js';
import { generateBeachHouse } from './beachhouse.js';
import { generateServices } from './services.js';
import { SpatialHash } from '../util.js';
import { doorOf } from './spots.js';
import { placeTrafficLights } from './trafficlights.js';
import { placeBusStops } from './busstops.js';
import { generateParking } from './parking.js';
import { generateRestaurants } from './restaurants.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

export async function buildWorldData(progress = () => {}) {
  const t0 = performance.now();
  const log = (m) => console.log(`[Welt ${(performance.now() - t0).toFixed(0)} ms] ${m}`);
  const ctx = { world: WORLD };
  progress(0.02, 'Küsten und Inseln formen …'); await tick();
  ctx.coast = new Coast(ISLANDS, WORLD, 10);
  log('Küste');
  progress(0.12, 'Gebirge und Täler …'); await tick();
  ctx.hf = new HeightField(ctx.coast, { ridges: RIDGES, wetlands: WETLANDS });
  ctx.landuse = new Landuse(WORLD, 8);
  ctx.net = new RoadNet(ctx.hf, ctx.coast);
  ctx.signs = new SignList();
  ctx.settlementsByKind = {};
  progress(0.2, 'Städte und Dörfer bauen …'); await tick();
  generateSettlements(ctx);
  log(`Siedlungen: ${ctx.buildings.length} Gebäude, ${ctx.net.roads.length} Straßen`);
  progress(0.45, 'Straßen über die Insel legen …'); await tick();
  const created = routeLinks(ctx.net, LINKS, { hf: ctx.hf, coast: ctx.coast, world: WORLD, settlements: ctx.settlements, landuse: ctx.landuse });
  log(`Verbindungsstraßen: ${created.length} Abschnitte aus ${created.paths.length}/${LINKS.length} Routen (${(created.paths.reduce((a, p) => a + p.cells.length, 0) * 30 / 1000).toFixed(0)} km Zellpfad)`);
  // Ortseinfahrten der Autobahnen merken (die Karte zeichnet die Strecke durch die Orte weiter)
  ctx.highwayLinks = created.paths.filter((p) => p.kind === 'highway').map((p) => ({ a: p.a, b: p.b, from: p.towns[0], to: p.towns[1] }));
  const closed = closeDeadEnds(ctx);
  log(`Offene Straßenenden: ${closed.connected} angeschlossen, ${closed.removed} Stummel entfernt (${closed.removedKm.toFixed(1)} km)`);
  const crossed = splitCrossings(ctx.net);   // sich kreuzende Straßen bekommen eine echte Kreuzung
  log(`Kreuzungen ohne Knoten: ${crossed} geteilt`);
  log(`Kreisverkehre: ${buildRoundabouts(ctx)}`);
  progress(0.62, 'Straßenprofile berechnen …'); await tick();
  ctx.net.finalize();
  log(`Straßennetz: ${(ctx.net.totalLength / 1000).toFixed(0)} km`);
  progress(0.72, 'Fincas, Felder, Wälder …'); await tick();
  generateRural(ctx);
  log(`Fincas/Props: ${ctx.props.length} Props`);
  generateBeachHouse(ctx);
  log(ctx.home ? `Strandhaus bei ${ctx.home.x.toFixed(0)}, ${ctx.home.z.toFixed(0)}` : 'Strandhaus: kein Platz gefunden');
  generateServices(ctx);
  log(`Parkplätze: ${generateParking(ctx)}`);
  log(`Restaurants: ${generateRestaurants(ctx)}`);
  log(`Tankstellen ${ctx.services.filter((s) => s.kind === 'fuel').length}, Werkstätten ${ctx.services.filter((s) => s.kind === 'repair').length}`);
  // Erst jetzt liegen alle Straßen: Fahrbahnen freiräumen und die Stege anpassen
  const free = clearRoads(ctx);
  log(`Fahrbahnen frei: ${free.trimmed} Häuser gekürzt, ${free.removed} abgerissen, ${free.moved} verlegt, ${free.pools} Pools und ${free.props} Objekte entfernt`);
  fitPiers(ctx);
  log(`Ampelkreuzungen: ${placeTrafficLights(ctx)}`);

  // Gebäude-Basishöhen (nach Straßeneinschnitt)
  progress(0.82, 'Gebäude platzieren …'); await tick();
  const hf = ctx.hf;
  ctx.buildingHash = new SpatialHash(128);
  let raised = 0;
  for (const b of ctx.buildings) {
    const c = Math.cos(b.rot), s = Math.sin(b.rot);
    let lo = Infinity, hi = -Infinity;
    for (const [lx, lz] of [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, 0]]) {
      const y = hf.h(b.x + c * lx * b.w / 2 + s * lz * b.d / 2, b.z - s * lx * b.w / 2 + c * lz * b.d / 2);
      lo = Math.min(lo, y); hi = Math.max(hi, y);
    }
    b.y0 = lo;          // Wandunterkante: tiefster Punkt
    b.base = Math.max(lo, hi - 1); // Bodenplatte: höchstens 1 m unter dem höchsten Geländepunkt (sonst versinkt das Haus im Hang; zur tieferen Seite zeigt sich ein Sockel)
    b.base = Math.max(b.base, lo);
    // Haus an einer Straße: Fußboden mindestens auf Gehweghöhe – liegt die Straße höher als das Grundstück (angeglichene
    // Steigungen), stünde das Haus sonst in einer Mulde unter dem Straßenniveau. Höchstens 4 m über dem Gelände anheben.
    const q = ctx.net.nearest(b.x, b.z, Math.hypot(b.w, b.d) / 2 + 9, (r) => !r.hidden && r.kind !== 'track' && r.kind !== 'runway' && r.kind !== 'taxiway');
    if (q && q.d - q.road.w / 2 - Math.max(0, q.road.sw) < Math.max(b.w, b.d) / 2 + 5) {
      const ry = q.y + (q.road.sw > 0 ? 0.1 : 0.06);
      if (ry > b.base) { const old = b.base; b.base = Math.min(ry + 0.05, Math.max(b.base, hi) + 4); raised++; (ctx.raiseStats = ctx.raiseStats || []).push(b.base - old); }
    }
    if (b.fixBase !== undefined) b.base = b.fixBase;   // Grundstück mit einheitlicher Bodenhöhe (Strandhaus)
    b.ground = (lo + hi) / 2;
    b.fnd = Math.max(0, hi - lo) + 0.6; // Fundamenttiefe, um Lücken zu schließen
    b.rad = Math.hypot(b.w, b.d) / 2;
    ctx.buildingHash.insert(b, b.x - b.rad, b.z - b.rad, b.x + b.rad, b.z + b.rad);
  }
  for (const pl of ctx.platforms) {
    pl.rad = Math.hypot(pl.w, pl.d) / 2;
    // Kopie eintragen: Das Original gehört der Physik (ein Objekt kann nur in einem räumlichen Index stehen)
    ctx.buildingHash.insert({ ...pl }, pl.x - pl.rad, pl.z - pl.rad, pl.x + pl.rad, pl.z + pl.rad);
  }
  // Eingänge: Läden/Missionsziele (Waffenladen, Bank, Klinik, Club …) liegen vor der Tür, denn Gebäude sind nicht begehbar
  let doors = 0;
  for (const p of ctx.pois) {
    if (p.bid === undefined) continue;
    const b = ctx.buildings[p.bid];
    if (!b) continue;
    const d = doorOf(ctx, b);
    p.bx = p.x; p.bz = p.z; p.x = d.x; p.z = d.z; p.door = true; doors++;
  }
  log(`Gebäudehöhen (${raised} auf Straßenniveau angehoben), ${doors} Eingänge`);
  log(`Bushaltestellen: ${placeBusStops(ctx)}`);
  progress(0.9, 'Welt fertig'); await tick();
  ctx.generatedMs = performance.now() - t0;
  return ctx;
}
