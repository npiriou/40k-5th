import type { GameState } from "@aobr/rules-core";

export type UnitPanelEquipment = {
  id: string;
  name: string;
  detail: string;
  profileChoice?: {
    slotId: string;
    selectedId: string;
    options: Array<{
      id: string;
      label: string;
      detail: string;
    }>;
  };
};

type UnitPanelCodex = {
  modelCount: number;
  portraitLabel: string;
  portraitSrc: string;
  specialRules: string[];
  equipment: UnitPanelEquipment[];
};

export type PortraitSpec = {
  portraitLabel: string;
  portraitSrc: string;
};

export const UNIT_PANEL_CODEX: Record<string, UnitPanelCodex> = {
  sm_captain_aobr: {
    modelCount: 1,
    portraitLabel: "Captain",
    portraitSrc: "/portraits/space-marines/sm_captain_aobr.webp",
    specialRules: ["Independent Character"],
    equipment: [
      { id: "eq_power_armour", name: "Power Armour", detail: "3+ armour save." },
      { id: "eq_boltgun", name: "Boltgun", detail: 'R24", S4, AP5, Rapid Fire.' },
      { id: "eq_power_sword", name: "Power Sword", detail: "Melee, AP2." },
      { id: "eq_grenades", name: "Frag/Krak Grenades", detail: "Assault grenades and anti-armor grenade profile." }
    ]
  },
  sm_tactical_squad_aobr: {
    modelCount: 10,
    portraitLabel: "Tactical Squad",
    portraitSrc: "/portraits/space-marines/sm_tactical_squad_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_power_armour", name: "Power Armour", detail: "3+ armour save." },
      { id: "eq_bolt_pistol", name: "Bolt Pistol", detail: 'R12", S4, AP5, Pistol.' },
      { id: "eq_boltgun", name: "Boltguns", detail: 'R24", S4, AP5, Rapid Fire.' },
      { id: "eq_flamer", name: "Flamer", detail: "Template, S4, AP5, Assault 1." },
      { id: "eq_missile_launcher", name: "Missile Launcher", detail: "Frag: blast anti-infantry. Krak: anti-armor shot." },
      { id: "eq_sergeant_ccw", name: "Sergeant CCW", detail: "Close combat weapon on sergeant model." },
      { id: "eq_grenades", name: "Frag/Krak Grenades", detail: "Standard assault grenades and anti-armor grenade profile." }
    ]
  },
  sm_terminator_squad_aobr: {
    modelCount: 5,
    portraitLabel: "Terminators",
    portraitSrc: "/portraits/space-marines/sm_terminator_squad_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_terminator_armour", name: "Terminator Armour", detail: "2+ armour save." },
      { id: "eq_storm_bolter", name: "Storm Bolter", detail: 'R24", S4, AP5, Assault 2.' },
      { id: "eq_power_fist", name: "Power Fists", detail: "Melee, AP2, strikes at Initiative 1, strength multiplier." },
      { id: "eq_power_sword", name: "Power Sword", detail: "Melee, AP2." }
    ]
  },
  sm_dreadnought_aobr: {
    modelCount: 1,
    portraitLabel: "Dreadnought",
    portraitSrc: "/portraits/space-marines/sm_dreadnought_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_multi_melta", name: "Multi-melta", detail: 'R24", S8, AP1, Heavy 1.' },
      { id: "eq_storm_bolter", name: "Storm Bolter", detail: 'R24", S4, AP5, Assault 2.' },
      { id: "eq_dread_ccw", name: "Dreadnought CCW", detail: "Melee walker weapon, AP2, doubled strength in current sim profile." }
    ]
  },
  ork_warboss_aobr: {
    modelCount: 1,
    portraitLabel: "Warboss",
    portraitSrc: "/portraits/orks/ork_warboss_aobr.webp",
    specialRules: ["Independent Character"],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_shoota", name: "Shoota", detail: 'R18", S4, AP6, Assault 2.' },
      { id: "eq_power_klaw", name: "Power Klaw", detail: "Melee, AP2, strikes at Initiative 1, strength multiplier." }
    ]
  },
  ork_nobz_mob_aobr: {
    modelCount: 5,
    portraitLabel: "Nobz",
    portraitSrc: "/portraits/orks/ork_nobz_mob_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' }
    ]
  },
  ork_boyz_mob_aobr: {
    modelCount: 20,
    portraitLabel: "Boyz Mob",
    portraitSrc: "/portraits/orks/ork_boyz_mob_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "6+ armour save." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' },
      { id: "eq_big_shoota", name: "Big Shoota", detail: 'R36", S5, AP5, Assault 3 (carried by 2 models in AoBR list).' }
    ]
  },
  ork_deffkoptas_aobr: {
    modelCount: 3,
    portraitLabel: "Deffkoptas",
    portraitSrc: "/portraits/orks/ork_deffkoptas_aobr.webp",
    specialRules: [],
    equipment: [
      { id: "eq_ork_armour", name: "Ork Armour", detail: "4+ armour save in the represented profile." },
      { id: "eq_choppa", name: "Choppa", detail: "Melee weapon for close combat." },
      { id: "eq_slugga", name: "Slugga", detail: 'R12", S4, AP6, Pistol.' },
      { id: "eq_tl_rokkit", name: "Twin-linked Rokkit Launcha", detail: 'R24", S8, AP3, Assault 1.' }
    ]
  }
};

export function fallbackEquipmentFromUnit(unit: GameState["units"][string]): UnitPanelEquipment[] {
  const list: UnitPanelEquipment[] = [
    {
      id: `eq_primary_${unit.weapon.id}`,
      name: unit.weapon.id.replaceAll("_", " "),
      detail: `R${unit.weapon.range}", S${unit.weapon.strength}, AP${unit.weapon.ap}, ${unit.weapon.type} ${unit.weapon.shots}.`
    }
  ];
  const seen = new Set<string>();
  for (const model of unit.models) {
    if (!model.meleeWeapon || seen.has(model.meleeWeapon.id)) {
      continue;
    }
    seen.add(model.meleeWeapon.id);
    list.push({
      id: `eq_melee_${model.meleeWeapon.id}`,
      name: model.meleeWeapon.id.replaceAll("_", " "),
      detail: `Melee profile${model.meleeWeapon.ap ? `, AP${model.meleeWeapon.ap}` : ""}${model.meleeWeapon.strengthMultiplier ? `, x${model.meleeWeapon.strengthMultiplier} strength` : ""}${model.meleeWeapon.strikesAtInitiative1 ? ", strikes at Initiative 1" : ""}.`
    });
  }
  return list;
}

function titleCaseWords(value: string): string {
  return value
    .split(" ")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function humanizeProfileId(id: string): string {
  const withoutPrefix = id.replace(/^w_/, "").replace(/^mw_/, "");
  return titleCaseWords(withoutPrefix.replaceAll("_", " "));
}

function rangedTypeLabel(type: GameState["units"][string]["weapon"]["type"]): string {
  if (type === "rapid_fire") {
    return "Rapid Fire";
  }
  if (type === "assault") {
    return "Assault";
  }
  return "Heavy";
}

function missileProfileSlotDetail(profileId: string): string {
  if (profileId === "krak") {
    return 'Krak: R48", S8, AP3, Heavy 1.';
  }
  return 'Frag: R48", S4, AP6, Heavy 1, Blast.';
}

export function equipmentForModel(unit: GameState["units"][string], modelId: string | null): UnitPanelEquipment[] {
  if (!modelId) {
    return [];
  }
  const model = unit.models.find((candidate) => candidate.id === modelId);
  if (!model) {
    return [];
  }

  const list: UnitPanelEquipment[] = [
    {
      id: `eq_armor_${model.id}`,
      name: "Armor",
      detail: `${unit.armorSave}+ armour save.`
    }
  ];

  const ranged = model.rangedWeapon ?? unit.weapon;
  if (ranged) {
    const templateDetail =
      ranged.template?.kind === "flame"
        ? " Template."
        : ranged.template?.kind === "blast"
          ? ` Blast (${ranged.template.radius}" radius)${ranged.template.scatters ? ", scatters" : ""}.`
          : "";
    const isMissileLauncher =
      unit.unitDefId === "sm_tactical_squad_aobr" &&
      (ranged.id === "w_missile_launcher_frag" || ranged.id === "w_missile_launcher_krak");
    if (isMissileLauncher) {
      const selectedId = unit.selectedWeaponProfiles["w_missile_launcher"] ?? "frag";
      list.push({
        id: `eq_ranged_${model.id}_w_missile_launcher`,
        name: "Missile Launcher",
        detail: missileProfileSlotDetail(selectedId),
        profileChoice: {
          slotId: "w_missile_launcher",
          selectedId,
          options: [
            { id: "frag", label: "Frag", detail: missileProfileSlotDetail("frag") },
            { id: "krak", label: "Krak", detail: missileProfileSlotDetail("krak") }
          ]
        }
      });
    } else {
      list.push({
        id: `eq_ranged_${model.id}_${ranged.id}`,
        name: humanizeProfileId(ranged.id),
        detail: `R${ranged.range}", S${ranged.strength}, AP${ranged.ap}, ${rangedTypeLabel(ranged.type)} ${ranged.shots}.${templateDetail}`
      });
    }
  }

  if (unit.unitDefId === "sm_tactical_squad_aobr" && ranged?.id !== "w_bolt_pistol") {
    list.push({
      id: `eq_sidearm_${model.id}_w_bolt_pistol`,
      name: "Bolt Pistol",
      detail: 'R12", S4, AP5, Assault 1 (Pistol).'
    });
  }

  if (model.meleeWeapon) {
    const melee = model.meleeWeapon;
    const modifiers: string[] = [];
    if (melee.ap !== undefined) {
      modifiers.push(`AP${melee.ap}`);
    }
    if (melee.strengthMultiplier !== undefined) {
      modifiers.push(`x${melee.strengthMultiplier} strength`);
    }
    if (melee.strengthBonus !== undefined) {
      modifiers.push(`+${melee.strengthBonus} strength`);
    }
    if (melee.strikesAtInitiative1) {
      modifiers.push("strikes at Initiative 1");
    }
    list.push({
      id: `eq_melee_${model.id}_${melee.id}`,
      name: humanizeProfileId(melee.id),
      detail: modifiers.length > 0 ? `Melee, ${modifiers.join(", ")}.` : "Melee weapon."
    });
  }

  return list;
}

export function portraitForModel(unit: GameState["units"][string], modelId: string | null): PortraitSpec | null {
  if (!modelId) {
    return null;
  }
  const model = unit.models.find((candidate) => candidate.id === modelId);
  if (!model) {
    return null;
  }
  if (unit.unitDefId === "sm_tactical_squad_aobr") {
    if (model.role === "sergeant") {
      return {
        portraitLabel: "Tactical Sergeant",
        portraitSrc: "/portraits/space-marines/sm_tactical_sergeant_aobr.webp"
      };
    }
    if (model.rangedWeapon?.id === "w_flamer") {
      return {
        portraitLabel: "Tactical Flamer",
        portraitSrc: "/portraits/space-marines/sm_tactical_flamer_aobr.webp"
      };
    }
    if (model.rangedWeapon?.id === "w_missile_launcher_frag" || model.rangedWeapon?.id === "w_missile_launcher_krak") {
      return {
        portraitLabel: "Tactical Missile Marine",
        portraitSrc: "/portraits/space-marines/sm_tactical_missile_launcher_aobr.webp"
      };
    }
  }
  if (unit.unitDefId === "sm_terminator_squad_aobr" && model.role === "sergeant") {
    return {
      portraitLabel: "Terminator Sergeant",
      portraitSrc: "/portraits/space-marines/sm_terminator_sergeant_aobr.webp"
    };
  }
  if (unit.unitDefId === "ork_boyz_mob_aobr" && model.rangedWeapon?.id === "w_big_shoota") {
    return {
      portraitLabel: "Ork Boy (Big Shoota)",
      portraitSrc: "/portraits/orks/ork_boy_big_shoota_aobr.webp"
    };
  }
  return null;
}
