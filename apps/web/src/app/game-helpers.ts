import type { GameState } from "@aobr/rules-core";
import type { SceneMode } from "./config";
import { DEPLOYMENT_PADDING, MAX_MOVE_DISTANCE_INCHES } from "./config";

export function clampDestination(from: { x: number; y: number }, to: { x: number; y: number }, maxDistance: number): {
  x: number;
  y: number;
} {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= maxDistance || dist === 0) {
    return to;
  }

  const factor = maxDistance / dist;
  return { x: from.x + dx * factor, y: from.y + dy * factor };
}

export function clampMoveDestination(from: { x: number; y: number }, to: { x: number; y: number }): { x: number; y: number } {
  return clampDestination(from, to, MAX_MOVE_DISTANCE_INCHES);
}

export function factionLabel(ownerId: string | null | undefined): string {
  if (!ownerId) {
    return "Unknown";
  }
  if (ownerId === "player-1") {
    return "Space Marines";
  }
  if (ownerId === "player-2") {
    return "Orks";
  }
  return ownerId;
}

export function assaultSubphase(state: GameState): "charge" | "defender_reaction" | "fight" {
  if (state.phase !== "assault") {
    return "charge";
  }
  return state.assaultSubphase ?? "fight";
}

export function hasUnresolvedAssaultFight(state: GameState): boolean {
  if (state.phase !== "assault" || assaultSubphase(state) !== "fight") {
    return false;
  }
  return Object.values(state.units).some((unit) => {
    if (unit.ownerId !== state.activePlayerId || unit.modelsRemaining <= 0 || unit.status.hasFought || !unit.status.locked) {
      return false;
    }
    return unit.engagedWith.some((enemyId) => {
      const enemy = state.units[enemyId];
      return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== unit.ownerId);
    });
  });
}

export function moveUnitTo(state: GameState, unitId: string, to: { x: number; y: number }): GameState {
  const unit = state.units[unitId];
  if (!unit) {
    return state;
  }
  const dx = to.x - unit.pos.x;
  const dy = to.y - unit.pos.y;
  const moved = Math.abs(dx) > 1e-6 || Math.abs(dy) > 1e-6;
  return {
    ...state,
    units: {
      ...state.units,
      [unitId]: {
        ...unit,
        pos: { ...to },
        ...(unit.vehicleState && moved ? { facingRadians: Math.atan2(dy, dx) } : {}),
        models: unit.models.map((model) => ({
          ...model,
          pos: {
            x: model.pos.x + dx,
            y: model.pos.y + dy
          }
        }))
      }
    }
  };
}

export function deploymentOrder(state: GameState, firstOwnerId: string): string[] {
  const owners = [firstOwnerId, firstOwnerId === "player-1" ? "player-2" : "player-1"];
  return owners.flatMap((ownerId) =>
    Object.values(state.units)
      .filter((unit) => unit.ownerId === ownerId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((unit) => unit.id)
  );
}

export function unitLabel(unitId: string | null | undefined, state: GameState): string {
  if (!unitId) {
    return "none";
  }
  const unit = state.units[unitId];
  return unit ? unit.name : "Unknown unit";
}

export function unitWoundsRemaining(unitId: string | null | undefined, state: GameState): number {
  if (!unitId) {
    return 0;
  }
  const unit = state.units[unitId];
  if (!unit) {
    return 0;
  }
  return unit.models.reduce((total, model) => total + model.woundsRemaining, 0);
}

export function unitRoleSummary(unitId: string | null | undefined, state: GameState): string {
  if (!unitId) {
    return "";
  }
  const unit = state.units[unitId];
  if (!unit) {
    return "";
  }
  const counts = new Map<string, number>();
  for (const model of unit.models) {
    counts.set(model.role, (counts.get(model.role) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([role, count]) => `${role}:${count}`)
    .join(", ");
}

export function isAiActiveTurn(
  state: GameState,
  mode: SceneMode,
  aiPlayerId: "player-1" | "player-2" | null
): boolean {
  if (mode !== "battle" || aiPlayerId === null) {
    return false;
  }

  const pendingWoundAllocation = state.pendingWoundAllocation;
  if (pendingWoundAllocation) {
    return pendingWoundAllocation.controllerPlayerId === aiPlayerId;
  }

  const pendingConsolidation = state.pendingConsolidation;
  if (pendingConsolidation) {
    const consolidatingUnit = state.units[pendingConsolidation.unitId];
    if (consolidatingUnit && consolidatingUnit.modelsRemaining > 0) {
      return consolidatingUnit.ownerId === aiPlayerId;
    }
  }

  return state.activePlayerId === aiPlayerId;
}

export function isPointInDeploymentZone(ownerId: string, point: { x: number; y: number }, board: GameState["board"]): boolean {
  const middle = board.width / 2;
  if (ownerId === "player-1") {
    return point.x >= DEPLOYMENT_PADDING && point.x <= middle - DEPLOYMENT_PADDING;
  }
  return point.x >= middle + DEPLOYMENT_PADDING && point.x <= board.width - DEPLOYMENT_PADDING;
}
