/// <reference lib="webworker" />

import { chooseAiAction } from "@aobr/ai";
import type { AiWorkerRequest, AiWorkerResponse } from "./ai-worker-types";

const workerScope: DedicatedWorkerGlobalScope = self as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<AiWorkerRequest>): void => {
  const request = event.data;
  if (!request || request.type !== "choose_action") {
    return;
  }

  try {
    const decision = chooseAiAction(request.state, request.playerId);
    const response: AiWorkerResponse = {
      type: "decision",
      requestId: request.requestId,
      decision
    };
    workerScope.postMessage(response);
  } catch (error: unknown) {
    const response: AiWorkerResponse = {
      type: "decision",
      requestId: request.requestId,
      decision: null,
      error: error instanceof Error ? error.message : "Unknown AI worker error."
    };
    workerScope.postMessage(response);
  }
};

export {};
