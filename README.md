# README.md

## Overview
This repository contains a **web-based**, **top-down 2D** simulator inspired by **Warhammer 40,000 5th Edition (v5)** rules, starting with the **Assault on Black Reach** starter set as the initial scope.

Key goals:
- **No game engine** (custom code only).
- **Deterministic simulation** (seeded RNG) with **replayable action logs**.
- Rules implemented in a **headless core** (UI-independent).
- “Good enough” UI: **pan/zoom**, selection, measurement, overlays, and panels.

> Note: Avoid embedding copyrighted rulebook text or tables. The project aims for structured, numeric rules and configurable content.

---

## Tech stack
- **TypeScript** (strict)
- **React** (UI panels & orchestration)
- **PixiJS** + **pixi-viewport** (2D rendering + camera)
- **Zustand** (app state store)
- **Zod** (data validation)
- **Vitest** (unit tests)
- **Playwright** (E2E tests)

---

## Repository layout
/apps
/web # React SPA (Pixi board + panels)
/packages
/rules-core # Headless deterministic simulation engine
/rules-data # Data files + zod schemas + loaders
/renderer-pixi # Pixi renderer (viewport, layers, interaction)
/shared # Geometry, ids, shared utilities
/ai # AI policy package used by the web worker
/docs # Architecture and implementation docs
/tests
/e2e # Playwright tests

---

## Getting started

### Prerequisites
- **Node.js**: use an Active LTS release (recommended: Node 24 LTS)
- **pnpm**: v10+

Verify:
```bash
node -v
pnpm -v

Install dependencies

From the repo root:

pnpm install

Run the web app (dev)
pnpm -C apps/web dev


Open the printed local URL (typically http://localhost:5173).

Run unit tests
pnpm test

Run E2E tests
pnpm e2e

Core concepts
Headless rules core

All gameplay logic lives in packages/rules-core:

no DOM

no Pixi

no React

The UI submits Actions, and the core returns:

the next GameState

a list of Event[] explaining what happened (dice, thresholds, casualties, etc.)

Deterministic RNG and replays

Randomness is generated only by a seeded RNG.
A replay consists of:

initial state (or scenario id)

RNG seed

action list

Replaying must reproduce the same state hash and event log.

Development workflow (recommended)

Implement/extend rules-core first (pure logic + tests).

Integrate the new actions/events into the web app.

Update renderer overlays and panels to visualize events.

Add/extend data in rules-data and validate with zod.

Docs

Start here:

docs/ARCHITECTURE.md

docs/RULES_CORE.md

docs/RENDERER_PIXI.md

docs/DATA_SCHEMA.md

docs/TESTING.md

docs/ROADMAP.md

docs/CONTRIBUTING.md

Milestones (short)

M0: Monorepo + running app + Pixi viewport + selection/measure

M1: Movement playable

M2: Shooting playable (range/LoS/cover, hit-wound-save)

M3: Morale (fallback/regroup)

M4: Assault (charge + melee + consolidation)

M5+: Fidelity improvements (per-model positions, allocation, templates), expansions

See docs/ROADMAP.md for details.

Legal / content note

Do not paste or quote copyrighted rulebook text, tables, or long excerpts into code or data files.
Keep content structured and numeric where possible, and allow user-provided data where applicable.

License

TBD (choose before any public distribution).

::contentReference[oaicite:0]{index=0}
