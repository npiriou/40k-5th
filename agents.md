# agents.md

## Purpose
This repository implements a **Warhammer 40,000 5th Edition (v5)** top-down 2D simulator for **Assault on Black Reach** as the initial scope. The project is **web-based**, **no game engine**, and prioritizes **rules fidelity** and **debuggability** (deterministic RNG + replayable action logs). UI quality should be “good enough” (pan/zoom, overlays, panels).

This file instructs a coding agent how to proceed safely and effectively.

---

## Non-negotiable design constraints
1. **Rules core is headless**: no DOM, no Pixi, no React imports.
2. **Determinism**: all randomness comes from an injected seeded RNG. Same seed + same actions => identical result.
3. **State transitions via actions only**: UI/AI never mutates state directly.
4. **Event log is first-class**: every applied action returns detailed events for UI and debugging.
5. **Scope first**: implement a playable, correct subset for AoBR before expanding.

---

## Repository structure (target)
- `apps/web/`
  - React SPA (panels + orchestration)
  - hosts Pixi canvas (board) and connects to rules-core
- `packages/rules-core/`
  - GameState, actions, legality, applyAction, resolution pipelines, hooks/modifiers, RNG
- `packages/rules-data/`
  - JSON/YAML for AoBR content + zod schemas + loaders
- `packages/renderer-pixi/`
  - Pixi scene graph, viewport (pan/zoom), hit testing, overlays, selection visuals
- `packages/shared/`
  - math/geometry, id utilities, common types
- `packages/ai/` (later)
  - heuristic AI + (later) MCTS in Web Worker
- `tests/`
  - unit tests (vitest) and e2e tests (playwright)

---

## Implementation priorities (in order)
### Milestone 0: Skeleton + wiring
- Monorepo (pnpm workspaces).
- Web app loads, shows Pixi board with pan/zoom and can select a “dummy” unit.
- rules-core compiles, exports minimal state + applyAction + enumerateLegalActions.

### Milestone 1: Movement (AoBR)
- Units (not per-model) as circles with radius, positions, coherency as simplified check.
- Actions: select unit, move unit, end step/phase.
- Renderer shows move preview and distance measurement.

### Milestone 2: Shooting (basic)
- Range/LoS simplified (center-to-center, blocking terrain).
- Weapon types: Rapid Fire / Assault / Heavy (enough for AoBR start).
- Hit/wound/save pipeline with seeded RNG and detailed events.
- Casualty removal at unit-level (model-level later).

### Milestone 3: Morale + fallback/regroup
- Trigger tests when required (keep simple: start with casualties threshold triggers).
- Fallback moves, regroup attempts, pinned (later).

### Milestone 4: Assault (basic then faithful)
- Charge declaration, charge move, melee resolution order.
- Combat resolution, consolidation.
- Keep hook points even if not all rules are finished.

---

## Fidelity & ambiguity handling
- Target: **BRB v5 core** rules as implemented in the included AoBR mini rulebook.
- Do **not** embed copyrighted text or full tables in code comments or data files.
- When a rule is ambiguous or not yet implemented, create a **TODO** with:
  - `rule_id`
  - `source_reference` (generic: “BRB v5” without quoting)
  - `assumption` and `expected future behavior`

---

## Coding conventions
- TypeScript strict mode on.
- Prefer pure functions and immutable updates in rules-core.
- No `any`. Use `unknown` + validation where needed.
- All exported functions in rules-core must be documented with JSDoc.

---

## “Definition of done” for each feature
A feature is done only when it has:
1. Unit tests (vitest) covering happy path + at least 1 edge case.
2. Determinism test: same seed + same action sequence => same state hash + same events.
3. Renderer integration (visual confirmation) if feature affects board.

---

## Agent operating guidelines
- Always implement the **core (rules-core)** first, then integrate UI.
- Keep interfaces stable: don’t leak UI concepts into rules-core.
- Prefer small, composable steps over large refactors.
- If stuck on a rules nuance, implement a conservative default and leave a TODO.

---

## Required docs to keep updated
- `docs/ARCHITECTURE.md`
- `docs/RULES_CORE.md`
- `docs/RENDERER_PIXI.md`
- `docs/DATA_SCHEMA.md`
- `docs/TESTING.md`
- `docs/ROADMAP.md`
