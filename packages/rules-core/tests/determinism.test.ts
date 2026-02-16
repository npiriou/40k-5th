import { describe, expect, test } from "vitest";
import { applyAction, createInitialState, createRng, hashState, type Action, type Event, type RulesRng } from "../src";
import { allocateModelCasualties } from "../src/core-helpers";

function run(seed: number, actions: Action[]): { hash: string; events: Event[] } {
  let state = createInitialState(seed);
  const rng = createRng(seed);
  const events: Event[] = [];

  for (const action of actions) {
    const result = applyAction(state, action, rng);
    state = result.nextState;
    events.push(...result.events);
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

function ableToFightModelIds(
  unit: { models: Array<{ id: string; pos: { x: number; y: number }; baseRadius: number }> },
  enemy: { models: Array<{ id: string; pos: { x: number; y: number }; baseRadius: number }> }
): Set<string> {
  const reach = 2;
  const directlyAble = new Set<string>();
  for (const model of unit.models) {
    if (modelEdgeDistanceToUnit(model, enemy) <= reach + 1e-6) {
      directlyAble.add(model.id);
    }
  }
  const able = new Set<string>(directlyAble);
  for (const model of unit.models) {
    if (able.has(model.id)) {
      continue;
    }
    const supported = unit.models.some(
      (friendly) =>
        directlyAble.has(friendly.id) && friendly.id !== model.id && modelEdgeDistanceBetween(model, friendly) <= reach + 1e-6
    );
    if (supported) {
      able.add(model.id);
    }
  }
  return able;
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

  test("move over 6 inches is clamped to 5.99999", () => {
    const state = createInitialState(2);
    const rng = createRng(2);

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 0, y: 0 } }, rng);
    const moved = result.events.find((event): event is Extract<Event, { type: "UnitMoved" }> => event.type === "UnitMoved");
    expect(moved).toBeDefined();
    expect(moved?.movedDistance).toBeCloseTo(5.99999, 5);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
  });

  test("move is rejected if it would overlap another model", () => {
    const state = createInitialState(101);
    const rng = createRng(101);
    setUnitPos(state, "unit-2", { x: 8, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 8, y: 6 } }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected", reason: "Move would overlap another model." });
  });

  test("move clamp still enforces overlap rejection at final destination", () => {
    const state = createInitialState(103);
    const rng = createRng(103);
    setUnitPos(state, "unit-3", { x: 24, y: 6 });
    setUnitPos(state, "unit-4", { x: 12, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 30, y: 6 } }, rng);
    expect(result.events[0]).toMatchObject({ type: "ActionRejected", reason: "Move would overlap another model." });
  });

  test("move is rejected if it ends within 1 inch of enemy outside assault", () => {
    const state = createInitialState(102);
    const rng = createRng(102);
    setUnitPos(state, "unit-3", { x: 12, y: 6 });

    const result = applyAction(state, { type: "MoveUnit", unitId: "unit-1", to: { x: 10.2, y: 6 } }, rng);
    expect(result.events[0]).toMatchObject({
      type: "ActionRejected",
      reason: "Move would end within 1\" of an enemy model outside assault."
    });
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);

    expect(declared.events.some((event) => event.type === "ShootingDeclared")).toBe(true);
    expect(resolved.events.some((event) => event.type === "ToHitResolved")).toBe(true);
    expect(resolved.events.some((event) => event.type === "ToWoundResolved")).toBe(true);
    expect(resolved.events.some((event) => event.type === "SavesResolved")).toBe(true);
    expect(resolved.events.some((event) => event.type === "CasualtiesApplied")).toBe(true);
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const assault = applyAction(resolved.nextState, { type: "EndPhase" }, rng).nextState;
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-2" }, rng);
    const assault = applyAction(resolved.nextState, { type: "EndPhase" }, rng).nextState;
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const endedPhase = applyAction(resolved.nextState, { type: "EndPhase" }, rng);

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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const endedPhase = applyAction(resolved.nextState, { type: "EndPhase" }, rng);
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
    const firstResolved = applyAction(firstDeclared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const secondDeclared = applyAction(
      firstResolved.nextState,
      { type: "DeclareShooting", attackerId: "unit-6", targetId: "unit-3" },
      rng
    );
    const secondResolved = applyAction(secondDeclared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const endedPhase = applyAction(secondResolved.nextState, { type: "EndPhase" }, rng);
    const morale = endedPhase.events.find(
      (event): event is Extract<Event, { type: "MoraleTested" }> => event.type === "MoraleTested" && event.unitId === "unit-3"
    );

    expect(firstResolved.events.some((event) => event.type === "MoraleTested")).toBe(false);
    expect(secondResolved.events.some((event) => event.type === "MoraleTested")).toBe(false);
    expect(secondResolved.nextState.units["unit-3"]?.modelsRemaining).toBe(6);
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

    const unit2AbleBefore = ableToFightModelIds(unit2, unit3);
    const unit3AbleBefore = ableToFightModelIds(unit3, unit2);
    expect(unit2AbleBefore.size).toBeGreaterThan(0);
    expect(unit2AbleBefore.size).toBeLessThan(unit2.models.length);
    expect(unit3AbleBefore.size).toBeGreaterThan(0);
    expect(unit3AbleBefore.size).toBeLessThan(unit3.models.length);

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
      if (!unit2AbleBefore.has(model.id)) {
        continue;
      }
      const before = unit2BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(1e-6);
    }
    for (const model of unit3After.models) {
      if (!unit3AbleBefore.has(model.id)) {
        continue;
      }
      const before = unit3BeforeById.get(model.id);
      if (!before) {
        continue;
      }
      expect(Math.hypot(model.pos.x - before.x, model.pos.y - before.y)).toBeLessThanOrEqual(1e-6);
    }

    const movedAbleUnit2 = movedUnit2.filter((model) => unit2AbleBefore.has(model.id));
    const movedAbleUnit3 = movedUnit3.filter((model) => unit3AbleBefore.has(model.id));
    expect(movedAbleUnit2.length).toBe(0);
    expect(movedAbleUnit3.length).toBe(0);

    const movedUnableUnit2 = movedUnit2.filter((model) => !unit2AbleBefore.has(model.id));
    const movedUnableUnit3 = movedUnit3.filter((model) => !unit3AbleBefore.has(model.id));
    expect(movedUnableUnit2.length + movedUnableUnit3.length).toBeGreaterThan(0);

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

  test("defender reaction only moves models not able to fight", () => {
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
    const ableBefore = ableToFightModelIds(beforeReactionTarget, beforeReactionCharger);
    expect(ableBefore.size).toBeGreaterThan(0);
    expect(ableBefore.size).toBeLessThan(beforeReactionTarget.models.length);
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
      if (ableBefore.has(model.id)) {
        expect(movedDistance).toBeLessThanOrEqual(1e-6);
      } else if (movedDistance > 1e-6) {
        movedUnable += 1;
      }
    }
    expect(movedUnable).toBeGreaterThan(0);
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
    const meleeRound = melee.events.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    const initiativeSteps = melee.events.filter(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(meleeRound).toBeTruthy();
    expect(melee.events.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(initiativeSteps.length).toBeGreaterThan(0);
    expect(initiativeSteps.map((step) => step.initiative)).toEqual(
      initiativeSteps.map((step) => step.initiative).slice().sort((a, b) => b - a)
    );
    expect(initiativeSteps.reduce((total, step) => total + step.attackerAttacks, 0)).toBe(meleeRound?.attackerAttacks);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerHits, 0)).toBe(meleeRound?.attackerHits);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerWounds, 0)).toBe(meleeRound?.attackerWounds);
    expect(initiativeSteps.reduce((total, step) => total + step.attackerUnsavedInflicted, 0)).toBe(meleeRound?.defenderUnsaved);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderAttacks, 0)).toBe(meleeRound?.defenderAttacks);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderHits, 0)).toBe(meleeRound?.defenderHits);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderWounds, 0)).toBe(meleeRound?.defenderWounds);
    expect(initiativeSteps.reduce((total, step) => total + step.defenderUnsavedInflicted, 0)).toBe(meleeRound?.attackerUnsaved);
    expect(melee.events.some((event) => event.type === "CombatResolved")).toBe(true);
    expect(melee.nextState.pendingMelee).toBe(null);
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
    const combat = result.events.find(
      (event): event is Extract<Event, { type: "CombatResolved" }> => event.type === "CombatResolved"
    );
    const morale = result.events.find(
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
    const melee = result.events.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    const initiativeSteps = result.events.filter(
      (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> => event.type === "MeleeInitiativeStepResolved"
    );

    expect(melee).toBeTruthy();
    expect(initiativeSteps.length).toBe(1);
    expect(initiativeSteps[0]?.initiative).toBe(5);
    expect(initiativeSteps[0]?.defenderAttacks).toBe(0);
    expect(melee?.defenderAttacks).toBe(0);
    expect(result.nextState.units["unit-4"]?.modelsRemaining).toBe(0);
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
    const pending = result.events.find(
      (event): event is Extract<Event, { type: "ConsolidationPending" }> => event.type === "ConsolidationPending"
    );

    expect(pending?.unitId).toBe("unit-1");
    expect(result.nextState.pendingConsolidation?.unitId).toBe("unit-1");
    expect((result.nextState.pendingConsolidation?.maxDistance ?? 0) > 0).toBe(true);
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
    const pileIn = result.events.find(
      (event): event is Extract<Event, { type: "PileInMoved" }> =>
        event.type === "PileInMoved" && event.unitId === "unit-1" && event.towardUnitId === "unit-4"
    );

    expect(result.events.some((event) => event.type === "ConsolidationPending")).toBe(false);
    expect(result.nextState.pendingConsolidation).toBe(null);
    expect(pileIn).toBeTruthy();
    expect(result.nextState.units["unit-1"]?.engagedWith.includes("unit-4")).toBe(true);
    expect(result.nextState.units["unit-1"]?.pos).not.toEqual(beforePos);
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

    expect(result.events.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
    expect(result.events.some((event) => event.type === "ActionRejected")).toBe(false);
    expect(result.nextState.units["unit-1"]?.status.hasFought).toBe(true);
    expect(result.nextState.units["unit-3"]?.status.hasFought).toBe(true);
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
    const second = applyAction(first.nextState, { type: "ResolveMelee", attackerId: "unit-1" }, rng);

    expect(first.events.some((event) => event.type === "MeleeRoundResolved")).toBe(true);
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
    const rng = fixedRng([5, 5, 5, 5, 0, 0, 0, 0]);

    const declared = applyAction(state, { type: "DeclareShooting", attackerId: "unit-1", targetId: "unit-3" }, rng);
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-1" }, rng);
    const modelCasualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> => event.type === "ModelCasualtiesAllocated"
    );

    expect(modelCasualties?.targetId).toBe("unit-3");
    expect(modelCasualties?.removedModelIds.length).toBe(2);
    expect(resolved.nextState.units["unit-3"]?.modelsRemaining).toBe(2);
    expect(resolved.nextState.units["unit-3"]?.models.length).toBe(2);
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const saves = resolved.events.find(
      (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
    );
    const casualties = resolved.events.find(
      (event): event is Extract<Event, { type: "ModelCasualtiesAllocated" }> => event.type === "ModelCasualtiesAllocated"
    );

    expect(saves?.failed).toBe(1);
    expect(saves?.instantDeathFailed).toBe(1);
    expect(casualties?.removedModelIds.length).toBe(1);
    expect(casualties?.instantDeathModelIds?.length).toBe(1);
    expect(resolved.nextState.units["unit-7"]?.modelsRemaining).toBe(0);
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
    const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
    const saves = resolved.events.find(
      (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
    );

    expect(saves?.failed).toBe(1);
    expect(saves?.instantDeathFailed).toBe(0);
    expect(resolved.nextState.units["unit-4"]?.modelsRemaining).toBe(1);
    expect(resolved.nextState.units["unit-4"]?.models[0]?.woundsRemaining).toBe(2);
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
      const resolved = applyAction(declared.nextState, { type: "ResolveShooting", attackerId: "unit-6" }, rng);
      const events = [...declared.events, ...resolved.events];
      const saves = resolved.events.find(
        (event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved"
      );
      return {
        hash: hashState(resolved.nextState),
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
