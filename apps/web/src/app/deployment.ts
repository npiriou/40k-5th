import type { GameState } from "@aobr/rules-core";
import {
  AUTO_DEPLOY_ATTEMPTS_PER_UNIT,
  AUTO_DEPLOY_MIN_ENEMY_GAP_INCHES,
  AUTO_DEPLOY_MIN_FRIENDLY_GAP_INCHES,
  AUTO_DEPLOY_RESTART_ATTEMPTS,
  DEPLOYMENT_PADDING
} from "./config";
import { moveUnitTo } from "./game-helpers";

type DeployPlacement = {
  id: string;
  pos: { x: number; y: number };
  radius: number;
};

export function autoDeploy(baseState: GameState): GameState {
  const randomBetween = (min: number, max: number): number => min + Math.random() * (max - min);

  const boundsForOwner = (ownerId: string, radius: number): { minX: number; maxX: number; minY: number; maxY: number } => {
    const middle = baseState.board.width / 2;
    const minY = DEPLOYMENT_PADDING + radius;
    const maxY = baseState.board.height - DEPLOYMENT_PADDING - radius;
    if (ownerId === "player-1") {
      return {
        minX: DEPLOYMENT_PADDING + radius,
        maxX: middle - DEPLOYMENT_PADDING - radius,
        minY,
        maxY
      };
    }
    return {
      minX: middle + DEPLOYMENT_PADDING + radius,
      maxX: baseState.board.width - DEPLOYMENT_PADDING - radius,
      minY,
      maxY
    };
  };

  const hasRequiredSpacing = (
    candidate: { x: number; y: number },
    candidateRadius: number,
    allies: DeployPlacement[],
    enemies: DeployPlacement[]
  ): boolean => {
    for (const ally of allies) {
      const minCenterDistance = candidateRadius + ally.radius + AUTO_DEPLOY_MIN_FRIENDLY_GAP_INCHES;
      if (Math.hypot(candidate.x - ally.pos.x, candidate.y - ally.pos.y) < minCenterDistance) {
        return false;
      }
    }
    for (const enemy of enemies) {
      const minCenterDistance = candidateRadius + enemy.radius + AUTO_DEPLOY_MIN_ENEMY_GAP_INCHES;
      if (Math.hypot(candidate.x - enemy.pos.x, candidate.y - enemy.pos.y) <= minCenterDistance) {
        return false;
      }
    }
    return true;
  };

  const placeOwnerUnits = (
    nextState: GameState,
    ownerId: "player-1" | "player-2",
    enemyPlacements: DeployPlacement[]
  ): { nextState: GameState; placements: DeployPlacement[] } | null => {
    const units = Object.values(nextState.units)
      .filter((unit) => unit.ownerId === ownerId)
      .sort((a, b) => b.radius - a.radius || a.name.localeCompare(b.name));
    const placements: DeployPlacement[] = [];
    let working = nextState;
    for (const unit of units) {
      const bounds = boundsForOwner(ownerId, unit.radius);
      if (bounds.maxX <= bounds.minX || bounds.maxY <= bounds.minY) {
        return null;
      }
      let placed = false;
      for (let attempt = 0; attempt < AUTO_DEPLOY_ATTEMPTS_PER_UNIT; attempt += 1) {
        const candidate = {
          x: randomBetween(bounds.minX, bounds.maxX),
          y: randomBetween(bounds.minY, bounds.maxY)
        };
        if (!hasRequiredSpacing(candidate, unit.radius, placements, enemyPlacements)) {
          continue;
        }
        placements.push({ id: unit.id, pos: candidate, radius: unit.radius });
        working = moveUnitTo(working, unit.id, candidate);
        placed = true;
        break;
      }
      if (!placed) {
        return null;
      }
    }
    return { nextState: working, placements };
  };

  for (let restart = 0; restart < AUTO_DEPLOY_RESTART_ATTEMPTS; restart += 1) {
    const player1Placed = placeOwnerUnits(baseState, "player-1", []);
    if (!player1Placed) {
      continue;
    }
    const player2Placed = placeOwnerUnits(player1Placed.nextState, "player-2", player1Placed.placements);
    if (!player2Placed) {
      continue;
    }
    return player2Placed.nextState;
  }

  return baseState;
}
