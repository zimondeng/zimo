import { describe, expect, it } from "vitest";
import { add, average, clamp, divide, multiply, subtract } from "../src/index.js";

describe("math utilities", () => {
  it("performs basic arithmetic", () => {
    expect(add(2, 3)).toBe(5);
    expect(subtract(10, 4)).toBe(6);
    expect(multiply(3, 7)).toBe(21);
    expect(divide(20, 4)).toBe(5);
  });

  it("throws on division by zero", () => {
    expect(() => divide(10, 0)).toThrow(RangeError);
  });

  it("clamps numbers to inclusive bounds", () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-3, 0, 10)).toBe(0);
    expect(clamp(42, 0, 10)).toBe(10);
    expect(() => clamp(5, 10, 0)).toThrow(RangeError);
  });

  it("computes averages and rejects empty lists", () => {
    expect(average([2, 4, 6, 8])).toBe(5);
    expect(() => average([])).toThrow(RangeError);
  });
});
