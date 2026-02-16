# docs/ARCHITECTURE.md

## High-level overview
The system is split into:
- **rules-core**: deterministic headless simulation engine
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
- renderer-pixi must not import React.
- web app may import everything.

---

## Hashing & integrity checks
To verify determinism, compute a stable hash over:
- phase/step, turn number, active player
- units list (ids, positions, statuses, wounds, etc.)
- RNG state

Events should also be hashed (e.g., stable JSON stringification).
