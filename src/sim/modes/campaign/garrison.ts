import type { Emit, Mission, PlayerId, WeaponKind, World } from '@/types';
import { WEAPONS } from '@/types';
import { DIFFICULTY_MULT } from '@/config/constants';
import { DIRS4, inBounds, isBlocked, isTerrainBlocked, occupantAt } from '@/sim/core';
import { placeStructure } from './actions';

export interface GarrisonTile {
  tx: number;
  ty: number;
}

const OWN = 1;
const HOSTILE = 2;
const CONTESTED = 3;

/** Share of the enemy's free territory covered by its starting defences at Normal (scaled by enemy strength). */
export const DEFENCE_DENSITY = 0.18;

/**
 * The owner's territory: floor tiles strictly nearer (BFS over terrain) to its base than to any hostile base,
 * that are free to build on (no structure, no base pad, no scripted build site). Row-major order.
 */
export function territoryTiles(w: World, owner: PlayerId, mission: Mission | null = w.settings.mission): GarrisonTile[] {
  const p = w.players[owner];
  const g = w.grid;
  if (!p?.baseBuilt) return [];
  const n = g.w * g.h;
  const dist = new Int32Array(n).fill(-1);
  const side = new Uint8Array(n);
  const queue = new Int32Array(n);
  let tail = 0;
  const seed = (tx: number, ty: number, s: number) => {
    const i = ty * g.w + tx;
    if (dist[i] === 0) { side[i] = CONTESTED; return; }
    dist[i] = 0;
    side[i] = s;
    queue[tail++] = i;
  };
  seed(p.baseTx, p.baseTy, OWN);
  for (const q of w.players) {
    if (q.id !== owner && q.alive && q.baseBuilt && q.team !== p.team) seed(q.baseTx, q.baseTy, HOSTILE);
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head];
    const x = i % g.w;
    const y = (i - x) / g.w;
    for (const [dx, dy] of DIRS4) {
      const nx = x + dx;
      const ny = y + dy;
      if (isTerrainBlocked(g, nx, ny)) continue;
      const j = ny * g.w + nx;
      if (dist[j] === -1) {
        dist[j] = dist[i] + 1;
        side[j] = side[i];
        queue[tail++] = j;
      } else if (dist[j] === dist[i] + 1 && side[j] !== side[i]) {
        side[j] = CONTESTED;
      }
    }
  }
  const reserved = scriptedBuildTiles(w, mission);
  for (const b of mission?.map.baseTiles ?? []) if (b) reserved.add(b.ty * g.w + b.tx);
  for (const q of w.players) if (q.baseBuilt) reserved.add(q.baseTy * g.w + q.baseTx);
  const out: GarrisonTile[] = [];
  for (let i = 0; i < n; i++) {
    if (side[i] !== OWN || reserved.has(i)) continue;
    const tx = i % g.w;
    const ty = (i - tx) / g.w;
    if (occupantAt(g, tx, ty) === 0) out.push({ tx, ty });
  }
  return out;
}

function scriptedBuildTiles(w: World, mission: Mission | null): Set<number> {
  const out = new Set<number>();
  for (const e of mission?.timeline ?? []) if (e.action.a === 'build') out.add(e.action.ty * w.grid.w + e.action.tx);
  return out;
}

/** Stable hash (no world RNG, so deploying never shifts the sim's random stream). */
function hash(a: number, b: number, salt: number): number {
  return Math.imul((a * 73856093) ^ (b * 19349663) ^ (salt * 83492791), 2654435761) >>> 0;
}

/**
 * Walks the floor from the first living hostile base with `extra` tiles treated as built on. `ok` while ground
 * units can still get between that base, every other hostile base and the owner's base and spawn towers;
 * `stranded` counts free floor tiles and structures (or `extra` sites) nobody can walk up to.
 */
export function openness(w: World, owner: PlayerId, extra: Uint8Array): { ok: boolean; stranded: number } {
  const g = w.grid;
  const p = w.players[owner];
  const hostile = w.players.filter((q) => q.id !== owner && q.alive && q.baseBuilt && q.team !== p.team);
  if (hostile.length === 0) return { ok: true, stranded: 0 };
  const n = g.w * g.h;
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const s = hostile[0].baseTy * g.w + hostile[0].baseTx;
  seen[s] = 1;
  queue[tail++] = s;
  while (head < tail) {
    const i = queue[head++];
    const x = i % g.w;
    const y = (i - x) / g.w;
    for (const [dx, dy] of DIRS4) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inBounds(g, nx, ny)) continue;
      const j = ny * g.w + nx;
      if (seen[j] || extra[j] || isBlocked(g, nx, ny)) continue;
      seen[j] = 1;
      queue[tail++] = j;
    }
  }
  const touched = (tx: number, ty: number) => {
    if (seen[ty * g.w + tx]) return true;
    for (const [dx, dy] of DIRS4) {
      const nx = tx + dx;
      const ny = ty + dy;
      if (inBounds(g, nx, ny) && seen[ny * g.w + nx]) return true;
    }
    return false;
  };
  let ok = touched(p.baseTx, p.baseTy) && hostile.every((q) => touched(q.baseTx, q.baseTy));
  let stranded = 0;
  for (const st of w.structures.values()) {
    if (touched(st.tx, st.ty)) continue;
    if (st.owner === owner && (st.kind === 'basicOps' || st.kind === 'specialOps')) ok = false;
    stranded++;
  }
  for (let i = 0; i < n; i++) {
    const tx = i % g.w;
    const ty = (i - tx) / g.w;
    if (extra[i]) { if (!touched(tx, ty)) stranded++; }
    else if (!seen[i] && !isBlocked(g, tx, ty)) stranded++;
  }
  return { ok, stranded };
}

type Shape = readonly (readonly [number, number])[];

/** Lines of 3-5 and 2x2 / 3x2 / 2x3 blocks: the enemy builds in groups, never one tower per tile. */
function shapeFor(h: number): Shape {
  const pick = h % 6;
  if (pick < 3) {
    const len = 3 + ((h >>> 3) % 3);
    const vertical = ((h >>> 6) & 1) === 1;
    return Array.from({ length: len }, (_, k) => (vertical ? [0, k] as const : [k, 0] as const));
  }
  const [bw, bh] = pick === 3 ? [2, 2] : pick === 4 ? [3, 2] : [2, 3];
  const out: [number, number][] = [];
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) out.push([x, y]);
  return out;
}

/**
 * Builds the scripted enemy's starting defences: groups and lines of its own weapon kinds (the ones its
 * mission preplaces, or turrets) spread over its territory, separated by at least one free tile, covering
 * about DEFENCE_DENSITY of it (scaled by difficulty). Never seals a route between its base or spawn towers and
 * any hostile base, even counting the tiles its timeline builds on later. Returns how many were placed.
 */
export function deployDefences(w: World, owner: PlayerId, emit: Emit): number {
  const p = w.players[owner];
  const g = w.grid;
  const mission = w.settings.mission;
  const tiles = territoryTiles(w, owner, mission);
  if (tiles.length === 0) return 0;
  const own = new Set<WeaponKind>();
  for (const s of mission?.preplaced ?? []) {
    if (s.owner === owner && (WEAPONS as readonly string[]).includes(s.kind)) own.add(s.kind as WeaponKind);
  }
  const pool = own.size > 0 ? WEAPONS.filter((k) => own.has(k)) : (['turret'] as const);
  const quota = Math.round(tiles.length * DEFENCE_DENSITY * DIFFICULTY_MULT[w.settings.difficulty].enemy);

  const n = g.w * g.h;
  const zone = new Uint8Array(n);
  for (const t of tiles) zone[t.ty * g.w + t.tx] = 1;
  const claimed = new Uint8Array(n);
  // Keep the ring around the enemy base clear so attackers can always reach and hit it.
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = p.baseTx + dx;
    const y = p.baseTy + dy;
    if (inBounds(g, x, y)) claimed[y * g.w + x] = 1;
  }
  let extra = new Uint8Array(n);
  for (const i of scriptedBuildTiles(w, mission)) extra[i] = 1;
  let base = openness(w, owner, extra);
  if (!base.ok) {
    extra = new Uint8Array(n);
    base = openness(w, owner, extra);
  }
  const fits = () => {
    const o = openness(w, owner, extra);
    return o.ok && o.stranded <= base.stranded;
  };

  const order = tiles
    .map((t) => ({ ...t, h: hash(t.tx, t.ty, 7) }))
    .sort((a, b) => a.h - b.h || a.ty - b.ty || a.tx - b.tx);
  let placed = 0;
  let cluster = 0;
  for (const c of order) {
    if (placed >= quota) break;
    const ci = c.ty * g.w + c.tx;
    if (claimed[ci] || !zone[ci]) continue;
    const kind = pool[hash(c.tx, c.ty, 11) % pool.length];
    const shape = shapeFor(hash(c.tx, c.ty, 13 + cluster));
    const group: number[] = [];
    for (const [ox, oy] of shape) {
      if (placed + group.length >= quota) break;
      const x = c.tx + ox;
      const y = c.ty + oy;
      if (!inBounds(g, x, y)) continue;
      const i = y * g.w + x;
      if (!zone[i] || claimed[i] || occupantAt(g, x, y) !== 0) continue;
      if (group.length > 0 && !group.some((j) => Math.abs((j % g.w) - x) + Math.abs(Math.floor(j / g.w) - y) === 1)) continue;
      extra[i] = 1;
      if (fits()) group.push(i);
      else extra[i] = 0;
    }
    if (group.length < 2) {
      for (const i of group) extra[i] = 0;
      continue;
    }
    cluster++;
    for (const i of group) {
      const tx = i % g.w;
      const ty = (i - tx) / g.w;
      extra[i] = 0;
      if (placeStructure(w, owner, { kind, tx, ty }, { strict: false }, emit) === null) placed++;
      else continue;
      // A one-tile gap around every group keeps them apart and leaves walkways.
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (inBounds(g, tx + dx, ty + dy)) claimed[(ty + dy) * g.w + tx + dx] = 1;
      }
    }
  }
  return placed;
}
