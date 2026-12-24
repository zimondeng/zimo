import { describe, expect, it } from "vitest";
import { capitalize, slugify, truncate } from "../src/index.js";

describe("string utilities", () => {
  it("slugifies text cleanly", () => {
    expect(slugify("Hello, World! 2026")).toBe("hello-world-2026");
    expect(slugify("  Café   au lait  ")).toBe("cafe-au-lait");
    expect(slugify("---")).toBe("");
  });

  it("capitalizes strings", () => {
    expect(capitalize("zimo")).toBe("Zimo");
    expect(capitalize("")).toBe("");
  });

  it("truncates strings with ellipsis when needed", () => {
    expect(truncate("short", 10)).toBe("short");
    expect(truncate("hello world", 8)).toBe("hello...");
    expect(truncate("hello", 3)).toBe("hel");
    expect(() => truncate("hello", -1)).toThrow(RangeError);
  });
});
