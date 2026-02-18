import { distance } from "@aobr/shared";
import type { Action, ActionResult, Event, GameOutcome, GameState, ModelState, RulesRng, UnitState } from "./types";
import {
  MODEL_COHERENCY_LINK_INCHES,
  MODEL_BASE_RADIUS_INCHES,
  MOVE_DISTANCE_CAP_INCHES,
  MAX_CHARGE_DISTANCE_INCHES,
  PHASE_ORDER,
  activeModels,
  assaultCombatUnitIds,
  chargeTargetGroupUnit,
  allocateModelCasualties,
  blastScatterCenter,
  bestBlastTemplatePoint,
  blastTemplateHitCount,
  cloneState,
  coherencyComponents,
  closestModelPair,
  fallbackDestination,
  facingFromTranslation,
  flameTemplateResolution,
  meleeApForModel,
  meleeAttackCountForModel,
  meleeHitThreshold,
  meleeInitiativeForModel,
  meleeStrengthForModel,
  modelBallisticSkill,
  modelWeaponSkill,
  normalizeActionForJoinedIndependentCharacters,
  normalizeEngagementState,
  moveUnit,
  nextActivePlayerId,
  resetUnitForTurn,
  lineIntersectsRect,
  roll2D6,
  rollD6,
  shootingWeaponsForModel,
  minModelEdgeDistance,
  modelEdgeDistanceToUnit,
  shotCountForWeapon,
  targetCoverSave,
  toHitThreshold,
  unitLeadershipValue,
  expandUnitIdsWithJoinedGroupMembers,
  resolveJoinedHostUnitId,
  withUnitPosition,
  woundThreshold
} from "./core-helpers";
import { isActionLegal, resolveMoveDestination } from "./core-legality";

const MAX_PILE_IN_DISTANCE_INCHES = 6;
const MAX_DEFENDER_REACTION_DISTANCE_INCHES = 6;
const TURN_LIMIT_PER_PLAYER = 6;

function withModelsAndRecenter(unit: UnitState, models: ModelState[]): UnitState {
  if (models.length === 0) {
    return {
      ...unit,
      models: [],
      modelsRemaining: 0
    };
  }
  const { x, y } = models.reduce(
    (acc, model) => ({
      x: acc.x + model.pos.x,
      y: acc.y + model.pos.y
    }),
    { x: 0, y: 0 }
  );
  return {
    ...unit,
    models,
    modelsRemaining: models.length,
    pos: {
      x: x / models.length,
      y: y / models.length
    }
  };
}

function resolveFallbackMove(
  state: GameState,
  unit: UnitState,
  distanceInches: number
): { moved: UnitState; to: { x: number; y: number }; movedDistance: number } {
  const requestedTo = fallbackDestination(state, unit, distanceInches);
  const resolved = resolveMoveDestination(state, unit.id, requestedTo, {
    maxDistance: Math.max(0, distanceInches),
    enforceEnemyOneInchGap: true,
    avoidBlockingTerrain: true
  });

  if (resolved.legal && resolved.models && resolved.models.length === unit.models.length) {
    const moved = withModelsAndRecenter(
      unit,
      resolved.models.map((model) => ({
        ...model,
        pos: { ...model.pos }
      }))
    );
    return {
      moved,
      to: { ...moved.pos },
      movedDistance: distance(unit.pos, moved.pos)
    };
  }

  const moved = withUnitPosition(unit, resolved.to);
  return {
    moved,
    to: { ...moved.pos },
    movedDistance: distance(unit.pos, moved.pos)
  };
}

function isInsideBoard(state: GameState, point: { x: number; y: number }): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= state.board.width && point.y <= state.board.height;
}

function isCoherentAfterModelMove(models: ModelState[], modelId: string, candidatePos: { x: number; y: number }): boolean {
  if (models.length <= 1) {
    return true;
  }
  for (const other of models) {
    if (other.id === modelId) {
      continue;
    }
    if (distance(candidatePos, other.pos) <= MODEL_COHERENCY_LINK_INCHES + 1e-6) {
      return true;
    }
  }
  return false;
}

function overlapsAnyModel(
  state: GameState,
  movingUnitId: string,
  movingModelId: string,
  candidatePos: { x: number; y: number },
  movingRadius: number,
  movingUnitModels: ModelState[],
  ignoreSameUnitModelIds?: Set<string>
): boolean {
  for (const otherUnit of Object.values(state.units)) {
    if (otherUnit.modelsRemaining <= 0) {
      continue;
    }
    const comparisonModels = otherUnit.id === movingUnitId ? movingUnitModels : activeModels(otherUnit);
    for (const otherModel of comparisonModels) {
      if (otherUnit.id === movingUnitId && otherModel.id === movingModelId) {
        continue;
      }
      if (otherUnit.id === movingUnitId && ignoreSameUnitModelIds?.has(otherModel.id)) {
        continue;
      }
      const minDistance = movingRadius + otherModel.baseRadius;
      if (distance(candidatePos, otherModel.pos) < minDistance - 1e-6) {
        return true;
      }
    }
  }
  return false;
}

function hasClearChargingPath(
  state: GameState,
  from: { x: number; y: number },
  to: { x: number; y: number },
  movingRadius: number
): boolean {
  if (distance(from, to) <= 1e-6) {
    return true;
  }

  for (const feature of state.board.features) {
    if (feature.kind !== "blocking") {
      continue;
    }
    const expandedRect = {
      x: feature.rect.x - movingRadius,
      y: feature.rect.y - movingRadius,
      w: feature.rect.w + movingRadius * 2,
      h: feature.rect.h + movingRadius * 2
    };
    if (lineIntersectsRect(from, to, expandedRect)) {
      return false;
    }
  }
  return true;
}

function nearestEnemyModel(fromModel: ModelState, enemyUnit: UnitState): ModelState | null {
  const enemies = activeModels(enemyUnit);
  if (enemies.length === 0) {
    return null;
  }

  let best: ModelState | null = null;
  let bestEdgeDistance = Number.POSITIVE_INFINITY;
  let bestCenterDistance = Number.POSITIVE_INFINITY;
  for (const enemyModel of enemies) {
    const centerDistance = distance(fromModel.pos, enemyModel.pos);
    const edgeDistance = centerDistance - (fromModel.baseRadius + enemyModel.baseRadius);
    if (
      edgeDistance < bestEdgeDistance - 1e-6 ||
      (Math.abs(edgeDistance - bestEdgeDistance) <= 1e-6 &&
        (centerDistance < bestCenterDistance - 1e-6 ||
          (Math.abs(centerDistance - bestCenterDistance) <= 1e-6 &&
            (best === null || enemyModel.id.localeCompare(best.id) < 0))))
    ) {
      best = enemyModel;
      bestEdgeDistance = edgeDistance;
      bestCenterDistance = centerDistance;
    }
  }
  return best;
}

function applyPileInTowardUnit(state: GameState, events: Event[], unitId: string, towardUnitId: string): void {
  const unit = state.units[unitId];
  const enemy = state.units[towardUnitId];
  if (!unit || !enemy || unit.modelsRemaining <= 0 || enemy.modelsRemaining <= 0) {
    return;
  }
  if (isWalkerUnableToMakeAssaultMove(unit)) {
    return;
  }

  const beforeById = new Map<string, { x: number; y: number }>(unit.models.map((model) => [model.id, { ...model.pos }]));
  const targetGroup = chargeTargetGroupUnit(state, enemy.id) ?? enemy;
  const lockTargetUnitIds = expandUnitIdsWithJoinedGroupMembers(state, unit.engagedWith);
  const pileIn = resolveChargePerModel(state, unit, targetGroup, MAX_PILE_IN_DISTANCE_INCHES, {
    moveOnlyModelsNotInBaseContact: true,
    baseContactLockTargetUnitIds: lockTargetUnitIds
  });
  const movedUnit = pileIn.moved;
  const changed = movedUnit.models.some((model) => {
    const before = beforeById.get(model.id);
    if (!before) {
      return false;
    }
    return distance(before, model.pos) > 1e-6;
  });
  if (!changed) {
    return;
  }

  const from = { ...unit.pos };
  state.units[unit.id] = movedUnit;
  const movedIcIds = moveJoinedIndependentCharactersWithHost(state, unit, movedUnit);

  events.push({
    type: "PileInMoved",
    unitId: unit.id,
    towardUnitId: enemy.id,
    from,
    to: { ...movedUnit.pos },
    movedDistance: distance(from, movedUnit.pos),
    maxDistance: MAX_PILE_IN_DISTANCE_INCHES
  });
  pushCoherencyEvent(events, movedUnit);
  for (const icUnitId of movedIcIds) {
    pushCoherencyEvent(events, state.units[icUnitId]);
  }
}

function pileInLockedPair(state: GameState, events: Event[], attackerId: string, defenderId: string): void {
  const currentAttacker = state.units[attackerId];
  const currentDefender = state.units[defenderId];
  if (currentAttacker && currentAttacker.modelsRemaining > 0) {
    state.units[attackerId] = addEngagement(currentAttacker, defenderId);
  }
  if (currentDefender && currentDefender.modelsRemaining > 0) {
    state.units[defenderId] = addEngagement(currentDefender, attackerId);
  }
  const pileInOrder = [attackerId, defenderId]
    .map((unitId) => state.units[unitId])
    .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
    .sort((a, b) => {
      const aIsActive = a.ownerId === state.activePlayerId ? 0 : 1;
      const bIsActive = b.ownerId === state.activePlayerId ? 0 : 1;
      if (aIsActive !== bIsActive) {
        return aIsActive - bIsActive;
      }
      return a.id.localeCompare(b.id);
    });
  for (const unit of pileInOrder) {
    const enemyId = unit.id === attackerId ? defenderId : attackerId;
    applyPileInTowardUnit(state, events, unit.id, enemyId);
  }
}

function isModelBeyondBoardEdge(state: GameState, model: ModelState): boolean {
  // TODO: rule_id=M3_FALLBACK_OFF_TABLE_BOUNDARY source_reference=BRB v5 assumption=a model is considered off-table once any part of its base crosses a board edge expected_future_behavior=confirm exact off-table measurement and edge contact handling per model footprint wording.
  return (
    model.pos.x - model.baseRadius < -1e-6 ||
    model.pos.x + model.baseRadius > state.board.width + 1e-6 ||
    model.pos.y - model.baseRadius < -1e-6 ||
    model.pos.y + model.baseRadius > state.board.height + 1e-6
  );
}

function shouldDestroyFleeingUnitOffTable(state: GameState, unit: UnitState): boolean {
  return activeModels(unit).some((model) => isModelBeyondBoardEdge(state, model));
}

function destroyUnit(state: GameState, events: Event[], unitId: string): void {
  const unit = state.units[unitId];
  if (!unit || unit.modelsRemaining <= 0) {
    return;
  }
  if (unit.isIndependentCharacter && unit.joinedToUnitId) {
    detachIndependentCharacter(state, unit.id);
  }
  for (const icId of joinedIndependentCharacterIds(unit)) {
    const ic = state.units[icId];
    if (!ic) {
      continue;
    }
    state.units[icId] = {
      ...ic,
      joinedToUnitId: null,
      selectionLockedToHostUntilMovement: false
    };
  }
  const removedModelIds = unit.models.map((model) => model.id);
  const beforeModels = unit.modelsRemaining;
  state.units[unitId] = {
    ...unit,
    modelsRemaining: 0,
    models: [],
    joinedIndependentCharacterIds: [],
    engagedWith: [],
    status: {
      ...unit.status,
      locked: false,
      fallingBack: false
    }
  };
  events.push({
    type: "CasualtiesApplied",
    targetId: unitId,
    beforeModels,
    removed: beforeModels,
    afterModels: 0
  });
  events.push({
    type: "ModelCasualtiesAllocated",
    targetId: unitId,
    removedModelIds,
    method: "nearest_to_source"
  });
}

function isVehicleUnit(unit: UnitState): boolean {
  return Boolean(unit.vehicleArmor && unit.vehicleState);
}

function isWalkerUnableToMakeAssaultMove(unit: UnitState): boolean {
  return Boolean(unit.vehicleState?.isWalker && (unit.vehicleState.stunned || unit.vehicleState.immobilized));
}

function isGrenadeAssaultWeaponId(weaponId: string | undefined): boolean {
  if (!weaponId) {
    return false;
  }
  return weaponId.includes("grenade") || weaponId.includes("melta_bomb");
}

function destroyedRangedWeaponProfile(previousId: string): UnitState["weapon"] {
  return {
    id: `destroyed_${previousId}`,
    range: 0,
    strength: 0,
    ap: 0,
    type: "assault",
    shots: 0
  };
}

function applyWeaponDestroyedToVehicle(unit: UnitState, weaponId: string): UnitState {
  let next = unit;
  if (next.weapon.id === weaponId) {
    next = {
      ...next,
      weapon: destroyedRangedWeaponProfile(next.weapon.id)
    };
  }

  const modelWithRangedIndex = next.models.findIndex((model) => model.rangedWeapon?.id === weaponId);
  if (modelWithRangedIndex >= 0) {
    next = {
      ...next,
      models: next.models.map((model, index) =>
        index === modelWithRangedIndex ? (() => {
          const { rangedWeapon: _removed, ...rest } = model;
          return rest;
        })() : model
      )
    };
  }

  const modelWithMeleeIndex = next.models.findIndex((model) => model.meleeWeapon?.id === weaponId);
  if (modelWithMeleeIndex >= 0) {
    next = {
      ...next,
      models: next.models.map((model, index) =>
        index === modelWithMeleeIndex ? (() => {
          const { meleeWeapon: _removed, ...rest } = model;
          return rest;
        })() : model
      )
    };
  }

  return next;
}

function applyResolvedVehicleDamage(
  state: GameState,
  events: Event[],
  attackerId: string,
  targetId: string,
  hitKind: "glancing" | "penetrating",
  roll: number,
  modifier: number,
  modifiedRoll: number
): "shaken" | "stunned" | "weapon_destroyed" | "immobilized" | "wrecked" | "explodes" {
  const initialTarget = state.units[targetId];
  if (!initialTarget || !initialTarget.vehicleState) {
    return "shaken";
  }
  let target: UnitState = initialTarget;

  const requested: "shaken" | "stunned" | "weapon_destroyed" | "immobilized" | "wrecked" | "explodes" =
    modifiedRoll <= 1
      ? "shaken"
      : modifiedRoll === 2
        ? "stunned"
        : modifiedRoll === 3
          ? "weapon_destroyed"
          : modifiedRoll === 4
            ? "immobilized"
            : modifiedRoll === 5
              ? "wrecked"
              : "explodes";

  let resolved: "shaken" | "stunned" | "weapon_destroyed" | "immobilized" | "wrecked" | "explodes" = requested;
  while (true) {
    if (!target.vehicleState) {
      resolved = "wrecked";
      break;
    }
    if (resolved === "weapon_destroyed") {
      if (target.vehicleState.weapons.length > 0) {
        // TODO: rule_id=M5_VEHICLE_WEAPON_CHOICE source_reference=BRB v5 assumption=weapon destroyed removes the first remaining vehicle weapon deterministically expected_future_behavior=allow attacker-selected weapon destruction.
        const weaponId = target.vehicleState.weapons[0] ?? "unknown_weapon";
        target = applyWeaponDestroyedToVehicle(target, weaponId);
        const vehicleState = target.vehicleState;
        if (!vehicleState) {
          resolved = "wrecked";
          break;
        }
        target = {
          ...target,
          vehicleState: {
            ...vehicleState,
            weapons: vehicleState.weapons.filter((id) => id !== weaponId)
          }
        };
        events.push({
          type: "VehicleWeaponDestroyed",
          targetId,
          weaponId
        });
        break;
      }
      resolved = "immobilized";
      continue;
    }
    if (resolved === "immobilized") {
      if (!target.vehicleState.immobilized) {
        target = {
          ...target,
          vehicleState: {
            ...target.vehicleState,
            immobilized: true
          }
        };
        break;
      }
      if (target.vehicleState.weapons.length > 0) {
        resolved = "weapon_destroyed";
        continue;
      }
      resolved = "wrecked";
      continue;
    }
    if (resolved === "shaken") {
      target = {
        ...target,
        vehicleState: {
          ...target.vehicleState,
          shaken: true
        }
      };
      break;
    }
    if (resolved === "stunned") {
      target = {
        ...target,
        vehicleState: {
          ...target.vehicleState,
          stunned: true
        }
      };
      break;
    }
    if (resolved === "wrecked" || resolved === "explodes") {
      break;
    }
  }

  state.units[targetId] = target;

  if (resolved === "wrecked" || resolved === "explodes") {
    destroyUnit(state, events, targetId);
    const destroyedTarget = state.units[targetId];
    if (destroyedTarget?.vehicleState) {
      state.units[targetId] = {
        ...destroyedTarget,
        vehicleState: {
          ...destroyedTarget.vehicleState,
          destroyedMode: resolved
        }
      };
    }
  }

  events.push({
    type: "VehicleDamageResolved",
    attackerId,
    targetId,
    hitKind,
    roll,
    modifier,
    modifiedRoll,
    result: resolved
  });
  return resolved;
}

function normalizeRadians(angle: number): number {
  const turn = Math.PI * 2;
  const wrapped = ((angle + Math.PI) % turn + turn) % turn;
  return wrapped - Math.PI;
}

function vehicleFacingRadians(unit: UnitState): number {
  if (Number.isFinite(unit.facingRadians)) {
    return unit.facingRadians as number;
  }
  return unit.ownerId === "player-1" ? 0 : Math.PI;
}

function shootingArmorForVehicleTarget(
  attackerOrigin: { x: number; y: number },
  target: UnitState
): { armorValue: number; facing: "front" | "side" | "rear" } {
  const targetFacing = vehicleFacingRadians(target);
  const attackerBearing = Math.atan2(attackerOrigin.y - target.pos.y, attackerOrigin.x - target.pos.x);
  const relative = Math.abs(normalizeRadians(attackerBearing - targetFacing));
  const facing: "front" | "side" | "rear" =
    relative <= Math.PI / 4 ? "front" : relative >= (Math.PI * 3) / 4 ? "rear" : "side";
  const armor = target.vehicleArmor ?? { front: 10, side: 10, rear: 10 };
  return {
    armorValue: armor[facing],
    facing
  };
}

function modelEdgeDistanceBetween(a: ModelState, b: ModelState): number {
  return Math.max(0, distance(a.pos, b.pos) - (a.baseRadius + b.baseRadius));
}

function isBaseToBaseContact(a: ModelState, b: ModelState): boolean {
  return modelEdgeDistanceBetween(a, b) <= 0.01;
}

function contactRingCandidates(
  anchor: ModelState,
  movingModel: ModelState,
  sampleCount = 24
): Array<{ x: number; y: number }> {
  const radius = anchor.baseRadius + movingModel.baseRadius;
  const dx = movingModel.pos.x - anchor.pos.x;
  const dy = movingModel.pos.y - anchor.pos.y;
  const baseAngle = Math.atan2(dy, dx);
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

function canPlaceChargingModel(
  state: GameState,
  chargerUnitId: string,
  movingModel: ModelState,
  candidatePos: { x: number; y: number },
  workingModels: ModelState[],
  maxDistance: number,
  ignoreSameUnitModelIds?: Set<string>
): boolean {
  if (!isInsideBoard(state, candidatePos)) {
    return false;
  }
  if (distance(movingModel.pos, candidatePos) > maxDistance + 1e-6) {
    return false;
  }
  if (!isCoherentAfterModelMove(workingModels, movingModel.id, candidatePos)) {
    return false;
  }
  if (
    overlapsAnyModel(
      state,
      chargerUnitId,
      movingModel.id,
      candidatePos,
      movingModel.baseRadius,
      workingModels,
      ignoreSameUnitModelIds
    )
  ) {
    return false;
  }
  if (!hasClearChargingPath(state, movingModel.pos, candidatePos, movingModel.baseRadius)) {
    return false;
  }
  return true;
}

function pickEnemyBaseContactDestination(
  state: GameState,
  charger: UnitState,
  target: UnitState,
  movingModel: ModelState,
  workingModels: ModelState[],
  maxDistance: number,
  ignoreSameUnitModelIds?: Set<string>
): { x: number; y: number } | null {
  const enemies = activeModels(target).slice().sort((a, b) => a.id.localeCompare(b.id));
  let best: { x: number; y: number } | null = null;
  let bestMoveDistance = Number.POSITIVE_INFINITY;
  for (const enemyModel of enemies) {
    const candidates = contactRingCandidates(enemyModel, movingModel);
    for (const candidate of candidates) {
      if (
        !canPlaceChargingModel(
          state,
          charger.id,
          movingModel,
          candidate,
          workingModels,
          maxDistance,
          ignoreSameUnitModelIds
        )
      ) {
        continue;
      }
      const candidateModel: ModelState = { ...movingModel, pos: candidate };
      if (!isBaseToBaseContact(candidateModel, enemyModel)) {
        continue;
      }
      const moveDistance = distance(movingModel.pos, candidate);
      if (
        moveDistance < bestMoveDistance - 1e-6 ||
        (Math.abs(moveDistance - bestMoveDistance) <= 1e-6 &&
          (best === null || candidate.x < best.x || (Math.abs(candidate.x - best.x) <= 1e-6 && candidate.y < best.y)))
      ) {
        best = candidate;
        bestMoveDistance = moveDistance;
      }
    }
  }
  return best;
}

function pickFriendlyContactDestination(
  state: GameState,
  charger: UnitState,
  target: UnitState,
  movingModel: ModelState,
  workingModels: ModelState[],
  maxDistance: number,
  ignoreSameUnitModelIds?: Set<string>
): { x: number; y: number } | null {
  const engagedFriends = workingModels
    .filter((candidate) => candidate.id !== movingModel.id && modelEdgeDistanceToUnit(candidate, target) <= 0.01)
    .sort((a, b) => a.id.localeCompare(b.id));
  let best: { x: number; y: number } | null = null;
  let bestEdgeToEnemy = Number.POSITIVE_INFINITY;
  let bestMoveDistance = Number.POSITIVE_INFINITY;
  for (const friendModel of engagedFriends) {
    const candidates = contactRingCandidates(friendModel, movingModel);
    for (const candidate of candidates) {
      if (
        !canPlaceChargingModel(
          state,
          charger.id,
          movingModel,
          candidate,
          workingModels,
          maxDistance,
          ignoreSameUnitModelIds
        )
      ) {
        continue;
      }
      const candidateModel: ModelState = { ...movingModel, pos: candidate };
      if (!isBaseToBaseContact(candidateModel, friendModel)) {
        continue;
      }
      const edgeToEnemy = modelEdgeDistanceToUnit(candidateModel, target);
      const moveDistance = distance(movingModel.pos, candidate);
      if (
        edgeToEnemy < bestEdgeToEnemy - 1e-6 ||
        (Math.abs(edgeToEnemy - bestEdgeToEnemy) <= 1e-6 &&
          (moveDistance < bestMoveDistance - 1e-6 ||
            (Math.abs(moveDistance - bestMoveDistance) <= 1e-6 &&
              (best === null || candidate.x < best.x || (Math.abs(candidate.x - best.x) <= 1e-6 && candidate.y < best.y))))
        )
      ) {
        best = candidate;
        bestEdgeToEnemy = edgeToEnemy;
        bestMoveDistance = moveDistance;
      }
    }
  }
  return best;
}

function pickClosestApproachDestination(
  state: GameState,
  charger: UnitState,
  target: UnitState,
  movingModel: ModelState,
  workingModels: ModelState[],
  maxDistance: number,
  ignoreSameUnitModelIds?: Set<string>
): { x: number; y: number } | null {
  const nearestEnemy = nearestEnemyModel(movingModel, target);
  if (!nearestEnemy) {
    return null;
  }
  const baseAngle = Math.atan2(nearestEnemy.pos.y - movingModel.pos.y, nearestEnemy.pos.x - movingModel.pos.x);
  const offsets = [0, 15, -15, 30, -30, 45, -45, 60, -60, 90, -90, 120, -120, 150, -150, 180].map(
    (deg) => (deg * Math.PI) / 180
  );
  let best: { x: number; y: number } | null = null;
  let bestEdgeDistance = modelEdgeDistanceToUnit(movingModel, target);
  let bestMoveDistance = 0;
  const stepCount = 24;
  for (const offset of offsets) {
    const angle = baseAngle + offset;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    for (let stepIndex = stepCount; stepIndex >= 1; stepIndex -= 1) {
      const stepDistance = (maxDistance * stepIndex) / stepCount;
      const candidate = {
        x: movingModel.pos.x + ux * stepDistance,
        y: movingModel.pos.y + uy * stepDistance
      };
      if (
        !canPlaceChargingModel(
          state,
          charger.id,
          movingModel,
          candidate,
          workingModels,
          maxDistance,
          ignoreSameUnitModelIds
        )
      ) {
        continue;
      }
      const candidateModel: ModelState = { ...movingModel, pos: candidate };
      const edgeDistance = modelEdgeDistanceToUnit(candidateModel, target);
      const movedDistance = distance(movingModel.pos, candidate);
      if (
        edgeDistance < bestEdgeDistance - 1e-6 ||
        (Math.abs(edgeDistance - bestEdgeDistance) <= 1e-6 &&
          (movedDistance > bestMoveDistance + 1e-6 ||
            (Math.abs(movedDistance - bestMoveDistance) <= 1e-6 &&
              (best === null || candidate.x < best.x || (Math.abs(candidate.x - best.x) <= 1e-6 && candidate.y < best.y))))
        )
      ) {
        best = candidate;
        bestEdgeDistance = edgeDistance;
        bestMoveDistance = movedDistance;
      }
    }
  }
  return best;
}

function resolveChargePerModel(
  state: GameState,
  charger: UnitState,
  target: UnitState,
  maxDistance: number,
  options?: { moveOnlyModelsNotInBaseContact?: boolean; baseContactLockTargetUnitIds?: string[] }
): { moved: UnitState; success: boolean } {
  // TODO: rule_id=M4_CHARGE_PATHING_CONTACT_PLACEMENT source_reference=BRB v5 assumption=base-contact destinations are searched with deterministic angular sampling around target/friendly anchors expected_future_behavior=replace sampling with exact geometric placement that guarantees legal nearest placement in all crowded engagements.
  const workingModels = charger.models
    .map((model) => ({
      ...model,
      pos: { ...model.pos }
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const chargeOrder = workingModels
    .map((model) => ({
      id: model.id,
      edgeDistance: modelEdgeDistanceToUnit(model, target)
    }))
    .sort((a, b) => a.edgeDistance - b.edgeDistance || a.id.localeCompare(b.id));

  const baseContactLockTargets: UnitState[] = [target];
  for (const lockTargetId of options?.baseContactLockTargetUnitIds ?? []) {
    if (lockTargetId === target.id) {
      continue;
    }
    const lockTarget = state.units[lockTargetId];
    if (!lockTarget || lockTarget.modelsRemaining <= 0) {
      continue;
    }
    baseContactLockTargets.push(lockTarget);
  }
  const isInBaseContactWithAnyLockTarget = (model: ModelState): boolean =>
    baseContactLockTargets.some((lockTarget) => modelEdgeDistanceToUnit(model, lockTarget) <= 0.01);
  const modelsInBaseContactAtStart = options?.moveOnlyModelsNotInBaseContact
    ? new Set(workingModels.filter((model) => isInBaseContactWithAnyLockTarget(model)).map((model) => model.id))
    : null;

  const movableOrder = chargeOrder.filter((entry) => !modelsInBaseContactAtStart?.has(entry.id));
  const leadModelId = movableOrder[0]?.id;
  const trailingOrder = movableOrder
    .slice(leadModelId ? 1 : 0)
    .sort((a, b) => b.edgeDistance - a.edgeDistance || a.id.localeCompare(b.id))
    .map((entry) => entry.id);
  const orderedModelIds = leadModelId ? [leadModelId, ...trailingOrder] : trailingOrder;

  for (let moveIndex = 0; moveIndex < orderedModelIds.length; moveIndex += 1) {
    const modelId = orderedModelIds[moveIndex];
    const modelIndex = workingModels.findIndex((candidate) => candidate.id === modelId);
    if (modelIndex < 0) {
      continue;
    }
    const movingModel = workingModels[modelIndex];
    if (!movingModel) {
      continue;
    }
    if (options?.moveOnlyModelsNotInBaseContact && isInBaseContactWithAnyLockTarget(movingModel)) {
      continue;
    }
    if (modelsInBaseContactAtStart?.has(movingModel.id)) {
      continue;
    }

    const pendingMoverIds = new Set(
      orderedModelIds.slice(moveIndex + 1).filter((pendingId) => {
        if (modelsInBaseContactAtStart?.has(pendingId)) {
          return false;
        }
        const pendingModel = workingModels.find((candidate) => candidate.id === pendingId);
        if (!pendingModel) {
          return false;
        }
        return modelEdgeDistanceToUnit(pendingModel, target) > 0.01;
      })
    );
    const enemyContact = pickEnemyBaseContactDestination(
      state,
      charger,
      target,
      movingModel,
      workingModels,
      maxDistance,
      pendingMoverIds
    );
    if (enemyContact) {
      workingModels[modelIndex] = { ...movingModel, pos: enemyContact };
      continue;
    }

    const friendContact = pickFriendlyContactDestination(
      state,
      charger,
      target,
      movingModel,
      workingModels,
      maxDistance,
      pendingMoverIds
    );
    if (friendContact) {
      workingModels[modelIndex] = { ...movingModel, pos: friendContact };
      continue;
    }

    const closestApproach = pickClosestApproachDestination(
      state,
      charger,
      target,
      movingModel,
      workingModels,
      maxDistance,
      pendingMoverIds
    );
    if (closestApproach) {
      workingModels[modelIndex] = { ...movingModel, pos: closestApproach };
    }
  }

  const byId = new Map<string, ModelState>(workingModels.map((model) => [model.id, model]));
  const remappedModels = charger.models.map((model) => {
    const moved = byId.get(model.id);
    return moved
      ? {
          ...moved,
          pos: { ...moved.pos }
        }
      : model;
  });
  const moved = withModelsAndRecenter(charger, remappedModels);
  const movedFacing = charger.vehicleState ? facingFromTranslation(charger.pos, moved.pos) : null;
  const movedWithFacing = movedFacing === null ? moved : { ...moved, facingRadians: movedFacing };
  const success = activeModels(movedWithFacing).some((model) => modelEdgeDistanceToUnit(model, target) <= 0.01);
  return { moved: movedWithFacing, success };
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

function pushCoherencyEvent(events: Event[], unit: UnitState | undefined): void {
  if (!unit) {
    return;
  }
  const components = coherencyComponents(unit, MODEL_COHERENCY_LINK_INCHES);
  const modelCount = activeModels(unit).length;
  events.push({
    type: "CoherencyChecked",
    unitId: unit.id,
    coherent: modelCount <= 1 || components <= 1,
    components,
    maxLinkDistance: MODEL_COHERENCY_LINK_INCHES
  });
}

function edgePointsBetween(
  from: { x: number; y: number },
  to: { x: number; y: number },
  fromRadius = MODEL_BASE_RADIUS_INCHES,
  toRadius = MODEL_BASE_RADIUS_INCHES
): { from: { x: number; y: number }; to: { x: number; y: number } } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-6) {
    return { from: { ...from }, to: { ...to } };
  }
  const ux = dx / len;
  const uy = dy / len;
  return {
    from: {
      x: from.x + ux * fromRadius,
      y: from.y + uy * fromRadius
    },
    to: {
      x: to.x - ux * toRadius,
      y: to.y - uy * toRadius
    }
  };
}

function addEngagement(unit: UnitState, otherId: string): UnitState {
  if (unit.engagedWith.includes(otherId)) {
    return unit;
  }
  return {
    ...unit,
    engagedWith: [...unit.engagedWith, otherId].sort(),
    status: {
      ...unit.status,
      locked: true
    }
  };
}

function joinedIndependentCharacterIds(unit: UnitState | undefined): string[] {
  if (!unit?.joinedIndependentCharacterIds) {
    return [];
  }
  return unit.joinedIndependentCharacterIds;
}

function joinedMoraleGroupUnitIds(state: GameState, unit: UnitState): string[] {
  const hostId = resolveJoinedHostUnitId(state, unit.id);
  const host = state.units[hostId];
  if (!host || host.modelsRemaining <= 0) {
    return [unit.id];
  }
  const ids = [host.id];
  for (const icUnitId of joinedIndependentCharacterIds(host)) {
    const ic = state.units[icUnitId];
    if (!ic) {
      continue;
    }
    ids.push(ic.id);
  }
  return ids;
}

function joinedMoraleGroupLeadership(state: GameState, unit: UnitState): number {
  let best = unitLeadershipValue(unit);
  for (const memberId of joinedMoraleGroupUnitIds(state, unit)) {
    const member = state.units[memberId];
    if (!member || member.modelsRemaining <= 0) {
      continue;
    }
    best = Math.max(best, unitLeadershipValue(member));
  }
  return best;
}

function moveJoinedIndependentCharactersWithHost(
  state: GameState,
  hostBefore: UnitState,
  hostAfter: UnitState,
  statusPatch?: Partial<UnitState["status"]>
): string[] {
  const movedIcIds: string[] = [];
  const joinedIcIds = joinedIndependentCharacterIds(hostBefore);
  if (joinedIcIds.length === 0) {
    return movedIcIds;
  }

  const dx = hostAfter.pos.x - hostBefore.pos.x;
  const dy = hostAfter.pos.y - hostBefore.pos.y;
  const hostTranslated = Math.hypot(dx, dy) > 1e-6;

  for (const icUnitId of joinedIcIds) {
    const icUnit = state.units[icUnitId];
    if (!icUnit || icUnit.modelsRemaining <= 0) {
      continue;
    }
    if (!hostTranslated && !statusPatch) {
      continue;
    }
    const translatedIc = hostTranslated
      ? withUnitPosition(icUnit, {
          x: icUnit.pos.x + dx,
          y: icUnit.pos.y + dy
        })
      : icUnit;
    state.units[icUnitId] = statusPatch
      ? {
          ...translatedIc,
          status: {
            ...translatedIc.status,
            ...statusPatch
          }
        }
      : translatedIc;
    movedIcIds.push(icUnitId);
  }

  return movedIcIds;
}

function detachIndependentCharacter(state: GameState, icUnitId: string): string | null {
  const ic = state.units[icUnitId];
  if (!ic || !ic.isIndependentCharacter || !ic.joinedToUnitId) {
    return null;
  }
  const hostId = ic.joinedToUnitId;
  const host = state.units[hostId];
  state.units[icUnitId] = {
    ...ic,
    joinedToUnitId: null,
    selectionLockedToHostUntilMovement: false
  };
  if (host) {
    state.units[hostId] = {
      ...host,
      joinedIndependentCharacterIds: joinedIndependentCharacterIds(host).filter((id) => id !== icUnitId)
    };
  }
  return hostId;
}

function attachIndependentCharacter(state: GameState, icUnitId: string, hostUnitId: string): void {
  const ic = state.units[icUnitId];
  const host = state.units[hostUnitId];
  if (!ic || !host || !ic.isIndependentCharacter) {
    return;
  }
  const hostJoinedIds = joinedIndependentCharacterIds(host);
  state.units[icUnitId] = {
    ...ic,
    joinedToUnitId: host.id,
    selectionLockedToHostUntilMovement: true
  };
  state.units[hostUnitId] = {
    ...host,
    joinedIndependentCharacterIds: hostJoinedIds.includes(ic.id)
      ? hostJoinedIds
      : [...hostJoinedIds, ic.id].sort((a, b) => a.localeCompare(b))
  };
}

function resolveSelectableUnitId(state: GameState, requestedUnitId: string): string {
  const requested = state.units[requestedUnitId];
  if (!requested || !requested.isIndependentCharacter || !requested.joinedToUnitId) {
    return requestedUnitId;
  }
  const host = state.units[requested.joinedToUnitId];
  if (!host) {
    return requestedUnitId;
  }
  if (state.phase !== "movement" || requested.selectionLockedToHostUntilMovement) {
    return host.id;
  }
  return requestedUnitId;
}

function resolveChargeTargetUnitId(state: GameState, requestedUnitId: string): string {
  return resolveJoinedHostUnitId(state, requestedUnitId);
}

function shootableTargetPool(state: GameState, target: UnitState): Array<{ unitId: string; model: ModelState }> {
  const pool: Array<{ unitId: string; model: ModelState }> = [];
  for (const model of activeModels(target)) {
    pool.push({ unitId: target.id, model });
  }
  for (const icUnitId of joinedIndependentCharacterIds(target)) {
    const icUnit = state.units[icUnitId];
    if (!icUnit || icUnit.modelsRemaining <= 0) {
      continue;
    }
    for (const model of activeModels(icUnit)) {
      pool.push({ unitId: icUnit.id, model });
    }
  }
  return pool;
}

function shootingAttackerUnits(state: GameState, attacker: UnitState): UnitState[] {
  const units: UnitState[] = [attacker];
  for (const icUnitId of joinedIndependentCharacterIds(attacker)) {
    const ic = state.units[icUnitId];
    if (!ic || ic.modelsRemaining <= 0) {
      continue;
    }
    units.push(ic);
  }
  return units;
}

function modelProfileSignature(model: ModelState): string {
  return JSON.stringify({
    role: model.role,
    ballisticSkill: model.ballisticSkill ?? null,
    weaponSkill: model.weaponSkill ?? null,
    strength: model.strength ?? null,
    toughness: model.toughness ?? null,
    initiative: model.initiative ?? null,
    attacks: model.attacks ?? null,
    leadership: model.leadership ?? null,
    armorSave: model.armorSave ?? null,
    rangedWeapon: model.rangedWeapon ?? null,
    meleeWeapon: model.meleeWeapon ?? null
  });
}

function automaticNoChoiceAllocationRefs(
  pending: NonNullable<GameState["pendingWoundAllocation"]>
): Array<{ unitId: string; modelId: string }> {
  const pool = pending.allocationPool;
  if (pool.length === 0) {
    return [];
  }
  if (pending.allocatedModelRefs.length !== 0) {
    return [];
  }
  const fullPasses = Math.floor(pending.pendingWounds.length / pool.length);
  if (fullPasses <= 0) {
    return [];
  }
  const refs: Array<{ unitId: string; modelId: string }> = [];
  for (let pass = 0; pass < fullPasses; pass += 1) {
    for (const entry of pool) {
      refs.push({ unitId: entry.unitId, modelId: entry.modelId });
    }
  }
  return refs;
}

function emitAutomaticWoundAllocatedEvents(
  events: Event[],
  pending: NonNullable<GameState["pendingWoundAllocation"]>,
  automaticRefs: Array<{ unitId: string; modelId: string }>
): void {
  if (automaticRefs.length <= 0) {
    return;
  }
  const allocationPoolSize = Math.max(1, pending.allocationPool.length);
  for (let i = 0; i < automaticRefs.length; i += 1) {
    const allocated = automaticRefs[i];
    if (!allocated) {
      continue;
    }
    const allocationIndex = pending.allocatedModelRefs.length + i + 1;
    events.push({
      type: "WoundAllocated",
      targetId: pending.targetId,
      targetUnitId: allocated.unitId,
      modelId: allocated.modelId,
      allocationIndex,
      totalAllocations: pending.pendingWounds.length,
      passIndex: Math.floor((allocationIndex - 1) / allocationPoolSize) + 1
    });
  }
}

function withAutomaticAllocationPrefix(
  events: Event[],
  pending: NonNullable<GameState["pendingWoundAllocation"]>
): NonNullable<GameState["pendingWoundAllocation"]> {
  const automaticRefs = automaticNoChoiceAllocationRefs(pending);
  emitAutomaticWoundAllocatedEvents(events, pending, automaticRefs);
  if (automaticRefs.length <= 0) {
    return pending;
  }
  return {
    ...pending,
    allocatedModelRefs: [...pending.allocatedModelRefs, ...automaticRefs]
  };
}

function requiresManualWoundAllocation(
  state: GameState,
  pending: NonNullable<GameState["pendingWoundAllocation"]>
): boolean {
  const signatures = new Set<string>();
  for (const entry of pending.allocationPool) {
    const unit = state.units[entry.unitId];
    if (!unit) {
      continue;
    }
    const model = unit.models.find((candidate) => candidate.id === entry.modelId);
    if (!model) {
      continue;
    }
    signatures.add(modelProfileSignature(model));
    if (signatures.size > 1) {
      return true;
    }
  }
  return false;
}

function resolveCompletedWoundAllocation(
  nextState: GameState,
  pending: NonNullable<GameState["pendingWoundAllocation"]>,
  allocatedModelRefs: Array<{ unitId: string; modelId: string }>,
  rng: RulesRng,
  events: Event[],
  options?: { respectAllocatedModelIds?: boolean }
): { failedSaves: number; instantDeathFailed: number } {
  const respectAllocatedModelIds = options?.respectAllocatedModelIds ?? true;
  const affectedUnitIds = Array.from(
    new Set((respectAllocatedModelIds ? allocatedModelRefs : pending.allocationPool).map((entry) => entry.unitId))
  ).sort((a, b) => a.localeCompare(b));
  const originalUnits = new Map<string, UnitState>();
  const workingUnits = new Map<string, UnitState>();
  for (const unitId of affectedUnitIds) {
    const unit = nextState.units[unitId];
    if (!unit) {
      continue;
    }
    originalUnits.set(unitId, unit);
    workingUnits.set(unitId, {
      ...unit,
      models: unit.models.map((model) => ({ ...model }))
    });
  }

  const removedModelIdsByUnit = new Map<string, string[]>();
  const removedModelSetByUnit = new Map<string, Set<string>>();
  const instantDeathModelIdsByUnit = new Map<string, string[]>();
  const instantDeathModelSetByUnit = new Map<string, Set<string>>();
  let saveSuccesses = 0;
  let failedSaves = 0;
  let instantDeathFailed = 0;

  const recordRemovedModel = (unitId: string, modelId: string, instantDeath: boolean): void => {
    let removedSet = removedModelSetByUnit.get(unitId);
    if (!removedSet) {
      removedSet = new Set<string>();
      removedModelSetByUnit.set(unitId, removedSet);
    }
    if (!removedSet.has(modelId)) {
      removedSet.add(modelId);
      const removed = removedModelIdsByUnit.get(unitId) ?? [];
      removed.push(modelId);
      removedModelIdsByUnit.set(unitId, removed);
    }

    if (!instantDeath) {
      return;
    }
    let instantSet = instantDeathModelSetByUnit.get(unitId);
    if (!instantSet) {
      instantSet = new Set<string>();
      instantDeathModelSetByUnit.set(unitId, instantSet);
    }
    if (!instantSet.has(modelId)) {
      instantSet.add(modelId);
      const ids = instantDeathModelIdsByUnit.get(unitId) ?? [];
      ids.push(modelId);
      instantDeathModelIdsByUnit.set(unitId, ids);
    }
  };

  type ProfileSaveGroup = {
    unitId: string;
    profileSignature: string;
    assignments: Array<{ modelId: string; wound: { ap: number; instantDeath: boolean; strength?: number } }>;
  };
  const profileGroups = new Map<string, ProfileSaveGroup>();
  if (respectAllocatedModelIds) {
    for (let i = 0; i < allocatedModelRefs.length && i < pending.pendingWounds.length; i += 1) {
      const allocation = allocatedModelRefs[i];
      const wound = pending.pendingWounds[i];
      if (!allocation || !wound) {
        continue;
      }
      const unit = workingUnits.get(allocation.unitId);
      if (!unit || unit.modelsRemaining <= 0) {
        continue;
      }
      const model = unit.models.find((candidate) => candidate.id === allocation.modelId);
      if (!model) {
        continue;
      }
      const profileSignature = modelProfileSignature(model);
      const groupKey = `${allocation.unitId}::${profileSignature}`;
      const existing = profileGroups.get(groupKey);
      if (existing) {
        existing.assignments.push({ modelId: allocation.modelId, wound });
        continue;
      }
      profileGroups.set(groupKey, {
        unitId: allocation.unitId,
        profileSignature,
        assignments: [{ modelId: allocation.modelId, wound }]
      });
    }
  } else {
    let representative:
      | {
          unitId: string;
          modelId: string;
          profileSignature: string;
        }
      | null = null;
    for (const entry of pending.allocationPool) {
      const unit = workingUnits.get(entry.unitId);
      if (!unit || unit.modelsRemaining <= 0) {
        continue;
      }
      const model = unit.models.find((candidate) => candidate.id === entry.modelId);
      if (!model) {
        continue;
      }
      representative = {
        unitId: entry.unitId,
        modelId: entry.modelId,
        profileSignature: modelProfileSignature(model)
      };
      break;
    }
    if (representative) {
      const groupKey = `${representative.unitId}::${representative.profileSignature}`;
      profileGroups.set(groupKey, {
        unitId: representative.unitId,
        profileSignature: representative.profileSignature,
        assignments: pending.pendingWounds.map((wound) => ({ modelId: representative.modelId, wound }))
      });
    }
  }

  const chooseMostWoundedModelIndex = (models: ModelState[]): number => {
    let bestIndex = 0;
    for (let i = 1; i < models.length; i += 1) {
      const best = models[bestIndex];
      const candidate = models[i];
      if (!best || !candidate) {
        continue;
      }
      if (candidate.woundsRemaining < best.woundsRemaining) {
        bestIndex = i;
        continue;
      }
      if (candidate.woundsRemaining === best.woundsRemaining && candidate.id.localeCompare(best.id) < 0) {
        bestIndex = i;
      }
    }
    return bestIndex;
  };

  const sortedProfileGroups = Array.from(profileGroups.entries()).sort(([a], [b]) => a.localeCompare(b));
  for (const [, group] of sortedProfileGroups) {
    const unit = workingUnits.get(group.unitId);
    if (!unit || unit.modelsRemaining <= 0) {
      continue;
    }
    const profileModels = unit.models.filter((model) => modelProfileSignature(model) === group.profileSignature);
    if (profileModels.length === 0) {
      continue;
    }

    const profileSave = profileModels[0]?.armorSave ?? unit.armorSave;
    let groupFailed = 0;
    let groupInstantDeathFailed = 0;
    const failedAssignments: Array<{ modelId: string; instantDeath: boolean }> = [];
    for (const assignment of group.assignments) {
      const wound = assignment.wound;
      const armorAllowed = wound.ap === 0 || wound.ap > profileSave;
      if (armorAllowed) {
        const saveRoll = (rng.nextU32() % 6) + 1;
        if (saveRoll >= profileSave) {
          saveSuccesses += 1;
          continue;
        }
      }
      groupFailed += 1;
      if (wound.instantDeath) {
        groupInstantDeathFailed += 1;
      }
      failedAssignments.push({ modelId: assignment.modelId, instantDeath: wound.instantDeath });
    }
    failedSaves += groupFailed;
    instantDeathFailed += groupInstantDeathFailed;

    if (groupFailed <= 0) {
      continue;
    }

    const currentUnit = workingUnits.get(unit.id);
    if (!currentUnit) {
      continue;
    }
    if (respectAllocatedModelIds) {
      const groupModelsById = new Map(
        currentUnit.models
          .filter((model) => modelProfileSignature(model) === group.profileSignature)
          .map((model) => [model.id, { ...model }])
      );
      const removedInGroup = new Set<string>();

      const removeSpecificModel = (modelId: string, instantDeath: boolean): void => {
        if (removedInGroup.has(modelId)) {
          return;
        }
        if (!groupModelsById.has(modelId)) {
          return;
        }
        removedInGroup.add(modelId);
        groupModelsById.delete(modelId);
        recordRemovedModel(currentUnit.id, modelId, instantDeath);
      };

      for (const failed of failedAssignments) {
        if (removedInGroup.has(failed.modelId)) {
          continue;
        }
        const targetModel = groupModelsById.get(failed.modelId);
        if (!targetModel) {
          continue;
        }
        if (failed.instantDeath) {
          removeSpecificModel(failed.modelId, true);
          continue;
        }
        targetModel.woundsRemaining -= 1;
        if (targetModel.woundsRemaining <= 0) {
          removeSpecificModel(failed.modelId, false);
        } else {
          groupModelsById.set(failed.modelId, targetModel);
        }
      }

      const mergedModels = currentUnit.models
        .map((model) => {
          if (modelProfileSignature(model) !== group.profileSignature) {
            return model;
          }
          if (removedInGroup.has(model.id)) {
            return null;
          }
          return groupModelsById.get(model.id) ?? model;
        })
        .filter((model): model is ModelState => model !== null);
      workingUnits.set(currentUnit.id, withModelsAndRecenter(currentUnit, mergedModels));
    } else {
      const groupModels = currentUnit.models
        .filter((model) => modelProfileSignature(model) === group.profileSignature)
        .map((model) => ({ ...model }))
        .sort((a, b) => a.id.localeCompare(b.id));

      const removeGroupModel = (instantDeath: boolean, preferUnwounded: boolean): void => {
        if (groupModels.length <= 0) {
          return;
        }
        let chosenIndex = -1;
        if (preferUnwounded) {
          for (let i = 0; i < groupModels.length; i += 1) {
            const candidate = groupModels[i];
            if (!candidate) {
              continue;
            }
            if (candidate.woundsRemaining >= currentUnit.woundsPerModel) {
              chosenIndex = i;
              break;
            }
          }
        }
        if (chosenIndex < 0) {
          chosenIndex = chooseMostWoundedModelIndex(groupModels);
        }
        const chosen = groupModels[chosenIndex];
        if (!chosen) {
          return;
        }
        recordRemovedModel(currentUnit.id, chosen.id, instantDeath);
        groupModels.splice(chosenIndex, 1);
      };

      for (let i = 0; i < groupInstantDeathFailed; i += 1) {
        removeGroupModel(true, true);
      }

      const normalFailed = groupFailed - groupInstantDeathFailed;
      for (let i = 0; i < normalFailed; i += 1) {
        if (groupModels.length <= 0) {
          break;
        }
        const chosenIndex = chooseMostWoundedModelIndex(groupModels);
        const chosen = groupModels[chosenIndex];
        if (!chosen) {
          break;
        }
        chosen.woundsRemaining -= 1;
        if (chosen.woundsRemaining <= 0) {
          removeGroupModel(false, false);
        }
      }

      const updatedGroupById = new Map(groupModels.map((model) => [model.id, model]));
      const mergedModels = currentUnit.models
        .map((model) => {
          if (modelProfileSignature(model) !== group.profileSignature) {
            return model;
          }
          return updatedGroupById.get(model.id) ?? null;
        })
        .filter((model): model is ModelState => model !== null);
      workingUnits.set(currentUnit.id, withModelsAndRecenter(currentUnit, mergedModels));
    }
  }

  for (const [unitId, workingUnit] of workingUnits.entries()) {
    nextState.units[unitId] = workingUnit;
  }

  for (const unitId of affectedUnitIds) {
    const unit = nextState.units[unitId];
    if (!unit || unit.modelsRemaining > 0) {
      continue;
    }
    if (unit.isIndependentCharacter && unit.joinedToUnitId) {
      detachIndependentCharacter(nextState, unit.id);
    }
    const refreshed = nextState.units[unitId] ?? unit;
    for (const joinedIcId of joinedIndependentCharacterIds(refreshed)) {
      const joinedIc = nextState.units[joinedIcId];
      if (!joinedIc) {
        continue;
      }
      nextState.units[joinedIcId] = {
        ...joinedIc,
        joinedToUnitId: null,
        selectionLockedToHostUntilMovement: false
      };
    }
    nextState.units[unitId] = {
      ...refreshed,
      joinedIndependentCharacterIds: [],
      engagedWith: [],
      status: {
        ...refreshed.status,
        locked: false,
        fallingBack: false
      }
    };
  }

  nextState.pendingWoundAllocation = null;
  nextState.selectedUnitId = pending.targetId;

  const primaryTarget = nextState.units[pending.targetId];
  events.push({
    type: "SavesResolved",
    attackerId: pending.attackerId,
    targetId: pending.targetId,
    saveType: "armor",
    threshold: primaryTarget?.armorSave ?? 7,
    successes: saveSuccesses,
    failed: failedSaves,
    instantDeathFailed
  });

  for (const unitId of affectedUnitIds) {
    const beforeUnit = originalUnits.get(unitId);
    const afterUnit = nextState.units[unitId];
    if (!beforeUnit || !afterUnit) {
      continue;
    }
    const removedModelIds = removedModelIdsByUnit.get(unitId) ?? [];
    const instantDeathModelIds = instantDeathModelIdsByUnit.get(unitId) ?? [];
    events.push({
      type: "CasualtiesApplied",
      targetId: unitId,
      beforeModels: beforeUnit.modelsRemaining,
      removed: removedModelIds.length,
      afterModels: afterUnit.modelsRemaining
    });
    events.push({
      type: "ModelCasualtiesAllocated",
      targetId: unitId,
      removedModelIds,
      ...(instantDeathModelIds.length > 0 ? { instantDeathModelIds } : {}),
      method: "defender_allocated"
    });
    pushCoherencyEvent(events, nextState.units[unitId]);
  }
  return { failedSaves, instantDeathFailed };
}

function removeEngagement(unit: UnitState, otherId: string): UnitState {
  const remaining = unit.engagedWith.filter((id) => id !== otherId);
  return {
    ...unit,
    engagedWith: remaining,
    status: {
      ...unit.status,
      locked: remaining.length > 0
    }
  };
}

function firstEngagedEnemy(state: GameState, unit: UnitState): UnitState | null {
  const candidates = unit.engagedWith
    .map((id) => state.units[id])
    .filter((other): other is UnitState => Boolean(other && other.modelsRemaining > 0 && other.ownerId !== unit.ownerId))
    .sort((a, b) => {
      const unitGroup = chargeTargetGroupUnit(state, unit.id) ?? unit;
      const aGroup = chargeTargetGroupUnit(state, a.id) ?? a;
      const bGroup = chargeTargetGroupUnit(state, b.id) ?? b;
      const da = minModelEdgeDistance(unitGroup, aGroup);
      const db = minModelEdgeDistance(unitGroup, bGroup);
      if (Math.abs(da - db) > 1e-6) {
        return da - db;
      }
      return a.id.localeCompare(b.id);
    });
  return candidates[0] ?? null;
}

function sideModelIds(state: GameState, unitIds: string[]): string[] {
  const ids: string[] = [];
  for (const unitId of unitIds) {
    const unit = state.units[unitId];
    if (!unit || unit.modelsRemaining <= 0) {
      continue;
    }
    for (const model of activeModels(unit)) {
      ids.push(model.id);
    }
  }
  return ids.sort((a, b) => a.localeCompare(b));
}

function firstAliveEnemyInIds(state: GameState, sourceUnit: UnitState, enemyUnitIds: string[]): UnitState | null {
  const engagedEnemyIds = sourceUnit.engagedWith
    .filter((enemyId) => enemyUnitIds.includes(enemyId))
    .sort((a, b) => a.localeCompare(b));
  const candidateIds = engagedEnemyIds.length > 0 ? engagedEnemyIds : enemyUnitIds;
  let best: UnitState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const enemyId of candidateIds) {
    const enemy = state.units[enemyId];
    if (!enemy || enemy.modelsRemaining <= 0 || enemy.ownerId === sourceUnit.ownerId) {
      continue;
    }
    const enemyGroup = chargeTargetGroupUnit(state, enemy.id) ?? enemy;
    const d = minModelEdgeDistance(sourceUnit, enemyGroup);
    if (d < bestDistance - 1e-6 || (Math.abs(d - bestDistance) <= 1e-6 && (best === null || enemy.id.localeCompare(best.id) < 0))) {
      best = enemy;
      bestDistance = d;
    }
  }
  return best;
}

function emptyPendingMeleeTotals(): NonNullable<NonNullable<GameState["pendingMelee"]>["totals"]> {
  return {
    attackerAttacks: 0,
    attackerHits: 0,
    attackerWounds: 0,
    attackerUnsaved: 0,
    attackerInstantDeath: 0,
    defenderAttacks: 0,
    defenderHits: 0,
    defenderWounds: 0,
    defenderUnsaved: 0,
    defenderInstantDeath: 0
  };
}

function startAssaultWoundAllocation(
  nextState: GameState,
  events: Event[],
  attackerId: string,
  targetId: string,
  incomingWounds: Array<{ ap: number; instantDeath: boolean; strength?: number }>,
  rng: RulesRng
): boolean {
  if (incomingWounds.length <= 0) {
    return false;
  }
  const target = nextState.units[targetId];
  if (!target || target.modelsRemaining <= 0 || isVehicleUnit(target)) {
    return false;
  }
  const allocationPool = shootableTargetPool(nextState, target).map((entry) => ({
    unitId: entry.unitId,
    modelId: entry.model.id
  }));
  if (allocationPool.length === 0) {
    return false;
  }

  const basePendingAllocation: NonNullable<GameState["pendingWoundAllocation"]> = {
    source: "assault",
    attackerId,
    targetId,
    controllerPlayerId: target.ownerId,
    reason: "BRB v5: defending player allocates assault wounds to models before saves.",
    pendingWounds: incomingWounds.map((wound) => ({ ...wound })),
    allocationPool,
    allocatedModelRefs: []
  };

  if (!requiresManualWoundAllocation(nextState, basePendingAllocation)) {
    resolveCompletedWoundAllocation(nextState, basePendingAllocation, [], rng, events, { respectAllocatedModelIds: false });
    return false;
  }

  const pendingAllocation = withAutomaticAllocationPrefix(events, basePendingAllocation);
  if (pendingAllocation.allocatedModelRefs.length >= pendingAllocation.pendingWounds.length) {
    resolveCompletedWoundAllocation(nextState, pendingAllocation, pendingAllocation.allocatedModelRefs, rng, events);
    return false;
  }
  nextState.pendingWoundAllocation = pendingAllocation;
  events.push({
    type: "WoundAllocationPending",
    source: "assault",
    attackerId,
    targetId,
    controllerPlayerId: target.ownerId,
    reason: pendingAllocation.reason,
    totalUnsavedWounds: pendingAllocation.pendingWounds.length,
    nextWoundIndex: pendingAllocation.allocatedModelRefs.length + 1
  });
  return true;
}

function emitMeleeInitiativeStepResolved(nextState: GameState, events: Event[], pendingMelee: NonNullable<GameState["pendingMelee"]>): void {
  const summary = pendingMelee.stepSummary;
  if (!summary) {
    return;
  }
  const attackerSideIds = pendingMelee.attackerSideUnitIds ?? [];
  const defenderSideIds = pendingMelee.defenderSideUnitIds ?? [];
  const attackerCurrentIds = new Set(sideModelIds(nextState, attackerSideIds));
  const defenderCurrentIds = new Set(sideModelIds(nextState, defenderSideIds));
  const attackerRemovedModelIds = summary.attackerSideModelIdsAtStepStart.filter((id) => !attackerCurrentIds.has(id));
  const defenderRemovedModelIds = summary.defenderSideModelIdsAtStepStart.filter((id) => !defenderCurrentIds.has(id));

  events.push({
    type: "MeleeInitiativeStepResolved",
    attackerId: pendingMelee.attackerId,
    defenderId: pendingMelee.defenderId,
    initiative: summary.initiative,
    attackerStrikers: summary.attackerStrikers,
    attackerAttacks: summary.attackerAttacks,
    attackerHits: summary.attackerHits,
    attackerWounds: summary.attackerWounds,
    attackerUnsavedInflicted: summary.attackerUnsavedInflicted,
    attackerInstantDeathInflicted: summary.attackerInstantDeathInflicted,
    attackerRemovedModelIds,
    defenderStrikers: summary.defenderStrikers,
    defenderAttacks: summary.defenderAttacks,
    defenderHits: summary.defenderHits,
    defenderWounds: summary.defenderWounds,
    defenderUnsavedInflicted: summary.defenderUnsavedInflicted,
    defenderInstantDeathInflicted: summary.defenderInstantDeathInflicted,
    defenderRemovedModelIds
  });
}

function finalizeSimplifiedMultipleCombat(
  nextState: GameState,
  events: Event[],
  rng: RulesRng,
  pendingMelee: NonNullable<GameState["pendingMelee"]>
): void {
  const combatUnitIds = pendingMelee.combatUnitIds ?? [];
  const attackerSideIds = pendingMelee.attackerSideUnitIds ?? [];
  const defenderSideIds = pendingMelee.defenderSideUnitIds ?? [];
  const preCombat = pendingMelee.preCombatModelsByUnit ?? {};
  const totals = pendingMelee.totals ?? emptyPendingMeleeTotals();

  for (const unitId of combatUnitIds) {
    const unit = nextState.units[unitId];
    if (!unit || unit.modelsRemaining <= 0) {
      continue;
    }
    nextState.units[unitId] = {
      ...unit,
      status: {
        ...unit.status,
        hasFought: true
      }
    };
  }

  let attackerLosses = 0;
  let defenderLosses = 0;
  for (const unitId of attackerSideIds) {
    const before = preCombat[unitId] ?? (nextState.units[unitId]?.modelsRemaining ?? 0);
    const after = nextState.units[unitId]?.modelsRemaining ?? 0;
    attackerLosses += Math.max(0, before - after);
  }
  for (const unitId of defenderSideIds) {
    const before = preCombat[unitId] ?? (nextState.units[unitId]?.modelsRemaining ?? 0);
    const after = nextState.units[unitId]?.modelsRemaining ?? 0;
    defenderLosses += Math.max(0, before - after);
  }

  events.push({
    type: "MeleeRoundResolved",
    attackerId: pendingMelee.attackerId,
    defenderId: pendingMelee.defenderId,
    attackerAttacks: totals.attackerAttacks,
    attackerHits: totals.attackerHits,
    attackerWounds: totals.attackerWounds,
    attackerUnsaved: totals.attackerUnsaved,
    attackerInstantDeath: totals.attackerInstantDeath,
    defenderAttacks: totals.defenderAttacks,
    defenderHits: totals.defenderHits,
    defenderWounds: totals.defenderWounds,
    defenderUnsaved: totals.defenderUnsaved,
    defenderInstantDeath: totals.defenderInstantDeath
  });

  const isTwoUnitCombat = combatUnitIds.length === 2 && attackerSideIds.length === 1 && defenderSideIds.length === 1;
  if (isTwoUnitCombat) {
    const attackerUnit = nextState.units[pendingMelee.attackerId];
    const defenderUnit = nextState.units[pendingMelee.defenderId];
    if (!attackerUnit || !defenderUnit) {
      normalizeEngagementState(nextState);
      return;
    }
    const attackerAfter = attackerUnit.modelsRemaining;
    const defenderAfter = defenderUnit.modelsRemaining;

    const margin = Math.abs(defenderLosses - attackerLosses);
    let winnerId: string | null = null;
    let loserId: string | null = null;
    if (defenderLosses > attackerLosses) {
      winnerId = pendingMelee.attackerId;
      loserId = pendingMelee.defenderId;
    } else if (attackerLosses > defenderLosses) {
      winnerId = pendingMelee.defenderId;
      loserId = pendingMelee.attackerId;
    }

    events.push({
      type: "CombatResolved",
      attackerId: pendingMelee.attackerId,
      defenderId: pendingMelee.defenderId,
      attackerLosses,
      defenderLosses,
      winnerId,
      loserId,
      margin
    });

    const detachPair = (): void => {
      const currentAttacker = nextState.units[pendingMelee.attackerId];
      const currentDefender = nextState.units[pendingMelee.defenderId];
      if (currentAttacker) {
        nextState.units[pendingMelee.attackerId] = removeEngagement(currentAttacker, pendingMelee.defenderId);
      }
      if (currentDefender) {
        nextState.units[pendingMelee.defenderId] = removeEngagement(currentDefender, pendingMelee.attackerId);
      }
    };

    const winner = winnerId ? nextState.units[winnerId] : null;
    const loser = loserId ? nextState.units[loserId] : null;
    const bothAlive = attackerAfter > 0 && defenderAfter > 0;

    const offerConsolidation = (unitId: string): void => {
      const unit = nextState.units[unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        return;
      }
      if (isWalkerUnableToMakeAssaultMove(unit)) {
        return;
      }
      const maxDistance = (rng.nextU32() % 6) + 1;
      nextState.pendingConsolidation = { unitId, maxDistance };
      nextState.selectedUnitId = unitId;
      events.push({ type: "ConsolidationPending", unitId, maxDistance });
    };

    const resolveWinnerPostCombatMove = (unitId: string): void => {
      const unit = nextState.units[unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        return;
      }
      const stillEngagedEnemy = firstEngagedEnemy(nextState, unit);
      if (!stillEngagedEnemy) {
        offerConsolidation(unitId);
        return;
      }

      nextState.units[unit.id] = addEngagement(unit, stillEngagedEnemy.id);
      const refreshedEnemy = nextState.units[stillEngagedEnemy.id];
      if (refreshedEnemy) {
        nextState.units[stillEngagedEnemy.id] = addEngagement(refreshedEnemy, unit.id);
      }
      applyPileInTowardUnit(nextState, events, unit.id, stillEngagedEnemy.id);
    };

    if (!bothAlive) {
      detachPair();
      if (winner && loserId && nextState.units[loserId]?.modelsRemaining === 0 && winner.modelsRemaining > 0) {
        resolveWinnerPostCombatMove(winner.id);
      }
      normalizeEngagementState(nextState);
      return;
    }

    if (!winner || !loser) {
      pileInLockedPair(nextState, events, pendingMelee.attackerId, pendingMelee.defenderId);
      normalizeEngagementState(nextState);
      return;
    }

    if (loser.vehicleState?.isWalker) {
      pileInLockedPair(nextState, events, pendingMelee.attackerId, pendingMelee.defenderId);
      normalizeEngagementState(nextState);
      return;
    }

    const moraleRoll = roll2D6(rng);
    const effectiveLeadership = Math.max(2, joinedMoraleGroupLeadership(nextState, loser) - margin);
    const passedMorale = moraleRoll.total <= effectiveLeadership;
    events.push({
      type: "MoraleTested",
      unitId: loser.id,
      leadership: effectiveLeadership,
      rolls: moraleRoll.rolls,
      total: moraleRoll.total,
      passed: passedMorale,
      trigger: "combat"
    });

    if (passedMorale) {
      pileInLockedPair(nextState, events, pendingMelee.attackerId, pendingMelee.defenderId);
      normalizeEngagementState(nextState);
      return;
    }

    if (isWalkerUnableToMakeAssaultMove(winner)) {
      detachPair();
      const currentLoser = nextState.units[loser.id];
      if (currentLoser) {
        const fallbackRoll = roll2D6(rng);
        const fallbackMove = resolveFallbackMove(nextState, currentLoser, fallbackRoll.total);
        const fallbackTo = fallbackMove.to;
        const movedFallback = fallbackMove.moved;
        nextState.units[loser.id] = {
          ...movedFallback,
          status: {
            ...movedFallback.status,
            locked: movedFallback.engagedWith.length > 0,
            fallingBack: true
          }
        };
        const movedIcIds = moveJoinedIndependentCharactersWithHost(
          nextState,
          currentLoser,
          nextState.units[loser.id] ?? currentLoser,
          { fallingBack: true, locked: false }
        );
        events.push({
          type: "FallbackMoved",
          unitId: loser.id,
          from: { ...loser.pos },
          to: fallbackTo,
          distance: fallbackMove.movedDistance,
          reason: "failed_morale"
        });
        const fallbackUnit = nextState.units[loser.id];
        if (fallbackUnit && shouldDestroyFleeingUnitOffTable(nextState, fallbackUnit)) {
          destroyUnit(nextState, events, fallbackUnit.id);
        }
        pushCoherencyEvent(events, nextState.units[loser.id]);
        for (const icUnitId of movedIcIds) {
          const fallbackIcUnit = nextState.units[icUnitId];
          if (fallbackIcUnit && shouldDestroyFleeingUnitOffTable(nextState, fallbackIcUnit)) {
            destroyUnit(nextState, events, fallbackIcUnit.id);
          }
          pushCoherencyEvent(events, nextState.units[icUnitId]);
        }
      }
      normalizeEngagementState(nextState);
      return;
    }

    const winnerRoll = (rng.nextU32() % 6) + 1 + winner.initiative;
    const loserRoll = (rng.nextU32() % 6) + 1 + loser.initiative;
    const loserDestroyed = winnerRoll >= loserRoll;
    events.push({
      type: "SweepingAdvanceResolved",
      winnerId: winner.id,
      loserId: loser.id,
      winnerRoll,
      loserRoll,
      loserDestroyed
    });

    detachPair();

    if (loserDestroyed) {
      const currentLoser = nextState.units[loser.id];
      if (currentLoser) {
        nextState.units[loser.id] = {
          ...currentLoser,
          modelsRemaining: 0,
          models: [],
          engagedWith: [],
          status: {
            ...currentLoser.status,
            locked: false,
            fallingBack: false
          }
        };
        pushCoherencyEvent(events, nextState.units[loser.id]);
      }
    } else {
      const currentLoser = nextState.units[loser.id];
      if (currentLoser) {
        const fallbackRoll = roll2D6(rng);
        const fallbackMove = resolveFallbackMove(nextState, currentLoser, fallbackRoll.total);
        const fallbackTo = fallbackMove.to;
        const movedFallback = fallbackMove.moved;
        nextState.units[loser.id] = {
          ...movedFallback,
          status: {
            ...movedFallback.status,
            locked: movedFallback.engagedWith.length > 0,
            fallingBack: true
          }
        };
        const movedIcIds = moveJoinedIndependentCharactersWithHost(
          nextState,
          currentLoser,
          nextState.units[loser.id] ?? currentLoser,
          { fallingBack: true, locked: false }
        );
        events.push({
          type: "FallbackMoved",
          unitId: loser.id,
          from: { ...loser.pos },
          to: fallbackTo,
          distance: fallbackMove.movedDistance,
          reason: "failed_morale"
        });
        const fallbackUnit = nextState.units[loser.id];
        if (fallbackUnit && shouldDestroyFleeingUnitOffTable(nextState, fallbackUnit)) {
          destroyUnit(nextState, events, fallbackUnit.id);
        }
        pushCoherencyEvent(events, nextState.units[loser.id]);
        for (const icUnitId of movedIcIds) {
          const fallbackIcUnit = nextState.units[icUnitId];
          if (fallbackIcUnit && shouldDestroyFleeingUnitOffTable(nextState, fallbackIcUnit)) {
            destroyUnit(nextState, events, fallbackIcUnit.id);
          }
          pushCoherencyEvent(events, nextState.units[icUnitId]);
        }
      }
    }

    const winnerNow = nextState.units[winner.id];
    if (winnerNow && winnerNow.modelsRemaining > 0) {
      resolveWinnerPostCombatMove(winnerNow.id);
    }
    normalizeEngagementState(nextState);
    return;
  }

  const margin = Math.abs(defenderLosses - attackerLosses);
  let winnerId: string | null = null;
  let loserId: string | null = null;
  if (defenderLosses > attackerLosses) {
    winnerId = attackerSideIds
      .map((unitId) => nextState.units[unitId])
      .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
      .sort((a, b) => a.id.localeCompare(b.id))[0]?.id ?? pendingMelee.attackerId;
    loserId = defenderSideIds
      .map((unitId) => nextState.units[unitId])
      .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
      .sort((a, b) => a.id.localeCompare(b.id))[0]?.id ?? pendingMelee.defenderId;
  } else if (attackerLosses > defenderLosses) {
    winnerId = defenderSideIds
      .map((unitId) => nextState.units[unitId])
      .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
      .sort((a, b) => a.id.localeCompare(b.id))[0]?.id ?? pendingMelee.defenderId;
    loserId = attackerSideIds
      .map((unitId) => nextState.units[unitId])
      .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
      .sort((a, b) => a.id.localeCompare(b.id))[0]?.id ?? pendingMelee.attackerId;
  }

  events.push({
    type: "CombatResolved",
    attackerId: pendingMelee.attackerId,
    defenderId: pendingMelee.defenderId,
    attackerLosses,
    defenderLosses,
    winnerId,
    loserId,
    margin
  });

  // TODO: rule_id=M5_MULTIPLE_COMBAT_POST_COMBAT source_reference=BRB v5 assumption=multiple-combat post-combat morale/sweeping is simplified to pile-in/optional consolidation expected_future_behavior=resolve morale, sweeping advance, and consolidation per full combat side outcomes.
  const attackerAlive = attackerSideIds.some((unitId) => (nextState.units[unitId]?.modelsRemaining ?? 0) > 0);
  const defenderAlive = defenderSideIds.some((unitId) => (nextState.units[unitId]?.modelsRemaining ?? 0) > 0);
  if (attackerAlive && defenderAlive) {
    const pileInOrder = combatUnitIds
      .map((unitId) => nextState.units[unitId])
      .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
      .sort((a, b) => {
        const aIsActive = a.ownerId === nextState.activePlayerId ? 0 : 1;
        const bIsActive = b.ownerId === nextState.activePlayerId ? 0 : 1;
        if (aIsActive !== bIsActive) {
          return aIsActive - bIsActive;
        }
        return a.id.localeCompare(b.id);
      });
    for (const unit of pileInOrder) {
      const enemy = firstEngagedEnemy(nextState, unit);
      if (!enemy) {
        continue;
      }
      applyPileInTowardUnit(nextState, events, unit.id, enemy.id);
    }
    normalizeEngagementState(nextState);
    return;
  }

  const winningSideIds = attackerAlive ? attackerSideIds : defenderSideIds;
  const winner = winningSideIds
    .map((unitId) => nextState.units[unitId])
    .filter((unit): unit is UnitState => Boolean(unit && unit.modelsRemaining > 0))
    .sort((a, b) => a.id.localeCompare(b.id))[0];
  if (!winner) {
    normalizeEngagementState(nextState);
    return;
  }
  if (isWalkerUnableToMakeAssaultMove(winner)) {
    normalizeEngagementState(nextState);
    return;
  }
  const maxDistance = (rng.nextU32() % 6) + 1;
  nextState.pendingConsolidation = { unitId: winner.id, maxDistance };
  nextState.selectedUnitId = winner.id;
  events.push({ type: "ConsolidationPending", unitId: winner.id, maxDistance });
  normalizeEngagementState(nextState);
}

function continuePendingMelee(nextState: GameState, events: Event[], rng: RulesRng): void {
  while (nextState.pendingMelee && !nextState.pendingWoundAllocation) {
    const pendingMelee = nextState.pendingMelee;
    const combatUnitIds = pendingMelee.combatUnitIds ?? [];
    const attackerSideIds = (pendingMelee.attackerSideUnitIds ?? []).filter(
      (unitId) => (nextState.units[unitId]?.modelsRemaining ?? 0) > 0
    );
    const defenderSideIds = (pendingMelee.defenderSideUnitIds ?? []).filter(
      (unitId) => (nextState.units[unitId]?.modelsRemaining ?? 0) > 0
    );
    pendingMelee.attackerSideUnitIds = attackerSideIds;
    pendingMelee.defenderSideUnitIds = defenderSideIds;

    if (pendingMelee.stepPendingAllocations && pendingMelee.stepPendingAllocations.length > 0) {
      const nextBatch = pendingMelee.stepPendingAllocations.shift();
      if (!nextBatch) {
        nextState.pendingMelee = pendingMelee;
        continue;
      }
      const paused = startAssaultWoundAllocation(
        nextState,
        events,
        nextBatch.attackerId,
        nextBatch.targetId,
        nextBatch.pendingWounds,
        rng
      );
      nextState.pendingMelee = pendingMelee;
      if (paused) {
        return;
      }
      continue;
    }

    if (pendingMelee.stepSummary) {
      const totals = pendingMelee.totals ?? emptyPendingMeleeTotals();
      totals.attackerUnsaved += pendingMelee.stepSummary.attackerUnsavedInflicted;
      totals.attackerInstantDeath += pendingMelee.stepSummary.attackerInstantDeathInflicted;
      totals.defenderUnsaved += pendingMelee.stepSummary.defenderUnsavedInflicted;
      totals.defenderInstantDeath += pendingMelee.stepSummary.defenderInstantDeathInflicted;
      pendingMelee.totals = totals;
      emitMeleeInitiativeStepResolved(nextState, events, pendingMelee);
      pendingMelee.stepSummary = null;
      pendingMelee.nextInitiativeIndex = (pendingMelee.nextInitiativeIndex ?? 0) + 1;
      nextState.pendingMelee = pendingMelee;
      continue;
    }

    if (attackerSideIds.length === 0 || defenderSideIds.length === 0) {
      finalizeSimplifiedMultipleCombat(nextState, events, rng, pendingMelee);
      nextState.pendingMelee = null;
      return;
    }

    const initiativeSteps = pendingMelee.initiativeSteps ?? [];
    const nextStepIndex = pendingMelee.nextInitiativeIndex ?? 0;
    const stepInitiative = initiativeSteps[nextStepIndex];
    if (stepInitiative === undefined) {
      finalizeSimplifiedMultipleCombat(nextState, events, rng, pendingMelee);
      nextState.pendingMelee = null;
      return;
    }

    const attackerSideModelIdsAtStepStart = sideModelIds(nextState, attackerSideIds);
    const defenderSideModelIdsAtStepStart = sideModelIds(nextState, defenderSideIds);

    const attackerStrikers: Array<{ unitId: string; model: ModelState }> = [];
    for (const unitId of attackerSideIds) {
      const unit = nextState.units[unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        continue;
      }
      for (const model of activeModels(unit)) {
        if (meleeInitiativeForModel(unit, model) === stepInitiative) {
          attackerStrikers.push({ unitId: unit.id, model });
        }
      }
    }
    const defenderStrikers: Array<{ unitId: string; model: ModelState }> = [];
    for (const unitId of defenderSideIds) {
      const unit = nextState.units[unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        continue;
      }
      for (const model of activeModels(unit)) {
        if (meleeInitiativeForModel(unit, model) === stepInitiative) {
          defenderStrikers.push({ unitId: unit.id, model });
        }
      }
    }

    const attackerWoundsByTarget = new Map<string, Array<{ ap: number; instantDeath: boolean; strength?: number }>>();
    const defenderWoundsByTarget = new Map<string, Array<{ ap: number; instantDeath: boolean; strength?: number }>>();

    const stepSummary: NonNullable<NonNullable<GameState["pendingMelee"]>["stepSummary"]> = {
      initiative: stepInitiative,
      attackerStrikers: attackerStrikers.length,
      attackerAttacks: 0,
      attackerHits: 0,
      attackerWounds: 0,
      attackerUnsavedInflicted: 0,
      attackerInstantDeathInflicted: 0,
      defenderStrikers: defenderStrikers.length,
      defenderAttacks: 0,
      defenderHits: 0,
      defenderWounds: 0,
      defenderUnsavedInflicted: 0,
      defenderInstantDeathInflicted: 0,
      attackerSideModelIdsAtStepStart,
      defenderSideModelIdsAtStepStart
    };

    const resolveStriker = (
      sourceUnit: UnitState,
      sourceModel: ModelState,
      targetUnit: UnitState,
      sourceHasChargeBonus: boolean
    ): { attacks: number; hits: number; wounds: Array<{ ap: number; instantDeath: boolean; strength?: number }>; vehicleDamageInflicted: number } => {
      let perModelAttacks = meleeAttackCountForModel(sourceUnit, sourceModel, sourceHasChargeBonus);
      let modelHits = 0;
      const wounds: Array<{ ap: number; instantDeath: boolean; strength?: number }> = [];
      let vehicleDamageInflicted = 0;

      if (isVehicleUnit(targetUnit)) {
        const targetVehicle = targetUnit.vehicleState;
        if (!targetVehicle) {
          return { attacks: perModelAttacks, hits: 0, wounds, vehicleDamageInflicted };
        }
        const grenadeAssaultAgainstWalker = targetVehicle.isWalker && isGrenadeAssaultWeaponId(sourceModel.meleeWeapon?.id);
        if (grenadeAssaultAgainstWalker) {
          perModelAttacks = 1;
        }
        const autoHit = !targetVehicle.isWalker && (targetVehicle.immobilized || targetVehicle.movedInPreviousMovementPhase <= 0);
        if (autoHit) {
          modelHits = perModelAttacks;
        } else {
          // TODO: rule_id=M5_GRENADE_WALKER_START_ASSAULT source_reference=BRB v5 assumption=grenade-vs-walker to-hit uses current stunned/immobilized state expected_future_behavior=snapshot stunned/immobilized state at assault-phase start for grenade hit threshold.
          const vehicleHitThreshold = targetVehicle.isWalker
            ? grenadeAssaultAgainstWalker
              ? targetVehicle.stunned || targetVehicle.immobilized
                ? meleeHitThreshold(modelWeaponSkill(sourceUnit, sourceModel), targetUnit.weaponSkill)
                : 6
              : meleeHitThreshold(modelWeaponSkill(sourceUnit, sourceModel), targetUnit.weaponSkill)
            : 4;
          const hitRolls = rollD6(rng, perModelAttacks);
          modelHits = hitRolls.filter((roll) => roll >= vehicleHitThreshold).length;
        }
      } else {
        const hitThreshold = meleeHitThreshold(modelWeaponSkill(sourceUnit, sourceModel), targetUnit.weaponSkill);
        const hitRolls = rollD6(rng, perModelAttacks);
        modelHits = hitRolls.filter((roll) => roll >= hitThreshold).length;
      }

      if (isVehicleUnit(targetUnit)) {
        const targetVehicle = nextState.units[targetUnit.id];
        if (!targetVehicle?.vehicleState || !targetVehicle.vehicleArmor) {
          return { attacks: perModelAttacks, hits: modelHits, wounds, vehicleDamageInflicted };
        }
        const armorValue = targetVehicle.vehicleState.isWalker ? targetVehicle.vehicleArmor.front : targetVehicle.vehicleArmor.rear;
        const penetrationRolls = rollD6(rng, modelHits);
        for (const penRoll of penetrationRolls) {
          const totalPen = penRoll + meleeStrengthForModel(sourceUnit, sourceModel);
          let hitKind: "glancing" | "penetrating" | null = null;
          if (totalPen === armorValue) {
            hitKind = "glancing";
          } else if (totalPen > armorValue) {
            hitKind = "penetrating";
          }
          if (!hitKind) {
            continue;
          }
          const damageRoll = (rng.nextU32() % 6) + 1;
          const modifier =
            (hitKind === "glancing" ? -2 : 0) +
            ((meleeApForModel(sourceModel) ?? 0) === 1 ? 1 : 0) +
            (targetVehicle.vehicleState.openTopped ? 1 : 0);
          const modifiedRoll = Math.max(1, Math.min(6, damageRoll + modifier));
          applyResolvedVehicleDamage(nextState, events, sourceUnit.id, targetUnit.id, hitKind, damageRoll, modifier, modifiedRoll);
          vehicleDamageInflicted += 1;
          if ((nextState.units[targetUnit.id]?.modelsRemaining ?? 0) <= 0) {
            break;
          }
        }
        return { attacks: perModelAttacks, hits: modelHits, wounds, vehicleDamageInflicted };
      }

      const modelStrength = meleeStrengthForModel(sourceUnit, sourceModel);
      const woundThresholdStep = woundThreshold(modelStrength, targetUnit.toughness);
      const woundRolls = rollD6(rng, modelHits);
      const modelWounds = woundRolls.filter((roll) => roll >= woundThresholdStep).length;
      for (let i = 0; i < modelWounds; i += 1) {
        const ap = meleeApForModel(sourceModel);
        wounds.push({ ap: ap ?? 0, instantDeath: modelStrength >= targetUnit.toughness * 2, strength: modelStrength });
      }
      return { attacks: perModelAttacks, hits: modelHits, wounds, vehicleDamageInflicted };
    };

    for (const striker of attackerStrikers) {
      const sourceUnit = nextState.units[striker.unitId];
      if (!sourceUnit || sourceUnit.modelsRemaining <= 0) {
        continue;
      }
      const target = firstAliveEnemyInIds(nextState, sourceUnit, defenderSideIds);
      if (!target) {
        continue;
      }
      const resolved = resolveStriker(sourceUnit, striker.model, target, sourceUnit.status.hasCharged);
      stepSummary.attackerAttacks += resolved.attacks;
      stepSummary.attackerHits += resolved.hits;
      stepSummary.attackerWounds += resolved.wounds.length + resolved.vehicleDamageInflicted;
      stepSummary.attackerUnsavedInflicted += resolved.vehicleDamageInflicted;
      if (resolved.wounds.length > 0) {
        const current = attackerWoundsByTarget.get(target.id) ?? [];
        current.push(...resolved.wounds);
        attackerWoundsByTarget.set(target.id, current);
      }
    }

    for (const striker of defenderStrikers) {
      const sourceUnit = nextState.units[striker.unitId];
      if (!sourceUnit || sourceUnit.modelsRemaining <= 0) {
        continue;
      }
      const target = firstAliveEnemyInIds(nextState, sourceUnit, attackerSideIds);
      if (!target) {
        continue;
      }
      const resolved = resolveStriker(sourceUnit, striker.model, target, false);
      stepSummary.defenderAttacks += resolved.attacks;
      stepSummary.defenderHits += resolved.hits;
      stepSummary.defenderWounds += resolved.wounds.length + resolved.vehicleDamageInflicted;
      stepSummary.defenderUnsavedInflicted += resolved.vehicleDamageInflicted;
      if (resolved.wounds.length > 0) {
        const current = defenderWoundsByTarget.get(target.id) ?? [];
        current.push(...resolved.wounds);
        defenderWoundsByTarget.set(target.id, current);
      }
    }

    const allocationBatches: NonNullable<NonNullable<GameState["pendingMelee"]>["stepPendingAllocations"]> = [];
    for (const [targetId, wounds] of Array.from(attackerWoundsByTarget.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      const target = nextState.units[targetId];
      if (!target || target.modelsRemaining <= 0 || isVehicleUnit(target)) {
        continue;
      }
      if (wounds.length > 0) {
        allocationBatches.push({
          attackerId: pendingMelee.attackerId,
          targetId,
          pendingWounds: wounds.map((wound) => ({ ...wound }))
        });
      }
    }
    for (const [targetId, wounds] of Array.from(defenderWoundsByTarget.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      const target = nextState.units[targetId];
      if (!target || target.modelsRemaining <= 0 || isVehicleUnit(target)) {
        continue;
      }
      if (wounds.length > 0) {
        allocationBatches.push({
          attackerId: pendingMelee.defenderId,
          targetId,
          pendingWounds: wounds.map((wound) => ({ ...wound }))
        });
      }
    }

    const totals = pendingMelee.totals ?? emptyPendingMeleeTotals();
    totals.attackerAttacks += stepSummary.attackerAttacks;
    totals.attackerHits += stepSummary.attackerHits;
    totals.attackerWounds += stepSummary.attackerWounds;
    totals.defenderAttacks += stepSummary.defenderAttacks;
    totals.defenderHits += stepSummary.defenderHits;
    totals.defenderWounds += stepSummary.defenderWounds;

    pendingMelee.totals = totals;
    pendingMelee.stepSummary = stepSummary;
    pendingMelee.stepPendingAllocations = allocationBatches;
    pendingMelee.combatUnitIds = combatUnitIds;
    nextState.pendingMelee = pendingMelee;
  }
}

function resolveCasualtyMoraleAtEndOfPhase(state: GameState, events: Event[], rng: RulesRng): void {
  const unitIds = Object.keys(state.units).sort((a, b) => a.localeCompare(b));
  for (const unitId of unitIds) {
    const unit = state.units[unitId];
    if (!unit || unit.modelsRemaining <= 0 || unit.status.fallingBack) {
      continue;
    }
    if (unit.isIndependentCharacter && unit.joinedToUnitId) {
      continue;
    }

    const moraleGroupIds = joinedMoraleGroupUnitIds(state, unit);
    const phaseStartModels = moraleGroupIds.reduce((sum, memberId) => {
      const member = state.units[memberId];
      const phaseStart = state.phaseStartModelsRemaining[memberId];
      if (phaseStart !== undefined) {
        return sum + phaseStart;
      }
      return sum + (member?.modelsRemaining ?? 0);
    }, 0);
    if (phaseStartModels <= 0) {
      continue;
    }
    const currentModels = moraleGroupIds.reduce((sum, memberId) => sum + (state.units[memberId]?.modelsRemaining ?? 0), 0);
    const lossesThisPhase = Math.max(0, phaseStartModels - currentModels);
    const moraleTriggerLosses = Math.max(1, Math.ceil(phaseStartModels * 0.25));
    if (lossesThisPhase < moraleTriggerLosses) {
      continue;
    }

    const moraleRoll = roll2D6(rng);
    const leadership = joinedMoraleGroupLeadership(state, unit);
    const passedMorale = moraleRoll.total <= leadership;
    events.push({
      type: "MoraleTested",
      unitId: unit.id,
      leadership,
      rolls: moraleRoll.rolls,
      total: moraleRoll.total,
      passed: passedMorale,
      trigger: "casualties"
    });

    if (passedMorale) {
      continue;
    }

    const fallbackMove = resolveFallbackMove(state, unit, moraleRoll.total);
    const fallbackTo = fallbackMove.to;
    const movedFallback = fallbackMove.moved;
    state.units[unit.id] = {
      ...movedFallback,
      status: {
        ...movedFallback.status,
        fallingBack: true
      }
    };
    const movedIcIds = moveJoinedIndependentCharactersWithHost(
      state,
      unit,
      state.units[unit.id] ?? unit,
      { fallingBack: true, locked: false }
    );
    events.push({
      type: "FallbackMoved",
      unitId: unit.id,
      from: { ...unit.pos },
      to: fallbackTo,
      distance: fallbackMove.movedDistance,
      reason: "failed_morale"
    });
    const fallbackUnit = state.units[unit.id];
    if (fallbackUnit && shouldDestroyFleeingUnitOffTable(state, fallbackUnit)) {
      destroyUnit(state, events, fallbackUnit.id);
    }
    pushCoherencyEvent(events, state.units[unit.id]);
    for (const icUnitId of movedIcIds) {
      const fallbackIcUnit = state.units[icUnitId];
      if (fallbackIcUnit && shouldDestroyFleeingUnitOffTable(state, fallbackIcUnit)) {
        destroyUnit(state, events, fallbackIcUnit.id);
      }
      pushCoherencyEvent(events, state.units[icUnitId]);
    }
  }
}

function currentAssaultSubphase(state: GameState): "charge" | "defender_reaction" | "fight" {
  if (state.phase !== "assault") {
    return "charge";
  }
  // Legacy compatibility: older fixtures that set phase="assault" without a subphase
  // are treated as fight-time states.
  return state.assaultSubphase ?? "fight";
}

function hasAnyLegalChargeDeclaration(state: GameState): boolean {
  const friendlyUnits = Object.values(state.units)
    .filter((unit) => unit.ownerId === state.activePlayerId && unit.modelsRemaining > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
  const enemyUnits = Object.values(state.units)
    .filter((unit) => unit.ownerId !== state.activePlayerId && unit.modelsRemaining > 0)
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const charger of friendlyUnits) {
    for (const target of enemyUnits) {
      if (isActionLegal(state, { type: "DeclareCharge", chargerId: charger.id, targetId: target.id }).ok) {
        return true;
      }
    }
  }
  return false;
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

function firstChargedEnemyForReaction(state: GameState, defender: UnitState): UnitState | null {
  const candidates = defender.engagedWith
    .map((enemyId) => state.units[enemyId])
    .filter(
      (enemy): enemy is UnitState =>
        Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== defender.ownerId && enemy.status.hasCharged)
    )
    .sort((a, b) => {
      const defenderGroup = chargeTargetGroupUnit(state, defender.id) ?? defender;
      const aGroup = chargeTargetGroupUnit(state, a.id) ?? a;
      const bGroup = chargeTargetGroupUnit(state, b.id) ?? b;
      const da = minModelEdgeDistance(defenderGroup, aGroup);
      const db = minModelEdgeDistance(defenderGroup, bGroup);
      if (Math.abs(da - db) > 1e-6) {
        return da - db;
      }
      return a.id.localeCompare(b.id);
    });
  return candidates[0] ?? null;
}

function resolveDefenderReactionSubphase(state: GameState, events: Event[]): void {
  const defenders = Object.values(state.units)
    .filter((unit) => unit.modelsRemaining > 0 && unit.ownerId !== state.activePlayerId && unit.status.locked)
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const defender of defenders) {
    const liveDefender = state.units[defender.id];
    if (!liveDefender || liveDefender.modelsRemaining <= 0) {
      continue;
    }
    const toward = firstChargedEnemyForReaction(state, liveDefender);
    if (!toward) {
      continue;
    }
    const from = { ...liveDefender.pos };
    const targetGroup = chargeTargetGroupUnit(state, toward.id) ?? toward;
    const lockTargetUnitIds = expandUnitIdsWithJoinedGroupMembers(state, liveDefender.engagedWith);
    const reactionMove = resolveChargePerModel(state, liveDefender, targetGroup, MAX_DEFENDER_REACTION_DISTANCE_INCHES, {
      moveOnlyModelsNotInBaseContact: true,
      baseContactLockTargetUnitIds: lockTargetUnitIds
    });
    const reactedDefender = reactionMove.moved;
    state.units[liveDefender.id] = reactedDefender;
    const movedIcIds = moveJoinedIndependentCharactersWithHost(state, liveDefender, reactedDefender);
    const movedDistance = distance(from, reactedDefender.pos);
    if (movedDistance > 1e-6) {
      events.push({
        type: "DistanceMeasured",
        unitId: liveDefender.id,
        from,
        to: { ...reactedDefender.pos },
        distance: movedDistance
      });
      events.push({
        type: "UnitMoved",
        unitId: liveDefender.id,
        from,
        to: { ...reactedDefender.pos },
        movedDistance
      });
    }
    pushCoherencyEvent(events, state.units[liveDefender.id]);
    for (const icUnitId of movedIcIds) {
      pushCoherencyEvent(events, state.units[icUnitId]);
    }
  }
}

function runMovementPhaseStart(state: GameState, events: Event[], rng: RulesRng): void {
  state.turnNumber += 1;
  state.activePlayerId = nextActivePlayerId(state.activePlayerId);
  state.units = Object.fromEntries(Object.entries(state.units).map(([unitId, unit]) => [unitId, resetUnitForTurn(unit)]));
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.ownerId !== state.activePlayerId || !unit.isIndependentCharacter) {
      continue;
    }
    state.units[unitId] = {
      ...unit,
      selectionLockedToHostUntilMovement: false
    };
  }

  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== state.activePlayerId || !unit.status.fallingBack || unit.modelsRemaining <= 0) {
      continue;
    }
    if (unit.isIndependentCharacter && unit.joinedToUnitId) {
      continue;
    }

    const regroup = roll2D6(rng);
    const regroupLeadership = joinedMoraleGroupLeadership(state, unit);
    const regroupPassed = regroup.total <= regroupLeadership;
    events.push({
      type: "RegroupTested",
      unitId: unit.id,
      leadership: regroupLeadership,
      rolls: regroup.rolls,
      total: regroup.total,
      passed: regroupPassed
    });

    if (regroupPassed) {
      state.units[unit.id] = {
        ...unit,
        status: {
          ...unit.status,
          fallingBack: false
        }
      };
      moveJoinedIndependentCharactersWithHost(
        state,
        unit,
        state.units[unit.id] ?? unit,
        { fallingBack: false, locked: false }
      );
      events.push({ type: "Regrouped", unitId: unit.id });
      continue;
    }

    const fallbackRoll = roll2D6(rng);
    const fallbackDistance = fallbackRoll.total;
    const fallbackMove = resolveFallbackMove(state, unit, fallbackDistance);
    const to = fallbackMove.to;
    const movedFallback = fallbackMove.moved;
    state.units[unit.id] = {
      ...movedFallback,
      status: {
        ...movedFallback.status,
        fallingBack: true
      }
    };
    const movedIcIds = moveJoinedIndependentCharactersWithHost(
      state,
      unit,
      state.units[unit.id] ?? unit,
      { fallingBack: true, locked: false }
    );
    events.push({
      type: "FallbackMoved",
      unitId: unit.id,
      from: { ...unit.pos },
      to,
      distance: fallbackMove.movedDistance,
      reason: "failed_regroup"
    });
    const fallbackUnit = state.units[unit.id];
    if (fallbackUnit && shouldDestroyFleeingUnitOffTable(state, fallbackUnit)) {
      destroyUnit(state, events, fallbackUnit.id);
    }
    pushCoherencyEvent(events, state.units[unit.id]);
    for (const icUnitId of movedIcIds) {
      const fallbackIcUnit = state.units[icUnitId];
      if (fallbackIcUnit && shouldDestroyFleeingUnitOffTable(state, fallbackIcUnit)) {
        destroyUnit(state, events, fallbackIcUnit.id);
      }
      pushCoherencyEvent(events, state.units[icUnitId]);
    }
  }
}

function allPlayerIds(state: GameState): string[] {
  return Array.from(new Set([...Object.keys(state.completedTurnsByPlayer), ...Object.values(state.units).map((unit) => unit.ownerId)])).sort(
    (a, b) => a.localeCompare(b)
  );
}

function modelsRemainingByPlayer(state: GameState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const playerId of allPlayerIds(state)) {
    counts[playerId] = 0;
  }
  for (const unit of Object.values(state.units)) {
    counts[unit.ownerId] = (counts[unit.ownerId] ?? 0) + Math.max(0, unit.modelsRemaining);
  }
  return counts;
}

function setGameOutcome(state: GameState, events: Event[], outcome: GameOutcome): void {
  state.gameOutcome = {
    reason: outcome.reason,
    winnerPlayerId: outcome.winnerPlayerId,
    loserPlayerId: outcome.loserPlayerId,
    modelsRemainingByPlayer: { ...outcome.modelsRemainingByPlayer },
    completedTurnsByPlayer: { ...outcome.completedTurnsByPlayer }
  };
  events.push({
    type: "GameEnded",
    reason: outcome.reason,
    winnerPlayerId: outcome.winnerPlayerId,
    loserPlayerId: outcome.loserPlayerId,
    modelsRemainingByPlayer: { ...outcome.modelsRemainingByPlayer },
    completedTurnsByPlayer: { ...outcome.completedTurnsByPlayer }
  });
}

function evaluateGameOutcome(state: GameState, events: Event[]): boolean {
  if (state.gameOutcome) {
    return true;
  }

  const players = allPlayerIds(state);
  const completedTurnsByPlayer = Object.fromEntries(
    players.map((playerId) => [playerId, state.completedTurnsByPlayer[playerId] ?? 0])
  );
  state.completedTurnsByPlayer = completedTurnsByPlayer;
  const modelCounts = modelsRemainingByPlayer(state);
  const playersWithModels = players.filter((playerId) => (modelCounts[playerId] ?? 0) > 0);

  if (players.length >= 2 && playersWithModels.length <= 1) {
    const winnerPlayerId = playersWithModels[0] ?? null;
    const loserPlayerId = players.find((playerId) => playerId !== winnerPlayerId) ?? null;
    setGameOutcome(state, events, {
      reason: "elimination",
      winnerPlayerId,
      loserPlayerId,
      modelsRemainingByPlayer: modelCounts,
      completedTurnsByPlayer
    });
    return true;
  }

  const turnLimitReached = players.length >= 2 && players.every((playerId) => (completedTurnsByPlayer[playerId] ?? 0) >= TURN_LIMIT_PER_PLAYER);
  if (!turnLimitReached) {
    return false;
  }

  let bestPlayerId: string | null = null;
  let bestCount = Number.NEGATIVE_INFINITY;
  let tie = false;
  for (const playerId of players) {
    const count = modelCounts[playerId] ?? 0;
    if (count > bestCount) {
      bestPlayerId = playerId;
      bestCount = count;
      tie = false;
      continue;
    }
    if (count === bestCount) {
      tie = true;
    }
  }

  const winnerPlayerId = tie ? null : bestPlayerId;
  const loserPlayerId = winnerPlayerId ? players.find((playerId) => playerId !== winnerPlayerId) ?? null : null;
  setGameOutcome(state, events, {
    reason: "turn_limit",
    winnerPlayerId,
    loserPlayerId,
    modelsRemainingByPlayer: modelCounts,
    completedTurnsByPlayer
  });
  return true;
}

function completeTurnAndStartNextMovement(state: GameState, events: Event[], rng: RulesRng): boolean {
  const currentActivePlayerId = state.activePlayerId;
  state.completedTurnsByPlayer = {
    ...state.completedTurnsByPlayer,
    [currentActivePlayerId]: (state.completedTurnsByPlayer[currentActivePlayerId] ?? 0) + 1
  };

  if (evaluateGameOutcome(state, events)) {
    return true;
  }

  runMovementPhaseStart(state, events, rng);
  state.phaseStartModelsRemaining = Object.fromEntries(
    Object.entries(state.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
  );
  normalizeEngagementState(state);
  return false;
}

export function applyAction(state: GameState, action: Action, rng: RulesRng): ActionResult {
  action = normalizeActionForJoinedIndependentCharacters(state, action);
  const legal = isActionLegal(state, action);
  if (!legal.ok) {
    return {
      nextState: { ...state, rngState: rng.getState() },
      events: [{ type: "ActionRejected", actionType: action.type, reason: legal.reason ?? "Illegal action." }]
    };
  }

  const nextState = cloneState(state);
  const events: Event[] = [];

  if (action.type === "SelectUnit") {
    const selectedUnitId = resolveSelectableUnitId(nextState, action.unitId);
    nextState.selectedUnitId = selectedUnitId;
    nextState.rngState = rng.getState();
    events.push({ type: "UnitSelected", unitId: selectedUnitId });
    return { nextState, events };
  }

  if (action.type === "ClearSelection") {
    nextState.selectedUnitId = null;
    nextState.rngState = rng.getState();
    events.push({ type: "SelectionCleared" });
    return { nextState, events };
  }

  if (action.type === "JoinIndependentCharacter") {
    const ic = nextState.units[action.icUnitId];
    const unit = nextState.units[action.unitId];
    if (!ic || !unit) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Independent character or target unit missing at apply time." }]
      };
    }
    attachIndependentCharacter(nextState, ic.id, unit.id);
    const updatedIc = nextState.units[ic.id] ?? ic;
    const updatedUnit = nextState.units[unit.id] ?? unit;
    nextState.units[ic.id] = {
      ...updatedIc,
      status: {
        ...updatedIc.status,
        hasMoved: true
      }
    };
    nextState.units[unit.id] = {
      ...updatedUnit,
      status: {
        ...updatedUnit.status,
        hasMoved: true
      }
    };
    nextState.selectedUnitId = unit.id;
    nextState.rngState = rng.getState();
    events.push({
      type: "IndependentCharacterJoined",
      icUnitId: ic.id,
      unitId: unit.id
    });
    return { nextState, events };
  }

  if (action.type === "LeaveIndependentCharacter") {
    const ic = nextState.units[action.icUnitId];
    if (!ic || !ic.joinedToUnitId) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Independent character join state missing at apply time." }]
      };
    }
    const formerHostId = detachIndependentCharacter(nextState, ic.id);
    nextState.selectedUnitId = ic.id;
    nextState.rngState = rng.getState();
    events.push({
      type: "IndependentCharacterLeft",
      icUnitId: ic.id,
      unitId: formerHostId ?? ic.joinedToUnitId
    });
    return { nextState, events };
  }

  if (action.type === "SetUnitShootingMode") {
    const unit = nextState.units[action.unitId];
    if (!unit) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Unit not found at apply time." }]
      };
    }
    nextState.units[action.unitId] = {
      ...unit,
      shootingMode: action.mode
    };
    nextState.rngState = rng.getState();
    events.push({ type: "UnitShootingModeSet", unitId: action.unitId, mode: action.mode });
    return { nextState, events };
  }

  if (action.type === "SetUnitWeaponProfile") {
    const unit = nextState.units[action.unitId];
    if (!unit) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Unit not found at apply time." }]
      };
    }
    nextState.units[action.unitId] = {
      ...unit,
      selectedWeaponProfiles: {
        ...unit.selectedWeaponProfiles,
        [action.slotId]: action.profileId
      }
    };
    nextState.rngState = rng.getState();
    events.push({
      type: "UnitWeaponProfileSet",
      unitId: action.unitId,
      slotId: action.slotId,
      profileId: action.profileId
    });
    return { nextState, events };
  }

  if (action.type === "EndPhase") {
    const fromPhase = nextState.phase;
    const pushPhaseChanged = (from: GameState["phase"], to: GameState["phase"]): void => {
      events.push({
        type: "PhaseChanged",
        fromPhase: from,
        toPhase: to,
        turnNumber: nextState.turnNumber,
        activePlayerId: nextState.activePlayerId
      });
    };
    if (fromPhase === "assault") {
      const subphase = currentAssaultSubphase(nextState);
      if (subphase === "charge") {
        nextState.pendingCharge = null;
        nextState.pendingMelee = null;
        nextState.assaultSubphase = "defender_reaction";
        events.push({
          type: "AssaultSubphaseChanged",
          fromSubphase: "charge",
          toSubphase: "defender_reaction"
        });

        resolveDefenderReactionSubphase(nextState, events);
        normalizeEngagementState(nextState);

        nextState.assaultSubphase = "fight";
        events.push({
          type: "AssaultSubphaseChanged",
          fromSubphase: "defender_reaction",
          toSubphase: "fight"
        });
        if (hasUnresolvedActivePlayerFight(nextState)) {
          nextState.rngState = rng.getState();
          return { nextState, events };
        }
        nextState.phase = "movement";
        nextState.assaultSubphase = null;
        nextState.selectedUnitId = null;
        nextState.pendingShooting = null;
        nextState.pendingAdvance = null;
        nextState.pendingCharge = null;
        nextState.pendingMelee = null;
        nextState.pendingConsolidation = null;
        nextState.pendingWoundAllocation = null;
        if (completeTurnAndStartNextMovement(nextState, events, rng)) {
          nextState.rngState = rng.getState();
          return { nextState, events };
        }
        nextState.rngState = rng.getState();
        pushPhaseChanged("assault", "movement");
        return { nextState, events };
      }
      if (subphase === "defender_reaction") {
        nextState.assaultSubphase = "fight";
        events.push({
          type: "AssaultSubphaseChanged",
          fromSubphase: "defender_reaction",
          toSubphase: "fight"
        });
        if (!hasUnresolvedActivePlayerFight(nextState)) {
          nextState.phase = "movement";
          nextState.assaultSubphase = null;
          nextState.selectedUnitId = null;
          nextState.pendingShooting = null;
          nextState.pendingAdvance = null;
          nextState.pendingCharge = null;
          nextState.pendingMelee = null;
          nextState.pendingConsolidation = null;
          nextState.pendingWoundAllocation = null;
          if (completeTurnAndStartNextMovement(nextState, events, rng)) {
            nextState.rngState = rng.getState();
            return { nextState, events };
          }
          nextState.rngState = rng.getState();
          pushPhaseChanged("assault", "movement");
          return { nextState, events };
        }
        nextState.rngState = rng.getState();
        return { nextState, events };
      }
    }

    if (fromPhase !== "assault") {
      // BRB v5: 25% casualty morale checks are evaluated at end of phase (excluding close combat losses).
      resolveCasualtyMoraleAtEndOfPhase(nextState, events, rng);
    }
    const currentIdx = Math.max(PHASE_ORDER.indexOf(fromPhase), 0);
    const nextIdx = (currentIdx + 1) % PHASE_ORDER.length;
    const toPhase = PHASE_ORDER[nextIdx] ?? "movement";

    nextState.phase = toPhase;
    nextState.assaultSubphase = toPhase === "assault" ? "charge" : null;
    nextState.selectedUnitId = null;
    nextState.pendingShooting = null;
    nextState.pendingAdvance = null;
    nextState.pendingCharge = null;
    nextState.pendingMelee = null;
    nextState.pendingConsolidation = null;
    nextState.pendingWoundAllocation = null;
    if (toPhase === "assault" && !hasAnyLegalChargeDeclaration(nextState)) {
      nextState.assaultSubphase = "defender_reaction";
      events.push({
        type: "AssaultSubphaseChanged",
        fromSubphase: "charge",
        toSubphase: "defender_reaction"
      });
      resolveDefenderReactionSubphase(nextState, events);
      normalizeEngagementState(nextState);
      nextState.assaultSubphase = "fight";
      events.push({
        type: "AssaultSubphaseChanged",
        fromSubphase: "defender_reaction",
        toSubphase: "fight"
      });
      if (!hasUnresolvedActivePlayerFight(nextState)) {
        pushPhaseChanged(fromPhase, toPhase);
        nextState.phase = "movement";
        nextState.assaultSubphase = null;
        if (completeTurnAndStartNextMovement(nextState, events, rng)) {
          nextState.rngState = rng.getState();
          return { nextState, events };
        }
        nextState.rngState = rng.getState();
        pushPhaseChanged("assault", "movement");
        return { nextState, events };
      }
    }
    if (toPhase === "movement") {
      if (completeTurnAndStartNextMovement(nextState, events, rng)) {
        nextState.rngState = rng.getState();
        return { nextState, events };
      }
    }
    if (toPhase !== "movement") {
      nextState.phaseStartModelsRemaining = Object.fromEntries(
        Object.entries(nextState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
      );
      normalizeEngagementState(nextState);
    }
    evaluateGameOutcome(nextState, events);
    nextState.rngState = rng.getState();
    pushPhaseChanged(fromPhase, toPhase);
    return { nextState, events };
  }

  if (action.type === "MoveUnit") {
    const unit = nextState.units[action.unitId];
    if (!unit) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Unit not found at apply time." }]
      };
    }

    const resolvedMove = resolveMoveDestination(nextState, action.unitId, action.to, {
      maxDistance: MOVE_DISTANCE_CAP_INCHES,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });
    const resolvedModelsById = new Map((resolvedMove.models ?? []).map((model) => [model.id, model]));
    const remappedModels = unit.models.map((model) => {
      const resolved = resolvedModelsById.get(model.id);
      return resolved
        ? {
            ...model,
            pos: { ...resolved.pos }
          }
        : { ...model, pos: { ...model.pos } };
    });
    const recenteredMoved = withModelsAndRecenter(unit, remappedModels);
    const movedDistance = distance(unit.pos, recenteredMoved.pos);
    const movedUnit = {
      ...recenteredMoved,
      ...(unit.vehicleState
        ? {
            ...(facingFromTranslation(unit.pos, recenteredMoved.pos) !== null
              ? { facingRadians: facingFromTranslation(unit.pos, recenteredMoved.pos) as number }
              : {})
          }
        : {}),
      status: {
        ...unit.status,
        hasMoved: true
      }
    };
    nextState.units[action.unitId] = unit.vehicleState
      ? {
          ...movedUnit,
          vehicleState: {
            ...unit.vehicleState,
            movedInPreviousMovementPhase: movedDistance
          }
        }
      : movedUnit;
    const joinedIcIds = joinedIndependentCharacterIds(unit);
    if (joinedIcIds.length > 0) {
      const dx = movedUnit.pos.x - unit.pos.x;
      const dy = movedUnit.pos.y - unit.pos.y;
      for (const icUnitId of joinedIcIds) {
        const icUnit = nextState.units[icUnitId];
        if (!icUnit || icUnit.modelsRemaining <= 0) {
          continue;
        }
        const movedIc = withUnitPosition(icUnit, {
          x: icUnit.pos.x + dx,
          y: icUnit.pos.y + dy
        });
        nextState.units[icUnitId] = {
          ...movedIc,
          status: {
            ...movedIc.status,
            hasMoved: true
          }
        };
        events.push({
          type: "DistanceMeasured",
          unitId: icUnitId,
          from: { ...icUnit.pos },
          to: { ...movedIc.pos },
          distance: movedDistance
        });
        events.push({
          type: "UnitMoved",
          unitId: icUnitId,
          from: { ...icUnit.pos },
          to: { ...movedIc.pos },
          movedDistance
        });
      }
    }
    nextState.rngState = rng.getState();

    events.push({ type: "DistanceMeasured", unitId: action.unitId, from: { ...unit.pos }, to: { ...movedUnit.pos }, distance: movedDistance });
    events.push({
      type: "UnitMoved",
      unitId: action.unitId,
      from: { ...unit.pos },
      to: { ...movedUnit.pos },
      movedDistance
    });
    pushCoherencyEvent(events, nextState.units[action.unitId]);
    for (const icUnitId of joinedIndependentCharacterIds(unit)) {
      pushCoherencyEvent(events, nextState.units[icUnitId]);
    }

    return { nextState, events };
  }

  if (action.type === "DeclareAdvance") {
    const unit = nextState.units[action.unitId];
    if (!unit) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Unit not found at apply time." }]
      };
    }

    const roll = (rng.nextU32() % 6) + 1;
    nextState.units[action.unitId] = {
      ...unit,
      status: {
        ...unit.status,
        hasShot: true,
        hasRun: true,
        shotTargetUnitId: null
      }
    };
    for (const icUnitId of joinedIndependentCharacterIds(unit)) {
      const joinedIc = nextState.units[icUnitId];
      if (!joinedIc || joinedIc.modelsRemaining <= 0) {
        continue;
      }
      nextState.units[icUnitId] = {
        ...joinedIc,
        status: {
          ...joinedIc.status,
          hasRun: true,
          hasShot: true,
          shotTargetUnitId: null
        }
      };
    }
    nextState.pendingAdvance = {
      unitId: unit.id,
      maxDistance: roll,
      roll
    };
    nextState.selectedUnitId = unit.id;
    nextState.rngState = rng.getState();

    events.push({
      type: "AdvanceDeclared",
      unitId: unit.id,
      roll,
      maxDistance: roll
    });
    return { nextState, events };
  }

  if (action.type === "ResolveAdvance") {
    const pending = nextState.pendingAdvance;
    const unit = nextState.units[action.unitId];
    if (!pending || !unit || pending.unitId !== action.unitId) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Pending advance context is invalid." }]
      };
    }

    const clampedTo = clampMoveDistance(unit.pos, action.to, pending.maxDistance);
    const movedDistance = distance(unit.pos, clampedTo);
    const dx = clampedTo.x - unit.pos.x;
    const dy = clampedTo.y - unit.pos.y;
    const moved = withUnitPosition(unit, clampedTo);
    nextState.units[action.unitId] = {
      ...moved,
      status: {
        ...moved.status,
        hasMoved: true,
        hasRun: true,
        hasShot: true,
        shotTargetUnitId: null
      },
      ...(unit.vehicleState
        ? {
            vehicleState: {
              ...unit.vehicleState,
              movedInPreviousMovementPhase: movedDistance
            }
          }
        : {})
    };
    for (const icUnitId of joinedIndependentCharacterIds(unit)) {
      const joinedIc = nextState.units[icUnitId];
      if (!joinedIc || joinedIc.modelsRemaining <= 0) {
        continue;
      }
      const movedIc = withUnitPosition(joinedIc, {
        x: joinedIc.pos.x + dx,
        y: joinedIc.pos.y + dy
      });
      nextState.units[icUnitId] = {
        ...movedIc,
        status: {
          ...movedIc.status,
          hasMoved: true,
          hasRun: true,
          hasShot: true,
          shotTargetUnitId: null
        }
      };
      events.push({
        type: "DistanceMeasured",
        unitId: icUnitId,
        from: { ...joinedIc.pos },
        to: { ...movedIc.pos },
        distance: movedDistance
      });
      events.push({
        type: "UnitMoved",
        unitId: icUnitId,
        from: { ...joinedIc.pos },
        to: { ...movedIc.pos },
        movedDistance
      });
    }
    nextState.pendingAdvance = null;
    nextState.rngState = rng.getState();

    events.push({
      type: "DistanceMeasured",
      unitId: action.unitId,
      from: { ...unit.pos },
      to: clampedTo,
      distance: movedDistance
    });
    events.push({
      type: "UnitMoved",
      unitId: action.unitId,
      from: { ...unit.pos },
      to: clampedTo,
      movedDistance
    });
    pushCoherencyEvent(events, nextState.units[action.unitId]);
    for (const icUnitId of joinedIndependentCharacterIds(unit)) {
      pushCoherencyEvent(events, nextState.units[icUnitId]);
    }

    return { nextState, events };
  }

  if (action.type === "ConsolidateUnit") {
    const pending = nextState.pendingConsolidation;
    const unit = nextState.units[action.unitId];
    if (!pending || !unit || pending.unitId !== action.unitId) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Pending consolidation context is invalid." }]
      };
    }

    const from = { ...unit.pos };
    const movedDistance = distance(from, action.to);
    nextState.units[action.unitId] = withUnitPosition(unit, action.to);
    const movedIcIds = moveJoinedIndependentCharactersWithHost(
      nextState,
      unit,
      nextState.units[action.unitId] ?? unit
    );
    nextState.pendingConsolidation = null;
    normalizeEngagementState(nextState);
    nextState.rngState = rng.getState();

    events.push({ type: "DistanceMeasured", unitId: action.unitId, from, to: { ...action.to }, distance: movedDistance });
    events.push({
      type: "Consolidated",
      unitId: action.unitId,
      from,
      to: { ...action.to },
      distance: movedDistance
    });
    pushCoherencyEvent(events, nextState.units[action.unitId]);
    for (const icUnitId of movedIcIds) {
      pushCoherencyEvent(events, nextState.units[icUnitId]);
    }

    return { nextState, events };
  }

  if (action.type === "DeclareShooting") {
    const attacker = nextState.units[action.attackerId];
    const target = nextState.units[action.targetId];

    if (!attacker || !target) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Attacker or target missing at apply time." }]
      };
    }

    const pair = closestModelPair(attacker, target);
    const dist = minModelEdgeDistance(attacker, target);
    const coverSave = targetCoverSave(nextState, target);
    const targetModels = shootableTargetPool(nextState, target).map((entry) => entry.model);
    const nearestTargetTo = (origin: { x: number; y: number }) =>
      targetModels
        .slice()
        .sort((a, b) => {
          const da = distance(origin, a.pos);
          const db = distance(origin, b.pos);
          if (da !== db) {
            return da - db;
          }
          return a.id.localeCompare(b.id);
        })[0]?.pos ?? target.pos;
    const shotSelections = shootingAttackerUnits(nextState, attacker).flatMap((shootingUnit) =>
      activeModels(shootingUnit).flatMap((model) => {
        const perModelDistance = modelEdgeDistanceToUnit(model, target);
        const weapons = shootingWeaponsForModel(shootingUnit, model, perModelDistance);
        return weapons.map((weapon) => {
          const shots =
            perModelDistance > weapon.range
              ? 0
              : shotCountForWeapon(weapon, shootingUnit.status.hasMoved, perModelDistance, shootingUnit.vehicleState);
          return { model, weapon, shots };
        });
      })
    );
    const projectilesByWeaponId = new Map<string, Array<{ origin: { x: number; y: number }; target: { x: number; y: number } }>>();
    const weaponOrder: string[] = [];
    for (const selection of shotSelections) {
      const { model, weapon, shots: perModelShots } = selection;
      if (perModelShots <= 0) {
        continue;
      }
      if (!projectilesByWeaponId.has(weapon.id)) {
        projectilesByWeaponId.set(weapon.id, []);
        weaponOrder.push(weapon.id);
      }
      let targetPoint = nearestTargetTo(model.pos);
      if (weapon.template?.kind === "flame") {
        const flame = flameTemplateResolution(model.pos, target, weapon.range, weapon.template.radius);
        targetPoint = flame.endpoint;
      } else if (weapon.template?.kind === "blast") {
        targetPoint = bestBlastTemplatePoint(target, weapon.template.radius);
      }
      for (let i = 0; i < perModelShots; i += 1) {
        projectilesByWeaponId.get(weapon.id)?.push({ origin: { ...model.pos }, target: { ...targetPoint } });
      }
    }

    const declaredWeaponId = weaponOrder.length === 1 ? weaponOrder[0] ?? "mixed" : "mixed";
    nextState.units[attacker.id] = {
      ...attacker,
      status: {
        ...attacker.status,
        shotTargetUnitId: target.id
      }
    };
    for (const icUnitId of joinedIndependentCharacterIds(attacker)) {
      const joinedIc = nextState.units[icUnitId];
      if (!joinedIc || joinedIc.modelsRemaining <= 0) {
        continue;
      }
      nextState.units[icUnitId] = {
        ...joinedIc,
        status: {
          ...joinedIc.status,
          shotTargetUnitId: target.id
        }
      };
    }
    if (attacker.vehicleState?.isWalker) {
      const facing = facingFromTranslation(attacker.pos, target.pos);
      if (facing !== null) {
        const attackerAfterLock = nextState.units[attacker.id] ?? attacker;
        nextState.units[attacker.id] = {
          ...attackerAfterLock,
          facingRadians: facing
        };
      }
    }
    nextState.pendingShooting = {
      attackerId: attacker.id,
      targetId: target.id,
      weaponId: declaredWeaponId,
      distance: dist,
      targetInCover: coverSave !== null
    };
    nextState.rngState = rng.getState();

    const measured =
      pair !== null
        ? edgePointsBetween(
            pair.attackerModel.pos,
            pair.targetModel.pos,
            pair.attackerModel.baseRadius,
            pair.targetModel.baseRadius
          )
        : edgePointsBetween(attacker.pos, target.pos);
    events.push({
      type: "DistanceMeasured",
      unitId: attacker.id,
      from: measured.from,
      to: measured.to,
      distance: dist
    });
    for (const weaponId of weaponOrder) {
      events.push({
        type: "ShootingDeclared",
        attackerId: attacker.id,
        targetId: target.id,
        weaponId,
        distance: dist,
        targetInCover: coverSave !== null,
        projectiles: projectilesByWeaponId.get(weaponId) ?? []
      });
    }
    return { nextState, events };
  }

  if (action.type === "ResolveShooting") {
    const pending = nextState.pendingShooting;
    const attacker = pending ? nextState.units[pending.attackerId] : undefined;
    const target = pending ? nextState.units[pending.targetId] : undefined;

    if (!pending || !attacker || !target) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Pending shooting context is invalid." }]
      };
    }

    const hitThreshold = toHitThreshold(attacker.ballisticSkill);
    const shotSources: Array<{ weapon: UnitState["weapon"]; threshold: number; ballisticSkill: number; origin: { x: number; y: number } }> = [];
    for (const shootingUnit of shootingAttackerUnits(nextState, attacker)) {
      for (const model of activeModels(shootingUnit)) {
        const perModelDistance = modelEdgeDistanceToUnit(model, target);
        const weapons = shootingWeaponsForModel(shootingUnit, model, perModelDistance);
        for (const weapon of weapons) {
          const perModelShots =
            perModelDistance > weapon.range
              ? 0
              : shotCountForWeapon(weapon, shootingUnit.status.hasMoved, perModelDistance, shootingUnit.vehicleState);
          const ballisticSkill = modelBallisticSkill(shootingUnit, model);
          const threshold = toHitThreshold(ballisticSkill);
          for (let i = 0; i < perModelShots; i += 1) {
            shotSources.push({ weapon, threshold, ballisticSkill, origin: { ...model.pos } });
          }
        }
      }
    }
    const shots = shotSources.length;
    const firedRapidFire = shotSources.some((source) => source.weapon.type === "rapid_fire");
    const ballisticShots = shotSources.filter((source) => !source.weapon.template);
    const templateShots = shotSources.filter((source) => Boolean(source.weapon.template));
    const toHitRolls = rollD6(rng, ballisticShots.length);
    const toHitRerollMissesRolls: number[] = [];
    const hitWounds: Array<{ ap: number; strength: number }> = [];
    for (let i = 0; i < toHitRolls.length; i += 1) {
      const initialRoll = toHitRolls[i] ?? 0;
      const source = ballisticShots[i];
      if (!source) {
        continue;
      }
      let finalRoll = initialRoll;
      if (finalRoll < source.threshold && source.weapon.twinLinked) {
        finalRoll = (rng.nextU32() % 6) + 1;
        toHitRerollMissesRolls.push(finalRoll);
      }
      if (finalRoll >= source.threshold) {
        hitWounds.push({ ap: source.weapon.ap, strength: source.weapon.strength });
      }
    }

    for (const source of templateShots) {
      const template = source.weapon.template;
      if (!template) {
        continue;
      }

      if (template.kind === "flame") {
        const flame = flameTemplateResolution(source.origin, target, source.weapon.range, template.radius);
        for (let i = 0; i < flame.hits; i += 1) {
          hitWounds.push({ ap: source.weapon.ap, strength: source.weapon.strength });
        }
        events.push({
          type: "TemplateResolved",
          attackerId: attacker.id,
          targetId: target.id,
          weaponId: source.weapon.id,
          templateKind: "flame",
          origin: source.origin,
          center: flame.center,
          segmentEnd: flame.endpoint,
          radius: template.radius,
          hits: flame.hits,
          scatterDistance: 0
        });
        continue;
      }

      const scatterTarget = bestBlastTemplatePoint(target, template.radius);
      const scatter = blastScatterCenter(nextState, scatterTarget, source.ballisticSkill, rng, template.scatters);
      const blastHits = blastTemplateHitCount(target, scatter.center, template.radius);
      for (let i = 0; i < blastHits; i += 1) {
        hitWounds.push({ ap: source.weapon.ap, strength: source.weapon.strength });
      }
      events.push({
        type: "TemplateResolved",
        attackerId: attacker.id,
        targetId: target.id,
        weaponId: source.weapon.id,
        templateKind: "blast",
        origin: { ...scatterTarget },
        center: scatter.center,
        radius: template.radius,
        hits: blastHits,
        scatterDistance: scatter.scatterDistance,
        ...(scatter.scatterRolls ? { scatterRolls: scatter.scatterRolls } : {})
      });
    }
    const hits = hitWounds.length;

    const isVehicleTarget = isVehicleUnit(target);
    if (isVehicleTarget) {
      let armorOrigin = { ...attacker.pos };
      let bestOriginDistance = distance(armorOrigin, target.pos);
      for (const source of shotSources) {
        const d = distance(source.origin, target.pos);
        const isBetter =
          d < bestOriginDistance - 1e-6 ||
          (Math.abs(d - bestOriginDistance) <= 1e-6 &&
            (source.origin.x < armorOrigin.x - 1e-6 ||
              (Math.abs(source.origin.x - armorOrigin.x) <= 1e-6 && source.origin.y < armorOrigin.y - 1e-6)));
        if (!isBetter) {
          continue;
        }
        armorOrigin = { ...source.origin };
        bestOriginDistance = d;
      }
      // TODO: rule_id=M5_VEHICLE_FACING_PER_SHOT source_reference=BRB v5 assumption=all shots in a volley use one facing derived from nearest firing origin expected_future_behavior=resolve facing per hit/model when firing unit straddles multiple arcs.
      const armorContext = shootingArmorForVehicleTarget(armorOrigin, target);
      const penetrationRolls = rollD6(rng, hits);
      const damagingHits: Array<{ kind: "glancing" | "penetrating"; ap: number }> = [];
      let glancingHits = 0;
      let penetratingHits = 0;
      for (let i = 0; i < penetrationRolls.length; i += 1) {
        const penRoll = penetrationRolls[i] ?? 0;
        const hit = hitWounds[i];
        if (!hit) {
          continue;
        }
        const totalPen = penRoll + hit.strength;
        if (totalPen === armorContext.armorValue) {
          glancingHits += 1;
          damagingHits.push({ kind: "glancing", ap: hit.ap });
        } else if (totalPen > armorContext.armorValue) {
          penetratingHits += 1;
          damagingHits.push({ kind: "penetrating", ap: hit.ap });
        }
      }

      const coverSave = pending.targetInCover ? targetCoverSave(nextState, target) : null;
      const saveRolls: number[] = [];
      let saveSuccesses = 0;
      let failedSaves = 0;
      const unsavedHits: Array<{ kind: "glancing" | "penetrating"; ap: number }> = [];
      for (const damageHit of damagingHits) {
        if (coverSave === null) {
          failedSaves += 1;
          unsavedHits.push(damageHit);
          continue;
        }
        const saveRoll = (rng.nextU32() % 6) + 1;
        saveRolls.push(saveRoll);
        if (saveRoll >= coverSave) {
          saveSuccesses += 1;
        } else {
          failedSaves += 1;
          unsavedHits.push(damageHit);
        }
      }

      const damageRolls = rollD6(rng, unsavedHits.length);
      const beforeModels = target.modelsRemaining;
      const targetVehicleState = target.vehicleState;
      for (let i = 0; i < damageRolls.length; i += 1) {
        const hit = unsavedHits[i];
        const rawRoll = damageRolls[i];
        if (!hit || rawRoll === undefined) {
          continue;
        }
        const modifier =
          (hit.kind === "glancing" ? -2 : 0) +
          (hit.ap === 1 ? 1 : 0) +
          (targetVehicleState?.openTopped ? 1 : 0);
        const modifiedRoll = Math.max(1, Math.min(6, rawRoll + modifier));
        applyResolvedVehicleDamage(nextState, events, attacker.id, target.id, hit.kind, rawRoll, modifier, modifiedRoll);
        if ((nextState.units[target.id]?.modelsRemaining ?? 0) <= 0) {
          break;
        }
      }
      const afterModels = nextState.units[target.id]?.modelsRemaining ?? 0;
      const removedModels = Math.max(0, beforeModels - afterModels);

      nextState.units[attacker.id] = {
        ...attacker,
        status: {
          ...attacker.status,
          hasShot: true,
          firedRapidFire: attacker.status.firedRapidFire || firedRapidFire,
          shotTargetUnitId: target.id
        }
      };
      for (const icUnitId of joinedIndependentCharacterIds(attacker)) {
        const joinedIc = nextState.units[icUnitId];
        if (!joinedIc || joinedIc.modelsRemaining <= 0) {
          continue;
        }
        nextState.units[icUnitId] = {
          ...joinedIc,
          status: {
            ...joinedIc.status,
            hasShot: true,
            firedRapidFire: joinedIc.status.firedRapidFire || firedRapidFire,
            shotTargetUnitId: target.id
          }
        };
      }
      nextState.pendingShooting = null;
      nextState.pendingWoundAllocation = null;
      nextState.rngState = rng.getState();

      events.push({
        type: "DiceRolled",
        stage: "to_hit",
        attackerId: attacker.id,
        targetId: target.id,
        rolls: toHitRolls,
        threshold: hitThreshold
      });
      if (toHitRerollMissesRolls.length > 0) {
        events.push({
          type: "DiceRolled",
          stage: "to_hit_reroll_misses",
          attackerId: attacker.id,
          targetId: target.id,
          rolls: toHitRerollMissesRolls,
          threshold: hitThreshold
        });
      }
      events.push({
        type: "ToHitResolved",
        attackerId: attacker.id,
        targetId: target.id,
        shots,
        hits,
        threshold: hitThreshold
      });
      events.push({
        type: "DiceRolled",
        stage: "armor_penetration",
        attackerId: attacker.id,
        targetId: target.id,
        rolls: penetrationRolls,
        threshold: armorContext.armorValue
      });
      events.push({
        type: "VehicleHitResolved",
        attackerId: attacker.id,
        targetId: target.id,
        hits,
        glancingHits,
        penetratingHits,
        armorValue: armorContext.armorValue,
        facing: armorContext.facing
      });
      events.push({
        type: "ToWoundResolved",
        attackerId: attacker.id,
        targetId: target.id,
        hits,
        wounds: damagingHits.length,
        threshold: armorContext.armorValue
      });
      if (saveRolls.length > 0 && coverSave !== null) {
        events.push({
          type: "DiceRolled",
          stage: "saves",
          attackerId: attacker.id,
          targetId: target.id,
          rolls: saveRolls,
          threshold: coverSave
        });
      }
      events.push({
        type: "SavesResolved",
        attackerId: attacker.id,
        targetId: target.id,
        saveType: "cover",
        threshold: coverSave ?? 7,
        successes: saveSuccesses,
        failed: failedSaves
      });
      if (damageRolls.length > 0) {
        events.push({
          type: "DiceRolled",
          stage: "vehicle_damage",
          attackerId: attacker.id,
          targetId: target.id,
          rolls: damageRolls,
          threshold: 4
        });
      }
      events.push({
        type: "CasualtiesApplied",
        targetId: target.id,
        beforeModels,
        removed: removedModels,
        afterModels
      });
      events.push({
        type: "ModelCasualtiesAllocated",
        targetId: target.id,
        removedModelIds: removedModels > 0 ? target.models.map((model) => model.id) : [],
        method: "nearest_to_source"
      });
      pushCoherencyEvent(events, nextState.units[target.id]);
      evaluateGameOutcome(nextState, events);
      return { nextState, events };
    }

    const woundNeed =
      hits > 0
        ? woundThreshold(hitWounds[0]?.strength ?? attacker.weapon.strength, target.toughness)
        : woundThreshold(attacker.weapon.strength, target.toughness);
    const toWoundRolls = rollD6(rng, hits);
    const woundResults: Array<{ ap: number; instantDeath: boolean; strength?: number }> = [];
    for (let i = 0; i < toWoundRolls.length; i += 1) {
      const roll = toWoundRolls[i] ?? 0;
      const hit = hitWounds[i];
      if (!hit) {
        continue;
      }
      const need = woundThreshold(hit.strength, target.toughness);
      if (roll >= need) {
        woundResults.push({ ap: hit.ap, instantDeath: hit.strength >= target.toughness * 2, strength: hit.strength });
      }
    }
    const wounds = woundResults.length;

    nextState.units[attacker.id] = {
      ...attacker,
      status: {
        ...attacker.status,
        hasShot: true,
        firedRapidFire: attacker.status.firedRapidFire || firedRapidFire,
        shotTargetUnitId: target.id
      }
    };
    for (const icUnitId of joinedIndependentCharacterIds(attacker)) {
      const joinedIc = nextState.units[icUnitId];
      if (!joinedIc || joinedIc.modelsRemaining <= 0) {
        continue;
      }
      nextState.units[icUnitId] = {
        ...joinedIc,
        status: {
          ...joinedIc.status,
          hasShot: true,
          firedRapidFire: joinedIc.status.firedRapidFire || firedRapidFire,
          shotTargetUnitId: target.id
        }
      };
    }
    nextState.pendingShooting = null;
    nextState.selectedUnitId = target.id;
    let pendingAllocationForPlayer: NonNullable<GameState["pendingWoundAllocation"]> | null = null;
    if (woundResults.length > 0) {
      const allocationPool = shootableTargetPool(nextState, target).map((entry) => ({
        unitId: entry.unitId,
        modelId: entry.model.id
      }));
      const basePendingAllocation: NonNullable<GameState["pendingWoundAllocation"]> = {
        source: "shooting",
        attackerId: attacker.id,
        targetId: target.id,
        controllerPlayerId: target.ownerId,
        reason: "BRB v5: defending player allocates wounds to models before saves.",
        pendingWounds: woundResults,
        allocationPool,
        allocatedModelRefs: []
      };
      if (!requiresManualWoundAllocation(nextState, basePendingAllocation)) {
        resolveCompletedWoundAllocation(nextState, basePendingAllocation, [], rng, events, { respectAllocatedModelIds: false });
      } else {
        const pendingAllocation = withAutomaticAllocationPrefix(events, basePendingAllocation);
        if (pendingAllocation.allocatedModelRefs.length >= pendingAllocation.pendingWounds.length) {
          resolveCompletedWoundAllocation(nextState, pendingAllocation, pendingAllocation.allocatedModelRefs, rng, events);
        } else {
          pendingAllocationForPlayer = pendingAllocation;
          nextState.pendingWoundAllocation = pendingAllocation;
        }
      }
    } else {
      nextState.pendingWoundAllocation = null;
    }
    nextState.rngState = rng.getState();

    events.push({
      type: "DiceRolled",
      stage: "to_hit",
      attackerId: attacker.id,
      targetId: target.id,
      rolls: toHitRolls,
      threshold: hitThreshold
    });
    if (toHitRerollMissesRolls.length > 0) {
      events.push({
        type: "DiceRolled",
        stage: "to_hit_reroll_misses",
        attackerId: attacker.id,
        targetId: target.id,
        rolls: toHitRerollMissesRolls,
        threshold: hitThreshold
      });
    }
    events.push({
      type: "ToHitResolved",
      attackerId: attacker.id,
      targetId: target.id,
      shots,
      hits,
      threshold: hitThreshold
    });
    events.push({
      type: "DiceRolled",
      stage: "to_wound",
      attackerId: attacker.id,
      targetId: target.id,
      rolls: toWoundRolls,
      threshold: woundNeed
    });
    events.push({
      type: "ToWoundResolved",
      attackerId: attacker.id,
      targetId: target.id,
      hits,
      wounds,
      threshold: woundNeed
    });
    if (pendingAllocationForPlayer) {
      events.push({
        type: "WoundAllocationPending",
        source: "shooting",
        attackerId: attacker.id,
        targetId: target.id,
        controllerPlayerId: target.ownerId,
        reason: "BRB v5: defending player allocates wounds to models before saves.",
        totalUnsavedWounds: pendingAllocationForPlayer.pendingWounds.length,
        nextWoundIndex: pendingAllocationForPlayer.allocatedModelRefs.length + 1
      });
    } else if (woundResults.length <= 0) {
      events.push({
        type: "SavesResolved",
        attackerId: attacker.id,
        targetId: target.id,
        saveType: "armor",
        threshold: target.armorSave,
        successes: 0,
        failed: 0,
        instantDeathFailed: 0
      });
      events.push({
        type: "CasualtiesApplied",
        targetId: target.id,
        beforeModels: target.modelsRemaining,
        removed: 0,
        afterModels: target.modelsRemaining
      });
      events.push({
        type: "ModelCasualtiesAllocated",
        targetId: target.id,
        removedModelIds: [],
        method: "defender_allocated"
      });
      pushCoherencyEvent(events, nextState.units[target.id]);
    }

    evaluateGameOutcome(nextState, events);
    return { nextState, events };
  }

  if (action.type === "AllocateWound") {
    const pending = nextState.pendingWoundAllocation;
    if (!pending) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Pending wound-allocation context is invalid." }]
      };
    }

    const allocationPoolSize = Math.max(1, pending.allocationPool.length);
    const nextAllocatedModelRefs = [...pending.allocatedModelRefs, { unitId: action.targetId, modelId: action.modelId }];
    const allocationIndex = nextAllocatedModelRefs.length;
    events.push({
      type: "WoundAllocated",
      targetId: pending.targetId,
      targetUnitId: action.targetId,
      modelId: action.modelId,
      allocationIndex,
      totalAllocations: pending.pendingWounds.length,
      passIndex: Math.floor((allocationIndex - 1) / allocationPoolSize) + 1
    });

    if (allocationIndex < pending.pendingWounds.length) {
      nextState.pendingWoundAllocation = {
        ...pending,
        allocatedModelRefs: nextAllocatedModelRefs
      };
      nextState.selectedUnitId = action.targetId;
      nextState.rngState = rng.getState();
      events.push({
        type: "WoundAllocationPending",
        source: pending.source,
        attackerId: pending.attackerId,
        targetId: pending.targetId,
        controllerPlayerId: pending.controllerPlayerId,
        reason: pending.reason,
        totalUnsavedWounds: pending.pendingWounds.length,
        nextWoundIndex: allocationIndex + 1
      });
      return { nextState, events };
    }

    if (pending.source === "assault" && nextState.pendingMelee) {
      const allocationEvents: Event[] = [];
      const allocationResult = resolveCompletedWoundAllocation(nextState, pending, nextAllocatedModelRefs, rng, allocationEvents);
      const pendingMelee = nextState.pendingMelee;
      const stepSummary = pendingMelee?.stepSummary;
      const totals = pendingMelee?.totals;
      if (pendingMelee && stepSummary && totals) {
        const attackerSide = pending.attackerId === pendingMelee.attackerId ? "attacker" : "defender";
        if (attackerSide === "attacker") {
          stepSummary.attackerUnsavedInflicted += allocationResult.failedSaves;
          stepSummary.attackerInstantDeathInflicted += allocationResult.instantDeathFailed;
        } else {
          stepSummary.defenderUnsavedInflicted += allocationResult.failedSaves;
          stepSummary.defenderInstantDeathInflicted += allocationResult.instantDeathFailed;
        }
        pendingMelee.stepSummary = stepSummary;
        pendingMelee.totals = totals;
        nextState.pendingMelee = pendingMelee;
      }
      continuePendingMelee(nextState, events, rng);
      events.push(...allocationEvents);
    } else {
      resolveCompletedWoundAllocation(nextState, pending, nextAllocatedModelRefs, rng, events);
    }
    evaluateGameOutcome(nextState, events);
    nextState.rngState = rng.getState();
    return { nextState, events };
  }

  if (action.type === "DeclareCharge") {
    const targetId = resolveChargeTargetUnitId(nextState, action.targetId);
    const charger = nextState.units[action.chargerId];
    const target = nextState.units[targetId];
    if (!charger || !target) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Charger or target missing at apply time." }]
      };
    }

    const targetGroup = chargeTargetGroupUnit(nextState, target.id) ?? target;
    const pair = closestModelPair(charger, targetGroup);
    const dist = minModelEdgeDistance(charger, targetGroup);
    nextState.pendingCharge = {
      chargerId: charger.id,
      targetId: target.id
    };
    nextState.rngState = rng.getState();

    const measured =
      pair !== null
        ? edgePointsBetween(
            pair.attackerModel.pos,
            pair.targetModel.pos,
            pair.attackerModel.baseRadius,
            pair.targetModel.baseRadius
          )
        : edgePointsBetween(charger.pos, target.pos);
    events.push({
      type: "DistanceMeasured",
      unitId: charger.id,
      from: measured.from,
      to: measured.to,
      distance: dist
    });
    events.push({
      type: "ChargeDeclared",
      chargerId: charger.id,
      targetId: target.id
    });
    return { nextState, events };
  }

  if (action.type === "ResolveCharge") {
    const pending = nextState.pendingCharge;
    const charger = pending ? nextState.units[pending.chargerId] : undefined;
    const target = pending ? nextState.units[pending.targetId] : undefined;

    if (!pending || !charger || !target) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Pending charge context is invalid." }]
      };
    }

    const targetGroup = chargeTargetGroupUnit(nextState, target.id) ?? target;
    const chargerFrom = { ...charger.pos };
    const chargeMove = resolveChargePerModel(nextState, charger, targetGroup, MAX_CHARGE_DISTANCE_INCHES);
    const attemptedCharger: UnitState = {
      ...chargeMove.moved,
      status: {
        ...chargeMove.moved.status,
        hasCharged: true
      }
    };
    const success = minModelEdgeDistance(attemptedCharger, targetGroup) <= 0.01;

    nextState.units[charger.id] = success
      ? addEngagement(
          {
            ...attemptedCharger,
            status: {
              ...attemptedCharger.status,
              hasFought: false
            }
          },
          target.id
        )
      : {
          ...charger,
          status: {
            ...charger.status,
            hasCharged: true,
            locked: charger.engagedWith.length > 0
          }
        };
    nextState.units[target.id] = success
      ? addEngagement(
          {
            ...target,
            status: {
              ...target.status,
              hasFought: false
            }
          },
          charger.id
        )
      : target;
    const movedJoinedIcIds = success
      ? moveJoinedIndependentCharactersWithHost(
          nextState,
          charger,
          nextState.units[charger.id] ?? attemptedCharger,
          { hasCharged: true, hasFought: false }
        )
      : [];
    const chargerTo = { ...(nextState.units[charger.id]?.pos ?? chargerFrom) };
    const chargerMovedDistance = distance(chargerFrom, chargerTo);
    nextState.pendingCharge = null;
    nextState.pendingMelee = null;
    normalizeEngagementState(nextState);
    nextState.rngState = rng.getState();

    events.push({
      type: "ChargeResolved",
      chargerId: charger.id,
      targetId: target.id,
      success,
      from: chargerFrom,
      to: chargerTo,
      movedDistance: chargerMovedDistance,
      chargeDistance: MAX_CHARGE_DISTANCE_INCHES
    });
    pushCoherencyEvent(events, nextState.units[charger.id]);
    pushCoherencyEvent(events, nextState.units[target.id]);
    for (const icUnitId of movedJoinedIcIds) {
      pushCoherencyEvent(events, nextState.units[icUnitId]);
    }

    return { nextState, events };
  }

  if (action.type === "ResolveMelee") {
    const attacker = nextState.units[action.attackerId];
    if (!attacker) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Attacker missing at apply time." }]
      };
    }

    const existingPending = nextState.pendingMelee;
    const hasExtendedPending = Boolean(
      existingPending?.combatUnitIds &&
      existingPending.initiativeSteps &&
      existingPending.attackerSideUnitIds &&
      existingPending.defenderSideUnitIds
    );

    if (!hasExtendedPending) {
      const combatUnitIds = assaultCombatUnitIds(nextState, attacker.id);
      const attackerSideUnitIds = combatUnitIds
        .filter((unitId) => {
          const unit = nextState.units[unitId];
          return Boolean(unit && unit.modelsRemaining > 0 && unit.ownerId === attacker.ownerId);
        })
        .sort((a, b) => a.localeCompare(b));
      const defenderSideUnitIds = combatUnitIds
        .filter((unitId) => {
          const unit = nextState.units[unitId];
          return Boolean(unit && unit.modelsRemaining > 0 && unit.ownerId !== attacker.ownerId);
        })
        .sort((a, b) => a.localeCompare(b));

      const defenderId = defenderSideUnitIds[0] ?? null;
      if (attackerSideUnitIds.length === 0 || defenderSideUnitIds.length === 0 || !defenderId) {
        return {
          nextState: { ...state, rngState: rng.getState() },
          events: [{ type: "ActionRejected", actionType: action.type, reason: "No engaged defender available for melee." }]
        };
      }

      const initiativeValues = new Set<number>();
      for (const unitId of combatUnitIds) {
        const unit = nextState.units[unitId];
        if (!unit || unit.modelsRemaining <= 0) {
          continue;
        }
        for (const model of activeModels(unit)) {
          initiativeValues.add(meleeInitiativeForModel(unit, model));
        }
      }

      const initiativeSteps = Array.from(initiativeValues).sort((a, b) => b - a);
      const preCombatModelsByUnit = Object.fromEntries(
        combatUnitIds.map((unitId) => [unitId, nextState.units[unitId]?.modelsRemaining ?? 0])
      );

      nextState.pendingMelee = {
        attackerId: attacker.id,
        defenderId,
        combatUnitIds,
        attackerSideUnitIds,
        defenderSideUnitIds,
        initiativeSteps,
        nextInitiativeIndex: 0,
        preCombatModelsByUnit,
        totals: emptyPendingMeleeTotals(),
        stepSummary: null,
        stepPendingAllocations: []
      };
    }

    continuePendingMelee(nextState, events, rng);
    normalizeEngagementState(nextState);
    evaluateGameOutcome(nextState, events);
    nextState.rngState = rng.getState();
    return { nextState, events };
  }

  const exhaustive: never = action;
  throw new Error(`Unhandled action: ${String(exhaustive)}`);
}

