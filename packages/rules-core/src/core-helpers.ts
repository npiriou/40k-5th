import { distance } from "@aobr/shared";
import type { Action, GameState, ModelState, RulesRng, UnitState } from "./types";

export const MAX_MOVE_DISTANCE_INCHES = 6;
export const MOVE_DISTANCE_CAP_INCHES = 5.99999;
export const MAX_CHARGE_DISTANCE_INCHES = 6;
export const PHASE_ORDER: GameState["phase"][] = ["movement", "shooting", "assault"];
export const MODEL_COHERENCY_LINK_INCHES = 2;
export const MODEL_BASE_RADIUS_INCHES = 0.45;

/**
 * Resolves a joined Independent Character to its living host unit id.
 * If the unit is not a joined IC (or host is unavailable), returns the requested id unchanged.
 */
export function resolveJoinedHostUnitId(state: GameState, requestedUnitId: string): string {
  const requested = state.units[requestedUnitId];
  if (!requested || !requested.isIndependentCharacter || !requested.joinedToUnitId) {
    return requestedUnitId;
  }
  const host = state.units[requested.joinedToUnitId];
  if (!host || host.modelsRemaining <= 0) {
    return requestedUnitId;
  }
  return host.id;
}

/**
 * Returns all living unit ids in the joined group for a unit (host + joined ICs).
 */
export function joinedGroupUnitIds(state: GameState, requestedUnitId: string): string[] {
  const rootId = resolveJoinedHostUnitId(state, requestedUnitId);
  const root = state.units[rootId];
  if (!root || root.modelsRemaining <= 0) {
    return [];
  }
  const ids = [root.id];
  for (const joinedIcId of root.joinedIndependentCharacterIds ?? []) {
    const joinedIc = state.units[joinedIcId];
    if (!joinedIc || joinedIc.modelsRemaining <= 0) {
      continue;
    }
    ids.push(joinedIc.id);
  }
  return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
}

/**
 * Expands a unit-id list so each id includes all living members of its joined group.
 */
export function expandUnitIdsWithJoinedGroupMembers(state: GameState, unitIds: string[]): string[] {
  const expanded = new Set<string>();
  for (const unitId of unitIds) {
    for (const groupUnitId of joinedGroupUnitIds(state, unitId)) {
      expanded.add(groupUnitId);
    }
  }
  return Array.from(expanded).sort((a, b) => a.localeCompare(b));
}

/**
 * Builds a transient charge-target group unit containing the host and all living joined IC models.
 * The returned unit is read-only helper data used for distance/nearest-model calculations.
 */
export function chargeTargetGroupUnit(state: GameState, requestedUnitId: string): UnitState | null {
  const hostId = resolveJoinedHostUnitId(state, requestedUnitId);
  const host = state.units[hostId];
  if (!host || host.modelsRemaining <= 0) {
    return null;
  }

  const groupUnits: UnitState[] = [host];
  for (const joinedIcId of host.joinedIndependentCharacterIds ?? []) {
    const joinedIc = state.units[joinedIcId];
    if (!joinedIc || joinedIc.modelsRemaining <= 0) {
      continue;
    }
    groupUnits.push(joinedIc);
  }

  const models = groupUnits.flatMap((unit) => unit.models);
  const center =
    models.length > 0
      ? models.reduce(
          (acc, model) => ({
            x: acc.x + model.pos.x,
            y: acc.y + model.pos.y
          }),
          { x: 0, y: 0 }
        )
      : host.pos;
  const radius = groupUnits.reduce((maxRadius, unit) => Math.max(maxRadius, unit.radius), host.radius);

  return {
    ...host,
    pos:
      models.length > 0
        ? {
            x: center.x / models.length,
            y: center.y / models.length
          }
        : { ...host.pos },
    radius,
    models,
    modelsRemaining: models.length
  };
}

/**
 * Returns all living units in the connected assault combat containing the start unit.
 * Joined ICs are included even when only their host has explicit engagement links.
 */
export function assaultCombatUnitIds(state: GameState, startUnitId: string): string[] {
  const startGroupIds = joinedGroupUnitIds(state, startUnitId);
  if (startGroupIds.length === 0) {
    return [];
  }

  const queue = [...startGroupIds];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const unitId = queue.shift();
    if (!unitId || seen.has(unitId)) {
      continue;
    }
    const unit = state.units[unitId];
    if (!unit || unit.modelsRemaining <= 0) {
      continue;
    }

    seen.add(unit.id);
    for (const groupMemberId of joinedGroupUnitIds(state, unit.id)) {
      if (!seen.has(groupMemberId)) {
        queue.push(groupMemberId);
      }
    }

    for (const engagedId of unit.engagedWith) {
      const engaged = state.units[engagedId];
      if (!engaged || engaged.modelsRemaining <= 0 || engaged.ownerId === unit.ownerId) {
        continue;
      }
      for (const enemyGroupMemberId of joinedGroupUnitIds(state, engaged.id)) {
        if (!seen.has(enemyGroupMemberId)) {
          queue.push(enemyGroupMemberId);
        }
      }
    }
  }

  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

/**
 * Normalizes action unit references so joined Independent Characters act as their host unit.
 * Leave/Join/Select and wound-allocation actions intentionally remain untouched.
 */
export function normalizeActionForJoinedIndependentCharacters(state: GameState, action: Action): Action {
  switch (action.type) {
    case "MoveUnit":
    case "DeclareAdvance":
    case "ResolveAdvance":
    case "SetUnitShootingMode":
    case "SetUnitWeaponProfile":
    case "ConsolidateUnit":
      return {
        ...action,
        unitId: resolveJoinedHostUnitId(state, action.unitId)
      };
    case "DeclareShooting":
      return {
        ...action,
        attackerId: resolveJoinedHostUnitId(state, action.attackerId),
        targetId: resolveJoinedHostUnitId(state, action.targetId)
      };
    case "ResolveShooting":
      return {
        ...action,
        attackerId: resolveJoinedHostUnitId(state, action.attackerId)
      };
    case "DeclareCharge":
      return {
        ...action,
        chargerId: resolveJoinedHostUnitId(state, action.chargerId),
        targetId: resolveJoinedHostUnitId(state, action.targetId)
      };
    case "ResolveCharge":
      return {
        ...action,
        chargerId: resolveJoinedHostUnitId(state, action.chargerId)
      };
    case "ResolveMelee":
      return {
        ...action,
        attackerId: resolveJoinedHostUnitId(state, action.attackerId)
      };
    default:
      return action;
  }
}

function modelBaseRadius(model: ModelState): number {
  return Number.isFinite(model.baseRadius) && model.baseRadius > 0 ? model.baseRadius : MODEL_BASE_RADIUS_INCHES;
}

export function activeModels(unit: UnitState): ModelState[] {
  return unit.models;
}

export function cloneState(state: GameState): GameState {
  return {
    ...state,
    pendingMelee: state.pendingMelee
      ? {
          ...state.pendingMelee,
          ...(state.pendingMelee.combatUnitIds ? { combatUnitIds: [...state.pendingMelee.combatUnitIds] } : {}),
          ...(state.pendingMelee.attackerSideUnitIds ? { attackerSideUnitIds: [...state.pendingMelee.attackerSideUnitIds] } : {}),
          ...(state.pendingMelee.defenderSideUnitIds ? { defenderSideUnitIds: [...state.pendingMelee.defenderSideUnitIds] } : {}),
          ...(state.pendingMelee.initiativeSteps ? { initiativeSteps: [...state.pendingMelee.initiativeSteps] } : {}),
          ...(state.pendingMelee.preCombatModelsByUnit
            ? { preCombatModelsByUnit: { ...state.pendingMelee.preCombatModelsByUnit } }
            : {}),
          ...(state.pendingMelee.totals
            ? {
                totals: {
                  ...state.pendingMelee.totals
                }
              }
            : {}),
          ...(state.pendingMelee.stepSummary
            ? {
                stepSummary: {
                  ...state.pendingMelee.stepSummary,
                  attackerSideModelIdsAtStepStart: [...state.pendingMelee.stepSummary.attackerSideModelIdsAtStepStart],
                  defenderSideModelIdsAtStepStart: [...state.pendingMelee.stepSummary.defenderSideModelIdsAtStepStart]
                }
              }
            : {}),
          ...(state.pendingMelee.stepPendingAllocations
            ? {
                stepPendingAllocations: state.pendingMelee.stepPendingAllocations.map((allocation) => ({
                  ...allocation,
                  pendingWounds: allocation.pendingWounds.map((wound) => ({ ...wound }))
                }))
              }
            : {})
        }
      : null,
    pendingWoundAllocation: state.pendingWoundAllocation
      ? {
          ...state.pendingWoundAllocation,
          pendingWounds: state.pendingWoundAllocation.pendingWounds.map((wound) => ({ ...wound })),
          allocationPool: state.pendingWoundAllocation.allocationPool.map((entry) => ({ ...entry })),
          allocatedModelRefs: state.pendingWoundAllocation.allocatedModelRefs.map((entry) => ({ ...entry }))
        }
      : null,
    phaseStartModelsRemaining: { ...state.phaseStartModelsRemaining },
    units: Object.fromEntries(
      Object.entries(state.units).map(([id, unit]) => [
        id,
        {
          ...unit,
          ...(unit.isIndependentCharacter !== undefined ? { isIndependentCharacter: unit.isIndependentCharacter } : {}),
          ...(unit.joinedToUnitId !== undefined ? { joinedToUnitId: unit.joinedToUnitId } : {}),
          ...(unit.joinedIndependentCharacterIds
            ? { joinedIndependentCharacterIds: [...unit.joinedIndependentCharacterIds] }
            : {}),
          ...(unit.selectionLockedToHostUntilMovement !== undefined
            ? { selectionLockedToHostUntilMovement: unit.selectionLockedToHostUntilMovement }
            : {}),
          pos: { ...unit.pos },
          models: unit.models.map((model) => ({
            ...model,
            pos: { ...model.pos },
            ...(model.rangedWeapon
              ? {
                  rangedWeapon: {
                    ...model.rangedWeapon,
                    ...(model.rangedWeapon.template ? { template: { ...model.rangedWeapon.template } } : {})
                  }
                }
              : {})
            ,
            ...(model.meleeWeapon
              ? {
                  meleeWeapon: {
                    ...model.meleeWeapon
                  }
                }
              : {})
          })),
          engagedWith: [...unit.engagedWith],
          selectedWeaponProfiles: { ...unit.selectedWeaponProfiles },
          status: { ...unit.status },
          ...(unit.vehicleState
            ? {
                vehicleState: {
                  ...unit.vehicleState,
                  weapons: [...unit.vehicleState.weapons]
                }
              }
            : {}),
          weapon: {
            ...unit.weapon,
            ...(unit.weapon.template ? { template: { ...unit.weapon.template } } : {})
          }
        }
      ])
    )
  };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function moveUnit(unit: UnitState, to: { x: number; y: number }): UnitState {
  const moved = withUnitPosition(unit, to);
  return {
    ...moved,
    status: {
      ...unit.status,
      hasMoved: true
    }
  };
}

export function facingFromTranslation(
  from: { x: number; y: number },
  to: { x: number; y: number }
): number | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) <= 1e-6 && Math.abs(dy) <= 1e-6) {
    return null;
  }
  return Math.atan2(dy, dx);
}

export function withUnitPosition(unit: UnitState, to: { x: number; y: number }): UnitState {
  const dx = to.x - unit.pos.x;
  const dy = to.y - unit.pos.y;
  const updatedFacing = unit.vehicleState ? facingFromTranslation(unit.pos, to) : null;
  return {
    ...unit,
    pos: { ...to },
    ...(updatedFacing !== null ? { facingRadians: updatedFacing } : {}),
    models: unit.models.map((model) => ({
      ...model,
      pos: {
        x: model.pos.x + dx,
        y: model.pos.y + dy
      }
    }))
  };
}

export function isFinitePoint(point: { x: number; y: number }): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

export function nextActivePlayerId(current: string): string {
  // TODO: rule_id=M2_ACTIVE_PLAYER_ROTATION source_reference=BRB v5 assumption=two fixed players for early milestones expected_future_behavior=rotate based on scenario player order.
  return current === "player-1" ? "player-2" : "player-1";
}

export function resetUnitForTurn(unit: UnitState): UnitState {
  return {
    ...unit,
    shootingMode: "default",
    ...(unit.vehicleState
      ? {
          vehicleState: {
            ...unit.vehicleState,
            shaken: false,
            stunned: false,
            movedInPreviousMovementPhase: 0
          }
        }
      : {}),
    status: {
      ...unit.status,
      hasMoved: false,
      hasRun: false,
      hasShot: false,
      firedRapidFire: false,
      shotTargetUnitId: null,
      hasCharged: false,
      hasFought: false
    }
  };
}

function missileLauncherProfile(profileId: string): UnitState["weapon"] {
  if (profileId === "krak") {
    return {
      id: "w_missile_launcher_krak",
      range: 48,
      strength: 8,
      ap: 3,
      type: "heavy",
      shots: 1
    };
  }
  return {
    id: "w_missile_launcher_frag",
    range: 48,
    strength: 4,
    ap: 6,
    type: "heavy",
    shots: 1,
    template: {
      kind: "blast",
      radius: 1.5,
      scatters: true
    }
  };
}

export function roll2D6(rng: RulesRng): { rolls: [number, number]; total: number } {
  const first = (rng.nextU32() % 6) + 1;
  const second = (rng.nextU32() % 6) + 1;
  return { rolls: [first, second], total: first + second };
}

export function fallbackDestination(state: GameState, unit: UnitState, distanceInches: number): { x: number; y: number } {
  // TODO: rule_id=M3_FALLBACK_DIRECTION_SIMPLIFICATION source_reference=BRB v5 assumption=fallback is straight toward owning player's board edge expected_future_behavior=fallback uses shortest route and terrain constraints.
  const towardNegativeX = unit.ownerId === "player-1";
  const nextX = towardNegativeX ? unit.pos.x - distanceInches : unit.pos.x + distanceInches;
  return {
    x: Math.max(0, Math.min(state.board.width, nextX)),
    y: unit.pos.y
  };
}

export function moveToward(from: { x: number; y: number }, to: { x: number; y: number }, distanceInches: number): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const d = Math.hypot(dx, dy);
  if (d === 0 || distanceInches <= 0) {
    return { ...from };
  }
  const step = Math.min(distanceInches, d);
  const factor = step / d;
  return { x: from.x + dx * factor, y: from.y + dy * factor };
}

export function meleeHitThreshold(attackerWs: number, defenderWs: number): number {
  if (attackerWs >= defenderWs * 2) {
    return 3;
  }
  if (attackerWs > defenderWs) {
    return 3;
  }
  if (attackerWs === defenderWs) {
    return 4;
  }
  if (attackerWs * 2 <= defenderWs) {
    return 5;
  }
  return 4;
}

export function nearestEnemyUnit(state: GameState, unit: UnitState): UnitState | null {
  let best: UnitState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const other of Object.values(state.units)) {
    if (other.ownerId === unit.ownerId || other.modelsRemaining <= 0) {
      continue;
    }
    const d = distance(unit.pos, other.pos);
    if (d < bestDistance) {
      bestDistance = d;
      best = other;
    }
  }
  return best;
}

export function consolidationDestination(state: GameState, winner: UnitState, distanceInches: number): { x: number; y: number } {
  const nearest = nearestEnemyUnit(state, winner);
  if (!nearest) {
    return { ...winner.pos };
  }

  const moved = moveToward(winner.pos, nearest.pos, distanceInches);
  const minContact = winner.radius + nearest.radius + 0.1;
  const d = distance(moved, nearest.pos);
  if (d >= minContact) {
    return moved;
  }

  const safe = moveToward(nearest.pos, winner.pos, minContact);
  return {
    x: Math.max(0, Math.min(state.board.width, safe.x)),
    y: Math.max(0, Math.min(state.board.height, safe.y))
  };
}

function edgeDistanceBetweenPoints(
  a: { x: number; y: number },
  b: { x: number; y: number },
  radiusA = MODEL_BASE_RADIUS_INCHES,
  radiusB = MODEL_BASE_RADIUS_INCHES
): number {
  return Math.max(0, distance(a, b) - (radiusA + radiusB));
}

export function closestModelPair(
  attacker: UnitState,
  target: UnitState
): { attackerModel: ModelState; targetModel: ModelState; centerDistance: number; edgeDistance: number } | null {
  const attackerModels = activeModels(attacker);
  const targetModels = activeModels(target);
  if (attackerModels.length === 0 || targetModels.length === 0) {
    return null;
  }

  let best:
    | { attackerModel: ModelState; targetModel: ModelState; centerDistance: number; edgeDistance: number }
    | null = null;
  for (const attackerModel of attackerModels) {
    for (const targetModel of targetModels) {
      const centerDistance = distance(attackerModel.pos, targetModel.pos);
      const edgeDistance = edgeDistanceBetweenPoints(
        attackerModel.pos,
        targetModel.pos,
        modelBaseRadius(attackerModel),
        modelBaseRadius(targetModel)
      );
      if (!best || edgeDistance < best.edgeDistance || (edgeDistance === best.edgeDistance && centerDistance < best.centerDistance)) {
        best = { attackerModel, targetModel, centerDistance, edgeDistance };
      }
    }
  }
  return best;
}

export function minModelEdgeDistance(attacker: UnitState, target: UnitState): number {
  const pair = closestModelPair(attacker, target);
  if (!pair) {
    return Math.max(0, distance(attacker.pos, target.pos) - (attacker.radius + target.radius));
  }
  return pair.edgeDistance;
}

export function modelEdgeDistanceToUnit(model: ModelState, target: UnitState): number {
  const targetModels = activeModels(target);
  if (targetModels.length === 0) {
    return Math.max(0, distance(model.pos, target.pos) - (modelBaseRadius(model) + target.radius));
  }

  let best = Number.POSITIVE_INFINITY;
  for (const targetModel of targetModels) {
    const d = edgeDistanceBetweenPoints(model.pos, targetModel.pos, modelBaseRadius(model), modelBaseRadius(targetModel));
    if (d < best) {
      best = d;
    }
  }
  return best;
}

export function contactDistance(a: UnitState, b: UnitState): number {
  return minModelEdgeDistance(a, b);
}

export function isEngaged(a: UnitState, b: UnitState): boolean {
  return contactDistance(a, b) <= 0.001;
}

export function chargeDestination(
  charger: UnitState,
  target: UnitState,
  maxChargeDistance: number
): { to: { x: number; y: number }; movedDistance: number; success: boolean } {
  const separateOverlaps = (candidateTo: { x: number; y: number }): { x: number; y: number } => {
    let adjusted = { ...candidateTo };
    for (let i = 0; i < 8; i += 1) {
      const shifted = withUnitPosition(charger, adjusted);
      const shiftedPair = closestModelPair(shifted, target);
      if (!shiftedPair) {
        return adjusted;
      }
      const desired = modelBaseRadius(shiftedPair.attackerModel) + modelBaseRadius(shiftedPair.targetModel);
      const overlap = desired - shiftedPair.centerDistance;
      if (overlap <= 1e-6) {
        return adjusted;
      }
      const dx = shiftedPair.attackerModel.pos.x - shiftedPair.targetModel.pos.x;
      const dy = shiftedPair.attackerModel.pos.y - shiftedPair.targetModel.pos.y;
      const len = Math.hypot(dx, dy);
      if (len <= 1e-6) {
        return adjusted;
      }
      adjusted = { x: adjusted.x + (dx / len) * overlap, y: adjusted.y + (dy / len) * overlap };
    }
    return adjusted;
  };

  const pair = closestModelPair(charger, target);
  if (!pair) {
    return { to: { ...charger.pos }, movedDistance: 0, success: false };
  }

  const desiredCenterDistance = modelBaseRadius(pair.attackerModel) + modelBaseRadius(pair.targetModel);
  if (pair.centerDistance < desiredCenterDistance - 1e-6) {
    const dx = pair.attackerModel.pos.x - pair.targetModel.pos.x;
    const dy = pair.attackerModel.pos.y - pair.targetModel.pos.y;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-6) {
      return { to: { ...charger.pos }, movedDistance: 0, success: true };
    }
    const push = desiredCenterDistance - pair.centerDistance;
    const to = separateOverlaps({ x: charger.pos.x + (dx / len) * push, y: charger.pos.y + (dy / len) * push });
    return { to, movedDistance: distance(charger.pos, to), success: true };
  }

  const requiredToContact = pair.edgeDistance;
  if (requiredToContact <= 0.001) {
    return { to: { ...charger.pos }, movedDistance: 0, success: true };
  }

  const dx = pair.targetModel.pos.x - pair.attackerModel.pos.x;
  const dy = pair.targetModel.pos.y - pair.attackerModel.pos.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) {
    return { to: { ...charger.pos }, movedDistance: 0, success: true };
  }

  const chargeMove = Math.min(maxChargeDistance, requiredToContact);
  const factor = chargeMove / len;
  const to = separateOverlaps({ x: charger.pos.x + dx * factor, y: charger.pos.y + dy * factor });
  const movedDistance = distance(charger.pos, to);
  const movedCharger = withUnitPosition(charger, to);
  const finalGap = minModelEdgeDistance(movedCharger, target);
  // TODO: rule_id=M4_ENGAGEMENT_TOLERANCE source_reference=BRB v5 assumption=unit-level engagement allows up to 1\" gap in early prototype expected_future_behavior=base contact and 2\" engagement zones at per-model fidelity.
  const success = finalGap <= 1;
  return { to, movedDistance, success };
}

export function meleeAttackCount(unit: UnitState): number {
  const models = activeModels(unit);
  return models.reduce((total, model) => total + meleeAttackCountForModel(unit, model, unit.status.hasCharged), 0);
}

export function meleeStrength(unit: UnitState): number {
  // TODO: rule_id=M5_MELEE_WEAPON_OVERRIDES source_reference=BRB v5 assumption=use unit profile strength as baseline melee strength expected_future_behavior=resolve per-model weapon effects (power fist/klaw and other overrides).
  return unit.strength;
}

export function modelBallisticSkill(unit: UnitState, model: ModelState): number {
  return model.ballisticSkill ?? unit.ballisticSkill;
}

export function modelWeaponSkill(unit: UnitState, model: ModelState): number {
  return model.weaponSkill ?? unit.weaponSkill;
}

export function modelStrength(unit: UnitState, model: ModelState): number {
  return model.strength ?? unit.strength;
}

export function modelInitiative(unit: UnitState, model: ModelState): number {
  return model.initiative ?? unit.initiative;
}

export function meleeInitiativeForModel(unit: UnitState, model: ModelState): number {
  const baseInit = modelInitiative(unit, model);
  if (model.meleeWeapon?.strikesAtInitiative1) {
    return 1;
  }
  return baseInit;
}

export function meleeStrengthForModel(unit: UnitState, model: ModelState): number {
  const base = modelStrength(unit, model);
  const multiplier = model.meleeWeapon?.strengthMultiplier ?? 1;
  const bonus = model.meleeWeapon?.strengthBonus ?? 0;
  const resolved = Math.max(1, Math.floor(base * multiplier + bonus));
  if (unit.vehicleState?.isWalker && model.meleeWeapon?.id === "mw_dread_ccw") {
    return Math.min(10, resolved);
  }
  return resolved;
}

export function meleeApForModel(model: ModelState): number | null {
  if (model.meleeWeapon?.ap === undefined) {
    return null;
  }
  return model.meleeWeapon.ap;
}

export function meleeAttackCountForModel(unit: UnitState, model: ModelState, hasChargeBonus: boolean): number {
  const baseAttacks = model.attacks ?? unit.attacksPerModel;
  const weapon = modelRangedWeapon(unit, model);
  const meleeWeaponCount = (model.meleeWeapon ? 1 : 0) + (weapon.isPistol ? 1 : 0);
  const dualWeaponBonus = meleeWeaponCount >= 2 ? 1 : 0;
  let attacks = baseAttacks + dualWeaponBonus + (hasChargeBonus ? 1 : 0);
  if (unit.vehicleState?.isWalker) {
    const closeCombatWeaponIds = unit.vehicleState.weapons.filter((weaponId) => weaponId.startsWith("mw_"));
    const walkerBonusAttacks = Math.max(0, closeCombatWeaponIds.length - 1);
    attacks += walkerBonusAttacks;
    if (unit.vehicleState.stunned || unit.vehicleState.immobilized) {
      attacks = Math.max(1, attacks - 1);
    }
  }
  return attacks;
}

export function modelRangedWeapon(unit: UnitState, model: ModelState): UnitState["weapon"] {
  let baseWeapon = model.rangedWeapon ?? unit.weapon;
  if (
    unit.unitDefId === "sm_tactical_squad_aobr" &&
    (baseWeapon.id === "w_missile_launcher_frag" || baseWeapon.id === "w_missile_launcher_krak")
  ) {
    baseWeapon = missileLauncherProfile(unit.selectedWeaponProfiles["w_missile_launcher"] ?? "frag");
  }
  if (unit.shootingMode !== "sidearm") {
    return baseWeapon;
  }
  if (unit.unitDefId !== "sm_tactical_squad_aobr") {
    return baseWeapon;
  }
  if (baseWeapon.id !== "w_boltgun" || baseWeapon.type !== "rapid_fire") {
    return baseWeapon;
  }
  return {
    id: "w_bolt_pistol",
    range: 12,
    strength: 4,
    ap: 5,
    isPistol: true,
    type: "assault",
    shots: 1
  };
}

function tacticalFallbackWeaponForMode(mode: UnitState["shootingMode"]): UnitState["weapon"] {
  if (mode === "sidearm") {
    return {
      id: "w_bolt_pistol",
      range: 12,
      strength: 4,
      ap: 5,
      isPistol: true,
      type: "assault",
      shots: 1
    };
  }
  return {
    id: "w_boltgun",
    range: 24,
    strength: 4,
    ap: 5,
    type: "rapid_fire",
    shots: 1
  };
}

export function shootingWeaponForModel(attacker: UnitState, model: ModelState, distanceInches: number): UnitState["weapon"] {
  const weapon = modelRangedWeapon(attacker, model);
  if (attacker.unitDefId !== "sm_tactical_squad_aobr") {
    return weapon;
  }

  const modelWeaponId = model.rangedWeapon?.id;
  if (!modelWeaponId) {
    return weapon;
  }

  if (modelWeaponId === "w_flamer") {
    if (distanceInches <= weapon.range) {
      return weapon;
    }
    return tacticalFallbackWeaponForMode(attacker.shootingMode);
  }

  if (modelWeaponId === "w_missile_launcher_frag" || modelWeaponId === "w_missile_launcher_krak") {
    if (!attacker.status.hasMoved && attacker.shootingMode !== "sidearm") {
      return weapon;
    }
    return tacticalFallbackWeaponForMode(attacker.shootingMode);
  }

  return weapon;
}

export function shootingWeaponsForModel(attacker: UnitState, model: ModelState, distanceInches: number): UnitState["weapon"][] {
  if (!attacker.vehicleState) {
    return [shootingWeaponForModel(attacker, model, distanceInches)];
  }

  const weapons = new Map<string, UnitState["weapon"]>();
  const addWeapon = (weapon: UnitState["weapon"] | undefined): void => {
    if (!weapon) {
      return;
    }
    if (!weapons.has(weapon.id)) {
      weapons.set(weapon.id, weapon);
    }
  };

  addWeapon(attacker.weapon);
  for (const attackerModel of activeModels(attacker)) {
    addWeapon(attackerModel.rangedWeapon);
  }
  if (weapons.size === 0) {
    addWeapon(shootingWeaponForModel(attacker, model, distanceInches));
  }
  return Array.from(weapons.values());
}

function pointToSegmentDistance(point: { x: number; y: number }, from: { x: number; y: number }, to: { x: number; y: number }): number {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return distance(point, from);
  }
  const t = Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lenSq));
  const proj = { x: from.x + t * dx, y: from.y + t * dy };
  return distance(point, proj);
}

export function flameTemplateResolution(
  attackerPos: { x: number; y: number },
  target: UnitState,
  rangeInches: number,
  templateRadiusInches: number
): { center: { x: number; y: number }; endpoint: { x: number; y: number }; hits: number } {
  const models = activeModels(target).slice().sort((a, b) => a.id.localeCompare(b.id));
  const candidates = models.length > 0 ? models.map((model) => moveToward(attackerPos, model.pos, rangeInches)) : [moveToward(attackerPos, target.pos, rangeInches)];

  let bestEndpoint = candidates[0] ?? moveToward(attackerPos, target.pos, rangeInches);
  let bestHits = -1;
  // TODO: rule_id=M5_TEMPLATE_GEOMETRY_SIMPLIFICATION source_reference=BRB v5 assumption=flamer template is approximated as a fixed-width segment and candidate endpoints targeting enemy models expected_future_behavior=full teardrop placement and exact contact checks.
  for (const candidate of candidates) {
    const hits = models.filter(
      (model) => pointToSegmentDistance(model.pos, attackerPos, candidate) <= templateRadiusInches + modelBaseRadius(model)
    ).length;
    if (hits > bestHits) {
      bestHits = hits;
      bestEndpoint = candidate;
    }
  }

  return {
    center: { x: (attackerPos.x + bestEndpoint.x) * 0.5, y: (attackerPos.y + bestEndpoint.y) * 0.5 },
    endpoint: bestEndpoint,
    hits: Math.max(0, bestHits)
  };
}

function clampToBoard(state: GameState, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(state.board.width, point.x)),
    y: Math.max(0, Math.min(state.board.height, point.y))
  };
}

export function blastScatterCenter(
  state: GameState,
  targetPoint: { x: number; y: number },
  ballisticSkill: number,
  rng: RulesRng,
  scatters: boolean
): {
  center: { x: number; y: number };
  scatterDistance: number;
  scatterRolls?: [number, number];
} {
  if (!scatters) {
    return { center: { ...targetPoint }, scatterDistance: 0 };
  }
  const scatter = roll2D6(rng);
  // TODO: rule_id=M5_BLAST_SCATTER_SIMPLIFICATION source_reference=BRB v5 assumption=blast scatter uses 2D6-BS and six-direction heading in early implementation expected_future_behavior=use scatter die + exact blast placement.
  const scatterDistance = Math.max(0, scatter.total - ballisticSkill);
  if (scatterDistance <= 0) {
    return { center: { ...targetPoint }, scatterDistance, scatterRolls: scatter.rolls };
  }
  const direction = rng.nextU32() % 6;
  const angle = (Math.PI / 3) * direction;
  const center = clampToBoard(state, {
    x: targetPoint.x + Math.cos(angle) * scatterDistance,
    y: targetPoint.y + Math.sin(angle) * scatterDistance
  });
  return { center, scatterDistance, scatterRolls: scatter.rolls };
}

export function blastTemplateHitCount(target: UnitState, center: { x: number; y: number }, radiusInches: number): number {
  return activeModels(target).filter((model) => distance(model.pos, center) <= radiusInches + modelBaseRadius(model)).length;
}

export function bestBlastTemplatePoint(target: UnitState, radiusInches: number): { x: number; y: number } {
  const models = activeModels(target);
  if (models.length === 0) {
    return { ...target.pos };
  }

  const candidates: Array<{ x: number; y: number }> = [];
  for (const model of models) {
    candidates.push({ ...model.pos });
  }
  for (let i = 0; i < models.length; i += 1) {
    const a = models[i];
    if (!a) {
      continue;
    }
    for (let j = i + 1; j < models.length; j += 1) {
      const b = models[j];
      if (!b) {
        continue;
      }
      candidates.push({
        x: (a.pos.x + b.pos.x) * 0.5,
        y: (a.pos.y + b.pos.y) * 0.5
      });
    }
  }

  let bestPoint = candidates[0] ?? { ...target.pos };
  let bestHits = -1;
  let bestDistanceToCenter = Number.POSITIVE_INFINITY;
  for (const point of candidates) {
    const hits = blastTemplateHitCount(target, point, radiusInches);
    const distToCenter = distance(target.pos, point);
    if (hits > bestHits || (hits === bestHits && distToCenter < bestDistanceToCenter)) {
      bestHits = hits;
      bestDistanceToCenter = distToCenter;
      bestPoint = point;
    }
  }
  return bestPoint;
}

export function unitLeadershipValue(unit: UnitState): number {
  return activeModels(unit).reduce((best, model) => Math.max(best, model.leadership ?? unit.leadership), unit.leadership);
}

export function woundThreshold(strength: number, toughness: number): number {
  if (strength >= toughness * 2) {
    return 2;
  }
  if (strength > toughness) {
    return 3;
  }
  if (strength === toughness) {
    return 4;
  }
  if (strength * 2 <= toughness) {
    return 6;
  }
  return 5;
}

export function toHitThreshold(ballisticSkill: number): number {
  return Math.min(6, Math.max(2, 7 - ballisticSkill));
}

export function rollD6(rng: RulesRng, count: number): number[] {
  const rolls: number[] = [];
  for (let i = 0; i < count; i += 1) {
    rolls.push((rng.nextU32() % 6) + 1);
  }
  return rolls;
}

export function rectContainsPoint(rect: { x: number; y: number; w: number; h: number }, point: { x: number; y: number }): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h;
}

export function cross(a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

export function segmentsIntersect(
  a1: { x: number; y: number },
  a2: { x: number; y: number },
  b1: { x: number; y: number },
  b2: { x: number; y: number }
): boolean {
  const d1 = cross(a1, a2, b1);
  const d2 = cross(a1, a2, b2);
  const d3 = cross(b1, b2, a1);
  const d4 = cross(b1, b2, a2);

  return d1 * d2 < 0 && d3 * d4 < 0;
}

export function lineIntersectsRect(a: { x: number; y: number }, b: { x: number; y: number }, rect: { x: number; y: number; w: number; h: number }): boolean {
  if (rectContainsPoint(rect, a) || rectContainsPoint(rect, b)) {
    return true;
  }

  const p1 = { x: rect.x, y: rect.y };
  const p2 = { x: rect.x + rect.w, y: rect.y };
  const p3 = { x: rect.x + rect.w, y: rect.y + rect.h };
  const p4 = { x: rect.x, y: rect.y + rect.h };

  return (
    segmentsIntersect(a, b, p1, p2) ||
    segmentsIntersect(a, b, p2, p3) ||
    segmentsIntersect(a, b, p3, p4) ||
    segmentsIntersect(a, b, p4, p1)
  );
}

export function hasLineOfSight(state: GameState, attacker: UnitState, target: UnitState): boolean {
  for (const feature of state.board.features) {
    if (feature.kind !== "blocking") {
      continue;
    }

    if (lineIntersectsRect(attacker.pos, target.pos, feature.rect)) {
      // TODO: rule_id=M2_LOS_BLOCKING_SIMPLIFICATION source_reference=BRB v5 assumption=any line intersection with blocking terrain blocks LoS expected_future_behavior=use model-eye LoS and partial visibility checks.
      return false;
    }
  }

  return true;
}

export function targetCoverSave(state: GameState, target: UnitState): 4 | 5 | 6 | null {
  for (const feature of state.board.features) {
    if ((feature.kind === "cover" || feature.kind === "difficult") && rectContainsPoint(feature.rect, target.pos)) {
      return feature.coverValue ?? 5;
    }
  }

  return null;
}

export function shotCountForAttack(attacker: UnitState, distanceInches: number): number {
  if (attacker.weapon.type === "rapid_fire") {
    if (distanceInches <= 12) {
      return 2;
    }
    return attacker.vehicleState ? 1 : attacker.status.hasMoved ? 0 : 1;
  }

  if (attacker.weapon.type === "assault") {
    return attacker.weapon.shots;
  }

  if (attacker.weapon.type === "heavy") {
    if (attacker.vehicleState) {
      return attacker.weapon.shots;
    }
    return attacker.status.hasMoved ? 0 : attacker.weapon.shots;
  }

  return attacker.weapon.shots;
}

export function shotCountForWeapon(
  weapon: UnitState["weapon"],
  hasMoved: boolean,
  distanceInches: number,
  vehicleState?: UnitState["vehicleState"]
): number {
  if (weapon.type === "rapid_fire") {
    if (distanceInches <= 12) {
      return 2;
    }
    return vehicleState ? 1 : hasMoved ? 0 : 1;
  }
  if (weapon.type === "assault") {
    return weapon.shots;
  }
  if (weapon.type === "heavy") {
    if (vehicleState) {
      return weapon.shots;
    }
    return hasMoved ? 0 : weapon.shots;
  }
  return weapon.shots;
}

export function shotCountForModel(attacker: UnitState, model: ModelState, distanceInches: number): number {
  let shots = 0;
  for (const weapon of shootingWeaponsForModel(attacker, model, distanceInches)) {
    if (distanceInches > weapon.range) {
      continue;
    }
    shots += shotCountForWeapon(weapon, attacker.status.hasMoved, distanceInches, attacker.vehicleState);
  }
  return shots;
}

export function shotCountForAttackModels(attacker: UnitState, distanceInches: number): number {
  return activeModels(attacker).reduce((total, model) => total + shotCountForModel(attacker, model, distanceInches), 0);
}

export function shotCountForAttackModelsVsTarget(attacker: UnitState, target: UnitState): number {
  return activeModels(attacker).reduce((total, model) => total + shotCountForModel(attacker, model, modelEdgeDistanceToUnit(model, target)), 0);
}

export function maxRangeForAttack(attacker: UnitState): number {
  let maxRange = attacker.weapon.range;
  for (const model of activeModels(attacker)) {
    maxRange = Math.max(maxRange, modelRangedWeapon(attacker, model).range);
  }
  return maxRange;
}

export function createUnitModels(
  unitId: string,
  center: { x: number; y: number },
  count: number,
  woundsPerModel: number,
  modelName = "Model",
  baseRadius = MODEL_BASE_RADIUS_INCHES
): ModelState[] {
  if (count <= 0) {
    return [];
  }
  const cols = Math.ceil(Math.sqrt(count));
  const spacing = baseRadius * 2 + 0.2;
  const startX = center.x - ((cols - 1) * spacing) / 2;
  const rows = Math.ceil(count / cols);
  const startY = center.y - ((rows - 1) * spacing) / 2;
  const models: ModelState[] = [];
  for (let i = 0; i < count; i += 1) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    models.push({
      id: `${unitId}-m${i + 1}`,
      name: `${modelName} ${i + 1}`,
      role: "trooper",
      baseRadius,
      pos: {
        x: startX + col * spacing,
        y: startY + row * spacing
      },
      woundsRemaining: woundsPerModel
    });
  }
  return models;
}

export interface IncomingWound {
  instantDeath?: boolean;
}

export function allocateModelCasualties(
  unit: UnitState,
  woundInput: number | IncomingWound[],
  source: { x: number; y: number }
): { updatedUnit: UnitState; removedModelIds: string[]; instantDeathModelIds: string[] } {
  const currentModels = activeModels(unit);
  const incomingWounds: IncomingWound[] =
    typeof woundInput === "number"
      ? Array.from({ length: Math.max(0, Math.floor(woundInput)) }, () => ({}))
      : woundInput;
  if (incomingWounds.length <= 0 || currentModels.length === 0) {
    return { updatedUnit: unit, removedModelIds: [], instantDeathModelIds: [] };
  }

  const isCoherentModelSet = (models: ModelState[]): boolean => {
    if (models.length <= 1) {
      return true;
    }

    for (const model of models) {
      let hasLink = false;
      for (const other of models) {
        if (other.id === model.id) {
          continue;
        }
        if (distance(model.pos, other.pos) <= MODEL_COHERENCY_LINK_INCHES + 1e-6) {
          hasLink = true;
          break;
        }
      }
      if (!hasLink) {
        return false;
      }
    }
    return true;
  };

  const rankCandidates = (models: ModelState[]): Array<{ index: number; model: ModelState }> => {
    return models
      .map((model, index) => ({ index, model }))
      .sort((a, b) => {
        const da = distance(a.model.pos, source);
        const db = distance(b.model.pos, source);
        if (Math.abs(da - db) > 1e-9) {
          return da - db;
        }
        return a.model.id.localeCompare(b.model.id);
      });
  };

  let pendingWoundIndex = 0;
  const removedModelIds: string[] = [];
  const instantDeathModelIds: string[] = [];
  let workingModels = currentModels.map((model) => ({ ...model }));

  while (pendingWoundIndex < incomingWounds.length && workingModels.length > 0) {
    const incoming = incomingWounds[pendingWoundIndex] ?? {};
    const ranked = rankCandidates(workingModels);
    let chosen = ranked.find((candidate) => {
      if (candidate.model.woundsRemaining > 1) {
        return true;
      }
      const survivors = workingModels.filter((_, index) => index !== candidate.index);
      return isCoherentModelSet(survivors);
    });
    if (!chosen) {
      chosen = ranked[0];
    }
    if (!chosen) {
      break;
    }

    const chosenModel = workingModels[chosen.index];
    if (!chosenModel) {
      break;
    }

    if (incoming.instantDeath) {
      chosenModel.woundsRemaining = 0;
      instantDeathModelIds.push(chosenModel.id);
    } else {
      chosenModel.woundsRemaining -= 1;
    }
    pendingWoundIndex += 1;
    if (chosenModel.woundsRemaining <= 0) {
      removedModelIds.push(chosenModel.id);
      workingModels = workingModels.filter((model) => model.id !== chosenModel.id);
    }
  }

  const removed = new Set(removedModelIds);
  const survivors = currentModels
    .map((model) => {
      const updated = workingModels.find((candidate) => candidate.id === model.id);
      if (!updated) {
        return null;
      }
      return {
        ...model,
        woundsRemaining: updated.woundsRemaining
      };
    })
    .filter((model): model is ModelState => model !== null && !removed.has(model.id));
  return {
    updatedUnit: {
      ...unit,
      models: survivors,
      modelsRemaining: survivors.length
    },
    removedModelIds,
    instantDeathModelIds
  };
}

export function coherencyComponents(unit: UnitState, maxLinkDistance: number): number {
  const nodes = activeModels(unit);
  if (nodes.length <= 1) {
    return nodes.length === 0 ? 0 : 1;
  }

  const visited = new Set<string>();
  let components = 0;
  for (const node of nodes) {
    if (visited.has(node.id)) {
      continue;
    }
    components += 1;
    const queue = [node];
    visited.add(node.id);
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) {
        continue;
      }
      for (const next of nodes) {
        if (visited.has(next.id)) {
          continue;
        }
        if (distance(current.pos, next.pos) <= maxLinkDistance) {
          visited.add(next.id);
          queue.push(next);
        }
      }
    }
  }
  return components;
}

export function normalizeEngagementState(state: GameState): void {
  const units = state.units;

  for (const unit of Object.values(units)) {
    if (unit.modelsRemaining <= 0) {
      unit.engagedWith = [];
      unit.status.locked = false;
      continue;
    }
    const valid = unit.engagedWith.filter((otherId) => {
      const other = units[otherId];
      return Boolean(other && other.modelsRemaining > 0 && other.ownerId !== unit.ownerId);
    });
    unit.engagedWith = Array.from(new Set(valid)).sort();
  }

  for (const unit of Object.values(units)) {
    if (unit.modelsRemaining <= 0) {
      continue;
    }
    for (const otherId of unit.engagedWith) {
      const other = units[otherId];
      if (!other || other.modelsRemaining <= 0 || other.ownerId === unit.ownerId) {
        continue;
      }
      if (!other.engagedWith.includes(unit.id)) {
        other.engagedWith = [...other.engagedWith, unit.id].sort();
      }
    }
  }

  for (const unit of Object.values(units)) {
    if (unit.modelsRemaining <= 0) {
      unit.engagedWith = [];
      unit.status.locked = false;
      continue;
    }
    const valid = unit.engagedWith.filter((otherId) => {
      const other = units[otherId];
      return Boolean(other && other.modelsRemaining > 0 && other.ownerId !== unit.ownerId);
    });
    unit.engagedWith = Array.from(new Set(valid)).sort();
    unit.status.locked = unit.engagedWith.length > 0;
  }
}

