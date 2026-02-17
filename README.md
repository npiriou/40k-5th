# 40kv5

Web-based, top-down 2D simulator targeting **Warhammer 40,000 5th Edition** rules, scoped first to **Assault on Black Reach (AoBR)**.

Core goals:
- Headless rules engine (`rules-core`) with no UI/runtime coupling.
- Deterministic resolution with seeded RNG.
- Replayable action/event logs for debugging and verification.
- Practical UI focused on playability and inspection (board, overlays, panels).

## Monorepo layout

```text
apps/
  web/               React + Vite app hosting the board UI
packages/
  rules-core/        Deterministic rules engine and action resolution
  rules-data/        Data schemas/loaders (zod-oriented package scaffold)
  renderer-pixi/     Pixi renderer package scaffold
  shared/            Shared types and utilities
  ai/                Heuristic AI/planning package
docs/                Architecture, rules, roadmap, testing docs
```

## Prerequisites

- Node.js LTS (Node 20+ recommended)
- `pnpm` 10+

## Quick start

From repo root:

```bash
pnpm install
pnpm -C apps/web dev
```

Then open the URL printed by Vite (typically `http://localhost:5173`).

## Testing

Run current workspace tests:

```bash
pnpm test
```

Package-level watch mode examples:

```bash
pnpm -C packages/rules-core test:watch
pnpm -C packages/ai test:watch
```

## Project constraints

Non-negotiable implementation rules:
- `rules-core` stays headless (no DOM/React/Pixi imports).
- All randomness comes from injected seeded RNG.
- State changes happen only through explicit actions.
- Action application emits detailed event logs.
- Implement AoBR-playable scope before broader expansion.

See `agents.md` for the full agent constraints used in this repo.

## Documentation

- `docs/ARCHITECTURE.md`
- `docs/RULES_CORE.md`
- `docs/RENDERER_PIXI.md`
- `docs/DATA_SCHEMA.md`
- `docs/TESTING.md`
- `docs/ROADMAP.md`
- `docs/CONTRIBUTING.md`
- `docs/ASSAULT_V5.md`
- `docs/IC_AND_WOUND_ALLOC_V5.md`
- `docs/VEHICLE_DAMAGE_V5.md`
- `docs/UNITS.md`

## Legal/content note

Do not embed copyrighted rulebook text or tables in source or data files.  
Represent rules as structured logic and data.

## License

TBD.
