# docs/BLACK_REACH_UNITS_V5.md

## Source
All numeric data in this file is transcribed from the user-provided photos of the **Assault on Black Reach** quickstart pages (Space Marine Task Force / The Ork Warband).

This file contains **stats + equipment lists + weapon profiles** only (no long rules text).

---

## Conventions
- Profiles use the v5 columns shown in the booklet.
- Saves are written as `3+`, `6+`, etc.
- For Deffkoptas, Toughness is shown as `4(5)` in the booklet; store this as:
  - `t_base = 4`
  - `t_effective = 5` (commonly used vs shooting for bike-type rules)

---

## Space Marines (AoBR)

### Unit: Space Marine Captain
**ID:** `sm_captain_aobr`  
**Models:** 1  
**Profile (WS BS S T W I A Ld Sv):**
- 5  5  4  4  3  5  3  9  3+

**Equipment (as listed):**
- Power armour
- Boltgun
- Power sword
- Frag and Krak grenades

**Special rule (as listed):**
- Independent character

---

### Unit: Tactical Squad
**ID:** `sm_tactical_squad_aobr`  
**Models:** 10

#### Vet. Sergeant (1 model)
**Profile (WS BS S T W I A Ld Sv):**
- 4  4  4  4  1  4  2  9  3+

#### Space Marine (9 models)
**Profile (WS BS S T W I A Ld Sv):**
- 4  4  4  4  1  4  1  8  3+

**Equipment (as listed):**
- Power armour
- Bolt pistol
- Frag and Krak grenades
- Six models have boltguns
- The Sergeant has a close combat weapon
- One model has a flamer
- One model has a missile launcher

---

### Unit: Terminator Squad
**ID:** `sm_terminator_squad_aobr`  
**Models:** 5

**Profile (WS BS S T W I A Ld Sv):**
- 4  4  4  4  1  4  2  9  2+

**Equipment (as listed):**
- Terminator armour
- Storm bolter
- 4 models have power fists
- 1 model has a power sword

---

### Unit: Dreadnought
**ID:** `sm_dreadnought_aobr`  
**Models:** 1  
**Profile (WS BS S I Front Side Rear):**
- WS 4
- BS 4
- S 6(10)
- I 4
- Front 12
- Side 12
- Rear 10

**Equipment (as listed):**
- Multi-melta
- Storm bolter
- Dreadnought close combat weapon

---

## Space Marine Weapons (AoBR)
Transcribed from the “SPACE MARINE WEAPONS” table.

| Weapon          | Range     | Strength | AP | Type                 |
|----------------|-----------|----------|----|----------------------|
| Multi-melta     | 24"       | 8        | 1  | Heavy 1, Melta       |
| Boltgun         | 24"       | 4        | 5  | Rapid fire           |
| Bolt pistol     | 12"       | 4        | 5  | Pistol               |
| Flamer          | Template  | 4        | 5  | Assault 1            |
| Missile launcher| —         | —        | —  | —                    |
| • Frag missile  | 48"       | 4        | 6  | Heavy 1, Blast       |
| • Krak missile  | 48"       | 8        | 3  | Heavy 1              |
| Storm bolter    | 24"       | 4        | 5  | Assault 2            |

**Implementation notes:**
- Represent the Missile Launcher as a weapon with two fire modes: `frag` and `krak`.

---

## Orks (AoBR)

### Unit: Ork Warboss
**ID:** `ork_warboss_aobr`  
**Models:** 1  
**Profile (WS BS S T W I A Ld Sv):**
- 5  2  5  5  3  4  4  9  6+

**Equipment (as listed):**
- Ork armour
- Shoota
- Power klaw

**Special rule (as listed):**
- Independent character

---

### Unit: Nobz Mob
**ID:** `ork_nobz_mob_aobr`  
**Models:** 5  
**Profile (WS BS S T W I A Ld Sv):**
- 4  2  4  4  2  3  3  7  6+

**Equipment (as listed):**
- Ork armour
- Choppa
- Slugga

---

### Unit: Boyz Mob
**ID:** `ork_boyz_mob_aobr`  
**Models:** 20  
**Profile (WS BS S T W I A Ld Sv):**
- 4  2  3  4  1  2  2  7  6+

**Equipment (as listed):**
- Ork armour
- Choppa
- Slugga
- 2 models have a big shoota

---

### Unit: Deffkoptas
**ID:** `ork_deffkoptas_aobr`  
**Models:** 3  
**Profile (WS BS S T W I A Ld Sv):**
- 4  2  3  4(5)  2  2  2  7  4+

**Equipment (as listed):**
- Ork armour
- Choppa
- Slugga
- Twin-linked rokkit launcha

---

## Ork Weapons (AoBR)
Transcribed from the “ORK WEAPONS” table.

| Weapon         | Range | Strength | AP | Type      |
|----------------|-------|----------|----|-----------|
| Shoota         | 18"   | 4        | 6  | Assault 2 |
| Slugga         | 12"   | 4        | 6  | Pistol    |
| Big shoota     | 36"   | 5        | 5  | Assault 3 |
| Rokkit launcha | 24"   | 8        | 3  | Assault 1 |

**Implementation notes:**
- Model “Twin-linked rokkit launcha” as either:
  - a weapon tag `twin_linked` on `rokkit_launcha`, or
  - a separate weapon id `rokkit_launcha_twin_linked` that wraps the same profile + reroll policy.

---

## Suggested stable IDs (optional, for data files)
### Units
- `sm_captain_aobr`
- `sm_tactical_squad_aobr`
- `sm_terminator_squad_aobr`
- `sm_dreadnought_aobr`
- `ork_warboss_aobr`
- `ork_nobz_mob_aobr`
- `ork_boyz_mob_aobr`
- `ork_deffkoptas_aobr`

### Weapons
- `w_multi_melta`
- `w_boltgun`
- `w_bolt_pistol`
- `w_flamer`
- `w_missile_launcher_frag`
- `w_missile_launcher_krak`
- `w_storm_bolter`
- `w_shoota`
- `w_slugga`
- `w_big_shoota`
- `w_rokkit_launcha`
- `w_rokkit_launcha_twin_linked` (or `w_rokkit_launcha` + tag)

### Special rules (as referenced in booklet)
- `sr_independent_character`
