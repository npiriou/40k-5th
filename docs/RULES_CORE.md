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
- `resolveMoveDestination(state, unitId, requestedTo, options): { to, adjusted, legal, models? }`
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
- `pendingWoundAllocation: PendingWoundAllocation | null` (defender handoff while resolving shooting or assault casualties)
- `rngState: RngState` (or external RNG only; but must be reproducible)

### UnitState (unit-level v0)
- `id, ownerId, unitDefId`
- `name`
- `pos: { x, y }` in inches (world units)
- `facingRadians?: number` (used by vehicles; movement updates facing to movement vector)
- `radius: number` (for collision/selection)
- `woundsRemaining?: number` (for multi-wound units)
- `modelsRemaining: number` (unit-level casualty approximation)
- `models: ModelState[]` (M5.1: per-model positions + per-model remaining wounds for coherency and casualty allocation)
- `status: { hasMoved, hasRun, hasShot, firedRapidFire, shotTargetUnitId, hasCharged, hasFought, fallingBack, pinned, locked }`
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
- `AllocateWound { targetId, modelId }` (defender allocates one wound at a time using 5e round-robin passes)
- `SetUnitShootingMode { unitId, mode: "default" | "sidearm" }` (current use: Tactical Squad bolter/pistol choice)
- `DeclareCharge { chargerId, targetId }`
- `ResolveCharge { chargerId }`
- `ResolveMelee { attackerId }`
- `EndStep {}` / `EndPhase {}`
- Advance notes:
  - Declaring advance marks the unit as having acted in shooting (`hasShot = true`).
  - Units that advanced (`hasRun = true`) cannot declare charges in the same turn's assault phase.
- Movement destination notes:
  - normal move/advance destination legality rejects model-overlap, enemy <1" end gaps, and overlap with `blocking` terrain footprints.
  - `resolveMoveDestination` deterministically searches for the nearest legal endpoint within the allowed move distance and returns per-model resolved positions.
  - `MoveUnit` uses that per-model placement (non-rigid/"liquid" movement) so models may reposition independently while preserving coherency and per-model move limits.
- Rapid Fire notes:
  - `<=12"`: 2 shots.
  - `>12"` and `<=24"`: 1 shot only if model did not move.
  - Units that fired any rapid fire weapon this turn cannot declare charge in assault (walkers are exempt).
  - Walkers that fired may only charge the same target they shot.

Prefer fewer actions early; keep a clean phase machine.

Assault phase machine:
- Entering assault phase sets subphase to `charge`.
- `EndPhase` during `charge` does **not** advance to movement; it runs automated `defender_reaction` and then enters `fight`.
- During `fight`, active player chooses `ResolveMelee` order.
- Selecting a fight resolves the whole connected combat (all involved units fight by initiative in one sequence).
- Charge-style per-model movement order is deterministic: move the nearest model to the enemy first, then resolve remaining movers from furthest to nearest. This ordering is reused by `ResolveCharge`, automated `defender_reaction`, and pile-in movement.
- During per-model assault movement resolution, collision checks ignore same-unit models that are still pending later movement in the same ordered sequence.
- For automated `defender_reaction` and pile-in, models already in base contact with any engaged enemy stay put; every other model attempts to move up to 6" into base contact, otherwise as close as possible while legal.
- If an Independent Character is joined to a host unit, it translates with the host during assault-phase movement (`ResolveCharge`, automated `defender_reaction`, pile-in, consolidation, and fallback/flee movement).
- Fallback/flee moves reuse movement legality resolution (`resolveMoveDestination`), so fleeing units still avoid blocking terrain, model overlap, and the non-assault enemy 1" gap.
- Joined Independent Characters are normalized to their host for action execution (movement, advance, shooting, charge, melee, and related resolve actions), so selecting the joined IC behaves the same as selecting the host while still allowing explicit `LeaveIndependentCharacter` in movement.
- `DeclareCharge` normalizes a joined Independent Character target to its host unit, so selecting the joined IC charges the full joined group.
- Charge distance checks and charge declaration measurement use the nearest model in the target joined group (host + joined ICs).
- `DeclareCharge` additionally requires at least one charging model to have a legal path to base contact (within 6", without crossing `blocking` terrain or another unit's bases).
- Assault wound allocation can pause melee resolution; play resumes after `AllocateWound` completes pending allocations.
- Wound flow is the same in shooting and assault:
  - fully identical target pools skip allocation handoff (roll saves/casualties directly).
  - mixed target pools use defender allocation before saves.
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
- `WoundAllocationPending` (explicit defender handoff with reason + remaining count)
- `WoundAllocated` (one model assignment in the current round-robin allocation sequence)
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
   - twin-linked shooting rerolls failed to-hit rolls (`twinLinked` -> reroll misses once).
3. Resolve weapon templates (if present):
   - `flame`: template footprint auto-hits
   - `blast`: deterministic scatter + blast radius hits
4. Roll dice via injected RNG; record `DiceRolled`.
5. Produce outcomes events.
6. If wounds exist:
   - if target pool is fully identical in gaming terms, skip defender allocation handoff.
   - if target pool is mixed, create `pendingWoundAllocation` and pass control to defender.
7. For mixed pools, resolve `AllocateWound` actions until all wounds are assigned:
   - one wound to each model before any model receives a second wound.
   - repeat by passes until all wounds are allocated.
   - engine UX optimization: full mandatory passes are auto-assigned; player chooses only the remaining modulo wounds.
8. Resolve saves by identical model groups:
   - roll one save batch per identical group (same relevant profile/rules/wargear).
   - unique models are resolved individually.
9. Apply unsaved wounds and remove casualties:
   - mixed pools: each failed wound is applied to the exact model it was allocated to.
   - fully identical pools: remove whole models where possible and do not spread wounds to avoid casualties.
   - Instant Death follows the same path as above for the current pool type.
10. Recompute unit model lists/centers and record casualties for morale checks.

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
  - each hit rolls `D6 + Strength` against vehicle AV from the target facing arc (`front/side/rear`) derived from target orientation and attacker bearing.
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
- Walker-specific implemented rules:
  - walkers can fire heavy/rapid fire weapons after moving and can fire all mounted ranged weapons.
  - walker shooting declaration pivots facing toward declared target.
  - grenade/melta-bomb style melee attacks against walkers are limited to one attack and hit on 6+ unless the walker is stunned/immobilized.
  - stunned/immobilized walkers fight with -1 attack (minimum 1); shaken does not reduce walker melee output.
  - walkers that lose combat do not take combat morale tests.
  - pile-in/consolidation/sweeping-style post-combat movement is blocked for stunned/immobilized walkers.
- Current simplifications:
  - attacker weapon choice for `Weapon Destroyed` is deterministic first-remaining weapon.
  - a full volley uses one facing context derived from the nearest firing origin rather than per-hit/per-model arc checks.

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

