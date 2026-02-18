import { distance } from "@aobr/shared";
import type { Action, ActionLegalResult, GameState, ModelState } from "./types";
import {
  MAX_CHARGE_DISTANCE_INCHES,
  MODEL_COHERENCY_LINK_INCHES,
  MOVE_DISTANCE_CAP_INCHES,
  activeModels,
  chargeTargetGroupUnit,
  contactDistance,
  maxRangeForAttack,
  minModelEdgeDistance,
  hasLineOfSight,
  isFinitePoint,
  lineIntersectsRect,
  normalizeActionForJoinedIndependentCharacters,
  resolveJoinedHostUnitId,
  shotCountForAttackModelsVsTarget,
  withUnitPosition
} from "./core-helpers";

const MOVE_DESTINATION_ANGLE_OFFSETS_RADIANS = [0, 15, -15, 30, -30, 45, -45, 60, -60, 90, -90, 120, -120, 150, -150, 180].map(
  (degrees) => (degrees * Math.PI) / 180
);
const MOVE_DESTINATION_ANCHOR_OFFSETS_RADIANS = [0, 30, -30, 60, -60, 90, -90, 180].map((degrees) => (degrees * Math.PI) / 180);
const MOVE_DESTINATION_FAST_ANGLE_OFFSETS_RADIANS = [0, 30, -30, 60, -60, 90, -90, 180].map((degrees) => (degrees * Math.PI) / 180);
const MOVE_DESTINATION_FAST_ANCHOR_OFFSETS_RADIANS = [0, 60, -60, 120, -120, 180].map((degrees) => (degrees * Math.PI) / 180);

export interface ResolveMoveDestinationOptions {
  maxDistance?: number;
  enforceEnemyOneInchGap?: boolean;
  avoidBlockingTerrain?: boolean;
  fastPreview?: boolean;
}

export interface ResolvedMoveDestination {
  to: { x: number; y: number };
  adjusted: boolean;
  legal: boolean;
  models?: ModelState[];
}

function isIndependentCharacterUnit(state: GameState, unitId: string): boolean {
  const unit = state.units[unitId];
  return Boolean(unit?.isIndependentCharacter);
}

function joinedIndependentCharacterIds(unit: GameState["units"][string] | undefined): string[] {
  if (!unit?.joinedIndependentCharacterIds) {
    return [];
  }
  return unit.joinedIndependentCharacterIds;
}

function resolveChargeTargetUnitId(state: GameState, requestedUnitId: string): string {
  return resolveJoinedHostUnitId(state, requestedUnitId);
}

function assaultSubphase(state: GameState): "charge" | "defender_reaction" | "fight" {
  if (state.phase !== "assault") {
    return "charge";
  }
  // Legacy compatibility: older fixtures that set phase="assault" without a subphase
  // are treated as fight-time states.
  return state.assaultSubphase ?? "fight";
}

function hasUnresolvedActivePlayerFight(state: GameState): boolean {
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== state.activePlayerId || unit.modelsRemaining <= 0 || unit.status.hasFought || !unit.status.locked) {
      continue;
    }
    const hasEngagedEnemy = unit.engagedWith.some((enemyId) => {
      const enemy = state.units[enemyId];
      return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== unit.ownerId);
    });
    if (hasEngagedEnemy) {
      return true;
    }
  }
  return false;
}

function clampMoveDistance(from: { x: number; y: number }, to: { x: number; y: number }, maxDistance: number): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= maxDistance || dist <= 1e-9) {
    return { ...to };
  }
  const factor = maxDistance / dist;
  return {
    x: from.x + dx * factor,
    y: from.y + dy * factor
  };
}

function isModelOverlap(
  a: { x: number; y: number; baseRadius: number },
  b: { x: number; y: number; baseRadius: number }
): boolean {
  const centerDistance = distance(a, b);
  return centerDistance < a.baseRadius + b.baseRadius - 1e-6;
}

function modelEdgeDistance(
  a: { x: number; y: number; baseRadius: number },
  b: { x: number; y: number; baseRadius: number }
): number {
  return distance(a, b) - (a.baseRadius + b.baseRadius);
}

function isInsideBoard(state: GameState, point: { x: number; y: number }): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= state.board.width && point.y <= state.board.height;
}

function contactRingCandidates(
  anchor: ModelState,
  movingModel: ModelState,
  sampleCount = 24
): Array<{ x: number; y: number }> {
  const radius = anchor.baseRadius + movingModel.baseRadius;
  const baseAngle = Math.atan2(movingModel.pos.y - anchor.pos.y, movingModel.pos.x - anchor.pos.x);
  const candidates: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const angle = baseAngle + (Math.PI * 2 * i) / sampleCount;
    candidates.push({
      x: anchor.pos.x + Math.cos(angle) * radius,
      y: anchor.pos.y + Math.sin(angle) * radius
    });
  }
  return candidates;
}

function pathOverlapsModel(
  from: { x: number; y: number },
  to: { x: number; y: number },
  movingRadius: number,
  otherModel: ModelState
): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq <= 1e-9) {
    return false;
  }
  const t = ((otherModel.pos.x - from.x) * dx + (otherModel.pos.y - from.y) * dy) / lengthSq;
  if (t <= 1e-6 || t >= 1 - 1e-6) {
    return false;
  }
  const closest = {
    x: from.x + dx * t,
    y: from.y + dy * t
  };
  return distance(closest, otherModel.pos) < movingRadius + otherModel.baseRadius - 1e-6;
}

function overlapsAnyOtherUnitModel(
  state: GameState,
  movingModel: ModelState,
  to: { x: number; y: number },
  ignoredUnitIds: Set<string>
): boolean {
  for (const otherUnit of Object.values(state.units)) {
    if (ignoredUnitIds.has(otherUnit.id) || otherUnit.modelsRemaining <= 0) {
      continue;
    }
    for (const otherModel of activeModels(otherUnit)) {
      if (distance(to, otherModel.pos) < movingModel.baseRadius + otherModel.baseRadius - 1e-6) {
        return true;
      }
    }
  }
  return false;
}

function hasClearChargePath(
  state: GameState,
  movingModel: ModelState,
  to: { x: number; y: number },
  ignoredUnitIds: Set<string>
): boolean {
  const from = movingModel.pos;
  if (distance(from, to) <= 1e-6) {
    return true;
  }

  for (const feature of state.board.features) {
    if (feature.kind !== "blocking") {
      continue;
    }
    const expandedRect = {
      x: feature.rect.x - movingModel.baseRadius,
      y: feature.rect.y - movingModel.baseRadius,
      w: feature.rect.w + movingModel.baseRadius * 2,
      h: feature.rect.h + movingModel.baseRadius * 2
    };
    if (lineIntersectsRect(from, to, expandedRect)) {
      return false;
    }
  }

  for (const otherUnit of Object.values(state.units)) {
    if (ignoredUnitIds.has(otherUnit.id) || otherUnit.modelsRemaining <= 0) {
      continue;
    }
    for (const otherModel of activeModels(otherUnit)) {
      if (pathOverlapsModel(from, to, movingModel.baseRadius, otherModel)) {
        return false;
      }
    }
  }
  return true;
}

function hasAnyChargingModelPathToBaseContact(
  state: GameState,
  charger: GameState["units"][string],
  target: GameState["units"][string]
): boolean {
  const ignoredUnitIds = new Set<string>([charger.id, target.id, ...joinedIndependentCharacterIds(target)]);
  const chargingModels = activeModels(charger).slice().sort((a, b) => a.id.localeCompare(b.id));
  const targetModels = activeModels(target).slice().sort((a, b) => a.id.localeCompare(b.id));
  for (const chargingModel of chargingModels) {
    for (const targetModel of targetModels) {
      const destinations = contactRingCandidates(targetModel, chargingModel);
      for (const destination of destinations) {
        if (!isInsideBoard(state, destination)) {
          continue;
        }
        if (distance(chargingModel.pos, destination) > MAX_CHARGE_DISTANCE_INCHES + 1e-6) {
          continue;
        }
        if (overlapsAnyOtherUnitModel(state, chargingModel, destination, ignoredUnitIds)) {
          continue;
        }
        if (!hasClearChargePath(state, chargingModel, destination, ignoredUnitIds)) {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

function modelAllocationKey(unitId: string, modelId: string): string {
  return `${unitId}::${modelId}`;
}

function circleIntersectsRect(
  center: { x: number; y: number },
  radius: number,
  rect: { x: number; y: number; w: number; h: number }
): boolean {
  const closestX = Math.max(rect.x, Math.min(center.x, rect.x + rect.w));
  const closestY = Math.max(rect.y, Math.min(center.y, rect.y + rect.h));
  return Math.hypot(center.x - closestX, center.y - closestY) < radius - 1e-6;
}

function validateNoOverlapAndEnemyGap(
  state: GameState,
  movedUnitId: string,
  movedTo: { x: number; y: number },
  enforceEnemyOneInchGap: boolean,
  avoidBlockingTerrain = false
): ActionLegalResult {
  const unit = state.units[movedUnitId];
  if (!unit) {
    return { ok: false, reason: "Unit does not exist." };
  }
  const moved = withUnitPosition(unit, movedTo);
  if (avoidBlockingTerrain) {
    for (const feature of state.board.features) {
      if (feature.kind !== "blocking") {
        continue;
      }
      for (const movedModel of activeModels(moved)) {
        if (circleIntersectsRect(movedModel.pos, movedModel.baseRadius, feature.rect)) {
          return { ok: false, reason: "Move would overlap blocking terrain." };
        }
      }
    }
  }
  for (const other of Object.values(state.units)) {
    if (other.id === moved.id || other.modelsRemaining <= 0) {
      continue;
    }
    const movedJoinedIds = joinedIndependentCharacterIds(unit);
    const otherJoinedIds = joinedIndependentCharacterIds(other);
    const joinedPair =
      moved.joinedToUnitId === other.id ||
      other.joinedToUnitId === moved.id ||
      movedJoinedIds.includes(other.id) ||
      otherJoinedIds.includes(moved.id);
    if (joinedPair) {
      continue;
    }
    const enemy = other.ownerId !== moved.ownerId;
    for (const movedModel of activeModels(moved)) {
      for (const otherModel of activeModels(other)) {
        const a = { x: movedModel.pos.x, y: movedModel.pos.y, baseRadius: movedModel.baseRadius };
        const b = { x: otherModel.pos.x, y: otherModel.pos.y, baseRadius: otherModel.baseRadius };
        if (isModelOverlap(a, b)) {
          return { ok: false, reason: "Move would overlap another model." };
        }
        if (enforceEnemyOneInchGap && enemy && modelEdgeDistance(a, b) < 1 - 1e-6) {
          return { ok: false, reason: "Move would end within 1\" of an enemy model outside assault." };
        }
      }
    }
  }
  return { ok: true };
}

interface MoveLayoutModel {
  id: string;
  baseRadius: number;
  startPos: { x: number; y: number };
  desiredPos: { x: number; y: number };
}

interface PlacedMoveModel {
  id: string;
  baseRadius: number;
  pos: { x: number; y: number };
}

interface StaticObstacleModel {
  pos: { x: number; y: number };
  baseRadius: number;
  enemy: boolean;
}

function pointKey(point: { x: number; y: number }): string {
  return `${point.x.toFixed(4)}:${point.y.toFixed(4)}`;
}

function averagePoint(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  if (points.length === 0) {
    return { x: 0, y: 0 };
  }
  const total = points.reduce(
    (acc, point) => ({
      x: acc.x + point.x,
      y: acc.y + point.y
    }),
    { x: 0, y: 0 }
  );
  return {
    x: total.x / points.length,
    y: total.y / points.length
  };
}

interface MoveLayoutCandidateConfig {
  angleOffsets: readonly number[];
  anchorAngleOffsets: readonly number[];
  interpolationStep: number;
  localSearchRadius: number;
  localRingStep: number;
  radialRingStep: number;
  maxAnchorSources: number;
}

function collectModelMoveCandidates(
  model: MoveLayoutModel,
  placed: PlacedMoveModel[],
  maxDistance: number,
  config: MoveLayoutCandidateConfig
): Array<{ x: number; y: number }> {
  const candidates: Array<{ x: number; y: number }> = [];
  const seen = new Set<string>();
  const push = (point: { x: number; y: number }): void => {
    const key = pointKey(point);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(point);
  };

  const baseAngle = Math.atan2(model.desiredPos.y - model.startPos.y, model.desiredPos.x - model.startPos.x);
  push({ ...model.desiredPos });
  for (let factor = 1; factor >= 0; factor -= config.interpolationStep) {
    push({
      x: model.startPos.x + (model.desiredPos.x - model.startPos.x) * factor,
      y: model.startPos.y + (model.desiredPos.y - model.startPos.y) * factor
    });
  }
  const localSearchRadius = Math.min(maxDistance, config.localSearchRadius);
  for (let ring = config.localRingStep; ring <= localSearchRadius + 1e-6; ring += config.localRingStep) {
    for (const offset of config.angleOffsets) {
      const angle = baseAngle + offset;
      push({
        x: model.desiredPos.x + Math.cos(angle) * ring,
        y: model.desiredPos.y + Math.sin(angle) * ring
      });
    }
  }
  for (let ring = maxDistance; ring >= 0; ring -= config.radialRingStep) {
    for (const offset of config.angleOffsets) {
      const angle = baseAngle + offset;
      push({
        x: model.startPos.x + Math.cos(angle) * ring,
        y: model.startPos.y + Math.sin(angle) * ring
      });
    }
  }

  const anchorSources =
    placed.length <= config.maxAnchorSources
      ? placed
      : placed
          .slice()
          .sort(
            (a, b) =>
              distance(a.pos, model.desiredPos) - distance(b.pos, model.desiredPos) ||
              a.id.localeCompare(b.id)
          )
          .slice(0, config.maxAnchorSources);
  for (const anchor of anchorSources) {
    const anchorRing = anchor.baseRadius + model.baseRadius + 0.02;
    const anchorAngle = Math.atan2(model.desiredPos.y - anchor.pos.y, model.desiredPos.x - anchor.pos.x);
    for (const offset of config.anchorAngleOffsets) {
      const angle = anchorAngle + offset;
      push({
        x: anchor.pos.x + Math.cos(angle) * anchorRing,
        y: anchor.pos.y + Math.sin(angle) * anchorRing
      });
    }
  }

  push({ ...model.startPos });
  return candidates;
}

function resolveMoveLayoutForCenter(
  state: GameState,
  unitId: string,
  center: { x: number; y: number },
  options: Required<ResolveMoveDestinationOptions>,
  ignoredUnitIds: Set<string>
): PlacedMoveModel[] | null {
  const unit = state.units[unitId];
  if (!unit) {
    return null;
  }
  const maxDistance = options.maxDistance;
  const candidateConfig: MoveLayoutCandidateConfig = options.fastPreview
    ? {
        angleOffsets: MOVE_DESTINATION_FAST_ANGLE_OFFSETS_RADIANS,
        anchorAngleOffsets: MOVE_DESTINATION_FAST_ANCHOR_OFFSETS_RADIANS,
        interpolationStep: 0.34,
        localSearchRadius: 1,
        localRingStep: 1,
        radialRingStep: 2,
        maxAnchorSources: 2
      }
    : {
        angleOffsets: MOVE_DESTINATION_ANGLE_OFFSETS_RADIANS,
        anchorAngleOffsets: MOVE_DESTINATION_ANCHOR_OFFSETS_RADIANS,
        interpolationStep: 0.2,
        localSearchRadius: 1.5,
        localRingStep: 0.5,
        radialRingStep: 1,
        maxAnchorSources: 4
      };
  const blockingRects = options.avoidBlockingTerrain
    ? state.board.features.filter((feature) => feature.kind === "blocking").map((feature) => feature.rect)
    : [];
  const maxUnitBaseRadius = unit.models.reduce((best, model) => Math.max(best, model.baseRadius), 0);
  const obstacleCullRadius = distance(unit.pos, center) + maxDistance + maxUnitBaseRadius + 2;
  const staticObstacles: StaticObstacleModel[] = [];
  for (const otherUnit of Object.values(state.units)) {
    if (ignoredUnitIds.has(otherUnit.id) || otherUnit.modelsRemaining <= 0) {
      continue;
    }
    const enemy = otherUnit.ownerId !== unit.ownerId;
    for (const otherModel of activeModels(otherUnit)) {
      const dStart = distance(otherModel.pos, unit.pos);
      const dCenter = distance(otherModel.pos, center);
      if (Math.min(dStart, dCenter) > obstacleCullRadius + otherModel.baseRadius) {
        continue;
      }
      staticObstacles.push({
        pos: otherModel.pos,
        baseRadius: otherModel.baseRadius,
        enemy
      });
    }
  }
  const planned = unit.models.map(
    (model): MoveLayoutModel => ({
      id: model.id,
      baseRadius: model.baseRadius,
      startPos: { ...model.pos },
      desiredPos: {
        x: model.pos.x + (center.x - unit.pos.x),
        y: model.pos.y + (center.y - unit.pos.y)
      }
    })
  );
  const plannedById = new Map(planned.map((model) => [model.id, model]));

  const canPlace = (model: MoveLayoutModel, candidate: { x: number; y: number }, placed: PlacedMoveModel[]): boolean => {
    if (distance(model.startPos, candidate) > maxDistance + 1e-6) {
      return false;
    }
    if (candidate.x < 0 || candidate.y < 0 || candidate.x > state.board.width || candidate.y > state.board.height) {
      return false;
    }
    if (unit.models.length > 1) {
      const placedIds = new Set(placed.map((entry) => entry.id));
      const coherentWithPlaced = placed.some((other) => distance(candidate, other.pos) <= MODEL_COHERENCY_LINK_INCHES + 1e-6);
      const coherentWithPending = planned.some(
        (other) =>
          other.id !== model.id &&
          !placedIds.has(other.id) &&
          distance(candidate, other.desiredPos) <= MODEL_COHERENCY_LINK_INCHES + 1e-6
      );
      const coherent = coherentWithPlaced || coherentWithPending;
      if (!coherent) {
        return false;
      }
    }
    for (const placedModel of placed) {
      const minDistance = model.baseRadius + placedModel.baseRadius;
      if (distance(candidate, placedModel.pos) < minDistance - 1e-6) {
        return false;
      }
    }
    for (const rect of blockingRects) {
      if (circleIntersectsRect(candidate, model.baseRadius, rect)) {
        return false;
      }
    }
    for (const obstacle of staticObstacles) {
      const minDistance = model.baseRadius + obstacle.baseRadius;
      const centerDistance = distance(candidate, obstacle.pos);
      if (centerDistance < minDistance - 1e-6) {
        return false;
      }
      if (options.enforceEnemyOneInchGap && obstacle.enemy && centerDistance - minDistance < 1 - 1e-6) {
        return false;
      }
    }
    return true;
  };

  const placeWithOrder = (order: MoveLayoutModel[]): PlacedMoveModel[] | null => {
    const placed: PlacedMoveModel[] = [];
    for (const model of order) {
      const candidates = collectModelMoveCandidates(model, placed, maxDistance, candidateConfig);
      let best: { x: number; y: number } | null = null;
      let bestDesiredGap = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        if (!canPlace(model, candidate, placed)) {
          continue;
        }
        const desiredGap = distance(candidate, model.desiredPos);
        if (
          desiredGap < bestDesiredGap - 1e-6 ||
          (Math.abs(desiredGap - bestDesiredGap) <= 1e-6 &&
            (best === null || candidate.x < best.x || (Math.abs(candidate.x - best.x) <= 1e-6 && candidate.y < best.y)))
        ) {
          best = candidate;
          bestDesiredGap = desiredGap;
        }
      }
      if (!best) {
        return null;
      }
      placed.push({ id: model.id, baseRadius: model.baseRadius, pos: best });
    }
    return placed;
  };

  const centerOrder = planned
    .slice()
    .sort(
      (a, b) =>
        distance(a.desiredPos, center) - distance(b.desiredPos, center) ||
        a.id.localeCompare(b.id)
    );
  const idOrder = planned.slice().sort((a, b) => a.id.localeCompare(b.id));
  const placed = placeWithOrder(centerOrder) ?? placeWithOrder(idOrder);
  if (!placed) {
    return null;
  }

  const byId = new Map(placed.map((model) => [model.id, model]));
  return unit.models.map((model) => {
    const resolved = byId.get(model.id);
    const fallback = plannedById.get(model.id);
    return resolved ?? { id: model.id, baseRadius: model.baseRadius, pos: { ...(fallback?.startPos ?? model.pos) } };
  });
}

/**
 * Resolves a requested move destination to the nearest legal endpoint within the unit's move allowance.
 * The search is deterministic and also computes per-model placement used for "liquid" movement previews.
 */
export function resolveMoveDestination(
  state: GameState,
  requestedUnitId: string,
  requestedTo: { x: number; y: number },
  options: ResolveMoveDestinationOptions = {}
): ResolvedMoveDestination {
  const unitId = resolveJoinedHostUnitId(state, requestedUnitId);
  const unit = state.units[unitId];
  if (!unit) {
    return { to: { ...requestedTo }, adjusted: false, legal: false };
  }
  if (!isFinitePoint(requestedTo)) {
    return {
      to: { ...unit.pos },
      adjusted: true,
      legal: true,
      models: unit.models.map((model) => ({ ...model, pos: { ...model.pos } }))
    };
  }

  const resolvedOptions: Required<ResolveMoveDestinationOptions> = {
    maxDistance: options.maxDistance ?? MOVE_DISTANCE_CAP_INCHES,
    enforceEnemyOneInchGap: options.enforceEnemyOneInchGap ?? true,
    avoidBlockingTerrain: options.avoidBlockingTerrain ?? true,
    fastPreview: options.fastPreview ?? false
  };
  const clampedTo = clampMoveDistance(unit.pos, requestedTo, resolvedOptions.maxDistance);
  const directPlacementCheck = validateNoOverlapAndEnemyGap(
    state,
    unitId,
    clampedTo,
    resolvedOptions.enforceEnemyOneInchGap,
    resolvedOptions.avoidBlockingTerrain
  );
  if (directPlacementCheck.ok) {
    const dx = clampedTo.x - unit.pos.x;
    const dy = clampedTo.y - unit.pos.y;
    return {
      to: { ...clampedTo },
      adjusted: false,
      legal: true,
      models: unit.models.map((model) => ({
        ...model,
        pos: {
          x: model.pos.x + dx,
          y: model.pos.y + dy
        }
      }))
    };
  }

  const ignoredUnitIds = new Set<string>([unit.id]);
  for (const joinedIcId of joinedIndependentCharacterIds(unit)) {
    ignoredUnitIds.add(joinedIcId);
  }
  if (unit.joinedToUnitId) {
    ignoredUnitIds.add(unit.joinedToUnitId);
  }

  const centerCandidates: Array<{ x: number; y: number }> = [];
  const seen = new Set<string>();
  const pushCenterCandidate = (candidate: { x: number; y: number }): void => {
    const key = pointKey(candidate);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    centerCandidates.push(candidate);
  };
  pushCenterCandidate(clampedTo);
  pushCenterCandidate({
    x: Math.max(0, Math.min(state.board.width, clampedTo.x)),
    y: Math.max(0, Math.min(state.board.height, clampedTo.y))
  });
  const baseAngle = Math.atan2(clampedTo.y - unit.pos.y, clampedTo.x - unit.pos.x);
  const centerInterpolationStep = resolvedOptions.fastPreview ? 0.2 : 0.05;
  for (let factor = 0.95; factor >= 0; factor -= centerInterpolationStep) {
    pushCenterCandidate({
      x: unit.pos.x + (clampedTo.x - unit.pos.x) * factor,
      y: unit.pos.y + (clampedTo.y - unit.pos.y) * factor
    });
  }
  const localSearchRadius = Math.min(resolvedOptions.maxDistance, resolvedOptions.fastPreview ? 1 : 1.5);
  const localRingStep = resolvedOptions.fastPreview ? 1 : 0.5;
  const radialRingStep = resolvedOptions.fastPreview ? 2 : 1;
  const centerAngles = resolvedOptions.fastPreview
    ? MOVE_DESTINATION_FAST_ANGLE_OFFSETS_RADIANS
    : MOVE_DESTINATION_ANGLE_OFFSETS_RADIANS;
  for (let ring = localRingStep; ring <= localSearchRadius + 1e-6; ring += localRingStep) {
    for (const offset of centerAngles) {
      const angle = baseAngle + offset;
      pushCenterCandidate({
        x: clampedTo.x + Math.cos(angle) * ring,
        y: clampedTo.y + Math.sin(angle) * ring
      });
    }
  }
  for (let ring = resolvedOptions.maxDistance; ring >= 0; ring -= radialRingStep) {
    for (const offset of centerAngles) {
      const angle = baseAngle + offset;
      pushCenterCandidate({
        x: unit.pos.x + Math.cos(angle) * ring,
        y: unit.pos.y + Math.sin(angle) * ring
      });
    }
  }
  pushCenterCandidate({ ...unit.pos });

  let best:
    | {
        to: { x: number; y: number };
        placed: PlacedMoveModel[];
        cursorGap: number;
        moveDistance: number;
      }
    | null = null;
  for (const centerCandidate of centerCandidates) {
    const placed = resolveMoveLayoutForCenter(state, unitId, centerCandidate, resolvedOptions, ignoredUnitIds);
    if (!placed) {
      continue;
    }
    const center = averagePoint(placed.map((model) => model.pos));
    const cursorGap = distance(center, clampedTo);
    const moveDistance = distance(center, unit.pos);
    if (
      best === null ||
      cursorGap < best.cursorGap - 1e-6 ||
      (Math.abs(cursorGap - best.cursorGap) <= 1e-6 &&
        (moveDistance > best.moveDistance + 1e-6 ||
          (Math.abs(moveDistance - best.moveDistance) <= 1e-6 &&
            (center.x < best.to.x || (Math.abs(center.x - best.to.x) <= 1e-6 && center.y < best.to.y)))))
    ) {
      best = {
        to: center,
        placed,
        cursorGap,
        moveDistance
      };
    }
    if (best && best.cursorGap <= 0.05) {
      break;
    }
  }

  if (!best) {
    const noMoveLegal = distance(clampedTo, unit.pos) <= 1e-6;
    return {
      to: { ...unit.pos },
      adjusted: distance(unit.pos, clampedTo) > 1e-6,
      legal: noMoveLegal,
      models: unit.models.map((model) => ({ ...model, pos: { ...model.pos } }))
    };
  }

  const placedById = new Map(best.placed.map((model) => [model.id, model]));
  const resolvedModels = unit.models.map((model) => {
    const placed = placedById.get(model.id);
    return {
      ...model,
      pos: placed ? { ...placed.pos } : { ...model.pos }
    };
  });
  const movedDistance = distance(best.to, unit.pos);
  return {
    to: { ...best.to },
    adjusted: distance(best.to, clampedTo) > 1e-6,
    legal: movedDistance > 1e-6 || distance(clampedTo, unit.pos) <= 1e-6,
    models: resolvedModels
  };
}

export function isActionLegal(state: GameState, action: Action): ActionLegalResult {
  action = normalizeActionForJoinedIndependentCharacters(state, action);

  if (state.gameOutcome) {
    return { ok: false, reason: "Game has ended." };
  }

  if (state.pendingWoundAllocation) {
    const pending = state.pendingWoundAllocation;
    if (action.type === "AllocateWound") {
      const validPoolEntry = pending.allocationPool.some(
        (entry) => entry.unitId === action.targetId && entry.modelId === action.modelId
      );
      if (!validPoolEntry) {
        return { ok: false, reason: "AllocateWound model is not part of the pending wound-allocation pool." };
      }
      const targetUnit = state.units[action.targetId];
      if (!targetUnit) {
        return { ok: false, reason: "AllocateWound target unit does not exist." };
      }
      if (targetUnit.ownerId !== pending.controllerPlayerId) {
        return { ok: false, reason: "AllocateWound model is not controlled by the pending allocation player." };
      }
      const allocationIndex = pending.allocatedModelRefs.length;
      if (allocationIndex >= pending.pendingWounds.length) {
        return { ok: false, reason: "All pending wounds are already allocated." };
      }
      const poolSize = Math.max(1, pending.allocationPool.length);
      const allocationPass = Math.floor(allocationIndex / poolSize);
      const key = modelAllocationKey(action.targetId, action.modelId);
      const allocatedCountByModel = new Map<string, number>();
      for (const allocated of pending.allocatedModelRefs) {
        const allocatedKey = modelAllocationKey(allocated.unitId, allocated.modelId);
        allocatedCountByModel.set(allocatedKey, (allocatedCountByModel.get(allocatedKey) ?? 0) + 1);
      }
      const currentCount = allocatedCountByModel.get(key) ?? 0;
      if (currentCount !== allocationPass) {
        return { ok: false, reason: "AllocateWound must follow one-model-per-pass round-robin allocation." };
      }
      return { ok: true };
    }

    if (action.type === "SelectUnit") {
      if (!state.units[action.unitId]) {
        return { ok: false, reason: "Unit does not exist." };
      }
      const selectable = pending.allocationPool.some((entry) => entry.unitId === action.unitId);
      if (!selectable) {
        return { ok: false, reason: "Resolve pending wound allocation on the target unit first." };
      }
      return { ok: true };
    }

    if (action.type === "ClearSelection") {
      return { ok: true };
    }

    return { ok: false, reason: "Pending wound allocation must be resolved before other actions." };
  }

  if (state.pendingAdvance) {
    if (action.type === "ResolveAdvance") {
      const pending = state.pendingAdvance;
      if (state.phase !== "shooting") {
        return { ok: false, reason: "ResolveAdvance is only legal during shooting phase." };
      }
      if (pending.unitId !== action.unitId) {
        return { ok: false, reason: "ResolveAdvance unit does not match pending advance." };
      }
      const unit = state.units[action.unitId];
      if (!unit) {
        return { ok: false, reason: "Unit does not exist." };
      }
      if (unit.ownerId !== state.activePlayerId) {
        return { ok: false, reason: "Unit is not controlled by the active player." };
      }
      if (unit.modelsRemaining <= 0) {
        return { ok: false, reason: "Unit has no remaining models." };
      }
      if (!isFinitePoint(action.to)) {
        return { ok: false, reason: "Destination is not finite." };
      }
      if (action.to.x < 0 || action.to.y < 0 || action.to.x > state.board.width || action.to.y > state.board.height) {
        return { ok: false, reason: "Destination is outside board bounds." };
      }
      const clampedTo = clampMoveDistance(unit.pos, action.to, pending.maxDistance);
      const overlapAndGapCheck = validateNoOverlapAndEnemyGap(state, action.unitId, clampedTo, true, true);
      if (!overlapAndGapCheck.ok) {
        return overlapAndGapCheck;
      }
      return { ok: true };
    }
    if (action.type === "SelectUnit") {
      if (!state.units[action.unitId]) {
        return { ok: false, reason: "Unit does not exist." };
      }
      if (action.unitId !== state.pendingAdvance.unitId) {
        return { ok: false, reason: "Advance move must be resolved immediately." };
      }
      return { ok: true };
    }
    return { ok: false, reason: "Advance move must be resolved immediately." };
  }

  if (action.type === "SelectUnit") {
    return state.units[action.unitId] ? { ok: true } : { ok: false, reason: "Unit does not exist." };
  }

  if (action.type === "ClearSelection") {
    return { ok: true };
  }

  if (action.type === "EndPhase") {
    if (state.phase !== "assault") {
      return { ok: true };
    }

    const subphase = assaultSubphase(state);
    if (subphase === "defender_reaction") {
      return { ok: false, reason: "Defender reaction is fully automated." };
    }
    if (subphase === "charge") {
      if (state.pendingCharge) {
        return { ok: false, reason: "Resolve pending charge before ending charge subphase." };
      }
      if (state.pendingConsolidation) {
        return { ok: false, reason: "Resolve pending consolidation first." };
      }
      return { ok: true };
    }

    if (state.pendingCharge) {
      return { ok: false, reason: "Resolve pending charge before ending assault phase." };
    }
    if (state.pendingMelee) {
      return { ok: false, reason: "Resolve pending melee before ending assault phase." };
    }
    if (state.pendingConsolidation) {
      return { ok: false, reason: "Resolve pending consolidation first." };
    }
    if (hasUnresolvedActivePlayerFight(state)) {
      return { ok: false, reason: "All active-player fights must be resolved before ending assault phase." };
    }
    return { ok: true };
  }

  if (action.type === "ResolveShooting") {
    if (state.phase !== "shooting") {
      return { ok: false, reason: "ResolveShooting is only legal during shooting phase." };
    }
    if (!state.pendingShooting) {
      return { ok: false, reason: "No pending shooting declaration." };
    }
    if (state.pendingShooting.attackerId !== action.attackerId) {
      return { ok: false, reason: "ResolveShooting attacker does not match pending declaration." };
    }
    return { ok: true };
  }

  if (action.type === "SetUnitShootingMode") {
    if (state.phase !== "shooting") {
      return { ok: false, reason: "SetUnitShootingMode is only legal during shooting phase." };
    }
    const unit = state.units[action.unitId];
    if (!unit) {
      return { ok: false, reason: "Unit does not exist." };
    }
    if (unit.ownerId !== state.activePlayerId) {
      return { ok: false, reason: "Unit is not controlled by the active player." };
    }
    if (unit.modelsRemaining <= 0) {
      return { ok: false, reason: "Unit has no remaining models." };
    }
    if (unit.status.hasShot) {
      return { ok: false, reason: "Unit already shot this turn." };
    }
    if (state.pendingShooting) {
      return { ok: false, reason: "Resolve pending shooting before changing shooting mode." };
    }
    if (action.mode === "sidearm") {
      if (unit.unitDefId !== "sm_tactical_squad_aobr") {
        return { ok: false, reason: "Only tactical squads currently support sidearm shooting mode." };
      }
      const hasSidearmOption = activeModels(unit).some((model) => {
        const baseWeapon = model.rangedWeapon ?? unit.weapon;
        return baseWeapon.id === "w_boltgun" && baseWeapon.type === "rapid_fire";
      });
      if (!hasSidearmOption) {
        return { ok: false, reason: "Unit has no sidearm shooting option." };
      }
    }
    return { ok: true };
  }

  if (action.type === "SetUnitWeaponProfile") {
    if (state.phase !== "shooting") {
      return { ok: false, reason: "SetUnitWeaponProfile is only legal during shooting phase." };
    }
    const unit = state.units[action.unitId];
    if (!unit) {
      return { ok: false, reason: "Unit does not exist." };
    }
    if (unit.ownerId !== state.activePlayerId) {
      return { ok: false, reason: "Unit is not controlled by the active player." };
    }
    if (unit.modelsRemaining <= 0) {
      return { ok: false, reason: "Unit has no remaining models." };
    }
    if (unit.status.hasShot) {
      return { ok: false, reason: "Unit already shot this turn." };
    }
    if (state.pendingShooting) {
      return { ok: false, reason: "Resolve pending shooting before changing weapon profile." };
    }
    if (state.pendingAdvance) {
      return { ok: false, reason: "Resolve pending advance before changing weapon profile." };
    }
    if (action.slotId !== "w_missile_launcher") {
      return { ok: false, reason: "Unsupported weapon profile slot." };
    }
    if (action.profileId !== "frag" && action.profileId !== "krak") {
      return { ok: false, reason: "Unsupported missile launcher profile." };
    }
    if (unit.unitDefId !== "sm_tactical_squad_aobr") {
      return { ok: false, reason: "Only tactical squads currently support missile profile selection." };
    }
    const hasMissileLauncher = activeModels(unit).some(
      (model) => model.rangedWeapon?.id === "w_missile_launcher_frag" || model.rangedWeapon?.id === "w_missile_launcher_krak"
    );
    if (!hasMissileLauncher) {
      return { ok: false, reason: "Unit has no missile launcher profile option." };
    }
    return { ok: true };
  }

  if (action.type === "ConsolidateUnit") {
    if (state.phase !== "assault") {
      return { ok: false, reason: "ConsolidateUnit is only legal during assault phase." };
    }
    const pending = state.pendingConsolidation;
    if (!pending) {
      return { ok: false, reason: "No pending consolidation." };
    }
    if (pending.unitId !== action.unitId) {
      return { ok: false, reason: "ConsolidateUnit unit does not match pending consolidation." };
    }
    const unit = state.units[action.unitId];
    if (!unit) {
      return { ok: false, reason: "Unit does not exist." };
    }
    if (unit.modelsRemaining <= 0) {
      return { ok: false, reason: "Unit has no remaining models." };
    }
    if (unit.vehicleState?.isWalker && (unit.vehicleState.stunned || unit.vehicleState.immobilized)) {
      return { ok: false, reason: "Stunned or immobilized walkers cannot consolidate." };
    }
    if (!isFinitePoint(action.to)) {
      return { ok: false, reason: "Destination is not finite." };
    }
    if (action.to.x < 0 || action.to.y < 0 || action.to.x > state.board.width || action.to.y > state.board.height) {
      return { ok: false, reason: "Destination is outside board bounds." };
    }
    const d = distance(unit.pos, action.to);
    if (d > pending.maxDistance) {
      return { ok: false, reason: `Consolidation exceeds ${pending.maxDistance}" maximum.` };
    }
    if (d <= 1e-6) {
      return { ok: true };
    }
    const overlapCheck = validateNoOverlapAndEnemyGap(state, action.unitId, action.to, false);
    if (!overlapCheck.ok) {
      return overlapCheck;
    }
    return { ok: true };
  }

  if (action.type === "JoinIndependentCharacter") {
    if (state.phase !== "movement") {
      return { ok: false, reason: "JoinIndependentCharacter is only legal during movement phase." };
    }
    const ic = state.units[action.icUnitId];
    const target = state.units[action.unitId];
    if (!ic || !target) {
      return { ok: false, reason: "Independent character or target unit does not exist." };
    }
    if (!isIndependentCharacterUnit(state, ic.id)) {
      return { ok: false, reason: "Selected unit is not an independent character." };
    }
    if (ic.joinedToUnitId) {
      return { ok: false, reason: "Independent character is already joined to a unit." };
    }
    if (ic.ownerId !== state.activePlayerId) {
      return { ok: false, reason: "Independent character is not controlled by the active player." };
    }
    if (target.ownerId !== ic.ownerId) {
      return { ok: false, reason: "Independent character may only join a friendly unit." };
    }
    if (target.id === ic.id) {
      return { ok: false, reason: "Independent character cannot join itself." };
    }
    if (target.modelsRemaining <= 1) {
      return { ok: false, reason: "Independent character cannot join a single-model unit in this milestone." };
    }
    if (target.vehicleState) {
      return { ok: false, reason: "Independent character cannot join vehicles in this milestone." };
    }
    if (ic.status.locked || target.status.locked) {
      return { ok: false, reason: "Independent character cannot join units locked in combat." };
    }
    if (ic.status.fallingBack || target.status.fallingBack) {
      return { ok: false, reason: "Independent character cannot join while falling back." };
    }
    if (minModelEdgeDistance(ic, target) > 2 + 1e-6) {
      return { ok: false, reason: "Independent character must be within 2\" coherency distance to join." };
    }
    return { ok: true };
  }

  if (action.type === "LeaveIndependentCharacter") {
    if (state.phase !== "movement") {
      return { ok: false, reason: "LeaveIndependentCharacter is only legal during movement phase." };
    }
    const ic = state.units[action.icUnitId];
    if (!ic) {
      return { ok: false, reason: "Independent character does not exist." };
    }
    if (!isIndependentCharacterUnit(state, ic.id)) {
      return { ok: false, reason: "Selected unit is not an independent character." };
    }
    if (!ic.joinedToUnitId) {
      return { ok: false, reason: "Independent character is not currently joined to a unit." };
    }
    if (ic.selectionLockedToHostUntilMovement) {
      return { ok: false, reason: "Independent character cannot leave the unit until its next movement phase." };
    }
    const host = state.units[ic.joinedToUnitId];
    if (!host) {
      return { ok: false, reason: "Joined host unit no longer exists." };
    }
    if (ic.ownerId !== state.activePlayerId) {
      return { ok: false, reason: "Independent character is not controlled by the active player." };
    }
    if (ic.status.locked || host.status.locked) {
      return { ok: false, reason: "Independent character cannot leave units locked in combat." };
    }
    if (ic.status.fallingBack || host.status.fallingBack) {
      return { ok: false, reason: "Independent character cannot leave while falling back." };
    }
    return { ok: true };
  }

  if (action.type === "ResolveCharge") {
    if (state.phase !== "assault") {
      return { ok: false, reason: "ResolveCharge is only legal during assault phase." };
    }
    if (assaultSubphase(state) !== "charge") {
      return { ok: false, reason: "ResolveCharge is only legal during charge subphase." };
    }
    if (state.pendingConsolidation) {
      return { ok: false, reason: "Resolve pending consolidation first." };
    }
    if (!state.pendingCharge) {
      return { ok: false, reason: "No pending charge declaration." };
    }
    if (state.pendingCharge.chargerId !== action.chargerId) {
      return { ok: false, reason: "ResolveCharge charger does not match pending declaration." };
    }
    return { ok: true };
  }

  if (action.type === "ResolveMelee") {
    if (state.phase !== "assault") {
      return { ok: false, reason: "ResolveMelee is only legal during assault phase." };
    }
    if (assaultSubphase(state) !== "fight") {
      return { ok: false, reason: "ResolveMelee is only legal during fight subphase." };
    }
    if (state.pendingConsolidation) {
      return { ok: false, reason: "Resolve pending consolidation first." };
    }
    const attacker = state.units[action.attackerId];
    if (!attacker) {
      return { ok: false, reason: "Attacker unit does not exist." };
    }
    if (attacker.ownerId !== state.activePlayerId) {
      return { ok: false, reason: "Unit is not controlled by the active player." };
    }
    if (attacker.modelsRemaining <= 0) {
      return { ok: false, reason: "Unit has no remaining models." };
    }
    if (attacker.status.hasFought) {
      return { ok: false, reason: "Unit has already fought this assault phase." };
    }

    if (!attacker.status.locked) {
      return { ok: false, reason: "Unit is not locked in combat." };
    }

    const hasEngagedEnemy = attacker.engagedWith.some((enemyId) => {
      const enemy = state.units[enemyId];
      return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== attacker.ownerId);
    });
    if (!hasEngagedEnemy) {
      return { ok: false, reason: "Locked unit has no engaged enemy to fight." };
    }
    return { ok: true };
  }

  if (action.type === "AllocateWound") {
    return { ok: false, reason: "No pending wound allocation." };
  }

  if (action.type === "ResolveAdvance") {
    return { ok: false, reason: "No pending advance declaration." };
  }

  let actorId: string;
  if (action.type === "MoveUnit" || action.type === "DeclareAdvance") {
    actorId = action.unitId;
  } else if (action.type === "DeclareShooting") {
    actorId = action.attackerId;
  } else if (action.type === "DeclareCharge") {
    actorId = action.chargerId;
  } else {
    return { ok: false, reason: "Action requires pending context that is currently unavailable." };
  }
  const actor = state.units[actorId];
  if (!actor) {
    return { ok: false, reason: "Unit does not exist." };
  }

  if (actor.ownerId !== state.activePlayerId) {
    return { ok: false, reason: "Unit is not controlled by the active player." };
  }

  if (actor.modelsRemaining <= 0) {
    return { ok: false, reason: "Unit has no remaining models." };
  }

  if (actor.isIndependentCharacter && actor.joinedToUnitId) {
    return { ok: false, reason: "Joined independent characters act as part of their host unit." };
  }

  if (action.type === "MoveUnit") {
    if (state.phase !== "movement") {
      return { ok: false, reason: "MoveUnit is only legal during movement phase." };
    }
    if (actor.isIndependentCharacter && actor.joinedToUnitId && actor.selectionLockedToHostUntilMovement) {
      return { ok: false, reason: "Joined independent character cannot move independently until its next movement phase." };
    }

    if (actor.status.hasMoved) {
      return { ok: false, reason: "Unit has already moved this movement phase." };
    }

    if (actor.status.fallingBack) {
      return { ok: false, reason: "Falling back units cannot make normal moves." };
    }
    if (actor.status.locked) {
      return { ok: false, reason: "Locked units cannot make normal moves." };
    }
    if (actor.vehicleState?.stunned) {
      return { ok: false, reason: "Stunned vehicles cannot move this turn." };
    }
    if (actor.vehicleState?.immobilized) {
      return { ok: false, reason: "Immobilized vehicles cannot move." };
    }
    const joinedIcBlocked = joinedIndependentCharacterIds(actor).some((icId) => {
      const ic = state.units[icId];
      return Boolean(ic && (ic.status.fallingBack || ic.status.locked));
    });
    if (joinedIcBlocked) {
      return { ok: false, reason: "A joined independent character cannot move due to fallback or lock state." };
    }

    if (!isFinitePoint(action.to)) {
      return { ok: false, reason: "Destination is not finite." };
    }

    if (action.to.x < 0 || action.to.y < 0 || action.to.x > state.board.width || action.to.y > state.board.height) {
      return { ok: false, reason: "Destination is outside board bounds." };
    }

    const clampedTo = clampMoveDistance(actor.pos, action.to, MOVE_DISTANCE_CAP_INCHES);
    const overlapAndGapCheck = validateNoOverlapAndEnemyGap(state, action.unitId, clampedTo, true, true);
    if (overlapAndGapCheck.ok) {
      return { ok: true };
    }

    const resolvedMove = resolveMoveDestination(state, action.unitId, action.to, {
      maxDistance: MOVE_DISTANCE_CAP_INCHES,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });
    if (!resolvedMove.legal) {
      return overlapAndGapCheck;
    }

    return { ok: true };
  }

  if (action.type === "DeclareAdvance") {
    if (state.phase !== "shooting") {
      return { ok: false, reason: "DeclareAdvance is only legal during shooting phase." };
    }

    if (state.pendingShooting) {
      return { ok: false, reason: "Resolve pending shooting before advancing." };
    }

    if (actor.status.hasShot) {
      return { ok: false, reason: "Unit already acted in shooting phase." };
    }

    if (actor.status.hasRun) {
      return { ok: false, reason: "Unit has already advanced this turn." };
    }

    if (actor.status.fallingBack) {
      return { ok: false, reason: "Falling back units cannot advance." };
    }

    if (actor.status.locked) {
      return { ok: false, reason: "Locked units cannot advance." };
    }
    if (actor.vehicleState?.stunned) {
      return { ok: false, reason: "Stunned vehicles cannot move this turn." };
    }
    if (actor.vehicleState?.immobilized) {
      return { ok: false, reason: "Immobilized vehicles cannot move." };
    }

    return { ok: true };
  }

  if (action.type === "DeclareShooting") {
    if (state.phase !== "shooting") {
      return { ok: false, reason: "DeclareShooting is only legal during shooting phase." };
    }

    if (actor.status.hasShot) {
      return { ok: false, reason: "Attacker already shot this turn." };
    }
    if (actor.vehicleState?.stunned || actor.vehicleState?.shaken) {
      return { ok: false, reason: "Vehicle may not shoot this turn." };
    }

    if (actor.status.fallingBack) {
      return { ok: false, reason: "Falling back units cannot shoot." };
    }

    if (actor.status.locked) {
      return { ok: false, reason: "Locked units cannot shoot." };
    }
    if (actor.status.hasRun) {
      return { ok: false, reason: "Units that advanced cannot shoot this phase." };
    }

    const target = state.units[action.targetId];
    if (!target) {
      return { ok: false, reason: "Target unit does not exist." };
    }

    if (target.ownerId === actor.ownerId) {
      return { ok: false, reason: "Cannot target a friendly unit." };
    }

    if (target.modelsRemaining <= 0) {
      return { ok: false, reason: "Target has no remaining models." };
    }
    if (target.isIndependentCharacter && target.joinedToUnitId) {
      return { ok: false, reason: "Cannot target a joined independent character separately." };
    }
    if (target.status.locked) {
      return { ok: false, reason: "Cannot target a unit locked in close combat." };
    }

    const shotDistance = minModelEdgeDistance(actor, target);
    if (shotDistance > maxRangeForAttack(actor)) {
      return { ok: false, reason: "Target is out of range." };
    }

    if (shotCountForAttackModelsVsTarget(actor, target) <= 0) {
      return { ok: false, reason: "Weapon cannot fire in current state." };
    }

    if (!hasLineOfSight(state, actor, target)) {
      return { ok: false, reason: "Line of sight is blocked by terrain." };
    }

    return { ok: true };
  }

  if (state.phase !== "assault") {
    return { ok: false, reason: "DeclareCharge is only legal during assault phase." };
  }
  if (assaultSubphase(state) !== "charge") {
    return { ok: false, reason: "DeclareCharge is only legal during charge subphase." };
  }

  if (state.pendingCharge || state.pendingMelee) {
    return { ok: false, reason: "Another assault sequence is already pending." };
  }
  if (state.pendingConsolidation) {
    return { ok: false, reason: "Resolve pending consolidation first." };
  }

  if (actor.status.hasCharged) {
    return { ok: false, reason: "Unit has already charged this turn." };
  }

  if (actor.status.fallingBack) {
    return { ok: false, reason: "Falling back units cannot charge." };
  }

  if (actor.status.locked) {
    return { ok: false, reason: "Locked units cannot declare new charges." };
  }
  if (actor.vehicleState?.stunned) {
    return { ok: false, reason: "Stunned vehicles cannot move this turn." };
  }
  if (actor.vehicleState?.immobilized) {
    return { ok: false, reason: "Immobilized vehicles cannot move." };
  }
  if (actor.status.hasRun) {
    return { ok: false, reason: "Units that advanced cannot charge this assault phase." };
  }
  if (actor.status.firedRapidFire && !actor.vehicleState?.isWalker) {
    return { ok: false, reason: "Units that fired rapid fire weapons cannot charge this assault phase." };
  }

  const targetId = resolveChargeTargetUnitId(state, action.targetId);
  const target = state.units[targetId];
  if (!target) {
    return { ok: false, reason: "Target unit does not exist." };
  }

  if (target.ownerId === actor.ownerId) {
    return { ok: false, reason: "Cannot charge a friendly unit." };
  }

  if (target.modelsRemaining <= 0) {
    return { ok: false, reason: "Target has no remaining models." };
  }
  if (target.status.fallingBack) {
    // TODO: rule_id=M4_CHARGE_VS_FALLING_BACK source_reference=BRB v5 assumption=falling back units are invalid charge targets in unit-level simplification expected_future_behavior=allow/deny based on exact v5 restrictions and fallback edge cases.
    return { ok: false, reason: "Cannot charge a falling back unit." };
  }

  const targetGroup = chargeTargetGroupUnit(state, target.id) ?? target;
  const shotTargetId = actor.status.shotTargetUnitId;
  if (shotTargetId) {
    const normalizedShotTargetId = resolveChargeTargetUnitId(state, shotTargetId);
    if (normalizedShotTargetId !== targetGroup.id) {
      return { ok: false, reason: "Units that fired may only assault the unit they shot this turn." };
    }
  }
  const needed = contactDistance(actor, targetGroup);
  if (needed > MAX_CHARGE_DISTANCE_INCHES) {
    return { ok: false, reason: `Target is beyond ${MAX_CHARGE_DISTANCE_INCHES}" charge range.` };
  }
  if (!hasAnyChargingModelPathToBaseContact(state, actor, targetGroup)) {
    return {
      ok: false,
      reason: "No charging model can reach base contact without crossing blocking terrain or another unit."
    };
  }

  return { ok: true };
}

export function enumerateLegalActions(state: GameState): Action[] {
  if (state.gameOutcome) {
    return [];
  }
  const actions: Action[] = [{ type: "EndPhase" }];
  if (state.selectedUnitId !== null) {
    actions.push({ type: "ClearSelection" });
  }
  for (const unitId of Object.keys(state.units)) {
    actions.push({ type: "SelectUnit", unitId });
  }
  return actions;
}

