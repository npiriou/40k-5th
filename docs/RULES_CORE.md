# docs/RULES_CORE.md

## Goals
- Faithful simulation for AoBR scope.
- Deterministic and testable.
- Extensible via hooks/modifiers without hardcoding unit names.

---

## Core API (public)
- `createInitialState(scenario, catalog, seed): GameState`
- `enumerateLegalActions(state): Action[]` (optional early; can start with `isActionLegal`)
- `isActionLegal(state, action): { ok: boolean; reason?: string }`
- `applyAction(state, action, rng): { nextState: GameState; events: Event[] }`
- `hashState(state): string`

---

## State model (minimum)
### GameState
- `turnNumber: number`
- `activePlayerId: PlayerId`
- `phase: Phase`
- `assaultSubphase: "charge" | "defender_reaction" | "fight" | null`
- `step: Step`
- `units: Record<UnitId, UnitState>`
- `board: BoardState`
- `rngState: RngState` (or external RNG only; but must be reproducible)

### UnitState (unit-level v0)
- `id, ownerId, unitDefId`
- `name`
- `pos: { x, y }` in inches (world units)
- `radius: number` (for collision/selection)
- `woundsRemaining?: number` (for multi-wound units)
- `modelsRemaining: number` (unit-level casualty approximation)
- `models: ModelState[]` (M5.1: per-model positions + per-model remaining wounds for coherency and casualty allocation)
- `status: { hasMoved, hasRun, hasShot, firedRapidFire, hasCharged, hasFought, fallingBack, pinned, locked }`
- `engagedWith?: UnitId[]` (later for combats)

### BoardState
- `features: TerrainFeature[]`
- Terrain is axis-aligned rectangles in v0:
  - `kind: "cover" | "blocking" | "difficult"`
  - `rect: { x, y, w, h }`
  - `coverValue?: 4 | 5 | 6`

---

## Actions (v0 set)
- `SelectUnit { unitId }` (UI convenience; may not affect core)
- `MoveUnit { unitId, to }`
- `DeclareAdvance { unitId }` (shooting phase only; rolls `1d6` and commits to advance)
- `ResolveAdvance { unitId, to }` (must be resolved immediately; move up to rolled distance)
- `DeclareShooting { attackerId, targetId, weaponGroupId? }`
- `ResolveShooting { attackerId }`
- `SetUnitShootingMode { unitId, mode: "default" | "sidearm" }` (current use: Tactical Squad bolter/pistol choice)
- `DeclareCharge { chargerId, targetId }`
- `ResolveCharge { chargerId }`
- `ResolveMelee { attackerId }`
- `EndStep {}` / `EndPhase {}`
- Advance notes:
  - Declaring advance marks the unit as having acted in shooting (`hasShot = true`).
  - Units that advanced (`hasRun = true`) cannot declare charges in the same turn's assault phase.
- Rapid Fire notes:
  - `<=12"`: 2 shots.
  - `>12"` and `<=24"`: 1 shot only if model did not move.
  - Units that fired any rapid fire weapon this turn cannot declare charge in assault.

Prefer fewer actions early; keep a clean phase machine.

Assault phase machine:
- Entering assault phase sets subphase to `charge`.
- `EndPhase` during `charge` does **not** advance to movement; it runs automated `defender_reaction` and then enters `fight`.
- During `fight`, active player chooses `ResolveMelee` order.
- `EndPhase` from `fight` is legal only after all active-player eligible fights are resolved.
---

## Events (examples)
- `PhaseChanged`
- `AssaultSubphaseChanged`
- `UnitMoved`
- `DistanceMeasured`
- `DiceRolled`
- `ShootingDeclared`
- `TemplateResolved` (flame/blast placement, scatter, template hits)
- `ToHitResolved`
- `ToWoundResolved`
- `SavesResolved`
- `CasualtiesApplied`
- `MoraleTested`
- `FallbackMoved`
- `ChargeDeclared`, `ChargeResolved`
- `MeleeInitiativeStepResolved` (per-initiative melee detail)
- `MeleeRoundResolved`
- `ModelCasualtiesAllocated`
- `CoherencyChecked`

Events must contain enough data to render an audit trail:
- inputs (thresholds, modifiers)
- dice results
- outcomes

---

## Shooting resolution pipeline (recommended structure)
1. Build `ShootingContext` (attacker, target, weapon profile(s), distance, LoS, cover).
2. Apply modifiers:
   - target validity, range changes, hit threshold, wound threshold, save type/threshold, reroll policies.
3. Resolve weapon templates (if present):
   - `flame`: template footprint auto-hits
   - `blast`: deterministic scatter + blast radius hits
4. Roll dice via injected RNG; record `DiceRolled`.
5. Produce outcomes events.
6. Apply casualties at unit-level:
   - reduce `modelsRemaining`, clamp at 0
   - unsaved wounds from attacks with `Strength >= 2 * Toughness` apply Instant Death (remove the allocated model regardless of remaining wounds)
7. Record casualties for phase-end morale evaluation.

---

## Morale triggers (implemented)
- 25% casualties in one phase:
  - tracked from phase start (`phaseStartModelsRemaining`) and evaluated on `EndPhase`
  - applies to non-assault phases
  - close-combat losses are excluded
- Losing close combat:
  - resolved immediately after `CombatResolved` in assault
  - loser tests with `Leadership - combat margin` (minimum 2)
- Tank shock:
  - deferred for now (no tanks in current playable scope)

---

## Vehicle damage (implemented subset)
- Units with `vehicleArmor` + `vehicleState` resolve damage through AV penetration and the 5e damage table.
- Shooting vs vehicles:
  - to-hit remains ballistic.
  - each hit rolls `D6 + Strength` against vehicle AV (currently front facing in core until orientation/facing is modeled).
  - glancing/penetrating hits can be negated by cover save.
  - each unsaved glancing/penetrating hit rolls on vehicle damage table with modifiers:
    - glancing `-2`
    - AP1 `+1`
    - open-topped `+1`
- Damage results implemented:
  - `shaken`, `stunned`, `weapon_destroyed`, `immobilized`, `wrecked`, `explodes`.
  - weapon/immobilized cascading is implemented (no weapons -> immobilized; repeated immobilized -> weapon destroyed; repeated damaged while immobile and weaponless -> wrecked).
- Melee vs vehicles:
  - against walkers: to-hit uses WS table and penetration uses front AV.
  - against non-walkers: attacks auto-hit if immobilized or did not move in previous movement phase; otherwise 4+.
  - non-walker melee penetration uses rear AV.
- Current simplifications:
  - attacker weapon choice for `Weapon Destroyed` is deterministic first-remaining weapon.
  - shooting facing currently resolves to front AV until per-vehicle orientation is tracked.

---

## Hook/modifier framework (minimal, extensible)
### Modifier concept
A modifier is a pure function:
- `modify(ctx) -> ctx` OR returns a patch to thresholds/policies.

Keep it structured:
- `HitPolicy { threshold: number; reroll: "none" | "misses" | "ones" }`
- `WoundPolicy { threshold: number; reroll: ... }`
- `SavePolicy { type: "armor" | "cover" | "invuln"; threshold: number; reroll: ... }`

### Hook points (keep stable)
- `beforeMove`, `modifyMaxMoveDistance`, `afterMove`
- `beforeToHit`, `modifyToHit`, `afterToHit`
- `beforeToWound`, `modifyToWound`, `afterToWound`
- `beforeSaves`, `modifySave`, `afterSaves`
- `beforeMoraleTest`, `modifyLeadership`, `afterMoraleTest`
- `beforeCharge`, `modifyChargeDistance`, `afterCharge`
- `modifyAttacks`, `modifyInitiative`

Implement only what’s needed for AoBR initially.

---

## Deterministic RNG
Use a small, well-known PRNG with stable output across platforms:
- e.g., `xorshift32` or `mulberry32` (documented, unit-tested)

Expose:
- `nextU32()`, `rollD6(n)`, `roll2D6()`, etc.
Always record dice in events.

---

## State hashing
Define canonical ordering:
- sort unit ids
- stable serialize numbers (fixed decimals if needed)
Then hash (e.g., SHA-256) for tests.

---

## “Unit-level first” and migration plan
Start without per-model positions.
Later, migrate to:
- `ModelState` per miniature
- coherency graph
- casualty allocation fidelity

Keep your state versioned:
- `stateVersion: 1`
so migrations are possible.

