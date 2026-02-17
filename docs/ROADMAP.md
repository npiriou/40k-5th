# docs/ROADMAP.md

## Roadmap (AoBR-first)

### M0: Monorepo + running app
- status: done
- pnpm workspace set up
- apps/web renders Pixi canvas with viewport pan/zoom
- simple selection and measure tool
- rules-core exports minimal API and compiles

### M1: Movement playable
- status: done
- MoveUnit action with validation
- EndPhase transitions
- Renderer shows ghost move + distance
- Per-model movement layout resolves around blockers (non-rigid/"liquid" formation updates) with coherency and movement cap preserved
- Unit tests for movement legality & determinism

### M2: Shooting playable
- status: done
- Weapon definitions + range checks
- Advance option in shooting phase (roll `1d6`, immediate move, no charge in following assault)
- Simplified LoS + blocking terrain
- Cover (area terrain) as a first implementation
- Hit/wound/save pipeline + casualty application
- Event log fully populated for a shooting sequence

### M3: Morale
- status: done
- Basic morale triggers
- fallback and regroup
- pinned (optional after morale)

### M4: Assault (core)
- status: done
- charge declaration and charge move
- melee attack resolution
- combat resolution + consolidation

### M5.1: Fidelity improvements
- status: done
- per-model positions + coherency graph
- proper casualty allocation v5
- defender-controlled wound-allocation handoff (`AllocateWound`) with explicit UI reason text

### M5.2: Fidelity improvements
- status: done
- templates (blast/scatter) if needed
- basic shooting animations and delays

### M6: AI 
- status: done
- player can choose to play alone, vs AI, or AI vs AI spectator mode
- run in Web Worker
- just capable to play the game for now, dont need to be very smart
- dont cheat
- deterministic, legal-action policy in `packages/ai`
- web app dispatches AI-selected actions through the same rules-core pipeline as player input

### M7: Start/end game
- status: done
- proper start/end game screen: team selection, deploiement (auto or p1 then p2)

### M8: Expand beyond AoBR
- additional units/gear
- vehicles (non-walker)
- reserves, psy, more terrain rules
