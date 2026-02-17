# Warhammer 40,000 5e: IC + Complex Wound Allocation (Implementation Notes)

This document defines the rules-core flow for:
- independent characters (ICs) joining units
- complex units (mixed profiles/wargear)
- multi-wound casualty handling

It is written as an implementation guide, not a rules quote.

---

## 1) Core Principle

Wound allocation is the same in every phase:
1. determine wounds inflicted
2. if target pool is mixed, allocate wounds to models
3. take saves by identical groups
4. remove casualties / record remaining wounds

The source (shooting vs assault) changes how wounds are generated, not how they are allocated and resolved.

---

## 2) Allocation Step (Round-Robin)

When a mixed unit suffers `N` wounds:
- the defending player allocates wounds to models
- every model must receive one wound before any model receives a second
- after all models have one, repeat for second wounds, third wounds, and so on

This is enforced as allocation "passes" in the engine.

Notes:
- any model in the target unit can be allocated a wound (not only in-range/in-LOS models)
- allocation records which model each wound token was assigned to
- for UI speed, full mandatory passes are auto-assigned and only the remaining modulo wounds require player clicks

---

## 3) Saving Throws (By Identical Groups)

After allocation (or directly for fully identical pools):
- models identical in gaming terms roll saves together in one batch
- each different/unique model is resolved separately

"Identical in gaming terms" means same relevant profile, rules, and equipment affecting wound/save resolution.

Engine rule:
- save batches are grouped by profile-equivalence key
- AP and wound properties are still tracked per wound token inside the batch

---

## 4) Multiple-Wound Models

For an identical multi-wound group:
- if the target pool is fully identical, skip allocation handoff and resolve unsaved wounds by removing whole models where possible
- do not spread wounds across multiple models to avoid removing casualties
- record any remainder wound(s) on one model

Example behavior:
- if one Nob is already wounded and the unit takes one more failed wound, that wounded Nob is removed first

---

## 5) Instant Death In Identical Multi-Wound Groups

Within each identical group:
1. roll saves as normal
2. for mixed pools, failed ID applies to the allocated model
3. for fully identical pools, resolve ID in the same grouped casualty-conversion path

---

## 6) Independent Characters

Shooting:
- joined ICs are part of the joined unit for wound allocation/resolution

Assault:
- attack generation/targeting can treat IC as its own combat target context where relevant
- wound allocation/resolution flow remains the same once a wound batch is defined

---

## 7) Rules-Core Mapping

State/action/event mapping:
- pending allocation handoff: `pendingWoundAllocation`
- defender input action: `AllocateWound`
- handoff event: `WoundAllocationPending`
- per-assignment event: `WoundAllocated`
- save summary: `SavesResolved`
- casualty summary: `CasualtiesApplied`, `ModelCasualtiesAllocated`

Determinism:
- all rolls come from injected seeded RNG
- same seed + same action sequence -> same allocation/saves/casualties

---

## 8) Current Simplifications

- Group identity is derived from model profile/rules/equipment fields available in state.
- Casualty conversion inside fully identical pools is deterministic in engine.
- `WoundAllocationPending.totalUnsavedWounds` is a legacy field name; it currently carries total pending allocated wounds before saves.
