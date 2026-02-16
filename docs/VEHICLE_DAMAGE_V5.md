# Warhammer 40,000 5th Edition — Vehicle Damage (Shooting + Close Combat + Walkers)

This is a rules-spec style summary intended for implementation. It focuses on how vehicles take damage in 5th edition, with emphasis on close combat and walkers.

---

## 1) Definitions / Data Model

### 1.1 Vehicle armour values (AV)
A vehicle has:
- `AV_front`, `AV_side`, `AV_rear` (typically 10–14).
- `open_topped: bool`
- `weapons: list[Weapon]` (includes “upgrades that function as weapons” such as pintle storm bolters, hunter-killer missiles, etc.).
- `state` flags:
  - `destroyed: bool` with `destroyed_mode ∈ {wrecked, explodes}`
  - `immobilised: bool`
  - `shaken_until_turn: int?` (or “until end of next player turn” tracking)
  - `stunned_until_turn: int?`

### 1.2 Attack resolution outcomes
An attack against a vehicle typically produces:
- `no_effect`
- `glancing_hit`
- `penetrating_hit`

Each **glancing or penetrating hit** that remains after any cover save causes **one** roll on the **Vehicle Damage Table** (with modifiers).

---

## 2) Shooting a Vehicle: Core Damage Procedure

### 2.1 Determine the target facing (for AV)
For a shooting hit, resolve armour penetration against the AV of the facing hit (front/side/rear), per normal 5th-ed vehicle facing rules.

### 2.2 Roll armour penetration
For each hit:
1. Roll `D6 + weapon_strength`.
2. Compare to the relevant AV:
   - If `total < AV`: **no effect**
   - If `total == AV`: **glancing hit**
   - If `total > AV`: **penetrating hit**

Special cases:
- **Ordnance**: roll `2D6` and use the **highest die**, then add Strength (still compare to AV).
- **Blast/Template vs vehicles**: special placement/strength rules exist (include if you are implementing blasts/templates).

### 2.3 Cover saves (“obscured”)
If the vehicle is **obscured** and suffers a glancing or penetrating hit, it may take a **cover save** against that hit. If the save is passed, the hit is discarded and **no** damage table roll is made.

---

## 3) Vehicle Damage Table (D6) and Modifiers

### 3.1 When to roll
After resolving armour penetration (and any cover saves), roll **1D6 per remaining glancing/penetrating hit**, apply modifiers, and resolve the result.

### 3.2 Modifiers (cumulative)
Apply all that apply:
- `glancing_hit`: `-2`
- weapon with `AP-`: `-1`
- weapon with `AP1`: `+1`
- target is `open_topped`: `+1`
- (Other special rules may add further modifiers.)

### 3.3 Results
Using the final modified value (clamp only if your implementation needs it; tabletop typically just treats <1 as 1 and >6 as 6):

| D6 | Result |
|---:|---|
| 1 | **Crew Shaken** — may not shoot until end of its next player turn |
| 2 | **Crew Stunned** — may not move or shoot until end of its next player turn |
| 3 | **Weapon Destroyed** |
| 4 | **Immobilised** |
| 5 | **Destroyed: Wrecked** |
| 6 | **Destroyed: Explodes!** |

Notes:
- **Shaken/Stunned are not cumulative**. Multiple results do not extend the duration beyond the “next player turn”.

### 3.4 Weapon Destroyed selection + cascading
When “Weapon Destroyed” is inflicted:
- The **attacker chooses** which vehicle weapon is destroyed.
- If the vehicle has **no weapons left**, treat “Weapon Destroyed” as **Immobilised** instead.

When “Immobilised” is inflicted:
- Set `immobilised = true`.
- If the vehicle is **already immobilised**, further Immobilised results instead count as **Weapon Destroyed**.
- If the vehicle has **no weapons left** and is **already immobilised**, any further “Damaged” result (Weapon Destroyed or Immobilised) becomes **Destroyed: Wrecked**.

---

## 4) Assaulting a Non-Walker Vehicle (Close Combat)

### 4.1 When a unit can attack a vehicle in assault
- A unit may assault a vehicle in the Assault phase.
- Resolve engagement for who can strike as in normal assaults (“engaged” models can attack).

### 4.2 Roll to hit (non-walker vehicles)
Vehicles (non-walkers) have no WS for this purpose; the roll needed depends on how far the vehicle moved in its **previous Movement phase**:

| Target’s previous movement | To-hit needed |
|---|---|
| Stationary **or** currently immobilised | **Automatic hit** |
| Moved at combat speed (≤ 6") | **4+** |
| Moved at cruising speed (> 6" to 12") | **6+** |
| Fast vehicle moved flat out (> 12") | **6+** (treated like cruising speed for this purpose) |

Important implementation notes:
- Use **actual distance covered from original position**; moving in circles/back-and-forth does not make it “harder to hit”.
- If the vehicle becomes **immobilised during the ongoing assault before a given Initiative step is resolved**, attacks at that Initiative step (and later) **hit automatically**.

### 4.3 Armour penetration in close combat (non-walker vehicles)
For each hit scored in close combat:
- Roll armour penetration like shooting: `D6 + attacker_strength` **unless** using a special rule/weapon (see grenades below).
- In close combat against non-walker vehicles, **all hits are resolved against the vehicle’s rear AV**.

### 4.4 Damage table
Each successful glancing/penetrating hit that remains after any saves causes **one** roll on the Vehicle Damage Table with the normal modifiers.

---

## 5) Grenades and Melta Bombs vs Vehicles

### 5.1 “One attack” constraint
When using grenades/melta bombs against vehicles:
- Each model using them makes **exactly one** attack (ignores its Attacks characteristic and bonus attacks).

### 5.2 Armour penetration values for common vehicle grenades
When a model uses one of these against a vehicle, use the penetration rule below instead of `D6 + Strength`:

- **Defensive and assault grenades**: `4 + D6`
- **Krak grenades**: `6 + D6`
- **Melta bombs**: `8 + 2D6`

Apply the result vs the target AV exactly like normal armour penetration (glancing on equals, penetrating on greater).

---

## 6) Walkers: How They Take Damage (Especially in Close Combat)

Walkers are vehicles with extra close-combat characteristics and special assault interaction.

### 6.1 Walkers in close combat: general
- Walkers fight in close combat like infantry models (they have WS/S/I/A), and can be **locked in combat**.
- Hits scored against them are resolved with **vehicle** armour penetration + the Vehicle Damage Table.

### 6.2 Which armour facing to use in close combat vs walkers
When rolling armour penetration against a walker in close combat:
- Always resolve penetration against the walker’s **front AV**.

### 6.3 Grenades/melta bombs vs walkers (to-hit rules)
A model using grenades/melta bombs against a walker:
- Normally **only hits on a 6** (per attacking model, per grenade attack).
- If the walker is **already stunned or immobilised at the start of the Assault phase**, attackers roll to hit using the **normal WS vs WS** comparison instead.
- Reminder: models using grenades against vehicles only make **one** attack.

### 6.4 Damage results and combat resolution vs walkers
- **Each roll made on the Vehicle Damage Table against a walker counts as 1 “wound”** for determining who won the combat.
- **Defeated walkers do not take Morale checks** and are **not affected by No Retreat!**

### 6.5 Damage-result effects on walker combat output
- `shaken` does **not** affect how a walker fights in close combat.
- If a walker is **stunned and/or immobilised**, it fights with **one fewer Attack** than usual (minimum 1).
  - This reduction does **not** stack further with multiple stunned/immobilised results.

### 6.6 Walker assault movement after combat
- Walkers make sweeping advances, pile-in moves and consolidations **unless** they are stunned or immobilised.

### 6.7 Dreadnought Close Combat Weapon (DCCW)
If a walker has a Dreadnought close combat weapon:
- It is a **power weapon**.
- It **doubles the walker’s Strength in close combat**, up to a maximum of **10**.
- If a `Weapon Destroyed` result removes the DCCW, the walker loses the DCCW bonuses (and any weapon built into the same arm).
- If a walker has **two or more** close combat weapons, it gains **+1 Attack for each additional** close combat weapon beyond the first; losing one reduces these bonus attacks accordingly.

---

## 7) Multi-Unit / Multi-Type Combats Involving Vehicles (Important Edge Cases)

### 7.1 Explodes! wounds counting toward combat result
If a vehicle is destroyed by a **Destroyed: Explodes!** result in a multiple combat, the wounds caused by the explosion **do count** toward combat resolution totals (unsaved wounds inflicted on enemy count for you; unsaved wounds inflicted on friendly count for your opponent).

### 7.2 Speed determination edge case (Scout move)
A Scout move can count as the “preceding Movement phase” when determining:
- cover saves from shooting (e.g., turbo-boost),
- and the **to-hit roll in combat against vehicles**.

---

## 8) Implementation Checklist (Suggested Functions)

- `vehicle_facing_for_shooting(attacker, vehicle) -> Facing`
- `vehicle_is_obscured(attacker_unit, vehicle) -> bool` (50% facing rule)
- `vehicle_assault_to_hit_needed(vehicle) -> {AUTO, 4PLUS, 6PLUS}` (based on previous movement; AUTO if immobilised)
- `cc_penetration_value(attacker_model, attack_mode, target_vehicle) -> int`
  - `attack_mode ∈ {normal_melee, grenade_assault, melta_bomb, monstrous_creature, ...}`
- `apply_vehicle_damage_result(vehicle, result, attacker_choice_context) -> vehicle_state_delta`
  - must implement the weapon/immobilised cascading rules precisely.
