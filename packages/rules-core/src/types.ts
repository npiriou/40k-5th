import type { Point } from "@aobr/shared";

export type Phase = "movement" | "shooting" | "assault";
export type Step = "main";
export type AssaultSubphase = "charge" | "defender_reaction" | "fight";
export type UnitShootingMode = "default" | "sidearm";

export interface WeaponProfile {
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
}

export interface MeleeWeaponProfile {
  id: string;
  ap?: number;
  strengthMultiplier?: number;
  strengthBonus?: number;
  strikesAtInitiative1?: boolean;
}

export interface ModelState {
  id: string;
  name: string;
  role: string;
  pos: Point;
  baseRadius: number;
  woundsRemaining: number;
  ballisticSkill?: number;
  weaponSkill?: number;
  strength?: number;
  toughness?: number;
  initiative?: number;
  attacks?: number;
  leadership?: number;
  armorSave?: 2 | 3 | 4 | 5 | 6;
  rangedWeapon?: WeaponProfile;
  meleeWeapon?: MeleeWeaponProfile;
}

export interface UnitState {
  id: string;
  name: string;
  ownerId: string;
  unitDefId: string;
  isIndependentCharacter?: boolean;
  joinedToUnitId?: string | null;
  joinedIndependentCharacterIds?: string[];
  selectionLockedToHostUntilMovement?: boolean;
  pos: Point;
  facingRadians?: number;
  radius: number;
  modelsRemaining: number;
  models: ModelState[];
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
    destroyedMode: "wrecked" | "explodes" | null;
    immobilized: boolean;
    shaken: boolean;
    stunned: boolean;
    weapons: string[];
    movedInPreviousMovementPhase: number;
  };
  weapon: WeaponProfile;
  shootingMode: UnitShootingMode;
  selectedWeaponProfiles: Record<string, string>;
  engagedWith: string[];
  status: {
    hasMoved: boolean;
    hasRun: boolean;
    hasShot: boolean;
    firedRapidFire: boolean;
    shotTargetUnitId?: string | null;
    hasCharged: boolean;
    hasFought: boolean;
    fallingBack: boolean;
    pinned: boolean;
    locked: boolean;
  };
}

export interface PendingMeleeAllocationBatch {
  attackerId: string;
  targetId: string;
  pendingWounds: Array<{
    ap: number;
    instantDeath: boolean;
    strength?: number;
  }>;
}

export interface PendingMeleeStepSummary {
  initiative: number;
  attackerStrikers: number;
  attackerAttacks: number;
  attackerHits: number;
  attackerWounds: number;
  attackerUnsavedInflicted: number;
  attackerInstantDeathInflicted: number;
  defenderStrikers: number;
  defenderAttacks: number;
  defenderHits: number;
  defenderWounds: number;
  defenderUnsavedInflicted: number;
  defenderInstantDeathInflicted: number;
  attackerSideModelIdsAtStepStart: string[];
  defenderSideModelIdsAtStepStart: string[];
}

export interface PendingMeleeTotals {
  attackerAttacks: number;
  attackerHits: number;
  attackerWounds: number;
  attackerUnsaved: number;
  attackerInstantDeath: number;
  defenderAttacks: number;
  defenderHits: number;
  defenderWounds: number;
  defenderUnsaved: number;
  defenderInstantDeath: number;
}

export interface PendingMeleeState {
  attackerId: string;
  defenderId: string;
  combatUnitIds?: string[];
  attackerSideUnitIds?: string[];
  defenderSideUnitIds?: string[];
  initiativeSteps?: number[];
  nextInitiativeIndex?: number;
  preCombatModelsByUnit?: Record<string, number>;
  totals?: PendingMeleeTotals;
  stepSummary?: PendingMeleeStepSummary | null;
  stepPendingAllocations?: PendingMeleeAllocationBatch[];
}

export interface PendingWoundAllocationState {
  source: "shooting" | "assault";
  attackerId: string;
  targetId: string;
  controllerPlayerId: string;
  reason: string;
  pendingWounds: Array<{
    ap: number;
    instantDeath: boolean;
    strength?: number;
  }>;
  allocationPool: Array<{
    unitId: string;
    modelId: string;
  }>;
  allocatedModelRefs: Array<{
    unitId: string;
    modelId: string;
  }>;
}

export interface GameOutcome {
  reason: "elimination" | "turn_limit";
  winnerPlayerId: string | null;
  loserPlayerId: string | null;
  modelsRemainingByPlayer: Record<string, number>;
  completedTurnsByPlayer: Record<string, number>;
}

export interface GameState {
  stateVersion: 1;
  seed: number;
  turnNumber: number;
  activePlayerId: string;
  phase: Phase;
  assaultSubphase: AssaultSubphase | null;
  step: Step;
  selectedUnitId: string | null;
  units: Record<string, UnitState>;
  board: {
    width: number;
    height: number;
    features: Array<{
      kind: "cover" | "blocking" | "difficult";
      rect: { x: number; y: number; w: number; h: number };
      coverValue?: 4 | 5 | 6;
    }>;
  };
  pendingShooting:
    | {
        attackerId: string;
        targetId: string;
        weaponId: string;
        distance: number;
        targetInCover: boolean;
      }
    | null;
  pendingAdvance:
    | {
        unitId: string;
        maxDistance: number;
        roll: number;
      }
    | null;
  pendingCharge:
    | {
        chargerId: string;
        targetId: string;
      }
    | null;
  pendingMelee: PendingMeleeState | null;
  pendingConsolidation:
    | {
        unitId: string;
        maxDistance: number;
      }
    | null;
  pendingWoundAllocation: PendingWoundAllocationState | null;
  completedTurnsByPlayer: Record<string, number>;
  gameOutcome: GameOutcome | null;
  phaseStartModelsRemaining: Record<string, number>;
  rngState: number;
}

export type Action =
  | {
      type: "SelectUnit";
      unitId: string;
    }
  | {
      type: "ClearSelection";
    }
  | {
      type: "MoveUnit";
      unitId: string;
      to: Point;
    }
  | {
      type: "DeclareAdvance";
      unitId: string;
    }
  | {
      type: "ResolveAdvance";
      unitId: string;
      to: Point;
    }
  | {
      type: "EndPhase";
    }
  | {
      type: "DeclareShooting";
      attackerId: string;
      targetId: string;
    }
  | {
      type: "ResolveShooting";
      attackerId: string;
    }
  | {
      type: "SetUnitShootingMode";
      unitId: string;
      mode: UnitShootingMode;
    }
  | {
      type: "SetUnitWeaponProfile";
      unitId: string;
      slotId: string;
      profileId: string;
    }
  | {
      type: "DeclareCharge";
      chargerId: string;
      targetId: string;
    }
  | {
      type: "ResolveCharge";
      chargerId: string;
    }
  | {
      type: "ResolveMelee";
      attackerId: string;
    }
  | {
      type: "ConsolidateUnit";
      unitId: string;
      to: Point;
    }
  | {
      type: "AllocateWound";
      targetId: string;
      modelId: string;
    }
  | {
      type: "JoinIndependentCharacter";
      icUnitId: string;
      unitId: string;
    }
  | {
      type: "LeaveIndependentCharacter";
      icUnitId: string;
    };

export type Event =
  | {
      type: "UnitSelected";
      unitId: string;
    }
  | {
      type: "SelectionCleared";
    }
  | {
      type: "ActionRejected";
      actionType: Action["type"];
      reason: string;
    }
  | {
      type: "DistanceMeasured";
      unitId: string;
      from: Point;
      to: Point;
      distance: number;
    }
  | {
      type: "UnitMoved";
      unitId: string;
      from: Point;
      to: Point;
      movedDistance: number;
    }
  | {
      type: "AdvanceDeclared";
      unitId: string;
      roll: number;
      maxDistance: number;
    }
  | {
      type: "UnitShootingModeSet";
      unitId: string;
      mode: UnitShootingMode;
    }
  | {
      type: "UnitWeaponProfileSet";
      unitId: string;
      slotId: string;
      profileId: string;
    }
  | {
      type: "PileInMoved";
      unitId: string;
      towardUnitId: string;
      from: Point;
      to: Point;
      movedDistance: number;
      maxDistance: number;
    }
  | {
      type: "AssaultSubphaseChanged";
      fromSubphase: AssaultSubphase;
      toSubphase: AssaultSubphase;
    }
  | {
      type: "PhaseChanged";
      fromPhase: Phase;
      toPhase: Phase;
      turnNumber: number;
      activePlayerId: string;
    }
  | {
      type: "ShootingDeclared";
      attackerId: string;
      targetId: string;
      weaponId: string;
      distance: number;
      targetInCover: boolean;
      projectiles: Array<{
        origin: Point;
        target: Point;
      }>;
    }
  | {
      type: "TemplateResolved";
      attackerId: string;
      targetId: string;
      weaponId: string;
      templateKind: "flame" | "blast";
      origin: Point;
      center: Point;
      segmentEnd?: Point;
      radius: number;
      hits: number;
      scatterDistance: number;
      scatterRolls?: [number, number];
    }
  | {
      type: "DiceRolled";
      stage: "to_hit" | "to_hit_reroll_misses" | "to_wound" | "saves" | "armor_penetration" | "vehicle_damage";
      attackerId: string;
      targetId: string;
      rolls: number[];
      threshold: number;
    }
  | {
      type: "VehicleHitResolved";
      attackerId: string;
      targetId: string;
      hits: number;
      glancingHits: number;
      penetratingHits: number;
      armorValue: number;
      facing: "front" | "side" | "rear";
    }
  | {
      type: "VehicleDamageResolved";
      attackerId: string;
      targetId: string;
      hitKind: "glancing" | "penetrating";
      roll: number;
      modifier: number;
      modifiedRoll: number;
      result: "shaken" | "stunned" | "weapon_destroyed" | "immobilized" | "wrecked" | "explodes";
    }
  | {
      type: "VehicleWeaponDestroyed";
      targetId: string;
      weaponId: string;
    }
  | {
      type: "ToHitResolved";
      attackerId: string;
      targetId: string;
      shots: number;
      hits: number;
      threshold: number;
    }
  | {
      type: "ToWoundResolved";
      attackerId: string;
      targetId: string;
      hits: number;
      wounds: number;
      threshold: number;
    }
  | {
      type: "SavesResolved";
      attackerId: string;
      targetId: string;
      saveType: "armor" | "cover";
      threshold: number;
      successes: number;
      failed: number;
      instantDeathFailed?: number;
    }
  | {
      type: "CasualtiesApplied";
      targetId: string;
      beforeModels: number;
      removed: number;
      afterModels: number;
    }
  | {
      type: "MoraleTested";
      unitId: string;
      leadership: number;
      rolls: [number, number];
      total: number;
      passed: boolean;
      trigger: "casualties" | "combat";
    }
  | {
      type: "FallbackMoved";
      unitId: string;
      from: Point;
      to: Point;
      distance: number;
      reason: "failed_morale" | "failed_regroup";
    }
  | {
      type: "RegroupTested";
      unitId: string;
      leadership: number;
      rolls: [number, number];
      total: number;
      passed: boolean;
    }
  | {
      type: "Regrouped";
      unitId: string;
    }
  | {
      type: "ModelCasualtiesAllocated";
      targetId: string;
      removedModelIds: string[];
      instantDeathModelIds?: string[];
      method: "nearest_to_source" | "defender_allocated";
    }
  | {
      type: "CoherencyChecked";
      unitId: string;
      coherent: boolean;
      components: number;
      maxLinkDistance: number;
    }
  | {
      type: "ChargeDeclared";
      chargerId: string;
      targetId: string;
    }
  | {
      type: "ChargeResolved";
      chargerId: string;
      targetId: string;
      success: boolean;
      from: Point;
      to: Point;
      movedDistance: number;
      chargeDistance: number;
    }
  | {
      type: "MeleeRoundResolved";
      attackerId: string;
      defenderId: string;
      attackerAttacks: number;
      attackerHits: number;
      attackerWounds: number;
      attackerUnsaved: number;
      attackerInstantDeath?: number;
      defenderAttacks: number;
      defenderHits: number;
      defenderWounds: number;
      defenderUnsaved: number;
      defenderInstantDeath?: number;
    }
  | {
      type: "MeleeInitiativeStepResolved";
      attackerId: string;
      defenderId: string;
      initiative: number;
      attackerStrikers: number;
      attackerAttacks: number;
      attackerHits: number;
      attackerWounds: number;
      attackerUnsavedInflicted: number;
      attackerInstantDeathInflicted?: number;
      attackerRemovedModelIds: string[];
      defenderStrikers: number;
      defenderAttacks: number;
      defenderHits: number;
      defenderWounds: number;
      defenderUnsavedInflicted: number;
      defenderInstantDeathInflicted?: number;
      defenderRemovedModelIds: string[];
    }
  | {
      type: "CombatResolved";
      attackerId: string;
      defenderId: string;
      attackerLosses: number;
      defenderLosses: number;
      winnerId: string | null;
      loserId: string | null;
      margin: number;
    }
  | {
      type: "SweepingAdvanceResolved";
      winnerId: string;
      loserId: string;
      winnerRoll: number;
      loserRoll: number;
      loserDestroyed: boolean;
    }
  | {
      type: "Consolidated";
      unitId: string;
      from: Point;
      to: Point;
      distance: number;
    }
  | {
      type: "ConsolidationPending";
      unitId: string;
      maxDistance: number;
    }
  | {
      type: "WoundAllocationPending";
      source: "shooting" | "assault";
      attackerId: string;
      targetId: string;
      controllerPlayerId: string;
      reason: string;
      totalUnsavedWounds: number;
      nextWoundIndex: number;
    }
  | {
      type: "WoundAllocated";
      targetId: string;
      modelId: string;
      targetUnitId: string;
      allocationIndex: number;
      totalAllocations: number;
      passIndex: number;
    }
  | {
      type: "IndependentCharacterJoined";
      icUnitId: string;
      unitId: string;
    }
  | {
      type: "IndependentCharacterLeft";
      icUnitId: string;
      unitId: string;
    }
  | {
      type: "GameEnded";
      reason: "elimination" | "turn_limit";
      winnerPlayerId: string | null;
      loserPlayerId: string | null;
      modelsRemainingByPlayer: Record<string, number>;
      completedTurnsByPlayer: Record<string, number>;
    };

export interface RulesRng {
  nextU32(): number;
  getState(): number;
}

export interface ActionResult {
  nextState: GameState;
  events: Event[];
}

export interface ActionLegalResult {
  ok: boolean;
  reason?: string;
}
