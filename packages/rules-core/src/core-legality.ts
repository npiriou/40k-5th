import { distance } from "@aobr/shared";
import type { Action, ActionLegalResult, GameState } from "./types";
import {
  MAX_CHARGE_DISTANCE_INCHES,
  MOVE_DISTANCE_CAP_INCHES,
  activeModels,
  chargeTargetGroupUnit,
  contactDistance,
  maxRangeForAttack,
  minModelEdgeDistance,
  hasLineOfSight,
  isFinitePoint,
  normalizeActionForJoinedIndependentCharacters,
  resolveJoinedHostUnitId,
  shotCountForAttackModelsVsTarget,
  withUnitPosition
} from "./core-helpers";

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

function modelAllocationKey(unitId: string, modelId: string): string {
  return `${unitId}::${modelId}`;
}

function validateNoOverlapAndEnemyGap(
  state: GameState,
  movedUnitId: string,
  movedTo: { x: number; y: number },
  enforceEnemyOneInchGap: boolean
): ActionLegalResult {
  const unit = state.units[movedUnitId];
  if (!unit) {
    return { ok: false, reason: "Unit does not exist." };
  }
  const moved = withUnitPosition(unit, movedTo);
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

export function isActionLegal(state: GameState, action: Action): ActionLegalResult {
  action = normalizeActionForJoinedIndependentCharacters(state, action);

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
      const overlapAndGapCheck = validateNoOverlapAndEnemyGap(state, action.unitId, clampedTo, true);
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
    const overlapAndGapCheck = validateNoOverlapAndEnemyGap(state, action.unitId, clampedTo, true);
    if (!overlapAndGapCheck.ok) {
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
  if (actor.vehicleState?.isWalker && actor.status.hasShot) {
    const shotTargetId = actor.status.shotTargetUnitId;
    if (shotTargetId) {
      const normalizedShotTargetId = resolveChargeTargetUnitId(state, shotTargetId);
      if (normalizedShotTargetId !== targetGroup.id) {
        return { ok: false, reason: "Walkers may only assault the unit they shot this turn." };
      }
    }
  }
  const needed = contactDistance(actor, targetGroup);
  if (needed > MAX_CHARGE_DISTANCE_INCHES) {
    return { ok: false, reason: `Target is beyond ${MAX_CHARGE_DISTANCE_INCHES}" charge range.` };
  }

  return { ok: true };
}

export function enumerateLegalActions(state: GameState): Action[] {
  const actions: Action[] = [{ type: "EndPhase" }];
  if (state.selectedUnitId !== null) {
    actions.push({ type: "ClearSelection" });
  }
  for (const unitId of Object.keys(state.units)) {
    actions.push({ type: "SelectUnit", unitId });
  }
  return actions;
}

