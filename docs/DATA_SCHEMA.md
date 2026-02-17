# docs/DATA_SCHEMA.md

## Goals
- Store AoBR content as structured data.
- Validate at load time (zod).
- Avoid embedding copyrighted text; keep names optional/configurable.

---

## Catalog structure
- `units.json`
- `weapons.json`
- `special_rules.json`
- `scenario_aobr.json` (initial setup, deployment)

All data is loaded into a runtime `Catalog`:
- `unitsById`
- `weaponsById`
- `rulesById`

---

## Unit definition (v0)
Fields:
- `id: string`
- `displayName: string` (optional; can be user-supplied)
- `faction: "space_marines" | "orks"`
- `unitType: "infantry" | "bike" | "walker"`
- `defaultCount: number`
- `profile: { ws, bs, s, t, w, i, a, ld, sv }`
- `weapons: Array<{ weaponId: string; count: number }>`
- `specialRules: string[]` (rule ids)

For v0, keep it minimal; add:
- wargear options
- sergeant upgrades
- mixed saves
later.

---

## Weapon definition (v0)
Fields:
- `id: string`
- `displayName?: string`
- `range: number` (inches)
- `strength: number`
- `ap: number` (use 0 or 7 for “no AP” depending on your internal model)
- `type: { kind: "assault" | "rapid_fire" | "heavy" | "melee"; shots?: number }`
- `twinLinked?: boolean` (rules-core shortcut for rerolling failed to-hit rolls)
- `template?: { kind: "flame" | "blast"; radius: number; scatters?: boolean }`
- `tags: string[]` (e.g., `twin_linked`, `power_weapon`, `rending`)

---

## Special rule definition (v0)
Structured effects:
- `id: string`
- `displayName?: string`
- `effects: Effect[]`

Effect types (recommended minimal set):
- `ModifyHit { add?: number; reroll?: "misses" | "ones" }`
- `ModifyWound { add?: number; reroll?: ... }`
- `ModifySave { ignoreCover?: boolean; invuln?: number }`
- `ModifyCharge { extraDice?: number; dropLowest?: boolean }`
- `ModifyAttacks { add?: number; whenCharging?: boolean }`
- `ModifyInitiative { add?: number; whenCharging?: boolean }`

Each effect includes `when` conditions:
- `phase`, `isCharging`, `targetType`, `distanceLTE`, etc.

---

## Scenario file (AoBR)
Defines initial placement and objectives:
- board size (in inches)
- terrain features list
- initial units for each player:
  - `unitDefId`, `count`, `pos`, `radius`, initial status flags

Runtime note (M5.1):
- rules-core expands each deployed unit into `UnitState.models[]` with per-model positions for coherency/casualty workflows.

---

## Validation
Use zod schemas in `rules-data`:
- fail fast on missing ids
- verify references exist (unit -> weapon id)
- clamp numeric ranges (e.g., save 2..6)

