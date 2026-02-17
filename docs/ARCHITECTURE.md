# docs/ARCHITECTURE.md

## High-level overview
The system is split into:
- **rules-core**: deterministic headless simulation engine
- **ai**: deterministic one-step policy for computer-controlled turns
- **renderer-pixi**: visualizes the board and interactions (pan/zoom, selection, overlays)
- **web app**: React UI and orchestration (panels, logs, user input)

The UI dispatches **Actions** to rules-core, which returns:
- next `GameState`
- `Event[]` (append-only debug log)

Renderer consumes `GameState` for drawing and emits user intents which the app turns into Actions.

---

## Data flow
1. User interacts with Pixi board or React panels.
2. App creates an `Action` (or chooses from `enumerateLegalActions(state)`).
3. App calls `applyAction(state, action, rng)` in rules-core.
4. rules-core returns `{ nextState, events }`.
5. App updates store and pushes events to the event panel.
6. Renderer re-renders from `nextState`.

Shooting-phase advance flow:
1. App dispatches `DeclareAdvance { unitId }`.
2. rules-core rolls deterministic `1d6`, marks unit as advanced/shot, and stores `pendingAdvance`.
3. App immediately dispatches `ResolveAdvance { unitId, to }` from board click.
4. rules-core applies the move capped by the rolled distance and emits movement events (using per-model legal placement; units are not forced to rigid translation when space is constrained).

Shooting weapon mode flow (Tactical Squad):
1. App dispatches `SetUnitShootingMode { unitId, mode }` from the inventory panel.
2. rules-core keeps mode in unit state (`default` boltgun profile, or `sidearm` pistol profile for bolter carriers).
3. `DeclareShooting`/`ResolveShooting` use that mode for per-model weapon selection.
4. If any rapid fire shots were fired, charge declaration is blocked in assault for that unit.

Assault-phase flow:
1. Assault enters `charge` subphase.
2. Active player declares/resolves charges in chosen order.
3. `EndPhase` transitions to automated `defender_reaction`, then to `fight` (same action, event-driven animation).
4. Active player chooses fight resolution order via `ResolveMelee`.
5. `EndPhase` can leave assault only once all active-player fights are resolved.

AI turn flow (M6):
1. App resolves the current AI controller (`player-1` or `player-2`) from battle state and selected game mode (`vs AI` or `AI vs AI`).
2. App posts `{ state, playerId }` to a Web Worker.
3. Worker calls `chooseAiAction(state, playerId)` from `packages/ai`.
4. Worker returns one proposed action.
5. App dispatches that action through `applyAction` just like user input.

---

## Determinism & replay
A “replay” is:
- initial state (or scenario id)
- RNG seed
- list of actions

Replaying must produce identical events and state checksums.

---

## Key packages and responsibilities

### packages/rules-core
- `GameState` model
- `Action` definitions
- `Phase/Step` machine
- `enumerateLegalActions(state)` (optional for v0; at least validate actions)
- `applyAction(state, action, rng)` -> `{ nextState, events }`
- resolution pipelines: shooting, morale, assault (phased)
- hook/modifier framework (extensibility)

### packages/rules-data
- AoBR content in structured JSON/YAML
- zod schemas for validation
- loader functions to produce runtime “catalogs” (units/weapons/rules)

### packages/ai
- deterministic one-action planner for AI-controlled turns
- validates candidate actions with rules-core legality checks
- contains no renderer/web imports

### packages/renderer-pixi
- Pixi Application & stage
- pixi-viewport for camera
- layers: terrain, units, overlays, in-world labels
- hit testing: units and terrain
- helper: convert between world coordinates and screen coordinates

### apps/web
- routing (optional)
- layout (board + panels)
- global store (state, selection, current tool)
- event log viewer
- action dispatch + undo/redo (optional v0)

---

## Dependency rules
- rules-core must not import from any other package except `shared`.
- ai package may import rules-core, but rules-core must remain AI-agnostic.
- renderer-pixi must not import React.
- web app may import everything.

---

## Hashing & integrity checks
To verify determinism, compute a stable hash over:
- phase/step, turn number, active player
- units list (ids, positions, statuses, wounds, etc.)
- RNG state

Events should also be hashed (e.g., stable JSON stringification).
