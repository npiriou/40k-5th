# Warhammer 40,000 5th Edition — Independent Characters and Wound Allocation (Implementation Spec)

This document summarizes **Independent Character (IC)** behavior and **wound allocation/removal** rules in **5th edition**, with emphasis on:
- ICs joining/leaving units and how that affects targeting
- “complex units” (mixed equipment/profiles) and the 5th-ed wound allocation loop
- multi-wound models and “Nob-style” mixed-model allocation patterns
- close combat allocation and the special handling of ICs in melee

---

## 1) Independent Characters (ICs): Core Rules

### 1.1 Baseline
- An IC is normally a **unit containing a single model**.
- An IC may **join** a friendly unit and then functions as part of that unit for most purposes.

### 1.2 Joining a unit (timing + constraints)
**Join action timing**
- Joining occurs at the **end of the IC’s Movement phase**:
  - If the IC ends movement **within 2\" coherency distance** of a friendly unit, it may join it.
  - If within 2\" of multiple units, the controlling player must **declare which unit** it joins.

**Movement constraints**
- After an IC joins a unit, the combined unit **cannot move further** in that Movement phase.

**Cannot join / cannot leave conditions**
- IC cannot join or leave if the IC or the target unit:
  - is **locked in combat**
  - is **falling back**
- Cannot join most **vehicle squadrons** and cannot join many single-model units (codex/BRB restrictions may apply).

### 1.3 Leaving a unit
- IC leaves by moving **out of coherency** during its Movement phase.
- Same constraints: cannot leave while locked or falling back.

### 1.4 Effects on shooting target selection
- If an IC has joined a unit, it **cannot be selected as a separate shooting target**.
- It is treated as a **member of the unit** for the purposes of:
  - being hit/wounded
  - wound allocation
  - casualty removal

### 1.5 Effects in close combat (important 5th-ed nuance)
In assault resolution:
- The IC **charges and moves** as part of the unit.
- During **attack allocation/resolution**, the IC is treated as a **separate single-model unit** (while still in the same combat).

Implications for implementation:
- Enemy models that are **engaged** with the IC can allocate attacks to the IC “unit”.
- Enemy models may split attacks between:
  - the IC “unit”
  - the parent/bodyguard unit
  if they are engaged with both (subject to the normal multiple-combat attack-allocation constraints).

After attacks are resolved:
- For **combat result**, the IC is counted together with its joined unit again.

### 1.6 Retinues / “cannot leave” bodyguards
Some codex retinues:
- Prevent leaving while any retinue models remain.
- Often convert the character to an **upgrade character** until the retinue is destroyed, then the model becomes an IC thereafter.

Modeling note:
- Distinguish `is_independent_character` from `is_upgrade_character` and allow runtime transitions if you implement retinue rules.

---

## 2) Wound Allocation (5th Edition): High-Level Pipeline

Wound resolution against a target unit, from **one source** (a single enemy unit shooting; or close combat attacks at a specific Initiative step), follows:

1. **Determine number of wounds** caused and their properties (AP, Instant Death, etc.).
2. **Allocate wounds to models** (round-robin across models).
3. **Take saves** (by groups of identical models, with special handling for unique models).
4. **Remove casualties / record wound markers** (multi-wound models and Instant Death rules).

Implementation should treat each “wound batch” separately:
- Shooting: batch per **enemy firing unit**.
- Close combat: batch per **enemy unit at a given Initiative step** (common engine approach), or per “attack pool” you define, but must preserve 5th-ed allocation semantics.

---

## 3) Wound Allocation Step (the 5th-ed “round-robin” constraint)

### 3.1 Allocation constraint
When allocating `N` wounds to a unit with `M` models:
- You must allocate **one wound to each model** (as evenly as possible) before any model is allocated a **second** wound.
- After each model has 1, you may allocate a second to each before any model gets a third, etc.

This is best represented as **passes**:
- Pass 1: each model can receive at most 1 allocated wound
- Pass 2: each model can receive at most 1 additional allocated wound
- …

### 3.2 Controlling player choice
Within that constraint:
- The **controlling player chooses** which eligible model receives each wound.

### 3.3 Allocation is to models, not just “types”
Allocation is done at the **model level** even if models are “identical”.
Later steps (saves and casualty removal) may group identical models, but allocation is still per-model.

### 3.4 “Out of range / out of LoS” nuance (5th ed)
Once a unit is a legal target and suffers wounds, allocation is generally made across models in the unit, not restricted to only models in range/LoS (5th-ed behavior differs from later editions).

---

## 4) Identical vs Different Models (“Complex Units”)

### 4.1 “Identical in gaming terms” key
Models are identical for wound-resolution grouping only if they share all game-relevant properties, typically:
- same statline/profile (including wounds if relevant)
- same armour/invulnerable saves
- same special rules that affect saves/wound resolution
- same wargear/weapons that change any of the above

Define a stable key, e.g.:
- `identity_key = (profile_key, save_key, rules_key, wargear_key)`

### 4.2 Save rolling by groups
After allocation:
- For a group of identical models, you may roll saves “as a pool” for that group *as long as the result is applied legally*.
- For a model that is unique (group size 1), it effectively rolls separately and unsaved wounds apply to that specific model.

### 4.3 Why this matters (Nob / mixed loadouts)
If a unit has many models each with distinct wargear (“all unique”):
- Each model becomes its own group of size 1.
- Allocation forces wounds to be spread across models.
- Each model then saves separately, often increasing survivability versus uniform units.

---

## 5) Removing Casualties and Assigning Wound Markers

### 5.1 Single-wound models
For a model with `wounds_max == 1`:
- Any unsaved wound removes that model as a casualty.

### 5.2 Multi-wound models (identical group)
For a bucket of identical multi-wound models:
- After saves, convert unsaved wounds into casualties **by removing whole models where possible**.
- Do **not** distribute partial wounds across multiple models to avoid removing models.
- Any remainder unsaved wounds become a **wound marker** on a single surviving model in that bucket.

Practical implementation:
- Let `W = total_unsaved_wounds_in_bucket`, `HP = wounds_max`.
- `models_removed = floor(W / HP)`
- `remainder = W % HP`
- Remove `models_removed` models from the bucket.
- If `remainder > 0` and bucket not empty: assign `remainder` to one remaining model.

### 5.3 Instant Death interactions
If some allocated wounds cause **Instant Death**:
- Each unsaved ID wound removes **one model** outright (regardless of remaining wounds).
- In an identical bucket, remove **unwounded models first if possible**.
- Then resolve remaining (non-ID) wounds as normal.

Implementation note:
- Track `unsaved_id_wounds` separately from `unsaved_normal_wounds` within a bucket.
- Apply ID removals first, then apply normal wound-to-casualty conversion.

### 5.4 Mixed multi-wound models (unique individuals)
If multi-wound models are not identical (e.g., different wargear):
- Treat each as its own bucket (size 1).
- Allocate wounds per the round-robin rule, then apply saves and wound markers directly to that specific model.

---

## 6) Close Combat Wound Allocation (same engine, different source semantics)

### 6.1 Same allocation/removal rules
In 5th ed, wounds inflicted in close combat are allocated using the same core method as shooting.

### 6.2 Source granularity in melee
For implementation, the important differences are:
- Wounds are generated by attacker models striking at each **Initiative step**.
- You should allocate wounds in separate batches for each attacker unit / I-step pool you maintain, because different pools may have different AP, special rules, and can be affected by who is alive at that step.

### 6.3 Engaged vs not engaged
Engagement controls **who may attack**, but allocated wounds can remove models that are not currently engaged (common 5th-ed nuance).

---

## 7) ICs + Wound Allocation: Exact Interaction

### 7.1 Shooting
If an IC is joined to a unit during shooting:
- Treat the IC model as part of the target unit’s model list for allocation.
- The IC will usually be a unique bucket (`size = 1`) and thus resolves saves and casualties on itself.

### 7.2 Close combat
During melee attack allocation/resolution:
- Treat the IC as a **separate target unit** (“unit of 1”) for selecting where enemy attacks go, if the IC is engaged.
- Once you have determined wounds inflicted **into the IC unit**, resolve allocation on that “unit” (trivial; only one model).
- Wounds inflicted into the bodyguard unit are resolved by allocation across that unit’s models.
- After attacks are complete, combine for purposes of combat result/morale as normal for joined ICs.

---

## 8) Recommended Implementation Interfaces

### 8.1 Data structures
- `Model`:
  - `wounds_max: int`
  - `wounds_lost: int`
  - `identity_key: tuple` (defines “identical in gaming terms”)
  - `is_independent_character: bool`
  - `is_upgrade_character: bool`
- `Unit`:
  - `models: list[Model]`
  - `joined_ic_models: list[Model]` (optional convenience for shooting allocation)
- `WoundToken`:
  - `ap: int | None`
  - `ignores_armour: bool`
  - `is_instant_death: bool`
  - `save_modifiers: ...` (if you model special rules)
  - `source_key: (attacker_unit_id, phase_context, initiative_step, weapon_profile_id, ...)`

### 8.2 Core functions
- `allocate_wounds_round_robin(models: list[Model], wounds: list[WoundToken], chooser) -> dict[Model, list[WoundToken]]`
  - Enforce pass-based “one each before seconds” allocation.
- `resolve_saves_and_apply(allocation: dict[Model, list[WoundToken]]) -> casualty_delta`
  - Bucket by `identity_key` after allocation.
  - Apply ID removals first, then normal wound conversion for multi-wound models.
- `resolve_melee_attacks_with_ic_split(combat_state) -> wounds_to_unit_maps`
  - Treat IC as separate target unit for attack targeting if engaged; then feed into standard allocation.

---

## 9) Minimal Worked Examples (for tests)

### 9.1 Uniform unit (10 identical Marines) suffers 7 wounds
- Allocation pass 1: 7 different models each get 1 wound.
- One save pool for the identical group; remove 7 casualties if all unsaved.

### 9.2 “All-unique” Nob unit (5 Nobz with different wargear) suffers 5 wounds
- Allocation pass 1: each Nob must receive 1 wound.
- Each Nob is its own bucket; each rolls separately.
- Unsaved wounds mark/remove the specific Nob they were allocated to.

### 9.3 IC joined to unit in shooting (IC + 10 Marines) suffers 4 wounds
- Allocation pass 1: allocate 1 wound to 4 models (player may include IC).
- IC is its own bucket if unique; it takes its save(s) separately.

### 9.4 IC in melee: engaged enemies split attacks
- Enemy attackers engaged with both the IC and the parent unit can allocate some attacks to IC “unit” and some to parent unit.
- Resolve two wound batches: one applied to IC-only unit, one to parent unit.

---

## 10) Notes / TODO Hooks
- Precise definitions of “identical in gaming terms” can vary by codex interactions; implement as a configurable identity-key builder.
- Retinue/upgrade-character edge cases should be modeled where relevant.
- If you are implementing exact 5th-ed range/LoS casualty quirks, add explicit targeting/visibility rules; this doc focuses on allocation/removal once wounds exist.
