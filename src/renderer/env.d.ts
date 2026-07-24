import type { AppAPI } from "../shared/contracts";

declare global {
  interface Window {
    signalBloom: AppAPI;
  }
}

export {};
