import type { Action, GameState } from "@aobr/rules-core";

export interface AiWorkerDecision {
  action: Action;
  reason: string;
}

export interface AiWorkerRequest {
  type: "choose_action";
  requestId: number;
  playerId: string;
  state: GameState;
}

export interface AiWorkerResponse {
  type: "decision";
  requestId: number;
  decision: AiWorkerDecision | null;
  error?: string;
}
