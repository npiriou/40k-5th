import { z } from "zod";

export const factionSchema = z.enum(["space_marines", "orks"]);

export const unitSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().optional(),
  faction: factionSchema,
  unitType: z.enum(["infantry", "bike", "walker"]),
  defaultCount: z.number().int().positive(),
  profile: z.object({
    ws: z.number().int().min(1),
    bs: z.number().int().min(0),
    s: z.number().int().min(1),
    t: z.number().int().min(1),
    w: z.number().int().min(1),
    i: z.number().int().min(1),
    a: z.number().int().min(1),
    ld: z.number().int().min(2).max(10),
    sv: z.number().int().min(2).max(6)
  }),
  weapons: z.array(
    z.object({
      weaponId: z.string().min(1),
      count: z.number().int().positive()
    })
  ),
  specialRules: z.array(z.string())
});

export const weaponSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().optional(),
  range: z.number().min(0),
  strength: z.number().int().min(1),
  ap: z.number().int().min(0).max(7),
  type: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("assault"), shots: z.number().int().positive().optional() }),
    z.object({ kind: z.literal("rapid_fire") }),
    z.object({ kind: z.literal("heavy"), shots: z.number().int().positive().optional() }),
    z.object({ kind: z.literal("melee") })
  ]),
  tags: z.array(z.string())
});

export const scenarioSchema = z.object({
  id: z.string().min(1),
  board: z.object({
    width: z.number().positive(),
    height: z.number().positive()
  }),
  terrain: z.array(
    z.object({
      kind: z.enum(["cover", "blocking", "difficult"]),
      rect: z.object({
        x: z.number(),
        y: z.number(),
        w: z.number().positive(),
        h: z.number().positive()
      }),
      coverValue: z.union([z.literal(4), z.literal(5), z.literal(6)]).optional()
    })
  ),
  initialUnits: z.array(
    z.object({
      unitDefId: z.string().min(1),
      count: z.number().int().positive(),
      ownerId: z.string().min(1),
      pos: z.object({ x: z.number(), y: z.number() }),
      radius: z.number().positive()
    })
  )
});

export type Scenario = z.infer<typeof scenarioSchema>;

const scenarioStub: Scenario = {
  id: "scenario-aobr-m0",
  board: {
    width: 36,
    height: 24
  },
  terrain: [],
  initialUnits: [
    {
      unitDefId: "dummy-unit",
      count: 5,
      ownerId: "player-1",
      pos: { x: 6, y: 6 },
      radius: 1
    }
  ]
};

export function loadScenarioStub(): Scenario {
  return scenarioSchema.parse(scenarioStub);
}
