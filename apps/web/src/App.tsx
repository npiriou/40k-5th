import { useEffect, useMemo, useRef, useState } from "react";
import { PixiBoardRenderer } from "@aobr/renderer-pixi";
import {
  applyAction,
  assaultCombatUnitIds,
  createInitialState,
  createRng,
  isActionLegal,
  resolveMoveDestination,
  type Action,
  type ActionResult,
  type Event,
  type GameState
} from "@aobr/rules-core";
import type { AiWorkerDecision, AiWorkerRequest, AiWorkerResponse } from "./ai-worker-types";
import {
  AI_ASSAULT_RESOLVE_BUFFER_MS,
  AI_CHARGE_FAIL_ANIMATION_WAIT_MS,
  AI_MELEE_ANIMATION_WAIT_MS,
  AI_MIN_MOVE_ANIMATION_WAIT_MS,
  AI_PHASE_CHANGE_DELAY_MS,
  AI_SHOOTING_ANIMATION_WAIT_MS,
  ASSAULT_PHASE_GAP_MS,
  CHARGE_RESOLVE_DELAY_MS,
  DEPLOYMENT_PADDING,
  MELEE_RESOLVE_DELAY_MS,
  MODEL_MOVE_DURATION_MS,
  MOVE_RESOLVE_DELAY_MS,
  SHOOTING_RESOLVE_DELAY_MS,
  type DeploymentMode,
  type OpponentMode,
  type SceneMode
} from "./app/config";
import { UNIT_PANEL_CODEX, equipmentForModel, portraitForModel } from "./app/codex";
import { autoDeploy } from "./app/deployment";
import { assaultResolutionSteps, assaultResolutionTimelineMs, defenderReactionSteps, defenderReactionTimelineMs, movedModelCount } from "./app/assault-timeline";
import { extractAssaultRecap, extractShootingRecap, formatEventLine, type AssaultRecap, type ShootingRecap } from "./app/event-log";
import {
  assaultSubphase,
  clampDestination,
  deploymentOrder,
  factionLabel,
  hasUnresolvedAssaultFight,
  isAiActiveTurn as computeAiActiveTurn,
  isPointInDeploymentZone,
  moveUnitTo,
  unitLabel as resolveUnitLabel,
  unitRoleSummary as summarizeUnitRoles,
  unitWoundsRemaining as countUnitWoundsRemaining
} from "./app/game-helpers";

export function App() {
  const [state, setState] = useState<GameState>(() => createInitialState(42));
  const [mode, setMode] = useState<SceneMode>("start");
  const [humanPlayerId, setHumanPlayerId] = useState<"player-1" | "player-2">("player-1");
  const [selectedFaction, setSelectedFaction] = useState<"space_marines" | "orks">("space_marines");
  const [opponentMode, setOpponentMode] = useState<OpponentMode>("human");
  const [aiPlayerIds, setAiPlayerIds] = useState<Array<"player-1" | "player-2">>([]);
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
  const [shootingRecap, setShootingRecap] = useState<ShootingRecap | null>(null);
  const [hoveredUnit, setHoveredUnit] = useState<{ unitId: string; screenX: number; screenY: number } | null>(null);
  const [hoveredEquipmentId, setHoveredEquipmentId] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [assaultRecap, setAssaultRecap] = useState<AssaultRecap | null>(null);
  const [shootingResolvePending, setShootingResolvePending] = useState(false);
  const [movementResolvePending, setMovementResolvePending] = useState(false);
  const [chargeResolvePending, setChargeResolvePending] = useState(false);
  const [meleeResolvePending, setMeleeResolvePending] = useState(false);
  const [assaultTransitionPending, setAssaultTransitionPending] = useState(false);
  const [assaultWoundAllocationTransitionPending, setAssaultWoundAllocationTransitionPending] = useState(false);
  const [rendererAnimationsPending, setRendererAnimationsPending] = useState(false);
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
  const aiPlayerIdsRef = useRef<Array<"player-1" | "player-2">>(aiPlayerIds);
  const aiNextActionAtRef = useRef(0);
  const aiCooldownTimerRef = useRef<number | null>(null);
  const selectedUnitIdRef = useRef<string | null>(state.selectedUnitId);
  const phaseRef = useRef<GameState["phase"]>(state.phase);
  const stateRef = useRef<GameState>(state);
  const modeRef = useRef<SceneMode>(mode);
  const rendererAnimationsPendingRef = useRef(false);
  const assaultWoundAllocationTransitionRef = useRef(false);
  const deploymentQueueRef = useRef<string[]>(deploymentQueue);
  const deploymentIndexRef = useRef<number>(deploymentIndex);
  const topStepTimersRef = useRef<number[]>([]);

  const unitLabel = (unitId: string | null | undefined, localState: GameState = stateRef.current): string =>
    resolveUnitLabel(unitId, localState);

  const unitWoundsRemaining = (unitId: string | null | undefined, localState: GameState = stateRef.current): number =>
    countUnitWoundsRemaining(unitId, localState);

  const unitRoleSummary = (unitId: string | null | undefined, localState: GameState = stateRef.current): string =>
    summarizeUnitRoles(unitId, localState);

  const pendingWoundDetail = (
    pending: NonNullable<GameState["pendingWoundAllocation"]>,
    localState: GameState
  ): string | null => {
    const nextIndex = pending.allocatedModelRefs.length;
    const wound = pending.pendingWounds[nextIndex];
    if (!wound) {
      return null;
    }

    const parts: string[] = [`AP ${wound.ap === 0 ? "-" : wound.ap}`];
    if (typeof wound.strength === "number") {
      parts.push(`S ${wound.strength}`);
    }

    const targetUnit = localState.units[pending.targetId];
    if (targetUnit && !targetUnit.vehicleArmor) {
      const saveValues = new Set<number>();
      for (const model of targetUnit.models) {
        const save = model.armorSave ?? targetUnit.armorSave;
        if (typeof save === "number") {
          saveValues.add(save);
        }
      }

      if (saveValues.size > 0) {
        const ignoresBySave = Array.from(saveValues).map((save) => wound.ap !== 0 && wound.ap <= save);
        const ignoresForAll = ignoresBySave.every(Boolean);
        const ignoresForNone = ignoresBySave.every((value) => !value);
        if (ignoresForAll) {
          parts.push("Ignores armor");
        } else if (ignoresForNone) {
          parts.push("Armor save allowed");
        } else {
          parts.push("Armor ignore depends on assigned model");
        }
      }
    }

    parts.push(wound.instantDeath ? "Instant Death" : "No Instant Death");
    return parts.join(" | ");
  };

  const nextPendingWoundAllocationAction = (
    localState: GameState
  ): Extract<Action, { type: "AllocateWound" }> | null => {
    const pending = localState.pendingWoundAllocation;
    if (!pending) {
      return null;
    }

    const allocationPool = pending.allocationPool
      .filter((entry) => {
        const unit = localState.units[entry.unitId];
        return Boolean(unit && unit.models.some((model) => model.id === entry.modelId));
      })
      .slice()
      .sort((a, b) => {
        const unitOrder = a.unitId.localeCompare(b.unitId);
        if (unitOrder !== 0) {
          return unitOrder;
        }
        return a.modelId.localeCompare(b.modelId);
      });

    for (const entry of allocationPool) {
      const action: Extract<Action, { type: "AllocateWound" }> = {
        type: "AllocateWound",
        targetId: entry.unitId,
        modelId: entry.modelId
      };
      if (isActionLegal(localState, action).ok) {
        return action;
      }
    }

    return null;
  };

  const activeAiControllerId = (
    localState: GameState = stateRef.current,
    localMode: SceneMode = modeRef.current,
    localAiPlayerIds: Array<"player-1" | "player-2"> = aiPlayerIdsRef.current
  ): "player-1" | "player-2" | null => {
    for (const playerId of localAiPlayerIds) {
      if (computeAiActiveTurn(localState, localMode, playerId)) {
        return playerId;
      }
    }
    return null;
  };

  const isAiActiveTurn = (
    localState: GameState = stateRef.current,
    localMode: SceneMode = modeRef.current,
    localAiPlayerIds: Array<"player-1" | "player-2"> = aiPlayerIdsRef.current
  ): boolean => activeAiControllerId(localState, localMode, localAiPlayerIds) !== null;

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

  const scheduleTimelineSteps = (steps: { delayMs: number; label: string }[]): void => {
    clearTopStepTimers();
    for (const step of steps) {
      scheduleTopStep(step.delayMs, step.label);
    }
  };

  const scheduleDefenderReactionSteps = (beforeState: GameState, result: ActionResult): number => {
    const steps = defenderReactionSteps(beforeState, result);
    if (steps.length === 0) {
      return 0;
    }
    scheduleTimelineSteps(steps);
    return steps[steps.length - 1]?.delayMs ?? 0;
  };

  const eventWithUnitNames = (value: unknown, localState: GameState): unknown => {
    if (Array.isArray(value)) {
      return value.map((entry) => eventWithUnitNames(entry, localState));
    }
    if (!value || typeof value !== "object") {
      return value;
    }

    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(record)) {
      if (typeof entryValue === "string" && key.endsWith("Id")) {
        const resolvedUnit = localState.units[entryValue];
        if (resolvedUnit) {
          output[key] = resolvedUnit.name;
          continue;
        }
      }
      output[key] = eventWithUnitNames(entryValue, localState);
    }
    return output;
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
    const steps = assaultResolutionSteps(beforeState, result);
    if (steps.length === 0) {
      return;
    }
    scheduleTimelineSteps(steps);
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
    const aiIds: Array<"player-1" | "player-2"> =
      opponentMode === "human"
        ? []
        : opponentMode === "ai"
          ? [playerId === "player-1" ? "player-2" : "player-1"]
          : ["player-1", "player-2"];
    setHumanPlayerId(playerId);
    setAiPlayerIds(aiIds);
    setWinnerOwnerId(null);
    setEvents([]);
    setLastEvents([]);
    setShootingRecap(null);
    setAssaultRecap(null);
    setAiStatus("");
    setAssaultWoundAllocationTransitionPending(false);
    setRendererAnimationsPending(false);
    aiNextActionAtRef.current = 0;
    if (aiCooldownTimerRef.current !== null) {
      window.clearTimeout(aiCooldownTimerRef.current);
      aiCooldownTimerRef.current = null;
    }
    const shouldAutoDeploy = deploymentMode === "auto" || opponentMode !== "human";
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
      setAssaultWoundAllocationTransitionPending(false);
      if (mode === "deploy") {
        setTopStepLabel("Deployment");
      } else if (mode === "end") {
        setTopStepLabel("Battle Finished");
      } else {
        setTopStepLabel("Setup");
      }
      return;
    }
    if (state.pendingWoundAllocation) {
      const pending = state.pendingWoundAllocation;
      const total = pending.pendingWounds.length;
      const nextIndex = Math.min(total, pending.allocatedModelRefs.length + 1);
      const woundedUnitName = unitLabel(pending.targetId, state);
      if (pending.source === "assault" && (rendererAnimationsPending || assaultWoundAllocationTransitionPending)) {
        setTopStepLabel(`Assault: ${woundedUnitName} taking wounds`);
        return;
      }
      const prefix = pending.source === "assault" ? "Assault" : "Shooting";
      const woundDetail = pendingWoundDetail(pending, state);
      setTopStepLabel(
        `${prefix}: ${woundedUnitName} assign wounds ${nextIndex}/${total}${woundDetail ? ` (${woundDetail})` : ""}`
      );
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
  }, [mode, rendererAnimationsPending, assaultWoundAllocationTransitionPending, state.phase, state.assaultSubphase, state.pendingWoundAllocation]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    rendererAnimationsPendingRef.current = rendererAnimationsPending;
  }, [rendererAnimationsPending]);

  useEffect(() => {
    assaultWoundAllocationTransitionRef.current = assaultWoundAllocationTransitionPending;
  }, [assaultWoundAllocationTransitionPending]);

  useEffect(() => {
    aiPlayerIdsRef.current = aiPlayerIds;
  }, [aiPlayerIds]);

  useEffect(() => {
    deploymentQueueRef.current = deploymentQueue;
  }, [deploymentQueue]);

  useEffect(() => {
    setHoveredEquipmentId(null);
    if (!selectedModelId) {
      return;
    }
    const selectedUnitId = state.selectedUnitId;
    if (!selectedUnitId) {
      setSelectedModelId(null);
      return;
    }
    const selectedUnit = state.units[selectedUnitId];
    const modelStillPresent = selectedUnit?.models.some((model) => model.id === selectedModelId) ?? false;
    if (!modelStillPresent) {
      setSelectedModelId(null);
    }
  }, [selectedModelId, state.selectedUnitId, state.units]);

  useEffect(() => {
    setHoveredEquipmentId(null);
  }, [selectedModelId]);

  useEffect(() => {
    deploymentIndexRef.current = deploymentIndex;
  }, [deploymentIndex]);

  useEffect(() => {
    if (!isAiActiveTurn(state, mode, aiPlayerIds)) {
      setAiThinking(false);
      aiBusyRef.current = false;
      aiNextActionAtRef.current = 0;
      if (aiCooldownTimerRef.current !== null) {
        window.clearTimeout(aiCooldownTimerRef.current);
        aiCooldownTimerRef.current = null;
      }
    }
  }, [aiPlayerIds, mode, state]);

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
    if (!result.nextState.pendingWoundAllocation || result.nextState.pendingWoundAllocation.source !== "assault") {
      setAssaultWoundAllocationTransitionPending(false);
    } else {
      const hasStepVisualEvent = result.events.some(
        (event): event is Extract<Event, { type: "MeleeInitiativeStepResolved" }> =>
          event.type === "MeleeInitiativeStepResolved" &&
          (event.attackerStrikers > 0 ||
            event.defenderStrikers > 0 ||
            event.attackerUnsavedInflicted > 0 ||
            event.defenderUnsavedInflicted > 0)
      );
      const opensAssaultAllocation = result.events.some(
        (event): event is Extract<Event, { type: "WoundAllocationPending" }> =>
          event.type === "WoundAllocationPending" && event.source === "assault"
      );
      if (hasStepVisualEvent && opensAssaultAllocation) {
        setAssaultWoundAllocationTransitionPending(true);
      }
    }

    const lines = result.events.map((event) =>
      formatEventLine(event, result.nextState, {
        factionLabel,
        unitLabel: resolveUnitLabel
      })
    );

    const shootingResult = extractShootingRecap(result.events);
    if (shootingResult) {
      setShootingRecap(shootingResult);
    }

    const assaultResult = extractAssaultRecap(result.events);
    if (assaultResult) {
      setAssaultRecap(assaultResult);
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

    if (action.type === "AllocateWound") {
      dispatch({ type: "SelectUnit", unitId: action.targetId }, "ai");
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
        setAiStatus("AI found no action; retrying...");
        aiNextActionAtRef.current = Math.max(aiNextActionAtRef.current, Date.now() + 120);
        armAiCooldownWake();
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
    const aiControllerId = activeAiControllerId(state, mode, aiPlayerIds);
    if (!aiControllerId) {
      return;
    }
    if (
      shootingResolvePending ||
      movementResolvePending ||
      chargeResolvePending ||
      meleeResolvePending ||
      assaultTransitionPending ||
      assaultWoundAllocationTransitionPending ||
      rendererAnimationsPending
    ) {
      setAiStatus("AI waiting for animations...");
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
    if (!worker) {
      return;
    }

    const requestId = aiRequestIdRef.current + 1;
    aiRequestIdRef.current = requestId;
    aiBusyRef.current = true;
    setAiThinking(true);
    const request: AiWorkerRequest = {
      type: "choose_action",
      requestId,
      playerId: aiControllerId,
      state
    };
    worker.postMessage(request);
  }, [
    aiPlayerIds,
    assaultTransitionPending,
    assaultWoundAllocationTransitionPending,
    chargeResolvePending,
    meleeResolvePending,
    mode,
    movementResolvePending,
    rendererAnimationsPending,
    shootingResolvePending,
    state,
    aiScheduleTick
  ]);

  useEffect(() => {
    const currentState = stateRef.current;
    for (const event of lastEvents) {
      console.log(eventWithUnitNames(event, currentState));
    }
  }, [lastEvents]);

  const handleUnitClick = ({ unitId, modelId }: { unitId: string; modelId: string }): void => {
    if (modeRef.current !== "battle") {
      return;
    }
    const currentState = stateRef.current;
    if (isAiActiveTurn(currentState, modeRef.current, aiPlayerIdsRef.current)) {
      return;
    }
    const clickedUnit = currentState.units[unitId];
    if (!clickedUnit) {
      return;
    }
    const resolveChargeTargetUnitId = (localState: GameState, requestedUnitId: string): string => {
      const requested = localState.units[requestedUnitId];
      if (!requested || !requested.isIndependentCharacter || !requested.joinedToUnitId) {
        return requestedUnitId;
      }
      const host = localState.units[requested.joinedToUnitId];
      if (!host || host.modelsRemaining <= 0) {
        return requestedUnitId;
      }
      return host.id;
    };
    const unresolvedCombatResolverForClickedUnit = (localState: GameState, clickedUnitId: string): string | null => {
      const clicked = localState.units[clickedUnitId];
      const combatStartUnitId =
        clicked?.status.locked
          ? clicked.id
          : clicked?.joinedToUnitId && localState.units[clicked.joinedToUnitId]?.status.locked
            ? clicked.joinedToUnitId
            : clickedUnitId;
      const combatIds = assaultCombatUnitIds(localState, combatStartUnitId);
      if (combatIds.length === 0) {
        return null;
      }
      const unresolved = combatIds
        .map((id) => localState.units[id])
        .filter((unit): unit is NonNullable<typeof clickedUnit> => Boolean(unit && unit.modelsRemaining > 0))
        .filter((unit) => unit.ownerId === localState.activePlayerId && unit.status.locked && !unit.status.hasFought)
        .filter((unit) =>
          unit.engagedWith.some((enemyId) => {
            const enemy = localState.units[enemyId];
            return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== unit.ownerId);
          })
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      return unresolved[0]?.id ?? null;
    };
    const selectClickedUnit = (): void => {
      setSelectedModelId(modelId);
      dispatch({ type: "SelectUnit", unitId });
    };

    if (
      shootingResolveTimerRef.current !== null ||
      moveResolveTimerRef.current !== null ||
      chargeResolveTimerRef.current !== null ||
      meleeResolveTimerRef.current !== null ||
      assaultTransitionTimerRef.current !== null ||
      rendererAnimationsPendingRef.current ||
      assaultWoundAllocationTransitionRef.current
    ) {
      return;
    }

    const pendingWoundAllocation = currentState.pendingWoundAllocation;
    if (pendingWoundAllocation) {
      const isAllocatableModel = pendingWoundAllocation.allocationPool.some(
        (entry) => entry.unitId === unitId && entry.modelId === modelId
      );
      if (!isAllocatableModel || clickedUnit.ownerId !== pendingWoundAllocation.controllerPlayerId) {
        return;
      }
      const allocate: Action = { type: "AllocateWound", targetId: unitId, modelId };
      if (!isActionLegal(currentState, allocate).ok) {
        return;
      }
      dispatch(allocate);
      return;
    }

    if (currentState.phase !== "shooting") {
      if (currentState.phase === "assault") {
        if (assaultSubphase(currentState) === "defender_reaction") {
          return;
        }
        const pendingConsolidation = currentState.pendingConsolidation;
        if (pendingConsolidation) {
          if (unitId === pendingConsolidation.unitId) {
            selectClickedUnit();
          } else {
            dispatch({ type: "SelectUnit", unitId: pendingConsolidation.unitId });
          }
          return;
        }
        if (assaultSubphase(currentState) === "fight") {
          const resolverId = unresolvedCombatResolverForClickedUnit(currentState, unitId);
          if (!resolverId) {
            selectClickedUnit();
            return;
          }
          queueResolveMelee(resolverId);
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

        if (selectedUnit.status.locked) {
          selectClickedUnit();
          return;
        }

        const targetId = resolveChargeTargetUnitId(currentState, unitId);
        const declared = dispatch({ type: "DeclareCharge", chargerId: selectedId, targetId });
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

    if (clickedUnit.ownerId === currentState.activePlayerId) {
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
          if (isAiActiveTurn(stateRef.current, modeRef.current, aiPlayerIdsRef.current)) {
            return;
          }
          if (
            shootingResolveTimerRef.current !== null ||
            moveResolveTimerRef.current !== null ||
            chargeResolveTimerRef.current !== null ||
            meleeResolveTimerRef.current !== null ||
            assaultTransitionTimerRef.current !== null ||
            rendererAnimationsPendingRef.current ||
            assaultWoundAllocationTransitionRef.current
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
            const resolved = resolveMoveDestination(stateRef.current, selected, point, {
              enforceEnemyOneInchGap: true,
              avoidBlockingTerrain: true
            });
            queueMove(selected, resolved.to);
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
            if (!pendingConsolidation) {
              return;
            }
            const consolidationUnitId = pendingConsolidation.unitId;
            if (selected !== consolidationUnitId) {
              dispatch({ type: "SelectUnit", unitId: consolidationUnitId });
            }
            const unit = stateRef.current.units[consolidationUnitId];
            if (!unit) {
              return;
            }
            const clamped = clampDestination(unit.pos, point, pendingConsolidation.maxDistance);
            dispatch({ type: "ConsolidateUnit", unitId: consolidationUnitId, to: clamped });
          }
        },
        onRightClick: () => {
          if (modeRef.current !== "battle") {
            return;
          }
          if (isAiActiveTurn(stateRef.current, modeRef.current, aiPlayerIdsRef.current)) {
            return;
          }
          if (rendererAnimationsPendingRef.current || assaultWoundAllocationTransitionRef.current) {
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
        },
        onAnimationStateChange: (isAnimating) => {
          setRendererAnimationsPending(isAnimating);
          if (
            !isAnimating &&
            assaultWoundAllocationTransitionRef.current &&
            stateRef.current.pendingWoundAllocation?.source === "assault"
          ) {
            setAssaultWoundAllocationTransitionPending(false);
          }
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
      showDeploymentZones: mode === "start" || mode === "deploy",
      suppressRuler: rendererAnimationsPending
    });
  }, [state, lastEvents]);

  useEffect(() => {
    rendererRef.current?.updateState(state, [], {
      mode,
      deployedUnitIds,
      showDeploymentZones: mode === "start" || mode === "deploy",
      suppressRuler: rendererAnimationsPending
    });
  }, [mode, deployedUnitIds, rendererAnimationsPending]);

  const selectedUnit = state.selectedUnitId ? state.units[state.selectedUnitId] : null;
  const selectedVehicleState = selectedUnit?.vehicleState ?? null;
  const selectedIsVehicle = Boolean(selectedUnit?.vehicleArmor && selectedVehicleState);
  const selectedUnitCodex = selectedUnit ? UNIT_PANEL_CODEX[selectedUnit.unitDefId] ?? null : null;
  const selectedPortrait = selectedUnit ? portraitForModel(selectedUnit, selectedModelId) ?? selectedUnitCodex ?? null : null;
  const selectedInventory = selectedUnit ? equipmentForModel(selectedUnit, selectedModelId) : [];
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
  const activeAiPlayerId = activeAiControllerId(state, mode, aiPlayerIds);
  const aiTurn = activeAiPlayerId !== null;
  const assaultStep = assaultSubphase(state);
  const pendingWoundDetailLabel = state.pendingWoundAllocation ? pendingWoundDetail(state.pendingWoundAllocation, state) : null;
  const pendingLabel = state.pendingWoundAllocation
    ? state.pendingWoundAllocation.source === "assault" && (rendererAnimationsPending || assaultWoundAllocationTransitionPending)
      ? `Assault: ${unitLabel(state.pendingWoundAllocation.targetId, state)} taking wounds...`
      : `Wound allocation (${unitLabel(state.pendingWoundAllocation.targetId, state)}): assign wounds ${Math.min(state.pendingWoundAllocation.pendingWounds.length, state.pendingWoundAllocation.allocatedModelRefs.length + 1)}/${state.pendingWoundAllocation.pendingWounds.length}${pendingWoundDetailLabel ? ` (${pendingWoundDetailLabel})` : ""}.`
    : state.pendingAdvance
    ? `Advance pending: move ${unitLabel(state.pendingAdvance.unitId, state)} up to ${state.pendingAdvance.maxDistance}".`
    : rendererAnimationsPending
      ? "Animation in progress..."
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
  const aiActivityLabel = aiTurn
    ? aiThinking
      ? `AI (${factionLabel(activeAiPlayerId)}) thinking...`
      : aiStatus || `AI (${factionLabel(activeAiPlayerId)}) acting`
    : null;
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
  const selectedVehicleDamage = selectedVehicleState
    ? [
        selectedVehicleState.shaken ? "Shaken" : null,
        selectedVehicleState.stunned ? "Stunned" : null,
        selectedVehicleState.immobilized ? "Immobilized" : null,
        selectedVehicleState.weapons.length === 0 ? "Weapon Destroyed" : null,
        selectedVehicleState.destroyedMode === "wrecked" ? "Wrecked" : null,
        selectedVehicleState.destroyedMode === "explodes" ? "Explodes" : null
      ].filter((value): value is string => Boolean(value))
    : [];
  const selectedDamageLabel = selectedIsVehicle ? (selectedVehicleDamage.length > 0 ? selectedVehicleDamage.join(", ") : "Operational") : null;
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
    state.pendingAdvance !== null ||
    rendererAnimationsPending;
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
    aiTurn ||
    rendererAnimationsPending;
  const chargeActionHint = !selectedUnit
    ? "Select a unit first."
    : assaultStep !== "charge"
      ? "Charge declarations are only available in the charge subphase."
    : selectedUnit.status.hasRun
      ? "This unit advanced in shooting and cannot charge this assault phase."
      : chargeActionDisabled
      ? "Charge currently unavailable."
      : "Select an enemy unit on the board to declare charge.";
  const nextWoundAllocationAction = nextPendingWoundAllocationAction(state);
  const autoAssignWoundsDisabled =
    mode !== "battle" ||
    !state.pendingWoundAllocation ||
    !nextWoundAllocationAction ||
    aiTurn ||
    rendererAnimationsPending ||
    shootingResolvePending ||
    movementResolvePending ||
    chargeResolvePending ||
    meleeResolvePending ||
    assaultTransitionPending ||
    assaultWoundAllocationTransitionPending;
  const autoAssignWoundsHint = !state.pendingWoundAllocation
    ? "No pending wounds to assign."
    : autoAssignWoundsDisabled
      ? "Wound assignment is temporarily unavailable."
      : "Apply all remaining wound allocations in deterministic legal order.";
  const unresolvedAssaultFight = hasUnresolvedAssaultFight(state);
  const hasRemainingPhaseActions = useMemo((): boolean => {
    if (mode !== "battle") {
      return false;
    }

    const activeUnits = Object.values(state.units).filter(
      (unit) => unit.ownerId === state.activePlayerId && unit.modelsRemaining > 0
    );
    const enemyUnits = Object.values(state.units).filter(
      (unit) => unit.ownerId !== state.activePlayerId && unit.modelsRemaining > 0
    );

    if (state.pendingWoundAllocation) {
      const pending = state.pendingWoundAllocation;
      const allocationPool = pending.allocationPool.filter((entry) => {
        const unit = state.units[entry.unitId];
        return Boolean(unit && unit.models.some((model) => model.id === entry.modelId));
      });
      return allocationPool.some((entry) =>
        isActionLegal(state, { type: "AllocateWound", targetId: entry.unitId, modelId: entry.modelId }).ok
      );
    }

    if (state.pendingAdvance) {
      const unit = state.units[state.pendingAdvance.unitId];
      if (!unit) {
        return false;
      }
      return isActionLegal(state, { type: "ResolveAdvance", unitId: unit.id, to: { ...unit.pos } }).ok;
    }

    if (state.pendingShooting) {
      return isActionLegal(state, { type: "ResolveShooting", attackerId: state.pendingShooting.attackerId }).ok;
    }

    if (state.pendingCharge) {
      return isActionLegal(state, { type: "ResolveCharge", chargerId: state.pendingCharge.chargerId }).ok;
    }

    if (state.pendingMelee) {
      return isActionLegal(state, { type: "ResolveMelee", attackerId: state.pendingMelee.attackerId }).ok;
    }

    if (state.pendingConsolidation) {
      const unit = state.units[state.pendingConsolidation.unitId];
      if (!unit) {
        return false;
      }
      return isActionLegal(state, { type: "ConsolidateUnit", unitId: unit.id, to: { ...unit.pos } }).ok;
    }

    if (state.phase === "movement") {
      for (const unit of activeUnits) {
        if (isActionLegal(state, { type: "MoveUnit", unitId: unit.id, to: { ...unit.pos } }).ok) {
          return true;
        }
      }
      for (const unit of activeUnits) {
        if (!unit.isIndependentCharacter) {
          continue;
        }
        if (isActionLegal(state, { type: "LeaveIndependentCharacter", icUnitId: unit.id }).ok) {
          return true;
        }
        for (const target of activeUnits) {
          if (target.id === unit.id) {
            continue;
          }
          if (isActionLegal(state, { type: "JoinIndependentCharacter", icUnitId: unit.id, unitId: target.id }).ok) {
            return true;
          }
        }
      }
      return false;
    }

    if (state.phase === "shooting") {
      for (const unit of activeUnits) {
        if (isActionLegal(state, { type: "DeclareAdvance", unitId: unit.id }).ok) {
          return true;
        }
      }
      for (const attacker of activeUnits) {
        for (const target of enemyUnits) {
          if (isActionLegal(state, { type: "DeclareShooting", attackerId: attacker.id, targetId: target.id }).ok) {
            return true;
          }
        }
      }
      return false;
    }

    if (state.phase === "assault" && assaultStep === "charge") {
      for (const charger of activeUnits) {
        for (const target of enemyUnits) {
          if (isActionLegal(state, { type: "DeclareCharge", chargerId: charger.id, targetId: target.id }).ok) {
            return true;
          }
        }
      }
      return false;
    }

    if (state.phase === "assault" && assaultStep === "fight") {
      for (const unit of activeUnits) {
        if (isActionLegal(state, { type: "ResolveMelee", attackerId: unit.id }).ok) {
          return true;
        }
      }
      return false;
    }

    return false;
  }, [mode, state, assaultStep]);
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
    Boolean(pendingLabel) ||
    rendererAnimationsPending;
  const tacticalShootingModeLabel = selectedUnit?.shootingMode === "sidearm" ? "Assault mode" : "Rapid Fire mode";
  const weaponProfileSelectionDisabled =
    mode !== "battle" ||
    state.phase !== "shooting" ||
    !selectedUnit ||
    selectedUnit.ownerId !== state.activePlayerId ||
    selectedUnit.status.hasShot ||
    aiTurn ||
    Boolean(state.pendingShooting) ||
    Boolean(state.pendingAdvance) ||
    Boolean(pendingLabel) ||
    rendererAnimationsPending;
  const endPhaseButtonLabel =
    mode === "battle" && state.phase === "assault" && assaultStep === "charge" ? "End Charge Subphase" : "End Phase";
  const endPhaseDisabled =
    mode !== "battle" ||
    Boolean(pendingLabel) ||
    aiTurn ||
    Boolean(state.pendingAdvance) ||
    unresolvedAssaultFight ||
    rendererAnimationsPending;
  const endPhaseButtonShouldShine = mode === "battle" && !endPhaseDisabled && !hasRemainingPhaseActions;
  const selectedIsIndependentCharacter = Boolean(selectedUnit?.isIndependentCharacter);
  const icJoinCandidates =
    selectedUnit && selectedIsIndependentCharacter && mode === "battle" && state.phase === "movement"
      ? Object.values(state.units)
          .filter((unit) => unit.id !== selectedUnit.id)
          .filter((unit) => isActionLegal(state, { type: "JoinIndependentCharacter", icUnitId: selectedUnit.id, unitId: unit.id }).ok)
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
  const icLeaveLegal =
    selectedUnit && selectedIsIndependentCharacter && mode === "battle" && state.phase === "movement"
      ? isActionLegal(state, { type: "LeaveIndependentCharacter", icUnitId: selectedUnit.id })
      : { ok: false, reason: "Select an independent character in movement phase." };
  const icActionCommonBlocked =
    mode !== "battle" ||
    state.phase !== "movement" ||
    !selectedUnit ||
    !selectedIsIndependentCharacter ||
    selectedUnit.ownerId !== state.activePlayerId ||
    Boolean(pendingLabel) ||
    aiTurn ||
    rendererAnimationsPending;
  const icJoinHint = selectedUnit?.joinedToUnitId
    ? icLeaveLegal.ok
      ? `Joined to ${unitLabel(selectedUnit.joinedToUnitId, state)}. Leave to move or act separately.`
      : icLeaveLegal.reason ?? "Leave unavailable."
    : icJoinCandidates.length > 0
      ? "Join a nearby friendly unit. Both units count as moved this phase."
      : "No eligible friendly unit within 2\" and legal state to join.";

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

  const handleAutoAssignWoundsClick = (): void => {
    if (autoAssignWoundsDisabled) {
      return;
    }

    let guard = 0;
    while (guard < 512) {
      const action = nextPendingWoundAllocationAction(stateRef.current);
      if (!action) {
        return;
      }
      const result = dispatch(action);
      if (result.events.some((event) => event.type === "ActionRejected")) {
        return;
      }
      guard += 1;
    }

    setEvents((prevEvents) => ["Auto-assign wounds stopped: safety guard reached.", ...prevEvents].slice(0, 10));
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

  const handleSetWeaponProfile = (slotId: string, profileId: string): void => {
    if (!selectedUnit || weaponProfileSelectionDisabled) {
      return;
    }
    dispatch({
      type: "SetUnitWeaponProfile",
      unitId: selectedUnit.id,
      slotId,
      profileId
    });
  };

  const handleJoinIndependentCharacter = (unitId: string): void => {
    if (!selectedUnit || icActionCommonBlocked) {
      return;
    }
    dispatch({ type: "JoinIndependentCharacter", icUnitId: selectedUnit.id, unitId });
  };

  const handleLeaveIndependentCharacter = (): void => {
    if (!selectedUnit || icActionCommonBlocked || !selectedUnit.joinedToUnitId || !icLeaveLegal.ok) {
      return;
    }
    dispatch({ type: "LeaveIndependentCharacter", icUnitId: selectedUnit.id });
  };

  return (
    <div className={`app-shell ${hudThemeClass}`}>
      <div className="floating-phase-actions">
        {mode === "battle" && state.pendingWoundAllocation ? (
          <button
            type="button"
            className="phase-button floating-auto-assign"
            onClick={handleAutoAssignWoundsClick}
            disabled={autoAssignWoundsDisabled}
            title={autoAssignWoundsHint}
          >
            Auto-Assign Wounds
          </button>
        ) : null}
        <button
          className={`phase-button floating-end-phase${endPhaseButtonShouldShine ? " phase-button-shiny" : ""}`}
          onClick={handleEndPhaseClick}
          disabled={endPhaseDisabled}
        >
          {endPhaseButtonLabel}
        </button>
      </div>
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
                disabled={opponentMode === "ai_vs_ai"}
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
                <option value="ai_vs_ai">AI vs AI (Web Worker)</option>
              </select>
            </label>
            <label>
              Deployment
              <select
                value={deploymentMode}
                onChange={(event) => setDeploymentMode(event.target.value as DeploymentMode)}
                disabled={opponentMode !== "human"}
              >
                <option value="auto">Auto</option>
                <option value="p1p2">P1 then P2</option>
              </select>
            </label>
            {opponentMode === "ai" ? <small>AI opponent games currently use auto deployment.</small> : null}
            {opponentMode === "ai_vs_ai" ? <small>AI controls both teams and uses auto deployment.</small> : null}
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
                setAiPlayerIds([]);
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
            {state.units[hoveredUnit.unitId]?.vehicleArmor ? null : (
              <div>Wounds: {unitWoundsRemaining(hoveredUnit.unitId, state)}</div>
            )}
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
            {state.units[hoveredUnit.unitId]?.vehicleState ? (
              <div>
                Vehicle Damage:{" "}
                {[
                  state.units[hoveredUnit.unitId]?.vehicleState?.shaken ? "Shaken" : null,
                  state.units[hoveredUnit.unitId]?.vehicleState?.stunned ? "Stunned" : null,
                  state.units[hoveredUnit.unitId]?.vehicleState?.immobilized ? "Immobilized" : null,
                  state.units[hoveredUnit.unitId]?.vehicleState?.weapons?.length === 0 ? "Weapon Destroyed" : null,
                  state.units[hoveredUnit.unitId]?.vehicleState?.destroyedMode === "wrecked" ? "Wrecked" : null,
                  state.units[hoveredUnit.unitId]?.vehicleState?.destroyedMode === "explodes" ? "Explodes" : null
                ]
                  .filter((value): value is string => Boolean(value))
                  .join(", ") || "None"}
              </div>
            ) : null}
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
            {selectedIsVehicle ? null : (
              <div className="stat-cell">
                <span>Toughness</span>
                <strong>
                  {selectedUnit ? (selectedUnit.toughnessBase ? `${selectedUnit.toughnessBase}(${selectedUnit.toughness})` : selectedUnit.toughness) : "-"}
                </strong>
              </div>
            )}
            {selectedIsVehicle ? null : (
              <div className="stat-cell">
                <span>Wounds</span>
                <strong>{selectedUnit?.woundsPerModel ?? "-"}</strong>
              </div>
            )}
            <div className="stat-cell">
              <span>Initiative</span>
              <strong>{selectedUnit?.initiative ?? "-"}</strong>
            </div>
            <div className="stat-cell">
              <span>Attacks</span>
              <strong>{selectedUnit?.attacksPerModel ?? "-"}</strong>
            </div>
            {selectedIsVehicle ? null : (
              <div className="stat-cell">
                <span>Leadership</span>
                <strong>{selectedUnit?.leadership ?? "-"}</strong>
              </div>
            )}
            {selectedIsVehicle ? null : (
              <div className="stat-cell">
                <span>Save</span>
                <strong>{selectedUnit ? `${selectedUnit.armorSave}+` : "-"}</strong>
              </div>
            )}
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
          {selectedIsVehicle ? (
            <>
              <div className="hud-label">Vehicle Damage</div>
              <div>{selectedVehicleDamage.length > 0 ? selectedVehicleDamage.join(", ") : "None"}</div>
            </>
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
            {mode === "battle" && state.phase === "movement" && selectedIsIndependentCharacter ? (
              <>
                {selectedUnit?.joinedToUnitId ? (
                  <button
                    type="button"
                    className="phase-button hud-action-button"
                    onClick={handleLeaveIndependentCharacter}
                    disabled={icActionCommonBlocked || !icLeaveLegal.ok}
                  >
                    Leave {unitLabel(selectedUnit.joinedToUnitId, state)}
                  </button>
                ) : icJoinCandidates.length > 0 ? (
                  icJoinCandidates.map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      className="phase-button hud-action-button"
                      onClick={() => handleJoinIndependentCharacter(candidate.id)}
                      disabled={icActionCommonBlocked}
                    >
                      Join {candidate.name}
                    </button>
                  ))
                ) : (
                  <button type="button" className="phase-button hud-action-button" disabled>
                    Join Unit
                  </button>
                )}
                <div className="hud-actions-note">{icJoinHint}</div>
              </>
            ) : null}
            {mode !== "battle" ||
            (state.phase !== "shooting" &&
              !(state.phase === "assault" && assaultStep === "charge") &&
              !(state.phase === "movement" && selectedIsIndependentCharacter)) ? (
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
            {selectedIsVehicle ? (
              <div className="wounds-row">
                <span>Damage</span>
                <span>{selectedDamageLabel}</span>
              </div>
            ) : (
              <>
                <div className="wounds-row">
                  <span>Wounds</span>
                  <span>
                    {selectedCurrentWounds}/{selectedTotalWounds}
                  </span>
                </div>
                <div className="wounds-bar" aria-label="wounds bar">
                  <div className="wounds-bar-fill" style={{ width: `${woundsPercent}%` }} />
                </div>
              </>
            )}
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
                Shooting Profile: {tacticalShootingModeLabel}
              </button>
            </>
          ) : null}
          <div className="inventory-grid">
            {selectedInventory.length > 0 ? (
              selectedInventory.map((item) => {
                const profileChoice = item.profileChoice;
                if (profileChoice) {
                  return (
                  <div
                    key={item.id}
                    className={`inventory-item ${hoveredEquipmentId === item.id ? "is-hovered" : ""}`}
                    onMouseEnter={() => setHoveredEquipmentId(item.id)}
                    onMouseLeave={() => setHoveredEquipmentId((current) => (current === item.id ? null : current))}
                  >
                    <div>{item.name}</div>
                    <div className="inventory-profile-choice">
                      {profileChoice.options.map((option) => (
                        <button
                          key={`${item.id}_${option.id}`}
                          type="button"
                          className={`inventory-profile-option ${profileChoice.selectedId === option.id ? "is-selected" : ""}`}
                          onClick={() => handleSetWeaponProfile(profileChoice.slotId, option.id)}
                          onMouseEnter={() => setHoveredEquipmentId(item.id)}
                          onFocus={() => setHoveredEquipmentId(item.id)}
                          disabled={weaponProfileSelectionDisabled}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  );
                }
                return (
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
                );
              })
            ) : (
              <div className="inventory-empty">{selectedModelId ? "No equipment data for selected model" : "Click a model to view inventory"}</div>
            )}
          </div>
          <div className="equipment-detail">
            {hoveredEquipment ? (
              <>
                <div className="equipment-detail-title">{hoveredEquipment.name}</div>
                <div>{hoveredEquipment.detail}</div>
                {hoveredEquipment.profileChoice
                  ? hoveredEquipment.profileChoice.options.map((option) => (
                      <div key={`${hoveredEquipment.id}_detail_${option.id}`}>
                        {option.label}: {option.detail}
                      </div>
                    ))
                  : null}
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
          <div>Controller: {aiTurn ? `AI (${factionLabel(activeAiPlayerId)})` : "Human"}</div>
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
