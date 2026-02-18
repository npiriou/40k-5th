export type {
  Action,
  ActionLegalResult,
  ActionResult,
  Event,
  GameOutcome,
  GameState,
  ModelState,
  RulesRng,
  UnitState
} from "./types";
export type { ResolveMoveDestinationOptions, ResolvedMoveDestination } from "./core-legality";
export { createRng } from "./rng";
import { applyAction, createInitialState, enumerateLegalActions, hashState, isActionLegal, resolveMoveDestination } from "./core";
import { assaultCombatUnitIds, chargeTargetGroupUnit, expandUnitIdsWithJoinedGroupMembers, joinedGroupUnitIds } from "./core";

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

/**
 * Returns all living units in the connected assault combat for a given start unit id.
 */
export { assaultCombatUnitIds };

/**
 * Builds a transient combined unit (host + joined ICs) for nearest-model distance checks.
 */
export { chargeTargetGroupUnit };

/**
 * Expands a list of unit ids with their living joined-group members.
 */
export { expandUnitIdsWithJoinedGroupMembers };

/**
 * Returns the living joined-group member ids for a unit (host + joined ICs).
 */
export { joinedGroupUnitIds };
