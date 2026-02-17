# docs/TESTING.md

## Goals
- Catch rule regressions early.
- Guarantee determinism.
- Provide confidence to expand complexity.

---

## Test layers
### 1) Unit tests (vitest) - rules-core
- Action legality
- Phase machine transitions
- Shooting probability sanity checks
- Advance roll + immediate move path (`DeclareAdvance` -> `ResolveAdvance`)
- Template/blast resolution sanity checks (including deterministic scatter)
- Pending defender wound-allocation handoff (`ResolveShooting`/`ResolveMelee` -> `AllocateWound`) with round-robin legality
- Auto-assignment of full mandatory wound-allocation passes (player chooses only modulo remainder)
- Save batching by identical groups:
  - mixed pools: failed wounds stay bound to allocated model IDs
  - fully identical pools: no allocation handoff and grouped multi-wound casualty conversion
- Morale outcomes on known dice
- End-phase morale trigger after aggregated 25% casualties in a non-assault phase
- Close-combat morale modifier (`Leadership - combat margin`)
- Joined Independent Character escort behavior in assault movement (`ResolveCharge`, defender reaction, pile-in, consolidation, and fallback)
- Assault movement lock behavior: models already in base contact with any engaged enemy remain stationary during defender reaction and pile-in
- Joined Independent Character action aliasing to host across randomized interactions (move, advance, shooting, charge, and resolve paths)
- Joined Independent Character advance resolution keeps host + IC movement/status in sync (`ResolveAdvance`)
- Joined Independent Character morale/regroup handling resolves as one unit (single regroup resolution, shared fallback state)
- Morale leadership for joined groups uses highest available Leadership (host or joined IC)
- Move destination snapping helper (`resolveMoveDestination`) with blocked-space adjustment and deterministic output checks
- Movement auto-adjust behavior when requested endpoints are crowded: actions resolve to nearest legal per-model layout rather than hard rejecting
- Charge legality/measurement uses nearest model from target joined group (host + joined IC)
- Walker/vehicle rules: heavy/rapid fire after movement, multi-weapon walker shooting, shooting pivot, same-target assault lock after shooting, grenade-vs-walker hit constraints, walker melee attack penalties, and walker combat-morale exemptions
- Determinism replay tests

### 1b) Unit tests (vitest) - ai
- chosen action must be legal for current state
- pending action resolution precedence (resolve before redeclare)
- defender handoff behavior (AI can allocate wounds even when not the active turn player)
- deterministic selection for identical states
- fallback to `EndPhase` when no productive legal action exists

### 2) Property-ish tests (optional)
- Run N random action sequences with fixed seed and assert:
  - `hashState` stable on replay
  - no NaNs / invalid states
  - units never get negative modelsRemaining

### 3) E2E tests (playwright) - web app
- Load game page
- Start `AI vs AI` mode and verify turns advance without player input
- Select unit
- Move unit and confirm position changes
- Execute a simple shooting and see events appear

---

## Determinism test pattern
- Create initial state with seed S.
- Apply action list A1..An, recording events.
- Recreate initial state with same seed S.
- Apply same action list.
- Assert:
  - `hashState(stateN)` matches
  - stable serialization of events matches

---

## Statistical sanity tests (shooting)
For a single weapon profile vs a target profile:
- simulate e.g., 50k volleys with fixed seed stream
- compute average unsaved wounds
- compare to expected range (tolerance window), not exact

This helps catch threshold mistakes.

---

## State integrity assertions
Add internal invariants (dev-only):
- unit positions finite
- `modelsRemaining >= 0`
- phase/step valid
- activePlayer valid
Run invariants at end of `applyAction` in development builds.
