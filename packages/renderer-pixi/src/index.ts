import { Application, Container, Graphics, Sprite, Text, type FederatedPointerEvent } from "pixi.js";
import { Viewport } from "pixi-viewport";
import { isActionLegal, resolveMoveDestination, type Event, type GameState, type ModelState, type UnitState } from "@aobr/rules-core";

const PX_PER_INCH = 20;
const INITIAL_TABLE_ZOOM = 1.5;
const MAX_MOVE_PREVIEW_INCHES = 6;
const MAX_CHARGE_PREVIEW_INCHES = 6;
const MOVE_PREVIEW_QUANTIZE_PER_INCH = 1;
const MOVE_PREVIEW_SOLVE_INTERVAL_MS = 90;
const MOVE_PREVIEW_CACHE_LIMIT = 192;
const TEMPLATE_ANIM_DURATION_SEC = 0.65;
const MOVE_FX_DURATION_SEC = 0.3;
const CHARGE_FX_DURATION_SEC = 0.82;
const MELEE_STRIKE_DURATION_SEC = 0.46;
const MELEE_STRIKE_STAGGER_SEC = 0.14;
const ASSAULT_PHASE_GAP_SEC = 0.5;
const ASSAULT_INIT_GAP_SEC = 0.5;
const MODEL_MOVE_DURATION_SEC = 0.1;
const PROJECTILE_DOT_DURATION_SEC = 0.22;
const PROJECTILE_DOT_STAGGER_SEC = 0.014;
const PROJECTILE_MODEL_STAGGER_SEC = 0.05;
const SHOOTING_WEAPON_GROUP_DELAY_SEC = 0.25;
const ASSAULT_SHAKE_CHARGE_SEC = 0.16;
const ASSAULT_SHAKE_MELEE_SEC = 0.24;
const MORALE_ANIM_DURATION_SEC = 1.0;
const FALLBACK_FX_DURATION_SEC = 0.6;
const DYING_ANIM_DURATION_SEC = 0.42;
const DAMAGE_POPUP_DURATION_SEC = 0.62;
const DAMAGE_POPUP_RISE_PX = 18;
const VEHICLE_DAMAGE_POPUP_DURATION_SEC = 0.92;
const VEHICLE_DAMAGE_POPUP_STAGGER_SEC = 0.34;
const EXPLOSION_FX_DURATION_SEC = 1.05;
const EXPLOSION_FX_MAX_RADIUS_PX = 72;
const DEFAULT_MODEL_RADIUS_INCHES = 0.45;

export interface RendererOptions {
  container: HTMLElement;
  onUnitClick?: (payload: { unitId: string; modelId: string }) => void;
  onWorldClick?: (point: { x: number; y: number }) => void;
  onRightClick?: () => void;
  onUnitHover?: (payload: { unitId: string | null; screenX: number; screenY: number }) => void;
  onAnimationStateChange?: (isAnimating: boolean) => void;
}

type PresentationMode = "start" | "deploy" | "battle" | "end";

interface PresentationState {
  mode: PresentationMode;
  deployedUnitIds: Set<string>;
  showDeploymentZones: boolean;
  suppressRuler: boolean;
}

export class PixiBoardRenderer {
  private readonly app: Application;
  private readonly viewport: Viewport;
  private readonly terrainLayer: Container;
  private readonly unitsLayer: Container;
  private readonly overlayLayer: Container;
  private readonly labelsLayer: Container;
  private readonly damageTextLayer: Container;
  private readonly terrainGraphics: Graphics;
  private readonly deploymentZoneGraphics: Graphics;
  private readonly overlayGraphics: Graphics;
  private readonly ghostGraphics: Graphics;
  private readonly boardGraphics: Graphics;
  private readonly boardBackground: Sprite;
  private readonly motionGraphics: Graphics;
  private readonly meleeGraphics: Graphics;
  private readonly moraleGraphics: Graphics;
  private readonly deathGraphics: Graphics;
  private readonly explosionGraphics: Graphics;
  private readonly shotGraphics: Graphics;
  private readonly templateGraphics: Graphics;
  private readonly hoverLabel: Text;
  private readonly modelVisuals = new Map<
    string,
    {
      root: Container;
      portrait: Sprite;
      mask: Graphics;
      overlay: Graphics;
    }
  >();
  private readonly portraitTextureCache = new Map<string, Sprite["texture"]>();
  private readonly unitLabels = new Map<string, Text>();
  private readonly unitFlags = new Map<string, Graphics>();
  private readonly modelVisualPos = new Map<string, { x: number; y: number }>();
  private readonly modelTargetPos = new Map<string, { x: number; y: number }>();
  private readonly modelMoveAnims = new Map<
    string,
    {
      from: { x: number; y: number };
      to: { x: number; y: number };
      delaySec: number;
      durationSec: number;
      elapsedSec: number;
    }
  >();
  private readonly pendingModelRemovalDelays = new Map<string, number>();
  private readonly unitVisualPos = new Map<string, { x: number; y: number }>();
  private readonly unitTargetPos = new Map<string, { x: number; y: number }>();
  private readonly modelsRemainingVisualOverride = new Map<string, number>();
  private state: GameState;
  private selectedUnitDistance = "";
  private hoveredUnitId: string | null = null;
  private readonly projectileFx: Array<{
    from: { x: number; y: number };
    to: { x: number; y: number };
    duration: number;
    t: number;
    delay: number;
    radius: number;
    lineWidth: number;
  }> = [];
  private templateAnim:
    | {
        kind: "flame" | "blast";
        origin: { x: number; y: number };
        center: { x: number; y: number };
        segmentEnd?: { x: number; y: number };
        radiusPx: number;
        t: number;
      }
    | null = null;
  private readonly motionFx: Array<{
    from: { x: number; y: number };
    to: { x: number; y: number };
    duration: number;
    t: number;
    delay: number;
    color: number;
  }> = [];
  private readonly meleeFx: Array<{
    from: { x: number; y: number };
    to: { x: number; y: number };
    duration: number;
    t: number;
    delay: number;
    color: number;
    sizeScale: number;
  }> = [];
  private readonly moraleFx: Array<{
    unitId: string;
    duration: number;
    t: number;
    delay: number;
    passed: boolean;
  }> = [];
  private readonly deathFx: Array<{
    x: number;
    y: number;
    duration: number;
    t: number;
    delay: number;
    color: number;
  }> = [];
  private readonly explosionFx: Array<{
    x: number;
    y: number;
    duration: number;
    t: number;
    delay: number;
    maxRadius: number;
  }> = [];
  private readonly damagePopups: Array<{
    text: Text;
    baseX: number;
    baseY: number;
    duration: number;
    t: number;
    delay: number;
    risePx: number;
  }> = [];
  private readonly casualtyTimeline: Array<{
    unitId: string;
    removeCount: number;
    delay: number;
  }> = [];
  private assaultShake:
    | {
        duration: number;
        t: number;
        amplitudePx: number;
      }
    | null = null;
  private presentation: PresentationState = {
    mode: "start",
    deployedUnitIds: new Set<string>(),
    showDeploymentZones: true,
    suppressRuler: false
  };
  private readonly onAnimationStateChange: ((isAnimating: boolean) => void) | undefined;
  private readonly meleeRoundAnimationSuppressedBySteps = new Set<string>();
  private animationBusy = false;
  private movementPreviewCacheStateRef: GameState | null = null;
  private readonly movementPreviewCache = new Map<string, ReturnType<typeof resolveMoveDestination>>();
  private movementPreviewLastSolveAtMs = 0;
  private movementPreviewLastResult: ReturnType<typeof resolveMoveDestination> | null = null;

  private isRulerPhase(phase: GameState["phase"]): boolean {
    if (this.presentation.suppressRuler) {
      return false;
    }
    if (phase === "movement") {
      return true;
    }
    if (phase === "shooting") {
      return this.state.pendingAdvance !== null;
    }
    if (phase === "assault") {
      return this.assaultSubphase() === "charge" || this.state.pendingConsolidation !== null;
    }
    return false;
  }

  private assaultSubphase(): "charge" | "defender_reaction" | "fight" {
    if (this.state.phase !== "assault") {
      return "charge";
    }
    return this.state.assaultSubphase ?? "fight";
  }

  private canShowRulerForSelected(unit: UnitState): boolean {
    if (this.presentation.mode !== "battle") {
      return false;
    }
    if (unit.modelsRemaining <= 0) {
      return false;
    }
    if (this.state.phase === "assault" && this.state.pendingConsolidation?.unitId === unit.id) {
      return true;
    }
    if (unit.ownerId !== this.state.activePlayerId) {
      return false;
    }
    if (this.state.phase === "movement") {
      return !unit.status.hasMoved && !unit.status.fallingBack && !unit.status.locked;
    }
    if (this.state.phase === "shooting") {
      return this.state.pendingAdvance?.unitId === unit.id;
    }
    if (this.state.phase === "assault") {
      if (this.assaultSubphase() !== "charge") {
        return false;
      }
      return !unit.status.hasCharged && !unit.status.hasRun && !unit.status.fallingBack && !unit.status.locked;
    }
    return false;
  }

  private modelCanShootThisPhase(unit: UnitState, modelId: string): boolean {
    if (this.state.phase !== "shooting") {
      return true;
    }
    if (unit.status.locked || unit.status.hasShot || unit.modelsRemaining <= 0) {
      return false;
    }
    const model = unit.models.find((candidate) => candidate.id === modelId);
    const weapon = model?.rangedWeapon ?? unit.weapon;
    if (!weapon) {
      return false;
    }
    if (!Number.isFinite(weapon.range) || weapon.range <= 0) {
      return false;
    }
    if (!Number.isFinite(weapon.shots) || weapon.shots <= 0) {
      return false;
    }
    if (weapon.type === "rapid_fire" && unit.status.hasMoved && weapon.range > 12 && !unit.vehicleState) {
      return false;
    }
    if (weapon.type === "heavy" && unit.status.hasMoved && !unit.vehicleState) {
      return false;
    }
    return true;
  }

  private selectedUnitForShootingAim(): UnitState | null {
    if (this.presentation.mode !== "battle") {
      return null;
    }
    if (this.state.phase !== "shooting") {
      return null;
    }
    if (this.state.pendingWoundAllocation || this.state.pendingAdvance || this.state.pendingShooting) {
      return null;
    }
    const selectedUnitId = this.state.selectedUnitId;
    if (!selectedUnitId) {
      return null;
    }
    const selectedUnit = this.state.units[selectedUnitId];
    if (!selectedUnit) {
      return null;
    }
    if (
      selectedUnit.ownerId !== this.state.activePlayerId ||
      selectedUnit.modelsRemaining <= 0 ||
      selectedUnit.status.locked ||
      selectedUnit.status.hasShot
    ) {
      return null;
    }
    const hasShooter = this.activeModels(selectedUnit).some((model) => this.modelCanShootThisPhase(selectedUnit, model.id));
    return hasShooter ? selectedUnit : null;
  }

  private drawShootingAimLasers(unit: UnitState, world: { x: number; y: number }): void {
    this.overlayGraphics.lineStyle(1.5, 0xff7f7f, 0.62);
    for (const model of this.activeModels(unit)) {
      if (!this.modelCanShootThisPhase(unit, model.id)) {
        continue;
      }
      const fromX = model.pos.x * PX_PER_INCH;
      const fromY = model.pos.y * PX_PER_INCH;
      this.overlayGraphics.moveTo(fromX, fromY);
      this.overlayGraphics.lineTo(world.x, world.y);
    }
    this.overlayGraphics.lineStyle(1, 0xffd5d5, 0.9);
    this.overlayGraphics.drawCircle(world.x, world.y, 4);
    this.overlayGraphics.beginFill(0xffd5d5, 0.95);
    this.overlayGraphics.drawCircle(world.x, world.y, 1.8);
    this.overlayGraphics.endFill();
  }

  private unitIsVisible(unitId: string): boolean {
    if (this.presentation.mode === "battle" || this.presentation.mode === "end") {
      return true;
    }
    if (this.presentation.mode === "start") {
      return false;
    }
    return this.presentation.deployedUnitIds.has(unitId);
  }

  private updateBoardCursor(hoveredModel: { unitId: string; modelId: string } | null): void {
    const pending = this.state.pendingWoundAllocation;
    if (!pending) {
      const shootingAimUnit = this.selectedUnitForShootingAim();
      (this.app.view as HTMLCanvasElement).style.cursor = shootingAimUnit ? "crosshair" : "default";
      return;
    }
    if (!hoveredModel) {
      (this.app.view as HTMLCanvasElement).style.cursor = "not-allowed";
      return;
    }
    const hoveredUnit = this.state.units[hoveredModel.unitId];
    const controlledByAllocator = hoveredUnit?.ownerId === pending.controllerPlayerId;
    const allocatable = pending.allocationPool.some(
      (entry) => entry.unitId === hoveredModel.unitId && entry.modelId === hoveredModel.modelId
    );
    const legalAllocation = isActionLegal(this.state, {
      type: "AllocateWound",
      targetId: hoveredModel.unitId,
      modelId: hoveredModel.modelId
    }).ok;
    (this.app.view as HTMLCanvasElement).style.cursor =
      controlledByAllocator && allocatable && legalAllocation ? "crosshair" : "not-allowed";
  }

  private drawUnitGhost(unit: UnitState, dxPx: number, dyPx: number, previewModels?: ModelState[]): void {
    const models = previewModels ?? this.activeModels(unit);
    if (models.length === 0) {
      return;
    }
    const previewCenter =
      previewModels && previewModels.length > 0
        ? previewModels.reduce(
            (acc, model) => ({ x: acc.x + model.pos.x, y: acc.y + model.pos.y }),
            { x: 0, y: 0 }
          )
        : null;
    const previewDxPx = previewCenter ? (previewCenter.x / previewModels!.length - unit.pos.x) * PX_PER_INCH : dxPx;
    const previewDyPx = previewCenter ? (previewCenter.y / previewModels!.length - unit.pos.y) * PX_PER_INCH : dyPx;
    const previewFacing =
      Math.abs(previewDxPx) > 1e-6 || Math.abs(previewDyPx) > 1e-6 ? Math.atan2(previewDyPx, previewDxPx) : this.unitFacingRadians(unit);
    this.ghostGraphics.lineStyle(2, 0x53c8ff, 0.75);
    for (const model of models) {
      const radiusPx = model.baseRadius * PX_PER_INCH;
      const x = model.pos.x * PX_PER_INCH + (previewModels ? 0 : dxPx);
      const y = model.pos.y * PX_PER_INCH + (previewModels ? 0 : dyPx);
      this.ghostGraphics.beginFill(0x53c8ff, 0.2);
      this.ghostGraphics.drawCircle(x, y, radiusPx);
      this.ghostGraphics.endFill();
      if (unit.vehicleState) {
        this.drawVehicleFrontMarker(this.ghostGraphics, radiusPx, previewFacing, { x, y }, 0x9fe4ff, 0.9);
      }
    }
  }

  private resolveMovementPreviewCached(
    unitId: string,
    world: { x: number; y: number },
    maxDistance: number,
    options?: { enforceEnemyOneInchGap?: boolean; avoidBlockingTerrain?: boolean; fastPreview?: boolean }
  ): ReturnType<typeof resolveMoveDestination> {
    if (this.movementPreviewCacheStateRef !== this.state) {
      this.movementPreviewCacheStateRef = this.state;
      this.movementPreviewCache.clear();
      this.movementPreviewLastResult = null;
      this.movementPreviewLastSolveAtMs = 0;
    }

    const worldInches = { x: world.x / PX_PER_INCH, y: world.y / PX_PER_INCH };
    const qx = Math.round(worldInches.x * MOVE_PREVIEW_QUANTIZE_PER_INCH);
    const qy = Math.round(worldInches.y * MOVE_PREVIEW_QUANTIZE_PER_INCH);
    const enforceEnemyOneInchGap = options?.enforceEnemyOneInchGap ?? true;
    const avoidBlockingTerrain = options?.avoidBlockingTerrain ?? true;
    const fastPreview = options?.fastPreview ?? false;
    const cacheKey = `${unitId}:${maxDistance.toFixed(3)}:${enforceEnemyOneInchGap ? 1 : 0}:${avoidBlockingTerrain ? 1 : 0}:${fastPreview ? 1 : 0}:${qx}:${qy}`;
    const cached = this.movementPreviewCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const nowMs = performance.now();
    if (nowMs - this.movementPreviewLastSolveAtMs < MOVE_PREVIEW_SOLVE_INTERVAL_MS) {
      const unit = this.state.units[unitId];
      if (!unit) {
        return { to: { ...worldInches }, adjusted: false, legal: false };
      }
      const dx = worldInches.x - unit.pos.x;
      const dy = worldInches.y - unit.pos.y;
      const dist = Math.hypot(dx, dy);
      const factor = dist > maxDistance && dist > 1e-6 ? maxDistance / dist : 1;
      const to = {
        x: unit.pos.x + dx * factor,
        y: unit.pos.y + dy * factor
      };
      const translated = {
        to,
        adjusted: factor < 1,
        legal: true,
        models: unit.models.map((model) => ({
          ...model,
          pos: {
            x: model.pos.x + to.x - unit.pos.x,
            y: model.pos.y + to.y - unit.pos.y
          }
        }))
      };
      this.movementPreviewLastResult = translated;
      return translated;
    }

    const result = resolveMoveDestination(
      this.state,
      unitId,
      worldInches,
      {
        enforceEnemyOneInchGap,
        avoidBlockingTerrain,
        fastPreview,
        maxDistance
      }
    );
    this.movementPreviewLastSolveAtMs = nowMs;
    this.movementPreviewLastResult = result;
    this.movementPreviewCache.set(cacheKey, result);
    if (this.movementPreviewCache.size > MOVE_PREVIEW_CACHE_LIMIT) {
      const firstKey = this.movementPreviewCache.keys().next().value;
      if (firstKey) {
        this.movementPreviewCache.delete(firstKey);
      }
    }
    return result;
  }

  private unitFacingRadians(unit: UnitState): number {
    if (Number.isFinite(unit.facingRadians)) {
      return unit.facingRadians as number;
    }
    return unit.ownerId === "player-1" ? 0 : Math.PI;
  }

  private drawVehicleFrontMarker(
    graphics: Graphics,
    radiusPx: number,
    facingRadians: number,
    center: { x: number; y: number },
    color: number,
    alpha: number
  ): void {
    const ux = Math.cos(facingRadians);
    const uy = Math.sin(facingRadians);
    const nx = -uy;
    const ny = ux;
    const tipDist = radiusPx + 3;
    const baseDist = Math.max(2, radiusPx - 1.5);
    const halfWidth = Math.max(2.5, radiusPx * 0.22);
    const tipX = center.x + ux * tipDist;
    const tipY = center.y + uy * tipDist;
    const leftX = center.x + ux * baseDist + nx * halfWidth;
    const leftY = center.y + uy * baseDist + ny * halfWidth;
    const rightX = center.x + ux * baseDist - nx * halfWidth;
    const rightY = center.y + uy * baseDist - ny * halfWidth;
    graphics.lineStyle(1, 0x111820, alpha * 0.95);
    graphics.beginFill(color, alpha);
    graphics.moveTo(tipX, tipY);
    graphics.lineTo(leftX, leftY);
    graphics.lineTo(rightX, rightY);
    graphics.lineTo(tipX, tipY);
    graphics.endFill();
  }

  private modelRadiusInches(unit: UnitState, modelId: string): number {
    const model = unit.models.find((candidate) => candidate.id === modelId);
    if (!model || !Number.isFinite(model.baseRadius) || model.baseRadius <= 0) {
      return DEFAULT_MODEL_RADIUS_INCHES;
    }
    return model.baseRadius;
  }

  private modelRadiusPx(unit: UnitState, modelId: string): number {
    return this.modelRadiusInches(unit, modelId) * PX_PER_INCH;
  }

  private unitPortraitPath(unit: UnitState): string {
    const byUnitDefId: Record<string, string> = {
      sm_captain_aobr: "/portraits/space-marines/sm_captain_aobr.webp",
      sm_tactical_squad_aobr: "/portraits/space-marines/sm_tactical_squad_aobr.webp",
      sm_terminator_squad_aobr: "/portraits/space-marines/sm_terminator_squad_aobr.webp",
      sm_dreadnought_aobr: "/portraits/space-marines/sm_dreadnought_aobr.webp",
      ork_warboss_aobr: "/portraits/orks/ork_warboss_aobr.webp",
      ork_nobz_mob_aobr: "/portraits/orks/ork_nobz_mob_aobr.webp",
      ork_boyz_mob_aobr: "/portraits/orks/ork_boyz_mob_aobr.webp",
      ork_deffkoptas_aobr: "/portraits/orks/ork_deffkoptas_aobr.webp"
    };
    const byDef = byUnitDefId[unit.unitDefId];
    if (byDef) {
      return byDef;
    }
    return unit.ownerId === "player-1"
      ? "/portraits/space-marines/sm_tactical_squad_aobr.webp"
      : "/portraits/orks/ork_boyz_mob_aobr.webp";
  }

  private modelPortraitPath(unit: UnitState, modelId: string): string {
    const model = unit.models.find((candidate) => candidate.id === modelId);
    if (!model) {
      return this.unitPortraitPath(unit);
    }
    if (unit.unitDefId === "sm_tactical_squad_aobr") {
      if (model.role === "sergeant") {
        return "/portraits/space-marines/sm_tactical_sergeant_aobr.webp";
      }
      if (model.rangedWeapon?.id === "w_flamer") {
        return "/portraits/space-marines/sm_tactical_flamer_aobr.webp";
      }
      if (model.rangedWeapon?.id === "w_missile_launcher_frag" || model.rangedWeapon?.id === "w_missile_launcher_krak") {
        return "/portraits/space-marines/sm_tactical_missile_launcher_aobr.webp";
      }
    }
    if (unit.unitDefId === "sm_terminator_squad_aobr" && model.role === "sergeant") {
      return "/portraits/space-marines/sm_terminator_sergeant_aobr.webp";
    }
    if (unit.unitDefId === "ork_boyz_mob_aobr" && model.rangedWeapon?.id === "w_big_shoota") {
      return "/portraits/orks/ork_boy_big_shoota_aobr.webp";
    }
    return this.unitPortraitPath(unit);
  }

  private modelPortraitTexture(unit: UnitState, modelId: string): Sprite["texture"] {
    const path = this.modelPortraitPath(unit, modelId);
    const cached = this.portraitTextureCache.get(path);
    if (cached) {
      return cached;
    }
    const texture = Sprite.from(path).texture;
    this.portraitTextureCache.set(path, texture);
    return texture;
  }

  constructor(options: RendererOptions, initialState: GameState) {
    this.state = initialState;
    this.onAnimationStateChange = options.onAnimationStateChange;
    this.app = new Application({
      resizeTo: options.container,
      antialias: true,
      backgroundColor: 0x111111
    });

    options.container.appendChild(this.app.view as HTMLCanvasElement);
    (this.app.view as HTMLCanvasElement).addEventListener("contextmenu", (event) => {
      event.preventDefault();
    });

    this.viewport = new Viewport({
      events: this.app.renderer.events,
      screenWidth: options.container.clientWidth,
      screenHeight: options.container.clientHeight,
      worldWidth: initialState.board.width * PX_PER_INCH,
      worldHeight: initialState.board.height * PX_PER_INCH
    });

    this.viewport
      .drag({ mouseButtons: "middle" })
      .pinch()
      .wheel({ smooth: 5 })
      .decelerate();
    this.viewport.clampZoom({ minScale: 0.35, maxScale: 2.5 });
    this.viewport.scale.set(INITIAL_TABLE_ZOOM, INITIAL_TABLE_ZOOM);
    this.viewport.moveCenter(
      (initialState.board.width * PX_PER_INCH) * 0.5,
      (initialState.board.height * PX_PER_INCH) * 0.5
    );

    this.app.stage.addChild(this.viewport);

    this.terrainLayer = new Container();
    this.unitsLayer = new Container();
    this.overlayLayer = new Container();
    this.labelsLayer = new Container();
    this.damageTextLayer = new Container();

    this.terrainGraphics = new Graphics();
    this.deploymentZoneGraphics = new Graphics();
    this.overlayGraphics = new Graphics();
    this.ghostGraphics = new Graphics();
    this.boardGraphics = new Graphics();
    this.boardBackground = Sprite.from("/board.webp");
    this.boardBackground.anchor.set(0);
    this.motionGraphics = new Graphics();
    this.meleeGraphics = new Graphics();
    this.moraleGraphics = new Graphics();
    this.deathGraphics = new Graphics();
    this.explosionGraphics = new Graphics();
    this.shotGraphics = new Graphics();
    this.templateGraphics = new Graphics();
    this.hoverLabel = new Text("", {
      fill: 0xe9f1ff,
      fontSize: 12,
      fontFamily: "monospace"
    });
    this.hoverLabel.visible = false;
    this.labelsLayer.addChild(this.hoverLabel);

    this.terrainLayer.addChild(this.boardBackground, this.boardGraphics, this.deploymentZoneGraphics, this.terrainGraphics);
    this.overlayLayer.addChild(
      this.overlayGraphics,
      this.ghostGraphics,
      this.motionGraphics,
      this.meleeGraphics,
      this.moraleGraphics,
      this.deathGraphics,
      this.explosionGraphics,
      this.shotGraphics,
      this.templateGraphics
    );
    this.viewport.addChild(this.terrainLayer, this.unitsLayer, this.overlayLayer, this.labelsLayer);
    this.labelsLayer.addChild(this.damageTextLayer);

    this.viewport.eventMode = "static";
    this.viewport.on("pointertap", (event: FederatedPointerEvent) => {
      if (event.button === 2) {
        options.onRightClick?.();
        return;
      }
      if (event.button === 1) {
        return;
      }

      const world = this.viewport.toWorld(event.global);
      const clickedModel = this.findModelAtWorld(world);

      if (clickedModel && options.onUnitClick) {
        options.onUnitClick({ unitId: clickedModel.unitId, modelId: clickedModel.modelId });
        return;
      }

      if (options.onWorldClick) {
        options.onWorldClick({ x: world.x / PX_PER_INCH, y: world.y / PX_PER_INCH });
      }
    });

    this.viewport.on("pointermove", (event: FederatedPointerEvent) => {
      const world = this.viewport.toWorld(event.global);
      const hoveredModel = this.findModelAtWorld(world);
      const hoveredUnitId = hoveredModel?.unitId ?? null;
      this.updateBoardCursor(hoveredModel);
      const canvasRect = (this.app.view as HTMLCanvasElement).getBoundingClientRect();
      this.hoveredUnitId = hoveredUnitId;
      options.onUnitHover?.({
        unitId: hoveredUnitId,
        screenX: canvasRect.left + event.global.x,
        screenY: canvasRect.top + event.global.y
      });

      const selectedUnitId = this.state.selectedUnitId;
      this.overlayGraphics.clear();
      this.ghostGraphics.clear();
      this.hoverLabel.visible = false;
      this.drawAssaultCombatHoverHighlight(hoveredUnitId);
      const aimUnit = this.selectedUnitForShootingAim();
      if (aimUnit) {
        this.drawShootingAimLasers(aimUnit, world);
      }

      if (!selectedUnitId || !this.isRulerPhase(this.state.phase)) {
        this.selectedUnitDistance = "";
        return;
      }

      const selectedUnit = this.state.units[selectedUnitId];
      if (!selectedUnit) {
        this.selectedUnitDistance = "";
        return;
      }

      if (!this.canShowRulerForSelected(selectedUnit)) {
        this.selectedUnitDistance = "";
        return;
      }
      const previewRootId = this.resolveJoinedGroupRootUnitId(selectedUnit.id);
      const previewAnchorUnit = this.state.phase === "movement" ? (this.state.units[previewRootId] ?? selectedUnit) : selectedUnit;

      const isAssaultConsolidation =
        this.state.phase === "assault" && this.state.pendingConsolidation?.unitId === selectedUnit.id;
      const isShootingAdvance =
        this.state.phase === "shooting" && this.state.pendingAdvance?.unitId === selectedUnit.id;
      if (this.state.phase === "assault" && this.assaultSubphase() === "charge" && !isAssaultConsolidation) {
        const hoveredUnit = hoveredUnitId ? this.state.units[hoveredUnitId] : undefined;
        const selectedRootId = this.resolveJoinedGroupRootUnitId(selectedUnit.id);
        const hoveredRootId = hoveredUnit ? this.resolveJoinedGroupRootUnitId(hoveredUnit.id) : null;
        const selectedRoot = this.state.units[selectedRootId];
        const hoveredRoot = hoveredRootId ? this.state.units[hoveredRootId] : undefined;
        if (
          !selectedRoot ||
          !hoveredRoot ||
          hoveredRoot.id === selectedRoot.id ||
          hoveredRoot.ownerId === selectedRoot.ownerId ||
          hoveredRoot.modelsRemaining <= 0
        ) {
          this.selectedUnitDistance = "";
          return;
        }

        const pair = this.nearestModelPairPixelsForUnitIds(
          this.joinedGroupUnitIds(selectedRoot.id),
          this.joinedGroupUnitIds(hoveredRoot.id)
        );
        if (!pair || pair.centerDistancePx <= 1e-6) {
          this.selectedUnitDistance = "";
          return;
        }

        const ux = (pair.target.x - pair.source.x) / pair.centerDistancePx;
        const uy = (pair.target.y - pair.source.y) / pair.centerDistancePx;
        const edgeGapPx = Math.max(0, pair.centerDistancePx - (pair.sourceRadiusPx + pair.targetRadiusPx));
        const edgeGapInches = edgeGapPx / PX_PER_INCH;
        const previewPx = Math.min(edgeGapPx, MAX_CHARGE_PREVIEW_INCHES * PX_PER_INCH);
        const fromX = pair.source.x + ux * pair.sourceRadiusPx;
        const fromY = pair.source.y + uy * pair.sourceRadiusPx;
        const toX = fromX + ux * previewPx;
        const toY = fromY + uy * previewPx;
        const canReach = edgeGapInches <= MAX_CHARGE_PREVIEW_INCHES;
        this.selectedUnitDistance = canReach ? `${edgeGapInches.toFixed(2)}"` : `${edgeGapInches.toFixed(2)}" (need)`;

        const color = canReach ? 0x53c8ff : 0xff6b6b;
        this.overlayGraphics.lineStyle(2, color, 0.95);
        this.overlayGraphics.moveTo(fromX, fromY);
        this.overlayGraphics.lineTo(toX, toY);

        this.hoverLabel.text = this.selectedUnitDistance;
        this.hoverLabel.position.set((fromX + toX) * 0.5 + 8, (fromY + toY) * 0.5 + 8);
        this.hoverLabel.visible = true;
        return;
      }

      const fromX = previewAnchorUnit.pos.x * PX_PER_INCH;
      const fromY = previewAnchorUnit.pos.y * PX_PER_INCH;
      const rawDx = world.x - fromX;
      const rawDy = world.y - fromY;
      const rawDistPx = Math.hypot(rawDx, rawDy);
      const maxPreviewInches =
        this.state.phase === "shooting"
          ? isShootingAdvance
            ? this.state.pendingAdvance?.maxDistance ?? MAX_MOVE_PREVIEW_INCHES
            : MAX_MOVE_PREVIEW_INCHES
          : this.state.phase === "assault"
          ? this.state.pendingConsolidation?.unitId === selectedUnit.id
            ? this.state.pendingConsolidation.maxDistance
            : MAX_CHARGE_PREVIEW_INCHES
          : MAX_MOVE_PREVIEW_INCHES;
      const maxDistPx = maxPreviewInches * PX_PER_INCH;
      const factor = rawDistPx > maxDistPx && rawDistPx > 0 ? maxDistPx / rawDistPx : 1;
      let toX = fromX + rawDx * factor;
      let toY = fromY + rawDy * factor;
      let resolvedMovement: ReturnType<typeof resolveMoveDestination> | null = null;
      if (this.state.phase === "movement" || isAssaultConsolidation) {
        resolvedMovement = this.resolveMovementPreviewCached(previewAnchorUnit.id, world, maxPreviewInches, {
          enforceEnemyOneInchGap: true,
          avoidBlockingTerrain: true,
          fastPreview: true
        });
        toX = resolvedMovement.to.x * PX_PER_INCH;
        toY = resolvedMovement.to.y * PX_PER_INCH;
      }
      const inches = Math.hypot(toX - fromX, toY - fromY) / PX_PER_INCH;
      this.selectedUnitDistance = `${inches.toFixed(2)}"`;

      this.overlayGraphics.lineStyle(2, 0x53c8ff, 0.9);
      this.overlayGraphics.moveTo(fromX, fromY);
      this.overlayGraphics.lineTo(toX, toY);

      if (this.state.phase === "movement" || isAssaultConsolidation || isShootingAdvance) {
        const previewGroupIds = this.joinedGroupUnitIds(this.state.phase === "movement" ? previewAnchorUnit.id : selectedUnit.id);
        if (previewGroupIds.length === 0) {
          this.drawUnitGhost(previewAnchorUnit, toX - fromX, toY - fromY, resolvedMovement?.models);
        } else {
          for (const previewUnitId of previewGroupIds) {
            const previewUnit = this.state.units[previewUnitId];
            if (!previewUnit || previewUnit.modelsRemaining <= 0) {
              continue;
            }
            const previewModels =
              (this.state.phase === "movement" || isAssaultConsolidation) && previewUnit.id === previewAnchorUnit.id
                ? resolvedMovement?.models
                : undefined;
            this.drawUnitGhost(previewUnit, toX - fromX, toY - fromY, previewModels);
          }
        }
      }

      this.hoverLabel.text = this.selectedUnitDistance;
      this.hoverLabel.position.set((fromX + toX) * 0.5 + 8, (fromY + toY) * 0.5 + 8);
      this.hoverLabel.visible = true;
    });
    this.viewport.on("pointerout", () => {
      this.hoveredUnitId = null;
      this.updateBoardCursor(null);
      this.overlayGraphics.clear();
      this.ghostGraphics.clear();
      this.hoverLabel.visible = false;
      options.onUnitHover?.({ unitId: null, screenX: 0, screenY: 0 });
    });

    this.app.ticker.add(() => {
      this.tick();
    });

    this.draw();
    this.emitAnimationStateIfChanged();
  }

  updateState(
    state: GameState,
    events: Event[] = [],
    presentation?: { mode?: PresentationMode; deployedUnitIds?: string[]; showDeploymentZones?: boolean; suppressRuler?: boolean }
  ): void {
    const previousState = this.state;
    this.state = state;
    this.movementPreviewCacheStateRef = this.state;
    this.movementPreviewCache.clear();
    this.movementPreviewLastResult = null;
    this.movementPreviewLastSolveAtMs = 0;
    this.updateBoardCursor(null);
    if (presentation) {
      this.presentation = {
        mode: presentation.mode ?? this.presentation.mode,
        deployedUnitIds: new Set<string>(presentation.deployedUnitIds ?? Array.from(this.presentation.deployedUnitIds)),
        showDeploymentZones: presentation.showDeploymentZones ?? this.presentation.showDeploymentZones,
        suppressRuler: presentation.suppressRuler ?? this.presentation.suppressRuler
      };
    }
    const stagedCasualtyUnits = new Set<string>();
    const stagedMeleeRemovalDelays = new Map<string, number[]>();
    const sweptLoserIds = new Set<string>();
    let serializedDelay = 0;
    let modelMoveTailSec = this.modelMoveTailSec();
    let chargeReactionUnitId: string | null = null;
    let chargeReactionTowardUnitId: string | null = null;
    let vehicleDamagePopupTailSec = 0;

    for (const event of events) {
      if (
        event.type === "AssaultSubphaseChanged" &&
        event.fromSubphase === "charge" &&
        event.toSubphase === "defender_reaction"
      ) {
        serializedDelay = Math.max(serializedDelay, modelMoveTailSec) + ASSAULT_PHASE_GAP_SEC;
      }
      if (event.type === "UnitMoved") {
        const isChargeReactionMove = chargeReactionUnitId !== null && event.unitId === chargeReactionUnitId;
        const startDelay =
          isChargeReactionMove
            ? Math.max(modelMoveTailSec + ASSAULT_PHASE_GAP_SEC, serializedDelay)
            : Math.max(modelMoveTailSec, serializedDelay);
        const reactionMoveOrderOptions =
          isChargeReactionMove && chargeReactionTowardUnitId
            ? { prioritizeClosestToUnitId: chargeReactionTowardUnitId }
            : undefined;
        modelMoveTailSec = this.queueSequentialModelMove(
          previousState,
          state,
          event.unitId,
          startDelay,
          reactionMoveOrderOptions
        );
        this.motionFx.push({
          from: { x: event.from.x * PX_PER_INCH, y: event.from.y * PX_PER_INCH },
          to: { x: event.to.x * PX_PER_INCH, y: event.to.y * PX_PER_INCH },
          duration: MOVE_FX_DURATION_SEC,
          t: MOVE_FX_DURATION_SEC,
          delay: startDelay,
          color: 0x64d2ff
        });
        if (isChargeReactionMove) {
          serializedDelay = modelMoveTailSec + ASSAULT_PHASE_GAP_SEC;
          chargeReactionUnitId = null;
          chargeReactionTowardUnitId = null;
        }
      }
      if (
        event.type === "AssaultSubphaseChanged" &&
        event.fromSubphase === "defender_reaction" &&
        event.toSubphase === "fight"
      ) {
        serializedDelay = Math.max(serializedDelay, modelMoveTailSec) + ASSAULT_PHASE_GAP_SEC;
      }
      if (event.type === "PileInMoved") {
        const startDelay = Math.max(modelMoveTailSec, serializedDelay);
        modelMoveTailSec = this.queueSequentialModelMove(previousState, state, event.unitId, startDelay);
        this.motionFx.push({
          from: { x: event.from.x * PX_PER_INCH, y: event.from.y * PX_PER_INCH },
          to: { x: event.to.x * PX_PER_INCH, y: event.to.y * PX_PER_INCH },
          duration: MOVE_FX_DURATION_SEC,
          t: MOVE_FX_DURATION_SEC,
          delay: startDelay,
          color: 0xffc86b
        });
      }
      if (event.type === "ChargeResolved") {
        const startDelay = Math.max(modelMoveTailSec, serializedDelay);
        modelMoveTailSec = this.queueSequentialModelMove(previousState, state, event.chargerId, startDelay, {
          prioritizeClosestToUnitId: event.targetId
        });
        this.motionFx.push({
          from: { x: event.from.x * PX_PER_INCH, y: event.from.y * PX_PER_INCH },
          to: { x: event.to.x * PX_PER_INCH, y: event.to.y * PX_PER_INCH },
          duration: CHARGE_FX_DURATION_SEC,
          t: CHARGE_FX_DURATION_SEC,
          delay: startDelay,
          color: event.success ? 0xffa65c : 0xff6767
        });
        serializedDelay = Math.max(serializedDelay, modelMoveTailSec + ASSAULT_PHASE_GAP_SEC);
        chargeReactionUnitId = event.targetId;
        chargeReactionTowardUnitId = event.chargerId;
        if (event.success) {
          this.triggerAssaultShake(ASSAULT_SHAKE_CHARGE_SEC, 7);
        }
      }
      if (event.type === "MoraleTested") {
        const startDelay = Math.max(serializedDelay, this.overallFxTailSec()) + ASSAULT_PHASE_GAP_SEC;
        this.moraleFx.push({
          unitId: event.unitId,
          duration: MORALE_ANIM_DURATION_SEC,
          t: MORALE_ANIM_DURATION_SEC,
          delay: startDelay,
          passed: event.passed
        });
        serializedDelay = startDelay + MORALE_ANIM_DURATION_SEC + ASSAULT_PHASE_GAP_SEC;
      }
      if (event.type === "FallbackMoved") {
        const delay = Math.max(serializedDelay, this.overallFxTailSec()) + ASSAULT_PHASE_GAP_SEC;
        modelMoveTailSec = this.queueSequentialModelMove(previousState, state, event.unitId, Math.max(modelMoveTailSec, delay));
        this.motionFx.push({
          from: { x: event.from.x * PX_PER_INCH, y: event.from.y * PX_PER_INCH },
          to: { x: event.to.x * PX_PER_INCH, y: event.to.y * PX_PER_INCH },
          duration: FALLBACK_FX_DURATION_SEC,
          t: FALLBACK_FX_DURATION_SEC,
          delay,
          color: 0xf8f8f8
        });
        serializedDelay = delay + FALLBACK_FX_DURATION_SEC + ASSAULT_PHASE_GAP_SEC;
      }
      if (event.type === "Consolidated") {
        const startDelay = Math.max(modelMoveTailSec, serializedDelay) + ASSAULT_PHASE_GAP_SEC;
        modelMoveTailSec = this.queueSequentialModelMove(previousState, state, event.unitId, startDelay);
        serializedDelay = modelMoveTailSec + ASSAULT_PHASE_GAP_SEC;
      }
      if (event.type === "SweepingAdvanceResolved" && event.loserDestroyed) {
        sweptLoserIds.add(event.loserId);
      }
      if (event.type === "MeleeInitiativeStepResolved") {
        const attackerBefore = previousState.units[event.attackerId] ?? state.units[event.attackerId];
        const defenderBefore = previousState.units[event.defenderId] ?? state.units[event.defenderId];
        if (!attackerBefore || !defenderBefore) {
          continue;
        }
        const attackerAlive: UnitState["models"] = attackerBefore.models.slice(0, attackerBefore.modelsRemaining);
        const defenderAlive: UnitState["models"] = defenderBefore.models.slice(0, defenderBefore.modelsRemaining);
        const attackerStrikers = attackerAlive
          .filter((model) => this.modelInitiative(attackerBefore, model.id) === event.initiative)
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, Math.max(0, event.attackerStrikers));
        const defenderStrikers = defenderAlive
          .filter((model) => this.modelInitiative(defenderBefore, model.id) === event.initiative)
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, Math.max(0, event.defenderStrikers));

        const nearestTarget = (source: UnitState["models"][number], candidates: UnitState["models"]): UnitState["models"][number] | null => {
          let best: UnitState["models"][number] | null = null;
          let bestDistance = Number.POSITIVE_INFINITY;
          for (const candidate of candidates) {
            const distance = Math.hypot(candidate.pos.x - source.pos.x, candidate.pos.y - source.pos.y);
            if (distance < bestDistance) {
              bestDistance = distance;
              best = candidate;
            }
          }
          return best;
        };

        const stepDelay = Math.max(serializedDelay, this.overallFxTailSec(), this.queueTailSec(this.motionFx), modelMoveTailSec);
        let strikeEnd = stepDelay;
        for (let i = 0; i < attackerStrikers.length; i += 1) {
          const striker = attackerStrikers[i];
          if (!striker) {
            continue;
          }
          const target = nearestTarget(striker, defenderAlive);
          if (!target) {
            continue;
          }
          const strength = this.modelMeleeStrength(attackerBefore, striker.id);
          const scale = this.strengthAnimScale(strength);
          this.meleeFx.push({
            from: { x: striker.pos.x * PX_PER_INCH, y: striker.pos.y * PX_PER_INCH },
            to: { x: target.pos.x * PX_PER_INCH, y: target.pos.y * PX_PER_INCH },
            duration: MELEE_STRIKE_DURATION_SEC * scale,
            t: MELEE_STRIKE_DURATION_SEC * scale,
            delay: stepDelay + i * MELEE_STRIKE_STAGGER_SEC,
            color: 0xffd07a,
            sizeScale: scale
          });
          strikeEnd = Math.max(strikeEnd, stepDelay + i * MELEE_STRIKE_STAGGER_SEC + MELEE_STRIKE_DURATION_SEC * scale);
        }
        for (let i = 0; i < defenderStrikers.length; i += 1) {
          const striker = defenderStrikers[i];
          if (!striker) {
            continue;
          }
          const target = nearestTarget(striker, attackerAlive);
          if (!target) {
            continue;
          }
          const strength = this.modelMeleeStrength(defenderBefore, striker.id);
          const scale = this.strengthAnimScale(strength);
          this.meleeFx.push({
            from: { x: striker.pos.x * PX_PER_INCH, y: striker.pos.y * PX_PER_INCH },
            to: { x: target.pos.x * PX_PER_INCH, y: target.pos.y * PX_PER_INCH },
            duration: MELEE_STRIKE_DURATION_SEC * scale,
            t: MELEE_STRIKE_DURATION_SEC * scale,
            delay: stepDelay + i * MELEE_STRIKE_STAGGER_SEC,
            color: 0xff9b72,
            sizeScale: scale
          });
          strikeEnd = Math.max(strikeEnd, stepDelay + i * MELEE_STRIKE_STAGGER_SEC + MELEE_STRIKE_DURATION_SEC * scale);
        }

        const damageDelay = strikeEnd;
        const defenderInstantDeath = Math.max(0, event.attackerInstantDeathInflicted ?? 0);
        const defenderRegular = Math.max(0, event.attackerUnsavedInflicted - defenderInstantDeath);
        if (defenderRegular > 0) {
          this.queueDamagePopups(defenderBefore.id, defenderRegular, damageDelay, 0xffe2cf);
        }
        if (defenderInstantDeath > 0) {
          this.queueDamagePopups(defenderBefore.id, defenderInstantDeath, damageDelay, 0xffe2cf, "-1 💀");
        }
        const attackerInstantDeath = Math.max(0, event.defenderInstantDeathInflicted ?? 0);
        const attackerRegular = Math.max(0, event.defenderUnsavedInflicted - attackerInstantDeath);
        if (attackerRegular > 0) {
          this.queueDamagePopups(attackerBefore.id, attackerRegular, damageDelay, 0xdde8ff);
        }
        if (attackerInstantDeath > 0) {
          this.queueDamagePopups(attackerBefore.id, attackerInstantDeath, damageDelay, 0xdde8ff, "-1 💀");
        }

        serializedDelay = Math.max(serializedDelay, strikeEnd + ASSAULT_INIT_GAP_SEC);
        this.triggerAssaultShake(ASSAULT_SHAKE_MELEE_SEC, 10);
        this.meleeRoundAnimationSuppressedBySteps.add(this.meleeRoundKey(event.attackerId, event.defenderId));
      }
      if (event.type === "MeleeRoundResolved") {
        const roundKey = this.meleeRoundKey(event.attackerId, event.defenderId);
        if (this.meleeRoundAnimationSuppressedBySteps.has(roundKey)) {
          this.meleeRoundAnimationSuppressedBySteps.delete(roundKey);
          serializedDelay = Math.max(serializedDelay, this.overallFxTailSec()) + ASSAULT_PHASE_GAP_SEC;
          continue;
        }
        const attackerBefore = previousState.units[event.attackerId];
        const defenderBefore = previousState.units[event.defenderId];
        const attackerAfter = state.units[event.attackerId];
        const defenderAfter = state.units[event.defenderId];
        if (!attackerBefore || !defenderBefore || !attackerAfter || !defenderAfter) {
          continue;
        }
        stagedCasualtyUnits.add(attackerBefore.id);
        stagedCasualtyUnits.add(defenderBefore.id);

        const attackerRemovedTotal = Math.max(0, attackerBefore.modelsRemaining - attackerAfter.modelsRemaining);
        const defenderRemovedTotal = Math.max(0, defenderBefore.modelsRemaining - defenderAfter.modelsRemaining);

        const attackerAlive: UnitState["models"] = attackerBefore.models.slice(0, attackerBefore.modelsRemaining);
        const defenderAlive: UnitState["models"] = defenderBefore.models.slice(0, defenderBefore.modelsRemaining);
        const attackerByInit = new Map<number, UnitState["models"]>();
        const defenderByInit = new Map<number, UnitState["models"]>();
        for (const model of attackerAlive) {
          const step = this.modelInitiative(attackerBefore, model.id);
          const arr = attackerByInit.get(step) ?? [];
          arr.push(model);
          attackerByInit.set(step, arr);
        }
        for (const model of defenderAlive) {
          const step = this.modelInitiative(defenderBefore, model.id);
          const arr = defenderByInit.get(step) ?? [];
          arr.push(model);
          defenderByInit.set(step, arr);
        }
        const thresholds = Array.from(new Set<number>([...attackerByInit.keys(), ...defenderByInit.keys()])).sort((a, b) => b - a);
        const attackerStrikesByInit = new Map<number, number>();
        const defenderStrikesByInit = new Map<number, number>();
        for (const step of thresholds) {
          attackerStrikesByInit.set(step, attackerByInit.get(step)?.length ?? 0);
          defenderStrikesByInit.set(step, defenderByInit.get(step)?.length ?? 0);
        }
        const defenderRemovalsByInit = this.allocateRemovalsByInitiative(defenderRemovedTotal, thresholds, attackerStrikesByInit);
        const attackerRemovalsByInit = this.allocateRemovalsByInitiative(attackerRemovedTotal, thresholds, defenderStrikesByInit);
        const defenderUnsavedByInit = this.allocateRemovalsByInitiative(event.defenderUnsaved, thresholds, attackerStrikesByInit);
        const attackerUnsavedByInit = this.allocateRemovalsByInitiative(event.attackerUnsaved, thresholds, defenderStrikesByInit);
        const defenderInstantDeathByInit = this.allocateRemovalsByInitiative(
          event.defenderInstantDeath ?? 0,
          thresholds,
          attackerStrikesByInit
        );
        const attackerInstantDeathByInit = this.allocateRemovalsByInitiative(
          event.attackerInstantDeath ?? 0,
          thresholds,
          defenderStrikesByInit
        );
        const meleeStartDelay = Math.max(serializedDelay, this.queueTailSec(this.motionFx), modelMoveTailSec) + ASSAULT_PHASE_GAP_SEC;

        const nearestTarget = (source: UnitState["models"][number], candidates: UnitState["models"]): UnitState["models"][number] | null => {
          let best: UnitState["models"][number] | null = null;
          let bestDistance = Number.POSITIVE_INFINITY;
          for (const candidate of candidates) {
            const distance = Math.hypot(candidate.pos.x - source.pos.x, candidate.pos.y - source.pos.y);
            if (distance < bestDistance) {
              bestDistance = distance;
              best = candidate;
            }
          }
          return best;
        };

        let stageCursor = meleeStartDelay;
        for (let stage = 0; stage < thresholds.length; stage += 1) {
          const step = thresholds[stage];
          if (step === undefined) {
            continue;
          }
          const stageDelay = stageCursor;
          const attackerStrikers = attackerAlive.filter((model) => this.modelInitiative(attackerBefore, model.id) === step);
          const defenderStrikers = defenderAlive.filter((model) => this.modelInitiative(defenderBefore, model.id) === step);
          let stageStrikeEnd = stageDelay;

          for (let i = 0; i < attackerStrikers.length; i += 1) {
            const striker = attackerStrikers[i];
            if (!striker) {
              continue;
            }
            const target = nearestTarget(striker, defenderAlive);
            if (!target) {
              continue;
            }
            const strength = this.modelMeleeStrength(attackerBefore, striker.id);
            const scale = this.strengthAnimScale(strength);
            this.meleeFx.push({
              from: { x: striker.pos.x * PX_PER_INCH, y: striker.pos.y * PX_PER_INCH },
              to: { x: target.pos.x * PX_PER_INCH, y: target.pos.y * PX_PER_INCH },
              duration: MELEE_STRIKE_DURATION_SEC * scale,
              t: MELEE_STRIKE_DURATION_SEC * scale,
              delay: stageDelay + i * MELEE_STRIKE_STAGGER_SEC,
              color: 0xffd07a,
              sizeScale: scale
            });
            stageStrikeEnd = Math.max(stageStrikeEnd, stageDelay + i * MELEE_STRIKE_STAGGER_SEC + MELEE_STRIKE_DURATION_SEC * scale);
          }
          for (let i = 0; i < defenderStrikers.length; i += 1) {
            const striker = defenderStrikers[i];
            if (!striker) {
              continue;
            }
            const target = nearestTarget(striker, attackerAlive);
            if (!target) {
              continue;
            }
            const strength = this.modelMeleeStrength(defenderBefore, striker.id);
            const scale = this.strengthAnimScale(strength);
            this.meleeFx.push({
              from: { x: striker.pos.x * PX_PER_INCH, y: striker.pos.y * PX_PER_INCH },
              to: { x: target.pos.x * PX_PER_INCH, y: target.pos.y * PX_PER_INCH },
              duration: MELEE_STRIKE_DURATION_SEC * scale,
              t: MELEE_STRIKE_DURATION_SEC * scale,
              delay: stageDelay + i * MELEE_STRIKE_STAGGER_SEC,
              color: 0xff9b72,
              sizeScale: scale
            });
            stageStrikeEnd = Math.max(stageStrikeEnd, stageDelay + i * MELEE_STRIKE_STAGGER_SEC + MELEE_STRIKE_DURATION_SEC * scale);
          }

          const damageDelay = stageStrikeEnd;
          const defenderUnsavedAtStep = defenderUnsavedByInit.get(step) ?? 0;
          const defenderInstantDeathAtStep = defenderInstantDeathByInit.get(step) ?? 0;
          const defenderRegularAtStep = Math.max(0, defenderUnsavedAtStep - defenderInstantDeathAtStep);
          if (defenderRegularAtStep > 0) {
            this.queueDamagePopups(defenderBefore.id, defenderRegularAtStep, damageDelay, 0xffe2cf);
          }
          if (defenderInstantDeathAtStep > 0) {
            this.queueDamagePopups(defenderBefore.id, defenderInstantDeathAtStep, damageDelay, 0xffe2cf, "-1 💀");
          }
          const attackerUnsavedAtStep = attackerUnsavedByInit.get(step) ?? 0;
          const attackerInstantDeathAtStep = attackerInstantDeathByInit.get(step) ?? 0;
          const attackerRegularAtStep = Math.max(0, attackerUnsavedAtStep - attackerInstantDeathAtStep);
          if (attackerRegularAtStep > 0) {
            this.queueDamagePopups(attackerBefore.id, attackerRegularAtStep, damageDelay, 0xdde8ff);
          }
          if (attackerInstantDeathAtStep > 0) {
            this.queueDamagePopups(attackerBefore.id, attackerInstantDeathAtStep, damageDelay, 0xdde8ff, "-1 💀");
          }

          const casualtyDelay = damageDelay;
          const defenderLossesAtStep = defenderRemovalsByInit.get(step) ?? 0;
          if (defenderLossesAtStep > 0) {
            const delays = stagedMeleeRemovalDelays.get(defenderBefore.id) ?? [];
            for (let i = 0; i < defenderLossesAtStep; i += 1) {
              delays.push(casualtyDelay + i * PROJECTILE_DOT_STAGGER_SEC);
            }
            stagedMeleeRemovalDelays.set(defenderBefore.id, delays);
            defenderAlive.splice(Math.max(0, defenderAlive.length - defenderLossesAtStep), defenderLossesAtStep);
          }
          const attackerLossesAtStep = attackerRemovalsByInit.get(step) ?? 0;
          if (attackerLossesAtStep > 0) {
            const delays = stagedMeleeRemovalDelays.get(attackerBefore.id) ?? [];
            for (let i = 0; i < attackerLossesAtStep; i += 1) {
              delays.push(casualtyDelay + i * PROJECTILE_DOT_STAGGER_SEC);
            }
            stagedMeleeRemovalDelays.set(attackerBefore.id, delays);
            attackerAlive.splice(Math.max(0, attackerAlive.length - attackerLossesAtStep), attackerLossesAtStep);
          }

          stageCursor = stageStrikeEnd + ASSAULT_INIT_GAP_SEC;
        }
        serializedDelay = stageCursor + ASSAULT_PHASE_GAP_SEC;
        this.triggerAssaultShake(ASSAULT_SHAKE_MELEE_SEC, 10);
      }
      if (event.type === "ShootingDeclared") {
        const strength = this.eventWeaponStrength(event, state);
        const strengthScale = this.strengthAnimScale(strength);
        const grouped = new Map<string, Array<{ origin: { x: number; y: number }; target: { x: number; y: number } }>>();
        const modelOrder: string[] = [];
        for (const projectile of event.projectiles) {
          const key = `${projectile.origin.x.toFixed(3)}:${projectile.origin.y.toFixed(3)}`;
          if (!grouped.has(key)) {
            grouped.set(key, []);
            modelOrder.push(key);
          }
          grouped.get(key)?.push(projectile);
        }
        for (let modelIndex = 0; modelIndex < modelOrder.length; modelIndex += 1) {
          const key = modelOrder[modelIndex];
          if (!key) {
            continue;
          }
          const burst = grouped.get(key) ?? [];
          for (let shotIndex = 0; shotIndex < burst.length; shotIndex += 1) {
            const projectile = burst[shotIndex];
            if (!projectile) {
              continue;
            }
            this.projectileFx.push({
              from: { x: projectile.origin.x * PX_PER_INCH, y: projectile.origin.y * PX_PER_INCH },
              to: { x: projectile.target.x * PX_PER_INCH, y: projectile.target.y * PX_PER_INCH },
              duration: PROJECTILE_DOT_DURATION_SEC * strengthScale,
              t: PROJECTILE_DOT_DURATION_SEC * strengthScale,
              delay: serializedDelay + modelIndex * PROJECTILE_MODEL_STAGGER_SEC + shotIndex * PROJECTILE_DOT_STAGGER_SEC,
              radius: 2.5 * strengthScale,
              lineWidth: 1 + (strengthScale - 1) * 0.9
            });
          }
        }
        serializedDelay += SHOOTING_WEAPON_GROUP_DELAY_SEC;
      }
      if (event.type === "SavesResolved" && event.failed > 0) {
        const saveTarget = state.units[event.targetId];
        const isVehicleTarget = Boolean(saveTarget?.vehicleState && saveTarget?.vehicleArmor);
        if (isVehicleTarget) {
          continue;
        }
        const damageDelay = Math.max(serializedDelay, this.overallFxTailSec()) + 0.04;
        const instantDeathFailed = Math.max(0, event.instantDeathFailed ?? 0);
        const regularFailed = Math.max(0, event.failed - instantDeathFailed);
        if (regularFailed > 0) {
          this.queueDamagePopups(event.targetId, regularFailed, damageDelay, 0xffe8d6);
        }
        if (instantDeathFailed > 0) {
          this.queueDamagePopups(event.targetId, instantDeathFailed, damageDelay, 0xffe8d6, "-1 💀");
        }
      }
      if (event.type === "ModelCasualtiesAllocated" && stagedCasualtyUnits.has(event.targetId)) {
        const unitBefore = previousState.units[event.targetId];
        const delays = stagedMeleeRemovalDelays.get(event.targetId) ?? [];
        const ownerColor = unitBefore?.ownerId === "player-1" ? 0xdde6ff : 0xff8f8f;
        const defaultDelay = Math.max(serializedDelay, this.overallFxTailSec()) + 0.04;
        for (let i = 0; i < event.removedModelIds.length; i += 1) {
          const modelId = event.removedModelIds[i];
          if (!modelId) {
            continue;
          }
          const delay = delays[i] ?? defaultDelay + i * PROJECTILE_DOT_STAGGER_SEC;
          const previousDelay = this.pendingModelRemovalDelays.get(modelId) ?? 0;
          this.pendingModelRemovalDelays.set(modelId, Math.max(previousDelay, delay));
          const modelBefore = unitBefore?.models.find((model) => model.id === modelId);
          if (modelBefore) {
            this.deathFx.push({
              x: modelBefore.pos.x * PX_PER_INCH,
              y: modelBefore.pos.y * PX_PER_INCH,
              duration: DYING_ANIM_DURATION_SEC,
              t: DYING_ANIM_DURATION_SEC,
              delay,
              color: ownerColor
            });
          }
        }
      }
      if (event.type === "CasualtiesApplied" && event.removed > 0 && !stagedCasualtyUnits.has(event.targetId)) {
        const unit = state.units[event.targetId];
        if (unit) {
          this.modelsRemainingVisualOverride.set(event.targetId, Math.min(event.beforeModels, unit.models.length));
          const revealDelay = Math.max(serializedDelay, this.overallFxTailSec()) + 0.06;
          this.casualtyTimeline.push({ unitId: event.targetId, removeCount: event.removed, delay: revealDelay });
          const visualModels = unit.models.slice(
            Math.max(0, Math.min(event.beforeModels, unit.models.length) - event.removed),
            Math.min(event.beforeModels, unit.models.length)
          );
          for (let i = 0; i < visualModels.length; i += 1) {
            const model = visualModels[i];
            if (!model) {
              continue;
            }
            this.deathFx.push({
              x: model.pos.x * PX_PER_INCH,
              y: model.pos.y * PX_PER_INCH,
              duration: DYING_ANIM_DURATION_SEC,
              t: DYING_ANIM_DURATION_SEC,
              delay: revealDelay + i * PROJECTILE_DOT_STAGGER_SEC,
              color: 0xffa3a3
            });
          }
        }
      }
      if (event.type === "TemplateResolved") {
        this.templateAnim = {
          kind: event.templateKind,
          origin: { x: event.origin.x * PX_PER_INCH, y: event.origin.y * PX_PER_INCH },
          center: { x: event.center.x * PX_PER_INCH, y: event.center.y * PX_PER_INCH },
          ...(event.segmentEnd ? { segmentEnd: { x: event.segmentEnd.x * PX_PER_INCH, y: event.segmentEnd.y * PX_PER_INCH } } : {}),
          radiusPx: event.radius * PX_PER_INCH,
          t: TEMPLATE_ANIM_DURATION_SEC
        };
      }
      if (event.type === "VehicleDamageResolved") {
        const delay = Math.max(serializedDelay, this.overallFxTailSec(), vehicleDamagePopupTailSec) + 0.04;
        this.queueDamagePopupLabel(
          event.targetId,
          this.vehicleDamageOutcomeLabel(event.result),
          delay,
          0xfff3b0,
          VEHICLE_DAMAGE_POPUP_DURATION_SEC,
          DAMAGE_POPUP_RISE_PX + 4
        );
        vehicleDamagePopupTailSec = delay + VEHICLE_DAMAGE_POPUP_STAGGER_SEC;
      }
      if (event.type === "VehicleDamageResolved" && event.result === "explodes") {
        const delay = Math.max(serializedDelay, this.overallFxTailSec()) + 0.06;
        this.queueExplosionFx(event.targetId, previousState, state, delay);
        serializedDelay = delay + EXPLOSION_FX_DURATION_SEC + 0.16;
      }
    }
    if (sweptLoserIds.size > 0) {
      const sweepRemovalBaseDelay = Math.max(serializedDelay, this.overallFxTailSec()) + ASSAULT_PHASE_GAP_SEC;
      for (const loserId of sweptLoserIds) {
        const loserBefore = previousState.units[loserId];
        if (!loserBefore || loserBefore.models.length === 0) {
          continue;
        }
        const ownerColor = loserBefore.ownerId === "player-1" ? 0xdde6ff : 0xff8f8f;
        for (let i = 0; i < loserBefore.models.length; i += 1) {
          const model = loserBefore.models[i];
          if (!model) {
            continue;
          }
          const delay = sweepRemovalBaseDelay + i * PROJECTILE_DOT_STAGGER_SEC;
          const previousDelay = this.pendingModelRemovalDelays.get(model.id) ?? 0;
          this.pendingModelRemovalDelays.set(model.id, Math.max(previousDelay, delay));
          this.deathFx.push({
            x: model.pos.x * PX_PER_INCH,
            y: model.pos.y * PX_PER_INCH,
            duration: DYING_ANIM_DURATION_SEC,
            t: DYING_ANIM_DURATION_SEC,
            delay,
            color: ownerColor
          });
        }
      }
    }
    this.draw();
    this.emitAnimationStateIfChanged();
  }

  destroy(): void {
    if (this.animationBusy) {
      this.animationBusy = false;
      this.onAnimationStateChange?.(false);
    }
    this.app.destroy(true, { children: true, texture: true, baseTexture: true });
    this.modelVisuals.clear();
    this.portraitTextureCache.clear();
    this.unitLabels.clear();
    this.unitFlags.clear();
    this.modelVisualPos.clear();
    this.modelTargetPos.clear();
    this.modelMoveAnims.clear();
    this.pendingModelRemovalDelays.clear();
    this.unitVisualPos.clear();
    this.unitTargetPos.clear();
    this.modelsRemainingVisualOverride.clear();
    this.meleeRoundAnimationSuppressedBySteps.clear();
    this.projectileFx.length = 0;
    this.motionFx.length = 0;
    this.meleeFx.length = 0;
    this.moraleFx.length = 0;
    this.deathFx.length = 0;
    this.explosionFx.length = 0;
    this.casualtyTimeline.length = 0;
    for (const popup of this.damagePopups) {
      this.damageTextLayer.removeChild(popup.text);
      popup.text.destroy();
    }
    this.damagePopups.length = 0;
  }

  private activeModels(unit: UnitState) {
    const visualCount = this.modelsRemainingVisualOverride.get(unit.id) ?? unit.modelsRemaining;
    return unit.models.slice(0, Math.min(unit.models.length, visualCount));
  }

  private modelInitiative(unit: UnitState, modelId: string): number {
    const model = unit.models.find((candidate) => candidate.id === modelId);
    if (model?.meleeWeapon?.strikesAtInitiative1) {
      return 1;
    }
    return model?.initiative ?? unit.initiative;
  }

  private meleeRoundKey(attackerId: string, defenderId: string): string {
    return `${attackerId}::${defenderId}`;
  }

  private queueTailSec<T extends { t: number; delay?: number }>(fx: T[]): number {
    let max = 0;
    for (const item of fx) {
      const delay = item.delay ?? 0;
      max = Math.max(max, Math.max(0, delay) + item.t);
    }
    return max;
  }

  private modelMoveTailSec(): number {
    let max = 0;
    for (const anim of this.modelMoveAnims.values()) {
      const remaining = Math.max(0, anim.delaySec + anim.durationSec - anim.elapsedSec);
      max = Math.max(max, remaining);
    }
    return max;
  }

  private queueSequentialModelMove(
    previousState: GameState,
    nextState: GameState,
    unitId: string,
    earliestStartSec: number,
    options?: { prioritizeClosestToUnitId?: string }
  ): number {
    const beforeUnit = previousState.units[unitId];
    const afterUnit = nextState.units[unitId];
    if (!beforeUnit || !afterUnit) {
      return earliestStartSec;
    }
    const beforeById = new Map(beforeUnit.models.map((model) => [model.id, model]));
    const afterById = new Map(afterUnit.models.map((model) => [model.id, model]));
    const movedModelIds: string[] = [];
    for (const afterModel of afterUnit.models) {
      const beforeModel = beforeById.get(afterModel.id);
      if (!beforeModel) {
        continue;
      }
      if (Math.hypot(afterModel.pos.x - beforeModel.pos.x, afterModel.pos.y - beforeModel.pos.y) > 1e-6) {
        movedModelIds.push(afterModel.id);
      }
    }
    if (movedModelIds.length === 0) {
      return earliestStartSec;
    }

    const prioritizeClosestToUnitId = options?.prioritizeClosestToUnitId;
    if (prioritizeClosestToUnitId) {
      const enemyUnit =
        previousState.units[prioritizeClosestToUnitId] ??
        nextState.units[prioritizeClosestToUnitId];
      if (enemyUnit && enemyUnit.models.length > 0) {
        const edgeDistanceToEnemy = (modelId: string): number => {
          const beforeModel = beforeById.get(modelId);
          if (!beforeModel) {
            return Number.POSITIVE_INFINITY;
          }
          let best = Number.POSITIVE_INFINITY;
          for (const enemyModel of enemyUnit.models) {
            const centerDistance = Math.hypot(
              beforeModel.pos.x - enemyModel.pos.x,
              beforeModel.pos.y - enemyModel.pos.y
            );
            const edgeDistance = centerDistance - (beforeModel.baseRadius + enemyModel.baseRadius);
            if (edgeDistance < best) {
              best = edgeDistance;
            }
          }
          return best;
        };
        movedModelIds.sort((a, b) => {
          const da = edgeDistanceToEnemy(a);
          const db = edgeDistanceToEnemy(b);
          if (Math.abs(da - db) > 1e-6) {
            return da - db;
          }
          return a.localeCompare(b);
        });
      }
    }

    let tail = earliestStartSec;
    for (const modelId of movedModelIds) {
      const beforeModel = beforeById.get(modelId);
      const afterModel = afterById.get(modelId);
      if (!beforeModel || !afterModel) {
        continue;
      }
      const from = this.modelVisualPos.get(modelId) ?? {
        x: beforeModel.pos.x * PX_PER_INCH,
        y: beforeModel.pos.y * PX_PER_INCH
      };
      this.modelMoveAnims.set(modelId, {
        from: { ...from },
        to: { x: afterModel.pos.x * PX_PER_INCH, y: afterModel.pos.y * PX_PER_INCH },
        delaySec: tail,
        durationSec: MODEL_MOVE_DURATION_SEC,
        elapsedSec: 0
      });
      tail += MODEL_MOVE_DURATION_SEC;
    }
    return tail;
  }

  private removeModelVisual(modelId: string): void {
    const visual = this.modelVisuals.get(modelId);
    if (!visual) {
      return;
    }
    this.unitsLayer.removeChild(visual.root);
    visual.root.destroy({ children: true });
    this.modelVisuals.delete(modelId);
    this.modelVisualPos.delete(modelId);
    this.modelTargetPos.delete(modelId);
    this.modelMoveAnims.delete(modelId);
    this.pendingModelRemovalDelays.delete(modelId);
  }

  private isModelActiveInState(modelId: string): boolean {
    for (const unit of Object.values(this.state.units)) {
      if (!this.unitIsVisible(unit.id)) {
        continue;
      }
      if (unit.models.some((model) => model.id === modelId)) {
        return true;
      }
    }
    return false;
  }

  private tickPendingModelRemovals(deltaSec: number): void {
    if (this.pendingModelRemovalDelays.size === 0) {
      return;
    }
    for (const [modelId, delay] of Array.from(this.pendingModelRemovalDelays.entries())) {
      const nextDelay = delay - deltaSec;
      if (nextDelay > 0) {
        this.pendingModelRemovalDelays.set(modelId, nextDelay);
        continue;
      }
      this.pendingModelRemovalDelays.delete(modelId);
      if (!this.isModelActiveInState(modelId)) {
        this.removeModelVisual(modelId);
      }
    }
  }

  private strengthAnimScale(strength: number): number {
    if (!Number.isFinite(strength) || strength <= 4) {
      return 1;
    }
    return Math.min(2.4, 1 + (strength - 4) * 0.2);
  }

  private modelMeleeStrength(unit: UnitState, modelId: string): number {
    const model = unit.models.find((candidate) => candidate.id === modelId);
    const base = model?.strength ?? unit.strength;
    const melee = model?.meleeWeapon;
    let strength = base;
    if (melee?.strengthMultiplier) {
      strength *= melee.strengthMultiplier;
    }
    if (melee?.strengthBonus) {
      strength += melee.strengthBonus;
    }
    return strength;
  }

  private eventWeaponStrength(event: Extract<Event, { type: "ShootingDeclared" }>, nextState: GameState): number {
    const attacker = nextState.units[event.attackerId];
    if (!attacker) {
      return 4;
    }
    let strength = attacker.weapon.strength;
    if (attacker.weapon.id === event.weaponId) {
      strength = attacker.weapon.strength;
    }
    for (const model of attacker.models) {
      if (model.rangedWeapon?.id === event.weaponId) {
        strength = Math.max(strength, model.rangedWeapon.strength);
      }
    }
    return strength;
  }

  private queueDamagePopups(unitId: string, count: number, delay: number, color = 0xfff0e0, textValue = "-1"): void {
    const unit = this.state.units[unitId];
    if (!unit || count <= 0) {
      return;
    }
    const base = this.unitVisualPos.get(unitId) ?? { x: unit.pos.x * PX_PER_INCH, y: unit.pos.y * PX_PER_INCH };
    for (let i = 0; i < count; i += 1) {
      const text = new Text(textValue, {
        fill: color,
        fontSize: 14,
        fontFamily: "monospace",
        fontWeight: "700",
        stroke: 0x000000,
        strokeThickness: 2
      });
      text.anchor.set(0.5, 0.5);
      this.damageTextLayer.addChild(text);
      this.damagePopups.push({
        text,
        baseX: base.x + (Math.random() * 14 - 7),
        baseY: base.y - 8 + (Math.random() * 10 - 5),
        duration: DAMAGE_POPUP_DURATION_SEC,
        t: DAMAGE_POPUP_DURATION_SEC,
        delay: Math.max(0, delay) + i * PROJECTILE_DOT_STAGGER_SEC,
        risePx: DAMAGE_POPUP_RISE_PX
      });
    }
  }

  private queueDamagePopupLabel(
    unitId: string,
    textValue: string,
    delay: number,
    color = 0xfff0e0,
    durationSec = DAMAGE_POPUP_DURATION_SEC,
    risePx = DAMAGE_POPUP_RISE_PX
  ): void {
    const unit = this.state.units[unitId];
    if (!unit || textValue.length === 0) {
      return;
    }
    const base = this.unitVisualPos.get(unitId) ?? { x: unit.pos.x * PX_PER_INCH, y: unit.pos.y * PX_PER_INCH };
    const text = new Text(textValue, {
      fill: color,
      fontSize: 14,
      fontFamily: "monospace",
      fontWeight: "700",
      stroke: 0x000000,
      strokeThickness: 2
    });
    text.anchor.set(0.5, 0.5);
    this.damageTextLayer.addChild(text);
    this.damagePopups.push({
      text,
      baseX: base.x + (Math.random() * 14 - 7),
      baseY: base.y - 8 + (Math.random() * 10 - 5),
      duration: durationSec,
      t: durationSec,
      delay: Math.max(0, delay),
      risePx
    });
  }

  private vehicleDamageOutcomeLabel(result: Extract<Event, { type: "VehicleDamageResolved" }>["result"]): string {
    if (result === "weapon_destroyed") {
      return "Weapon Destroyed";
    }
    if (result === "immobilized") {
      return "Immobilized";
    }
    if (result === "stunned") {
      return "Stunned";
    }
    if (result === "shaken") {
      return "Shaken";
    }
    if (result === "wrecked") {
      return "Wrecked";
    }
    return "Explodes";
  }

  private overallFxTailSec(): number {
    const templateTail = this.templateAnim ? this.templateAnim.t : 0;
    return Math.max(
      this.queueTailSec(this.projectileFx),
      this.queueTailSec(this.motionFx),
      this.queueTailSec(this.meleeFx),
      this.queueTailSec(this.moraleFx),
      this.queueTailSec(this.deathFx),
      this.queueTailSec(this.explosionFx),
      this.queueTailSec(this.damagePopups),
      templateTail
    );
  }

  private queueExplosionFx(unitId: string, previousState: GameState, nextState: GameState, delay: number): void {
    const before = previousState.units[unitId];
    const after = nextState.units[unitId];
    const anchor = before ?? after;
    if (!anchor) {
      return;
    }
    const anchorModel = before?.models[0] ?? after?.models[0];
    const x = (anchorModel?.pos.x ?? anchor.pos.x) * PX_PER_INCH;
    const y = (anchorModel?.pos.y ?? anchor.pos.y) * PX_PER_INCH;
    this.explosionFx.push({
      x,
      y,
      duration: EXPLOSION_FX_DURATION_SEC,
      t: EXPLOSION_FX_DURATION_SEC,
      delay: Math.max(0, delay),
      maxRadius: EXPLOSION_FX_MAX_RADIUS_PX
    });
    const popup = new Text("EXPLODES!", {
      fill: 0xfff3b0,
      fontSize: 16,
      fontFamily: "monospace",
      fontWeight: "700",
      stroke: 0x000000,
      strokeThickness: 3
    });
    popup.anchor.set(0.5, 0.5);
    this.damageTextLayer.addChild(popup);
    this.damagePopups.push({
      text: popup,
      baseX: x,
      baseY: y - 16,
      duration: Math.max(DAMAGE_POPUP_DURATION_SEC, EXPLOSION_FX_DURATION_SEC * 0.85),
      t: Math.max(DAMAGE_POPUP_DURATION_SEC, EXPLOSION_FX_DURATION_SEC * 0.85),
      delay: Math.max(0, delay),
      risePx: DAMAGE_POPUP_RISE_PX + 8
    });
  }

  private allocateRemovalsByInitiative(total: number, thresholds: number[], strikesByInitiative: Map<number, number>): Map<number, number> {
    const allocations = new Map<number, number>();
    if (total <= 0 || thresholds.length === 0) {
      return allocations;
    }
    const eligible = thresholds.filter((step) => (strikesByInitiative.get(step) ?? 0) > 0);
    if (eligible.length === 0) {
      allocations.set(thresholds[0] ?? 0, total);
      return allocations;
    }
    let remaining = total;
    while (remaining > 0) {
      for (const step of eligible) {
        allocations.set(step, (allocations.get(step) ?? 0) + 1);
        remaining -= 1;
        if (remaining <= 0) {
          break;
        }
      }
    }
    return allocations;
  }

  private drawFleeFlag(flag: Graphics): void {
    flag.clear();
    flag.lineStyle(1, 0xffffff, 0.95);
    flag.moveTo(0, 0);
    flag.lineTo(0, 9);
    flag.beginFill(0xffffff, 0.95);
    flag.moveTo(0, 1);
    flag.lineTo(8, 3);
    flag.lineTo(0, 6);
    flag.lineTo(0, 1);
    flag.endFill();
  }

  private resolveJoinedGroupRootUnitId(unitId: string): string {
    const requested = this.state.units[unitId];
    if (!requested || !requested.isIndependentCharacter || !requested.joinedToUnitId) {
      return unitId;
    }
    const host = this.state.units[requested.joinedToUnitId];
    if (!host || host.modelsRemaining <= 0) {
      return unitId;
    }
    return host.id;
  }

  private joinedGroupUnitIds(unitId: string): string[] {
    const rootId = this.resolveJoinedGroupRootUnitId(unitId);
    const root = this.state.units[rootId];
    if (!root || root.modelsRemaining <= 0) {
      return [];
    }
    const ids = [root.id];
    for (const joinedIcId of root.joinedIndependentCharacterIds ?? []) {
      const joinedIc = this.state.units[joinedIcId];
      if (!joinedIc || joinedIc.modelsRemaining <= 0) {
        continue;
      }
      ids.push(joinedIc.id);
    }
    return ids;
  }

  private nearestModelPairPixelsForUnitIds(
    sourceUnitIds: string[],
    targetUnitIds: string[]
  ):
    | {
        source: { x: number; y: number };
        target: { x: number; y: number };
        sourceRadiusPx: number;
        targetRadiusPx: number;
        centerDistancePx: number;
      }
    | null {
    let best:
      | {
          source: { x: number; y: number };
          target: { x: number; y: number };
          sourceRadiusPx: number;
          targetRadiusPx: number;
          centerDistancePx: number;
        }
      | null = null;

    for (const sourceUnitId of sourceUnitIds) {
      const sourceUnit = this.state.units[sourceUnitId];
      if (!sourceUnit || sourceUnit.modelsRemaining <= 0) {
        continue;
      }
      for (const targetUnitId of targetUnitIds) {
        const targetUnit = this.state.units[targetUnitId];
        if (!targetUnit || targetUnit.modelsRemaining <= 0) {
          continue;
        }
        const pair = this.nearestModelPairPixels(sourceUnit, targetUnit);
        if (!pair) {
          continue;
        }
        const sourcePx = { x: pair.source.x, y: pair.source.y };
        const targetPx = { x: pair.target.x, y: pair.target.y };
        const sourceRadiusPx = pair.sourceRadiusPx;
        const targetRadiusPx = pair.targetRadiusPx;
        const centerDistancePx = pair.centerDistancePx;
        if (!best || centerDistancePx < best.centerDistancePx) {
          best = { source: sourcePx, target: targetPx, sourceRadiusPx, targetRadiusPx, centerDistancePx };
        }
      }
    }

    return best;
  }

  private nearestModelPairPixels(
    source: UnitState,
    target: UnitState
  ):
    | {
        source: { x: number; y: number };
        target: { x: number; y: number };
        sourceRadiusPx: number;
        targetRadiusPx: number;
        centerDistancePx: number;
      }
    | null {
    const sourceModels = this.activeModels(source);
    const targetModels = this.activeModels(target);
    if (sourceModels.length === 0 || targetModels.length === 0) {
      return null;
    }

    let best:
      | {
          source: { x: number; y: number };
          target: { x: number; y: number };
          sourceRadiusPx: number;
          targetRadiusPx: number;
          centerDistancePx: number;
        }
      | null = null;
    for (const sourceModel of sourceModels) {
      for (const targetModel of targetModels) {
        const sourcePx = { x: sourceModel.pos.x * PX_PER_INCH, y: sourceModel.pos.y * PX_PER_INCH };
        const targetPx = { x: targetModel.pos.x * PX_PER_INCH, y: targetModel.pos.y * PX_PER_INCH };
        const sourceRadiusPx = this.modelRadiusPx(source, sourceModel.id);
        const targetRadiusPx = this.modelRadiusPx(target, targetModel.id);
        const centerDistancePx = Math.hypot(targetPx.x - sourcePx.x, targetPx.y - sourcePx.y);
        if (!best || centerDistancePx < best.centerDistancePx) {
          best = { source: sourcePx, target: targetPx, sourceRadiusPx, targetRadiusPx, centerDistancePx };
        }
      }
    }
    return best;
  }

  private findModelAtWorld(world: { x: number; y: number }): { unitId: string; modelId: string } | null {
    let bestHit: { unitId: string; modelId: string } | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestIsIndependentCharacter = false;
    for (const unit of Object.values(this.state.units)) {
      if (!this.unitIsVisible(unit.id)) {
        continue;
      }
      for (const model of this.activeModels(unit)) {
        const x = model.pos.x * PX_PER_INCH;
        const y = model.pos.y * PX_PER_INCH;
        const radiusPx = this.modelRadiusPx(unit, model.id);
        const d = Math.hypot(world.x - x, world.y - y);
        const isTie = Math.abs(d - bestDistance) <= 1e-6;
        const prefersThisHit = d < bestDistance - 1e-6 || (isTie && Boolean(unit.isIndependentCharacter) && !bestIsIndependentCharacter);
        if (d <= radiusPx && prefersThisHit) {
          bestDistance = d;
          bestHit = { unitId: unit.id, modelId: model.id };
          bestIsIndependentCharacter = Boolean(unit.isIndependentCharacter);
        }
      }
    }
    return bestHit;
  }

  private assaultCombatUnitIds(startUnitId: string): string[] {
    const start = this.state.units[startUnitId];
    if (!start || start.modelsRemaining <= 0) {
      return [];
    }
    const queue = [start.id];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const currentId = queue.shift();
      if (!currentId || seen.has(currentId)) {
        continue;
      }
      const current = this.state.units[currentId];
      if (!current || current.modelsRemaining <= 0) {
        continue;
      }
      seen.add(current.id);
      for (const engagedId of current.engagedWith) {
        const engaged = this.state.units[engagedId];
        if (!engaged || engaged.modelsRemaining <= 0 || seen.has(engaged.id)) {
          continue;
        }
        queue.push(engaged.id);
      }
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }

  private drawAssaultCombatHoverHighlight(hoveredUnitId: string | null): void {
    if (this.state.phase !== "assault" || this.assaultSubphase() !== "fight") {
      return;
    }
    if (this.state.pendingWoundAllocation) {
      return;
    }
    if (!hoveredUnitId) {
      return;
    }
    const hovered = this.state.units[hoveredUnitId];
    if (!hovered || hovered.modelsRemaining <= 0) {
      return;
    }
    const hoverCombatStartUnitId =
      hovered.status.locked
        ? hovered.id
        : hovered.joinedToUnitId && this.state.units[hovered.joinedToUnitId]?.status.locked
          ? hovered.joinedToUnitId
          : null;
    if (!hoverCombatStartUnitId) {
      return;
    }
    const combatUnitIds = this.assaultCombatUnitIds(hoverCombatStartUnitId);
    if (combatUnitIds.length === 0) {
      return;
    }
    const hasResolvableActiveFight = combatUnitIds.some((unitId) => {
      const unit = this.state.units[unitId];
      if (!unit || unit.modelsRemaining <= 0 || unit.ownerId !== this.state.activePlayerId || unit.status.hasFought || !unit.status.locked) {
        return false;
      }
      return unit.engagedWith.some((enemyId) => {
        const enemy = this.state.units[enemyId];
        return Boolean(enemy && enemy.modelsRemaining > 0 && enemy.ownerId !== unit.ownerId);
      });
    });
    if (!hasResolvableActiveFight) {
      return;
    }

    for (const unitId of combatUnitIds) {
      const unit = this.state.units[unitId];
      if (!unit || unit.modelsRemaining <= 0) {
        continue;
      }
      const accent = unit.ownerId === this.state.activePlayerId ? 0xffd166 : 0xff9b72;
      const halo = unit.ownerId === this.state.activePlayerId ? 0xfff0c7 : 0xffd1c3;
      for (const model of this.activeModels(unit)) {
        const x = model.pos.x * PX_PER_INCH;
        const y = model.pos.y * PX_PER_INCH;
        const radiusPx = this.modelRadiusPx(unit, model.id);
        this.overlayGraphics.lineStyle(2.5, accent, 0.95);
        this.overlayGraphics.drawCircle(x, y, radiusPx + 3);
        this.overlayGraphics.lineStyle(1.2, halo, 0.75);
        this.overlayGraphics.drawCircle(x, y, radiusPx + 5.2);
      }
    }
  }

  private draw(): void {
    const selected = this.state.selectedUnitId;
    const selectedGroupIds = new Set<string>();
    if (selected) {
      const selectedUnit = this.state.units[selected];
      if (selectedUnit) {
        if (selectedUnit.isIndependentCharacter && selectedUnit.joinedToUnitId) {
          selectedGroupIds.add(selectedUnit.joinedToUnitId);
          selectedGroupIds.add(selectedUnit.id);
        } else {
          selectedGroupIds.add(selectedUnit.id);
          for (const joinedIcId of selectedUnit.joinedIndependentCharacterIds ?? []) {
            selectedGroupIds.add(joinedIcId);
          }
        }
      }
    }
    if (!selected || !this.isRulerPhase(this.state.phase)) {
      this.overlayGraphics.clear();
      this.ghostGraphics.clear();
      this.hoverLabel.visible = false;
    }

    this.drawBoard();

    const activeModelIds = new Set<string>();
    const activeUnitIds = new Set<string>();

    for (const unit of Object.values(this.state.units)) {
      if (!this.unitIsVisible(unit.id)) {
        continue;
      }
      const models = this.activeModels(unit);
      if (models.length === 0) {
        continue;
      }
      activeUnitIds.add(unit.id);

      const ringColor = unit.ownerId === "player-1" ? 0x2274a5 : 0x2b8f46;
      const assaultStep = this.assaultSubphase();
      const isActivated =
        (this.state.phase === "movement" && unit.status.hasMoved) ||
        (this.state.phase === "shooting" && unit.status.hasShot) ||
        (this.state.phase === "assault" &&
          ((assaultStep === "charge" && unit.status.hasCharged) || (assaultStep === "fight" && unit.status.hasFought)));
      const lockedOutOfAssault = unit.status.locked && (this.state.phase === "movement" || this.state.phase === "shooting");
      const sprintLockedOutOfCharge = this.state.phase === "assault" && unit.status.hasRun;
      const nonEngagedInFightSubphase = this.state.phase === "assault" && assaultStep === "fight" && !unit.status.locked;

      let centerTargetX = 0;
      let centerTargetY = 0;
      let centerVisualX = 0;
      let centerVisualY = 0;

      for (const model of models) {
        activeModelIds.add(model.id);

        let visual = this.modelVisuals.get(model.id);
        if (!visual) {
          const root = new Container();
          const portrait = Sprite.from(this.modelPortraitPath(unit, model.id));
          portrait.anchor.set(0.5);
          const mask = new Graphics();
          const overlay = new Graphics();
          portrait.mask = mask;
          root.addChild(portrait, mask, overlay);
          visual = { root, portrait, mask, overlay };
          this.modelVisuals.set(model.id, visual);
          this.unitsLayer.addChild(root);
        }

        const targetPos = { x: model.pos.x * PX_PER_INCH, y: model.pos.y * PX_PER_INCH };
        this.modelTargetPos.set(model.id, targetPos);
        if (!this.modelVisualPos.has(model.id)) {
          this.modelVisualPos.set(model.id, { ...targetPos });
        }
        const currentPos = this.modelVisualPos.get(model.id);
        if (!currentPos) {
          continue;
        }

        centerTargetX += targetPos.x;
        centerTargetY += targetPos.y;
        centerVisualX += currentPos.x;
        centerVisualY += currentPos.y;
        const radiusPx = this.modelRadiusPx(unit, model.id);
        const modelCanShoot = this.modelCanShootThisPhase(unit, model.id);

        let dimColor = 0x000000;
        let dimAlpha = 0;
        if (isActivated) {
          dimColor = 0x6e7580;
          dimAlpha = 0.42;
        }
        if (lockedOutOfAssault) {
          dimColor = 0x5f6670;
          dimAlpha = 0.55;
        }
        if (this.state.phase === "shooting" && !modelCanShoot) {
          dimColor = 0x565c66;
          dimAlpha = 0.62;
        }
        if (sprintLockedOutOfCharge) {
          dimColor = 0x565c66;
          dimAlpha = 0.62;
        }
        if (nonEngagedInFightSubphase) {
          dimColor = 0x555d68;
          dimAlpha = 0.66;
        }

        visual.portrait.texture = this.modelPortraitTexture(unit, model.id);
        visual.portrait.width = radiusPx * 2;
        visual.portrait.height = radiusPx * 2;
        visual.portrait.position.set(0, 0);

        visual.mask.clear();
        visual.mask.beginFill(0xffffff, 1);
        visual.mask.drawCircle(0, 0, radiusPx);
        visual.mask.endFill();

        visual.overlay.clear();
        if (dimAlpha > 0) {
          visual.overlay.beginFill(dimColor, dimAlpha);
          visual.overlay.drawCircle(0, 0, radiusPx);
          visual.overlay.endFill();
        }
        visual.overlay.lineStyle(2, ringColor, 0.9);
        visual.overlay.drawCircle(0, 0, radiusPx);
        if (selectedGroupIds.has(unit.id)) {
          visual.overlay.lineStyle(2.5, 0xffd166, 1);
          visual.overlay.drawCircle(0, 0, radiusPx + 1.5);
        }
        if (unit.vehicleState) {
          this.drawVehicleFrontMarker(
            visual.overlay,
            radiusPx,
            this.unitFacingRadians(unit),
            { x: 0, y: 0 },
            selectedGroupIds.has(unit.id) ? 0xffd166 : 0xf4f8ff,
            0.95
          );
        }

        visual.root.position.set(currentPos.x, currentPos.y);
      }

      const count = models.length;
      if (count > 0) {
        this.unitTargetPos.set(unit.id, { x: centerTargetX / count, y: centerTargetY / count });
        if (!this.unitVisualPos.has(unit.id)) {
          this.unitVisualPos.set(unit.id, { x: centerVisualX / count, y: centerVisualY / count });
        }

        let label = this.unitLabels.get(unit.id);
        if (!label) {
          label = new Text(unit.name, {
            fill: 0xcdd9e5,
            fontSize: 11,
            fontFamily: "monospace"
          });
          this.unitLabels.set(unit.id, label);
          this.labelsLayer.addChild(label);
        }

        label.text = unit.name;
        const labelPos = this.unitVisualPos.get(unit.id);
        if (labelPos) {
          label.position.set(labelPos.x + 12, labelPos.y - 6);
        }
        let flag = this.unitFlags.get(unit.id);
        if (unit.status.fallingBack) {
          if (!flag) {
            flag = new Graphics();
            this.unitFlags.set(unit.id, flag);
            this.labelsLayer.addChild(flag);
          }
          this.drawFleeFlag(flag);
          const flagX = label.position.x + Math.max(18, label.width + 4);
          const flagY = label.position.y + 1;
          flag.position.set(flagX, flagY);
          flag.visible = true;
        } else if (flag) {
          flag.visible = false;
        }
      }
    }

    for (const [modelId] of this.modelVisuals) {
      if (activeModelIds.has(modelId)) {
        continue;
      }
      const pendingRemoval = this.pendingModelRemovalDelays.get(modelId) ?? 0;
      if (pendingRemoval > 0) {
        continue;
      }
      this.removeModelVisual(modelId);
    }

    for (const [unitId, label] of this.unitLabels) {
      if (activeUnitIds.has(unitId)) {
        continue;
      }
      this.labelsLayer.removeChild(label);
      label.destroy();
      this.unitLabels.delete(unitId);
      const flag = this.unitFlags.get(unitId);
      if (flag) {
        this.labelsLayer.removeChild(flag);
        flag.destroy();
        this.unitFlags.delete(unitId);
      }
      this.unitVisualPos.delete(unitId);
      this.unitTargetPos.delete(unitId);
      this.modelsRemainingVisualOverride.delete(unitId);
    }
  }

  private drawBoard(): void {
    const widthPx = this.state.board.width * PX_PER_INCH;
    const heightPx = this.state.board.height * PX_PER_INCH;
    this.boardBackground.position.set(0, 0);
    this.boardBackground.width = widthPx;
    this.boardBackground.height = heightPx;

    this.boardGraphics.clear();
    this.boardGraphics.lineStyle(2, 0x616b76, 0.9);
    this.boardGraphics.beginFill(0x0f141b, 0.16);
    this.boardGraphics.drawRect(0, 0, widthPx, heightPx);
    this.boardGraphics.endFill();

    this.boardGraphics.lineStyle(1, 0x273340, 0.5);
    for (let x = 0; x <= this.state.board.width; x += 6) {
      const px = x * PX_PER_INCH;
      this.boardGraphics.moveTo(px, 0);
      this.boardGraphics.lineTo(px, heightPx);
    }
    for (let y = 0; y <= this.state.board.height; y += 6) {
      const py = y * PX_PER_INCH;
      this.boardGraphics.moveTo(0, py);
      this.boardGraphics.lineTo(widthPx, py);
    }

    this.deploymentZoneGraphics.clear();
    if (this.presentation.showDeploymentZones) {
      const midPx = widthPx * 0.5;
      this.deploymentZoneGraphics.beginFill(0x2a62aa, 0.11);
      this.deploymentZoneGraphics.drawRect(0, 0, midPx, heightPx);
      this.deploymentZoneGraphics.endFill();
      this.deploymentZoneGraphics.beginFill(0x3a8f4e, 0.11);
      this.deploymentZoneGraphics.drawRect(midPx, 0, widthPx - midPx, heightPx);
      this.deploymentZoneGraphics.endFill();
      this.deploymentZoneGraphics.lineStyle(2, 0x8ea0b8, 0.4);
      this.deploymentZoneGraphics.moveTo(midPx, 0);
      this.deploymentZoneGraphics.lineTo(midPx, heightPx);
    }

    this.terrainGraphics.clear();
    for (const feature of this.state.board.features) {
      const x = feature.rect.x * PX_PER_INCH;
      const y = feature.rect.y * PX_PER_INCH;
      const w = feature.rect.w * PX_PER_INCH;
      const h = feature.rect.h * PX_PER_INCH;
      const color = feature.kind === "blocking" ? 0x5b2a2a : feature.kind === "difficult" ? 0x4b6238 : 0x366184;
      this.terrainGraphics.beginFill(color, 0.7);
      this.terrainGraphics.drawRect(x, y, w, h);
      this.terrainGraphics.endFill();
      this.terrainGraphics.lineStyle(1, 0xc2d0db, 0.6);
      this.terrainGraphics.drawRect(x, y, w, h);
    }
  }

  private tick(): void {
    const lerp = 0.23;
    const deltaSec = Math.max(0, this.app.ticker.deltaMS / 1000);
    this.tickPendingModelRemovals(deltaSec);

    for (const [modelId, visual] of this.modelVisuals) {
      const current = this.modelVisualPos.get(modelId);
      const target = this.modelTargetPos.get(modelId);
      if (!current || !target) {
        continue;
      }

      const anim = this.modelMoveAnims.get(modelId);
      if (anim) {
        anim.elapsedSec += deltaSec;
        if (anim.elapsedSec < anim.delaySec) {
          current.x = anim.from.x;
          current.y = anim.from.y;
        } else {
          const t = Math.min(1, (anim.elapsedSec - anim.delaySec) / Math.max(1e-6, anim.durationSec));
          current.x = anim.from.x + (anim.to.x - anim.from.x) * t;
          current.y = anim.from.y + (anim.to.y - anim.from.y) * t;
          if (t >= 1) {
            this.modelMoveAnims.delete(modelId);
          }
        }
      } else {
        current.x = target.x;
        current.y = target.y;
      }

      visual.root.position.set(current.x, current.y);
    }

    for (const [unitId, target] of this.unitTargetPos) {
      const current = this.unitVisualPos.get(unitId);
      const label = this.unitLabels.get(unitId);
      if (!current) {
        this.unitVisualPos.set(unitId, { ...target });
        continue;
      }

      current.x += (target.x - current.x) * lerp;
      current.y += (target.y - current.y) * lerp;
      if (Math.abs(target.x - current.x) < 0.2) {
        current.x = target.x;
      }
      if (Math.abs(target.y - current.y) < 0.2) {
        current.y = target.y;
      }

      if (label) {
        label.position.set(current.x + 12, current.y - 6);
        const flag = this.unitFlags.get(unitId);
        if (flag?.visible) {
          flag.position.set(label.position.x + Math.max(18, label.width + 4), label.position.y + 1);
        }
      }
    }

    this.tickCasualtyTimeline();
    this.tickDamagePopups();
    this.drawMotionFx();
    this.drawMeleeFx();
    this.drawMoraleFx();
    this.drawDeathFx();
    this.drawExplosionFx();
    this.drawProjectileFx();
    this.drawTemplateAnim();
    this.tickAssaultShake();
    this.emitAnimationStateIfChanged();
  }

  private hasActiveAnimations(): boolean {
    return (
      this.modelMoveAnims.size > 0 ||
      this.pendingModelRemovalDelays.size > 0 ||
      this.casualtyTimeline.length > 0 ||
      this.projectileFx.length > 0 ||
      this.motionFx.length > 0 ||
      this.meleeFx.length > 0 ||
      this.moraleFx.length > 0 ||
      this.deathFx.length > 0 ||
      this.explosionFx.length > 0 ||
      this.damagePopups.length > 0 ||
      this.templateAnim !== null ||
      this.assaultShake !== null
    );
  }

  private emitAnimationStateIfChanged(): void {
    const busy = this.hasActiveAnimations();
    if (busy === this.animationBusy) {
      return;
    }
    this.animationBusy = busy;
    this.onAnimationStateChange?.(busy);
  }

  private triggerAssaultShake(duration: number, amplitudePx: number): void {
    if (!this.assaultShake || amplitudePx >= this.assaultShake.amplitudePx) {
      this.assaultShake = { duration, t: duration, amplitudePx };
      return;
    }
    this.assaultShake.t = this.assaultShake.duration;
  }

  private tickAssaultShake(): void {
    if (!this.assaultShake) {
      this.setLayerOffset(0, 0);
      return;
    }

    const ratio = Math.max(0, Math.min(1, this.assaultShake.t / this.assaultShake.duration));
    const amplitude = this.assaultShake.amplitudePx * ratio;
    const x = (Math.random() * 2 - 1) * amplitude;
    const y = (Math.random() * 2 - 1) * amplitude;
    this.setLayerOffset(x, y);

    this.assaultShake.t -= this.app.ticker.deltaMS / 1000;
    if (this.assaultShake.t <= 0) {
      this.assaultShake = null;
      this.setLayerOffset(0, 0);
    }
  }

  private setLayerOffset(x: number, y: number): void {
    this.terrainLayer.position.set(x, y);
    this.unitsLayer.position.set(x, y);
    this.overlayLayer.position.set(x, y);
    this.labelsLayer.position.set(x, y);
  }

  private tickCasualtyTimeline(): void {
    if (this.casualtyTimeline.length === 0) {
      return;
    }
    let changed = false;
    for (let i = this.casualtyTimeline.length - 1; i >= 0; i -= 1) {
      const entry = this.casualtyTimeline[i];
      if (!entry) {
        continue;
      }
      entry.delay -= this.app.ticker.deltaMS / 1000;
      if (entry.delay > 0) {
        continue;
      }
      const unit = this.state.units[entry.unitId];
      if (!unit) {
        this.casualtyTimeline.splice(i, 1);
        continue;
      }
      const currentVisible = this.modelsRemainingVisualOverride.get(entry.unitId) ?? unit.modelsRemaining;
      const nextVisible = Math.max(unit.modelsRemaining, currentVisible - entry.removeCount);
      this.modelsRemainingVisualOverride.set(entry.unitId, nextVisible);
      if (nextVisible <= unit.modelsRemaining) {
        this.modelsRemainingVisualOverride.delete(entry.unitId);
      }
      this.casualtyTimeline.splice(i, 1);
      changed = true;
    }
    if (changed) {
      this.draw();
    }
  }

  private drawMotionFx(): void {
    this.motionGraphics.clear();
    if (this.motionFx.length === 0) {
      return;
    }

    for (let i = this.motionFx.length - 1; i >= 0; i -= 1) {
      const fx = this.motionFx[i];
      if (!fx) {
        continue;
      }
      if (fx.delay > 0) {
        fx.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }
      const alpha = Math.max(0, Math.min(1, fx.t / fx.duration));
      const progress = 1 - alpha;
      const tipX = fx.from.x + (fx.to.x - fx.from.x) * progress;
      const tipY = fx.from.y + (fx.to.y - fx.from.y) * progress;
      this.motionGraphics.lineStyle(4, fx.color, alpha * 0.8);
      this.motionGraphics.moveTo(fx.from.x, fx.from.y);
      this.motionGraphics.lineTo(tipX, tipY);
      this.motionGraphics.beginFill(fx.color, alpha * 0.6);
      this.motionGraphics.drawCircle(tipX, tipY, 4 + alpha * 4);
      this.motionGraphics.endFill();

      fx.t -= this.app.ticker.deltaMS / 1000;
      if (fx.t <= 0) {
        this.motionFx.splice(i, 1);
      }
    }
  }

  private drawMeleeFx(): void {
    this.meleeGraphics.clear();
    if (this.meleeFx.length === 0) {
      return;
    }

    for (let i = this.meleeFx.length - 1; i >= 0; i -= 1) {
      const fx = this.meleeFx[i];
      if (!fx) {
        continue;
      }
      if (fx.delay > 0) {
        fx.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }

      const alpha = Math.max(0, Math.min(1, fx.t / fx.duration));
      const progress = 1 - alpha;
      const hitX = fx.from.x + (fx.to.x - fx.from.x) * progress;
      const hitY = fx.from.y + (fx.to.y - fx.from.y) * progress;
      const pulseRadius = (5 + (1 - alpha) * 10) * fx.sizeScale;

      this.meleeGraphics.lineStyle(2 + (fx.sizeScale - 1) * 1.3, fx.color, alpha * 0.85);
      this.meleeGraphics.moveTo(fx.from.x, fx.from.y);
      this.meleeGraphics.lineTo(hitX, hitY);
      this.meleeGraphics.beginFill(fx.color, alpha * 0.35);
      this.meleeGraphics.drawCircle(hitX, hitY, pulseRadius);
      this.meleeGraphics.endFill();
      this.meleeGraphics.lineStyle(2, 0xfff6d1, alpha * 0.7);
      this.meleeGraphics.moveTo(hitX - 5, hitY - 5);
      this.meleeGraphics.lineTo(hitX + 5, hitY + 5);
      this.meleeGraphics.moveTo(hitX - 5, hitY + 5);
      this.meleeGraphics.lineTo(hitX + 5, hitY - 5);

      fx.t -= this.app.ticker.deltaMS / 1000;
      if (fx.t <= 0) {
        this.meleeFx.splice(i, 1);
      }
    }
  }

  private drawMoraleFx(): void {
    this.moraleGraphics.clear();
    if (this.moraleFx.length === 0) {
      return;
    }
    for (let i = this.moraleFx.length - 1; i >= 0; i -= 1) {
      const fx = this.moraleFx[i];
      if (!fx) {
        continue;
      }
      if (fx.delay > 0) {
        fx.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }
      const label = this.unitLabels.get(fx.unitId);
      const unitPos = this.unitVisualPos.get(fx.unitId);
      if (!label && !unitPos) {
        this.moraleFx.splice(i, 1);
        continue;
      }
      const alpha = Math.max(0, Math.min(1, fx.t / fx.duration));
      const pulse = 1 + (1 - alpha) * 0.08;
      const cx = label ? label.position.x + Math.max(20, label.width + 10) : (unitPos?.x ?? 0) + 18;
      const cy = label ? label.position.y + 7 : (unitPos?.y ?? 0) - 8;
      const radius = 7 * pulse;
      const color = fx.passed ? 0x9fe4a1 : 0xffb0b0;
      this.moraleGraphics.lineStyle(2, 0xf8f8f8, alpha * 0.95);
      this.moraleGraphics.beginFill(0x1b2129, alpha * 0.88);
      this.moraleGraphics.drawCircle(cx, cy, radius);
      this.moraleGraphics.endFill();
      this.moraleGraphics.beginFill(color, alpha * 0.95);
      this.moraleGraphics.drawCircle(cx - radius * 0.35, cy - radius * 0.2, 0.9);
      this.moraleGraphics.drawCircle(cx + radius * 0.35, cy - radius * 0.2, 0.9);
      this.moraleGraphics.endFill();
      this.moraleGraphics.lineStyle(1.5, color, alpha * 0.95);
      const mouthRadius = radius * 0.38;
      if (fx.passed) {
        const start = 0.15 * Math.PI;
        const end = 0.85 * Math.PI;
        this.moraleGraphics.moveTo(cx + Math.cos(start) * mouthRadius, cy + radius * 0.08 + Math.sin(start) * mouthRadius);
        this.moraleGraphics.arc(cx, cy + radius * 0.08, mouthRadius, start, end);
      } else {
        const start = 1.2 * Math.PI;
        const end = 1.8 * Math.PI;
        this.moraleGraphics.moveTo(cx + Math.cos(start) * mouthRadius, cy + radius * 0.52 + Math.sin(start) * mouthRadius);
        this.moraleGraphics.arc(cx, cy + radius * 0.52, mouthRadius, start, end);
      }
      fx.t -= this.app.ticker.deltaMS / 1000;
      if (fx.t <= 0) {
        this.moraleFx.splice(i, 1);
      }
    }
  }

  private drawDeathFx(): void {
    this.deathGraphics.clear();
    if (this.deathFx.length === 0) {
      return;
    }
    for (let i = this.deathFx.length - 1; i >= 0; i -= 1) {
      const fx = this.deathFx[i];
      if (!fx) {
        continue;
      }
      if (fx.delay > 0) {
        fx.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }
      const alpha = Math.max(0, Math.min(1, fx.t / fx.duration));
      const radius = 4 + (1 - alpha) * 14;
      this.deathGraphics.lineStyle(2, fx.color, alpha * 0.85);
      this.deathGraphics.drawCircle(fx.x, fx.y, radius);
      this.deathGraphics.moveTo(fx.x - radius * 0.5, fx.y - radius * 0.5);
      this.deathGraphics.lineTo(fx.x + radius * 0.5, fx.y + radius * 0.5);
      this.deathGraphics.moveTo(fx.x - radius * 0.5, fx.y + radius * 0.5);
      this.deathGraphics.lineTo(fx.x + radius * 0.5, fx.y - radius * 0.5);
      this.deathGraphics.beginFill(fx.color, alpha * 0.2);
      this.deathGraphics.drawCircle(fx.x, fx.y, radius * 0.5);
      this.deathGraphics.endFill();
      fx.t -= this.app.ticker.deltaMS / 1000;
      if (fx.t <= 0) {
        this.deathFx.splice(i, 1);
      }
    }
  }

  private drawExplosionFx(): void {
    this.explosionGraphics.clear();
    if (this.explosionFx.length === 0) {
      return;
    }
    for (let i = this.explosionFx.length - 1; i >= 0; i -= 1) {
      const fx = this.explosionFx[i];
      if (!fx) {
        continue;
      }
      if (fx.delay > 0) {
        fx.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }
      const alpha = Math.max(0, Math.min(1, fx.t / fx.duration));
      const progress = 1 - alpha;
      const coreRadius = 8 + progress * (fx.maxRadius * 0.45);
      const shockRadius = 14 + progress * fx.maxRadius;
      this.explosionGraphics.beginFill(0xfff5cc, alpha * 0.95);
      this.explosionGraphics.drawCircle(fx.x, fx.y, coreRadius);
      this.explosionGraphics.endFill();
      this.explosionGraphics.beginFill(0xffb347, alpha * 0.45);
      this.explosionGraphics.drawCircle(fx.x, fx.y, coreRadius * 1.55);
      this.explosionGraphics.endFill();
      this.explosionGraphics.lineStyle(3, 0xff6f3c, alpha * 0.9);
      this.explosionGraphics.drawCircle(fx.x, fx.y, shockRadius);
      this.explosionGraphics.lineStyle(1.5, 0xffd166, alpha * 0.7);
      this.explosionGraphics.drawCircle(fx.x, fx.y, shockRadius * 0.7);
      fx.t -= this.app.ticker.deltaMS / 1000;
      if (fx.t <= 0) {
        this.explosionFx.splice(i, 1);
      }
    }
  }

  private tickDamagePopups(): void {
    if (this.damagePopups.length === 0) {
      return;
    }
    for (let i = this.damagePopups.length - 1; i >= 0; i -= 1) {
      const popup = this.damagePopups[i];
      if (!popup) {
        continue;
      }
      if (popup.delay > 0) {
        popup.delay -= this.app.ticker.deltaMS / 1000;
        popup.text.visible = false;
        continue;
      }
      popup.text.visible = true;
      const alpha = Math.max(0, Math.min(1, popup.t / popup.duration));
      const progress = 1 - alpha;
      popup.text.alpha = alpha;
      popup.text.position.set(popup.baseX, popup.baseY - progress * popup.risePx);
      popup.t -= this.app.ticker.deltaMS / 1000;
      if (popup.t <= 0) {
        this.damageTextLayer.removeChild(popup.text);
        popup.text.destroy();
        this.damagePopups.splice(i, 1);
      }
    }
  }

  private drawProjectileFx(): void {
    this.shotGraphics.clear();
    if (this.projectileFx.length === 0) {
      return;
    }

    for (let i = this.projectileFx.length - 1; i >= 0; i -= 1) {
      const shot = this.projectileFx[i];
      if (!shot) {
        continue;
      }
      if (shot.delay > 0) {
        shot.delay -= this.app.ticker.deltaMS / 1000;
        continue;
      }
      const alpha = Math.max(0, Math.min(1, shot.t / shot.duration));
      const progress = 1 - alpha;
      const x = shot.from.x + (shot.to.x - shot.from.x) * progress;
      const y = shot.from.y + (shot.to.y - shot.from.y) * progress;

      this.shotGraphics.beginFill(0xffffff, alpha);
      this.shotGraphics.drawCircle(x, y, shot.radius);
      this.shotGraphics.endFill();
      this.shotGraphics.lineStyle(shot.lineWidth, 0xf5f5f5, alpha * 0.35);
      this.shotGraphics.moveTo(shot.from.x, shot.from.y);
      this.shotGraphics.lineTo(x, y);

      shot.t -= this.app.ticker.deltaMS / 1000;
      if (shot.t <= 0) {
        this.projectileFx.splice(i, 1);
      }
    }
  }

  private drawTemplateAnim(): void {
    this.templateGraphics.clear();
    if (!this.templateAnim) {
      return;
    }

    const alpha = Math.max(0, Math.min(1, this.templateAnim.t / TEMPLATE_ANIM_DURATION_SEC));
    if (this.templateAnim.kind === "blast") {
      const pulse = this.templateAnim.radiusPx * (1 + (1 - alpha) * 0.2);
      this.templateGraphics.lineStyle(2, 0xffd166, alpha);
      this.templateGraphics.beginFill(0xff8a3d, alpha * 0.25);
      this.templateGraphics.drawCircle(this.templateAnim.center.x, this.templateAnim.center.y, pulse);
      this.templateGraphics.endFill();
      this.templateGraphics.lineStyle(2, 0xff7a7a, alpha * 0.7);
      this.templateGraphics.moveTo(this.templateAnim.origin.x, this.templateAnim.origin.y);
      this.templateGraphics.lineTo(this.templateAnim.center.x, this.templateAnim.center.y);
    } else {
      const segmentEnd = this.templateAnim.segmentEnd ?? this.templateAnim.center;
      const width = Math.max(2, this.templateAnim.radiusPx * 2);
      this.templateGraphics.lineStyle(width, 0xff8a3d, alpha * 0.45);
      this.templateGraphics.moveTo(this.templateAnim.origin.x, this.templateAnim.origin.y);
      this.templateGraphics.lineTo(segmentEnd.x, segmentEnd.y);
      this.templateGraphics.beginFill(0xffa55a, alpha * 0.25);
      this.templateGraphics.drawCircle(this.templateAnim.origin.x, this.templateAnim.origin.y, this.templateAnim.radiusPx);
      this.templateGraphics.drawCircle(segmentEnd.x, segmentEnd.y, this.templateAnim.radiusPx);
      this.templateGraphics.endFill();
      this.templateGraphics.lineStyle(2, 0xffd166, alpha);
      this.templateGraphics.drawCircle(segmentEnd.x, segmentEnd.y, this.templateAnim.radiusPx);
    }

    this.templateAnim.t -= this.app.ticker.deltaMS / 1000;
    if (this.templateAnim.t <= 0) {
      this.templateAnim = null;
      this.templateGraphics.clear();
    }
  }
}
