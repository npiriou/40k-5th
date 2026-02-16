import { useEffect, useMemo, useRef, useState } from "react";
import { PixiBoardRenderer } from "@aobr/renderer-pixi";
import { applyAction, createInitialState, createRng, isActionLegal, type Action, type ActionResult, type Event, type GameState } from "@aobr/rules-core";
import type { AiWorkerDecision, AiWorkerRequest, AiWorkerResponse } from "./ai-worker-types";

const MAX_MOVE_DISTANCE_INCHES = 6;
const SHOOTING_RESOLVE_DELAY_MS = 360;
const MOVE_RESOLVE_DELAY_MS = 180;
const CHARGE_RESOLVE_DELAY_MS = 760;
const MELEE_RESOLVE_DELAY_MS = 1450;
const ASSAULT_PHASE_GAP_MS = 500;
const ASSAULT_INIT_GAP_MS = 500;
const MODEL_MOVE_DURATION_MS = 150;
const DEPLOYMENT_PADDING = 1.2;
const AUTO_DEPLOY_MIN_FRIENDLY_GAP_INCHES = 4;
const AUTO_DEPLOY_MIN_ENEMY_GAP_INCHES = 12;
const AUTO_DEPLOY_ATTEMPTS_PER_UNIT = 300;
const AUTO_DEPLOY_RESTART_ATTEMPTS = 120;
const AI_PHASE_CHANGE_DELAY_MS = 2000;
const AI_SHOOTING_ANIMATION_WAIT_MS = 900;
const AI_MELEE_ANIMATION_WAIT_MS = 1600;
const AI_CHARGE_FAIL_ANIMATION_WAIT_MS = 500;
const AI_MIN_MOVE_ANIMATION_WAIT_MS = 450;
const AI_ASSAULT_RESOLVE_BUFFER_MS = 350;
const DEFENDER_REACTION_SETTLE_MIN_MS = 700;

function clampDestination(from: { x: number; y: number }, to: { x: number; y: number }, maxDistance: number): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= maxDistance || dist === 0) {
    return to;
  }

  const factor = maxDistance / dist;
  return { x: from.x + dx * factor, y: from.y + dy * factor };
}

function clampMoveDestination(from: { x: number; y: number }, to: { x: number; y: number }): { x: number; y: number } {
  return clampDestination(from, to, MAX_MOVE_DISTANCE_INCHES);
}

function factionLabel(ownerId: string | null | undefined): string {
  if (!ownerId) {
    return "Unknown";
  }
  if (ownerId === "player-1") {
    return "Space Marines";
  }
  if (ownerId === "player-2") {
    return "Orks";
  }
  return ownerId;
}

function assaultSubphase(state: GameState): "charge" | "defender_reaction" | "fight" {
  if (state.phase !== "assault") {
    return "charge";
  }
  return state.assaultSubphase ?? "fight";
}

function hasUnresolvedAssaultFight(state: GameState): boolean {
  if (state.phase !== "assault" || assaultSubphase(state) !== "fight") {
    return false;
  }
  return Object.values(state.units).some((unit) => {
    if (unit.ownerId !== state.activePlayerId || unit.modelsRemaining <= 0 || unit.status.hasFought || !unit.status.locked) {
      return false;
    }
    return unit.engagedWith.some((enemyId) => {
      const enemy = state.units[enemyId];
      return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== unit.ownerId);
    });
  });
}

type SceneMode = "start" | "deploy" | "battle" | "end";
type DeploymentMode = "auto" | "p1p2";
type OpponentMode = "human" | "ai";
type UnitPanelEquipment = {
  id: string;
  name: string;
  detail: string;
};

type UnitPanelCodex = {
  modelCount: number;
  portraitLabel: string;
  portraitSrc: string;
  specialRules: string[];
  equipment: UnitPanelEquipment[];
};

type PortraitSpec = {
  portraitLabel: string;
  portraitSrc: string;
};

function moveUnitTo(state: GameState, unitId: string, to: { x: number; y: number }): GameState {
  const unit = state.units[unitId];
  if (!unit) {
    return state;
  }
  const dx = to.x - unit.pos.x;
  const dy = to.y - unit.pos.y;
  return {
    ...state,
    units: {
      ...state.units,
      [unitId]: {
        ...unit,
        pos: { ...to },
        models: unit.models.map((model) => ({
          ...model,
          pos: {
            x: model.pos.x + dx,
            y: model.pos.y + dy
          }
        }))
      }
    }
  };
}

function deploymentOrder(state: GameState, firstOwnerId: string): string[] {
  const owners = [firstOwnerId, firstOwnerId === "player-1" ? "player-2" : "player-1"];
  return owners.flatMap((ownerId) =>
    Object.values(state.units)
      .filter((unit) => unit.ownerId === ownerId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((unit) => unit.id)
  );
}

const UNIT_PANEL_CODEX: Record<string, UnitPanelCodex> = {
  sm_captain_aobr: {
    modelCount: 1,
    portraitLabel: "Captain",
    portraitSrc: "/portraits/space-marines/sm_captain_aobr.webp",
    specialRules: ["Independent Character"],
    equipment: [
      { id: "eq_power_armour", name: "Power Armour", detail: "3+ armour save." },
      { id: "eq_boltgun", name: "Boltgun", detail: 'R24", S4, AP5, Rapid Fire.' },
      { id: "eq_power_sword", name: "Power Sword", detail: "Melee, AP2." },
      { id: "eq_grenades", name: "Frag/Krak Grenades", detail: "Assault grenades and anti-armor grenade profile." }
    ]
  },
  sm_tactical_squad_aobr: {
    modelCount: 10,
    portraitLabel: "Tactical Squad",
    portraitSrc: "/portraits/space-marines/sm_tactical_squad_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_power_armour", name: "Power Armour", detail: "3+ armour save." },
      { id: "eq_bolt_pistol", name: "Bolt Pistol", detail: 'R12", S4, AP5, Pistol.' },
      { id: "eq_boltgun", name: "Boltguns", detail: 'R24", S4, AP5, Rapid Fire.' },
      { id: "eq_flamer", name: "Flamer", detail: "Template, S4, AP5, Assault 1." },
      { id: "eq_missile_launcher", name: "Missile Launcher", detail: "Frag: blast anti-infantry. Krak: anti-armor shot." },
      { id: "eq_sergeant_ccw", name: "Sergeant CCW", detail: "Close combat weapon on sergeant model." },
      { id: "eq_grenades", name: "Frag/Krak Grenades", detail: "Standard assault grenades and anti-armor grenade profile." }
    ]
  },
  sm_terminator_squad_aobr: {
    modelCount: 5,
    portraitLabel: "Terminators",
    portraitSrc: "/portraits/space-marines/sm_terminator_squad_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_terminator_armour", name: "Terminator Armour", detail: "2+ armour save." },
      { id: "eq_storm_bolter", name: "Storm Bolter", detail: 'R24", S4, AP5, Assault 2.' },
      { id: "eq_power_fist", name: "Power Fists", detail: "Melee, AP2, strikes at Initiative 1, strength multiplier." },
      { id: "eq_power_sword", name: "Power Sword", detail: "Melee, AP2." }
    ]
  },
  sm_dreadnought_aobr: {
    modelCount: 1,
    portraitLabel: "Dreadnought",
    portraitSrc: "/portraits/space-marines/sm_dreadnought_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_multi_melta", name: "Multi-melta", detail: 'R24", S8, AP1, Heavy 1.' },
      { id: "eq_storm_bolter", name: "Storm Bolter", detail: 'R24", S4, AP5, Assault 2.' },
      { id: "eq_dread_ccw", name: "Dreadnought CCW", detail: "Melee walker weapon, AP2, doubled strength in current sim profile." }
    ]
  },
  ork_warboss_aobr: {
    modelCount: 1,
    portraitLabel: "Warboss",
    portraitSrc: "/portraits/orks/ork_warboss_aobr.webp",
    specialRules: ["Independent Character"],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_shoota", name: "Shoota", detail: 'R18", S4, AP6, Assault 2.' },
      { id: "eq_power_klaw", name: "Power Klaw", detail: "Melee, AP2, strikes at Initiative 1, strength multiplier." }
    ]
  },
  ork_nobz_mob_aobr: {
    modelCount: 5,
    portraitLabel: "Nobz",
    portraitSrc: "/portraits/orks/ork_nobz_mob_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' }
    ]
  },
  ork_boyz_mob_aobr: {
    modelCount: 20,
    portraitLabel: "Boyz Mob",
    portraitSrc: "/portraits/orks/ork_boyz_mob_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' },
      { id: "eq_big_shoota", name: "Big Shoota", detail: 'R36", S5, AP5, Assault 3 (carried by 2 models in AoBR list).' }
    ]
  },
  ork_deffkoptas_aobr: {
    modelCount: 3,
    portraitLabel: "Deffkoptas",
    portraitSrc: "/portraits/orks/ork_deffkoptas_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "4+ armour save in the represented profile." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' },
      { id: "eq_tl_rokkit", name: "Twin-linked Rokkit Launcha", detail: 'R24", S8, AP3, Assault 1.' }
    ]
  }
};

function fallbackEquipmentFromUnit(unit: GameState["units"][string]): UnitPanelEquipment[] {
  const list: UnitPanelEquipment[] = [
    {
      id: `eq_primary_${unit.weapon.id}`,
      name: unit.weapon.id.replaceAll("_", " "),
      detail: `R${unit.weapon.range}", S${unit.weapon.strength}, AP${unit.weapon.ap}, ${unit.weapon.type} ${unit.weapon.shots}.`
    }
  ];
  const seen = new Set<string>();
  for (const model of unit.models) {
    if (!model.meleeWeapon || seen.has(model.meleeWeapon.id)) {
      continue;
    }
    seen.add(model.meleeWeapon.id);
    list.push({
      id: `eq_melee_${model.meleeWeapon.id}`,
      name: model.meleeWeapon.id.replaceAll("_", " "),
      detail: `Melee profile${model.meleeWeapon.ap ? `, AP${model.meleeWeapon.ap}` : ""}${model.meleeWeapon.strengthMultiplier ? `, x${model.meleeWeapon.strengthMultiplier} strength` : ""}${model.meleeWeapon.strikesAtInitiative1 ? ", strikes at Initiative 1" : ""}.`
    });
  }
  return list;
}

function portraitForModel(unit: GameState["units"][string], modelId: string | null): PortraitSpec | null {
  if (!modelId) {
    return null;
  }
  const model = unit.models.find((candidate) => candidate.id === modelId);
  if (!model) {
    return null;
  }
  if (unit.unitDefId === "sm_tactical_squad_aobr") {
    if (model.role === "sergeant") {
      return {
        portraitLabel: "Tactical Sergeant",
        portraitSrc: "/portraits/space-marines/sm_tactical_sergeant_aobr.webp"
      };
    }
    if (model.rangedWeapon?.id === "w_flamer") {
      return {
        portraitLabel: "Tactical Flamer",
        portraitSrc: "/portraits/space-marines/sm_tactical_flamer_aobr.webp"
      };
    }
    if (model.rangedWeapon?.id === "w_missile_launcher_frag" || model.rangedWeapon?.id === "w_missile_launcher_krak") {
      return {
        portraitLabel: "Tactical Missile Marine",
        portraitSrc: "/portraits/space-marines/sm_tactical_missile_launcher_aobr.webp"
      };
    }
  }
  if (unit.unitDefId === "sm_terminator_squad_aobr" && model.role === "sergeant") {
    return {
      portraitLabel: "Terminator Sergeant",
      portraitSrc: "/portraits/space-marines/sm_terminator_sergeant_aobr.webp"
    };
  }
  if (unit.unitDefId === "ork_boyz_mob_aobr" && model.rangedWeapon?.id === "w_big_shoota") {
    return {
      portraitLabel: "Ork Boy (Big Shoota)",
      portraitSrc: "/portraits/orks/ork_boy_big_shoota_aobr.webp"
    };
  }
  return null;
}

export function App() {
  const [state, setState] = useState<GameState>(() => createInitialState(42));
  const [mode, setMode] = useState<SceneMode>("start");
  const [humanPlayerId, setHumanPlayerId] = useState<"player-1" | "player-2">("player-1");
  const [selectedFaction, setSelectedFaction] = useState<"space_marines" | "orks">("space_marines");
  const [opponentMode, setOpponentMode] = useState<OpponentMode>("human");
  const [aiPlayerId, setAiPlayerId] = useState<"player-1" | "player-2" | null>(null);
  const [aiThinking, setAiThinking] = useState(false);
  const [aiStatus, setAiStatus] = useState<string>("");
  const [aiScheduleTick, setAiScheduleTick] = useState(0);
  const [deploymentMode, setDeploymentMode] = useState<DeploymentMode>("auto");
  const [deploymentQueue, setDeploymentQueue] = useState<string[]>([]);
  const [deploymentIndex, setDeploymentIndex] = useState(0);
  const [deployedUnitIds, setDeployedUnitIds] = useState<string[]>([]);
  const [winnerOwnerId, setWinnerOwnerId] = useState<string | null>(null);
  const [events, setEvents] = useState<string[]>([]);
  const [lastEvents, setLastEvents] = useState<Event[]>([]);
  const [shootingRecap, setShootingRecap] = useState<{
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
  } | null>(null);
  const [hoveredUnit, setHoveredUnit] = useState<{ unitId: string; screenX: number; screenY: number } | null>(null);
  const [hoveredEquipmentId, setHoveredEquipmentId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [assaultRecap, setAssaultRecap] = useState<{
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
  } | null>(null);
  const [shootingResolvePending, setShootingResolvePending] = useState(false);
  const [movementResolvePending, setMovementResolvePending] = useState(false);
  const [chargeResolvePending, setChargeResolvePending] = useState(false);
  const [meleeResolvePending, setMeleeResolvePending] = useState(false);
  const [assaultTransitionPending, setAssaultTransitionPending] = useState(false);
  const [topStepLabel, setTopStepLabel] = useState<string>("Movement: Awaiting order");
  const rng = useMemo(() => createRng(42), []);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rendererRef = useRef<PixiBoardRenderer | null>(null);
  const shootingResolveTimerRef = useRef<number | null>(null);
  const moveResolveTimerRef = useRef<number | null>(null);
  const chargeResolveTimerRef = useRef<number | null>(null);
  const meleeResolveTimerRef = useRef<number | null>(null);
  const assaultTransitionTimerRef = useRef<number | null>(null);
  const aiWorkerRef = useRef<Worker | null>(null);
  const aiRequestIdRef = useRef(0);
  const aiBusyRef = useRef(false);
  const aiPlayerIdRef = useRef<"player-1" | "player-2" | null>(aiPlayerId);
  const aiNextActionAtRef = useRef(0);
  const aiCooldownTimerRef = useRef<number | null>(null);
  const selectedUnitIdRef = useRef<string | null>(state.selectedUnitId);
  const phaseRef = useRef<GameState["phase"]>(state.phase);
  const stateRef = useRef<GameState>(state);
  const modeRef = useRef<SceneMode>(mode);
  const deploymentQueueRef = useRef<string[]>(deploymentQueue);
  const deploymentIndexRef = useRef<number>(deploymentIndex);
  const topStepTimersRef = useRef<number[]>([]);

  const unitLabel = (unitId: string | null | undefined, localState: GameState = stateRef.current): string => {
    if (!unitId) {
      return "none";
    }
    const unit = localState.units[unitId];
    return unit ? unit.name : "Unknown unit";
  };

  const unitWoundsRemaining = (unitId: string | null | undefined, localState: GameState = stateRef.current): number => {
    if (!unitId) {
      return 0;
    }
    const unit = localState.units[unitId];
    if (!unit) {
      return 0;
    }
    return unit.models.reduce((total, model) => total + model.woundsRemaining, 0);
  };

  const unitRoleSummary = (unitId: string | null | undefined, localState: GameState = stateRef.current): string => {
    if (!unitId) {
      return "";
    }
    const unit = localState.units[unitId];
    if (!unit) {
      return "";
    }
    const counts = new Map<string, number>();
    for (const model of unit.models) {
      counts.set(model.role, (counts.get(model.role) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, count]) => `${role}:${count}`)
      .join(", ");
  };

  const isAiActiveTurn = (
    localState: GameState = stateRef.current,
    localMode: SceneMode = modeRef.current,
    localAiPlayerId: "player-1" | "player-2" | null = aiPlayerIdRef.current
  ): boolean => {
    if (localMode !== "battle" || localAiPlayerId === null) {
      return false;
    }

    const pendingConsolidation = localState.pendingConsolidation;
    if (pendingConsolidation) {
      const consolidatingUnit = localState.units[pendingConsolidation.unitId];
      if (consolidatingUnit && consolidatingUnit.modelsRemaining > 0) {
        return consolidatingUnit.ownerId === localAiPlayerId;
      }
    }

    return localState.activePlayerId === localAiPlayerId;
  };

  const clearTopStepTimers = (): void => {
    for (const timer of topStepTimersRef.current) {
      window.clearTimeout(timer);
    }
    topStepTimersRef.current = [];
  };

  const scheduleTopStep = (delayMs: number, label: string): void => {
    const timer = window.setTimeout(() => {
      setTopStepLabel(label);
    }, Math.max(0, delayMs));
    topStepTimersRef.current.push(timer);
  };

  const movedModelCount = (
    beforeUnit: GameState["units"][string] | undefined,
    afterUnit: GameState["units"][string] | undefined
  ): number => {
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
  };

  const defenderReactionTimelineMs = (beforeState: GameState, result: ActionResult): number => {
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
  };

  const scheduleDefenderReactionSteps = (beforeState: GameState, result: ActionResult): number => {
    const timelineMs = defenderReactionTimelineMs(beforeState, result);
    if (timelineMs <= 0) {
      return 0;
    }
    clearTopStepTimers();
    scheduleTopStep(0, "Assault: Defender reaction");
    scheduleTopStep(timelineMs, "Assault: Fight order selection");
    return timelineMs;
  };

  const armAiCooldownWake = (): void => {
    if (aiCooldownTimerRef.current !== null) {
      window.clearTimeout(aiCooldownTimerRef.current);
      aiCooldownTimerRef.current = null;
    }
    const remainingMs = aiNextActionAtRef.current - Date.now();
    if (remainingMs <= 0) {
      return;
    }
    aiCooldownTimerRef.current = window.setTimeout(() => {
      aiCooldownTimerRef.current = null;
      setAiScheduleTick((tick) => tick + 1);
    }, remainingMs);
  };

  const assaultResolutionTimelineMs = (beforeState: GameState, result: ActionResult): number => {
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
  };

  const aiPostActionDelayMs = (action: Action, beforeState: GameState, result: ActionResult): number => {
    let delayMs = 0;

    if (result.events.some((event) => event.type === "PhaseChanged")) {
      delayMs = Math.max(delayMs, AI_PHASE_CHANGE_DELAY_MS);
    }
    if (action.type === "EndPhase") {
      const reactionTimelineMs = defenderReactionTimelineMs(beforeState, result);
      if (reactionTimelineMs > 0) {
        delayMs = Math.max(delayMs, reactionTimelineMs + AI_ASSAULT_RESOLVE_BUFFER_MS);
      }
    }

    if (action.type === "MoveUnit" || action.type === "ConsolidateUnit") {
      const movedModels = movedModelCount(beforeState.units[action.unitId], result.nextState.units[action.unitId]);
      delayMs = Math.max(delayMs, Math.max(AI_MIN_MOVE_ANIMATION_WAIT_MS, movedModels * MODEL_MOVE_DURATION_MS));
    }

    if (action.type === "ResolveShooting") {
      delayMs = Math.max(delayMs, AI_SHOOTING_ANIMATION_WAIT_MS);
    }

    if (action.type === "ResolveCharge") {
      const chargeResolved = result.events.find(
        (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
      );
      if (chargeResolved?.success) {
        const attackerMovedModels = movedModelCount(
          beforeState.units[chargeResolved.chargerId],
          result.nextState.units[chargeResolved.chargerId]
        );
        const defenderMovedModels = movedModelCount(
          beforeState.units[chargeResolved.targetId],
          result.nextState.units[chargeResolved.targetId]
        );
        const chargeAnimationMs =
          attackerMovedModels * MODEL_MOVE_DURATION_MS +
          ASSAULT_PHASE_GAP_MS +
          defenderMovedModels * MODEL_MOVE_DURATION_MS +
          ASSAULT_PHASE_GAP_MS;
        delayMs = Math.max(delayMs, chargeAnimationMs);
      } else {
        delayMs = Math.max(delayMs, AI_CHARGE_FAIL_ANIMATION_WAIT_MS);
      }
    }

    if (action.type === "ResolveMelee") {
      const timelineDelayMs = assaultResolutionTimelineMs(beforeState, result) + AI_ASSAULT_RESOLVE_BUFFER_MS;
      delayMs = Math.max(delayMs, AI_MELEE_ANIMATION_WAIT_MS, timelineDelayMs);
    }

    return delayMs;
  };

  const scheduleAssaultResolutionSteps = (beforeState: GameState, result: ActionResult): void => {
    const meleeRound = result.events.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    if (!meleeRound) {
      return;
    }

    clearTopStepTimers();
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
      scheduleTopStep(cursorMs, `Assault: Initiative ${initiativeThresholds[0]} attacks`);
      for (let index = 1; index < initiativeThresholds.length; index += 1) {
        cursorMs += ASSAULT_INIT_GAP_MS;
        const threshold = initiativeThresholds[index];
        if (threshold === undefined) {
          continue;
        }
        scheduleTopStep(cursorMs, `Assault: Initiative ${threshold} attacks`);
      }
    } else {
      scheduleTopStep(cursorMs, "Assault: Initiative resolution");
    }

    cursorMs += ASSAULT_PHASE_GAP_MS;
    scheduleTopStep(cursorMs, "Assault: Damage and model removal");

    const hasMorale = result.events.some((event) => event.type === "MoraleTested");
    const hasFallback = result.events.some((event) => event.type === "FallbackMoved");
    const hasConsolidation = result.events.some((event) => event.type === "ConsolidationPending" || event.type === "Consolidated");
    if (hasMorale) {
      cursorMs += ASSAULT_PHASE_GAP_MS;
      scheduleTopStep(cursorMs, "Assault: Morale");
    }
    if (hasFallback) {
      cursorMs += ASSAULT_PHASE_GAP_MS;
      scheduleTopStep(cursorMs, "Assault: Fleeing");
    } else if (hasConsolidation) {
      cursorMs += ASSAULT_PHASE_GAP_MS;
      scheduleTopStep(cursorMs, "Assault: Consolidation");
    } else {
      cursorMs += ASSAULT_PHASE_GAP_MS;
      scheduleTopStep(cursorMs, "Assault: Combat locked");
    }
  };

  const isPointInDeploymentZone = (ownerId: string, point: { x: number; y: number }, board: GameState["board"]): boolean => {
    const middle = board.width / 2;
    if (ownerId === "player-1") {
      return point.x >= DEPLOYMENT_PADDING && point.x <= middle - DEPLOYMENT_PADDING;
    }
    return point.x >= middle + DEPLOYMENT_PADDING && point.x <= board.width - DEPLOYMENT_PADDING;
  };

  const autoDeploy = (baseState: GameState): GameState => {
    type DeployPlacement = {
      id: string;
      pos: { x: number; y: number };
      radius: number;
    };

    const randomBetween = (min: number, max: number): number => min + Math.random() * (max - min);

    const boundsForOwner = (ownerId: string, radius: number): { minX: number; maxX: number; minY: number; maxY: number } => {
      const middle = baseState.board.width / 2;
      const minY = DEPLOYMENT_PADDING + radius;
      const maxY = baseState.board.height - DEPLOYMENT_PADDING - radius;
      if (ownerId === "player-1") {
        return {
          minX: DEPLOYMENT_PADDING + radius,
          maxX: middle - DEPLOYMENT_PADDING - radius,
          minY,
          maxY
        };
      }
      return {
        minX: middle + DEPLOYMENT_PADDING + radius,
        maxX: baseState.board.width - DEPLOYMENT_PADDING - radius,
        minY,
        maxY
      };
    };

    const hasRequiredSpacing = (
      candidate: { x: number; y: number },
      candidateRadius: number,
      allies: DeployPlacement[],
      enemies: DeployPlacement[]
    ): boolean => {
      for (const ally of allies) {
        const minCenterDistance = candidateRadius + ally.radius + AUTO_DEPLOY_MIN_FRIENDLY_GAP_INCHES;
        if (Math.hypot(candidate.x - ally.pos.x, candidate.y - ally.pos.y) < minCenterDistance) {
          return false;
        }
      }
      for (const enemy of enemies) {
        const minCenterDistance = candidateRadius + enemy.radius + AUTO_DEPLOY_MIN_ENEMY_GAP_INCHES;
        if (Math.hypot(candidate.x - enemy.pos.x, candidate.y - enemy.pos.y) <= minCenterDistance) {
          return false;
        }
      }
      return true;
    };

    const placeOwnerUnits = (
      nextState: GameState,
      ownerId: "player-1" | "player-2",
      enemyPlacements: DeployPlacement[]
    ): { nextState: GameState; placements: DeployPlacement[] } | null => {
      const units = Object.values(nextState.units)
        .filter((unit) => unit.ownerId === ownerId)
        .sort((a, b) => b.radius - a.radius || a.name.localeCompare(b.name));
      const placements: DeployPlacement[] = [];
      let working = nextState;
      for (const unit of units) {
        const bounds = boundsForOwner(ownerId, unit.radius);
        if (bounds.maxX <= bounds.minX || bounds.maxY <= bounds.minY) {
          return null;
        }
        let placed = false;
        for (let attempt = 0; attempt < AUTO_DEPLOY_ATTEMPTS_PER_UNIT; attempt += 1) {
          const candidate = {
            x: randomBetween(bounds.minX, bounds.maxX),
            y: randomBetween(bounds.minY, bounds.maxY)
          };
          if (!hasRequiredSpacing(candidate, unit.radius, placements, enemyPlacements)) {
            continue;
          }
          placements.push({ id: unit.id, pos: candidate, radius: unit.radius });
          working = moveUnitTo(working, unit.id, candidate);
          placed = true;
          break;
        }
        if (!placed) {
          return null;
        }
      }
      return { nextState: working, placements };
    };

    for (let restart = 0; restart < AUTO_DEPLOY_RESTART_ATTEMPTS; restart += 1) {
      const player1Placed = placeOwnerUnits(baseState, "player-1", []);
      if (!player1Placed) {
        continue;
      }
      const player2Placed = placeOwnerUnits(player1Placed.nextState, "player-2", player1Placed.placements);
      if (!player2Placed) {
        continue;
      }
      return player2Placed.nextState;
    }

    return baseState;
  };

  const startMatch = (): void => {
    clearTopStepTimers();
    if (assaultTransitionTimerRef.current !== null) {
      window.clearTimeout(assaultTransitionTimerRef.current);
      assaultTransitionTimerRef.current = null;
    }
    setAssaultTransitionPending(false);
    const baseState = createInitialState(42);
    const playerId = selectedFaction === "space_marines" ? "player-1" : "player-2";
    const aiId = opponentMode === "ai" ? (playerId === "player-1" ? "player-2" : "player-1") : null;
    setHumanPlayerId(playerId);
    setAiPlayerId(aiId);
    setWinnerOwnerId(null);
    setEvents([]);
    setLastEvents([]);
    setShootingRecap(null);
    setAssaultRecap(null);
    setAiStatus("");
    aiNextActionAtRef.current = 0;
    if (aiCooldownTimerRef.current !== null) {
      window.clearTimeout(aiCooldownTimerRef.current);
      aiCooldownTimerRef.current = null;
    }
    const shouldAutoDeploy = deploymentMode === "auto" || opponentMode === "ai";
    if (shouldAutoDeploy) {
      const deployed = autoDeploy(baseState);
      stateRef.current = deployed;
      setState(deployed);
      setDeployedUnitIds(Object.keys(deployed.units));
      setMode("battle");
      setDeploymentQueue([]);
      setDeploymentIndex(0);
      return;
    }
    const queue = deploymentOrder(baseState, playerId);
    stateRef.current = baseState;
    setState(baseState);
    setDeployedUnitIds([]);
    setDeploymentQueue(queue);
    setDeploymentIndex(0);
    setMode("deploy");
  };

  useEffect(() => {
    selectedUnitIdRef.current = state.selectedUnitId;
  }, [state.selectedUnitId]);

  useEffect(() => {
    phaseRef.current = state.phase;
  }, [state.phase]);

  useEffect(() => {
    if (mode !== "battle") {
      if (mode === "deploy") {
        setTopStepLabel("Deployment");
      } else if (mode === "end") {
        setTopStepLabel("Battle Finished");
      } else {
        setTopStepLabel("Setup");
      }
      return;
    }
    if (state.phase === "movement") {
      setTopStepLabel("Movement: Awaiting order");
      return;
    }
    if (state.phase === "shooting") {
      setTopStepLabel("Shooting: Awaiting order");
      return;
    }
    const subphase = assaultSubphase(state);
    if (subphase === "charge") {
      setTopStepLabel("Assault: Charge declarations");
      return;
    }
    if (subphase === "defender_reaction") {
      setTopStepLabel("Assault: Defender reaction");
      return;
    }
    setTopStepLabel("Assault: Fight order selection");
  }, [mode, state.phase, state.assaultSubphase]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    aiPlayerIdRef.current = aiPlayerId;
  }, [aiPlayerId]);

  useEffect(() => {
    deploymentQueueRef.current = deploymentQueue;
  }, [deploymentQueue]);

  useEffect(() => {
    setHoveredEquipmentId(null);
    setSelectedModelId(null);
  }, [state.selectedUnitId]);

  useEffect(() => {
    deploymentIndexRef.current = deploymentIndex;
  }, [deploymentIndex]);

  useEffect(() => {
    if (!isAiActiveTurn(state, mode, aiPlayerId)) {
      setAiThinking(false);
      aiBusyRef.current = false;
      aiNextActionAtRef.current = 0;
      if (aiCooldownTimerRef.current !== null) {
        window.clearTimeout(aiCooldownTimerRef.current);
        aiCooldownTimerRef.current = null;
      }
    }
  }, [aiPlayerId, mode, state]);

  useEffect(() => {
    if (mode !== "battle") {
      return;
    }
    const aliveOwners = new Set(
      Object.values(state.units)
        .filter((unit) => unit.modelsRemaining > 0)
        .map((unit) => unit.ownerId)
    );
    if (aliveOwners.size <= 1) {
      const winner = aliveOwners.values().next().value ?? null;
      setWinnerOwnerId(winner);
      setMode("end");
    }
  }, [mode, state]);

  useEffect(() => {
    return () => {
      if (shootingResolveTimerRef.current !== null) {
        window.clearTimeout(shootingResolveTimerRef.current);
        shootingResolveTimerRef.current = null;
      }
      if (moveResolveTimerRef.current !== null) {
        window.clearTimeout(moveResolveTimerRef.current);
        moveResolveTimerRef.current = null;
      }
      if (chargeResolveTimerRef.current !== null) {
        window.clearTimeout(chargeResolveTimerRef.current);
        chargeResolveTimerRef.current = null;
      }
      if (meleeResolveTimerRef.current !== null) {
        window.clearTimeout(meleeResolveTimerRef.current);
        meleeResolveTimerRef.current = null;
      }
      if (assaultTransitionTimerRef.current !== null) {
        window.clearTimeout(assaultTransitionTimerRef.current);
        assaultTransitionTimerRef.current = null;
      }
      aiWorkerRef.current?.terminate();
      aiWorkerRef.current = null;
      aiBusyRef.current = false;
      aiNextActionAtRef.current = 0;
      if (aiCooldownTimerRef.current !== null) {
        window.clearTimeout(aiCooldownTimerRef.current);
        aiCooldownTimerRef.current = null;
      }
      clearTopStepTimers();
    };
  }, []);

  useEffect(() => {
    clearTopStepTimers();
    if (state.phase !== "shooting" && shootingResolveTimerRef.current !== null) {
      window.clearTimeout(shootingResolveTimerRef.current);
      shootingResolveTimerRef.current = null;
      setShootingResolvePending(false);
    }
    if (state.phase !== "movement" && moveResolveTimerRef.current !== null) {
      window.clearTimeout(moveResolveTimerRef.current);
      moveResolveTimerRef.current = null;
      setMovementResolvePending(false);
    }
    if (state.phase !== "assault" && chargeResolveTimerRef.current !== null) {
      window.clearTimeout(chargeResolveTimerRef.current);
      chargeResolveTimerRef.current = null;
      setChargeResolvePending(false);
    }
    if (state.phase !== "assault" && meleeResolveTimerRef.current !== null) {
      window.clearTimeout(meleeResolveTimerRef.current);
      meleeResolveTimerRef.current = null;
      setMeleeResolvePending(false);
    }
    if (state.phase !== "assault" && assaultTransitionTimerRef.current !== null) {
      window.clearTimeout(assaultTransitionTimerRef.current);
      assaultTransitionTimerRef.current = null;
      setAssaultTransitionPending(false);
    }
  }, [state.phase]);

  const dispatch = (action: Action, source: "human" | "ai" = "human"): ActionResult => {
    const beforeState = stateRef.current;
    const result = applyAction(beforeState, action, rng);
    stateRef.current = result.nextState;
    setState(result.nextState);
    setLastEvents(result.events);

    const lines = result.events.map((event) => {
      if (event.type === "UnitMoved") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} -> (${event.to.x.toFixed(1)}, ${event.to.y.toFixed(1)})`;
      }
      if (event.type === "AdvanceDeclared") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} rolled ${event.roll}"`;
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
        return `${event.type}: ${event.fromPhase} -> ${event.toPhase} (T${event.turnNumber}, ${factionLabel(event.activePlayerId)})`;
      }
      if (event.type === "AssaultSubphaseChanged") {
        return `${event.type}: ${event.fromSubphase} -> ${event.toSubphase}`;
      }
      if (event.type === "UnitShootingModeSet") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} -> ${event.mode === "sidearm" ? "sidearm" : "default"}`;
      }
      if (event.type === "PileInMoved") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} -> ${unitLabel(event.towardUnitId, result.nextState)} (${event.movedDistance.toFixed(2)}")`;
      }
      if (event.type === "ShootingDeclared") {
        return `${event.type}: ${unitLabel(event.attackerId, result.nextState)} -> ${unitLabel(event.targetId, result.nextState)} (${event.distance.toFixed(2)}")`;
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
      if (event.type === "SavesResolved") {
        return `${event.type}: ${event.successes} saved, ${event.failed} failed (${event.saveType} ${event.threshold}+)`;
      }
      if (event.type === "CasualtiesApplied") {
        return `${event.type}: ${unitLabel(event.targetId, result.nextState)} -${event.removed} (${event.beforeModels} -> ${event.afterModels})`;
      }
      if (event.type === "DiceRolled") {
        return `${event.type}(${event.stage}): [${event.rolls.join(", ")}]`;
      }
      if (event.type === "MoraleTested") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} Ld${event.leadership} roll ${event.total} (${event.passed ? "pass" : "fail"})`;
      }
      if (event.type === "FallbackMoved") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} ${event.distance.toFixed(1)}" (${event.reason})`;
      }
      if (event.type === "RegroupTested") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} Ld${event.leadership} roll ${event.total} (${event.passed ? "pass" : "fail"})`;
      }
      if (event.type === "Regrouped") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)}`;
      }
      if (event.type === "ChargeDeclared") {
        return `${event.type}: ${unitLabel(event.chargerId, result.nextState)} -> ${unitLabel(event.targetId, result.nextState)}`;
      }
      if (event.type === "ChargeResolved") {
        return `${event.type}: ${unitLabel(event.chargerId, result.nextState)} ${event.success ? "success" : "failed"} (${event.movedDistance.toFixed(2)}")`;
      }
      if (event.type === "ConsolidationPending") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} up to ${event.maxDistance.toFixed(1)}"`;
      }
      if (event.type === "MeleeInitiativeStepResolved") {
        return `${event.type}: I${event.initiative} ${unitLabel(event.attackerId, result.nextState)} dealt ${event.attackerUnsavedInflicted} to ${unitLabel(event.defenderId, result.nextState)}; ${unitLabel(event.defenderId, result.nextState)} dealt ${event.defenderUnsavedInflicted} to ${unitLabel(event.attackerId, result.nextState)}`;
      }
      if (event.type === "MeleeRoundResolved") {
        return `${event.type}: ${unitLabel(event.attackerId, result.nextState)} ${event.attackerUnsaved} / ${unitLabel(event.defenderId, result.nextState)} ${event.defenderUnsaved}`;
      }
      if (event.type === "CombatResolved") {
        return `${event.type}: winner ${unitLabel(event.winnerId, result.nextState)}, margin ${event.margin}`;
      }
      if (event.type === "SweepingAdvanceResolved") {
        return `${event.type}: ${unitLabel(event.winnerId, result.nextState)} ${event.loserDestroyed ? "destroyed" : "failed to catch"} ${unitLabel(event.loserId, result.nextState)}`;
      }
      if (event.type === "Consolidated") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} ${event.distance.toFixed(2)}"`;
      }
      if (event.type === "CoherencyChecked") {
        return `${event.type}: ${unitLabel(event.unitId, result.nextState)} ${event.coherent ? "ok" : "broken"} (${event.components} groups)`;
      }
      return event.type;
    });

    const toHit = result.events.find((event): event is Extract<Event, { type: "ToHitResolved" }> => event.type === "ToHitResolved");
    const toWound = result.events.find((event): event is Extract<Event, { type: "ToWoundResolved" }> => event.type === "ToWoundResolved");
    const saves = result.events.find((event): event is Extract<Event, { type: "SavesResolved" }> => event.type === "SavesResolved");
    const casualties = result.events.find(
      (event): event is Extract<Event, { type: "CasualtiesApplied" }> => event.type === "CasualtiesApplied"
    );

    if (toHit && toWound && saves && casualties) {
      setShootingRecap({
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
      });
    }

    const meleeRound = result.events.find(
      (event): event is Extract<Event, { type: "MeleeRoundResolved" }> => event.type === "MeleeRoundResolved"
    );
    const combat = result.events.find((event): event is Extract<Event, { type: "CombatResolved" }> => event.type === "CombatResolved");
    const sweeping = result.events.find(
      (event): event is Extract<Event, { type: "SweepingAdvanceResolved" }> => event.type === "SweepingAdvanceResolved"
    );
    if (meleeRound && combat) {
      setAssaultRecap({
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
      });
    }

    if (action.type === "EndPhase") {
      const reactionDelayMs = scheduleDefenderReactionSteps(beforeState, result);
      if (assaultTransitionTimerRef.current !== null) {
        window.clearTimeout(assaultTransitionTimerRef.current);
        assaultTransitionTimerRef.current = null;
      }
      if (reactionDelayMs > 0) {
        setAssaultTransitionPending(true);
        assaultTransitionTimerRef.current = window.setTimeout(() => {
          assaultTransitionTimerRef.current = null;
          setAssaultTransitionPending(false);
        }, reactionDelayMs);
      } else {
        setAssaultTransitionPending(false);
      }
    }

    setEvents((prevEvents) => [...lines, ...prevEvents].slice(0, 10));

    if (source === "ai") {
      const delayMs = aiPostActionDelayMs(action, beforeState, result);
      if (delayMs > 0) {
        aiNextActionAtRef.current = Math.max(aiNextActionAtRef.current, Date.now() + delayMs);
        armAiCooldownWake();
      }
    }
    return result;
  };

  const queueResolveShooting = (attackerId: string, source: "human" | "ai" = "human"): void => {
    if (shootingResolveTimerRef.current !== null) {
      window.clearTimeout(shootingResolveTimerRef.current);
      shootingResolveTimerRef.current = null;
    }
    setShootingResolvePending(true);
    setTopStepLabel("Shooting: Resolving");
    shootingResolveTimerRef.current = window.setTimeout(() => {
      shootingResolveTimerRef.current = null;
      setShootingResolvePending(false);
      const current = stateRef.current;
      if (current.phase !== "shooting") {
        return;
      }
      if (!current.pendingShooting || current.pendingShooting.attackerId !== attackerId) {
        return;
      }
      dispatch({ type: "ResolveShooting", attackerId }, source);
    }, SHOOTING_RESOLVE_DELAY_MS);
  };

  const queueMove = (unitId: string, to: { x: number; y: number }, source: "human" | "ai" = "human"): void => {
    if (moveResolveTimerRef.current !== null) {
      window.clearTimeout(moveResolveTimerRef.current);
      moveResolveTimerRef.current = null;
    }
    setMovementResolvePending(true);
    setTopStepLabel("Movement: Unit moving");
    moveResolveTimerRef.current = window.setTimeout(() => {
      moveResolveTimerRef.current = null;
      setMovementResolvePending(false);
      const current = stateRef.current;
      if (current.phase !== "movement") {
        return;
      }
      const unit = current.units[unitId];
      if (!unit || unit.ownerId !== current.activePlayerId || current.selectedUnitId !== unitId) {
        return;
      }
      dispatch({ type: "MoveUnit", unitId, to }, source);
    }, MOVE_RESOLVE_DELAY_MS);
  };

  const queueResolveCharge = (chargerId: string, source: "human" | "ai" = "human"): void => {
    if (chargeResolveTimerRef.current !== null) {
      window.clearTimeout(chargeResolveTimerRef.current);
      chargeResolveTimerRef.current = null;
    }
    setChargeResolvePending(true);
    clearTopStepTimers();
    setTopStepLabel("Assault: Charge move");
    chargeResolveTimerRef.current = window.setTimeout(() => {
      chargeResolveTimerRef.current = null;
      setChargeResolvePending(false);
      const current = stateRef.current;
      if (current.phase !== "assault") {
        return;
      }
      if (assaultSubphase(current) !== "charge") {
        return;
      }
      if (!current.pendingCharge || current.pendingCharge.chargerId !== chargerId) {
        return;
      }
      const charge = dispatch({ type: "ResolveCharge", chargerId }, source);
      const chargeResolved = charge.events.find(
        (event): event is Extract<Event, { type: "ChargeResolved" }> => event.type === "ChargeResolved"
      );
      if (chargeResolved?.success) {
        clearTopStepTimers();
        scheduleTopStep(0, "Assault: Charge move");
        scheduleTopStep(Math.max(ASSAULT_PHASE_GAP_MS, MODEL_MOVE_DURATION_MS), "Assault: Charge declared");
      } else {
        setTopStepLabel("Assault: Charge failed");
      }
    }, CHARGE_RESOLVE_DELAY_MS);
  };

  const queueResolveMelee = (attackerId: string, delayMs = MELEE_RESOLVE_DELAY_MS, source: "human" | "ai" = "human"): void => {
    if (meleeResolveTimerRef.current !== null) {
      window.clearTimeout(meleeResolveTimerRef.current);
      meleeResolveTimerRef.current = null;
    }
    setMeleeResolvePending(true);
    if (delayMs > 0) {
      setTopStepLabel("Assault: Preparing melee");
    } else {
      setTopStepLabel("Assault: Initiative resolution");
    }
    meleeResolveTimerRef.current = window.setTimeout(() => {
      meleeResolveTimerRef.current = null;
      setMeleeResolvePending(false);
      const current = stateRef.current;
      if (current.phase !== "assault") {
        return;
      }
      if (assaultSubphase(current) !== "fight") {
        return;
      }
      const attacker = current.units[attackerId];
      if (!attacker || attacker.ownerId !== current.activePlayerId || !attacker.status.locked) {
        return;
      }
      const beforeMeleeState = current;
      const result = dispatch({ type: "ResolveMelee", attackerId }, source);
      scheduleAssaultResolutionSteps(beforeMeleeState, result);
    }, delayMs);
  };

  const applyAiDecision = (decision: AiWorkerDecision): void => {
    setAiStatus(decision.reason);
    const action = decision.action;

    if (action.type === "MoveUnit") {
      dispatch({ type: "SelectUnit", unitId: action.unitId }, "ai");
      queueMove(action.unitId, action.to, "ai");
      return;
    }

    if (action.type === "DeclareShooting") {
      dispatch({ type: "SelectUnit", unitId: action.attackerId }, "ai");
      const declared = dispatch(action, "ai");
      if (declared.events.some((event) => event.type === "ActionRejected")) {
        return;
      }
      queueResolveShooting(action.attackerId, "ai");
      return;
    }

    if (action.type === "ResolveShooting") {
      queueResolveShooting(action.attackerId, "ai");
      return;
    }

    if (action.type === "DeclareCharge") {
      dispatch({ type: "SelectUnit", unitId: action.chargerId }, "ai");
      const declared = dispatch(action, "ai");
      if (declared.events.some((event) => event.type === "ActionRejected")) {
        return;
      }
      queueResolveCharge(action.chargerId, "ai");
      return;
    }

    if (action.type === "ResolveCharge") {
      queueResolveCharge(action.chargerId, "ai");
      return;
    }

    if (action.type === "ResolveMelee") {
      queueResolveMelee(action.attackerId, 220, "ai");
      return;
    }

    if (action.type === "ConsolidateUnit") {
      dispatch({ type: "SelectUnit", unitId: action.unitId }, "ai");
      dispatch(action, "ai");
      return;
    }

    dispatch(action, "ai");
  };

  useEffect(() => {
    if (aiWorkerRef.current) {
      return;
    }
    const worker = new Worker(new URL("./ai-worker.ts", import.meta.url), { type: "module" });
    aiWorkerRef.current = worker;
    return () => {
      worker.terminate();
      if (aiWorkerRef.current === worker) {
        aiWorkerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const worker = aiWorkerRef.current;
    if (!worker) {
      return;
    }

    worker.onmessage = (event: MessageEvent<AiWorkerResponse>): void => {
      const response = event.data;
      if (!response || response.type !== "decision") {
        return;
      }
      if (response.requestId !== aiRequestIdRef.current) {
        return;
      }

      aiBusyRef.current = false;
      setAiThinking(false);
      if (response.error) {
        setAiStatus(`AI error: ${response.error}`);
        return;
      }
      if (!response.decision) {
        setAiStatus("AI found no action.");
        return;
      }
      applyAiDecision(response.decision);
    };

    worker.onerror = () => {
      aiBusyRef.current = false;
      setAiThinking(false);
      setAiStatus("AI worker crashed.");
    };

    return () => {
      worker.onmessage = null;
      worker.onerror = null;
    };
  }, [applyAiDecision]);

  useEffect(() => {
    if (!isAiActiveTurn(state, mode, aiPlayerId)) {
      return;
    }
    if (
      shootingResolvePending ||
      movementResolvePending ||
      chargeResolvePending ||
      meleeResolvePending ||
      assaultTransitionPending
    ) {
      return;
    }
    if (aiBusyRef.current) {
      return;
    }
    const cooldownRemainingMs = aiNextActionAtRef.current - Date.now();
    if (cooldownRemainingMs > 0) {
      setAiStatus("AI waiting for animations...");
      armAiCooldownWake();
      return;
    }
    if (aiCooldownTimerRef.current !== null) {
      window.clearTimeout(aiCooldownTimerRef.current);
      aiCooldownTimerRef.current = null;
    }
    const worker = aiWorkerRef.current;
    if (!worker || !aiPlayerId) {
      return;
    }

    const requestId = aiRequestIdRef.current + 1;
    aiRequestIdRef.current = requestId;
    aiBusyRef.current = true;
    setAiThinking(true);
    const request: AiWorkerRequest = {
      type: "choose_action",
      requestId,
      playerId: aiPlayerId,
      state
    };
    worker.postMessage(request);
  }, [
    aiPlayerId,
    assaultTransitionPending,
    chargeResolvePending,
    meleeResolvePending,
    mode,
    movementResolvePending,
    shootingResolvePending,
    state,
    aiScheduleTick
  ]);

  useEffect(() => {
    for (const event of lastEvents) {
      console.log(event);
    }
  }, [lastEvents]);

  const handleUnitClick = ({ unitId, modelId }: { unitId: string; modelId: string }): void => {
    if (modeRef.current !== "battle") {
      return;
    }
    const currentState = stateRef.current;
    if (isAiActiveTurn(currentState, modeRef.current, aiPlayerIdRef.current)) {
      return;
    }
    const clickedUnit = currentState.units[unitId];
    if (!clickedUnit) {
      return;
    }
    const selectClickedUnit = (): void => {
      setSelectedModelId(modelId);
      dispatch({ type: "SelectUnit", unitId });
    };

    if (
      shootingResolveTimerRef.current !== null ||
      moveResolveTimerRef.current !== null ||
      chargeResolveTimerRef.current !== null ||
      meleeResolveTimerRef.current !== null ||
      assaultTransitionTimerRef.current !== null
    ) {
      return;
    }

    if (currentState.phase !== "shooting") {
      if (currentState.phase === "assault") {
        if (assaultSubphase(currentState) === "defender_reaction") {
          return;
        }
        const pendingConsolidation = currentState.pendingConsolidation;
        if (pendingConsolidation) {
          selectClickedUnit();
          return;
        }

        const selectedId = currentState.selectedUnitId;
        if (!selectedId) {
          selectClickedUnit();
          return;
        }

        const selectedUnit = currentState.units[selectedId];
        if (!selectedUnit) {
          selectClickedUnit();
          return;
        }

        if (selectedUnit.ownerId !== currentState.activePlayerId || clickedUnit.ownerId === currentState.activePlayerId) {
          selectClickedUnit();
          return;
        }

        if (assaultSubphase(currentState) === "fight") {
          if (selectedUnit.status.locked && selectedUnit.engagedWith.includes(clickedUnit.id)) {
            queueResolveMelee(selectedId);
          }
          return;
        }

        if (selectedUnit.status.locked) {
          selectClickedUnit();
          return;
        }

        const declared = dispatch({ type: "DeclareCharge", chargerId: selectedId, targetId: unitId });
        if (declared.events.some((event) => event.type === "ActionRejected")) {
          return;
        }
        queueResolveCharge(selectedId);
        return;
      }

      selectClickedUnit();
      return;
    }

    if (shootingResolveTimerRef.current !== null) {
      return;
    }

    const pendingAdvance = currentState.pendingAdvance;
    if (pendingAdvance) {
      if (pendingAdvance.unitId === unitId) {
        selectClickedUnit();
      }
      return;
    }

    const selectedId = currentState.selectedUnitId;
    if (!selectedId) {
      selectClickedUnit();
      return;
    }

    const selectedUnit = currentState.units[selectedId];
    if (!selectedUnit) {
      selectClickedUnit();
      return;
    }

    if (selectedUnit.ownerId === clickedUnit.ownerId) {
      selectClickedUnit();
      return;
    }

    const declared = dispatch({ type: "DeclareShooting", attackerId: selectedId, targetId: unitId });
    if (declared.events.some((event) => event.type === "ActionRejected")) {
      return;
    }
    queueResolveShooting(selectedId);
  };

  useEffect(() => {
    if (!containerRef.current || rendererRef.current) {
      return;
    }

    rendererRef.current = new PixiBoardRenderer(
      {
        container: containerRef.current,
        onUnitClick: handleUnitClick,
        onWorldClick: (point) => {
          if (modeRef.current === "deploy") {
            const queue = deploymentQueueRef.current;
            const currentDeployUnitId = queue[deploymentIndexRef.current];
            if (!currentDeployUnitId) {
              setMode("battle");
              return;
            }
            const currentDeployUnit = stateRef.current.units[currentDeployUnitId];
            if (!currentDeployUnit) {
              setDeploymentIndex((prev) => prev + 1);
              return;
            }
            const clampedPoint = {
              x: Math.max(DEPLOYMENT_PADDING, Math.min(stateRef.current.board.width - DEPLOYMENT_PADDING, point.x)),
              y: Math.max(DEPLOYMENT_PADDING, Math.min(stateRef.current.board.height - DEPLOYMENT_PADDING, point.y))
            };
            if (!isPointInDeploymentZone(currentDeployUnit.ownerId, clampedPoint, stateRef.current.board)) {
              return;
            }
            const nextState = moveUnitTo(stateRef.current, currentDeployUnitId, clampedPoint);
            stateRef.current = nextState;
            setState(nextState);
            setLastEvents([
              {
                type: "UnitMoved",
                unitId: currentDeployUnitId,
                from: currentDeployUnit.pos,
                to: clampedPoint,
                movedDistance: Math.hypot(
                  clampedPoint.x - currentDeployUnit.pos.x,
                  clampedPoint.y - currentDeployUnit.pos.y
                )
              }
            ]);
            setDeployedUnitIds((prev) => (prev.includes(currentDeployUnitId) ? prev : [...prev, currentDeployUnitId]));
            setDeploymentIndex((prev) => {
              const next = prev + 1;
              if (next >= queue.length) {
                setMode("battle");
              }
              return next;
            });
            return;
          }
          if (modeRef.current !== "battle") {
            return;
          }
          if (isAiActiveTurn(stateRef.current, modeRef.current, aiPlayerIdRef.current)) {
            return;
          }
          if (
            shootingResolveTimerRef.current !== null ||
            moveResolveTimerRef.current !== null ||
            chargeResolveTimerRef.current !== null ||
            meleeResolveTimerRef.current !== null ||
            assaultTransitionTimerRef.current !== null
          ) {
            return;
          }
          const selected = selectedUnitIdRef.current;
          if (!selected) {
            return;
          }

          if (phaseRef.current === "movement") {
            const current = stateRef.current.units[selected];
            if (!current) {
              return;
            }
            const clamped = clampMoveDestination(current.pos, point);
            queueMove(selected, clamped);
            return;
          }

          if (phaseRef.current === "shooting") {
            const pendingAdvance = stateRef.current.pendingAdvance;
            if (!pendingAdvance || pendingAdvance.unitId !== selected) {
              return;
            }
            const unit = stateRef.current.units[selected];
            if (!unit) {
              return;
            }
            const clamped = clampDestination(unit.pos, point, pendingAdvance.maxDistance);
            dispatch({ type: "ResolveAdvance", unitId: selected, to: clamped });
            return;
          }

          if (phaseRef.current === "assault") {
            const pendingConsolidation = stateRef.current.pendingConsolidation;
            if (!pendingConsolidation || pendingConsolidation.unitId !== selected) {
              return;
            }
            const unit = stateRef.current.units[selected];
            if (!unit) {
              return;
            }
            const clamped = clampDestination(unit.pos, point, pendingConsolidation.maxDistance);
            dispatch({ type: "ConsolidateUnit", unitId: selected, to: clamped });
          }
        },
        onRightClick: () => {
          if (modeRef.current !== "battle") {
            return;
          }
          if (isAiActiveTurn(stateRef.current, modeRef.current, aiPlayerIdRef.current)) {
            return;
          }
          if (stateRef.current.pendingAdvance) {
            return;
          }
          if (shootingResolveTimerRef.current !== null) {
            window.clearTimeout(shootingResolveTimerRef.current);
            shootingResolveTimerRef.current = null;
            setShootingResolvePending(false);
          }
          if (moveResolveTimerRef.current !== null) {
            window.clearTimeout(moveResolveTimerRef.current);
            moveResolveTimerRef.current = null;
            setMovementResolvePending(false);
          }
          if (chargeResolveTimerRef.current !== null) {
            window.clearTimeout(chargeResolveTimerRef.current);
            chargeResolveTimerRef.current = null;
            setChargeResolvePending(false);
          }
          if (meleeResolveTimerRef.current !== null) {
            window.clearTimeout(meleeResolveTimerRef.current);
            meleeResolveTimerRef.current = null;
            setMeleeResolvePending(false);
          }
          if (assaultTransitionTimerRef.current !== null) {
            window.clearTimeout(assaultTransitionTimerRef.current);
            assaultTransitionTimerRef.current = null;
            setAssaultTransitionPending(false);
          }
          setSelectedModelId(null);
          dispatch({ type: "ClearSelection" });
        },
        onUnitHover: ({ unitId, screenX, screenY }) => {
          if (!unitId) {
            setHoveredUnit(null);
            return;
          }
          setHoveredUnit({ unitId, screenX, screenY });
        }
      },
      state
    );

    return () => {
      rendererRef.current?.destroy();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    rendererRef.current?.updateState(state, lastEvents, {
      mode,
      deployedUnitIds,
      showDeploymentZones: mode === "start" || mode === "deploy"
    });
  }, [state, lastEvents, mode, deployedUnitIds]);

  const selectedUnit = state.selectedUnitId ? state.units[state.selectedUnitId] : null;
  const selectedUnitCodex = selectedUnit ? UNIT_PANEL_CODEX[selectedUnit.unitDefId] ?? null : null;
  const selectedPortrait = selectedUnit ? portraitForModel(selectedUnit, selectedModelId) ?? selectedUnitCodex ?? null : null;
  const selectedInventory = selectedUnit ? selectedUnitCodex?.equipment ?? fallbackEquipmentFromUnit(selectedUnit) : [];
  const selectedSpecialRules = selectedUnitCodex?.specialRules ?? [];
  const hoveredEquipment = hoveredEquipmentId ? selectedInventory.find((item) => item.id === hoveredEquipmentId) ?? null : null;
  const selectedCurrentWounds = selectedUnit ? unitWoundsRemaining(selectedUnit.id, state) : 0;
  const selectedTotalWounds = selectedUnit
    ? (selectedUnitCodex?.modelCount ?? selectedUnit.models.length) * selectedUnit.woundsPerModel
    : 0;
  const woundsPercent = selectedTotalWounds > 0 ? Math.max(0, Math.min(100, (selectedCurrentWounds / selectedTotalWounds) * 100)) : 0;
  const deployCurrentUnitId = deploymentQueue[deploymentIndex] ?? null;
  const deployCurrentUnit = deployCurrentUnitId ? state.units[deployCurrentUnitId] : null;
  const themeOwnerId =
    mode === "battle"
      ? state.activePlayerId
      : mode === "deploy"
        ? deployCurrentUnit?.ownerId ?? humanPlayerId
        : selectedFaction === "space_marines"
          ? "player-1"
          : "player-2";
  const activeFaction = factionLabel(themeOwnerId);
  const hudThemeClass = activeFaction === "Space Marines" ? "theme-marines" : activeFaction === "Orks" ? "theme-orks" : "";
  const aiTurn = isAiActiveTurn(state, mode, aiPlayerId);
  const assaultStep = assaultSubphase(state);
  const pendingLabel = state.pendingAdvance
    ? `Advance pending: move ${unitLabel(state.pendingAdvance.unitId, state)} up to ${state.pendingAdvance.maxDistance}".`
    : shootingResolvePending
      ? "Resolving shooting..."
      : movementResolvePending
        ? "Resolving movement..."
        : chargeResolvePending
          ? "Resolving charge..."
          : meleeResolvePending
            ? "Resolving melee..."
            : assaultTransitionPending
              ? "Resolving defender reaction..."
            : null;
  const aiActivityLabel = aiTurn ? (aiThinking ? "AI thinking..." : aiStatus || "AI acting") : null;
  const selectedStatus = selectedUnit
    ? [
        selectedUnit.status.fallingBack ? "Falling Back" : null,
        selectedUnit.status.locked ? "Locked in Combat" : null,
        selectedUnit.status.pinned ? "Pinned" : null,
        selectedUnit.status.hasMoved ? "Moved" : null,
        selectedUnit.status.hasRun ? "Advanced" : null,
        selectedUnit.status.hasShot ? "Shot" : null,
        selectedUnit.status.firedRapidFire ? "Fired Rapid Fire" : null,
        selectedUnit.status.hasCharged ? "Charged" : null,
        selectedUnit.status.hasFought ? "Fought" : null
      ].filter((value): value is string => Boolean(value))
    : [];
  const advancePendingForSelected =
    selectedUnit && state.pendingAdvance && state.pendingAdvance.unitId === selectedUnit.id ? state.pendingAdvance : null;
  const advanceDeclareLegal =
    selectedUnit && mode === "battle" && state.phase === "shooting"
      ? isActionLegal(state, { type: "DeclareAdvance", unitId: selectedUnit.id })
      : { ok: false, reason: "Select a unit during shooting." };
  const advanceActionDisabled =
    mode !== "battle" ||
    state.phase !== "shooting" ||
    !selectedUnit ||
    Boolean(pendingLabel) ||
    aiTurn ||
    !advanceDeclareLegal.ok ||
    state.pendingAdvance !== null;
  const advanceActionHint = advancePendingForSelected
    ? `Advance rolled ${advancePendingForSelected.maxDistance}". Click the board to complete this move now.`
    : advanceDeclareLegal.ok
      ? "Roll 1D6 and immediately move that many inches instead of shooting."
      : advanceDeclareLegal.reason ?? "Advance unavailable.";
  const chargeActionDisabled =
    mode !== "battle" ||
    state.phase !== "assault" ||
    assaultStep !== "charge" ||
    !selectedUnit ||
    selectedUnit.ownerId !== state.activePlayerId ||
    selectedUnit.status.hasRun ||
    selectedUnit.status.fallingBack ||
    selectedUnit.status.locked ||
    selectedUnit.status.hasCharged ||
    Boolean(state.pendingCharge) ||
    Boolean(state.pendingConsolidation) ||
    Boolean(pendingLabel) ||
    aiTurn;
  const chargeActionHint = !selectedUnit
    ? "Select a unit first."
    : assaultStep !== "charge"
      ? "Charge declarations are only available in the charge subphase."
    : selectedUnit.status.hasRun
      ? "This unit advanced in shooting and cannot charge this assault phase."
      : chargeActionDisabled
        ? "Charge currently unavailable."
        : "Select an enemy unit on the board to declare charge.";
  const unresolvedAssaultFight = hasUnresolvedAssaultFight(state);
  const tacticalSidearmToggleAvailable = selectedUnit?.unitDefId === "sm_tactical_squad_aobr";
  const tacticalSidearmToggleDisabled =
    !selectedUnit ||
    !tacticalSidearmToggleAvailable ||
    mode !== "battle" ||
    state.phase !== "shooting" ||
    selectedUnit.ownerId !== state.activePlayerId ||
    selectedUnit.status.hasShot ||
    aiTurn ||
    Boolean(state.pendingShooting) ||
    Boolean(state.pendingAdvance) ||
    Boolean(pendingLabel);
  const tacticalShootingModeLabel = selectedUnit?.shootingMode === "sidearm" ? "Pistols" : "Boltguns";
  const endPhaseButtonLabel =
    mode === "battle" && state.phase === "assault" && assaultStep === "charge" ? "End Charge Subphase" : "End Phase";
  const endPhaseDisabled =
    mode !== "battle" ||
    Boolean(pendingLabel) ||
    aiTurn ||
    Boolean(state.pendingAdvance) ||
    unresolvedAssaultFight;

  const handleAdvanceClick = (): void => {
    if (!selectedUnit || advanceActionDisabled) {
      return;
    }
    dispatch({ type: "DeclareAdvance", unitId: selectedUnit.id });
  };

  const handleChargeClick = (): void => {
    if (chargeActionDisabled) {
      return;
    }
    setEvents((prevEvents) => [`Charge primed: click an enemy unit to declare target.`, ...prevEvents].slice(0, 10));
  };

  const handleEndPhaseClick = (): void => {
    if (endPhaseDisabled) {
      return;
    }
    dispatch({ type: "EndPhase" });
  };

  const handleToggleTacticalShootingMode = (): void => {
    if (!selectedUnit || tacticalSidearmToggleDisabled) {
      return;
    }
    dispatch({
      type: "SetUnitShootingMode",
      unitId: selectedUnit.id,
      mode: selectedUnit.shootingMode === "sidearm" ? "default" : "sidearm"
    });
  };

  return (
    <div className={`app-shell ${hudThemeClass}`}>
      <button
        className="phase-button floating-end-phase"
        onClick={handleEndPhaseClick}
        disabled={endPhaseDisabled}
      >
        {endPhaseButtonLabel}
      </button>
      <header className="top-banner">
        <div className="top-banner-turn">{mode === "battle" ? `Turn ${state.turnNumber}` : mode === "deploy" ? "Deployment" : "Setup"}</div>
        <div className="top-banner-main">
          {mode === "battle"
            ? `${factionLabel(state.activePlayerId)} ${state.phase} phase${
                state.phase === "assault" ? ` (${assaultStep.replaceAll("_", " ")})` : ""
              }`
            : mode === "deploy"
              ? `${factionLabel(deployCurrentUnit?.ownerId)} deploying`
              : mode === "end"
                ? "Battle Finished"
                : "Start Game"}
        </div>
        <div className="top-banner-step">Step: {mode === "battle" ? topStepLabel : "-"}</div>
      </header>
      <div className="board-wrap">
        <div className="board" ref={containerRef} />
        {mode === "start" ? (
          <div className="overlay-card">
            <h3>Match Setup</h3>
            <label>
              Your Team
              <select
                value={selectedFaction}
                onChange={(event) => setSelectedFaction(event.target.value as "space_marines" | "orks")}
              >
                <option value="space_marines">Space Marines</option>
                <option value="orks">Orks</option>
              </select>
            </label>
            <label>
              Opponent
              <select value={opponentMode} onChange={(event) => setOpponentMode(event.target.value as OpponentMode)}>
                <option value="human">Human (Play both sides)</option>
                <option value="ai">AI (Web Worker)</option>
              </select>
            </label>
            <label>
              Deployment
              <select
                value={deploymentMode}
                onChange={(event) => setDeploymentMode(event.target.value as DeploymentMode)}
                disabled={opponentMode === "ai"}
              >
                <option value="auto">Auto</option>
                <option value="p1p2">P1 then P2</option>
              </select>
            </label>
            {opponentMode === "ai" ? <small>AI games currently use auto deployment.</small> : null}
            <button className="phase-button" onClick={startMatch}>
              Start Battle
            </button>
          </div>
        ) : null}
        {mode === "deploy" ? (
          <div className="overlay-inline">
            Place: <strong>{deployCurrentUnit?.name ?? "Done"}</strong> ({factionLabel(deployCurrentUnit?.ownerId)}) in deployment zone
          </div>
        ) : null}
        {mode === "end" ? (
          <div className="overlay-card">
            <h3>Battle Over</h3>
            <div>Winner: {factionLabel(winnerOwnerId)}</div>
            <button
              className="phase-button"
              onClick={() => {
                setMode("start");
                setDeployedUnitIds([]);
                setDeploymentQueue([]);
                setDeploymentIndex(0);
                setAiPlayerId(null);
                setAiThinking(false);
                setAiStatus("");
                aiNextActionAtRef.current = 0;
                if (aiCooldownTimerRef.current !== null) {
                  window.clearTimeout(aiCooldownTimerRef.current);
                  aiCooldownTimerRef.current = null;
                }
              }}
            >
              Back To Setup
            </button>
          </div>
        ) : null}
        {hoveredUnit ? (
          <div className="unit-tooltip" style={{ left: hoveredUnit.screenX + 14, top: hoveredUnit.screenY + 14 }}>
            <div className="unit-tooltip-title">{state.units[hoveredUnit.unitId]?.name ?? hoveredUnit.unitId}</div>
            <div>Owner: {factionLabel(state.units[hoveredUnit.unitId]?.ownerId)}</div>
            <div>Models: {state.units[hoveredUnit.unitId]?.modelsRemaining}</div>
            <div>Wounds: {unitWoundsRemaining(hoveredUnit.unitId, state)}</div>
            <div>Model roles: {unitRoleSummary(hoveredUnit.unitId, state)}</div>
            {state.units[hoveredUnit.unitId]?.vehicleArmor ? (
              <div>
                Profile: WS {state.units[hoveredUnit.unitId]?.weaponSkill}, BS {state.units[hoveredUnit.unitId]?.ballisticSkill}, S{" "}
                {state.units[hoveredUnit.unitId]?.strength}, I {state.units[hoveredUnit.unitId]?.initiative}, A{" "}
                {state.units[hoveredUnit.unitId]?.attacksPerModel}, Front {state.units[hoveredUnit.unitId]?.vehicleArmor?.front}, Side{" "}
                {state.units[hoveredUnit.unitId]?.vehicleArmor?.side}, Rear {state.units[hoveredUnit.unitId]?.vehicleArmor?.rear}
              </div>
            ) : (
              <div>
                Profile: WS {state.units[hoveredUnit.unitId]?.weaponSkill}, BS {state.units[hoveredUnit.unitId]?.ballisticSkill}, S{" "}
                {state.units[hoveredUnit.unitId]?.strength}, T{" "}
                {state.units[hoveredUnit.unitId]?.toughnessBase
                  ? `${state.units[hoveredUnit.unitId]?.toughnessBase}(${state.units[hoveredUnit.unitId]?.toughness})`
                  : state.units[hoveredUnit.unitId]?.toughness}
                , W {state.units[hoveredUnit.unitId]?.woundsPerModel}, I {state.units[hoveredUnit.unitId]?.initiative}, A{" "}
                {state.units[hoveredUnit.unitId]?.attacksPerModel}, Ld {state.units[hoveredUnit.unitId]?.leadership}, Sv{" "}
                {state.units[hoveredUnit.unitId]?.armorSave}+
              </div>
            )}
            <div>
              Weapon: {state.units[hoveredUnit.unitId]?.weapon.id} ({state.units[hoveredUnit.unitId]?.weapon.type})
            </div>
            <div>
              Weapon Profile: R {state.units[hoveredUnit.unitId]?.weapon.range}", S {state.units[hoveredUnit.unitId]?.weapon.strength},
              AP {state.units[hoveredUnit.unitId]?.weapon.ap}, Shots {state.units[hoveredUnit.unitId]?.weapon.shots}
            </div>
            {state.units[hoveredUnit.unitId]?.weapon.template ? (
              <div>
                Template: {state.units[hoveredUnit.unitId]?.weapon.template?.kind}, radius{" "}
                {state.units[hoveredUnit.unitId]?.weapon.template?.radius}"
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <footer className={`hud ${selectedUnit ? "" : "hud-hollow"}`}>
        {selectedUnit ? (
          <>
          <section className="hud-unit-details">
          <div className="hud-label">Stats</div>
          <div className="stats-grid">
            <div className="stat-cell">
              <span>Weapon Skill</span>
              <strong>{selectedUnit?.weaponSkill ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Ballistic Skill</span>
              <strong>{selectedUnit?.ballisticSkill ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Strength</span>
              <strong>{selectedUnit?.strength ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Toughness</span>
              <strong>
                {selectedUnit ? (selectedUnit.toughnessBase ? `${selectedUnit.toughnessBase}(${selectedUnit.toughness})` : selectedUnit.toughness) : "-"}
              </strong>
            </div>
            <div className="stat-cell">
              <span>Wounds</span>
              <strong>{selectedUnit?.woundsPerModel ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Initiative</span>
              <strong>{selectedUnit?.initiative ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Attacks</span>
              <strong>{selectedUnit?.attacksPerModel ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Leadership</span>
              <strong>{selectedUnit?.leadership ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Save</span>
              <strong>{selectedUnit ? `${selectedUnit.armorSave}+` : "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Models</span>
              <strong>{selectedUnit?.modelsRemaining ?? "-"}</strong>
            </div>
          </div>
          {selectedUnit?.vehicleArmor ? (
            <div className="vehicle-armor">
              <div>Front {selectedUnit.vehicleArmor.front}</div>
              <div>Side {selectedUnit.vehicleArmor.side}</div>
              <div>Rear {selectedUnit.vehicleArmor.rear}</div>
            </div>
          ) : null}
          <div className="hud-label">Special Rules</div>
          <div className="rules-list">
            {selectedSpecialRules.length > 0 ? (
              selectedSpecialRules.map((rule) => (
                <div key={rule} className="rule-pill">
                  {rule}
                </div>
              ))
            ) : (
              <div className="rule-pill rule-pill-empty">None listed</div>
            )}
          </div>
          </section>
          <section className="hud-actions">
          <div className="hud-label">Actions</div>
          <div className="hud-actions-list">
            {mode === "battle" && state.phase === "shooting" ? (
              <>
                <button type="button" className="phase-button hud-action-button" onClick={handleAdvanceClick} disabled={advanceActionDisabled}>
                  {advancePendingForSelected ? `Advance: Move ${advancePendingForSelected.maxDistance}"` : 'Advance (1D6")'}
                </button>
                <div className="hud-actions-note">{advanceActionHint}</div>
              </>
            ) : null}
            {mode === "battle" && state.phase === "assault" && assaultStep === "charge" ? (
              <>
                <button type="button" className="phase-button hud-action-button" onClick={handleChargeClick} disabled={chargeActionDisabled}>
                  Charge (Click Enemy)
                </button>
                <div className="hud-actions-note">{chargeActionHint}</div>
              </>
            ) : null}
            {mode !== "battle" || (state.phase !== "shooting" && !(state.phase === "assault" && assaultStep === "charge")) ? (
              <div className="hud-actions-empty">No direct panel actions in this phase.</div>
            ) : null}
          </div>
          </section>
          <section className="hud-portrait-panel">
          <div className="portrait-slot portrait-slot-large">
            {selectedPortrait?.portraitSrc ? (
              <img
                className="unit-portrait-image"
                src={selectedPortrait.portraitSrc}
                alt={selectedPortrait.portraitLabel}
                loading="lazy"
              />
            ) : (
              selectedPortrait?.portraitLabel ?? "No Unit"
            )}
          </div>
          <div className="hud-selected">
            <div className="hud-value hud-unit-name">{unitLabel(state.selectedUnitId, state)}</div>
            <div className="wounds-row">
              <span>Wounds</span>
              <span>
                {selectedCurrentWounds}/{selectedTotalWounds}
              </span>
            </div>
            <div className="wounds-bar" aria-label="wounds bar">
              <div className="wounds-bar-fill" style={{ width: `${woundsPercent}%` }} />
            </div>
          </div>
          </section>
          <section className="hud-loadout">
          <div className="hud-label">Inventory</div>
          {tacticalSidearmToggleAvailable ? (
            <>
              <button
                type="button"
                className="phase-button hud-action-button"
                onClick={handleToggleTacticalShootingMode}
                disabled={tacticalSidearmToggleDisabled}
              >
                Tactical Shooting Mode: {tacticalShootingModeLabel}
              </button>
              <div className="hud-actions-note">
                Boltguns (Rapid Fire) are default. Switch to pistols to keep charge eligibility after shooting.
              </div>
            </>
          ) : null}
          <div className="inventory-grid">
            {selectedInventory.length > 0 ? (
              selectedInventory.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`inventory-item ${hoveredEquipmentId === item.id ? "is-hovered" : ""}`}
                  onMouseEnter={() => setHoveredEquipmentId(item.id)}
                  onMouseLeave={() => setHoveredEquipmentId((current) => (current === item.id ? null : current))}
                  onFocus={() => setHoveredEquipmentId(item.id)}
                  onBlur={() => setHoveredEquipmentId((current) => (current === item.id ? null : current))}
                >
                  {item.name}
                </button>
              ))
            ) : (
              <div className="inventory-empty">No equipment data</div>
            )}
          </div>
          <div className="equipment-detail">
            {hoveredEquipment ? (
              <>
                <div className="equipment-detail-title">{hoveredEquipment.name}</div>
                <div>{hoveredEquipment.detail}</div>
              </>
            ) : (
              <div className="equipment-detail-placeholder">Hover equipment to view details.</div>
            )}
          </div>
          <div className="hud-label">Status</div>
          <div>Active: {mode === "battle" ? factionLabel(state.activePlayerId) : activeFaction}</div>
          <div>Phase: {mode === "battle" ? state.phase : mode}</div>
          {mode === "battle" && state.phase === "assault" ? <div>Assault Subphase: {assaultStep.replaceAll("_", " ")}</div> : null}
          <div>Step: {mode === "battle" ? state.step : "-"}</div>
          <div>Controller: {aiTurn ? "AI" : "Human"}</div>
          <div>Unit: {selectedStatus.length > 0 ? selectedStatus.join(", ") : "Ready"}</div>
          {pendingLabel ? <div className="pending-label">{pendingLabel}</div> : null}
          {aiActivityLabel ? <div className="pending-label">{aiActivityLabel}</div> : null}

          </section>
          </>
        ) : null}
      </footer>
    </div>
  );
}
