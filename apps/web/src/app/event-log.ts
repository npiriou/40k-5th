import type { Event, GameState } from "@aobr/rules-core";

export type ShootingRecap = {
  attackerId: string;
  targetId: string;
  shots: number;
  hits: number;
  wounds: number;
  savesMade: number;
  savesFailed: number;
  saveType: "armor" | "cover";
  saveThreshold: number;
  casualties: number;
};

export type AssaultRecap = {
  attackerId: string;
  defenderId: string;
  attackerAttacks: number;
  attackerHits: number;
  attackerWounds: number;
  attackerUnsaved: number;
  defenderAttacks: number;
  defenderHits: number;
  defenderWounds: number;
  defenderUnsaved: number;
  winnerId: string | null;
  loserId: string | null;
  margin: number;
  swept: boolean;
};

type Helpers = {
  factionLabel: (ownerId: string | null | undefined) => string;
  unitLabel: (unitId: string | null | undefined, state: GameState) => string;
};

export function formatEventLine(event: Event, nextState: GameState, helpers: Helpers): string {
  if (event.type === "UnitMoved") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} -> (${event.to.x.toFixed(1)}, ${event.to.y.toFixed(1)})`;
  }
  if (event.type === "AdvanceDeclared") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} rolled ${event.roll}"`;
  }
  if (event.type === "DistanceMeasured") {
    return `${event.type}: ${event.distance.toFixed(2)}"`;
  }
  if (event.type === "ActionRejected") {
    return `${event.type}: ${event.reason}`;
  }
  if (event.type === "SelectionCleared") {
    return "SelectionCleared";
  }
  if (event.type === "PhaseChanged") {
    return `${event.type}: ${event.fromPhase} -> ${event.toPhase} (T${event.turnNumber}, ${helpers.factionLabel(event.activePlayerId)})`;
  }
  if (event.type === "AssaultSubphaseChanged") {
    return `${event.type}: ${event.fromSubphase} -> ${event.toSubphase}`;
  }
  if (event.type === "UnitShootingModeSet") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} -> ${event.mode === "sidearm" ? "sidearm" : "default"}`;
  }
  if (event.type === "PileInMoved") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} -> ${helpers.unitLabel(event.towardUnitId, nextState)} (${event.movedDistance.toFixed(2)}")`;
  }
  if (event.type === "ShootingDeclared") {
    return `${event.type}: ${helpers.unitLabel(event.attackerId, nextState)} -> ${helpers.unitLabel(event.targetId, nextState)} (${event.distance.toFixed(2)}")`;
  }
  if (event.type === "TemplateResolved") {
    return `${event.type}: ${event.templateKind} ${event.hits} hit(s), scatter ${event.scatterDistance.toFixed(2)}"`;
  }
  if (event.type === "ToHitResolved") {
    return `${event.type}: ${event.hits}/${event.shots} @${event.threshold}+`;
  }
  if (event.type === "ToWoundResolved") {
    return `${event.type}: ${event.wounds}/${event.hits} @${event.threshold}+`;
  }
  if (event.type === "VehicleHitResolved") {
    return `${event.type}: ${event.glancingHits} glancing, ${event.penetratingHits} penetrating vs ${event.facing} AV${event.armorValue}`;
  }
  if (event.type === "VehicleDamageResolved") {
    const sign = event.modifier >= 0 ? `+${event.modifier}` : `${event.modifier}`;
    return `${event.type}: ${event.hitKind} roll ${event.roll}${sign} => ${event.modifiedRoll} (${event.result})`;
  }
  if (event.type === "VehicleWeaponDestroyed") {
    return `${event.type}: ${helpers.unitLabel(event.targetId, nextState)} lost ${event.weaponId}`;
  }
  if (event.type === "SavesResolved") {
    return `${event.type}: ${event.successes} saved, ${event.failed} failed (${event.saveType} ${event.threshold}+)`;
  }
  if (event.type === "CasualtiesApplied") {
    return `${event.type}: ${helpers.unitLabel(event.targetId, nextState)} -${event.removed} (${event.beforeModels} -> ${event.afterModels})`;
  }
  if (event.type === "DiceRolled") {
    return `${event.type}(${event.stage}): [${event.rolls.join(", ")}]`;
  }
  if (event.type === "MoraleTested") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} Ld${event.leadership} roll ${event.total} (${event.passed ? "pass" : "fail"})`;
  }
  if (event.type === "FallbackMoved") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} ${event.distance.toFixed(1)}" (${event.reason})`;
  }
  if (event.type === "RegroupTested") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} Ld${event.leadership} roll ${event.total} (${event.passed ? "pass" : "fail"})`;
  }
  if (event.type === "Regrouped") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)}`;
  }
  if (event.type === "ChargeDeclared") {
    return `${event.type}: ${helpers.unitLabel(event.chargerId, nextState)} -> ${helpers.unitLabel(event.targetId, nextState)}`;
  }
  if (event.type === "ChargeResolved") {
    return `${event.type}: ${helpers.unitLabel(event.chargerId, nextState)} ${event.success ? "success" : "failed"} (${event.movedDistance.toFixed(2)}")`;
  }
  if (event.type === "ConsolidationPending") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} up to ${event.maxDistance.toFixed(1)}"`;
  }
  if (event.type === "WoundAllocationPending") {
    return `${event.type}: ${event.source} ${helpers.factionLabel(event.controllerPlayerId)} allocates ${event.totalUnsavedWounds} wound(s) on ${helpers.unitLabel(event.targetId, nextState)} before saves (BRB v5).`;
  }
  if (event.type === "WoundAllocated") {
    return `${event.type}: ${helpers.unitLabel(event.targetUnitId, nextState)} model ${event.modelId} (${event.allocationIndex}/${event.totalAllocations})`;
  }
  if (event.type === "IndependentCharacterJoined") {
    return `${helpers.unitLabel(event.icUnitId, nextState)} joined ${helpers.unitLabel(event.unitId, nextState)}.`;
  }
  if (event.type === "IndependentCharacterLeft") {
    return `${helpers.unitLabel(event.icUnitId, nextState)} left ${helpers.unitLabel(event.unitId, nextState)}.`;
  }
  if (event.type === "MeleeInitiativeStepResolved") {
    return `${event.type}: I${event.initiative} ${helpers.unitLabel(event.attackerId, nextState)} dealt ${event.attackerUnsavedInflicted} to ${helpers.unitLabel(event.defenderId, nextState)}; ${helpers.unitLabel(event.defenderId, nextState)} dealt ${event.defenderUnsavedInflicted} to ${helpers.unitLabel(event.attackerId, nextState)}`;
  }
  if (event.type === "MeleeRoundResolved") {
    return `${event.type}: ${helpers.unitLabel(event.attackerId, nextState)} ${event.attackerUnsaved} / ${helpers.unitLabel(event.defenderId, nextState)} ${event.defenderUnsaved}`;
  }
  if (event.type === "CombatResolved") {
    return `${event.type}: winner ${helpers.unitLabel(event.winnerId, nextState)}, margin ${event.margin}`;
  }
  if (event.type === "SweepingAdvanceResolved") {
    return `${event.type}: ${helpers.unitLabel(event.winnerId, nextState)} ${event.loserDestroyed ? "destroyed" : "failed to catch"} ${helpers.unitLabel(event.loserId, nextState)}`;
  }
  if (event.type === "Consolidated") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} ${event.distance.toFixed(2)}"`;
  }
  if (event.type === "CoherencyChecked") {
    return `${event.type}: ${helpers.unitLabel(event.unitId, nextState)} ${event.coherent ? "ok" : "broken"} (${event.components} groups)`;
  }
  return event.type;
}

export function extractShootingRecap(events: Event[]): ShootingRecap | null {
  const toHit = events.find((event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved");
  const toWound = events.find((event): event is Extract<Event, { type: "ToWoundResolved" }> => event.type === "ToWoundResolved");
  const saves = events.find((event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved");
  const casualties = events.find((event): event is Extract<Event, { type: "CasualtiesApplied" }> => event.type === "CasualtiesApplied");

  if (!toHit || !toWound || !saves || !casualties) {
    return null;
  }
  return {
    attackerId: toHit.attackerId,
    targetId: toHit.targetId,
    shots: toHit.shots,
    hits: toHit.hits,
    wounds: toWound.wounds,
    savesMade: saves.successes,
    savesFailed: saves.failed,
    saveType: saves.saveType,
    saveThreshold: saves.threshold,
    casualties: casualties.removed
  };
}

export function extractAssaultRecap(events: Event[]): AssaultRecap | null {
  const meleeRound = events.find(
    (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
  );
  const combat = events.find((event): event is Extract<Event, { type: "CombatResolved" }> => event.type === "CombatResolved");
  const sweeping = events.find(
    (event): event is Extract<Event, { type: "SweepingAdvanceResolved" }> => event.type === "SweepingAdvanceResolved"
  );
  if (!meleeRound || !combat) {
    return null;
  }
  return {
    attackerId: meleeRound.attackerId,
    defenderId: meleeRound.defenderId,
    attackerAttacks: meleeRound.attackerAttacks,
    attackerHits: meleeRound.attackerHits,
    attackerWounds: meleeRound.attackerWounds,
    attackerUnsaved: meleeRound.attackerUnsaved,
    defenderAttacks: meleeRound.defenderAttacks,
    defenderHits: meleeRound.defenderHits,
    defenderWounds: meleeRound.defenderWounds,
    defenderUnsaved: meleeRound.defenderUnsaved,
    winnerId: combat.winnerId,
    loserId: combat.loserId,
    margin: combat.margin,
    swept: Boolean(sweeping?.loserDestroyed)
  };
}
