export type {
  Action,
  ActionLegalResult,
  ActionResult,
  Event,
  GameState,
  ModelState,
  RulesRng,
  UnitState
} from "./types";
export type { ResolveMoveDestinationOptions, ResolvedMoveDestination } from "./core-legality";
export { createRng } from "./rng";
import { applyAction, createInitialState, enumerateLegalActions, hashState, isActionLegal, resolveMoveDestination } from "./core";

/**
 * Creates the minimal deterministic game state for milestone 0.
 */
export { createInitialState };

/**
 * Applies one action to a state and returns the next immutable state plus audit events.
 */
export { applyAction };

/**
 * Computes a stable hash used for replay/determinism assertions.
 */
export { hashState };

/**
 * Validates whether an action may be applied to a state.
 */
export { isActionLegal };

/**
 * Returns a minimal legal action list for UX assistance.
 */
export { enumerateLegalActions };

/**
 * Snaps a requested move point to the nearest legal destination under movement constraints.
 */
export { resolveMoveDestination };
