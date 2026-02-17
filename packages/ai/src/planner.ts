import { isActionLegal, type Action, type GameState, type UnitState } from "@aobr/rules-core";

const FULL_MOVE_INCHES = 5.99999;
const CONSOLIDATION_ANGLE_OFFSETS_DEGREES = [0, 18, -18, 36, -36];
const MOVEMENT_ANGLE_OFFSETS_DEGREES = [0, 20, -20, 40, -40];
const MOVEMENT_STEP_FACTORS = [1, 0.8, 0.6, 0.4, 0.2];
const CONSOLIDATION_STEP_FACTORS = [1, 0.8, 0.6, 0.4, 0.2, 0];

function assaultSubphase(state: GameState): "charge" | "defender_reaction" | "fight" {
  if (state.phase !== "assault") {
    return "charge";
  }
  return state.assaultSubphase ?? "fight";
}

export interface AiDecision {
  action: Action;
  reason: string;
}

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function clampToBoard(state: GameState, point: { x: number; y: number }): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(state.board.width, point.x)),
    y: Math.max(0, Math.min(state.board.height, point.y))
  };
}

function pointToward(from: { x: number; y: number }, to: { x: number; y: number }, step: number): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const d = Math.hypot(dx, dy);
  if (d <= 1e-6 || step <= 0) {
    return { ...from };
  }
  const factor = Math.min(1, step / d);
  return { x: from.x + dx * factor, y: from.y + dy * factor };
}

function pointTowardWithOffset(
  from: { x: number; y: number },
  to: { x: number; y: number },
  step: number,
  angleOffsetDegrees: number
): { x: number; y: number } {
  const baseAngle = Math.atan2(to.y - from.y, to.x - from.x);
  const angle = baseAngle + (angleOffsetDegrees * Math.PI) / 180;
  return {
    x: from.x + Math.cos(angle) * step,
    y: from.y + Math.sin(angle) * step
  };
}

function livingUnits(state: GameState): UnitState[] {
  return Object.values(state.units)
    .filter((unit) => unit.modelsRemaining > 0)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function livingFriendlyUnits(state: GameState, playerId: string): UnitState[] {
  return livingUnits(state).filter((unit) => unit.ownerId === playerId);
}

function livingEnemyUnits(state: GameState, playerId: string): UnitState[] {
  return livingUnits(state).filter((unit) => unit.ownerId !== playerId);
}

function resolveJoinedHostUnitId(state: GameState, requestedUnitId: string): string {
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

function nearestEnemy(state: GameState, unit: UnitState): UnitState | null {
  let best: UnitState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const enemy of livingEnemyUnits(state, unit.ownerId)) {
    const d = distance(unit.pos, enemy.pos);
    if (d < bestDistance - 1e-6 || (Math.abs(d - bestDistance) <= 1e-6 && (best === null || enemy.id.localeCompare(best.id) < 0))) {
      best = enemy;
      bestDistance = d;
    }
  }
  return best;
}

function eligibleIndependentCharacterHost(unit: UnitState, ownerId: string): boolean {
  return (
    unit.ownerId === ownerId &&
    unit.modelsRemaining > 1 &&
    !unit.isIndependentCharacter &&
    !unit.vehicleState &&
    !unit.status.fallingBack &&
    !unit.status.locked
  );
}

function nearestIndependentCharacterHost(state: GameState, ic: UnitState): UnitState | null {
  let best: UnitState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of livingFriendlyUnits(state, ic.ownerId)) {
    if (!eligibleIndependentCharacterHost(candidate, ic.ownerId) || candidate.id === ic.id) {
      continue;
    }
    const d = distance(ic.pos, candidate.pos);
    if (d < bestDistance - 1e-6 || (Math.abs(d - bestDistance) <= 1e-6 && (best === null || candidate.id.localeCompare(best.id) < 0))) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function legalAction(state: GameState, action: Action): Action | null {
  return isActionLegal(state, action).ok ? action : null;
}

function chooseIndependentCharacterApproachAction(state: GameState, playerId: string): AiDecision | null {
  for (const unit of livingFriendlyUnits(state, playerId)) {
    if (!unit.isIndependentCharacter || unit.joinedToUnitId || unit.status.hasMoved || unit.status.fallingBack || unit.status.locked) {
      continue;
    }
    const host = nearestIndependentCharacterHost(state, unit);
    if (!host) {
      continue;
    }

    for (const factor of MOVEMENT_STEP_FACTORS) {
      const step = FULL_MOVE_INCHES * factor;
      for (const offset of MOVEMENT_ANGLE_OFFSETS_DEGREES) {
        const to = clampToBoard(state, pointTowardWithOffset(unit.pos, host.pos, step, offset));
        const action = legalAction(state, { type: "MoveUnit", unitId: unit.id, to });
        if (action) {
          return { action, reason: `${unit.name} moves toward ${host.name} to join.` };
        }
      }
    }
  }
  return null;
}

function chooseMovementAction(state: GameState, playerId: string): AiDecision | null {
  for (const unit of livingFriendlyUnits(state, playerId)) {
    if (unit.status.hasMoved || unit.status.fallingBack || unit.status.locked) {
      continue;
    }
    const enemy = nearestEnemy(state, unit);
    if (!enemy) {
      continue;
    }
    for (const factor of MOVEMENT_STEP_FACTORS) {
      const step = FULL_MOVE_INCHES * factor;
      for (const offset of MOVEMENT_ANGLE_OFFSETS_DEGREES) {
        const to = clampToBoard(state, pointTowardWithOffset(unit.pos, enemy.pos, step, offset));
        const action = legalAction(state, { type: "MoveUnit", unitId: unit.id, to });
        if (action) {
          return { action, reason: `Advance ${unit.name} toward ${enemy.name}.` };
        }
      }
    }
  }
  return null;
}

function chooseIndependentCharacterJoinAction(state: GameState, playerId: string): AiDecision | null {
  let best: ScoredAction | null = null;
  const friendlies = livingFriendlyUnits(state, playerId);
  const possibleHosts = friendlies.filter((unit) => !unit.isIndependentCharacter);
  for (const ic of friendlies) {
    if (!ic.isIndependentCharacter || ic.joinedToUnitId) {
      continue;
    }
    for (const host of possibleHosts) {
      if (host.id === ic.id) {
        continue;
      }
      const action: Action = { type: "JoinIndependentCharacter", icUnitId: ic.id, unitId: host.id };
      if (!isActionLegal(state, action).ok) {
        continue;
      }
      const d = distance(ic.pos, host.pos);
      const score = 100 - d;
      const candidate: ScoredAction = {
        action,
        score,
        reason: `${ic.name} joins ${host.name}.`
      };
      if (
        best === null ||
        candidate.score > best.score + 1e-6 ||
        (Math.abs(candidate.score - best.score) <= 1e-6 && JSON.stringify(candidate.action).localeCompare(JSON.stringify(best.action)) < 0)
      ) {
        best = candidate;
      }
    }
  }

  return best ? { action: best.action, reason: best.reason } : null;
}

function chooseAdvanceResolveAction(state: GameState, unit: UnitState, maxDistance: number): AiDecision | null {
  const enemy = nearestEnemy(state, unit);
  if (!enemy) {
    const hold: Action = { type: "ResolveAdvance", unitId: unit.id, to: { ...unit.pos } };
    if (isActionLegal(state, hold).ok) {
      return { action: hold, reason: `${unit.name} completes advance in place.` };
    }
    return null;
  }

  for (const factor of MOVEMENT_STEP_FACTORS) {
    const step = maxDistance * factor;
    for (const offset of MOVEMENT_ANGLE_OFFSETS_DEGREES) {
      const to = clampToBoard(state, pointTowardWithOffset(unit.pos, enemy.pos, step, offset));
      const action = legalAction(state, { type: "ResolveAdvance", unitId: unit.id, to });
      if (action) {
        return { action, reason: `${unit.name} advances toward ${enemy.name}.` };
      }
    }
  }
  return null;
}

interface ScoredAction {
  action: Action;
  score: number;
  reason: string;
}

function chooseShootingDeclareAction(state: GameState, playerId: string): AiDecision | null {
  let best: ScoredAction | null = null;
  const enemies = livingEnemyUnits(state, playerId);
  for (const attacker of livingFriendlyUnits(state, playerId)) {
    for (const target of enemies) {
      const action: Action = { type: "DeclareShooting", attackerId: attacker.id, targetId: target.id };
      if (!isActionLegal(state, action).ok) {
        continue;
      }
      const d = distance(attacker.pos, target.pos);
      const score = target.modelsRemaining * 100 - d;
      const candidate: ScoredAction = {
        action,
        score,
        reason: `${attacker.name} fires on ${target.name}.`
      };
      if (
        best === null ||
        candidate.score > best.score + 1e-6 ||
        (Math.abs(candidate.score - best.score) <= 1e-6 && JSON.stringify(candidate.action).localeCompare(JSON.stringify(best.action)) < 0)
      ) {
        best = candidate;
      }
    }
  }
  return best ? { action: best.action, reason: best.reason } : null;
}

function chooseAssaultDeclareAction(state: GameState, playerId: string): AiDecision | null {
  let best: ScoredAction | null = null;
  const enemies = livingEnemyUnits(state, playerId);
  const enemyTargets = Array.from(
    new Map(
      enemies.map((unit) => {
        const canonicalId = resolveJoinedHostUnitId(state, unit.id);
        const canonicalUnit = state.units[canonicalId] ?? unit;
        return [canonicalId, canonicalUnit] as const;
      })
    ).values()
  );
  for (const charger of livingFriendlyUnits(state, playerId)) {
    for (const target of enemyTargets) {
      const action: Action = { type: "DeclareCharge", chargerId: charger.id, targetId: target.id };
      if (!isActionLegal(state, action).ok) {
        continue;
      }
      const d = distance(charger.pos, target.pos);
      const score = 100 - d;
      const candidate: ScoredAction = {
        action,
        score,
        reason: `${charger.name} charges ${target.name}.`
      };
      if (
        best === null ||
        candidate.score > best.score + 1e-6 ||
        (Math.abs(candidate.score - best.score) <= 1e-6 && JSON.stringify(candidate.action).localeCompare(JSON.stringify(best.action)) < 0)
      ) {
        best = candidate;
      }
    }
  }
  return best ? { action: best.action, reason: best.reason } : null;
}

function chooseConsolidationAction(state: GameState, unit: UnitState, maxDistance: number): AiDecision | null {
  const enemy = nearestEnemy(state, unit);
  if (!enemy) {
    const idle = legalAction(state, { type: "ConsolidateUnit", unitId: unit.id, to: { ...unit.pos } });
    return idle ? { action: idle, reason: `${unit.name} holds position after combat.` } : null;
  }
  for (const factor of CONSOLIDATION_STEP_FACTORS) {
    const step = maxDistance * factor;
    for (const offset of CONSOLIDATION_ANGLE_OFFSETS_DEGREES) {
      const rawTo = offset === 0 ? pointToward(unit.pos, enemy.pos, step) : pointTowardWithOffset(unit.pos, enemy.pos, step, offset);
      const to = clampToBoard(state, rawTo);
      const action = legalAction(state, { type: "ConsolidateUnit", unitId: unit.id, to });
      if (action) {
        return { action, reason: `${unit.name} consolidates toward ${enemy.name}.` };
      }
    }
  }
  return null;
}

function chooseEndPhase(state: GameState): AiDecision | null {
  const action: Action = { type: "EndPhase" };
  if (isActionLegal(state, action).ok) {
    return { action, reason: "No productive legal action remains; end phase." };
  }
  return null;
}

function chooseWoundAllocationAction(state: GameState, playerId: string): AiDecision | null {
  const pending = state.pendingWoundAllocation;
  if (!pending) {
    return null;
  }
  if (pending.controllerPlayerId !== playerId) {
    return null;
  }

  if (pending.allocationPool.length === 0) {
    return null;
  }

  const allocationIndex = pending.allocatedModelRefs.length;
  if (allocationIndex >= pending.pendingWounds.length) {
    return null;
  }
  const nextWound = pending.pendingWounds[allocationIndex] ?? { ap: 0, instantDeath: false };

  const eligibleAllocations = pending.allocationPool
    .filter((entry) => {
      const unit = state.units[entry.unitId];
      if (!unit || unit.ownerId !== playerId || unit.modelsRemaining <= 0) {
        return false;
      }
      const model = unit.models.find((candidate) => candidate.id === entry.modelId);
      if (!model) {
        return false;
      }
      const action: Action = { type: "AllocateWound", targetId: entry.unitId, modelId: entry.modelId };
      return isActionLegal(state, action).ok;
    })
    .sort((a, b) => {
      const unitA = state.units[a.unitId];
      const unitB = state.units[b.unitId];
      const modelA = unitA?.models.find((model) => model.id === a.modelId);
      const modelB = unitB?.models.find((model) => model.id === b.modelId);
      if (modelA && modelB && modelA.woundsRemaining !== modelB.woundsRemaining) {
        return nextWound.instantDeath
          ? modelA.woundsRemaining - modelB.woundsRemaining
          : modelB.woundsRemaining - modelA.woundsRemaining;
      }
      const keyA = `${a.unitId}::${a.modelId}`;
      const keyB = `${b.unitId}::${b.modelId}`;
      return keyA.localeCompare(keyB);
    });

  const chosen = eligibleAllocations[0];
  if (!chosen) {
    return null;
  }
  const action: Action = { type: "AllocateWound", targetId: chosen.unitId, modelId: chosen.modelId };
  if (!isActionLegal(state, action).ok) {
    return null;
  }
  return {
    action,
    reason: `Defender allocates wound ${allocationIndex + 1}/${pending.pendingWounds.length}.`
  };
}

/**
 * Chooses one legal action for a given AI-controlled player.
 * The policy is deterministic and uses only current public game state.
 */
export function chooseAiAction(state: GameState, playerId: string): AiDecision | null {
  if (state.pendingWoundAllocation) {
    return chooseWoundAllocationAction(state, playerId);
  }

  if (state.pendingConsolidation) {
    const consolidationUnit = state.units[state.pendingConsolidation.unitId];
    if (consolidationUnit && consolidationUnit.modelsRemaining > 0) {
      if (consolidationUnit.ownerId !== playerId) {
        return null;
      }
      const decision = chooseConsolidationAction(state, consolidationUnit, state.pendingConsolidation.maxDistance);
      if (decision) {
        return decision;
      }
    }
  }

  if (state.activePlayerId !== playerId) {
    return null;
  }

  if (state.phase === "movement") {
    return (
      chooseIndependentCharacterJoinAction(state, playerId) ??
      chooseIndependentCharacterApproachAction(state, playerId) ??
      chooseMovementAction(state, playerId) ??
      chooseEndPhase(state)
    );
  }

  if (state.phase === "shooting") {
    if (state.pendingAdvance) {
      const advancingUnit = state.units[state.pendingAdvance.unitId];
      if (advancingUnit?.ownerId === playerId) {
        const resolve = chooseAdvanceResolveAction(state, advancingUnit, state.pendingAdvance.maxDistance);
        if (resolve) {
          return resolve;
        }
      }
    }

    if (state.pendingShooting) {
      const pendingAttacker = state.units[state.pendingShooting.attackerId];
      if (pendingAttacker?.ownerId === playerId) {
        const resolve: Action = { type: "ResolveShooting", attackerId: state.pendingShooting.attackerId };
        if (isActionLegal(state, resolve).ok) {
          return { action: resolve, reason: `${pendingAttacker.name} resolves declared shooting.` };
        }
      }
    }
    return chooseShootingDeclareAction(state, playerId) ?? chooseEndPhase(state);
  }

  const assaultStep = assaultSubphase(state);
  if (assaultStep === "charge") {
    if (state.pendingCharge) {
      const pendingCharger = state.units[state.pendingCharge.chargerId];
      if (pendingCharger?.ownerId === playerId) {
        const resolve: Action = { type: "ResolveCharge", chargerId: state.pendingCharge.chargerId };
        if (isActionLegal(state, resolve).ok) {
          return { action: resolve, reason: `${pendingCharger.name} resolves charge move.` };
        }
      }
    }
    return chooseAssaultDeclareAction(state, playerId) ?? chooseEndPhase(state);
  }

  if (assaultStep === "defender_reaction") {
    return chooseEndPhase(state);
  }

  if (state.pendingMelee) {
    const pendingAttacker = state.units[state.pendingMelee.attackerId];
    if (pendingAttacker?.ownerId === playerId) {
      const resolve: Action = { type: "ResolveMelee", attackerId: state.pendingMelee.attackerId };
      if (isActionLegal(state, resolve).ok) {
        return { action: resolve, reason: `${pendingAttacker.name} resolves melee.` };
      }
    }
  }

  for (const unit of livingFriendlyUnits(state, playerId)) {
    if (!unit.status.locked || unit.status.hasFought) {
      continue;
    }
    const resolve: Action = { type: "ResolveMelee", attackerId: unit.id };
    if (isActionLegal(state, resolve).ok) {
      return { action: resolve, reason: `${unit.name} fights an engaged enemy.` };
    }
  }

  return chooseEndPhase(state);
}
