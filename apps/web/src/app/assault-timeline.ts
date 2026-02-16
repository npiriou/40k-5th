import type { ActionResult, Event, GameState } from "@aobr/rules-core";
import { ASSAULT_INIT_GAP_MS, ASSAULT_PHASE_GAP_MS, DEFENDER_REACTION_SETTLE_MIN_MS, MODEL_MOVE_DURATION_MS } from "./config";

export type TimelineStep = {
  delayMs: number;
  label: string;
};

export function movedModelCount(
  beforeUnit: GameState["units"][string] | undefined,
  afterUnit: GameState["units"][string] | undefined
): number {
  if (!beforeUnit || !afterUnit) {
    return 0;
  }
  const beforeById = new Map(beforeUnit.models.map((model) => [model.id, model]));
  let moved = 0;
  for (const model of afterUnit.models) {
    const before = beforeById.get(model.id);
    if (!before) {
      continue;
    }
    if (Math.hypot(model.pos.x - before.pos.x, model.pos.y - before.pos.y) > 1e-6) {
      moved += 1;
    }
  }
  return moved;
}

export function defenderReactionTimelineMs(beforeState: GameState, result: ActionResult): number {
  const enteredReaction = result.events.some(
    (event) =>
      event.type === "AssaultSubphaseChanged" &&
      event.fromSubphase === "charge" &&
      event.toSubphase === "defender_reaction"
  );
  if (!enteredReaction) {
    return 0;
  }
  const movedUnitIds = result.events
    .filter((event): event is Extract<Event, { type: "UnitMoved" }> => event.type === "UnitMoved")
    .map((event) => event.unitId);
  let cursorMs = 0;
  for (const unitId of movedUnitIds) {
    const movedModels = movedModelCount(beforeState.units[unitId], result.nextState.units[unitId]);
    cursorMs += Math.max(MODEL_MOVE_DURATION_MS, movedModels * MODEL_MOVE_DURATION_MS);
    cursorMs += ASSAULT_PHASE_GAP_MS;
  }
  return Math.max(DEFENDER_REACTION_SETTLE_MIN_MS, cursorMs);
}

export function defenderReactionSteps(beforeState: GameState, result: ActionResult): TimelineStep[] {
  const timelineMs = defenderReactionTimelineMs(beforeState, result);
  if (timelineMs <= 0) {
    return [];
  }
  return [
    { delayMs: 0, label: "Assault: Defender reaction" },
    { delayMs: timelineMs, label: "Assault: Fight order selection" }
  ];
}

export function assaultResolutionTimelineMs(beforeState: GameState, result: ActionResult): number {
  const meleeRound = result.events.find(
    (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
  );
  if (!meleeRound) {
    return 0;
  }

  const attackerBefore = beforeState.units[meleeRound.attackerId];
  const defenderBefore = beforeState.units[meleeRound.defenderId];
  const initiativeThresholds =
    attackerBefore && defenderBefore
      ? Array.from(
          new Set<number>([
            ...attackerBefore.models.map((model) => model.initiative ?? attackerBefore.initiative),
            ...defenderBefore.models.map((model) => model.initiative ?? defenderBefore.initiative)
          ])
        ).sort((a, b) => b - a)
      : [];

  let cursorMs = 0;
  if (initiativeThresholds.length > 0) {
    cursorMs += Math.max(0, (initiativeThresholds.length - 1) * ASSAULT_INIT_GAP_MS);
  }

  cursorMs += ASSAULT_PHASE_GAP_MS;

  const hasMorale = result.events.some((event) => event.type === "MoraleTested");
  if (hasMorale) {
    cursorMs += ASSAULT_PHASE_GAP_MS;
  }
  cursorMs += ASSAULT_PHASE_GAP_MS;

  return cursorMs;
}

export function assaultResolutionSteps(beforeState: GameState, result: ActionResult): TimelineStep[] {
  const meleeRound = result.events.find(
    (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
  );
  if (!meleeRound) {
    return [];
  }

  const attackerBefore = beforeState.units[meleeRound.attackerId];
  const defenderBefore = beforeState.units[meleeRound.defenderId];
  const initiativeThresholds =
    attackerBefore && defenderBefore
      ? Array.from(
          new Set<number>([
            ...attackerBefore.models.map((model) => model.initiative ?? attackerBefore.initiative),
            ...defenderBefore.models.map((model) => model.initiative ?? defenderBefore.initiative)
          ])
        ).sort((a, b) => b - a)
      : [];

  const steps: TimelineStep[] = [];
  let cursorMs = 0;
  if (initiativeThresholds.length > 0) {
    const firstThreshold = initiativeThresholds[0];
    if (firstThreshold !== undefined) {
      steps.push({ delayMs: cursorMs, label: `Assault: Initiative ${firstThreshold} attacks` });
    }
    for (let index = 1; index < initiativeThresholds.length; index += 1) {
      cursorMs += ASSAULT_INIT_GAP_MS;
      const threshold = initiativeThresholds[index];
      if (threshold === undefined) {
        continue;
      }
      steps.push({ delayMs: cursorMs, label: `Assault: Initiative ${threshold} attacks` });
    }
  } else {
    steps.push({ delayMs: cursorMs, label: "Assault: Initiative resolution" });
  }

  cursorMs += ASSAULT_PHASE_GAP_MS;
  steps.push({ delayMs: cursorMs, label: "Assault: Damage and model removal" });

  const hasMorale = result.events.some((event) => event.type === "MoraleTested");
  const hasFallback = result.events.some((event) => event.type === "FallbackMoved");
  const hasConsolidation = result.events.some((event) => event.type === "ConsolidationPending" || event.type === "Consolidated");

  if (hasMorale) {
    cursorMs += ASSAULT_PHASE_GAP_MS;
    steps.push({ delayMs: cursorMs, label: "Assault: Morale" });
  }
  cursorMs += ASSAULT_PHASE_GAP_MS;
  if (hasFallback) {
    steps.push({ delayMs: cursorMs, label: "Assault: Fleeing" });
  } else if (hasConsolidation) {
    steps.push({ delayMs: cursorMs, label: "Assault: Consolidation" });
  } else {
    steps.push({ delayMs: cursorMs, label: "Assault: Combat locked" });
  }
  return steps;
}
