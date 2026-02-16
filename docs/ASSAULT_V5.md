# docs/ASSAULT_V5.md

## Purpose
This document summarizes **Warhammer 40,000 5th Edition (v5)** **Charge / Assault** mechanics in an implementer-friendly way for the AoBR-first simulator. It focuses on **the phase flow**, **movement constraints**, and **post-combat outcomes** (morale, sweeping advance, pile-in, consolidation).

It intentionally avoids quoting copyrighted rulebook text. Treat this as an engineering guide; verify edge cases against your own physical rulebook/FAQ set.

---

## High-level assault flow (v5 mental model)
In v5, the Assault phase is a **sequence** with several distinct sub-steps:

1) **Declare charges**
2) **Move chargers** (assault move)
   - Charges are **declared/moved one charging unit at a time** (active player chooses the order).
   - **No attacks are resolved during charge movement.** Charging only establishes contact/locking.
3) **Form combats (lock graph)**
   - After all assault moves, determine each **combatId** as the connected set of units that are mutually **locked** (including multiple chargers and/or multi-assaults).
4) **Defenders React** (defender “pulls in” unengaged models)
   - Applied **after all charges are moved**, and **once per combatId** (not after each individual charging unit).
5) **Resolve combats** (initiative order, casualties)
   - Resolve each combatId as a single melee resolution.
   - A unit/model attacks **at most once** per Assault phase; a defender does **not** “fight back again” because additional enemy units also charged.
6) **Combat resolution** (who won by how much)
7) **Morale check** for losers (modified by combat result)
8) **If loser fails**: fall back and potential **Sweeping Advance**
9) **Aftermath movement**:
   - **Consolidation** for winners if enemy is gone / falling back
   - **Pile In** if units remain locked

The “Defenders React” step and the post-combat decision tree (morale modifier, sweeping, consolidation, pile-in) are clearly summarized in a v5 combat flow chart. :contentReference[oaicite:0]{index=0}

---
## Multiple chargers and multiple combats (ordering and timing)
This section nails down the timing semantics needed for simulation.

### Key rule timing (engine requirements)
- **Charge movement is sequential per unit**: in step (2) above, the active player selects a charging unit, declares its charge target, and completes its assault move and contact positioning before selecting the next charging unit.
- **Melee is not interleaved with charge movement**: do **not** resolve any attacks/casualties until **after** all intended charging units have completed their assault moves and combats have been formed.
- **Defenders React happens once per combat**: execute the defender “react” move after all charges are moved and after `combatId` sets are known. Do **not** run a defender react between two separate charge moves into the same combat.
- **A unit fights at most once per Assault phase**: if a Tactical Squad is charged by both Boyz and Nobz, the Tactical Squad’s models attack once in the single resulting multiple combat; there is no second “fight back” when the second Ork unit completes its charge move.

### Example: Boyz + Nobz charge one Tactical Squad
Assault phase (single table-top phase; shown as engine steps):
1. `DeclareCharge(Boyz -> Tactical)`
2. `ResolveChargeMove(Boyz)` (establish contact/lock if successful)
3. `DeclareCharge(Nobz -> Tactical)`
4. `ResolveChargeMove(Nobz)` (establish contact/lock if successful)
5. `FormCombats()` => one `combatId` containing `{Boyz, Nobz, Tactical}`
6. `DefendersReact(combatId)` for that one combat
7. `ResolveMeleeRound(combatId)` (initiative steps; each model attacks once)
8. `CombatResolution / Morale / Sweeping / Aftermath` for that combat

### Engine implications
- The order you move chargers (Boyz first vs Nobz first) affects **geometry** (who reaches base contact / how many become engaged) but must not affect **timing** (no early casualties before other charges complete).
- Store charge declarations/moves as events; delay any casualty application until melee resolution.
- Represent multiple combats as connected components of the “locked with” relation after all charges are moved.

---

## Charging distance in v5
### Baseline charge distance
Common v5 play pattern is **fixed assault move distance** (historically “move 6 + assault 6”), and the “2D6 charge distance” change is identified as a later-edition change. :contentReference[oaicite:1]{index=1}

### Assaulting through difficult terrain / cover
When a charge involves difficult terrain / cover interactions, you should treat the assault move as constrained by a **terrain test** (rather than always being the baseline distance). Community references summarizing v5 terrain effects consistently describe the “difficult terrain test” approach rather than a universal random charge. :contentReference[oaicite:2]{index=2}

**Implementation note:** model the charge move as:
- `chargeMax = 6"` by default
- if `assaultThroughCover == true`, require a difficult terrain test to determine `chargeMax` (see “Assaulting through cover” below)

---

## Assaulting through cover (initiative penalty) and assault grenades
### Initiative penalty
In v5, charging through cover is associated with attackers striking at **Initiative 1** (i.e., “fight last” in most matchups). :contentReference[oaicite:3]{index=3}

### Assault grenades
Assault grenades (frag grenade equivalents) are commonly described as removing that Initiative penalty when charging into cover. :contentReference[oaicite:4]{index=4}

### FAQ nuance for mixed-model situations
A v5 FAQ compilation includes clarification indicating that *only models with a specific rule* (example context: Slow and Purposeful) are treated as counting as assaulting through difficult terrain for the initiative penalty unless they have assault grenades—i.e., not necessarily “the whole unit becomes I1 because one model is affected.” :contentReference[oaicite:5]{index=5}

**Implementation recommendation (AoBR scope):**
- Provide a hook: `effectiveInitiativeOnCharge(model, ctx)`
- Default: if `assaultThroughCover` then `I=1`
- If the model/unit has assault grenades, do not apply the I=1 override

Keep this as a hook so it can be refined when you implement per-model movement and mixed equipment.

---

## “Defenders React” step (important for engagement geometry)
After chargers move, v5 includes an explicit **Defenders React** step: defenders move models not yet in base contact **up to 6"** to try to reach base contact with an enemy. :contentReference[oaicite:6]{index=6}

In multiple combats, run this step **after all charge moves** and apply it **once per combatId** (not between separate charging units entering the same combat).

**Why this matters in a simulator:**
- It changes which models are “engaged” and thus eligible to attack.
- It changes the shape of the melee “blob” for pile-in and later turns.

**Implementation recommendation:**
- Add a distinct step in the phase machine: `Assault.DefendersReact`
- During this step, the defending player (or an auto-policy) moves only eligible models:
  - Models in assaulted units not yet in base contact
  - Up to 6" each
  - With the intent to reach base contact if possible
- Log this as events so the UI can show exactly what happened.

---

## Resolving the combat: initiative, result, morale, sweeping, consolidation, pile-in
### Combat resolution and morale modifier
A v5 flow summary includes:
- Loser takes a **morale check** with a **Leadership modifier equal to wounds lost by** (i.e., combat margin). :contentReference[oaicite:7]{index=7}

### Sweeping Advance (catching a fleeing unit)
The same flow summary shows a **D6 + Initiative** roll as the determination for sweeping outcomes. :contentReference[oaicite:8]{index=8}
A forum discussion specific to v5 also reinforces that the roll is about catching the enemy, not moving a special “sweeping distance.” :contentReference[oaicite:9]{index=9}

**Implementation recommendation:**
- If a unit fails the post-combat morale check and is eligible to be swept:
  - Both sides roll `D6 + Initiative` (with hooks for exceptions)
  - If the winner equals/exceeds the loser, the loser is destroyed
  - Otherwise the loser falls back
- Keep “eligible to sweeping advance” as a capability flag (example: some units cannot sweep). :contentReference[oaicite:10]{index=10}

### Consolidation
The v5 combat flow summary indicates winners **consolidate up to D6"**, with a constraint: you may **not consolidate into base contact with a new enemy unit**. :contentReference[oaicite:11]{index=11}

### Pile In when still locked
If enemy units did not fall back and remain locked, the flow summary shows a **Pile In** step and includes “Defenders React” as part of the overall assault geometry maintenance. :contentReference[oaicite:12]{index=12}

**Implementation recommendation (AoBR scope):**
- Implement `ConsolidateMove(winner)` as:
  - roll D6 for distance (seeded RNG)
  - move toward nearest enemy but ensure final position is not in base contact with an unengaged enemy unit
- Implement `PileInLockedUnits(combat)` as:
  - move eligible non-engaged models toward nearest enemy to re-establish contact (exact details can be refined later)

---

## Suggested state machine (rules-core)
Represent assault as a strict sub-state machine to avoid illegal transitions.

### Steps
**Charge sub-loop (no attacks here):**
- `Assault.SelectNextCharge()` (active player chooses charging unit order)
- `Assault.DeclareCharge(chargerId, targetId)`
- `Assault.ResolveChargeMove(chargerId)` (movement + contact/lock updates only)
- Repeat the above until `Assault.NoMoreCharges`

**Combat setup and reaction:**
- `Assault.FormCombats()` (build `combatId` connected components from the lock graph)
- `Assault.DefendersReact(combatId)` (run once for each `combatId`) :contentReference[oaicite:13]{index=13}

**Melee resolution and outcomes (per combatId):**
- `Assault.ResolveMeleeRound(combatId)` (initiative order; each model attacks once)
- `Assault.CombatResolution(combatId)` :contentReference[oaicite:14]{index=14}
- `Assault.MoraleAfterCombat(loserId)` :contentReference[oaicite:15]{index=15}
- `Assault.SweepingAdvanceIfAny(combatId)` :contentReference[oaicite:16]{index=16}
- `Assault.ConsolidationIfAny(winnerId)` :contentReference[oaicite:17]{index=17}
- `Assault.PileInIfLocked(combatId)` :contentReference[oaicite:18]{index=18}

### Key hooks to keep flexible
- `modifyChargeMaxDistance(unit, ctx)`
- `assaultThroughCover(unit, path, board) -> boolean`
- `effectiveInitiativeOnCharge(model, ctx)` :contentReference[oaicite:19]{index=19}
- `canSweepingAdvance(unit) -> boolean` :contentReference[oaicite:20]{index=20}
- `modifySweepingAdvanceRoll(unit, ctx)` (future)
- `modifyConsolidationDistance(unit, ctx)` :contentReference[oaicite:21]{index=21}

---

## Minimal AoBR-first implementation (recommended)
To get a playable assault quickly without per-model geometry:

1) **Unit-level engagement**: treat engagement as “within contact range” between unit circles.
2) Resolve charges as “move charger center toward target center up to max distance; if within contact threshold => success.”
3) Implement Defenders React at unit-level as a “snap closer” (optional early), but keep the step and event structure.
4) Resolve melee as “a pool of attacks” (unit-level) with initiative order approximated by unit initiative (refine later).

This keeps core determinism + event log intact while leaving the door open to per-model fidelity later.

---

## References used (secondary summaries)
- Unofficial v5 combat chart including Defenders React, morale modifier, sweeping (D6+I), consolidation (D6), and key constraints. :contentReference[oaicite:22]{index=22}
- Edition comparison noting 6th introduced 2D6 charge distance (implying v5 was not universal 2D6). :contentReference[oaicite:23]{index=23}
- v5 community discussions referencing fixed 6" assault + initiative penalty through cover unless grenades. :contentReference[oaicite:24]{index=24}
- Terrain/sequence quick references discussing difficult terrain effects and turn sequence. :contentReference[oaicite:25]{index=25}
- FAQ compilation snippet referencing initiative 1 through difficult terrain and assault grenades interaction for specific model rules. :contentReference[oaicite:26]{index=26}

> These are not primary rulebook text. Use them to guide implementation structure, then verify exact edge cases with your v5 books/FAQs.
