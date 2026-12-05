import { describe, it, expect } from "vitest";
import { quickLevelForKey } from "./ParticipantList";

describe("quickLevelForKey", () => {
  it("maps the number row 1..9 to 10..90 %", () => {
    expect(quickLevelForKey("Digit1")).toBe(0.1);
    expect(quickLevelForKey("Digit5")).toBe(0.5);
    expect(quickLevelForKey("Digit9")).toBe(0.9);
  });

  it("maps 0 to 100 % and the key left of 1 (º / `) to 0 %", () => {
    expect(quickLevelForKey("Digit0")).toBe(1);
    expect(quickLevelForKey("Backquote")).toBe(0);
  });

  it("accepts the numeric keypad too", () => {
    expect(quickLevelForKey("Numpad2")).toBe(0.2);
    expect(quickLevelForKey("Numpad0")).toBe(1);
  });

  it("ignores every other key", () => {
    expect(quickLevelForKey("KeyM")).toBeNull();
    expect(quickLevelForKey("ArrowDown")).toBeNull();
  });
});
