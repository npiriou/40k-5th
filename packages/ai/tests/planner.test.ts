import { describe, expect, test } from "vitest";
import { createInitialState, isActionLegal, type Action, type GameState } from "@aobr/rules-core";
import { chooseAiAction } from "../src";

function expectLegal(state: GameState, action: Action): void {
  const legal = isActionLegal(state, action);
  expect(legal.ok).toBe(true);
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
