import type { GameState, ModelState, UnitState } from "./types";
import { createUnitModels, fnv1a, stableStringify } from "./core-helpers";

const BASE_RADIUS_SMALL = 0.5;
const BASE_RADIUS_MEDIUM = 0.65;
const BASE_RADIUS_LARGE = 0.9;

function baseStatus() {
  return {
    hasMoved: false,
    hasRun: false,
    hasShot: false,
    firedRapidFire: false,
    shotTargetUnitId: null,
    hasCharged: false,
    hasFought: false,
    fallingBack: false,
    pinned: false,
    locked: false
  };
}

function makeUnit(
  id: string,
  name: string,
  ownerId: string,
  unitDefId: string,
  pos: { x: number; y: number },
  stats: {
    radius: number;
    modelBaseRadius?: number;
    modelCount: number;
    woundsPerModel: number;
    ballisticSkill: number;
    weaponSkill: number;
    strength: number;
    toughness: number;
    toughnessBase?: number;
    initiative: number;
    attacksPerModel: number;
    leadership: number;
    armorSave: 2 | 3 | 4 | 5 | 6;
    vehicleArmor?: {
      front: number;
      side: number;
      rear: number;
    };
    vehicleState?: {
      openTopped: boolean;
      isWalker: boolean;
      weapons: string[];
    };
    weapon: {
      id: string;
      range: number;
      strength: number;
      ap: number;
      twinLinked?: boolean;
      isPistol?: boolean;
      type: "assault" | "rapid_fire" | "heavy";
      shots: number;
      template?:
        | {
            kind: "flame";
            radius: number;
          }
        | {
            kind: "blast";
            radius: number;
          scatters: boolean;
          };
    };
    isIndependentCharacter?: boolean;
  }
) {
  const unit: UnitState = {
    id,
    name,
    ownerId,
    unitDefId,
    ...(stats.isIndependentCharacter ? { isIndependentCharacter: true } : {}),
    joinedToUnitId: null,
    joinedIndependentCharacterIds: [],
    selectionLockedToHostUntilMovement: false,
    pos,
    radius: stats.radius,
    modelsRemaining: stats.modelCount,
    models: createUnitModels(id, pos, stats.modelCount, stats.woundsPerModel, "Model", stats.modelBaseRadius ?? BASE_RADIUS_SMALL),
    woundsPerModel: stats.woundsPerModel,
    ballisticSkill: stats.ballisticSkill,
    weaponSkill: stats.weaponSkill,
    strength: stats.strength,
    toughness: stats.toughness,
    initiative: stats.initiative,
    attacksPerModel: stats.attacksPerModel,
    leadership: stats.leadership,
    armorSave: stats.armorSave,
    weapon: stats.weapon,
    shootingMode: "default",
    selectedWeaponProfiles: {},
    engagedWith: [],
    status: baseStatus()
  };
  if (stats.toughnessBase !== undefined) {
    unit.toughnessBase = stats.toughnessBase;
  }
  if (stats.vehicleArmor !== undefined) {
    unit.vehicleArmor = stats.vehicleArmor;
  }
  if (stats.vehicleState !== undefined) {
    unit.facingRadians = ownerId === "player-1" ? 0 : Math.PI;
    unit.vehicleState = {
      openTopped: stats.vehicleState.openTopped,
      isWalker: stats.vehicleState.isWalker,
      destroyedMode: null,
      immobilized: false,
      shaken: false,
      stunned: false,
      weapons: [...stats.vehicleState.weapons],
      movedInPreviousMovementPhase: 0
    };
  }
  return unit;
}

function makeTacticalSquadModels(unitId: string, pos: { x: number; y: number }): ModelState[] {
  const models = createUnitModels(unitId, pos, 10, 1, "Space Marine", BASE_RADIUS_SMALL);
  const boltgun = { id: "w_boltgun", range: 24, strength: 4, ap: 5, type: "rapid_fire" as const, shots: 1 };
  const boltPistol = { id: "w_bolt_pistol", range: 12, strength: 4, ap: 5, isPistol: true, type: "assault" as const, shots: 1 };
  const flamer = {
    id: "w_flamer",
    range: 8,
    strength: 4,
    ap: 5,
    type: "assault" as const,
    shots: 1,
    template: { kind: "flame" as const, radius: 1.0 }
  };
  const missileFrag = {
    id: "w_missile_launcher_frag",
    range: 48,
    strength: 4,
    ap: 6,
    type: "heavy" as const,
    shots: 1,
    template: {
      kind: "blast" as const,
      radius: 1.5,
      scatters: true
    }
  };

  return models.map((model, index) => {
    if (index === 0) {
      return {
        ...model,
        name: "Vet Sergeant",
        role: "sergeant",
        attacks: 2,
        leadership: 9,
        rangedWeapon: boltPistol,
        meleeWeapon: { id: "mw_chainsword" }
      };
    }
    if (index === 8) {
      return {
        ...model,
        name: "Marine (Flamer)",
        role: "special",
        rangedWeapon: flamer
      };
    }
    if (index === 9) {
      return {
        ...model,
        name: "Marine (Missile)",
        role: "heavy",
        rangedWeapon: missileFrag
      };
    }
    if (index === 7) {
      return {
        ...model,
        name: "Marine (Bolt Pistol)",
        role: "line",
        rangedWeapon: boltPistol
      };
    }
    return {
      ...model,
      name: "Marine (Boltgun)",
      role: "line",
      rangedWeapon: boltgun
    };
  });
}

function makeTacticalSquadUnit(pos: { x: number; y: number }): UnitState {
  const unit = makeUnit("unit-2", "Tactical Squad", "player-1", "sm_tactical_squad_aobr", pos, {
    radius: 1,
    modelBaseRadius: BASE_RADIUS_SMALL,
    modelCount: 10,
    woundsPerModel: 1,
    ballisticSkill: 4,
    weaponSkill: 4,
    strength: 4,
    toughness: 4,
    initiative: 4,
    attacksPerModel: 1,
    leadership: 8,
    armorSave: 3,
    weapon: { id: "w_boltgun", range: 24, strength: 4, ap: 5, type: "rapid_fire", shots: 1 }
  });
  unit.models = makeTacticalSquadModels(unit.id, pos);
  unit.modelsRemaining = unit.models.length;
  unit.selectedWeaponProfiles = {
    w_missile_launcher: "frag"
  };
  return unit;
}

export function createInitialState(seed: number): GameState {
  const initialState: GameState = {
    stateVersion: 1,
    seed: seed >>> 0,
    turnNumber: 1,
    activePlayerId: "player-1",
    phase: "movement",
    assaultSubphase: null,
    step: "main",
    selectedUnitId: null,
    units: {
      // TODO: rule_id=M0_UNIT_DATA_SINGLE_WEAPON source_reference=BRB v5 assumption=each unit uses one representative weapon profile for early unit-level play expected_future_behavior=model mixed loadouts and fire mode choices from rules-data catalogs.
      // TODO: rule_id=M5_MIXED_MODEL_PROFILES source_reference=BRB v5 assumption=units with mixed model stats (e.g. sergeant, special weapons) use a single representative profile expected_future_behavior=track per-model stat blocks and wargear.
      // TODO: rule_id=M5_VEHICLE_DAMAGE_MODEL source_reference=BRB v5 assumption=walkers use temporary toughness/save abstraction in rules-core expected_future_behavior=use proper vehicle armor penetration and damage table.
      "unit-1": makeUnit("unit-1", "Captain", "player-1", "sm_captain_aobr", { x: 6, y: 6 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_SMALL,
        modelCount: 1,
        woundsPerModel: 3,
        ballisticSkill: 5,
        weaponSkill: 5,
        strength: 4,
        toughness: 4,
        initiative: 5,
        attacksPerModel: 3,
        leadership: 9,
        armorSave: 3,
        weapon: { id: "w_boltgun", range: 24, strength: 4, ap: 5, type: "rapid_fire", shots: 1 },
        isIndependentCharacter: true
      }),
      "unit-2": makeTacticalSquadUnit({ x: 6, y: 12 }),
      "unit-5": makeUnit("unit-5", "Terminator Squad", "player-1", "sm_terminator_squad_aobr", { x: 5, y: 18 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_MEDIUM,
        modelCount: 5,
        woundsPerModel: 1,
        ballisticSkill: 4,
        weaponSkill: 4,
        strength: 4,
        toughness: 4,
        initiative: 4,
        attacksPerModel: 2,
        leadership: 9,
        armorSave: 2,
        weapon: { id: "w_storm_bolter", range: 24, strength: 4, ap: 5, type: "assault", shots: 2 }
      }),
      "unit-6": makeUnit("unit-6", "Dreadnought", "player-1", "sm_dreadnought_aobr", { x: 10, y: 18 }, {
        radius: 1.2,
        modelBaseRadius: BASE_RADIUS_LARGE,
        modelCount: 1,
        woundsPerModel: 3,
        ballisticSkill: 4,
        weaponSkill: 4,
        strength: 10,
        toughness: 6,
        initiative: 4,
        attacksPerModel: 2,
        leadership: 10,
        armorSave: 3,
        vehicleArmor: { front: 12, side: 12, rear: 10 },
        vehicleState: {
          openTopped: false,
          isWalker: true,
          weapons: ["w_multi_melta", "mw_dread_ccw"]
        },
        weapon: { id: "w_multi_melta", range: 24, strength: 8, ap: 1, type: "heavy", shots: 1 }
      }),
      "unit-3": makeUnit("unit-3", "Boyz Mob", "player-2", "ork_boyz_mob_aobr", { x: 12, y: 6 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_SMALL,
        modelCount: 20,
        woundsPerModel: 1,
        ballisticSkill: 2,
        weaponSkill: 4,
        strength: 3,
        toughness: 4,
        initiative: 2,
        attacksPerModel: 2,
        leadership: 7,
        armorSave: 6,
        weapon: { id: "w_slugga", range: 12, strength: 4, ap: 6, isPistol: true, type: "assault", shots: 1 }
      }),
      "unit-4": makeUnit("unit-4", "Warboss", "player-2", "ork_warboss_aobr", { x: 12, y: 12 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_MEDIUM,
        modelCount: 1,
        woundsPerModel: 3,
        ballisticSkill: 2,
        weaponSkill: 5,
        strength: 5,
        toughness: 5,
        initiative: 4,
        attacksPerModel: 4,
        leadership: 9,
        armorSave: 6,
        weapon: { id: "w_shoota", range: 18, strength: 4, ap: 6, type: "assault", shots: 2 },
        isIndependentCharacter: true
      }),
      "unit-7": makeUnit("unit-7", "Nobz Mob", "player-2", "ork_nobz_mob_aobr", { x: 15, y: 18 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_SMALL,
        modelCount: 5,
        woundsPerModel: 2,
        ballisticSkill: 2,
        weaponSkill: 4,
        strength: 4,
        toughness: 4,
        initiative: 3,
        attacksPerModel: 3,
        leadership: 7,
        armorSave: 6,
        weapon: { id: "w_slugga", range: 12, strength: 4, ap: 6, isPistol: true, type: "assault", shots: 1 }
      }),
      "unit-8": makeUnit("unit-8", "Deffkoptas", "player-2", "ork_deffkoptas_aobr", { x: 18, y: 5 }, {
        radius: 1,
        modelBaseRadius: BASE_RADIUS_MEDIUM,
        modelCount: 3,
        woundsPerModel: 2,
        ballisticSkill: 2,
        weaponSkill: 4,
        strength: 3,
        toughness: 5,
        toughnessBase: 4,
        initiative: 2,
        attacksPerModel: 2,
        leadership: 7,
        armorSave: 4,
        weapon: {
          id: "w_rokkit_launcha_twin_linked",
          range: 24,
          strength: 8,
          ap: 3,
          twinLinked: true,
          type: "assault",
          shots: 1
        }
      })
    },
    board: {
      width: 36,
      height: 24,
      features: []
    },
    pendingShooting: null,
    pendingAdvance: null,
    pendingCharge: null,
    pendingMelee: null,
    pendingConsolidation: null,
    pendingWoundAllocation: null,
    completedTurnsByPlayer: {
      "player-1": 0,
      "player-2": 0
    },
    gameOutcome: null,
    phaseStartModelsRemaining: {},
    rngState: seed >>> 0
  };

  initialState.phaseStartModelsRemaining = Object.fromEntries(
    Object.entries(initialState.units).map(([unitId, unit]) => [unitId, unit.modelsRemaining])
  );

  const captain = initialState.units["unit-1"];
  if (captain?.models[0]) {
    captain.models[0].meleeWeapon = { id: "mw_power_sword", ap: 2 };
  }

  const terminators = initialState.units["unit-5"];
  if (terminators) {
    for (let i = 0; i < terminators.models.length; i += 1) {
      const model = terminators.models[i];
      if (!model) {
        continue;
      }
      model.meleeWeapon =
        i === 0
          ? { id: "mw_power_sword", ap: 2 }
          : { id: "mw_power_fist", ap: 2, strengthMultiplier: 2, strikesAtInitiative1: true };
      model.role = i === 0 ? "sergeant" : "line";
    }
  }

  const boyzMob = initialState.units["unit-3"];
  if (boyzMob) {
    for (const model of boyzMob.models) {
      model.meleeWeapon = { id: "mw_choppa" };
    }
    const bigShoota = {
      id: "w_big_shoota",
      range: 36,
      strength: 5,
      ap: 5,
      type: "assault" as const,
      shots: 3
    };
    const bigShootaIndexes = [boyzMob.models.length - 1, boyzMob.models.length - 2];
    for (let i = 0; i < bigShootaIndexes.length; i += 1) {
      const index = bigShootaIndexes[i];
      if (index === undefined) {
        continue;
      }
      const model = boyzMob.models[index];
      if (!model) {
        continue;
      }
      model.name = `Boy (Big Shoota) ${i + 1}`;
      model.role = "big_shoota";
      model.rangedWeapon = { ...bigShoota };
    }
  }

  const dread = initialState.units["unit-6"];
  if (dread?.models[0]) {
    dread.models[0].meleeWeapon = { id: "mw_dread_ccw", ap: 2, strengthMultiplier: 2, strikesAtInitiative1: true };
  }

  const warboss = initialState.units["unit-4"];
  if (warboss?.models[0]) {
    warboss.models[0].meleeWeapon = { id: "mw_power_klaw", ap: 2, strengthMultiplier: 2, strikesAtInitiative1: true };
  }

  const nobz = initialState.units["unit-7"];
  if (nobz) {
    for (const model of nobz.models) {
      model.meleeWeapon = { id: "mw_choppa" };
    }
  }

  return initialState;
}

export function hashState(state: GameState): string {
  return fnv1a(stableStringify(state));
}
