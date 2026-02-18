import { describe, expect, test } from "vitest";
import { createInitialState, isActionLegal, type Action, type GameState } from "@aobr/rules-core";
import { chooseAiAction } from "../src";

function expectLegal(state: GameState, action: Action): void {
  const legal = isActionLegal(state, action);
  expect(legal.ok).toBe(true);
}

function setUnitPosition(state: GameState, unitId: string, to: { x: number; y: number }): void {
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

function nearestEligibleHostDistance(state: GameState, playerId: string, from: { x: number; y: number }): number {
  const eligible = Object.values(state.units)
    .filter(
      (unit) =>
        unit.ownerId === playerId &&
        unit.modelsRemaining > 1 &&
        !unit.isIndependentCharacter &&
        !unit.vehicleState &&
        !unit.status.fallingBack &&
        !unit.status.locked
    )
    .map((unit) => Math.hypot(from.x - unit.pos.x, from.y - unit.pos.y))
    .sort((a, b) => a - b);
  return eligible[0] ?? Number.POSITIVE_INFINITY;
}

describe("chooseAiAction", () => {
  test("returns null when player is not active", () => {
    const state = createInitialState(11);
    const decision = chooseAiAction(state, "player-2");
    expect(decision).toBeNull();
  });

  test("movement phase picks a legal movement action for active AI player", () => {
    const state = createInitialState(12);
    state.activePlayerId = "player-2";
    const decision = chooseAiAction(state, "player-2");

    expect(decision).not.toBeNull();
    expect(decision?.action.type).toBe("MoveUnit");
    if (!decision || decision.action.type !== "MoveUnit") {
      throw new Error("Expected movement action.");
    }
    expectLegal(state, decision.action);
  });

  test("shooting phase resolves pending shooting before new declarations", () => {
    const state = createInitialState(13);
    state.phase = "shooting";
    state.activePlayerId = "player-1";
    state.pendingShooting = {
      attackerId: "unit-1",
      targetId: "unit-3",
      weaponId: "w_boltgun",
      distance: 8,
      targetInCover: false
    };

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action).toEqual({ type: "ResolveShooting", attackerId: "unit-1" });
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("shooting phase resolves pending advance before other actions", () => {
    const state = createInitialState(131);
    state.phase = "shooting";
    state.activePlayerId = "player-1";
    state.pendingAdvance = {
      unitId: "unit-1",
      maxDistance: 3,
      roll: 3
    };
    state.units["unit-1"]!.status.hasShot = true;
    state.units["unit-1"]!.status.hasRun = true;

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("ResolveAdvance");
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("assault phase resolves pending melee for active AI attacker", () => {
    const state = createInitialState(14);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-2";
    state.pendingMelee = {
      attackerId: "unit-3",
      defenderId: "unit-1"
    };
    state.units["unit-3"]!.status.locked = true;
    state.units["unit-3"]!.engagedWith = ["unit-1"];
    state.units["unit-1"]!.status.locked = true;
    state.units["unit-1"]!.engagedWith = ["unit-3"];

    const decision = chooseAiAction(state, "player-2");
    expect(decision?.action).toEqual({ type: "ResolveMelee", attackerId: "unit-3" });
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("assault charge subphase resolves pending charge before other actions", () => {
    const state = createInitialState(142);
    state.phase = "assault";
    state.assaultSubphase = "charge";
    state.activePlayerId = "player-1";
    state.pendingCharge = {
      chargerId: "unit-1",
      targetId: "unit-3"
    };

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action).toEqual({ type: "ResolveCharge", chargerId: "unit-1" });
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("can consolidate even when not active player if pending consolidation belongs to AI", () => {
    const state = createInitialState(140);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    state.pendingConsolidation = {
      unitId: "unit-3",
      maxDistance: 4
    };

    const decision = chooseAiAction(state, "player-2");
    expect(decision).not.toBeNull();
    expect(decision?.action.type).toBe("ConsolidateUnit");
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("returns null when pending consolidation belongs to non-AI unit", () => {
    const state = createInitialState(141);
    state.phase = "assault";
    state.activePlayerId = "player-2";
    state.pendingConsolidation = {
      unitId: "unit-1",
      maxDistance: 4
    };

    const decision = chooseAiAction(state, "player-2");
    expect(decision).toBeNull();
  });

  test("returns deterministic decisions for identical state", () => {
    const state = createInitialState(15);
    state.phase = "assault";
    state.activePlayerId = "player-1";
    const first = chooseAiAction(state, "player-1");
    const second = chooseAiAction(state, "player-1");
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  test("can allocate wounds when defender handoff belongs to AI", () => {
    const state = createInitialState(17);
    state.activePlayerId = "player-1";
    const target = state.units["unit-3"];
    if (!target) {
      throw new Error("Expected unit-3 to exist.");
    }
    const firstModel = target.models[0];
    if (!firstModel) {
      throw new Error("Expected unit-3 to have at least one model.");
    }
    state.pendingWoundAllocation = {
      source: "shooting",
      attackerId: "unit-1",
      targetId: "unit-3",
      controllerPlayerId: "player-2",
      reason: "BRB v5: defending player allocates wounds to models before saves.",
      pendingWounds: [{ ap: 5, instantDeath: false }],
      allocationPool: [{ unitId: "unit-3", modelId: firstModel.id }],
      allocatedModelRefs: []
    };

    const decision = chooseAiAction(state, "player-2");
    expect(decision?.action.type).toBe("AllocateWound");
    if (!decision || decision.action.type !== "AllocateWound") {
      throw new Error("Expected AllocateWound decision.");
    }
    expect(decision.action.targetId).toBe("unit-3");
    expect(decision.action.modelId).toBe(firstModel.id);
    expectLegal(state, decision.action);
  });

  test("can allocate assault wounds when defender handoff belongs to AI", () => {
    const state = createInitialState(171);
    state.phase = "assault";
    state.assaultSubphase = "fight";
    state.activePlayerId = "player-1";
    const target = state.units["unit-3"];
    if (!target) {
      throw new Error("Expected unit-3 to exist.");
    }
    const firstModel = target.models[0];
    if (!firstModel) {
      throw new Error("Expected unit-3 to have at least one model.");
    }
    state.pendingWoundAllocation = {
      source: "assault",
      attackerId: "unit-1",
      targetId: "unit-3",
      controllerPlayerId: "player-2",
      reason: "BRB v5: defending player allocates wounds to models before saves.",
      pendingWounds: [{ ap: 2, instantDeath: false }],
      allocationPool: [{ unitId: "unit-3", modelId: firstModel.id }],
      allocatedModelRefs: []
    };

    const decision = chooseAiAction(state, "player-2");
    expect(decision?.action.type).toBe("AllocateWound");
    if (!decision || decision.action.type !== "AllocateWound") {
      throw new Error("Expected AllocateWound decision.");
    }
    expect(decision.action.targetId).toBe("unit-3");
    expect(decision.action.modelId).toBe(firstModel.id);
    expectLegal(state, decision.action);
  });

  test("movement phase moves IC host unit before attempting join", () => {
    const state = createInitialState(172);
    state.activePlayerId = "player-1";
    setUnitPosition(state, "unit-1", { x: 7.8, y: 10.9 });

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("MoveUnit");
    if (!decision || decision.action.type !== "MoveUnit") {
      throw new Error("Expected MoveUnit decision.");
    }
    expect(decision.action.unitId).toBe("unit-2");
    expectLegal(state, decision.action);
  });

  test("movement phase moves unjoined IC toward nearest eligible infantry host", () => {
    const state = createInitialState(174);
    state.activePlayerId = "player-1";
    setUnitPosition(state, "unit-1", { x: 8, y: 8 });
    setUnitPosition(state, "unit-2", { x: 20, y: 8 });
    setUnitPosition(state, "unit-3", { x: 9, y: 20 });
    setUnitPosition(state, "unit-4", { x: 30, y: 30 });
    state.units["unit-2"]!.status.hasMoved = true;
    state.units["unit-5"]!.status.hasMoved = true;
    state.units["unit-6"]!.status.hasMoved = true;

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("MoveUnit");
    if (!decision || decision.action.type !== "MoveUnit") {
      throw new Error("Expected MoveUnit decision.");
    }
    expect(decision.action.unitId).toBe("unit-1");
    const before = nearestEligibleHostDistance(state, "player-1", { x: 8, y: 8 });
    const after = nearestEligibleHostDistance(state, "player-1", decision.action.to);
    expect(after).toBeLessThan(before);
    expectLegal(state, decision.action);
  });

  test("assault charge selection does not target a joined IC separately", () => {
    const state = createInitialState(173);
    state.phase = "assault";
    state.assaultSubphase = "charge";
    state.activePlayerId = "player-1";

    const charger = state.units["unit-2"];
    const ownIc = state.units["unit-1"];
    const enemyHost = state.units["unit-3"];
    const enemyIc = state.units["unit-4"];
    if (!charger || !ownIc || !enemyHost || !enemyIc) {
      throw new Error("Expected unit-1, unit-2, unit-3, and unit-4 to exist.");
    }

    ownIc.status.hasCharged = true;
    charger.pos = { x: 10, y: 8 };
    charger.models = charger.models.map((model) => ({ ...model, pos: { x: model.pos.x + 1.5, y: model.pos.y } }));
    enemyHost.pos = { x: 16, y: 8 };
    enemyHost.models = enemyHost.models.map((model) => ({ ...model, pos: { x: model.pos.x + 2.0, y: model.pos.y } }));
    enemyIc.pos = { x: 14.2, y: 8 };
    enemyIc.models = enemyIc.models.map((model) => ({ ...model, pos: { x: model.pos.x + 0.2, y: model.pos.y } }));
    enemyIc.joinedToUnitId = enemyHost.id;
    enemyIc.selectionLockedToHostUntilMovement = true;
    enemyHost.joinedIndependentCharacterIds = Array.from(
      new Set([...(enemyHost.joinedIndependentCharacterIds ?? []), enemyIc.id])
    ).sort((a, b) => a.localeCompare(b));
    for (const unit of Object.values(state.units)) {
      if (unit.ownerId === "player-2" && unit.id !== enemyHost.id && unit.id !== enemyIc.id) {
        unit.modelsRemaining = 0;
        unit.models = [];
      }
    }

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("DeclareCharge");
    if (!decision || decision.action.type !== "DeclareCharge") {
      throw new Error("Expected DeclareCharge decision.");
    }
    expect(decision.action.targetId).toBe("unit-3");
    expectLegal(state, decision.action);
  });

  test("assault charge skips vehicles that cannot be damaged in melee", () => {
    const state = createInitialState(180);
    state.phase = "assault";
    state.assaultSubphase = "charge";
    state.activePlayerId = "player-2";

    setUnitPosition(state, "unit-3", { x: 11.5, y: 18 });
    for (const unitId of ["unit-1", "unit-2", "unit-5"] as const) {
      state.units[unitId]!.models = [];
      state.units[unitId]!.modelsRemaining = 0;
    }
    state.units["unit-4"]!.models = [];
    state.units["unit-4"]!.modelsRemaining = 0;
    state.units["unit-7"]!.models = [];
    state.units["unit-7"]!.modelsRemaining = 0;
    state.units["unit-8"]!.models = [];
    state.units["unit-8"]!.modelsRemaining = 0;

    const decision = chooseAiAction(state, "player-2");
    expect(decision?.action.type).toBe("EndPhase");
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("movement phase holds position when full unit can shoot but cannot reach charge this turn", () => {
    const state = createInitialState(181);
    state.activePlayerId = "player-1";

    for (const unitId of ["unit-1", "unit-2", "unit-6"] as const) {
      state.units[unitId]!.models = [];
      state.units[unitId]!.modelsRemaining = 0;
    }
    setUnitPosition(state, "unit-5", { x: 5, y: 18 });
    setUnitPosition(state, "unit-3", { x: 24, y: 18 });
    for (const enemyId of ["unit-4", "unit-7", "unit-8"] as const) {
      state.units[enemyId]!.models = [];
      state.units[enemyId]!.modelsRemaining = 0;
    }

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("EndPhase");
    if (decision) {
      expectLegal(state, decision.action);
    }
  });

  test("movement phase accounts for joined IC model proximity when deciding to hold for shooting", () => {
    const state = createInitialState(183);
    state.activePlayerId = "player-1";

    for (const unitId of ["unit-1", "unit-5", "unit-6"] as const) {
      state.units[unitId]!.models = [];
      state.units[unitId]!.modelsRemaining = 0;
    }
    for (const unitId of ["unit-7", "unit-8"] as const) {
      state.units[unitId]!.models = [];
      state.units[unitId]!.modelsRemaining = 0;
    }

    setUnitPosition(state, "unit-2", { x: 5, y: 10 });
    setUnitPosition(state, "unit-3", { x: 20, y: 10 });
    setUnitPosition(state, "unit-4", { x: 15.2, y: 10 });
    state.units["unit-4"]!.joinedToUnitId = "unit-3";
    state.units["unit-4"]!.selectionLockedToHostUntilMovement = true;
    state.units["unit-3"]!.joinedIndependentCharacterIds = ["unit-4"];

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("MoveUnit");
    if (!decision || decision.action.type !== "MoveUnit") {
      throw new Error("Expected MoveUnit decision.");
    }
    expect(decision.action.unitId).toBe("unit-2");
    expectLegal(state, decision.action);
  });

  test("shooting target selection prioritizes AP effectiveness against armor", () => {
    const state = createInitialState(182);
    state.phase = "shooting";
    state.activePlayerId = "player-2";

    for (const allyId of ["unit-3", "unit-4", "unit-7"] as const) {
      state.units[allyId]!.status.hasShot = true;
    }
    for (const enemyId of ["unit-1", "unit-6"] as const) {
      state.units[enemyId]!.models = [];
      state.units[enemyId]!.modelsRemaining = 0;
    }
    setUnitPosition(state, "unit-8", { x: 18, y: 5 });
    setUnitPosition(state, "unit-2", { x: 10, y: 6 });
    setUnitPosition(state, "unit-5", { x: 10, y: 10 });

    const decision = chooseAiAction(state, "player-2");
    expect(decision?.action.type).toBe("DeclareShooting");
    if (!decision || decision.action.type !== "DeclareShooting") {
      throw new Error("Expected DeclareShooting decision.");
    }
    expect(decision.action.attackerId).toBe("unit-8");
    expect(decision.action.targetId).toBe("unit-2");
    expectLegal(state, decision.action);
  });

  test("falls back to EndPhase when no other legal action exists", () => {
    const state = createInitialState(16);
    state.phase = "shooting";
    state.activePlayerId = "player-1";
    for (const unit of Object.values(state.units)) {
      if (unit.ownerId === "player-1") {
        unit.status.hasShot = true;
      }
    }

    const decision = chooseAiAction(state, "player-1");
    expect(decision?.action.type).toBe("EndPhase");
    if (decision) {
      expectLegal(state, decision.action);
    }
  });
});
