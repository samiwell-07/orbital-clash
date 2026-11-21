import type { Emit, Player, PlayerId, System, World } from '@/types';
import { OVERTIME_SPAWN_MULT } from '@/config/constants';

const lastAttacker = new WeakMap<object, PlayerId>();
const timeUpFired = new WeakSet<World>();

/** Allied bases share the weakest member's health limit, including bases not yet built. */
export function shareTeamMaxHits(players: readonly Player[]): void {
  const limits = new Map<number, number>();
  for (const p of players) {
    if (p.controller === 'none') continue;
    limits.set(p.team, Math.min(limits.get(p.team) ?? p.maxHits, p.maxHits));
  }
  for (const p of players) {
    const limit = limits.get(p.team);
    if (p.controller !== 'none' && limit !== undefined) p.maxHits = limit;
  }
}

/**
 * Damages every active allied base. Emits one baseHit for the actual impact; elimination
 * is resolved by the victory system. Returns the team's hits remaining.
 */
export function hitBase(w: World, target: PlayerId, attacker: PlayerId, emit: Emit, hits = 1): number {
  const p = w.players[target];
  for (const ally of w.players) {
    if (ally.team !== p.team || ally.controller === 'none' || !ally.alive) continue;
    ally.hits += hits;
    lastAttacker.set(ally, attacker);
  }
  const hitsLeft = Math.max(0, p.maxHits - p.hits);
  emit({ t: 'baseHit', target, attacker, hitsLeft });
  return hitsLeft;
}

export function overtimeMult(w: World): number {
  const limit = w.settings.timeLimitSec;
  return limit > 0 && w.timeSec >= limit ? OVERTIME_SPAWN_MULT : 1;
}

export function isOvertime(w: World): boolean {
  return overtimeMult(w) > 1;
}

function checkBases(w: World, emit: Emit): void {
  for (const p of w.players) {
    if (!p.alive || p.hits < p.maxHits) continue;
    p.alive = false;
    if (!p.baseBuilt) continue;
    const attacker = lastAttacker.get(p) ?? -1;
    if (attacker !== -1) w.players[attacker].stats.basesDestroyed++;
    emit({ t: 'baseDestroyed', target: p.id, attacker });
  }
}

function checkElimination(w: World, emit: Emit): void {
  const participating = new Set<number>();
  const alive = new Set<number>();
  for (const p of w.players) {
    if (p.controller === 'none') continue;
    participating.add(p.team);
    if (p.alive) alive.add(p.team);
  }
  if (participating.size < 2 || alive.size > 1) return;
  w.over = true;
  const winner = alive.size === 1 ? [...alive][0] : -1;
  w.winnerTeam = winner;
  if (winner !== -1) emit({ t: 'victory', team: winner });
  for (const team of participating) if (team !== winner) emit({ t: 'defeat', team });
}

function checkTime(w: World, emit: Emit): void {
  if (w.settings.timeLimitSec > 0 && w.timeSec >= w.settings.timeLimitSec && !timeUpFired.has(w)) {
    timeUpFired.add(w);
    emit({ t: 'timeUp' });
  }
}

export const victorySystem: System = (w, _dt, emit) => {
  if (w.over) return;
  checkBases(w, emit);
  checkElimination(w, emit);
  checkTime(w, emit);
};
