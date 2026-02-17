# docs/RENDERER_PIXI.md

## Goals
- Smooth pan/zoom and selection.
- Visual debugging overlays (range, LoS, cover, charge).
- No gameplay logic: renderer is a view + interaction layer only.

---

## Core pieces
- Pixi Application created once.
- `pixi-viewport` for camera:
  - mouse drag to pan
  - wheel to zoom
- Layers (Container hierarchy):
  - `terrainLayer`
  - `unitsLayer`
  - `overlayLayer`
  - `labelsLayer`

---

## Coordinate system
- World units are **inches**.
- Renderer scale converts world inches to pixels:
  - e.g., `PX_PER_INCH = 20` (configurable)
- Maintain conversion utilities:
  - `worldToScreen()`, `screenToWorld()`

---

## Interaction tools (v0)
- Select tool:
  - click on unit circle selects it
  - shift-click toggles selection (optional)
- Measure tool:
  - click-drag draws line; show distance label
- Move tool:
  - when unit selected, click destination to propose move
  - show ghost + distance
  - movement ghost/click target is snapped through `rules-core` `resolveMoveDestination`; ghosts use returned per-model positions so formations can "flow" around blockers
  - UI confirms and dispatches `MoveUnit` action

---

## Rendering units (v0)
- Unit is a circle:
  - center at `UnitState.pos`
  - radius = `UnitState.radius`
- Vehicles render a small front-facing marker based on `UnitState.facingRadians`.
- Color is determined by owner/faction (set in app, not in rules-core).
- Selected unit has outline highlight.

---

## Overlays (v0)
- Range rings for selected unit:
  - draw circles at weapon ranges
- LoS line:
  - draw a line attacker->target when targeting
- Cover indicator:
  - show icon/label "4+ cover" if cover applies (from rules-core query result or event)
- Shooting effects:
  - beam flash on declaration
  - template overlays for flame/blast template resolution
  - damage popups show `-1` per unsaved wound; Instant Death wounds render as `-1 💀`
  - short resolve delay in web app so shooting effects play before state update
- Assault fight hover:
  - in assault `fight` subphase, hovering any unit in a combat highlights all models in that combat
  - clicking any highlighted model starts whole-combat melee resolution

---

## Data dependencies
Renderer reads:
- `GameState.units`
- `BoardState.features`

Renderer emits:
- selection changes (unit id)
- world positions (destination points)
- "intent" objects (move intent, shoot intent)
- animation busy/idle transitions (`onAnimationStateChange`) so the app can gate input/AI until FX complete

Presentation inputs:
- `suppressRuler` can be set by the app to temporarily hide ruler/ghost previews while combat animations resolve

It must not:
- compute legality locally (querying legality/snap helpers from rules-core is allowed)
- compute dice
- mutate core state

---

## Performance notes
- Use cached Graphics objects per unit and update positions only.
- Avoid re-creating the whole scene on each state update; update diffs.
- For v0, full redraw is acceptable if the unit count is low (AoBR is small).
