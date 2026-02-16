import { distance } from "@aobr/shared";
import type { Action, ActionResult, Event, GameState, ModelState, RulesRng, UnitState } from "./types";
import {
  MODEL_COHERENCY_LINK_INCHES,
  MODEL_BASE_RADIUS_INCHES,
  MOVE_DISTANCE_CAP_INCHES,
  MAX_CHARGE_DISTANCE_INCHES,
  PHASE_ORDER,
  activeModels,
  allocateModelCasualties,
  blastScatterCenter,
  bestBlastTemplatePoint,
  blastTemplateHitCount,
  cloneState,
  coherencyComponents,
  closestModelPair,
  fallbackDestination,
  flameTemplateResolution,
  meleeApForModel,
  meleeAttackCountForModel,
  meleeHitThreshold,
  meleeInitiativeForModel,
  meleeStrengthForModel,
  modelBallisticSkill,
  modelWeaponSkill,
  normalizeEngagementState,
  moveUnit,
  nextActivePlayerId,
  resetUnitForTurn,
  roll2D6,
  rollD6,
  shootingWeaponForModel,
  minModelEdgeDistance,
  modelEdgeDistanceToUnit,
  shotCountForModel,
  targetCoverSave,
  toHitThreshold,
  unitLeadershipValue,
  withUnitPosition,
  woundThreshold
} from "./core-helpers";
import { isActionLegal } from "./core-legality";

const MAX_PILE_IN_DISTANCE_INCHES = 6;
const MAX_DEFENDER_REACTION_DISTANCE_INCHES = 6;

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
  movingUnitModels: ModelState[]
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
      const minDistance = movingRadius + otherModel.baseRadius;
      if (distance(candidatePos, otherModel.pos) < minDistance - 1e-6) {
        return true;
      }
    }
  }
  return false;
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

  const beforeById = new Map<string, { x: number; y: number }>(unit.models.map((model) => [model.id, { ...model.pos }]));
  const pileIn = resolveChargePerModel(state, unit, enemy, MAX_PILE_IN_DISTANCE_INCHES, {
    moveOnlyModelsUnableToFight: true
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
  applyPileInTowardUnit(state, events, attackerId, defenderId);
  applyPileInTowardUnit(state, events, defenderId, attackerId);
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
  const removedModelIds = unit.models.map((model) => model.id);
  const beforeModels = unit.modelsRemaining;
  state.units[unitId] = {
    ...unit,
    modelsRemaining: 0,
    models: [],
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

function shootingArmorForVehicleTarget(_attacker: UnitState, target: UnitState): { armorValue: number; facing: "front" | "side" | "rear" } {
  // TODO: rule_id=M5_VEHICLE_FACING_FOR_SHOOTING source_reference=BRB v5 assumption=shooting uses front armor until per-vehicle facing/orientation is tracked expected_future_behavior=derive facing from attacker line and target orientation.
  return {
    armorValue: target.vehicleArmor?.front ?? 10,
    facing: "front"
  };
}

function modelEdgeDistanceBetween(a: ModelState, b: ModelState): number {
  return Math.max(0, distance(a.pos, b.pos) - (a.baseRadius + b.baseRadius));
}

function isBaseToBaseContact(a: ModelState, b: ModelState): boolean {
  return modelEdgeDistanceBetween(a, b) <= 0.01;
}

function isModelAbleToFight(
  unitModels: ModelState[],
  targetUnit: UnitState,
  modelId: string,
  meleeReachInches = 2
): boolean {
  const model = unitModels.find((candidate) => candidate.id === modelId);
  if (!model) {
    return false;
  }
  const directlyInReach = modelEdgeDistanceToUnit(model, targetUnit) <= meleeReachInches + 1e-6;
  if (directlyInReach) {
    return true;
  }

  const friendlyInReach = unitModels.filter((candidate) => modelEdgeDistanceToUnit(candidate, targetUnit) <= meleeReachInches + 1e-6);
  return friendlyInReach.some(
    (candidate) => candidate.id !== model.id && modelEdgeDistanceBetween(model, candidate) <= meleeReachInches + 1e-6
  );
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
  maxDistance: number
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
  if (overlapsAnyModel(state, chargerUnitId, movingModel.id, candidatePos, movingModel.baseRadius, workingModels)) {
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
  maxDistance: number
): { x: number; y: number } | null {
  const enemies = activeModels(target).slice().sort((a, b) => a.id.localeCompare(b.id));
  let best: { x: number; y: number } | null = null;
  let bestMoveDistance = Number.POSITIVE_INFINITY;
  for (const enemyModel of enemies) {
    const candidates = contactRingCandidates(enemyModel, movingModel);
    for (const candidate of candidates) {
      if (!canPlaceChargingModel(state, charger.id, movingModel, candidate, workingModels, maxDistance)) {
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
  maxDistance: number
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
      if (!canPlaceChargingModel(state, charger.id, movingModel, candidate, workingModels, maxDistance)) {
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
  maxDistance: number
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
      if (!canPlaceChargingModel(state, charger.id, movingModel, candidate, workingModels, maxDistance)) {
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
  options?: { moveOnlyModelsUnableToFight?: boolean }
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
    .sort((a, b) => a.edgeDistance - b.edgeDistance || a.id.localeCompare(b.id))
    .map((entry) => entry.id);

  const modelsAbleToFightAtStart = options?.moveOnlyModelsUnableToFight
    ? new Set(
        workingModels
          .filter((model) => isModelAbleToFight(workingModels, target, model.id))
          .map((model) => model.id)
      )
    : null;

  for (const modelId of chargeOrder) {
    const modelIndex = workingModels.findIndex((candidate) => candidate.id === modelId);
    if (modelIndex < 0) {
      continue;
    }
    const movingModel = workingModels[modelIndex];
    if (!movingModel) {
      continue;
    }
    if (modelEdgeDistanceToUnit(movingModel, target) <= 0.01) {
      continue;
    }
    if (modelsAbleToFightAtStart?.has(movingModel.id)) {
      continue;
    }

    const enemyContact = pickEnemyBaseContactDestination(state, charger, target, movingModel, workingModels, maxDistance);
    if (enemyContact) {
      workingModels[modelIndex] = { ...movingModel, pos: enemyContact };
      continue;
    }

    const friendContact = pickFriendlyContactDestination(state, charger, target, movingModel, workingModels, maxDistance);
    if (friendContact) {
      workingModels[modelIndex] = { ...movingModel, pos: friendContact };
      continue;
    }

    const closestApproach = pickClosestApproachDestination(state, charger, target, movingModel, workingModels, maxDistance);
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
  const success = activeModels(moved).some((model) => modelEdgeDistanceToUnit(model, target) <= 0.01);
  return { moved, success };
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
    .sort((a, b) => a.id.localeCompare(b.id));
  return candidates[0] ?? null;
}

function resolveCasualtyMoraleAtEndOfPhase(state: GameState, events: Event[], rng: RulesRng): void {
  const unitIds = Object.keys(state.units).sort((a, b) => a.localeCompare(b));
  for (const unitId of unitIds) {
    const unit = state.units[unitId];
    if (!unit || unit.modelsRemaining <= 0 || unit.status.fallingBack) {
      continue;
    }

    const phaseStartModels = state.phaseStartModelsRemaining[unitId] ?? unit.modelsRemaining;
    if (phaseStartModels <= 0) {
      continue;
    }
    const lossesThisPhase = Math.max(0, phaseStartModels - unit.modelsRemaining);
    const moraleTriggerLosses = Math.max(1, Math.ceil(phaseStartModels * 0.25));
    if (lossesThisPhase < moraleTriggerLosses) {
      continue;
    }

    const moraleRoll = roll2D6(rng);
    const leadership = unitLeadershipValue(unit);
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

    const fallbackTo = fallbackDestination(state, unit, moraleRoll.total);
    const movedFallback = withUnitPosition(unit, fallbackTo);
    state.units[unit.id] = {
      ...movedFallback,
      status: {
        ...movedFallback.status,
        fallingBack: true
      }
    };
    events.push({
      type: "FallbackMoved",
      unitId: unit.id,
      from: { ...unit.pos },
      to: fallbackTo,
      distance: distance(unit.pos, fallbackTo),
      reason: "failed_morale"
    });
    const fallbackUnit = state.units[unit.id];
    if (fallbackUnit && shouldDestroyFleeingUnitOffTable(state, fallbackUnit)) {
      destroyUnit(state, events, fallbackUnit.id);
    }
    pushCoherencyEvent(events, state.units[unit.id]);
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
      const da = minModelEdgeDistance(defender, a);
      const db = minModelEdgeDistance(defender, b);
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
    const reactionMove = resolveChargePerModel(state, liveDefender, toward, MAX_DEFENDER_REACTION_DISTANCE_INCHES, {
      moveOnlyModelsUnableToFight: true
    });
    const reactedDefender = reactionMove.moved;
    state.units[liveDefender.id] = reactedDefender;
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
  }
}

function runMovementPhaseStart(state: GameState, events: Event[], rng: RulesRng): void {
  state.turnNumber += 1;
  state.activePlayerId = nextActivePlayerId(state.activePlayerId);
  state.units = Object.fromEntries(Object.entries(state.units).map(([unitId, unit]) => [unitId, resetUnitForTurn(unit)]));

  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== state.activePlayerId || !unit.status.fallingBack || unit.modelsRemaining <= 0) {
      continue;
    }

    const regroup = roll2D6(rng);
    const regroupLeadership = unitLeadershipValue(unit);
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
      events.push({ type: "Regrouped", unitId: unit.id });
      continue;
    }

    const fallbackRoll = roll2D6(rng);
    const fallbackDistance = fallbackRoll.total;
    const to = fallbackDestination(state, unit, fallbackDistance);
    const movedFallback = withUnitPosition(unit, to);
    state.units[unit.id] = {
      ...movedFallback,
      status: {
        ...movedFallback.status,
        fallingBack: true
      }
    };
    events.push({
      type: "FallbackMoved",
      unitId: unit.id,
      from: { ...unit.pos },
      to,
      distance: distance(unit.pos, to),
      reason: "failed_regroup"
    });
    const fallbackUnit = state.units[unit.id];
    if (fallbackUnit && shouldDestroyFleeingUnitOffTable(state, fallbackUnit)) {
      destroyUnit(state, events, fallbackUnit.id);
    }
    pushCoherencyEvent(events, state.units[unit.id]);
  }
}

export function applyAction(state: GameState, action: Action, rng: RulesRng): ActionResult {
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
    nextState.selectedUnitId = action.unitId;
    nextState.rngState = rng.getState();
    events.push({ type: "UnitSelected", unitId: action.unitId });
    return { nextState, events };
  }

  if (action.type === "ClearSelection") {
    nextState.selectedUnitId = null;
    nextState.rngState = rng.getState();
    events.push({ type: "SelectionCleared" });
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
        runMovementPhaseStart(nextState, events, rng);
        nextState.phaseStartModelsRemaining = Object.fromEntries(
          Object.entries(nextState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
        );
        normalizeEngagementState(nextState);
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
          runMovementPhaseStart(nextState, events, rng);
          nextState.phaseStartModelsRemaining = Object.fromEntries(
            Object.entries(nextState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
          );
          normalizeEngagementState(nextState);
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
        runMovementPhaseStart(nextState, events, rng);
        nextState.phaseStartModelsRemaining = Object.fromEntries(
          Object.entries(nextState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
        );
        normalizeEngagementState(nextState);
        nextState.rngState = rng.getState();
        pushPhaseChanged("assault", "movement");
        return { nextState, events };
      }
    }
    if (toPhase === "movement") {
      runMovementPhaseStart(nextState, events, rng);
    }
    nextState.phaseStartModelsRemaining = Object.fromEntries(
      Object.entries(nextState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
    );
    normalizeEngagementState(nextState);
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

    const clampedTo = clampMoveDistance(unit.pos, action.to, MOVE_DISTANCE_CAP_INCHES);
    const movedDistance = distance(unit.pos, clampedTo);
    const movedUnit = moveUnit(unit, clampedTo);
    nextState.units[action.unitId] = unit.vehicleState
      ? {
          ...movedUnit,
          vehicleState: {
            ...unit.vehicleState,
            movedInPreviousMovementPhase: movedDistance
          }
        }
      : movedUnit;
    nextState.rngState = rng.getState();

    events.push({ type: "DistanceMeasured", unitId: action.unitId, from: { ...unit.pos }, to: clampedTo, distance: movedDistance });
    events.push({
      type: "UnitMoved",
      unitId: action.unitId,
      from: { ...unit.pos },
      to: clampedTo,
      movedDistance
    });
    pushCoherencyEvent(events, nextState.units[action.unitId]);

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
        hasRun: true
      }
    };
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
    const moved = withUnitPosition(unit, clampedTo);
    nextState.units[action.unitId] = {
      ...moved,
      status: {
        ...moved.status,
        hasMoved: true,
        hasRun: true,
        hasShot: true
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
    const targetModels = activeModels(target);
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
    const shotSelections = activeModels(attacker).map((model) => {
      const perModelDistance = modelEdgeDistanceToUnit(model, target);
      const weapon = shootingWeaponForModel(attacker, model, perModelDistance);
      const shots = shotCountForModel(attacker, model, perModelDistance);
      return { model, weapon, shots };
    });
    const weaponIds = new Set(shotSelections.filter((selection) => selection.shots > 0).map((selection) => selection.weapon.id));
    const projectiles: Array<{ origin: { x: number; y: number }; target: { x: number; y: number } }> = [];
    for (const selection of shotSelections) {
      const { model, weapon, shots: perModelShots } = selection;
      let targetPoint = nearestTargetTo(model.pos);
      if (weapon.template?.kind === "flame") {
        const flame = flameTemplateResolution(model.pos, target, weapon.range, weapon.template.radius);
        targetPoint = flame.endpoint;
      } else if (weapon.template?.kind === "blast") {
        targetPoint = bestBlastTemplatePoint(target, weapon.template.radius);
      }
      for (let i = 0; i < perModelShots; i += 1) {
        projectiles.push({ origin: { ...model.pos }, target: { ...targetPoint } });
      }
    }

    const declaredWeaponId = weaponIds.size === 1 ? (weaponIds.values().next().value as string) : "mixed";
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
    events.push({
      type: "ShootingDeclared",
      attackerId: attacker.id,
      targetId: target.id,
      weaponId: declaredWeaponId,
      distance: dist,
      targetInCover: coverSave !== null,
      projectiles
    });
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
    for (const model of activeModels(attacker)) {
      const perModelDistance = modelEdgeDistanceToUnit(model, target);
      const weapon = shootingWeaponForModel(attacker, model, perModelDistance);
      const perModelShots = shotCountForModel(attacker, model, perModelDistance);
      const ballisticSkill = modelBallisticSkill(attacker, model);
      const threshold = toHitThreshold(ballisticSkill);
      for (let i = 0; i < perModelShots; i += 1) {
        shotSources.push({ weapon, threshold, ballisticSkill, origin: { ...model.pos } });
      }
    }
    const shots = shotSources.length;
    const firedRapidFire = shotSources.some((source) => source.weapon.type === "rapid_fire");
    const ballisticShots = shotSources.filter((source) => !source.weapon.template);
    const templateShots = shotSources.filter((source) => Boolean(source.weapon.template));
    const toHitRolls = rollD6(rng, ballisticShots.length);
    const hitWounds: Array<{ ap: number; strength: number }> = [];
    let casualtySource = { ...attacker.pos };
    for (let i = 0; i < toHitRolls.length; i += 1) {
      const roll = toHitRolls[i] ?? 0;
      const source = ballisticShots[i];
      if (!source) {
        continue;
      }
      if (roll >= source.threshold) {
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
        casualtySource = flame.endpoint;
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
      casualtySource = scatter.center;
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
      const armorContext = shootingArmorForVehicleTarget(attacker, target);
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
          firedRapidFire: attacker.status.firedRapidFire || firedRapidFire
        }
      };
      nextState.pendingShooting = null;
      nextState.rngState = rng.getState();

      events.push({
        type: "DiceRolled",
        stage: "to_hit",
        attackerId: attacker.id,
        targetId: target.id,
        rolls: toHitRolls,
        threshold: hitThreshold
      });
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
      return { nextState, events };
    }

    const woundNeed =
      hits > 0
        ? woundThreshold(hitWounds[0]?.strength ?? attacker.weapon.strength, target.toughness)
        : woundThreshold(attacker.weapon.strength, target.toughness);
    const toWoundRolls = rollD6(rng, hits);
    const woundResults: Array<{ ap: number; instantDeath: boolean }> = [];
    for (let i = 0; i < toWoundRolls.length; i += 1) {
      const roll = toWoundRolls[i] ?? 0;
      const hit = hitWounds[i];
      if (!hit) {
        continue;
      }
      const need = woundThreshold(hit.strength, target.toughness);
      if (roll >= need) {
        woundResults.push({ ap: hit.ap, instantDeath: hit.strength >= target.toughness * 2 });
      }
    }
    const wounds = woundResults.length;

    const coverSave = pending.targetInCover ? targetCoverSave(nextState, target) : null;
    const saveRolls: number[] = [];
    let saveSuccesses = 0;
    let failedSaves = 0;
    let instantDeathFailed = 0;
    const unsavedWounds: Array<{ instantDeath: boolean }> = [];
    let saveType: "armor" | "cover" = "armor";
    let saveThreshold = 7;
    let firstSaveChoice: { type: "armor" | "cover"; threshold: number } | null = null;

    for (const wound of woundResults) {
      const saveOptions: Array<{ type: "armor" | "cover"; threshold: number }> = [];
      const armorAllowed = wound.ap === 0 || wound.ap > target.armorSave;
      if (armorAllowed) {
        saveOptions.push({ type: "armor", threshold: target.armorSave });
      }
      if (coverSave !== null) {
        saveOptions.push({ type: "cover", threshold: coverSave });
      }

      const saveChoice = saveOptions.sort((a, b) => a.threshold - b.threshold)[0] ?? null;
      if (!saveChoice) {
        failedSaves += 1;
        if (wound.instantDeath) {
          instantDeathFailed += 1;
        }
        unsavedWounds.push({ instantDeath: wound.instantDeath });
        continue;
      }
      if (!firstSaveChoice) {
        firstSaveChoice = saveChoice;
      }
      const roll = (rng.nextU32() % 6) + 1;
      saveRolls.push(roll);
      if (roll >= saveChoice.threshold) {
        saveSuccesses += 1;
      } else {
        failedSaves += 1;
        if (wound.instantDeath) {
          instantDeathFailed += 1;
        }
        unsavedWounds.push({ instantDeath: wound.instantDeath });
      }
    }

    if (firstSaveChoice) {
      saveType = firstSaveChoice.type;
      saveThreshold = firstSaveChoice.threshold;
    }

    const beforeModels = target.modelsRemaining;
    const casualtyAllocation = allocateModelCasualties(target, unsavedWounds, casualtySource);
    const removedModels = casualtyAllocation.removedModelIds.length;
    const afterModels = casualtyAllocation.updatedUnit.modelsRemaining;

    nextState.units[attacker.id] = {
      ...attacker,
      status: {
        ...attacker.status,
        hasShot: true,
        firedRapidFire: attacker.status.firedRapidFire || firedRapidFire
      }
    };
    nextState.units[target.id] = casualtyAllocation.updatedUnit;

    nextState.pendingShooting = null;
    nextState.rngState = rng.getState();

    events.push({
      type: "DiceRolled",
      stage: "to_hit",
      attackerId: attacker.id,
      targetId: target.id,
      rolls: toHitRolls,
      threshold: hitThreshold
    });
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
    if (saveRolls.length > 0) {
      events.push({
        type: "DiceRolled",
        stage: "saves",
        attackerId: attacker.id,
        targetId: target.id,
        rolls: saveRolls,
        threshold: saveThreshold
      });
    }
    events.push({
      type: "SavesResolved",
      attackerId: attacker.id,
      targetId: target.id,
      saveType,
      threshold: saveThreshold,
      successes: saveSuccesses,
      failed: failedSaves,
      instantDeathFailed
    });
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
      removedModelIds: casualtyAllocation.removedModelIds,
      instantDeathModelIds: casualtyAllocation.instantDeathModelIds,
      method: "nearest_to_source"
    });
    pushCoherencyEvent(events, nextState.units[target.id]);

    return { nextState, events };
  }

  if (action.type === "DeclareCharge") {
    const charger = nextState.units[action.chargerId];
    const target = nextState.units[action.targetId];
    if (!charger || !target) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Charger or target missing at apply time." }]
      };
    }

    const pair = closestModelPair(charger, target);
    const dist = minModelEdgeDistance(charger, target);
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

    const chargerFrom = { ...charger.pos };
    const chargeMove = resolveChargePerModel(nextState, charger, target, MAX_CHARGE_DISTANCE_INCHES);
    const movedCharger: UnitState = {
      ...chargeMove.moved,
      status: {
        ...chargeMove.moved.status,
        hasCharged: true
      }
    };
    const chargerTo = { ...movedCharger.pos };
    const chargerMovedDistance = distance(chargerFrom, chargerTo);

    const success = minModelEdgeDistance(movedCharger, target) <= 0.01;

    nextState.units[charger.id] = success
      ? addEngagement(
          {
            ...movedCharger,
            status: {
              ...movedCharger.status,
              hasFought: false
            }
          },
          target.id
        )
      : {
          ...movedCharger,
          status: {
            ...movedCharger.status,
            locked: movedCharger.engagedWith.length > 0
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

    return { nextState, events };
  }

  if (action.type === "ResolveMelee") {
    const pendingMelee = nextState.pendingMelee;
    const attacker = nextState.units[action.attackerId];
    if (!attacker) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Attacker missing at apply time." }]
      };
    }

    let defender: UnitState | null = null;
    if (pendingMelee && pendingMelee.attackerId === attacker.id) {
      defender = nextState.units[pendingMelee.defenderId] ?? null;
    }
    if (!defender || defender.modelsRemaining <= 0 || defender.ownerId === attacker.ownerId) {
      // TODO: rule_id=M4_MULTI_ENGAGEMENT_TARGET_SELECT source_reference=BRB v5 assumption=without explicit melee target selection, engaged defender defaults to first alive engaged enemy by id expected_future_behavior=let player select defender when multiple enemy units are engaged.
      defender = firstEngagedEnemy(nextState, attacker);
    }
    if (!defender) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "No engaged defender available for melee." }]
      };
    }

    const attackerId = attacker.id;
    const defenderId = defender.id;
    nextState.pendingMelee = null;

    const linkedAttacker = addEngagement(nextState.units[attackerId] ?? attacker, defenderId);
    const linkedDefender = addEngagement(nextState.units[defenderId] ?? defender, attackerId);
    nextState.units[attackerId] = linkedAttacker;
    nextState.units[defenderId] = linkedDefender;

    const combatAttacker = nextState.units[attackerId];
    const combatDefender = nextState.units[defenderId];
    if (!combatAttacker || !combatDefender) {
      return {
        nextState: { ...state, rngState: rng.getState() },
        events: [{ type: "ActionRejected", actionType: action.type, reason: "Melee participants missing at apply time." }]
      };
    }

    let attackerWorking = combatAttacker;
    let defenderWorking = combatDefender;
    let attackerAttacks = 0;
    let attackerHits = 0;
    let attackerWounds = 0;
    let attackerUnsaved = 0;
    let attackerInstantDeath = 0;
    let defenderAttacks = 0;
    let defenderHits = 0;
    let defenderWounds = 0;
    let defenderUnsaved = 0;
    let defenderInstantDeath = 0;

    const initiativeValues = new Set<number>();
    for (const model of activeModels(attackerWorking)) {
      initiativeValues.add(meleeInitiativeForModel(attackerWorking, model));
    }
    for (const model of activeModels(defenderWorking)) {
      initiativeValues.add(meleeInitiativeForModel(defenderWorking, model));
    }
    const initiativeSteps = Array.from(initiativeValues).sort((a, b) => b - a);

    for (const stepInitiative of initiativeSteps) {
      const attackerStrikers = activeModels(attackerWorking).filter(
        (model) => meleeInitiativeForModel(attackerWorking, model) === stepInitiative
      );
      const defenderStrikers = activeModels(defenderWorking).filter(
        (model) => meleeInitiativeForModel(defenderWorking, model) === stepInitiative
      );
      if (attackerStrikers.length === 0 && defenderStrikers.length === 0) {
        continue;
      }

      const resolveHitsAndWounds = (
        sourceUnit: UnitState,
        sourceModels: typeof attackerStrikers,
        targetUnit: UnitState,
        sourceHasChargeBonus: boolean
      ): {
        attacks: number;
        hits: number;
        wounds: Array<{ ap: number; instantDeath: boolean }>;
        vehicleDamageInflicted: number;
      } => {
        let attacks = 0;
        let hits = 0;
        const wounds: Array<{ ap: number; instantDeath: boolean }> = [];
        let vehicleDamageInflicted = 0;
        for (const sourceModel of sourceModels) {
          const perModelAttacks = meleeAttackCountForModel(sourceUnit, sourceModel, sourceHasChargeBonus);
          attacks += perModelAttacks;
          let modelHits = 0;
          if (isVehicleUnit(targetUnit)) {
            const targetVehicle = targetUnit.vehicleState;
            if (!targetVehicle) {
              continue;
            }
            const autoHit = !targetVehicle.isWalker && (targetVehicle.immobilized || targetVehicle.movedInPreviousMovementPhase <= 0);
            if (autoHit) {
              modelHits = perModelAttacks;
            } else {
              const vehicleHitThreshold = targetVehicle.isWalker
                ? meleeHitThreshold(modelWeaponSkill(sourceUnit, sourceModel), targetUnit.weaponSkill)
                : 4;
              const hitRolls = rollD6(rng, perModelAttacks);
              modelHits = hitRolls.filter((roll) => roll >= vehicleHitThreshold).length;
            }
          } else {
            const hitThreshold = meleeHitThreshold(modelWeaponSkill(sourceUnit, sourceModel), targetUnit.weaponSkill);
            const hitRolls = rollD6(rng, perModelAttacks);
            modelHits = hitRolls.filter((roll) => roll >= hitThreshold).length;
          }
          hits += modelHits;

          if (isVehicleUnit(targetUnit)) {
            const targetVehicle = nextState.units[targetUnit.id];
            if (!targetVehicle?.vehicleState || !targetVehicle.vehicleArmor) {
              continue;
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
            continue;
          }

          const modelStrength = meleeStrengthForModel(sourceUnit, sourceModel);
          const woundThresholdStep = woundThreshold(modelStrength, targetUnit.toughness);
          const woundRolls = rollD6(rng, modelHits);
          const modelWounds = woundRolls.filter((roll) => roll >= woundThresholdStep).length;
          for (let i = 0; i < modelWounds; i += 1) {
            const ap = meleeApForModel(sourceModel);
            wounds.push({ ap: ap ?? 0, instantDeath: modelStrength >= targetUnit.toughness * 2 });
          }
        }
        return { attacks, hits, wounds, vehicleDamageInflicted };
      };

      const attackerStep = resolveHitsAndWounds(attackerWorking, attackerStrikers, defenderWorking, attackerWorking.status.hasCharged);
      const defenderStep = resolveHitsAndWounds(defenderWorking, defenderStrikers, attackerWorking, false);

      attackerAttacks += attackerStep.attacks;
      attackerHits += attackerStep.hits;
      attackerWounds += attackerStep.wounds.length + attackerStep.vehicleDamageInflicted;
      defenderAttacks += defenderStep.attacks;
      defenderHits += defenderStep.hits;
      defenderWounds += defenderStep.wounds.length + defenderStep.vehicleDamageInflicted;

      const countUnsaved = (
        targetUnit: UnitState,
        incomingWounds: Array<{ ap: number; instantDeath: boolean }>
      ): { unsaved: number; instantDeath: number; wounds: Array<{ instantDeath: boolean }> } => {
        let unsaved = 0;
        let instantDeath = 0;
        const wounds: Array<{ instantDeath: boolean }> = [];
        for (const wound of incomingWounds) {
          const armorAllowed = wound.ap === 0 || wound.ap > targetUnit.armorSave;
          if (!armorAllowed) {
            unsaved += 1;
            if (wound.instantDeath) {
              instantDeath += 1;
            }
            wounds.push({ instantDeath: wound.instantDeath });
            continue;
          }
          const saveRoll = (rng.nextU32() % 6) + 1;
          if (saveRoll < targetUnit.armorSave) {
            unsaved += 1;
            if (wound.instantDeath) {
              instantDeath += 1;
            }
            wounds.push({ instantDeath: wound.instantDeath });
          }
        }
        return { unsaved, instantDeath, wounds };
      };

      const defenderUnsavedResult = countUnsaved(defenderWorking, attackerStep.wounds);
      const attackerUnsavedResult = countUnsaved(attackerWorking, defenderStep.wounds);
      const defenderUnsavedStep = defenderUnsavedResult.unsaved + attackerStep.vehicleDamageInflicted;
      const attackerUnsavedStep = attackerUnsavedResult.unsaved + defenderStep.vehicleDamageInflicted;
      const defenderInstantDeathStep = defenderUnsavedResult.instantDeath;
      const attackerInstantDeathStep = attackerUnsavedResult.instantDeath;
      defenderUnsaved += defenderUnsavedStep;
      attackerUnsaved += attackerUnsavedStep;
      defenderInstantDeath += defenderInstantDeathStep;
      attackerInstantDeath += attackerInstantDeathStep;

      let attackerRemovedModelIdsStep: string[] = [];
      let defenderRemovedModelIdsStep: string[] = [];
      const attackerBeforeStepModelIds = new Set(attackerWorking.models.map((model) => model.id));
      const defenderBeforeStepModelIds = new Set(defenderWorking.models.map((model) => model.id));
      if (attackerUnsavedStep > 0 && !isVehicleUnit(attackerWorking)) {
        const incoming = [
          ...attackerUnsavedResult.wounds,
          ...Array.from({ length: defenderStep.vehicleDamageInflicted }, () => ({ instantDeath: false }))
        ];
        const allocation = allocateModelCasualties(attackerWorking, incoming, defenderWorking.pos);
        attackerWorking = allocation.updatedUnit;
        attackerRemovedModelIdsStep = allocation.removedModelIds;
      }
      if (defenderUnsavedStep > 0 && !isVehicleUnit(defenderWorking)) {
        const incoming = [
          ...defenderUnsavedResult.wounds,
          ...Array.from({ length: attackerStep.vehicleDamageInflicted }, () => ({ instantDeath: false }))
        ];
        const allocation = allocateModelCasualties(defenderWorking, incoming, attackerWorking.pos);
        defenderWorking = allocation.updatedUnit;
        defenderRemovedModelIdsStep = allocation.removedModelIds;
      }
      if (isVehicleUnit(attackerWorking)) {
        attackerWorking = nextState.units[attackerId] ?? attackerWorking;
      }
      if (isVehicleUnit(defenderWorking)) {
        defenderWorking = nextState.units[defenderId] ?? defenderWorking;
      }
      if (isVehicleUnit(attackerWorking) || isVehicleUnit(combatAttacker)) {
        attackerRemovedModelIdsStep = Array.from(attackerBeforeStepModelIds).filter(
          (id) => !(attackerWorking.models.some((model) => model.id === id))
        );
      }
      if (isVehicleUnit(defenderWorking) || isVehicleUnit(combatDefender)) {
        defenderRemovedModelIdsStep = Array.from(defenderBeforeStepModelIds).filter(
          (id) => !(defenderWorking.models.some((model) => model.id === id))
        );
      }

      events.push({
        type: "MeleeInitiativeStepResolved",
        attackerId,
        defenderId,
        initiative: stepInitiative,
        attackerStrikers: attackerStrikers.length,
        attackerAttacks: attackerStep.attacks,
        attackerHits: attackerStep.hits,
        attackerWounds: attackerStep.wounds.length,
        attackerUnsavedInflicted: defenderUnsavedStep,
        attackerInstantDeathInflicted: defenderInstantDeathStep,
        attackerRemovedModelIds: attackerRemovedModelIdsStep,
        defenderStrikers: defenderStrikers.length,
        defenderAttacks: defenderStep.attacks,
        defenderHits: defenderStep.hits,
        defenderWounds: defenderStep.wounds.length,
        defenderUnsavedInflicted: attackerUnsavedStep,
        defenderInstantDeathInflicted: attackerInstantDeathStep,
        defenderRemovedModelIds: defenderRemovedModelIdsStep
      });
      if (attackerWorking.modelsRemaining <= 0 || defenderWorking.modelsRemaining <= 0) {
        break;
      }
    }

    const attackerBefore = combatAttacker.modelsRemaining;
    const defenderBefore = combatDefender.modelsRemaining;
    const attackerLosses = Math.max(0, attackerBefore - attackerWorking.modelsRemaining);
    const defenderLosses = Math.max(0, defenderBefore - defenderWorking.modelsRemaining);
    const attackerAfter = attackerWorking.modelsRemaining;
    const defenderAfter = defenderWorking.modelsRemaining;
    const attackerRemovedIds = new Set(attackerWorking.models.map((model) => model.id));
    const defenderRemovedIds = new Set(defenderWorking.models.map((model) => model.id));
    const attackerRemovedModelIds = combatAttacker.models.filter((model) => !attackerRemovedIds.has(model.id)).map((model) => model.id);
    const defenderRemovedModelIds = combatDefender.models.filter((model) => !defenderRemovedIds.has(model.id)).map((model) => model.id);

    nextState.units[attackerId] = {
      ...attackerWorking,
      status: {
        ...attackerWorking.status,
        hasFought: true
      }
    };
    nextState.units[defenderId] = {
      ...defenderWorking,
      status: {
        ...defenderWorking.status,
        hasFought: true
      }
    };

    events.push({
      type: "MeleeRoundResolved",
      attackerId,
      defenderId,
      attackerAttacks,
      attackerHits,
      attackerWounds,
      attackerUnsaved,
      attackerInstantDeath,
      defenderAttacks,
      defenderHits,
      defenderWounds,
      defenderUnsaved,
      defenderInstantDeath
    });
    events.push({
      type: "CasualtiesApplied",
      targetId: attackerId,
      beforeModels: attackerBefore,
      removed: attackerLosses,
      afterModels: attackerAfter
    });
    events.push({
      type: "CasualtiesApplied",
      targetId: defenderId,
      beforeModels: defenderBefore,
      removed: defenderLosses,
      afterModels: defenderAfter
    });
    events.push({
      type: "ModelCasualtiesAllocated",
      targetId: attackerId,
      removedModelIds: attackerRemovedModelIds,
      method: "nearest_to_source"
    });
    events.push({
      type: "ModelCasualtiesAllocated",
      targetId: defenderId,
      removedModelIds: defenderRemovedModelIds,
      method: "nearest_to_source"
    });
    pushCoherencyEvent(events, nextState.units[attackerId]);
    pushCoherencyEvent(events, nextState.units[defenderId]);

    const margin = Math.abs(defenderLosses - attackerLosses);
    let winnerId: string | null = null;
    let loserId: string | null = null;
    if (defenderLosses > attackerLosses) {
      winnerId = attackerId;
      loserId = defenderId;
    } else if (attackerLosses > defenderLosses) {
      winnerId = defenderId;
      loserId = attackerId;
    }

    events.push({
      type: "CombatResolved",
      attackerId,
      defenderId,
      attackerLosses,
      defenderLosses,
      winnerId,
      loserId,
      margin
    });

    const detachPair = (): void => {
      const currentAttacker = nextState.units[attackerId];
      const currentDefender = nextState.units[defenderId];
      if (currentAttacker) {
        nextState.units[attackerId] = removeEngagement(currentAttacker, defenderId);
      }
      if (currentDefender) {
        nextState.units[defenderId] = removeEngagement(currentDefender, attackerId);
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
    } else if (!winner || !loser) {
      pileInLockedPair(nextState, events, attackerId, defenderId);
    } else {
      const moraleRoll = roll2D6(rng);
      const effectiveLeadership = Math.max(2, unitLeadershipValue(loser) - margin);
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
        pileInLockedPair(nextState, events, attackerId, defenderId);
      } else {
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
            const fallbackTo = fallbackDestination(nextState, currentLoser, fallbackRoll.total);
            const movedFallback = withUnitPosition(currentLoser, fallbackTo);
            nextState.units[loser.id] = {
              ...movedFallback,
              status: {
                ...movedFallback.status,
                locked: movedFallback.engagedWith.length > 0,
                fallingBack: true
              }
            };
            events.push({
              type: "FallbackMoved",
              unitId: loser.id,
              from: { ...loser.pos },
              to: fallbackTo,
              distance: distance(loser.pos, fallbackTo),
              reason: "failed_morale"
            });
            const fallbackUnit = nextState.units[loser.id];
            if (fallbackUnit && shouldDestroyFleeingUnitOffTable(nextState, fallbackUnit)) {
              destroyUnit(nextState, events, fallbackUnit.id);
            }
            pushCoherencyEvent(events, nextState.units[loser.id]);
          }
        }

        const winnerNow = nextState.units[winner.id];
        if (winnerNow && winnerNow.modelsRemaining > 0) {
          resolveWinnerPostCombatMove(winnerNow.id);
        }
      }
    }

    normalizeEngagementState(nextState);
    nextState.rngState = rng.getState();
    return { nextState, events };
  }

  const exhaustive: never = action;
  throw new Error(`Unhandled action: ${String(exhaustive)}`);
}
