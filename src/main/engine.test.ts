import { describe, expect, it } from "vitest";
import { engineRestartDelay } from "./engine";

describe("engine supervisor", () => {
  it("backs off repeated restart failures and caps the delay", () => {
    expect(engineRestartDelay(0)).toBe(750);
    expect(engineRestartDelay(1)).toBe(1_500);
    expect(engineRestartDelay(4)).toBe(10_000);
    expect(engineRestartDelay(20)).toBe(10_000);
  });
});
