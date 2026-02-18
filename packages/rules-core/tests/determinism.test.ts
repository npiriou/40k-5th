import { describe, expect, test } from "vitest";
import { applyAction, createInitialState, createRng, hashState, isActionLegal, resolveMoveDestination, type Action, type Event, type RulesRng } from "../src";
import { allocateModelCasualties } from "../src/core-helpers";

function chooseNextAllocation(state: ReturnType<typeof createInitialState>): { unitId: string; modelId: string } {
  const pending = state.pendingWoundAllocation;
  if (!pending) {
    throw new Error("No pending wound allocation.");
  }
  if (pending.allocationPool.length === 0) {
    throw new Error("Pending wound allocation has no model pool.");
  }

  const allocationIndex = pending.allocatedModelRefs.length;

  const eligible = pending.allocationPool
    .filter((entry) => {
      const unit = state.units[entry.unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        return false;
      }
      if (!unit.models.some((model) => model.id === entry.modelId)) {
        return false;
      }
      return isActionLegal(state, { type: "AllocateWound", targetId: entry.unitId, modelId: entry.modelId }).ok;
    })
    .sort((a, b) => {
      const keyA = `${a.unitId}::${a.modelId}`;
      const keyB = `${b.unitId}::${b.modelId}`;
      return keyA.localeCompare(keyB);
    });
  const chosen = eligible[0];
  if (!chosen) {
    throw new Error("No eligible model available for pending wound allocation.");
  }
  return chosen;
}

function resolvePendingWoundAllocation(
  state: ReturnType<typeof createInitialState>,
  rng: RulesRng
): { state: ReturnType<typeof createInitialState>; events: Event[] } {
  let currentState = state;
  const events: Event[] = [];
  let safety = 0;
  while (currentState.pendingWoundAllocation) {
    if (safety > 256) {
      throw new Error("Exceeded wound-allocation safety loop.");
    }
    safety += 1;
    const allocationChoice = chooseNextAllocation(currentState);
    const allocation = applyAction(
      currentState,
      { type: "AllocateWound", targetId: allocationChoice.unitId, modelId: allocationChoice.modelId },
      rng
    );
    currentState = allocation.nextState;
    events.push(...allocation.events);
  }
  return { state: currentState, events };
}

function resolveShootingWithAllocation(
  state: ReturnType<typeof createInitialState>,
  attackerId: string,
  rng: RulesRng
): { resolved: ReturnType<typeof applyAction>; finalState: ReturnType<typeof createInitialState>; allocationEvents: Event[] } {
  const resolved = applyAction(state, { type: "ResolveShooting", attackerId }, rng);
  if (!resolved.nextState.pendingWoundAllocation) {
    return {
      resolved,
      finalState: resolved.nextState,
      allocationEvents: []
    };
  }
  const allocation = resolvePendingWoundAllocation(resolved.nextState, rng);
  return {
    resolved,
    finalState: allocation.state,
    allocationEvents: allocation.events
  };
}

function run(seed: number, actions: Action[]): { hash: string; events: Event[] } {
  let state = createInitialState(seed);
  const rng = createRng(seed);
  const events: Event[] = [];

  for (const action of actions) {
    const result = applyAction(state, action, rng);
    state = result.nextState;
    events.push(...result.events);
    if (state.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(state, rng);
      state = allocation.state;
      events.push(...allocation.events);
    }
  }

  return { hash: hashState(state), events };
}

function fixedRng(values: number[]): RulesRng {
  let index = 0;
  return {
    nextU32(): number {
      const value = values[index] ?? 0;
      index += 1;
      return value;
    },
    getState(): number {
      return index;
    }
  };
}

function setUnitPos(state: ReturnType<typeof createInitialState>, unitId: string, to: { x: number; y: number }): void {
  const unit = state.units[unitId];
  if (!unit) {
    throw new Error(`Expected ${unitId} to exist.`);
  }
  const dx = to.x - unit.pos.x;
  const dy = to.y - unit.pos.y;
  unit.pos = { ...to };
  unit.models = unit.models.map((model) => ({
    ...model,
    pos: { x: model.pos.x + dx, y: model.pos.y + dy }
  }));
}

function removeAllModelsForOwner(state: ReturnType<typeof createInitialState>, ownerId: string): void {
  for (const unit of Object.values(state.units)) {
    if (unit.ownerId !== ownerId) {
      continue;
    }
    unit.models = [];
    unit.modelsRemaining = 0;
    unit.engagedWith = [];
    unit.status.locked = false;
  }
}

function recenterUnitFromModels(state: ReturnType<typeof createInitialState>, unitId: string): void {
  const unit = state.units[unitId];
  if (!unit || unit.models.length === 0) {
    return;
  }
  const total = unit.models.reduce(
    (acc, model) => ({
      x: acc.x + model.pos.x,
      y: acc.y + model.pos.y
    }),
    { x: 0, y: 0 }
  );
  unit.pos = {
    x: total.x / unit.models.length,
    y: total.y / unit.models.length
  };
}

function advanceToMovementForOwner(
  startState: ReturnType<typeof createInitialState>,
  rng: RulesRng,
  ownerId: "player-1" | "player-2"
): ReturnType<typeof createInitialState> {
  let state = applyAction(startState, { type: "EndPhase" }, rng).nextState;
  for (let i = 0; i < 12; i += 1) {
    if (state.phase === "movement" && state.activePlayerId === ownerId) {
      return state;
    }
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
  }
  throw new Error(`Failed to reach movement phase for ${ownerId}.`);
}

function shiftUnitModels(
  state: ReturnType<typeof createInitialState>,
  unitId: string,
  selector: (index: number) => boolean,
  delta: { x: number; y: number }
): void {
  const unit = state.units[unitId];
  if (!unit) {
    throw new Error(`Expected ${unitId} to exist.`);
  }
  unit.models = unit.models.map((model, index) =>
    selector(index)
      ? {
          ...model,
          pos: { x: model.pos.x + delta.x, y: model.pos.y + delta.y }
        }
      : model
  );
  recenterUnitFromModels(state, unitId);
}

function forceJoinIndependentCharacter(
  state: ReturnType<typeof createInitialState>,
  icUnitId: string,
  hostUnitId: string
): void {
  const ic = state.units[icUnitId];
  const host = state.units[hostUnitId];
  if (!ic || !host) {
    throw new Error(`Expected ${icUnitId} and ${hostUnitId} to exist.`);
  }
  ic.joinedToUnitId = host.id;
  ic.selectionLockedToHostUntilMovement = true;
  host.joinedIndependentCharacterIds = Array.from(new Set([...(host.joinedIndependentCharacterIds ?? []), ic.id])).sort((a, b) =>
    a.localeCompare(b)
  );
}

function expectJoinedIcActionAlias(
  state: ReturnType<typeof createInitialState>,
  icAction: Action,
  hostAction: Action,
  rngSeed: number
): void {
  const legalFromIc = isActionLegal(state, icAction);
  const legalFromHost = isActionLegal(state, hostAction);
  expect(legalFromIc).toEqual(legalFromHost);

  const fromIc = applyAction(state, icAction, createRng(rngSeed));
  const fromHost = applyAction(state, hostAction, createRng(rngSeed));
  expect(hashState(fromIc.nextState)).toBe(hashState(fromHost.nextState));
  expect(JSON.stringify(fromIc.events)).toBe(JSON.stringify(fromHost.events));
}

function modelEdgeDistanceBetween(
  a: { pos: { x: number; y: number }; baseRadius: number },
  b: { pos: { x: number; y: number }; baseRadius: number }
): number {
  return Math.max(0, Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y) - (a.baseRadius + b.baseRadius));
}

function modelEdgeDistanceToUnit(
  model: { pos: { x: number; y: number }; baseRadius: number },
  unit: { models: Array<{ pos: { x: number; y: number }; baseRadius: number }> }
): number {
  let best = Number.POSITIVE_INFINITY;
  for (const enemy of unit.models) {
    best = Math.min(best, modelEdgeDistanceBetween(model, enemy));
  }
  return best;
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

function expectAngleNear(actual: number | undefined, expected: number, epsilon = 1e-5): void {
  expect(typeof actual).toBe("number");
  if (typeof actual !== "number") {
    return;
  }
  const delta = Math.atan2(Math.sin(actual - expected), Math.cos(actual - expected));
  expect(Math.abs(delta)).toBeLessThanOrEqual(epsilon);
}

function baseContactModelIds(
  unit: { models: Array<{ id: string; pos: { x: number; y: number }; baseRadius: number }> },
  enemy: { models: Array<{ id: string; pos: { x: number; y: number }; baseRadius: number }> }
): Set<string> {
  const inBaseContact = new Set<string>();
  for (const model of unit.models) {
    if (modelEdgeDistanceToUnit(model, enemy) <= 0.01) {
      inBaseContact.add(model.id);
    }
  }
  return inBaseContact;
}

describe("determinism", () => {
  function toShootingPhase(seed: number): { state: ReturnType<typeof createInitialState>; rng: ReturnType<typeof createRng> } {
    const rng = createRng(seed);
    const state = applyAction(createInitialState(seed), { type: "EndPhase" }, rng).nextState;
    return { state, rng };
  }

  test("same seed and action list gives identical hash and events", () => {
    const actions: Action[] = [
      { type: "SelectUnit", unitId: "unit-1" },
      { type: "MoveUnit", unitId: "unit-1", to: { x: 16, y: 12 } },
      { type: "EndPhase" },
      { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" },
      { type: "ResolveShooting", attackerId: "unit-1" }
    ];

    const first = run(12345, actions);
    const second = run(12345, actions);

    expect(first.hash).toBe(second.hash);
    expect(JSON.stringify(first.events)).toBe(JSON.stringify(second.events));
  });

  test("illegal move is rejected with event", () => {
    const state = createInitialState(1);
    const rng = createRng(1);

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: -1, y: 5 } }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
    expect(hashState(result.nextState)).toBe(hashState({ ...state, rngState: rng.getState() }));
  });

  test("selection can be cleared via action", () => {
    const rng = createRng(12);
    const selected = applyAction(createInitialState(12), { type: "SelectUnit", unitId: "unit-1" }, rng).nextState;
    const cleared = applyAction(selected, { type: "ClearSelection" }, rng);

    expect(cleared.nextState.selectedUnitId).toBe(null);
    expect(cleared.events[0]).toMatchObject({ type: "SelectionCleared" });
  });

  test("joined independent character selects as host until next movement phase", () => {
    const state = createInitialState(1201);
    const rng = createRng(1201);
    setUnitPos(state, "unit-1", { x: 7.8, y: 10.9 });

    const joined = applyAction(state, { type: "JoinIndependentCharacter", icUnitId: "unit-1", unitId: "unit-2" }, rng);
    expect(joined.events.some((event) => event.type === "IndependentCharacterJoined")).toBe(true);
    expect(joined.nextState.units["unit-1"]?.joinedToUnitId).toBe("unit-2");
    expect(joined.nextState.units["unit-2"]?.joinedIndependentCharacterIds.includes("unit-1")).toBe(true);
    expect(joined.nextState.selectedUnitId).toBe("unit-2");

    const immediateIcSelect = applyAction(joined.nextState, { type: "SelectUnit", unitId: "unit-1" }, rng);
    expect(immediateIcSelect.nextState.selectedUnitId).toBe("unit-2");
    const shootingState = applyAction(joined.nextState, { type: "EndPhase" }, rng).nextState;
    const shootingIcSelect = applyAction(shootingState, { type: "SelectUnit", unitId: "unit-1" }, rng);
    expect(shootingIcSelect.nextState.selectedUnitId).toBe("unit-2");
    const immediateLeave = applyAction(joined.nextState, { type: "LeaveIndependentCharacter", icUnitId: "unit-1" }, rng);
    expect(immediateLeave.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Independent character cannot leave the unit until its next movement phase."
    });

    let nextMovement = advanceToMovementForOwner(joined.nextState, rng, "player-1");
    const nextMovementSelect = applyAction(nextMovement, { type: "SelectUnit", unitId: "unit-1" }, rng);
    expect(nextMovementSelect.nextState.selectedUnitId).toBe("unit-1");
    nextMovement = nextMovementSelect.nextState;

    const left = applyAction(nextMovement, { type: "LeaveIndependentCharacter", icUnitId: "unit-1" }, rng);
    expect(left.events.some((event) => event.type === "IndependentCharacterLeft")).toBe(true);
    expect(left.nextState.units["unit-1"]?.joinedToUnitId).toBe(null);
    expect(left.nextState.units["unit-2"]?.joinedIndependentCharacterIds.includes("unit-1")).toBe(false);
  });

  test("moving a joined independent character id moves the host and keeps join state", () => {
    const state = createInitialState(1202);
    const rng = createRng(1202);
    setUnitPos(state, "unit-1", { x: 7.8, y: 10.9 });
    const joinedAction = applyAction(state, { type: "JoinIndependentCharacter", icUnitId: "unit-1", unitId: "unit-2" }, rng);
    expect(joinedAction.events.some((event) => event.type === "IndependentCharacterJoined")).toBe(true);
    const joined = advanceToMovementForOwner(joinedAction.nextState, rng, "player-1");
    if (!joined.units["unit-1"]) {
      throw new Error("Expected unit-1 to exist.");
    }
    const hostBefore = joined.units["unit-2"]?.pos;
    const icBefore = joined.units["unit-1"]?.pos;
    if (!hostBefore || !icBefore) {
      throw new Error("Expected unit-1 and unit-2 to exist.");
    }
    const to = { x: hostBefore.x + 0.8, y: hostBefore.y };

    const moved = applyAction(joined, { type: "MoveUnit", unitId: "unit-1", to }, rng);
    const rejected = moved.events.find((event): event is Extract<Event, { type: "ActionRejected" }> => event.type === "ActionRejected");
    expect(rejected).toBeUndefined();
    const hostAfter = moved.nextState.units["unit-2"];
    const icAfter = moved.nextState.units["unit-1"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-2 and unit-1 after move.");
    }
    expect(moved.events.some((event) => event.type === "IndependentCharacterLeft")).toBe(false);
    expect(icAfter.joinedToUnitId).toBe("unit-2");
    expect((hostAfter.joinedIndependentCharacterIds ?? []).includes("unit-1")).toBe(true);
    const hostTravel = Math.hypot(hostAfter.pos.x - hostBefore.x, hostAfter.pos.y - hostBefore.y);
    expect(hostTravel).toBeGreaterThan(1e-6);
    expect(hostTravel).toBeLessThanOrEqual(0.80001);
    const hostDx = hostAfter.pos.x - hostBefore.x;
    const hostDy = hostAfter.pos.y - hostBefore.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
  });

  test("joined independent character aliases to host across randomized interactions", () => {
    const sampleRng = createRng(9201);
    for (let i = 0; i < 42; i += 1) {
      const state = createInitialState(13000 + i);
      state.activePlayerId = "player-1";
      setUnitPos(state, "unit-2", { x: 10, y: 10 });
      setUnitPos(state, "unit-1", { x: 10.7, y: 10.2 });
      forceJoinIndependentCharacter(state, "unit-1", "unit-2");
      state.units["unit-2"].status = {
        ...state.units["unit-2"].status,
        hasMoved: false,
        hasRun: false,
        hasShot: false,
        firedRapidFire: false,
        hasCharged: false,
        hasFought: false,
        locked: false,
        fallingBack: false
      };
      state.units["unit-1"].status = {
        ...state.units["unit-1"].status,
        hasMoved: false,
        hasRun: false,
        hasShot: false,
        firedRapidFire: false,
        hasCharged: false,
        hasFought: false,
        locked: false,
        fallingBack: false
      };
      state.pendingShooting = null;
      state.pendingCharge = null;
      state.pendingMelee = null;
      state.pendingConsolidation = null;
      state.pendingWoundAllocation = null;
      state.pendingAdvance = null;
      state.assaultSubphase = null;

      const variant = Number(sampleRng.nextU32() % 7);
      let icAction: Action;
      let hostAction: Action;

      if (variant === 0) {
        state.phase = "movement";
        const dx = (Number(sampleRng.nextU32() % 601) - 300) / 100;
        const dy = (Number(sampleRng.nextU32() % 601) - 300) / 100;
        const to = {
          x: Math.max(0, Math.min(state.board.width, state.units["unit-2"].pos.x + dx)),
          y: Math.max(0, Math.min(state.board.height, state.units["unit-2"].pos.y + dy))
        };
        icAction = { type: "MoveUnit", unitId: "unit-1", to };
        hostAction = { type: "MoveUnit", unitId: "unit-2", to };
      } else if (variant === 1) {
        state.phase = "shooting";
        icAction = { type: "DeclareAdvance", unitId: "unit-1" };
        hostAction = { type: "DeclareAdvance", unitId: "unit-2" };
      } else if (variant === 2) {
        state.phase = "shooting";
        const mode = sampleRng.nextU32() % 2 === 0 ? "default" : "sidearm";
        icAction = { type: "SetUnitShootingMode", unitId: "unit-1", mode };
        hostAction = { type: "SetUnitShootingMode", unitId: "unit-2", mode };
      } else if (variant === 3) {
        state.phase = "shooting";
        setUnitPos(state, "unit-3", { x: 16, y: 10 });
        icAction = { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" };
        hostAction = { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" };
      } else if (variant === 4) {
        state.phase = "shooting";
        setUnitPos(state, "unit-3", { x: 16, y: 10 });
        setUnitPos(state, "unit-4", { x: 16.7, y: 10.2 });
        forceJoinIndependentCharacter(state, "unit-4", "unit-3");
        icAction = { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-4" };
        hostAction = { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" };
      } else if (variant === 5) {
        state.phase = "assault";
        state.assaultSubphase = "charge";
        setUnitPos(state, "unit-3", { x: 14.2, y: 10 });
        setUnitPos(state, "unit-4", { x: 14.9, y: 10.2 });
        forceJoinIndependentCharacter(state, "unit-4", "unit-3");
        icAction = { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" };
        hostAction = { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" };
      } else {
        state.phase = "assault";
        state.assaultSubphase = "charge";
        setUnitPos(state, "unit-3", { x: 14.2, y: 10 });
        state.pendingCharge = { chargerId: "unit-2", targetId: "unit-3" };
        icAction = { type: "ResolveCharge", chargerId: "unit-1" };
        hostAction = { type: "ResolveCharge", chargerId: "unit-2" };
      }

      expectJoinedIcActionAlias(state, icAction, hostAction, 14000 + i);
    }
  });

  test("joined independent character follows host during charge move", () => {
    const rng = createRng(1203);
    let state = createInitialState(1203);
    setUnitPos(state, "unit-2", { x: 9, y: 8 });
    setUnitPos(state, "unit-1", { x: 9.6, y: 8 });
    forceJoinIndependentCharacter(state, "unit-1", "unit-2");
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-3", { x: 13.4, y: 8 });

    const hostBefore = { ...state.units["unit-2"].pos };
    const icBefore = { ...state.units["unit-1"].pos };
    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    const hostAfter = resolved.nextState.units["unit-2"];
    const icAfter = resolved.nextState.units["unit-1"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-2 and unit-1 after charge.");
    }

    const hostDx = hostAfter.pos.x - hostBefore.x;
    const hostDy = hostAfter.pos.y - hostBefore.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;
    expect(Math.hypot(hostDx, hostDy)).toBeGreaterThan(1e-6);
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
    expect(icAfter.joinedToUnitId).toBe("unit-2");
  });

  test("declaring charge against a joined independent character targets its host unit", () => {
    const rng = createRng(12031);
    let state = createInitialState(12031);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-2", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 14, y: 8 });
    setUnitPos(state, "unit-4", { x: 14.6, y: 8.8 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-4" }, rng);
    expect(declared.events.some((event) => event.type === "ActionRejected")).toBe(false);
    const chargeDeclared = declared.events.find(
      (event): event is Extract<Event, { type: "ChargeDeclared" }> => event.type === "ChargeDeclared"
    );
    expect(chargeDeclared?.targetId).toBe("unit-3");
    expect(declared.nextState.pendingCharge?.targetId).toBe("unit-3");

    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    expect(resolved.events.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(resolved.nextState.units["unit-2"]?.engagedWith.includes("unit-3")).toBe(true);
  });

  test("charge distance uses nearest model in joined target group", () => {
    const rng = createRng(12032);
    let state = createInitialState(12032);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-2", { x: 8, y: 8 });
    setUnitPos(state, "unit-3", { x: 17.5, y: 8 });
    setUnitPos(state, "unit-4", { x: 12.8, y: 8 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");

    const legal = isActionLegal(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" });
    expect(legal.ok).toBe(true);

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    expect(declared.events.some((event) => event.type === "ActionRejected")).toBe(false);
    const chargeDeclared = declared.events.find(
      (event): event is Extract<Event, { type: "ChargeDeclared" }> => event.type === "ChargeDeclared"
    );
    expect(chargeDeclared?.targetId).toBe("unit-3");
    expect(chargeDeclared).toBeTruthy();

    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    const chargeResolved = resolved.events.find(
      (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
    );
    expect(chargeResolved?.success).toBe(true);
    expect(resolved.nextState.units["unit-2"]?.engagedWith.includes("unit-3")).toBe(true);
  });

  test("joined independent character follows host during defender reaction", () => {
    const rng = createRng(1204);
    let state = createInitialState(1204);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-2", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 14, y: 8 });
    setUnitPos(state, "unit-4", { x: 14.6, y: 8.8 });
    shiftUnitModels(state, "unit-3", (index) => index >= 10, { x: 3.6, y: 0 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    const hostBefore = resolved.nextState.units["unit-3"];
    const icBefore = resolved.nextState.units["unit-4"];
    if (!hostBefore || !icBefore) {
      throw new Error("Expected unit-3 and unit-4 before defender reaction.");
    }
    const beforeHostPos = { ...hostBefore.pos };
    const beforeIcPos = { ...icBefore.pos };
    const transitioned = applyAction(resolved.nextState, { type: "EndPhase" }, rng);
    const hostAfter = transitioned.nextState.units["unit-3"];
    const icAfter = transitioned.nextState.units["unit-4"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-3 and unit-4 after defender reaction.");
    }

    const hostDx = hostAfter.pos.x - beforeHostPos.x;
    const hostDy = hostAfter.pos.y - beforeHostPos.y;
    const icDx = icAfter.pos.x - beforeIcPos.x;
    const icDy = icAfter.pos.y - beforeIcPos.y;
    expect(Math.hypot(hostDx, hostDy)).toBeGreaterThan(1e-6);
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
    expect(icAfter.joinedToUnitId).toBe("unit-3");
  });

  test("joined independent character follows host during pile-in", () => {
    const rng = fixedRng(new Array<number>(128).fill(0));
    const state = createInitialState(1205);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-2", { x: 10, y: 12 });
    setUnitPos(state, "unit-3", { x: 14.2, y: 12 });
    setUnitPos(state, "unit-1", { x: 10.4, y: 13.4 });
    shiftUnitModels(state, "unit-2", (index) => index >= 8, { x: -3.2, y: 0 });
    shiftUnitModels(state, "unit-3", (index) => index >= 10, { x: 3.6, y: 0 });
    forceJoinIndependentCharacter(state, "unit-1", "unit-2");
    state.units["unit-2"].engagedWith = ["unit-3"];
    state.units["unit-3"].engagedWith = ["unit-2"];
    state.units["unit-2"].status.locked = true;
    state.units["unit-3"].status.locked = true;
    state.units["unit-2"].status.hasFought = false;
    state.units["unit-3"].status.hasFought = false;
    state.pendingMelee = { attackerId: "unit-2", defenderId: "unit-3" };

    const hostBefore = { ...state.units["unit-2"].pos };
    const icBefore = { ...state.units["unit-1"].pos };
    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-2" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }

    const pileIn = allEvents.find(
      (event): event is Extract<Event, { type: "PileInMoved" }> =>
        event.type === "PileInMoved" && event.unitId === "unit-2"
    );
    expect(pileIn).toBeTruthy();
    const hostAfter = finalState.units["unit-2"];
    const icAfter = finalState.units["unit-1"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-2 and unit-1 after pile-in.");
    }
    const hostDx = hostAfter.pos.x - hostBefore.x;
    const hostDy = hostAfter.pos.y - hostBefore.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;
    expect(Math.hypot(hostDx, hostDy)).toBeGreaterThan(1e-6);
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
    expect(icAfter.joinedToUnitId).toBe("unit-2");
  });

  test("resolve melee includes joined independent character models in defender targeting", () => {
    const rng = fixedRng(new Array<number>(256).fill(5));
    const state = createInitialState(12055);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-2", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 22, y: 10 });
    setUnitPos(state, "unit-4", { x: 10.8, y: 10.1 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");

    const attacker = state.units["unit-2"];
    const defenderHost = state.units["unit-3"];
    if (!attacker || !defenderHost) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    attacker.status.locked = true;
    attacker.status.hasFought = false;
    attacker.engagedWith = ["unit-3"];
    defenderHost.status.locked = true;
    defenderHost.status.hasFought = false;
    defenderHost.engagedWith = ["unit-2"];
    state.pendingMelee = { attackerId: "unit-2", defenderId: "unit-3" };

    const started = applyAction(state, { type: "ResolveMelee", attackerId: "unit-2" }, rng);
    expect(started.nextState.pendingMelee?.combatUnitIds).toContain("unit-4");
  });

  test("joined independent character follows host during consolidation", () => {
    const rng = createRng(1206);
    const state = createInitialState(1206);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-2", { x: 9, y: 10 });
    setUnitPos(state, "unit-1", { x: 9.8, y: 10.6 });
    forceJoinIndependentCharacter(state, "unit-1", "unit-2");
    state.pendingConsolidation = { unitId: "unit-2", maxDistance: 4 };

    const hostBefore = { ...state.units["unit-2"].pos };
    const icBefore = { ...state.units["unit-1"].pos };
    const to = { x: hostBefore.x + 2, y: hostBefore.y + 1 };
    const result = applyAction(state, { type: "ConsolidateUnit", unitId: "unit-2", to }, rng);
    const hostAfter = result.nextState.units["unit-2"];
    const icAfter = result.nextState.units["unit-1"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-2 and unit-1 after consolidation.");
    }

    const hostDx = hostAfter.pos.x - hostBefore.x;
    const hostDy = hostAfter.pos.y - hostBefore.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
    expect(icAfter.joinedToUnitId).toBe("unit-2");
  });

  test("joined independent character follows host during post-combat assault movement", () => {
    const rng = fixedRng(new Array<number>(128).fill(5));
    const state = createInitialState(1207);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-1", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 11, y: 10 });
    setUnitPos(state, "unit-4", { x: 11.8, y: 10.4 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");

    const captain = state.units["unit-1"];
    const boyz = state.units["unit-3"];
    const joinedIc = state.units["unit-4"];
    if (!captain || !boyz || !joinedIc) {
      throw new Error("Expected unit-1, unit-3, and unit-4 to exist.");
    }
    captain.models = captain.models.map((model) => ({ ...model, attacks: 1 }));
    captain.attacksPerModel = 1;
    captain.status.locked = true;
    captain.status.hasFought = false;
    captain.engagedWith = ["unit-3"];
    boyz.models = boyz.models.slice(0, 3).map((model) => ({ ...model, attacks: 0, leadership: 2 }));
    boyz.modelsRemaining = 3;
    boyz.attacksPerModel = 0;
    boyz.initiative = 20;
    boyz.leadership = 2;
    boyz.status.locked = true;
    boyz.status.hasFought = false;
    boyz.engagedWith = ["unit-1"];
    joinedIc.models = joinedIc.models.map((model) => ({ ...model, attacks: 0, leadership: 2 }));
    joinedIc.attacksPerModel = 0;
    joinedIc.leadership = 2;
    state.pendingMelee = { attackerId: "unit-1", defenderId: "unit-3" };

    const icBefore = { ...state.units["unit-4"].pos };
    const started = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...started.events];
    let finalState = started.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const fallback = allEvents.find(
      (event): event is Extract<Event, { type: "FallbackMoved" }> =>
        event.type === "FallbackMoved" && event.unitId === "unit-3" && event.reason === "failed_morale"
    );
    const pileIn = allEvents.find(
      (event): event is Extract<Event, { type: "PileInMoved" }> => event.type === "PileInMoved" && event.unitId === "unit-3"
    );
    const hostMovement = fallback ?? pileIn;
    expect(hostMovement).toBeTruthy();

    const hostAfter = finalState.units["unit-3"];
    const icAfter = finalState.units["unit-4"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected unit-3 and unit-4 after fallback.");
    }
    const hostDx = hostMovement.to.x - hostMovement.from.x;
    const hostDy = hostMovement.to.y - hostMovement.from.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;
    expect(Math.hypot(hostDx, hostDy)).toBeGreaterThan(1e-6);
    expect(icDx).toBeCloseTo(hostDx, 5);
    expect(icDy).toBeCloseTo(hostDy, 5);
    expect(hostAfter.pos).toEqual(hostMovement.to);
    if (fallback) {
      expect(hostAfter.status.fallingBack).toBe(true);
      expect(icAfter.status.fallingBack).toBe(true);
    }
    expect(icAfter.joinedToUnitId).toBe("unit-3");
  });

  test("move over 6 inches is clamped to 5.99999", () => {
    const state = createInitialState(2);
    const rng = createRng(2);

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 0, y: 0 } }, rng);
    const moved = result.events.find((event): event is Extract<Event, { type: "UnitMoved" }> => event.type === "UnitMoved");
    expect(moved).toBeDefined();
    expect(moved?.movedDistance).toBeCloseTo(5.99999, 5);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
  });

  test("vehicle move pivots facing toward movement direction", () => {
    const state = createInitialState(2201);
    const rng = createRng(2201);
    if (!state.units["unit-6"]) {
      throw new Error("Expected unit-6 to exist.");
    }

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-6", to: { x: 10, y: 22 } }, rng);
    const movedEvent = result.events.find((event): event is Extract<Event, { type: "UnitMoved" }> => event.type === "UnitMoved");
    if (!movedEvent) {
      throw new Error("Expected UnitMoved event.");
    }
    const facing = result.nextState.units["unit-6"]?.facingRadians;
    const expected = Math.atan2(movedEvent.to.y - movedEvent.from.y, movedEvent.to.x - movedEvent.from.x);
    expectAngleNear(facing, expected);
  });

  test("vehicle charge movement pivots facing toward charge direction", () => {
    const rng = createRng(2202);
    let state = createInitialState(2202);
    setUnitPos(state, "unit-6", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 14, y: 10 });

    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-6", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-6" }, rng);
    const charge = resolved.events.find(
      (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
    );
    if (!charge) {
      throw new Error("Expected ChargeResolved event.");
    }
    const facing = resolved.nextState.units["unit-6"]?.facingRadians;
    const expected = Math.atan2(charge.to.y - charge.from.y, charge.to.x - charge.from.x);
    expectAngleNear(facing, expected);
  });

  test("move near an occupied destination is adjusted to avoid overlap", () => {
    const state = createInitialState(101);
    const rng = createRng(101);
    setUnitPos(state, "unit-2", { x: 8, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 8, y: 6 } }, rng);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
    const moved = result.nextState.units["unit-1"];
    const blocker = result.nextState.units["unit-2"];
    if (!moved || !blocker) {
      throw new Error("Expected moved unit and blocker.");
    }
    for (const movedModel of moved.models) {
      for (const blockerModel of blocker.models) {
        const centerDistance = Math.hypot(movedModel.pos.x - blockerModel.pos.x, movedModel.pos.y - blockerModel.pos.y);
        expect(centerDistance).toBeGreaterThanOrEqual(movedModel.baseRadius + blockerModel.baseRadius - 0.0001);
      }
    }
  });

  test("move clamp near crowded destination still resolves to a non-overlapping endpoint", () => {
    const state = createInitialState(103);
    const rng = createRng(103);
    setUnitPos(state, "unit-3", { x: 24, y: 6 });
    setUnitPos(state, "unit-4", { x: 12, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 30, y: 6 } }, rng);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
    const moved = result.nextState.units["unit-1"];
    const blockerA = result.nextState.units["unit-3"];
    const blockerB = result.nextState.units["unit-4"];
    if (!moved || !blockerA || !blockerB) {
      throw new Error("Expected moved unit and blockers.");
    }
    for (const movedModel of moved.models) {
      for (const blockerModel of [...blockerA.models, ...blockerB.models]) {
        const centerDistance = Math.hypot(movedModel.pos.x - blockerModel.pos.x, movedModel.pos.y - blockerModel.pos.y);
        expect(centerDistance).toBeGreaterThanOrEqual(movedModel.baseRadius + blockerModel.baseRadius - 0.0001);
      }
    }
  });

  test("move near enemy is adjusted to preserve 1-inch gap outside assault", () => {
    const state = createInitialState(102);
    const rng = createRng(102);
    setUnitPos(state, "unit-3", { x: 12, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 10.2, y: 6 } }, rng);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
    const moved = result.nextState.units["unit-1"];
    const enemy = result.nextState.units["unit-3"];
    if (!moved || !enemy) {
      throw new Error("Expected moved unit and enemy.");
    }
    for (const movedModel of moved.models) {
      const minEdgeDistance = modelEdgeDistanceToUnit(movedModel, enemy);
      expect(minEdgeDistance).toBeGreaterThanOrEqual(1 - 0.0001);
    }
  });

  test("resolveMoveDestination adjusts blocked movement target to a legal endpoint", () => {
    const state = createInitialState(910);
    setUnitPos(state, "unit-1", { x: 6, y: 6 });
    setUnitPos(state, "unit-3", { x: 11.8, y: 6 });

    const requested = { x: 11.6, y: 6 };
    const resolved = resolveMoveDestination(state, "unit-1", requested, {
      maxDistance: 6,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });

    expect(resolved.legal).toBe(true);
    expect(Math.hypot(resolved.to.x - requested.x, resolved.to.y - requested.y)).toBeGreaterThan(1e-6);
    expect(Math.hypot(resolved.to.x - state.units["unit-1"]!.pos.x, resolved.to.y - state.units["unit-1"]!.pos.y)).toBeLessThanOrEqual(
      6.00001
    );
    expect(isActionLegal(state, { type: "MoveUnit", unitId: "unit-1", to: resolved.to }).ok).toBe(true);
  });

  test("resolveMoveDestination avoids blocking terrain footprints", () => {
    const state = createInitialState(911);
    setUnitPos(state, "unit-1", { x: 6, y: 6 });
    state.board.features = [
      {
        kind: "blocking",
        rect: { x: 8.4, y: 5.2, w: 2, h: 1.6 }
      }
    ];

    const requested = { x: 9.2, y: 6 };
    const directLegal = isActionLegal(state, { type: "MoveUnit", unitId: "unit-1", to: requested });
    const resolved = resolveMoveDestination(state, "unit-1", requested, {
      maxDistance: 6,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });

    expect(directLegal.ok).toBe(true);
    expect(resolved.legal).toBe(true);
    expect(resolved.adjusted).toBe(true);
    expect(isActionLegal(state, { type: "MoveUnit", unitId: "unit-1", to: resolved.to }).ok).toBe(true);
    expect(Math.hypot(resolved.to.x - requested.x, resolved.to.y - requested.y)).toBeGreaterThan(1e-6);
  });

  test("resolveMoveDestination is deterministic for identical inputs", () => {
    const state = createInitialState(912);
    setUnitPos(state, "unit-1", { x: 6, y: 6 });
    setUnitPos(state, "unit-3", { x: 11.8, y: 6 });
    state.board.features = [
      {
        kind: "blocking",
        rect: { x: 8.4, y: 5.2, w: 2, h: 1.6 }
      }
    ];
    const requested = { x: 9.2, y: 6 };
    const first = resolveMoveDestination(state, "unit-1", requested, {
      maxDistance: 6,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });
    const second = resolveMoveDestination(state, "unit-1", requested, {
      maxDistance: 6,
      enforceEnemyOneInchGap: true,
      avoidBlockingTerrain: true
    });

    expect(first).toEqual(second);
  });

  test("unit can only move once per movement phase", () => {
    const rng = createRng(3);
    const first = applyAction(createInitialState(3), { type: "MoveUnit", unitId: "unit-1", to: { x: 0, y: 0 } }, rng);
    const second = applyAction(first.nextState, { type: "MoveUnit", unitId: "unit-1", to: { x: 18, y: 12 } }, rng);

    expect(first.events.some((event) => event.type === "UnitMoved")).toBe(true);
    expect(second.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("end phase advances turn and resets move status on new movement phase", () => {
    const rng = createRng(4);
    let state = createInitialState(4);
    state = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 16, y: 12 } }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    expect(state.phase).toBe("movement");
    expect(state.turnNumber).toBe(2);
    expect(state.activePlayerId).toBe("player-2");
    expect(state.units["unit-1"]?.status.hasMoved).toBe(false);
  });

  test("shooting must be declared before resolve", () => {
    const state = createInitialState(5);
    const rng = createRng(5);

    const toShooting = applyAction(state, { type: "EndPhase" }, rng).nextState;
    const resolve = applyAction(toShooting, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    expect(resolve.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("shooting out of phase is rejected", () => {
    const state = createInitialState(6);
    const rng = createRng(6);

    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("shooting sequence emits full pipeline events", () => {
    const rng = createRng(7);
    let state = createInitialState(7);

    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { resolved, allocationEvents } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const allEvents = [...resolved.events, ...allocationEvents];

    expect(declared.events.some((event) => event.type === "ShootingDeclared")).toBe(true);
    expect(allEvents.some((event) => event.type === "ToHitResolved")).toBe(true);
    expect(allEvents.some((event) => event.type === "ToWoundResolved")).toBe(true);
    expect(allEvents.some((event) => event.type === "SavesResolved")).toBe(true);
    expect(allEvents.some((event) => event.type === "CasualtiesApplied")).toBe(true);
  });

  test("unsaved shooting wounds create a pending defender allocation handoff", () => {
    const rng = fixedRng([5, 5, 5, 5, 0, 0, 0, 0]);
    let state = createInitialState(217);
    state = applyAction(state, { type: "EndPhase" }, createRng(217)).nextState;
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 2);
    state.units["unit-3"].modelsRemaining = 2;
    state.units["unit-3"].models[0] = { ...state.units["unit-3"].models[0], role: "mixed-0" };
    setUnitPos(state, "unit-1", { x: 12, y: 12 });
    setUnitPos(state, "unit-3", { x: 30, y: 12 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);

    expect(resolved.nextState.pendingWoundAllocation).toBeTruthy();
    expect(resolved.events.some((event) => event.type === "WoundAllocationPending")).toBe(true);
  });

  test("shooting auto-allocates full mandatory passes and asks player for modulo remainder", () => {
    const rng = fixedRng([5, 5, 5, 1, 5, 5, 5]);
    const { state } = toShootingPhase(221);
    const attacker = state.units["unit-5"];
    const target = state.units["unit-7"];
    if (!attacker || !target) {
      throw new Error("Expected shooting attacker and target to exist.");
    }
    attacker.models = attacker.models.slice(0, 2);
    attacker.modelsRemaining = 2;
    recenterUnitFromModels(state, "unit-5");
    target.models = target.models.slice(0, 2);
    target.modelsRemaining = 2;
    target.models[0] = { ...target.models[0], role: "mixed-0" };
    recenterUnitFromModels(state, "unit-7");
    setUnitPos(state, "unit-5", { x: 12, y: 12 });
    setUnitPos(state, "unit-7", { x: 30, y: 12 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-5", targetId: "unit-7" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-5" }, rng);

    const pending = resolved.nextState.pendingWoundAllocation;
    expect(pending).toBeTruthy();
    expect(pending?.pendingWounds.length).toBe(3);
    expect(pending?.allocatedModelRefs.length).toBe(2);
    const autoAllocated = resolved.events.filter(
      (event): event is Extract<Event, { type: "WoundAllocated" }> => event.type === "WoundAllocated"
    );
    expect(autoAllocated).toHaveLength(2);
    const handoff = resolved.events.find(
      (event): event is Extract<Event, { type: "WoundAllocationPending" }> => event.type === "WoundAllocationPending"
    );
    expect(handoff?.nextWoundIndex).toBe(3);
  });

  test("shooting with wounds equal to model count resolves allocation without manual clicks", () => {
    const rng = fixedRng([5, 5, 1, 1, 5, 5]);
    const { state } = toShootingPhase(222);
    const attacker = state.units["unit-5"];
    const target = state.units["unit-7"];
    if (!attacker || !target) {
      throw new Error("Expected shooting attacker and target to exist.");
    }
    attacker.models = attacker.models.slice(0, 2);
    attacker.modelsRemaining = 2;
    recenterUnitFromModels(state, "unit-5");
    target.models = target.models.slice(0, 2);
    target.modelsRemaining = 2;
    target.models[0] = { ...target.models[0], role: "mixed-0" };
    recenterUnitFromModels(state, "unit-7");
    setUnitPos(state, "unit-5", { x: 12, y: 12 });
    setUnitPos(state, "unit-7", { x: 30, y: 12 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-5", targetId: "unit-7" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-5" }, rng);

    expect(resolved.nextState.pendingWoundAllocation).toBe(null);
    expect(resolved.events.some((event) => event.type === "WoundAllocationPending")).toBe(false);
    const autoAllocated = resolved.events.filter((event) => event.type === "WoundAllocated");
    expect(autoAllocated).toHaveLength(2);
  });

  test("round-robin wound allocation rejects assigning a second wound before all models receive one", () => {
    const rng = createRng(218);
    const state = createInitialState(218);
    const target = state.units["unit-7"];
    if (!target) {
      throw new Error("Expected unit-7 to exist.");
    }
    target.models = target.models.slice(0, 2);
    target.modelsRemaining = 2;
    recenterUnitFromModels(state, "unit-7");

    const firstModelId = target.models[0]?.id;
    const secondModelId = target.models[1]?.id;
    if (!firstModelId || !secondModelId) {
      throw new Error("Expected two target models.");
    }
    state.pendingWoundAllocation = {
      source: "shooting",
      attackerId: "unit-1",
      targetId: "unit-7",
      controllerPlayerId: target.ownerId,
      reason: "test allocation",
      pendingWounds: [
        { ap: 5, instantDeath: false },
        { ap: 5, instantDeath: false }
      ],
      allocationPool: [
        { unitId: "unit-7", modelId: firstModelId },
        { unitId: "unit-7", modelId: secondModelId }
      ],
      allocatedModelRefs: [{ unitId: "unit-7", modelId: firstModelId }]
    };

    const illegalSecond = applyAction(state, { type: "AllocateWound", targetId: "unit-7", modelId: firstModelId }, rng);
    expect(illegalSecond.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "AllocateWound must follow one-model-per-pass round-robin allocation."
    });
  });

  test("failed wound stays on the exact allocated model even if another identical model is already wounded", () => {
    const rng = fixedRng([0]);
    const state = createInitialState(219);
    const target = state.units["unit-7"];
    if (!target) {
      throw new Error("Expected unit-7 to exist.");
    }
    target.models = target.models.slice(0, 2);
    target.modelsRemaining = 2;
    target.models[0] = { ...target.models[0], woundsRemaining: 1 };
    recenterUnitFromModels(state, "unit-7");

    const woundedModelId = target.models[0]?.id;
    const healthyModelId = target.models[1]?.id;
    if (!woundedModelId || !healthyModelId) {
      throw new Error("Expected two target models.");
    }
    state.pendingWoundAllocation = {
      source: "shooting",
      attackerId: "unit-1",
      targetId: "unit-7",
      controllerPlayerId: target.ownerId,
      reason: "test allocation",
      pendingWounds: [{ ap: 5, instantDeath: false }],
      allocationPool: [
        { unitId: "unit-7", modelId: woundedModelId },
        { unitId: "unit-7", modelId: healthyModelId }
      ],
      allocatedModelRefs: []
    };

    const resolved = applyAction(state, { type: "AllocateWound", targetId: "unit-7", modelId: healthyModelId }, rng);
    expect(resolved.nextState.pendingWoundAllocation).toBe(null);
    const casualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> =>
        event.type === "ModelCasualtiesAllocated" && event.targetId === "unit-7"
    );
    expect(casualties?.removedModelIds).toEqual([]);
    expect(resolved.nextState.units["unit-7"]?.modelsRemaining).toBe(2);
    const healthyAfter = resolved.nextState.units["unit-7"]?.models.find((model) => model.id === healthyModelId);
    const woundedAfter = resolved.nextState.units["unit-7"]?.models.find((model) => model.id === woundedModelId);
    expect(healthyAfter?.woundsRemaining).toBe(1);
    expect(woundedAfter?.woundsRemaining).toBe(1);
  });

  test("instant death removes the exact allocated model", () => {
    const rng = fixedRng([0]);
    const state = createInitialState(220);
    const target = state.units["unit-7"];
    if (!target) {
      throw new Error("Expected unit-7 to exist.");
    }
    target.models = target.models.slice(0, 3);
    target.modelsRemaining = 3;
    target.models[0] = { ...target.models[0], woundsRemaining: 1 };
    recenterUnitFromModels(state, "unit-7");

    const woundedModelId = target.models[0]?.id;
    const unwoundedModelId = target.models[1]?.id;
    if (!woundedModelId || !unwoundedModelId) {
      throw new Error("Expected wounded and unwounded models.");
    }
    state.pendingWoundAllocation = {
      source: "shooting",
      attackerId: "unit-1",
      targetId: "unit-7",
      controllerPlayerId: target.ownerId,
      reason: "test allocation",
      pendingWounds: [{ ap: 5, instantDeath: true }],
      allocationPool: target.models.map((model) => ({ unitId: "unit-7", modelId: model.id })),
      allocatedModelRefs: []
    };

    const resolved = applyAction(state, { type: "AllocateWound", targetId: "unit-7", modelId: woundedModelId }, rng);
    const casualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> =>
        event.type === "ModelCasualtiesAllocated" && event.targetId === "unit-7"
    );
    expect(casualties?.removedModelIds.includes(woundedModelId)).toBe(true);
    expect(casualties?.removedModelIds.includes(unwoundedModelId)).toBe(false);
  });

  test("single-model target resolves wounds immediately without allocation handoff", () => {
    const rng = fixedRng([5, 5, 5, 5]);
    let state = createInitialState(219);
    state = applyAction(state, { type: "EndPhase" }, createRng(219)).nextState;
    const target = state.units["unit-3"];
    if (!target) {
      throw new Error("Expected unit-3 to exist.");
    }
    target.models = target.models.slice(0, 1);
    target.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-3");

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);

    expect(resolved.nextState.pendingWoundAllocation).toBe(null);
    expect(resolved.events.some((event) => event.type === "WoundAllocationPending")).toBe(false);
    expect(resolved.events.some((event) => event.type === "SavesResolved")).toBe(true);
    expect(resolved.events.some((event) => event.type === "ModelCasualtiesAllocated")).toBe(true);
  });

  test("homogeneous unit with one already-wounded model resolves without allocation handoff", () => {
    const rng = fixedRng([5, 5, 5, 0, 0]);
    let state = createInitialState(220);
    state = applyAction(state, { type: "EndPhase" }, createRng(220)).nextState;
    setUnitPos(state, "unit-1", { x: 12, y: 12 });
    setUnitPos(state, "unit-7", { x: 17, y: 12 });
    const target = state.units["unit-7"];
    if (!target || target.models.length < 3) {
      throw new Error("Expected unit-7 to have at least three models.");
    }
    target.models = target.models.slice(0, 3);
    target.modelsRemaining = 3;
    target.models[0] = { ...target.models[0], woundsRemaining: 1 };
    const woundedModelId = target.models[0].id;
    recenterUnitFromModels(state, "unit-7");

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-7" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    expect(resolved.nextState.pendingWoundAllocation).toBe(null);
    expect(resolved.events.some((event) => event.type === "WoundAllocationPending")).toBe(false);
    const casualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> => event.type === "ModelCasualtiesAllocated"
    );
    expect(casualties?.removedModelIds.includes(woundedModelId)).toBe(true);
  });

  test("homogeneous multi-wound unit resolves saves/casualties without wound-allocation handoff", () => {
    const rng = fixedRng([5, 5, 1, 1, 5, 5, 0, 0]);
    const { state } = toShootingPhase(223);
    const attacker = state.units["unit-5"];
    const target = state.units["unit-8"];
    if (!attacker || !target) {
      throw new Error("Expected unit-5 and unit-8 to exist.");
    }
    attacker.models = attacker.models.slice(0, 2);
    attacker.modelsRemaining = 2;
    recenterUnitFromModels(state, "unit-5");
    target.models = target.models.slice(0, 3);
    target.modelsRemaining = 3;
    recenterUnitFromModels(state, "unit-8");
    setUnitPos(state, "unit-5", { x: 12, y: 12 });
    setUnitPos(state, "unit-8", { x: 30, y: 12 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-5", targetId: "unit-8" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-5" }, rng);

    expect(resolved.nextState.pendingWoundAllocation).toBe(null);
    expect(resolved.events.some((event) => event.type === "WoundAllocationPending")).toBe(false);
    expect(resolved.events.some((event) => event.type === "WoundAllocated")).toBe(false);
    const casualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> =>
        event.type === "ModelCasualtiesAllocated" && event.targetId === "unit-8"
    );
    expect(casualties?.removedModelIds.length).toBe(1);
  });

  test("shooting vs vehicles uses front/side/rear armor based on facing arcs", () => {
    const scenarios: Array<{
      attackerPos: { x: number; y: number };
      expectedFacing: "front" | "side" | "rear";
      expectedArmor: number;
      expectedPenetratingHits: number;
    }> = [
      { attackerPos: { x: 18, y: 12 }, expectedFacing: "front", expectedArmor: 12, expectedPenetratingHits: 0 },
      { attackerPos: { x: 12, y: 18 }, expectedFacing: "side", expectedArmor: 11, expectedPenetratingHits: 1 },
      { attackerPos: { x: 6, y: 12 }, expectedFacing: "rear", expectedArmor: 10, expectedPenetratingHits: 1 }
    ];

    for (let i = 0; i < scenarios.length; i += 1) {
      const scenario = scenarios[i];
      if (!scenario) {
        continue;
      }
      const { state } = toShootingPhase(330 + i);
      const rng = fixedRng([2, 3, 0]);
      const target = state.units["unit-3"];
      if (!target) {
        throw new Error("Expected unit-3 to exist.");
      }
      setUnitPos(state, "unit-6", scenario.attackerPos);
      setUnitPos(state, "unit-3", { x: 12, y: 12 });
      target.facingRadians = 0;
      target.vehicleArmor = { front: 12, side: 11, rear: 10 };
      target.vehicleState = {
        openTopped: false,
        isWalker: false,
        destroyedMode: null,
        immobilized: false,
        shaken: false,
        stunned: false,
        weapons: ["w_big_shoota"],
        movedInPreviousMovementPhase: 0
      };

      const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
      const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
      const vehicleHit = resolved.events.find(
        (event): event is Extract<Event, { type: "VehicleHitResolved" }> => event.type === "VehicleHitResolved"
      );

      expect(vehicleHit?.facing).toBe(scenario.expectedFacing);
      expect(vehicleHit?.armorValue).toBe(scenario.expectedArmor);
      expect(vehicleHit?.hits).toBe(1);
      expect(vehicleHit?.penetratingHits).toBe(scenario.expectedPenetratingHits);
    }
  });

  test("shooting resolves vehicle penetration and wrecks on damage table", () => {
    const { state } = toShootingPhase(301);
    const rng = fixedRng([2, 2, 3]);
    const target = state.units["unit-3"];
    if (!target) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 14, y: 18 });
    target.vehicleArmor = { front: 10, side: 10, rear: 10 };
    target.vehicleState = {
      openTopped: false,
      isWalker: false,
      destroyedMode: null,
      immobilized: false,
      shaken: false,
      stunned: false,
      weapons: ["w_big_shoota"],
      movedInPreviousMovementPhase: 0
    };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const vehicleHit = resolved.events.find(
      (event): event is Extract<Event, { type: "VehicleHitResolved" }> => event.type === "VehicleHitResolved"
    );
    const vehicleDamage = resolved.events.find(
      (event): event is Extract<Event, { type: "VehicleDamageResolved" }> => event.type === "VehicleDamageResolved"
    );

    expect(vehicleHit?.penetratingHits).toBe(1);
    expect(vehicleDamage?.result).toBe("wrecked");
    expect(resolved.nextState.units["unit-3"]?.modelsRemaining).toBe(0);
    expect(resolved.nextState.units["unit-3"]?.vehicleState?.destroyedMode).toBe("wrecked");
  });

  test("vehicle damage cascades weapon destroyed into immobilized and then wrecked", () => {
    const { state } = toShootingPhase(302);
    const rng = fixedRng([1, 1, 1, 1, 2, 2]);
    const attacker = state.units["unit-1"];
    const target = state.units["unit-3"];
    if (!attacker || !target) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 12, y: 6 });
    attacker.weapon = { id: "w_test_cannon", range: 24, strength: 10, ap: 3, type: "assault", shots: 2 };
    attacker.models = attacker.models.map((model) => ({
      ...model,
      rangedWeapon: { id: "w_test_cannon", range: 24, strength: 10, ap: 3, type: "assault", shots: 2 }
    }));
    target.vehicleArmor = { front: 10, side: 10, rear: 10 };
    target.vehicleState = {
      openTopped: false,
      isWalker: false,
      destroyedMode: null,
      immobilized: false,
      shaken: false,
      stunned: false,
      weapons: [],
      movedInPreviousMovementPhase: 0
    };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const damageEvents = resolved.events.filter(
      (event): event is Extract<Event, { type: "VehicleDamageResolved" }> => event.type === "VehicleDamageResolved"
    );

    expect(damageEvents.map((event) => event.result)).toEqual(["immobilized", "wrecked"]);
    expect(resolved.nextState.units["unit-3"]?.vehicleState?.immobilized).toBe(true);
    expect(resolved.nextState.units["unit-3"]?.vehicleState?.destroyedMode).toBe("wrecked");
  });

  test("declare advance rolls distance and commits unit to non-shooting path", () => {
    const { state } = toShootingPhase(42);
    const rng = fixedRng([2]);

    const declared = applyAction(state, { type: "DeclareAdvance", unitId: "unit-1" }, rng);
    const advance = declared.events.find(
      (event): event is Extract<Event, { type: "AdvanceDeclared" }> => event.type === "AdvanceDeclared"
    );

    expect(advance?.roll).toBe(3);
    expect(declared.nextState.pendingAdvance?.unitId).toBe("unit-1");
    expect(declared.nextState.pendingAdvance?.maxDistance).toBe(3);
    expect(declared.nextState.units["unit-1"]?.status.hasRun).toBe(true);
    expect(declared.nextState.units["unit-1"]?.status.hasShot).toBe(true);

    const shootingAttempt = applyAction(
      declared.nextState,
      { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" },
      rng
    );
    expect(shootingAttempt.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("resolve advance moves up to rolled distance and clears pending advance", () => {
    const { state } = toShootingPhase(43);
    const rng = fixedRng([5]);
    const declared = applyAction(state, { type: "DeclareAdvance", unitId: "unit-1" }, rng);
    const resolved = applyAction(
      declared.nextState,
      { type: "ResolveAdvance", unitId: "unit-1", to: { x: 0, y: 6 } },
      rng
    );
    const moved = resolved.events.find((event): event is Extract<Event, { type: "UnitMoved" }> => event.type === "UnitMoved");

    expect(moved).toBeTruthy();
    expect(moved?.movedDistance).toBeCloseTo(6, 5);
    expect(resolved.nextState.pendingAdvance).toBe(null);
    expect(resolved.nextState.units["unit-1"]?.status.hasMoved).toBe(true);
    expect(resolved.nextState.units["unit-1"]?.status.hasRun).toBe(true);
    expect(resolved.nextState.units["unit-1"]?.status.hasShot).toBe(true);
  });

  test("resolving advance for joined independent character moves host and joined IC together", () => {
    const { state } = toShootingPhase(4301);
    const rng = fixedRng([4]);
    setUnitPos(state, "unit-3", { x: 18, y: 18 });
    setUnitPos(state, "unit-4", { x: 20, y: 18 });
    setUnitPos(state, "unit-2", { x: 10, y: 10 });
    setUnitPos(state, "unit-1", { x: 10.7, y: 10.1 });
    forceJoinIndependentCharacter(state, "unit-1", "unit-2");

    const declared = applyAction(state, { type: "DeclareAdvance", unitId: "unit-1" }, rng);
    const hostBefore = declared.nextState.units["unit-2"]?.pos;
    const icBefore = declared.nextState.units["unit-1"]?.pos;
    if (!hostBefore || !icBefore) {
      throw new Error("Expected joined unit-1 and host unit-2 before resolve advance.");
    }

    const resolved = applyAction(
      declared.nextState,
      { type: "ResolveAdvance", unitId: "unit-1", to: { x: hostBefore.x + 1, y: hostBefore.y } },
      rng
    );
    const rejected = resolved.events.find((event): event is Extract<Event, { type: "ActionRejected" }> => event.type === "ActionRejected");
    expect(rejected).toBeUndefined();

    const hostAfter = resolved.nextState.units["unit-2"];
    const icAfter = resolved.nextState.units["unit-1"];
    if (!hostAfter || !icAfter) {
      throw new Error("Expected joined unit-1 and host unit-2 after resolve advance.");
    }
    const hostDx = hostAfter.pos.x - hostBefore.x;
    const hostDy = hostAfter.pos.y - hostBefore.y;
    const icDx = icAfter.pos.x - icBefore.x;
    const icDy = icAfter.pos.y - icBefore.y;

    expect(icAfter.joinedToUnitId).toBe("unit-2");
    expect((hostAfter.joinedIndependentCharacterIds ?? []).includes("unit-1")).toBe(true);
    expect(hostDx).toBeCloseTo(icDx, 5);
    expect(hostDy).toBeCloseTo(icDy, 5);
    expect(hostAfter.status.hasMoved).toBe(true);
    expect(icAfter.status.hasMoved).toBe(true);
    expect(hostAfter.status.hasRun).toBe(true);
    expect(icAfter.status.hasRun).toBe(true);
    expect(hostAfter.status.hasShot).toBe(true);
    expect(icAfter.status.hasShot).toBe(true);
  });

  test("unit that advanced in shooting cannot declare charge in assault phase", () => {
    const { state } = toShootingPhase(44);
    const rng = fixedRng([0]);

    const declared = applyAction(state, { type: "DeclareAdvance", unitId: "unit-1" }, rng);
    const resolved = applyAction(
      declared.nextState,
      { type: "ResolveAdvance", unitId: "unit-1", to: { x: 7, y: 6 } },
      rng
    );
    const assault = applyAction(resolved.nextState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng);

    expect(charge.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Units that advanced cannot charge this assault phase."
    });
  });

  test("cover is applied when target is in cover terrain", () => {
    const { state, rng } = toShootingPhase(8);
    state.board.features = [{ kind: "cover", rect: { x: 10, y: 4, w: 6, h: 6 }, coverValue: 4 }];
    setUnitPos(state, "unit-3", { x: 12, y: 6 });
    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const declaredEvent = declared.events.find((event) => event.type === "ShootingDeclared");

    expect(declaredEvent && declaredEvent.type === "ShootingDeclared" ? declaredEvent.targetInCover : false).toBe(true);
  });

  test("distance measured for shooting uses nearest model edge-to-edge distance", () => {
    const { state, rng } = toShootingPhase(27);
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 12, y: 6 });
    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const measured = result.events.find((event): event is Extract<Event, { type: "DistanceMeasured" }> => event.type === "DistanceMeasured");

    expect(measured).toBeTruthy();
    expect((measured?.distance ?? 999) < 12).toBe(true);
  });

  test("line of sight blocked by terrain rejects declaration", () => {
    const { state, rng } = toShootingPhase(9);
    state.board.features = [{ kind: "blocking", rect: { x: 8, y: 5, w: 2, h: 2 } }];

    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("shooting cannot target a unit locked in close combat", () => {
    const { state, rng } = toShootingPhase(22);
    if (!state.units["unit-3"] || !state.units["unit-1"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].engagedWith = ["unit-1"];

    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("rapid fire uses two shots at 12 inches or less", () => {
    const { state, rng } = toShootingPhase(10);
    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);

    const toHit = resolved.events.find((event) => event.type === "ToHitResolved");
    expect(toHit && toHit.type === "ToHitResolved" ? toHit.shots : 0).toBe(2);
  });

  test("twin-linked weapons reroll failed to-hit rolls", () => {
    const rng = fixedRng([0, 5, 0]);
    let state = advanceToMovementForOwner(createInitialState(217), rng, "player-2");
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-8"] || !state.units["unit-1"]) {
      throw new Error("Expected unit-8 and unit-1 to exist.");
    }
    const firstDeffkoptaModel = state.units["unit-8"].models[0];
    if (!firstDeffkoptaModel) {
      throw new Error("Expected a deffkopta model.");
    }

    setUnitPos(state, "unit-8", { x: 18, y: 6 });
    setUnitPos(state, "unit-1", { x: 12, y: 6 });
    state.units["unit-8"].models = [{ ...firstDeffkoptaModel }];
    state.units["unit-8"].modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-8");

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-8", targetId: "unit-1" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-8" }, rng);
    const toHit = resolved.events.find(
      (event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved"
    );
    const reroll = resolved.events.find(
      (event): event is Extract<Event, { type: "DiceRolled" }> =>
        event.type === "DiceRolled" && event.stage === "to_hit_reroll_misses"
    );

    expect(toHit?.shots).toBe(1);
    expect(toHit?.hits).toBe(1);
    expect(reroll?.rolls).toEqual([6]);
    expect(reroll?.threshold).toBe(5);
  });

  test("rapid fire at over 12 inches requires attacker to remain stationary", () => {
    const { state, rng } = toShootingPhase(210);
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.hasMoved = true;
    setUnitPos(state, "unit-3", { x: 25, y: 6 });

    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected", reason: "Weapon cannot fire in current state." });
  });

  test("rapid fire stationary at over 12 inches fires once up to 24 inches", () => {
    const { state, rng } = toShootingPhase(211);
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.hasMoved = false;
    setUnitPos(state, "unit-3", { x: 25, y: 6 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const toHit = resolved.events.find(
      (event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved"
    );

    expect(toHit?.shots).toBe(1);
  });

  test("unit that fired rapid fire weapon cannot declare charge", () => {
    const rng = createRng(212);
    let state = createInitialState(212);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-3", { x: 12, y: 6 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const assault = applyAction(finalState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng);

    expect(charge.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Units that fired rapid fire weapons cannot charge this assault phase."
    });
  });

  test("tactical squad can switch to pistols and remain eligible to charge", () => {
    const rng = createRng(213);
    let state = createInitialState(213);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-2", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 12.5, y: 8 });

    const switched = applyAction(state, { type: "SetUnitShootingMode", unitId: "unit-2", mode: "sidearm" }, rng);
    expect(switched.events.some((event) => event.type === "UnitShootingModeSet")).toBe(true);

    const declared = applyAction(switched.nextState, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-2", rng);
    const assault = applyAction(finalState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);

    expect(charge.events.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(charge.events.some((event) => event.type === "ChargeDeclared")).toBe(true);
  });

  test("tactical missile launcher fires in rapid fire mode but is skipped in assault mode", () => {
    const unitPos = { x: 8.5, y: 8 };
    const targetPos = { x: 18, y: 8 };

    const rapid = toShootingPhase(214);
    if (!rapid.state.units["unit-2"] || !rapid.state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(rapid.state, "unit-2", unitPos);
    setUnitPos(rapid.state, "unit-3", targetPos);
    rapid.state.units["unit-2"].status.hasMoved = false;

    const rapidDeclared = applyAction(rapid.state, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rapid.rng);
    const rapidResolved = applyAction(rapidDeclared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, rapid.rng);
    const rapidMissileTemplate = rapidResolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> =>
        event.type === "TemplateResolved" && event.weaponId === "w_missile_launcher_frag"
    );
    expect(rapidMissileTemplate).toBeDefined();

    const assault = toShootingPhase(215);
    if (!assault.state.units["unit-2"] || !assault.state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(assault.state, "unit-2", unitPos);
    setUnitPos(assault.state, "unit-3", targetPos);
    assault.state.units["unit-2"].status.hasMoved = false;
    const switched = applyAction(assault.state, { type: "SetUnitShootingMode", unitId: "unit-2", mode: "sidearm" }, assault.rng);
    const assaultDeclared = applyAction(switched.nextState, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, assault.rng);
    const assaultResolved = applyAction(assaultDeclared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, assault.rng);
    const assaultMissileTemplate = assaultResolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> =>
        event.type === "TemplateResolved" && event.weaponId === "w_missile_launcher_frag"
    );
    expect(assaultMissileTemplate).toBeUndefined();
  });

  test("tactical missile launcher profile can be switched to krak from inventory state", () => {
    const { state, rng } = toShootingPhase(2160);
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-2", { x: 4, y: 8 });
    setUnitPos(state, "unit-3", { x: 34, y: 8 });
    state.units["unit-2"].status.hasMoved = false;

    const switched = applyAction(
      state,
      { type: "SetUnitWeaponProfile", unitId: "unit-2", slotId: "w_missile_launcher", profileId: "krak" },
      rng
    );
    expect(switched.events).toContainEqual({
      type: "UnitWeaponProfileSet",
      unitId: "unit-2",
      slotId: "w_missile_launcher",
      profileId: "krak"
    });

    const declared = applyAction(switched.nextState, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rng);
    const declaredEvent = declared.events.find(
      (event): event is Extract<Event, { type: "ShootingDeclared" }> =>
        event.type === "ShootingDeclared" && event.weaponId === "w_missile_launcher_krak"
    );
    expect(declaredEvent?.weaponId).toBe("w_missile_launcher_krak");

    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, rng);
    const krakTemplate = resolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> =>
        event.type === "TemplateResolved" && event.weaponId === "w_missile_launcher_krak"
    );
    const fragTemplate = resolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> =>
        event.type === "TemplateResolved" && event.weaponId === "w_missile_launcher_frag"
    );
    expect(krakTemplate).toBeUndefined();
    expect(fragTemplate).toBeUndefined();
  });

  test("tactical flamer still fires in assault mode when target is in range", () => {
    const { state, rng } = toShootingPhase(216);
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-2", { x: 9, y: 8 });
    setUnitPos(state, "unit-3", { x: 13, y: 8 });

    const switched = applyAction(state, { type: "SetUnitShootingMode", unitId: "unit-2", mode: "sidearm" }, rng);
    const declared = applyAction(switched.nextState, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, rng);
    const flamerTemplate = resolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> =>
        event.type === "TemplateResolved" && event.weaponId === "w_flamer"
    );

    expect(flamerTemplate).toBeDefined();
  });

  test("mixed tactical volley emits one shooting declared event per weapon profile", () => {
    const { state, rng } = toShootingPhase(2161);
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-2", { x: 9, y: 8 });
    setUnitPos(state, "unit-3", { x: 13, y: 8 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rng);
    const declaredEvents = declared.events.filter(
      (event): event is Extract<Event, { type: "ShootingDeclared" }> => event.type === "ShootingDeclared"
    );
    const weaponIds = new Set(declaredEvents.map((event) => event.weaponId));

    expect(declaredEvents.length).toBeGreaterThan(1);
    expect(weaponIds.has("w_boltgun")).toBe(true);
    expect(weaponIds.has("w_flamer")).toBe(true);
  });

  test("flame template weapons emit template resolution and auto-hit by footprint", () => {
    const { state, rng } = toShootingPhase(25);
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    const flamerModel = state.units["unit-2"].models.find((model) => model.rangedWeapon?.id === "w_flamer");
    if (!flamerModel?.rangedWeapon) {
      throw new Error("Expected tactical flamer model to exist.");
    }
    flamerModel.rangedWeapon.range = 30;
    flamerModel.rangedWeapon.template = { kind: "flame", radius: 1 };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, rng);
    const template = resolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> => event.type === "TemplateResolved"
    );

    expect(template?.templateKind).toBe("flame");
    expect((template?.hits ?? 0) > 0).toBe(true);
  });

  test("blast weapons scatter deterministically and emit template event", () => {
    const { state } = toShootingPhase(26);
    const rng = fixedRng([5, 5, 0, 0, 0, 0, 0, 0, 0]);
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.board.features = [];
    state.units["unit-1"].weapon = {
      id: "w_test_frag",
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
    state.units["unit-1"].status.hasMoved = false;

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const template = resolved.events.find(
      (event): event is Extract<Event, { type: "TemplateResolved" }> => event.type === "TemplateResolved"
    );

    expect(template?.templateKind).toBe("blast");
    expect((template?.scatterDistance ?? 0) > 0).toBe(true);
  });

  test("heavy weapon cannot fire if attacker moved", () => {
    const { state, rng } = toShootingPhase(11);
    const attacker = state.units["unit-1"];
    if (!attacker) {
      throw new Error("Expected unit-1 to exist.");
    }

    attacker.weapon.type = "heavy";
    attacker.weapon.shots = 3;
    attacker.status.hasMoved = true;

    const result = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("walker can fire heavy weapon after moving", () => {
    const { state, rng } = toShootingPhase(317);
    if (!state.units["unit-6"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-6 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    setUnitPos(state, "unit-3", { x: 14, y: 10 });
    state.units["unit-6"].status.hasMoved = true;
    if (state.units["unit-6"].vehicleState) {
      state.units["unit-6"].vehicleState.movedInPreviousMovementPhase = 5.5;
    }

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const toHit = resolved.events.find(
      (event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved"
    );

    expect(declared.events.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(toHit?.shots).toBe(1);
  });

  test("walker fires all mounted ranged weapons in one shooting attack", () => {
    const { state, rng } = toShootingPhase(318);
    const dread = state.units["unit-6"];
    if (!dread || !state.units["unit-3"] || !dread.models[0] || !dread.vehicleState) {
      throw new Error("Expected dreadnought and target to exist.");
    }
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    setUnitPos(state, "unit-3", { x: 14, y: 10 });
    dread.models[0].rangedWeapon = {
      id: "w_test_storm_bolter",
      range: 24,
      strength: 4,
      ap: 5,
      type: "assault",
      shots: 2
    };
    dread.vehicleState.weapons = ["w_multi_melta", "w_test_storm_bolter", "mw_dread_ccw"];
    dread.status.hasMoved = true;
    dread.vehicleState.movedInPreviousMovementPhase = 5.5;

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const toHit = resolved.events.find(
      (event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved"
    );

    expect(declared.events.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(toHit?.shots).toBe(3);
  });

  test("walker pivots to face declared shooting target", () => {
    const { state, rng } = toShootingPhase(319);
    const dread = state.units["unit-6"];
    if (!dread || !state.units["unit-3"]) {
      throw new Error("Expected unit-6 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-6", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 10, y: 15 });

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const facing = declared.nextState.units["unit-6"]?.facingRadians;

    expect(facing).toBeCloseTo(Math.PI / 2, 5);
  });

  test("walker can declare charge after firing rapid fire weapon if charging same target", () => {
    const rng = createRng(320);
    let state = createInitialState(320);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-6"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-6 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-6", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 12.5, y: 10 });
    state.units["unit-6"].weapon = { id: "w_test_walker_rf", range: 24, strength: 4, ap: 5, type: "rapid_fire", shots: 1 };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);
    const assault = applyAction(finalState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-6", targetId: "unit-3" }, rng);

    expect(charge.events.some((event) => event.type === "ChargeDeclared")).toBe(true);
  });

  test("unit can only charge the unit it fired at", () => {
    const rng = createRng(321);
    let state = createInitialState(321);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-6"] || !state.units["unit-3"] || !state.units["unit-4"]) {
      throw new Error("Expected unit-6, unit-3 and unit-4 to exist.");
    }
    setUnitPos(state, "unit-6", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 12.5, y: 10 });
    setUnitPos(state, "unit-4", { x: 11.5, y: 12 });
    state.units["unit-6"].weapon = { id: "w_test_walker_rf", range: 24, strength: 4, ap: 5, type: "rapid_fire", shots: 1 };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);
    const assault = applyAction(finalState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-6", targetId: "unit-4" }, rng);

    expect(charge.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Units that fired may only assault the unit they shot this turn."
    });
  });

  test("non-walker can only charge the unit it fired at", () => {
    const rng = createRng(322);
    let state = createInitialState(322);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-1"] || !state.units["unit-3"] || !state.units["unit-4"]) {
      throw new Error("Expected unit-1, unit-3 and unit-4 to exist.");
    }
    setUnitPos(state, "unit-1", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 12.5, y: 10 });
    setUnitPos(state, "unit-4", { x: 11.5, y: 12 });
    state.units["unit-1"].weapon = { id: "w_test_pistol", range: 12, strength: 4, ap: 5, type: "assault", shots: 1 };

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const assault = applyAction(finalState, { type: "EndPhase" }, rng).nextState;
    const charge = applyAction(assault, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" }, rng);

    expect(charge.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Units that fired may only assault the unit they shot this turn."
    });
  });

  test("failed morale after 25% casualties causes fallback move at end of phase", () => {
    let state = createInitialState(13);
    state = applyAction(state, { type: "EndPhase" }, createRng(13)).nextState;
    state.board.features = [];
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 4);
    state.units["unit-3"].modelsRemaining = 4;
    state.phaseStartModelsRemaining["unit-3"] = 4;
    const rng = fixedRng([5, 5, 5, 5, 5, 5]);

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { resolved, finalState } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const endedPhase = applyAction(finalState, { type: "EndPhase" }, rng);

    expect(resolved.events.some((event) => event.type === "MoraleTested")).toBe(false);
    expect(resolved.events.some((event) => event.type === "FallbackMoved")).toBe(false);
    expect(endedPhase.events.some((event) => event.type === "MoraleTested")).toBe(true);
    expect(endedPhase.events.some((event) => event.type === "FallbackMoved")).toBe(true);
    expect(endedPhase.nextState.units["unit-3"]?.status.fallingBack).toBe(true);
  });

  test("fleeing unit is destroyed when end-phase shooting morale fallback carries a model beyond table edge", () => {
    let state = createInitialState(32);
    state = applyAction(state, { type: "EndPhase" }, createRng(32)).nextState;
    state.board.features = [];
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-1", { x: state.board.width - 6, y: 6 });
    setUnitPos(state, "unit-3", { x: state.board.width - 0.4, y: 6 });
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 4);
    state.units["unit-3"].modelsRemaining = 4;
    state.phaseStartModelsRemaining["unit-3"] = 4;
    const rng = fixedRng([5, 5, 5, 5, 5, 5]);

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { resolved, finalState } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const endedPhase = applyAction(finalState, { type: "EndPhase" }, rng);
    const targetAfter = endedPhase.nextState.units["unit-3"];
    if (!targetAfter) {
      throw new Error("Expected unit-3 to exist after shooting.");
    }

    expect(resolved.events.some((event) => event.type === "FallbackMoved")).toBe(false);
    expect(endedPhase.events.some((event) => event.type === "FallbackMoved")).toBe(true);
    expect(endedPhase.events.some((event) => event.type === "CasualtiesApplied" && event.targetId === "unit-3")).toBe(true);
    expect(targetAfter.modelsRemaining).toBe(0);
    expect(targetAfter.models.length).toBe(0);
    expect(targetAfter.status.fallingBack).toBe(false);
  });

  test("fallback move still avoids blocking terrain and other units", () => {
    const rng = fixedRng([5, 5, 5, 5]);
    const state = createInitialState(32001);
    state.phase = "shooting";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }

    setUnitPos(state, "unit-3", { x: 20, y: 6 });
    setUnitPos(state, "unit-1", { x: 32, y: 6 });
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 5);
    state.units["unit-3"].modelsRemaining = 5;
    state.phaseStartModelsRemaining["unit-3"] = 8;
    state.board.features = [{ kind: "blocking", rect: { x: 31, y: 4.8, w: 2.4, h: 2.4 } }];

    const endedPhase = applyAction(state, { type: "EndPhase" }, rng);
    const fallback = endedPhase.events.find(
      (event): event is Extract<Event, { type: "FallbackMoved" }> => event.type === "FallbackMoved" && event.unitId === "unit-3"
    );
    const fleeing = endedPhase.nextState.units["unit-3"];
    const enemy = endedPhase.nextState.units["unit-1"];
    if (!fallback || !fleeing || !enemy) {
      throw new Error("Expected fallback event and units after end phase.");
    }

    expect(fallback.distance).toBeLessThanOrEqual(12 + 1e-6);
    for (const model of fleeing.models) {
      expect(circleIntersectsRect(model.pos, model.baseRadius, state.board.features[0]!.rect)).toBe(false);
      expect(modelEdgeDistanceToUnit(model, enemy)).toBeGreaterThanOrEqual(1 - 1e-6);
    }
  });

  test("25% casualty morale is aggregated across the full phase", () => {
    let state = createInitialState(41);
    state = applyAction(state, { type: "EndPhase" }, createRng(41)).nextState;
    state.board.features = [];
    if (!state.units["unit-1"] || !state.units["unit-3"] || !state.units["unit-6"]) {
      throw new Error("Expected unit-1, unit-3, and unit-6 to exist.");
    }

    state.units["unit-1"].weapon = { id: "w_test_single_1", range: 48, strength: 10, ap: 1, type: "heavy", shots: 1 };
    state.units["unit-6"].weapon = { id: "w_test_single_2", range: 48, strength: 10, ap: 1, type: "heavy", shots: 1 };
    state.units["unit-1"].status.hasMoved = false;
    state.units["unit-6"].status.hasMoved = false;
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 8);
    state.units["unit-3"].modelsRemaining = 8;
    state.phaseStartModelsRemaining["unit-3"] = 8;
    setUnitPos(state, "unit-6", { x: 9, y: 9 });
    setUnitPos(state, "unit-3", { x: 12, y: 7 });

    const rng = fixedRng([5, 5, 5, 5, 5, 5]);

    const firstDeclared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const firstShot = resolveShootingWithAllocation(firstDeclared.nextState, "unit-1", rng);
    const secondDeclared = applyAction(
      firstShot.finalState,
      { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" },
      rng
    );
    const secondShot = resolveShootingWithAllocation(secondDeclared.nextState, "unit-6", rng);
    const endedPhase = applyAction(secondShot.finalState, { type: "EndPhase" }, rng);
    const morale = endedPhase.events.find(
      (event): event is Extract<Event, { type: "MoraleTested" }> => event.type === "MoraleTested" && event.unitId === "unit-3"
    );

    expect(firstShot.resolved.events.some((event) => event.type === "MoraleTested")).toBe(false);
    expect(secondShot.resolved.events.some((event) => event.type === "MoraleTested")).toBe(false);
    expect(secondShot.finalState.units["unit-3"]?.modelsRemaining).toBe(6);
    expect(morale?.trigger).toBe("casualties");
    expect(morale?.passed).toBe(false);
    expect(endedPhase.events.some((event) => event.type === "FallbackMoved" && event.unitId === "unit-3")).toBe(true);
  });

  test("regroup test runs at start of movement for falling back active player", () => {
    const rng = fixedRng([0, 0]);
    const state = createInitialState(14);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    state.units["unit-3"].status.fallingBack = true;

    const result = applyAction(state, { type: "EndPhase" }, rng);
    expect(result.nextState.phase).toBe("movement");
    expect(result.nextState.activePlayerId).toBe("player-2");
    expect(result.events.some((event) => event.type === "RegroupTested")).toBe(true);
    expect(result.events.some((event) => event.type === "Regrouped")).toBe(true);
    expect(result.nextState.units["unit-3"]?.status.fallingBack).toBe(false);
  });

  test("joined unit regroup uses highest leadership and resolves once as a single unit", () => {
    const rng = fixedRng([3, 3]);
    const state = createInitialState(14014);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-3", { x: 14, y: 10 });
    setUnitPos(state, "unit-4", { x: 14.7, y: 10.2 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");
    state.units["unit-3"].status.fallingBack = true;
    state.units["unit-4"].status.fallingBack = true;
    state.units["unit-4"].leadership = 10;
    state.units["unit-4"].models = state.units["unit-4"].models.map((model) => ({ ...model, leadership: 10 }));

    const result = applyAction(state, { type: "EndPhase" }, rng);
    const regroupEvents = result.events.filter(
      (event): event is Extract<Event, { type: "RegroupTested" }> => event.type === "RegroupTested"
    );

    expect(result.nextState.phase).toBe("movement");
    expect(result.nextState.activePlayerId).toBe("player-2");
    expect(regroupEvents.length).toBe(1);
    expect(regroupEvents[0]?.unitId).toBe("unit-3");
    expect(regroupEvents[0]?.leadership).toBe(10);
    expect(regroupEvents[0]?.passed).toBe(true);
    expect(result.events.some((event) => event.type === "Regrouped" && event.unitId === "unit-3")).toBe(true);
    expect(result.events.some((event) => event.type === "FallbackMoved" && event.unitId === "unit-3")).toBe(false);
    expect(result.nextState.units["unit-3"]?.status.fallingBack).toBe(false);
    expect(result.nextState.units["unit-4"]?.status.fallingBack).toBe(false);
    expect(result.nextState.units["unit-4"]?.joinedToUnitId).toBe("unit-3");
  });

  test("casualty morale uses highest leadership from joined independent character", () => {
    const rng = fixedRng([3, 4]);
    const state = createInitialState(14015);
    state.phase = "shooting";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-3", { x: 14, y: 10 });
    setUnitPos(state, "unit-4", { x: 14.7, y: 10.2 });
    forceJoinIndependentCharacter(state, "unit-4", "unit-3");
    state.units["unit-4"].leadership = 10;
    state.units["unit-4"].models = state.units["unit-4"].models.map((model) => ({ ...model, leadership: 10 }));
    state.phaseStartModelsRemaining["unit-3"] = 20;
    state.phaseStartModelsRemaining["unit-4"] = 1;
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 14);
    state.units["unit-3"].modelsRemaining = 14;

    const endedPhase = applyAction(state, { type: "EndPhase" }, rng);
    const morale = endedPhase.events.find(
      (event): event is Extract<Event, { type: "MoraleTested" }> => event.type === "MoraleTested" && event.unitId === "unit-3"
    );

    expect(morale).toBeTruthy();
    expect(morale?.trigger).toBe("casualties");
    expect(morale?.leadership).toBe(10);
    expect(morale?.passed).toBe(true);
    expect(endedPhase.events.some((event) => event.type === "FallbackMoved" && event.unitId === "unit-3")).toBe(false);
    expect(endedPhase.nextState.units["unit-3"]?.status.fallingBack).toBe(false);
    expect(endedPhase.nextState.units["unit-4"]?.status.fallingBack).toBe(false);
  });

  test("fleeing unit is destroyed when failed regroup fallback crosses table edge", () => {
    const rng = fixedRng([5, 5, 5, 5]);
    const state = createInitialState(34);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: state.board.width - 0.4, y: 8 });
    state.units["unit-3"].status.fallingBack = true;

    const result = applyAction(state, { type: "EndPhase" }, rng);
    const unit3 = result.nextState.units["unit-3"];
    if (!unit3) {
      throw new Error("Expected unit-3 after regroup fallback.");
    }

    expect(result.events.some((event) => event.type === "RegroupTested")).toBe(true);
    expect(result.events.some((event) => event.type === "FallbackMoved")).toBe(true);
    expect(result.events.some((event) => event.type === "CasualtiesApplied" && event.targetId === "unit-3")).toBe(true);
    expect(unit3.modelsRemaining).toBe(0);
    expect(unit3.models.length).toBe(0);
    expect(unit3.status.fallingBack).toBe(false);
  });

  test("assault declaration and charge resolution emits events", () => {
    const rng = createRng(15);
    let state = createInitialState(15);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 11, y: 6 });

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-1" }, rng);
    const chargeResolved = resolved.events.find(
      (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
    );

    expect(declared.events.some((event) => event.type === "ChargeDeclared")).toBe(true);
    expect(chargeResolved?.success).toBe(true);
    expect(resolved.nextState.pendingMelee).toBe(null);
    expect(resolved.nextState.assaultSubphase).toBe("charge");
    expect(resolved.nextState.units["unit-1"]?.engagedWith.includes("unit-3")).toBe(true);
    expect(resolved.nextState.units["unit-3"]?.engagedWith.includes("unit-1")).toBe(true);
  });

  test("ending charge subphase runs defender reaction and enters fight subphase", () => {
    const rng = createRng(151);
    let state = createInitialState(151);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-1", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 13.5, y: 8 });

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-1" }, rng);
    const transitioned = applyAction(resolved.nextState, { type: "EndPhase" }, rng);

    expect(transitioned.nextState.phase).toBe("assault");
    expect(transitioned.nextState.assaultSubphase).toBe("fight");
    expect(
      transitioned.events.some(
        (event) =>
          event.type === "AssaultSubphaseChanged" &&
          event.fromSubphase === "charge" &&
          event.toSubphase === "defender_reaction"
      )
    ).toBe(true);
    expect(
      transitioned.events.some(
        (event) =>
          event.type === "AssaultSubphaseChanged" &&
          event.fromSubphase === "defender_reaction" &&
          event.toSubphase === "fight"
      )
    ).toBe(true);
  });

  test("fight subphase cannot end while active player has unresolved fights", () => {
    const rng = createRng(152);
    const state = createInitialState(152);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].status.hasFought = false;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].engagedWith = ["unit-1"];

    const result = applyAction(state, { type: "EndPhase" }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("assault charge subphase is skipped at entry when no legal charges exist", () => {
    const rng = createRng(153);
    let state = createInitialState(153);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    for (const unit of Object.values(state.units)) {
      if (unit.ownerId === state.activePlayerId) {
        unit.status.hasCharged = true;
      }
    }

    const result = applyAction(state, { type: "EndPhase" }, rng);

    expect(result.nextState.phase).toBe("movement");
    expect(result.nextState.assaultSubphase).toBe(null);
    expect(
      result.events.some(
        (event) =>
          event.type === "AssaultSubphaseChanged" &&
          event.fromSubphase === "charge" &&
          event.toSubphase === "defender_reaction"
      )
    ).toBe(true);
    expect(
      result.events.some((event) => event.type === "PhaseChanged" && event.fromPhase === "shooting" && event.toPhase === "assault")
    ).toBe(true);
    expect(
      result.events.some((event) => event.type === "PhaseChanged" && event.fromPhase === "assault" && event.toPhase === "movement")
    ).toBe(true);
  });

  test("assault fight subphase is entered directly at entry when no legal charges but locked fights exist", () => {
    const rng = createRng(154);
    let state = createInitialState(154);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    for (const unit of Object.values(state.units)) {
      if (unit.ownerId === state.activePlayerId) {
        unit.status.hasCharged = true;
      }
    }
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].engagedWith = ["unit-1"];

    const result = applyAction(state, { type: "EndPhase" }, rng);

    expect(result.nextState.phase).toBe("assault");
    expect(result.nextState.assaultSubphase).toBe("fight");
  });

  test("resolve melee performs automatic pile-in when combat remains locked", () => {
    const rng = fixedRng(new Array<number>(256).fill(0));
    const state = createInitialState(50);
    state.phase = "assault";
    state.activePlayerId = "player-1";

    setUnitPos(state, "unit-2", { x: 10, y: 12 });
    setUnitPos(state, "unit-3", { x: 14.2, y: 12 });
    shiftUnitModels(state, "unit-2", (index) => index >= 8, { x: -3.2, y: 0 });
    shiftUnitModels(state, "unit-3", (index) => index >= 10, { x: 3.6, y: 0 });

    const unit2 = state.units["unit-2"];
    const unit3 = state.units["unit-3"];
    if (!unit2 || !unit3) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    unit2.engagedWith = ["unit-3"];
    unit3.engagedWith = ["unit-2"];
    unit2.status.locked = true;
    unit3.status.locked = true;
    unit2.status.hasFought = false;
    unit3.status.hasFought = false;
    state.pendingMelee = { attackerId: "unit-2", defenderId: "unit-3" };

    const unit2BaseContactBefore = baseContactModelIds(unit2, unit3);
    const unit3BaseContactBefore = baseContactModelIds(unit3, unit2);
    expect(unit2BaseContactBefore.size).toBeGreaterThan(0);
    expect(unit2BaseContactBefore.size).toBeLessThan(unit2.models.length);
    expect(unit3BaseContactBefore.size).toBeGreaterThan(0);
    expect(unit3BaseContactBefore.size).toBeLessThan(unit3.models.length);

    const unit2BeforeById = new Map(unit2.models.map((model) => [model.id, { ...model.pos }]));
    const unit3BeforeById = new Map(unit3.models.map((model) => [model.id, { ...model.pos }]));

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-2" }, rng);
    const pileInEvents = result.events.filter(
      (event): event is Extract<Event, { type: "PileInMoved" }> => event.type === "PileInMoved"
    );
    const unit2After = result.nextState.units["unit-2"];
    const unit3After = result.nextState.units["unit-3"];
    if (!unit2After || !unit3After) {
      throw new Error("Expected unit-2 and unit-3 after pile-in.");
    }

    expect(pileInEvents.length).toBeGreaterThan(0);
    expect(pileInEvents.every((event) => event.maxDistance === 6)).toBe(true);
    expect(result.nextState.units[pileInEvents[0]?.unitId ?? ""]?.ownerId).toBe(state.activePlayerId);
    expect(result.nextState.pendingConsolidation).toBe(null);

    const movedUnit2 = unit2After.models.filter((model) => {
      const before = unit2BeforeById.get(model.id);
      return before ? Math.hypot(model.pos.x - before.x, model.pos.y - before.y) > 1e-6 : false;
    });
    const movedUnit3 = unit3After.models.filter((model) => {
      const before = unit3BeforeById.get(model.id);
      return before ? Math.hypot(model.pos.x - before.x, model.pos.y - before.y) > 1e-6 : false;
    });

    for (const model of unit2After.models) {
      if (!unit2BaseContactBefore.has(model.id)) {
        continue;
      }
      const before = unit2BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(1e-6);
    }
    for (const model of unit3After.models) {
      if (!unit3BaseContactBefore.has(model.id)) {
        continue;
      }
      const before = unit3BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(1e-6);
    }

    const movedBaseContactUnit2 = movedUnit2.filter((model) => unit2BaseContactBefore.has(model.id));
    const movedBaseContactUnit3 = movedUnit3.filter((model) => unit3BaseContactBefore.has(model.id));
    expect(movedBaseContactUnit2.length).toBe(0);
    expect(movedBaseContactUnit3.length).toBe(0);

    const movedNonBaseUnit2 = movedUnit2.filter((model) => !unit2BaseContactBefore.has(model.id));
    const movedNonBaseUnit3 = movedUnit3.filter((model) => !unit3BaseContactBefore.has(model.id));
    expect(movedNonBaseUnit2.length + movedNonBaseUnit3.length).toBeGreaterThan(0);

    for (const model of unit2After.models) {
      const before = unit2BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(6.00001);
    }
    for (const model of unit3After.models) {
      const before = unit3BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(6.00001);
    }
  });

  test("charge resolution keeps unit bases in contact without overlap", () => {
    const rng = createRng(18);
    let state = createInitialState(18);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 11, y: 6 });

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-1" }, rng);
    const charger = resolved.nextState.units["unit-1"];
    const target = resolved.nextState.units["unit-3"];
    if (!charger || !target) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }

    let minCenterDistance = Number.POSITIVE_INFINITY;
    for (const cModel of charger.models) {
      for (const tModel of target.models) {
        minCenterDistance = Math.min(minCenterDistance, Math.hypot(cModel.pos.x - tModel.pos.x, cModel.pos.y - tModel.pos.y));
      }
    }
    const minBaseCenter = 0.9;
    expect(minCenterDistance).toBeGreaterThanOrEqual(minBaseCenter - 0.0001);
    expect(minCenterDistance - minBaseCenter).toBeLessThanOrEqual(1.0001);
  });

  test("charge lead model uses nearest available contact when direct lane is blocked by terrain", () => {
    const rng = createRng(188);
    let state = createInitialState(188);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-1"] || !state.units["unit-3"] || !state.units["unit-4"]) {
      throw new Error("Expected unit-1, unit-3 and unit-4 to exist.");
    }

    setUnitPos(state, "unit-1", { x: 8, y: 8 });
    setUnitPos(state, "unit-3", { x: 20, y: 20 });
    setUnitPos(state, "unit-4", { x: 12, y: 8 });
    state.board.features = [
      {
        kind: "blocking",
        rect: {
          x: 9.1,
          y: 7.1,
          w: 1.6,
          h: 0.4
        }
      }
    ];

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-1" }, rng);
    const chargerAfter = resolved.nextState.units["unit-1"];
    const targetAfter = resolved.nextState.units["unit-4"];
    if (!chargerAfter || !targetAfter || !chargerAfter.models[0]) {
      throw new Error("Expected charge participants to exist after charge.");
    }

    const chargeResolved = resolved.events.find(
      (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
    );
    expect(chargeResolved?.success).toBe(true);

    const movedLead = chargerAfter.models[0];
    expect(Math.abs(movedLead.pos.y - 8)).toBeGreaterThan(0.2);
    expect(modelEdgeDistanceToUnit(movedLead, targetAfter)).toBeLessThanOrEqual(0.02);
  });

  test("declare charge is illegal when another unit blocks all base-contact paths", () => {
    const rng = createRng(189);
    let state = createInitialState(189);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    for (const unitId of ["unit-1", "unit-3", "unit-4"] as const) {
      const unit = state.units[unitId];
      if (!unit || !unit.models[0]) {
        throw new Error(`Expected ${unitId} to exist.`);
      }
      unit.models = [{ ...unit.models[0], pos: { ...unit.models[0].pos } }];
      unit.modelsRemaining = 1;
      recenterUnitFromModels(state, unitId);
    }

    setUnitPos(state, "unit-1", { x: 8, y: 8 });
    setUnitPos(state, "unit-4", { x: 12.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 10.3, y: 8 });

    const blocker = state.units["unit-3"]?.models[0];
    const chargerModel = state.units["unit-1"]?.models[0];
    const targetModel = state.units["unit-4"]?.models[0];
    if (!blocker || !chargerModel || !targetModel) {
      throw new Error("Expected blocker, charger and target models.");
    }
    blocker.baseRadius = 1.6;
    recenterUnitFromModels(state, "unit-3");

    const edgeDistance =
      Math.hypot(chargerModel.pos.x - targetModel.pos.x, chargerModel.pos.y - targetModel.pos.y) -
      (chargerModel.baseRadius + targetModel.baseRadius);
    expect(edgeDistance).toBeLessThan(6);

    const legal = isActionLegal(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" });
    expect(legal).toEqual({
      ok: false,
      reason: "No charging model can reach base contact without crossing blocking terrain or another unit."
    });

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" }, rng);
    expect(declared.events[0]).toMatchObject({
      type: "ActionRejected",
      actionType: "DeclareCharge",
      reason: "No charging model can reach base contact without crossing blocking terrain or another unit."
    });
  });

  test("declare charge is illegal when blocking terrain leaves no base-contact path", () => {
    const rng = createRng(190);
    let state = createInitialState(190);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    for (const unitId of ["unit-1", "unit-4"] as const) {
      const unit = state.units[unitId];
      if (!unit || !unit.models[0]) {
        throw new Error(`Expected ${unitId} to exist.`);
      }
      unit.models = [{ ...unit.models[0], pos: { ...unit.models[0].pos } }];
      unit.modelsRemaining = 1;
      recenterUnitFromModels(state, unitId);
    }

    setUnitPos(state, "unit-1", { x: 8, y: 8 });
    setUnitPos(state, "unit-4", { x: 12.5, y: 8 });
    state.board.features = [
      {
        kind: "blocking",
        rect: {
          x: 9.2,
          y: 0,
          w: 1.8,
          h: state.board.height
        }
      }
    ];

    const chargerModel = state.units["unit-1"]?.models[0];
    const targetModel = state.units["unit-4"]?.models[0];
    if (!chargerModel || !targetModel) {
      throw new Error("Expected charger and target models.");
    }
    const edgeDistance =
      Math.hypot(chargerModel.pos.x - targetModel.pos.x, chargerModel.pos.y - targetModel.pos.y) -
      (chargerModel.baseRadius + targetModel.baseRadius);
    expect(edgeDistance).toBeLessThan(6);

    const legal = isActionLegal(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-4" });
    expect(legal).toEqual({
      ok: false,
      reason: "No charging model can reach base contact without crossing blocking terrain or another unit."
    });
  });

  test("end charge subphase applies 6-inch defender reaction move model-by-model", () => {
    const rng = createRng(28);
    let state = createInitialState(28);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-2"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-2", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 14, y: 8 });
    shiftUnitModels(state, "unit-3", (index) => index >= 10, { x: 3.6, y: 0 });
    const targetBefore = {
      models: state.units["unit-3"].models.map((model) => ({ id: model.id, pos: { ...model.pos } }))
    };
    const targetBeforeById = new Map(targetBefore.models.map((model) => [model.id, model.pos]));

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    const transitioned = applyAction(resolved.nextState, { type: "EndPhase" }, rng);
    const chargerAfter = transitioned.nextState.units["unit-2"];
    const targetAfter = transitioned.nextState.units["unit-3"];
    if (!targetAfter || !chargerAfter) {
      throw new Error("Expected target and charger units to exist after charge.");
    }

    expect(
      transitioned.events.some(
        (event) =>
          event.type === "AssaultSubphaseChanged" &&
          event.fromSubphase === "charge" &&
          event.toSubphase === "defender_reaction"
      )
    ).toBe(true);
    expect(
      transitioned.events.some(
        (event) =>
          event.type === "AssaultSubphaseChanged" &&
          event.fromSubphase === "defender_reaction" &&
          event.toSubphase === "fight"
      )
    ).toBe(true);

    const displacementVectors = new Set<string>();
    let movedModels = 0;
    for (const model of targetAfter.models) {
      const before = targetBeforeById.get(model.id);
      if (!before) {
        continue;
      }
      const dx = model.pos.x - before.x;
      const dy = model.pos.y - before.y;
      const travel = Math.hypot(dx, dy);
      if (travel > 1e-6) {
        movedModels += 1;
        displacementVectors.add(`${dx.toFixed(3)},${dy.toFixed(3)}`);
      }
      expect(travel).toBeLessThanOrEqual(6.00001);
    }
    expect(movedModels).toBeGreaterThan(0);
    expect(displacementVectors.size).toBeGreaterThan(1);

    for (let i = 0; i < targetAfter.models.length; i += 1) {
      const a = targetAfter.models[i];
      if (!a) {
        continue;
      }
      for (let j = i + 1; j < targetAfter.models.length; j += 1) {
        const b = targetAfter.models[j];
        if (!b) {
          continue;
        }
        const centerDistance = Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y);
        expect(centerDistance).toBeGreaterThanOrEqual(a.baseRadius + b.baseRadius - 0.0001);
      }
      const hasCoherencyLink =
        targetAfter.models.length <= 1
          ? true
          : targetAfter.models.some(
              (other) => other.id !== a.id && Math.hypot(a.pos.x - other.pos.x, a.pos.y - other.pos.y) <= 2.0001
            );
      expect(hasCoherencyLink).toBe(true);

      for (const chargerModel of chargerAfter.models) {
        const centerDistance = Math.hypot(a.pos.x - chargerModel.pos.x, a.pos.y - chargerModel.pos.y);
        expect(centerDistance).toBeGreaterThanOrEqual(a.baseRadius + chargerModel.baseRadius - 0.0001);
      }
    }
  });

  test("defender reaction only moves models not in base contact", () => {
    const rng = createRng(282);
    let state = createInitialState(282);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    setUnitPos(state, "unit-2", { x: 8.5, y: 8 });
    setUnitPos(state, "unit-3", { x: 14, y: 8 });
    shiftUnitModels(state, "unit-3", (index) => index >= 10, { x: 3.6, y: 0 });

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);
    const beforeReactionTarget = resolved.nextState.units["unit-3"];
    const beforeReactionCharger = resolved.nextState.units["unit-2"];
    if (!beforeReactionTarget || !beforeReactionCharger) {
      throw new Error("Expected charge participants before reaction.");
    }
    const baseContactBefore = baseContactModelIds(beforeReactionTarget, beforeReactionCharger);
    expect(baseContactBefore.size).toBeGreaterThan(0);
    expect(baseContactBefore.size).toBeLessThan(beforeReactionTarget.models.length);
    const beforeById = new Map(beforeReactionTarget.models.map((model) => [model.id, { ...model.pos }]));

    const transitioned = applyAction(resolved.nextState, { type: "EndPhase" }, rng);
    const afterTarget = transitioned.nextState.units["unit-3"];
    if (!afterTarget) {
      throw new Error("Expected target unit after defender reaction.");
    }

    let movedUnable = 0;
    for (const model of afterTarget.models) {
      const before = beforeById.get(model.id);
      if (!before) {
        continue;
      }
      const movedDistance = Math.hypot(model.pos.x - before.x, model.pos.y - before.y);
      if (baseContactBefore.has(model.id)) {
        expect(movedDistance).toBeLessThanOrEqual(1e-6);
      } else if (movedDistance > 1e-6) {
        movedUnable += 1;
      }
    }
    expect(movedUnable).toBeGreaterThan(0);
  });

  test("defender reaction keeps models in base contact with any engaged enemy stationary", () => {
    const rng = createRng(283);
    const state = createInitialState(283);
    state.phase = "assault";
    state.assaultSubphase = "charge";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-3", { x: 13, y: 8 });
    setUnitPos(state, "unit-1", { x: 9.6, y: 6.2 });
    setUnitPos(state, "unit-2", { x: 14.6, y: 6.2 });

    const defender = state.units["unit-3"];
    const captain = state.units["unit-1"];
    const marines = state.units["unit-2"];
    if (!defender || !captain || !marines) {
      throw new Error("Expected unit-1, unit-2 and unit-3 to exist.");
    }
    defender.status.locked = true;
    defender.status.hasFought = false;
    defender.engagedWith = ["unit-1", "unit-2"];
    captain.status.hasCharged = true;
    marines.status.hasCharged = true;

    const anchoredId = "unit-3-m3";
    const beforeById = new Map(defender.models.map((model) => [model.id, { ...model.pos }]));
    const transitioned = applyAction(state, { type: "EndPhase" }, rng);
    const afterDefender = transitioned.nextState.units["unit-3"];
    if (!afterDefender) {
      throw new Error("Expected unit-3 after defender reaction.");
    }
    const anchoredBefore = beforeById.get(anchoredId);
    const anchoredAfter = afterDefender.models.find((model) => model.id === anchoredId);
    if (!anchoredBefore || !anchoredAfter) {
      throw new Error("Expected anchored defender model before and after reaction.");
    }

    const anchoredMoved = Math.hypot(anchoredAfter.pos.x - anchoredBefore.x, anchoredAfter.pos.y - anchoredBefore.y);
    const movedOthers = afterDefender.models.some((model) => {
      if (model.id === anchoredId) {
        return false;
      }
      const before = beforeById.get(model.id);
      if (!before) {
        return false;
      }
      return Math.hypot(model.pos.x - before.x, model.pos.y - before.y) > 1e-6;
    });

    expect(movedOthers).toBe(true);
    expect(anchoredMoved).toBeLessThanOrEqual(1e-6);
  });

  test("resolve charge moves charger model-by-model with coherency and no overlaps", () => {
    const rng = createRng(33);
    let state = createInitialState(33);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    setUnitPos(state, "unit-2", { x: 9, y: 8 });
    setUnitPos(state, "unit-3", { x: 13.2, y: 8 });
    const chargerBefore = state.units["unit-2"];
    const targetBefore = state.units["unit-3"];
    if (!chargerBefore || !targetBefore) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    const beforeById = new Map(chargerBefore.models.map((model) => [model.id, { ...model.pos }]));

    const declared = applyAction(state, { type: "DeclareCharge", chargerId: "unit-2", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveCharge", chargerId: "unit-2" }, rng);

    const chargerAfter = resolved.nextState.units["unit-2"];
    const targetAfter = resolved.nextState.units["unit-3"];
    if (!chargerAfter || !targetAfter) {
      throw new Error("Expected resolved units to exist.");
    }

    const displacementVectors = new Set<string>();
    for (const model of chargerAfter.models) {
      const before = beforeById.get(model.id);
      if (!before) {
        continue;
      }
      const dx = model.pos.x - before.x;
      const dy = model.pos.y - before.y;
      displacementVectors.add(`${dx.toFixed(3)},${dy.toFixed(3)}`);
      expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(6.00001);
    }
    expect(displacementVectors.size).toBeGreaterThan(1);

    const inContact = chargerAfter.models.some((chargingModel) =>
      targetAfter.models.some((targetModel) => {
        const edgeDistance =
          Math.hypot(chargingModel.pos.x - targetModel.pos.x, chargingModel.pos.y - targetModel.pos.y) -
          (chargingModel.baseRadius + targetModel.baseRadius);
        return edgeDistance <= 0.02;
      })
    );
    expect(inContact).toBe(true);

    for (let i = 0; i < chargerAfter.models.length; i += 1) {
      const a = chargerAfter.models[i];
      if (!a) {
        continue;
      }
      for (let j = i + 1; j < chargerAfter.models.length; j += 1) {
        const b = chargerAfter.models[j];
        if (!b) {
          continue;
        }
        const centerDistance = Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y);
        expect(centerDistance).toBeGreaterThanOrEqual(a.baseRadius + b.baseRadius - 0.0001);
      }
      const hasCoherencyLink = chargerAfter.models.length <= 1
        ? true
        : chargerAfter.models.some(
            (other) => other.id !== a.id && Math.hypot(a.pos.x - other.pos.x, a.pos.y - other.pos.y) <= 2.0001
          );
      expect(hasCoherencyLink).toBe(true);
    }
  });

  test("failed charge resolution leaves charger in place", () => {
    const rng = createRng(3401);
    const state = createInitialState(3401);
    state.phase = "assault";
    state.assaultSubphase = "charge";
    state.activePlayerId = "player-2";

    setUnitPos(state, "unit-7", { x: 6, y: 6 });
    setUnitPos(state, "unit-2", { x: 30, y: 18 });
    state.pendingCharge = {
      chargerId: "unit-7",
      targetId: "unit-2"
    };

    const chargerBefore = state.units["unit-7"];
    if (!chargerBefore) {
      throw new Error("Expected unit-7 to exist.");
    }
    const beforePos = { ...chargerBefore.pos };
    const beforeModels = new Map(chargerBefore.models.map((model) => [model.id, { ...model.pos }]));

    const resolved = applyAction(state, { type: "ResolveCharge", chargerId: "unit-7" }, rng);
    const chargerAfter = resolved.nextState.units["unit-7"];
    if (!chargerAfter) {
      throw new Error("Expected unit-7 after failed charge resolution.");
    }

    const chargeResolved = resolved.events.find(
      (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
    );
    expect(chargeResolved?.success).toBe(false);
    expect(chargeResolved?.movedDistance).toBeCloseTo(0, 6);
    expect(chargerAfter.pos.x).toBeCloseTo(beforePos.x, 6);
    expect(chargerAfter.pos.y).toBeCloseTo(beforePos.y, 6);
    for (const model of chargerAfter.models) {
      const before = beforeModels.get(model.id);
      if (!before) {
        continue;
      }
      expect(model.pos.x).toBeCloseTo(before.x, 6);
      expect(model.pos.y).toBeCloseTo(before.y, 6);
    }
  });

  test("pile-in keeps models in base contact with any engaged enemy stationary", () => {
    const rng = fixedRng(new Array<number>(256).fill(0));
    const state = createInitialState(284);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-2", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 13.6, y: 10 });
    setUnitPos(state, "unit-4", { x: 10, y: 8 });

    const attacker = state.units["unit-2"];
    const defender = state.units["unit-3"];
    const extraEnemy = state.units["unit-4"];
    if (!attacker || !defender || !extraEnemy || !extraEnemy.models[0]) {
      throw new Error("Expected unit-2, unit-3 and unit-4 to exist.");
    }

    attacker.models = attacker.models.map((model) => ({ ...model, attacks: 0 }));
    attacker.attacksPerModel = 0;
    defender.models = defender.models.slice(0, 6).map((model) => ({ ...model, attacks: 0 }));
    defender.modelsRemaining = defender.models.length;
    defender.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-3");
    extraEnemy.models = [{ ...extraEnemy.models[0], attacks: 0 }];
    extraEnemy.modelsRemaining = 1;
    extraEnemy.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-4");

    const extraEnemyModel = extraEnemy.models[0];
    if (!extraEnemyModel) {
      throw new Error("Expected extra enemy model.");
    }
    const anchoredId = "unit-2-m1";
    attacker.models = attacker.models.map((model) =>
      model.id === anchoredId
        ? {
            ...model,
            pos: {
              x: extraEnemyModel.pos.x - (model.baseRadius + extraEnemyModel.baseRadius),
              y: extraEnemyModel.pos.y
            }
          }
        : model
    );
    recenterUnitFromModels(state, "unit-2");

    attacker.status.locked = true;
    attacker.status.hasFought = false;
    attacker.engagedWith = ["unit-3", "unit-4"];
    defender.status.locked = true;
    defender.status.hasFought = false;
    defender.engagedWith = ["unit-2"];
    extraEnemy.status.locked = true;
    extraEnemy.status.hasFought = false;
    extraEnemy.engagedWith = ["unit-2"];
    state.pendingMelee = { attackerId: "unit-2", defenderId: "unit-3" };

    const beforeById = new Map(attacker.models.map((model) => [model.id, { ...model.pos }]));
    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-2" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const attackerAfter = finalState.units["unit-2"];
    if (!attackerAfter) {
      throw new Error("Expected unit-2 after pile-in.");
    }
    const anchoredAfter = attackerAfter.models.find((model) => model.id === anchoredId);
    const anchoredBefore = beforeById.get(anchoredId);
    if (!anchoredAfter || !anchoredBefore) {
      throw new Error("Expected anchored attacker model before and after pile-in.");
    }

    const anchoredMoved = Math.hypot(anchoredAfter.pos.x - anchoredBefore.x, anchoredAfter.pos.y - anchoredBefore.y);
    const movedOthers = attackerAfter.models.some((model) => {
      if (model.id === anchoredId) {
        return false;
      }
      const before = beforeById.get(model.id);
      if (!before) {
        return false;
      }
      return Math.hypot(model.pos.x - before.x, model.pos.y - before.y) > 1e-6;
    });

    expect(allEvents.some((event) => event.type === "PileInMoved" && event.unitId === "unit-2")).toBe(true);
    expect(movedOthers).toBe(true);
    expect(anchoredMoved).toBeLessThanOrEqual(1e-6);
  });

  test("resolve melee emits combat pipeline and clears pending melee", () => {
    const rng = createRng(16);
    let state = createInitialState(16);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { x: 11, y: 6 });
    state = applyAction(state, { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" }, rng).nextState;
    state = applyAction(state, { type: "ResolveCharge", chargerId: "unit-1" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;

    const melee = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...melee.events];
    let finalState = melee.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const meleeRound = allEvents.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    const initiativeSteps = allEvents.filter(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(meleeRound).toBeTruthy();
    expect(allEvents.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(initiativeSteps.length).toBeGreaterThan(0);
    expect(initiativeSteps.map((step) => step.initiative)).toEqual(
      initiativeSteps.map((step) => step.initiative).slice().sort((a, b) => b - a)
    );
    expect(initiativeSteps.reduce((total, step) => total + step.attackerAttacks, 0)).toBe(meleeRound?.attackerAttacks);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerHits, 0)).toBe(meleeRound?.attackerHits);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerWounds, 0)).toBeGreaterThanOrEqual(0);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerUnsavedInflicted, 0)).toBeGreaterThanOrEqual(0);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderAttacks, 0)).toBe(meleeRound?.defenderAttacks);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderHits, 0)).toBe(meleeRound?.defenderHits);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderWounds, 0)).toBeGreaterThanOrEqual(0);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderUnsavedInflicted, 0)).toBeGreaterThanOrEqual(0);
    expect(allEvents.some((event) => event.type === "CombatResolved")).toBe(true);
    expect(finalState.pendingMelee).toBe(null);
  });

  test("assault wound allocation pauses and then resumes melee sequence", () => {
    const rng = fixedRng(new Array<number>(128).fill(5));
    const state = createInitialState(221);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-1", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 11, y: 10 });
    const attacker = state.units["unit-1"];
    const defender = state.units["unit-3"];
    if (!attacker || !defender) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    defender.models = defender.models.slice(0, 5);
    defender.modelsRemaining = 5;
    defender.models[0] = { ...defender.models[0], role: "mixed-0" };
    recenterUnitFromModels(state, "unit-3");
    attacker.status.locked = true;
    attacker.status.hasFought = false;
    attacker.engagedWith = ["unit-3"];
    defender.status.locked = true;
    defender.status.hasFought = false;
    defender.engagedWith = ["unit-1"];

    const started = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    expect(started.nextState.pendingWoundAllocation?.source).toBe("assault");
    expect(started.nextState.pendingMelee).not.toBe(null);
    const startedStepResolvedIndex = started.events.findIndex((event) => event.type === "MeleeInitiativeStepResolved");
    const startedPendingIndex = started.events.findIndex(
      (event): event is Extract<Event, { type: "WoundAllocationPending" }> =>
        event.type === "WoundAllocationPending" && event.source === "assault"
    );
    expect(startedStepResolvedIndex).toBe(-1);
    expect(startedPendingIndex).toBeGreaterThanOrEqual(0);

    const allocation = resolvePendingWoundAllocation(started.nextState, rng);
    const resumedEvents = [...started.events, ...allocation.events];
    const firstStepResolvedIndex = resumedEvents.findIndex((event) => event.type === "MeleeInitiativeStepResolved");
    const firstAllocationCasualtyIndex = resumedEvents.findIndex(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> =>
        event.type === "ModelCasualtiesAllocated" && event.targetId === "unit-3"
    );
    expect(firstStepResolvedIndex).toBeGreaterThanOrEqual(0);
    expect(firstAllocationCasualtyIndex).toBeGreaterThanOrEqual(0);
    expect(firstStepResolvedIndex).toBeLessThan(firstAllocationCasualtyIndex);
    expect(allocation.state.pendingMelee).toBe(null);
    expect(resumedEvents.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(resumedEvents.some((event) => event.type === "CombatResolved")).toBe(true);
  });

  test("tactical sergeant gets +1 attack for chainsword + pistol", () => {
    const rng = fixedRng(new Array<number>(64).fill(0));
    const state = createInitialState(216);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";

    setUnitPos(state, "unit-2", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 11.1, y: 10 });
    const marines = state.units["unit-2"];
    const boyz = state.units["unit-3"];
    if (!marines || !boyz) {
      throw new Error("Expected unit-2 and unit-3 to exist.");
    }
    const sergeant = marines.models.find((model) => model.role === "sergeant");
    if (!sergeant) {
      throw new Error("Expected tactical sergeant model.");
    }
    marines.models = [{ ...sergeant }];
    marines.modelsRemaining = 1;
    marines.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-2");

    boyz.models = boyz.models.slice(0, 1).map((model) => ({ ...model, attacks: 0 }));
    boyz.modelsRemaining = 1;
    boyz.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-3");

    marines.status.locked = true;
    marines.status.hasFought = false;
    marines.status.hasCharged = false;
    marines.engagedWith = ["unit-3"];
    boyz.status.locked = true;
    boyz.status.hasFought = false;
    boyz.engagedWith = ["unit-2"];
    state.pendingMelee = { attackerId: "unit-2", defenderId: "unit-3" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-2" }, rng);
    const step = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> =>
        event.type === "MeleeInitiativeStepResolved" && event.initiative === 4
    );
    expect(step).toBeTruthy();
    expect(step?.attackerAttacks).toBe(3);
  });

  test("boyz get +1 attack for choppa + slugga but big shoota boy does not", () => {
    const rng = fixedRng(new Array<number>(96).fill(0));
    const state = createInitialState(217);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";

    setUnitPos(state, "unit-3", { x: 10, y: 10 });
    setUnitPos(state, "unit-2", { x: 11.1, y: 10 });
    const boyz = state.units["unit-3"];
    const marines = state.units["unit-2"];
    if (!boyz || !marines) {
      throw new Error("Expected unit-3 and unit-2 to exist.");
    }
    const regularBoy = boyz.models.find((model) => model.role !== "big_shoota");
    const bigShootaBoy = boyz.models.find((model) => model.role === "big_shoota");
    if (!regularBoy || !bigShootaBoy) {
      throw new Error("Expected both regular and big shoota boy models.");
    }
    boyz.models = [{ ...regularBoy }, { ...bigShootaBoy }];
    boyz.modelsRemaining = 2;
    recenterUnitFromModels(state, "unit-3");

    const lineMarine = marines.models.find((model) => model.role === "line");
    if (!lineMarine) {
      throw new Error("Expected a line marine model.");
    }
    marines.models = [{ ...lineMarine, attacks: 0 }];
    marines.modelsRemaining = 1;
    marines.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-2");

    boyz.status.locked = true;
    boyz.status.hasFought = false;
    boyz.status.hasCharged = false;
    boyz.engagedWith = ["unit-2"];
    marines.status.locked = true;
    marines.status.hasFought = false;
    marines.engagedWith = ["unit-3"];
    state.pendingMelee = { attackerId: "unit-3", defenderId: "unit-2" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-3" }, rng);
    const boyStep = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> =>
        event.type === "MeleeInitiativeStepResolved" && event.initiative === 2
    );
    expect(boyStep).toBeTruthy();
    expect(boyStep?.attackerAttacks).toBe(5);
  });

  test("nob gets +1 attack for choppa + slugga", () => {
    const rng = fixedRng(new Array<number>(64).fill(0));
    const state = createInitialState(218);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";

    setUnitPos(state, "unit-7", { x: 10, y: 10 });
    setUnitPos(state, "unit-2", { x: 11.1, y: 10 });
    const nobz = state.units["unit-7"];
    const marines = state.units["unit-2"];
    if (!nobz || !marines) {
      throw new Error("Expected unit-7 and unit-2 to exist.");
    }
    const firstNob = nobz.models[0];
    if (!firstNob) {
      throw new Error("Expected a nob model.");
    }
    nobz.models = [{ ...firstNob }];
    nobz.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-7");

    const lineMarine = marines.models.find((model) => model.role === "line");
    if (!lineMarine) {
      throw new Error("Expected a line marine model.");
    }
    marines.models = [{ ...lineMarine, attacks: 0 }];
    marines.modelsRemaining = 1;
    marines.attacksPerModel = 0;
    recenterUnitFromModels(state, "unit-2");

    nobz.status.locked = true;
    nobz.status.hasFought = false;
    nobz.status.hasCharged = false;
    nobz.engagedWith = ["unit-2"];
    marines.status.locked = true;
    marines.status.hasFought = false;
    marines.engagedWith = ["unit-7"];
    state.pendingMelee = { attackerId: "unit-7", defenderId: "unit-2" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-7" }, rng);
    const nobStep = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> =>
        event.type === "MeleeInitiativeStepResolved" && event.initiative === 3
    );
    expect(nobStep).toBeTruthy();
    expect(nobStep?.attackerAttacks).toBe(4);
  });

  test("losing close combat applies leadership penalty equal to combat margin", () => {
    const rng = fixedRng([5, 5, 0, 5, 5, 0, 0, 0, 0, 0]);
    const state = createInitialState(36);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-1", { x: 10, y: 10 });
    setUnitPos(state, "unit-3", { x: 11, y: 10 });
    state.units["unit-1"].models[0].attacks = 1;
    state.units["unit-1"].attacksPerModel = 1;
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].status.hasFought = false;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 2);
    state.units["unit-3"].modelsRemaining = 2;
    state.units["unit-3"].attacksPerModel = 1;
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].status.hasFought = false;
    state.units["unit-3"].engagedWith = ["unit-1"];
    state.pendingMelee = { attackerId: "unit-1", defenderId: "unit-3" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...result.events];
    if (result.nextState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(result.nextState, rng);
      allEvents.push(...allocation.events);
    }
    const combat = allEvents.find(
      (event): event is Extract<Event, { type: "CombatResolved" }> => event.type === "CombatResolved"
    );
    const morale = allEvents.find(
      (event): event is Extract<Event, { type: "MoraleTested" }> => event.type === "MoraleTested" && event.trigger === "combat"
    );

    expect(combat?.loserId).toBe("unit-3");
    expect(combat?.margin).toBe(1);
    expect(morale?.unitId).toBe("unit-3");
    expect(morale?.leadership).toBe(6);
  });

  test("power klaw attacks at initiative 1 and can be removed before striking", () => {
    const rng = fixedRng([5, 5, 5, 5, 5, 5, 5, 5, 0, 0, 0, 0]);
    const state = createInitialState(35);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-4"]) {
      throw new Error("Expected unit-1 and unit-4 to exist.");
    }
    setUnitPos(state, "unit-1", { x: 10, y: 10 });
    setUnitPos(state, "unit-4", { x: 11, y: 10 });
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].status.hasFought = false;
    state.units["unit-1"].status.hasCharged = true;
    state.units["unit-1"].engagedWith = ["unit-4"];
    state.units["unit-4"].status.locked = true;
    state.units["unit-4"].status.hasFought = false;
    state.units["unit-4"].engagedWith = ["unit-1"];
    state.pendingMelee = { attackerId: "unit-1", defenderId: "unit-4" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const melee = allEvents.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    const initiativeSteps = allEvents.filter(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(melee).toBeTruthy();
    expect(initiativeSteps.length).toBe(1);
    expect(initiativeSteps[0]?.initiative).toBe(5);
    expect(initiativeSteps[0]?.defenderAttacks).toBe(0);
    expect(melee?.defenderAttacks).toBe(0);
    expect(finalState.units["unit-4"]?.modelsRemaining).toBe(0);
  });

  test("winning melee can create pending consolidation for player-controlled move", () => {
    const rng = fixedRng([4, 4, 4, 4, 0, 0, 4, 4, 4, 4, 0, 0, 0, 0, 2]);
    const state = createInitialState(29);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.hasCharged = true;
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].engagedWith = ["unit-3"];
    setUnitPos(state, "unit-3", { x: 13, y: 12 });
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 1);
    state.units["unit-3"].modelsRemaining = 1;
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].engagedWith = ["unit-1"];
    state.pendingMelee = { attackerId: "unit-1", defenderId: "unit-3" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const pending = allEvents.find(
      (event): event is Extract<Event, { type: "ConsolidationPending" }> => event.type === "ConsolidationPending"
    );

    expect(pending?.unitId).toBe("unit-1");
    expect(finalState.pendingConsolidation?.unitId).toBe("unit-1");
    expect((finalState.pendingConsolidation?.maxDistance ?? 0) > 0).toBe(true);
  });

  test("melee against walker resolves vehicle damage table", () => {
    const rng = fixedRng([2, 3, 4]);
    const state = createInitialState(303);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    const warboss = state.units["unit-4"];
    const dread = state.units["unit-6"];
    if (!warboss || !dread) {
      throw new Error("Expected unit-4 and unit-6 to exist.");
    }
    setUnitPos(state, "unit-4", { x: 10, y: 10 });
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    warboss.models = warboss.models.map((model) => ({ ...model, attacks: 1 }));
    warboss.attacksPerModel = 1;
    dread.models = dread.models.map((model) => ({ ...model, attacks: 0 }));
    dread.attacksPerModel = 0;
    warboss.status.locked = true;
    warboss.status.hasFought = false;
    warboss.engagedWith = ["unit-6"];
    dread.status.locked = true;
    dread.status.hasFought = false;
    dread.engagedWith = ["unit-4"];
    state.pendingMelee = { attackerId: "unit-4", defenderId: "unit-6" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-4" }, rng);
    const damage = result.events.find(
      (event): event is Extract<Event, { type: "VehicleDamageResolved" }> => event.type === "VehicleDamageResolved"
    );

    expect(damage?.result).toBe("wrecked");
    expect(result.nextState.units["unit-6"]?.modelsRemaining).toBe(0);
    expect(result.nextState.units["unit-6"]?.vehicleState?.destroyedMode).toBe("wrecked");
  });

  test("grenades against walker hit only on 6 and use one attack", () => {
    const rng = fixedRng([3, 0]);
    const state = createInitialState(322);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    const warboss = state.units["unit-4"];
    const dread = state.units["unit-6"];
    if (!warboss || !dread || !warboss.models[0] || !dread.models[0]) {
      throw new Error("Expected unit-4 and unit-6 to exist.");
    }
    setUnitPos(state, "unit-4", { x: 10, y: 10 });
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    warboss.models[0].meleeWeapon = { id: "mw_krak_grenade", strengthBonus: 2 };
    warboss.models[0].attacks = 4;
    warboss.attacksPerModel = 4;
    dread.models[0].attacks = 0;
    dread.attacksPerModel = 0;
    warboss.status.locked = true;
    warboss.status.hasFought = false;
    warboss.engagedWith = ["unit-6"];
    dread.status.locked = true;
    dread.status.hasFought = false;
    dread.engagedWith = ["unit-4"];
    state.pendingMelee = { attackerId: "unit-4", defenderId: "unit-6" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-4" }, rng);
    const step = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(step?.attackerAttacks).toBe(1);
    expect(step?.attackerHits).toBe(0);
  });

  test("grenades against stunned walker use normal WS to hit", () => {
    const rng = fixedRng([3, 0]);
    const state = createInitialState(323);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    const warboss = state.units["unit-4"];
    const dread = state.units["unit-6"];
    if (!warboss || !dread || !warboss.models[0] || !dread.models[0] || !dread.vehicleState) {
      throw new Error("Expected unit-4 and unit-6 to exist.");
    }
    setUnitPos(state, "unit-4", { x: 10, y: 10 });
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    warboss.models[0].meleeWeapon = { id: "mw_krak_grenade", strengthBonus: 2 };
    warboss.models[0].attacks = 4;
    warboss.attacksPerModel = 4;
    dread.vehicleState.stunned = true;
    dread.models[0].attacks = 0;
    dread.attacksPerModel = 0;
    warboss.status.locked = true;
    warboss.status.hasFought = false;
    warboss.engagedWith = ["unit-6"];
    dread.status.locked = true;
    dread.status.hasFought = false;
    dread.engagedWith = ["unit-4"];
    state.pendingMelee = { attackerId: "unit-4", defenderId: "unit-6" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-4" }, rng);
    const step = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(step?.attackerAttacks).toBe(1);
    expect(step?.attackerHits).toBe(1);
  });

  test("stunned or immobilized walker fights with one fewer attack to a minimum of one", () => {
    const rng = fixedRng([5, 5, 5, 5]);
    const state = createInitialState(324);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    const dread = state.units["unit-6"];
    const warboss = state.units["unit-4"];
    if (!dread || !warboss || !dread.models[0] || !dread.vehicleState) {
      throw new Error("Expected unit-4 and unit-6 to exist.");
    }
    setUnitPos(state, "unit-6", { x: 10, y: 10 });
    setUnitPos(state, "unit-4", { x: 11, y: 10 });
    dread.vehicleState.stunned = true;
    dread.models[0].attacks = 1;
    dread.attacksPerModel = 1;
    warboss.models = warboss.models.map((model) => ({ ...model, attacks: 0 }));
    warboss.attacksPerModel = 0;
    dread.status.locked = true;
    dread.status.hasFought = false;
    dread.engagedWith = ["unit-4"];
    warboss.status.locked = true;
    warboss.status.hasFought = false;
    warboss.engagedWith = ["unit-6"];
    state.pendingMelee = { attackerId: "unit-6", defenderId: "unit-4" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-6" }, rng);
    const step = result.events.find(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(step?.attackerAttacks).toBe(1);
  });

  test("walker that loses combat does not take combat morale checks", () => {
    const rng = fixedRng([5, 0, 0]);
    const state = createInitialState(325);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    const warboss = state.units["unit-4"];
    const dread = state.units["unit-6"];
    if (!warboss || !dread) {
      throw new Error("Expected unit-4 and unit-6 to exist.");
    }
    setUnitPos(state, "unit-4", { x: 10, y: 10 });
    setUnitPos(state, "unit-6", { x: 11, y: 10 });
    warboss.models = warboss.models.map((model) => ({ ...model, attacks: 1 }));
    warboss.attacksPerModel = 1;
    dread.models = dread.models.map((model) => ({ ...model, attacks: 0 }));
    dread.attacksPerModel = 0;
    warboss.status.locked = true;
    warboss.status.hasFought = false;
    warboss.engagedWith = ["unit-6"];
    dread.status.locked = true;
    dread.status.hasFought = false;
    dread.engagedWith = ["unit-4"];
    state.pendingMelee = { attackerId: "unit-4", defenderId: "unit-6" };

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-4" }, rng);

    expect(result.events.some((event) => event.type === "MoraleTested" && event.unitId === "unit-6")).toBe(false);
  });

  test("winner piles in instead of consolidating when still engaged with another enemy unit", () => {
    const rng = fixedRng([5, 5, 5, 5, 5, 5, 5, 5]);
    const state = createInitialState(37);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-3"] || !state.units["unit-4"]) {
      throw new Error("Expected unit-1, unit-3 and unit-4 to exist.");
    }
    setUnitPos(state, "unit-1", { x: 10, y: 12 });
    setUnitPos(state, "unit-3", { x: 11, y: 12 });
    setUnitPos(state, "unit-4", { x: 16, y: 12 });

    state.units["unit-1"].status.hasCharged = true;
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].engagedWith = ["unit-3", "unit-4"];
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].engagedWith = ["unit-1"];
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 1);
    state.units["unit-3"].modelsRemaining = 1;
    state.units["unit-4"].status.locked = true;
    state.units["unit-4"].engagedWith = ["unit-1"];
    state.pendingMelee = { attackerId: "unit-1", defenderId: "unit-3" };

    const beforePos = { ...state.units["unit-1"].pos };
    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }
    const pileIn = allEvents.find(
      (event): event is Extract<Event, { type: "PileInMoved" }> =>
        event.type === "PileInMoved" && event.unitId === "unit-1" && event.towardUnitId === "unit-4"
    );

    expect(allEvents.some((event) => event.type === "ConsolidationPending")).toBe(false);
    expect(finalState.pendingConsolidation).toBe(null);
    expect(pileIn).toBeTruthy();
    expect(finalState.units["unit-1"]?.engagedWith.includes("unit-4")).toBe(true);
    expect(finalState.units["unit-1"]?.pos).not.toEqual(beforePos);
  });

  test("ConsolidateUnit applies player destination and clears pending consolidation", () => {
    const rng = createRng(30);
    const state = createInitialState(30);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    state.pendingConsolidation = { unitId: "unit-1", maxDistance: 4 };
    if (!state.units["unit-1"]) {
      throw new Error("Expected unit-1 to exist.");
    }
    const from = { ...state.units["unit-1"].pos };
    const to = { x: from.x - 2, y: from.y + 2 };

    const result = applyAction(state, { type: "ConsolidateUnit", unitId: "unit-1", to }, rng);

    expect(result.events.some((event) => event.type === "Consolidated")).toBe(true);
    expect(result.nextState.pendingConsolidation).toBe(null);
    expect(result.nextState.units["unit-1"]?.pos).toEqual(to);
  });

  test("ConsolidateUnit is legal even when winner is not active player", () => {
    const rng = createRng(31);
    const state = createInitialState(31);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    setUnitPos(state, "unit-3", { x: 20, y: 12 });
    state.pendingConsolidation = { unitId: "unit-3", maxDistance: 4 };
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    const from = { ...state.units["unit-3"].pos };
    const to = { x: from.x + 2, y: from.y };

    const result = applyAction(state, { type: "ConsolidateUnit", unitId: "unit-3", to }, rng);

    expect(result.events.some((event) => event.type === "Consolidated")).toBe(true);
    expect(result.nextState.pendingConsolidation).toBe(null);
    expect(result.nextState.units["unit-3"]?.pos).toEqual(to);
  });

  test("ConsolidateUnit no-op remains legal even if current position is overlapped", () => {
    const rng = createRng(311);
    const state = createInitialState(311);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    state.pendingConsolidation = { unitId: "unit-1", maxDistance: 3 };
    const unit1 = state.units["unit-1"];
    const unit3 = state.units["unit-3"];
    if (!unit1 || !unit3) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    setUnitPos(state, "unit-3", { ...unit1.pos });

    const noOp = { type: "ConsolidateUnit", unitId: "unit-1", to: { ...unit1.pos } } as const;
    expect(isActionLegal(state, noOp).ok).toBe(true);

    const result = applyAction(state, noOp, rng);
    expect(result.events.some((event) => event.type === "Consolidated")).toBe(true);
    expect(result.nextState.pendingConsolidation).toBe(null);
    expect(result.nextState.units["unit-1"]?.pos).toEqual(unit1.pos);
  });

  test("locked engaged unit can resolve melee without pending charge context", () => {
    const rng = createRng(23);
    let state = createInitialState(23);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].status.hasFought = false;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].status.hasFought = false;
    state.units["unit-3"].engagedWith = ["unit-1"];
    state.pendingMelee = null;
    state.assaultSubphase = "fight";

    const result = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let allEvents = [...result.events];
    let finalState = result.nextState;
    if (finalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(finalState, rng);
      finalState = allocation.state;
      allEvents.push(...allocation.events);
    }

    expect(allEvents.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(allEvents.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(finalState.units["unit-1"]?.status.hasFought).toBe(true);
    expect(finalState.units["unit-3"]?.status.hasFought).toBe(true);
  });

  test("unit cannot resolve melee twice in the same assault phase", () => {
    const rng = fixedRng(new Array<number>(64).fill(0));
    let state = createInitialState(24);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].status.hasFought = false;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].status.locked = true;
    state.units["unit-3"].status.hasFought = false;
    state.units["unit-3"].engagedWith = ["unit-1"];
    state.pendingMelee = null;
    state.assaultSubphase = "fight";

    const first = applyAction(state, { type: "ResolveMelee", attackerId: "unit-1" }, rng);
    let firstFinalState = first.nextState;
    let firstEvents = [...first.events];
    if (firstFinalState.pendingWoundAllocation) {
      const allocation = resolvePendingWoundAllocation(firstFinalState, rng);
      firstFinalState = allocation.state;
      firstEvents = [...firstEvents, ...allocation.events];
    }
    const second = applyAction(firstFinalState, { type: "ResolveMelee", attackerId: "unit-1" }, rng);

    expect(firstEvents.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(second.events[0]).toMatchObject({ type: "ActionRejected" });
  });

  test("end phase clears stale lock when no valid engaged enemies remain", () => {
    const rng = createRng(31);
    const state = createInitialState(31);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    if (!state.units["unit-1"] || !state.units["unit-3"]) {
      throw new Error("Expected unit-1 and unit-3 to exist.");
    }
    state.units["unit-1"].status.locked = true;
    state.units["unit-1"].engagedWith = ["unit-3"];
    state.units["unit-3"].models = [];
    state.units["unit-3"].modelsRemaining = 0;

    const result = applyAction(state, { type: "EndPhase" }, rng);

    expect(result.nextState.units["unit-1"]?.status.locked).toBe(false);
    expect(result.nextState.units["unit-1"]?.engagedWith).toEqual([]);
  });

  test("assault sequence is deterministic", () => {
    const actions: Action[] = [
      { type: "EndPhase" },
      { type: "EndPhase" },
      { type: "DeclareCharge", chargerId: "unit-1", targetId: "unit-3" },
      { type: "ResolveCharge", chargerId: "unit-1" },
      { type: "EndPhase" },
      { type: "ResolveMelee", attackerId: "unit-1" }
    ];
    const runAssault = (seed: number): { hash: string; events: Event[] } => {
      let state = createInitialState(seed);
      const rng = createRng(seed);
      if (!state.units["unit-3"]) {
        throw new Error("Expected unit-3 to exist.");
      }
      setUnitPos(state, "unit-3", { x: 18, y: 12 });
      const events: Event[] = [];
      for (const action of actions) {
        const result = applyAction(state, action, rng);
        state = result.nextState;
        events.push(...result.events);
      }
      return { hash: hashState(state), events };
    };

    const first = runAssault(17);
    const second = runAssault(17);

    expect(first.hash).toBe(second.hash);
    expect(JSON.stringify(first.events)).toBe(JSON.stringify(second.events));
  });

  test("advance sequence is deterministic", () => {
    const actions: Action[] = [
      { type: "EndPhase" },
      { type: "DeclareAdvance", unitId: "unit-1" },
      { type: "ResolveAdvance", unitId: "unit-1", to: { x: 0, y: 6 } },
      { type: "EndPhase" }
    ];

    const first = run(45, actions);
    const second = run(45, actions);

    expect(first.hash).toBe(second.hash);
    expect(JSON.stringify(first.events)).toBe(JSON.stringify(second.events));
  });

  test("initial AoBR units expose names and per-model positions", () => {
    const state = createInitialState(19);
    const captain = state.units["unit-1"];
    expect(captain?.name).toBe("Captain");
    expect(captain?.models.length).toBe(captain?.modelsRemaining);
    expect(state.units["unit-3"]?.name).toBe("Boyz Mob");
    expect(captain?.models[0]?.woundsRemaining).toBe(3);
    expect(state.units["unit-6"]?.models[0]?.woundsRemaining).toBe(3);
    expect(state.units["unit-4"]?.models[0]?.woundsRemaining).toBe(3);
  });

  test("movement emits coherency check event", () => {
    const state = createInitialState(20);
    const rng = createRng(20);
    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 0, y: 0 } }, rng);
    expect(result.events.some((event) => event.type === "CoherencyChecked")).toBe(true);
  });

  test("shooting allocates casualties to specific models", () => {
    let state = createInitialState(21);
    state = applyAction(state, { type: "EndPhase" }, createRng(21)).nextState;
    if (!state.units["unit-3"]) {
      throw new Error("Expected unit-3 to exist.");
    }
    state.units["unit-3"].models = state.units["unit-3"].models.slice(0, 4);
    state.units["unit-3"].modelsRemaining = 4;
    state.units["unit-3"].models[0] = { ...state.units["unit-3"].models[0], role: "mixed-0" };
    const rng = fixedRng([5, 5, 5, 5, 0, 0, 0, 0]);

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const { finalState, allocationEvents } = resolveShootingWithAllocation(declared.nextState, "unit-1", rng);
    const modelCasualties = allocationEvents.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> => event.type === "ModelCasualtiesAllocated"
    );

    expect(modelCasualties?.targetId).toBe("unit-3");
    expect(modelCasualties?.removedModelIds.length).toBe(2);
    expect(finalState.units["unit-3"]?.modelsRemaining).toBe(2);
    expect(finalState.units["unit-3"]?.models.length).toBe(2);
  });

  test("casualty allocation preserves coherency when an alternative model can be removed", () => {
    const state = createInitialState(36);
    const unit = state.units["unit-3"];
    if (!unit) {
      throw new Error("Expected unit-3 to exist.");
    }
    const m1 = unit.models[0];
    const m2 = unit.models[1];
    const m3 = unit.models[2];
    if (!m1 || !m2 || !m3) {
      throw new Error("Expected at least three models.");
    }
    unit.models = [
      { ...m1, id: "coh-m1", pos: { x: 8, y: 10 }, woundsRemaining: 1 },
      { ...m2, id: "coh-m2", pos: { x: 10, y: 10 }, woundsRemaining: 1 },
      { ...m3, id: "coh-m3", pos: { x: 12, y: 10 }, woundsRemaining: 1 }
    ];
    unit.modelsRemaining = unit.models.length;
    unit.pos = { x: 10, y: 10 };

    const allocated = allocateModelCasualties(unit, 1, { x: 10, y: 10 });
    expect(allocated.removedModelIds).toHaveLength(1);
    expect(allocated.removedModelIds[0]).not.toBe("coh-m2");
    expect(allocated.updatedUnit.modelsRemaining).toBe(2);

    for (const model of allocated.updatedUnit.models) {
      const hasLink = allocated.updatedUnit.models.some(
        (other) => other.id !== model.id && Math.hypot(model.pos.x - other.pos.x, model.pos.y - other.pos.y) <= 2.0001
      );
      expect(hasLink).toBe(true);
    }
  });

  test("instant death casualty allocation removes a multi-wound model from one unsaved wound", () => {
    const state = createInitialState(37);
    const unit = state.units["unit-1"];
    if (!unit || unit.models.length === 0) {
      throw new Error("Expected unit-1 to exist.");
    }

    const allocation = allocateModelCasualties(unit, [{ instantDeath: true }], unit.pos);
    expect(allocation.updatedUnit.modelsRemaining).toBe(0);
    expect(allocation.removedModelIds).toEqual([unit.models[0]?.id]);
    expect(allocation.instantDeathModelIds).toEqual([unit.models[0]?.id]);
  });

  test("shooting applies instant death for unsaved wounds from strength >= 2x toughness", () => {
    let state = createInitialState(38);
    state = applyAction(state, { type: "EndPhase" }, createRng(38)).nextState;
    setUnitPos(state, "unit-6", { x: 12, y: 12 });
    setUnitPos(state, "unit-7", { x: 17, y: 12 });
    const target = state.units["unit-7"];
    if (!target || target.models.length === 0) {
      throw new Error("Expected unit-7 to exist.");
    }
    target.models = [{ ...target.models[0], woundsRemaining: 2 }];
    target.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-7");

    const rng = fixedRng([5, 5]);
    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-7" }, rng);
    const { resolved, finalState, allocationEvents } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);
    const saves = [...resolved.events, ...allocationEvents].find(
      (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
    );
    const casualties = [...resolved.events, ...allocationEvents].find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> => event.type === "ModelCasualtiesAllocated"
    );

    expect(saves?.failed).toBe(1);
    expect(saves?.instantDeathFailed).toBe(1);
    expect(casualties?.removedModelIds.length).toBe(1);
    expect(casualties?.instantDeathModelIds?.length).toBe(1);
    expect(finalState.units["unit-7"]?.modelsRemaining).toBe(0);
  });

  test("unsaved non-instant wounds still remove only one wound from a multi-wound model", () => {
    let state = createInitialState(39);
    state = applyAction(state, { type: "EndPhase" }, createRng(39)).nextState;
    setUnitPos(state, "unit-6", { x: 12, y: 12 });
    setUnitPos(state, "unit-4", { x: 17, y: 12 });
    const target = state.units["unit-4"];
    if (!target || target.models.length === 0) {
      throw new Error("Expected unit-4 to exist.");
    }
    target.models = [{ ...target.models[0], woundsRemaining: 3 }];
    target.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-4");

    const rng = fixedRng([5, 5]);
    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-4" }, rng);
    const { resolved, finalState, allocationEvents } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);
    const saves = [...resolved.events, ...allocationEvents].find(
      (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
    );

    expect(saves?.failed).toBe(1);
    expect(saves?.instantDeathFailed).toBe(0);
    expect(finalState.units["unit-4"]?.modelsRemaining).toBe(1);
    expect(finalState.units["unit-4"]?.models[0]?.woundsRemaining).toBe(2);
  });

  test("game ends immediately when one side is eliminated", () => {
    let state = createInitialState(801);
    const rng = fixedRng([5, 5]);
    state = applyAction(state, { type: "EndPhase" }, rng).nextState;
    const targetTemplate = state.units["unit-3"]?.models[0];
    removeAllModelsForOwner(state, "player-2");

    const loneTarget = state.units["unit-3"];
    if (!loneTarget || !targetTemplate) {
      throw new Error("Expected unit-3 to exist.");
    }
    loneTarget.models = [{ ...targetTemplate, woundsRemaining: 1 }];
    loneTarget.modelsRemaining = 1;
    loneTarget.pos = { x: 17, y: 12 };
    state.units["unit-3"] = loneTarget;
    setUnitPos(state, "unit-6", { x: 12, y: 12 });
    recenterUnitFromModels(state, "unit-3");

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" }, rng);
    const { finalState } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);

    expect(finalState.gameOutcome?.reason).toBe("elimination");
    expect(finalState.gameOutcome?.winnerPlayerId).toBe("player-1");
    expect(finalState.gameOutcome?.loserPlayerId).toBe("player-2");
    expect(finalState.gameOutcome?.modelsRemainingByPlayer["player-2"]).toBe(0);

    const legalAfterEnd = isActionLegal(finalState, { type: "EndPhase" });
    expect(legalAfterEnd.ok).toBe(false);
    expect(legalAfterEnd.reason).toBe("Game has ended.");

    const rejected = applyAction(finalState, { type: "EndPhase" }, rng);
    expect(rejected.events[0]).toMatchObject({
      type: "ActionRejected",
      actionType: "EndPhase",
      reason: "Game has ended."
    });
  });

  test("game ends after both players complete six turns and winner is most models alive", () => {
    const state = createInitialState(802);
    const rng = createRng(802);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    state.completedTurnsByPlayer = {
      "player-1": 6,
      "player-2": 5
    };

    const p1Template = state.units["unit-1"]?.models[0];
    const p2Template = state.units["unit-4"]?.models[0];
    removeAllModelsForOwner(state, "player-1");
    removeAllModelsForOwner(state, "player-2");
    const p1Unit = state.units["unit-1"];
    const p2Unit = state.units["unit-4"];
    if (!p1Unit || !p2Unit || !p1Template || !p2Template) {
      throw new Error("Expected unit-1 and unit-4 to exist.");
    }
    p1Unit.models = [{ ...p1Template }, { ...p1Template, id: `${p1Template.id}-extra`, pos: { x: 7, y: 7 } }];
    p1Unit.modelsRemaining = 2;
    p2Unit.models = [{ ...p2Template }];
    p2Unit.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-1");
    recenterUnitFromModels(state, "unit-4");

    const result = applyAction(state, { type: "EndPhase" }, rng);
    const ended = result.events.find((event): event is Extract<Event, { type: "GameEnded" }> => event.type === "GameEnded");

    expect(ended?.reason).toBe("turn_limit");
    expect(ended?.winnerPlayerId).toBe("player-1");
    expect(ended?.loserPlayerId).toBe("player-2");
    expect(ended?.completedTurnsByPlayer["player-2"]).toBe(6);
    expect(result.nextState.gameOutcome?.winnerPlayerId).toBe("player-1");
    expect(result.events.some((event) => event.type === "PhaseChanged")).toBe(false);
  });

  test("turn-limit tie results in no winner", () => {
    const state = createInitialState(803);
    const rng = createRng(803);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    state.completedTurnsByPlayer = {
      "player-1": 6,
      "player-2": 5
    };

    const p1Template = state.units["unit-1"]?.models[0];
    const p2Template = state.units["unit-4"]?.models[0];
    removeAllModelsForOwner(state, "player-1");
    removeAllModelsForOwner(state, "player-2");
    const p1Unit = state.units["unit-1"];
    const p2Unit = state.units["unit-4"];
    if (!p1Unit || !p2Unit || !p1Template || !p2Template) {
      throw new Error("Expected unit-1 and unit-4 to exist.");
    }
    p1Unit.models = [{ ...p1Template }];
    p1Unit.modelsRemaining = 1;
    p2Unit.models = [{ ...p2Template }];
    p2Unit.modelsRemaining = 1;
    recenterUnitFromModels(state, "unit-1");
    recenterUnitFromModels(state, "unit-4");

    const result = applyAction(state, { type: "EndPhase" }, rng);
    const ended = result.events.find((event): event is Extract<Event, { type: "GameEnded" }> => event.type === "GameEnded");

    expect(ended?.reason).toBe("turn_limit");
    expect(ended?.winnerPlayerId).toBe(null);
    expect(ended?.loserPlayerId).toBe(null);
    expect(result.nextState.gameOutcome?.winnerPlayerId).toBe(null);
  });

  test("instant death shooting is deterministic for same seed and action sequence", () => {
    const runInstantDeath = (
      seed: number
    ): { hash: string; events: Event[]; instantDeathApplied: boolean } => {
      const rng = createRng(seed);
      let state = createInitialState(seed);
      state = applyAction(state, { type: "EndPhase" }, rng).nextState;
      setUnitPos(state, "unit-6", { x: 12, y: 12 });
      setUnitPos(state, "unit-7", { x: 17, y: 12 });
      const target = state.units["unit-7"];
      if (!target || target.models.length === 0) {
        throw new Error("Expected unit-7 to exist.");
      }
      target.models = [{ ...target.models[0], woundsRemaining: 2 }];
      target.modelsRemaining = 1;
      recenterUnitFromModels(state, "unit-7");

      const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-7" }, rng);
      const { resolved, finalState, allocationEvents } = resolveShootingWithAllocation(declared.nextState, "unit-6", rng);
      const events = [...declared.events, ...resolved.events, ...allocationEvents];
      const saves = [...resolved.events, ...allocationEvents].find(
        (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
      );
      return {
        hash: hashState(finalState),
        events,
        instantDeathApplied: (saves?.instantDeathFailed ?? 0) > 0
      };
    };

    let selectedSeed: number | null = null;
    for (let seed = 1; seed <= 64; seed += 1) {
      if (runInstantDeath(seed).instantDeathApplied) {
        selectedSeed = seed;
        break;
      }
    }
    expect(selectedSeed).not.toBeNull();
    if (selectedSeed === null) {
      return;
    }

    const first = runInstantDeath(selectedSeed);
    const second = runInstantDeath(selectedSeed);
    expect(first.instantDeathApplied).toBe(true);
    expect(first.hash).toBe(second.hash);
    expect(JSON.stringify(first.events)).toBe(JSON.stringify(second.events));
  });
});
