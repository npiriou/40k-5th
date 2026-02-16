import type { RulesRng } from "./types";

export function createRng(seed: number): RulesRng {
  let state = seed >>> 0;
  if (state === 0) {
    state = 0x9e3779b9;
  }

  return {
    nextU32(): number {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state;
    },
    getState(): number {
      return state >>> 0;
    }
  };
}
