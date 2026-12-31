import { describe, it, expect } from "vitest";
import { cleanDescription } from "../../src/domain/services/clean-description.js";
import { LINEAR_PENALTY_LIMIT, largeInputPenalty } from "./linear-growth.js";

describe("cleanDescription (calendar pure helper)", () => {
  it("strips HTML tags", () => {
    expect(cleanDescription("Hello <b>World</b>")).toBe("Hello World");
  });

  it("removes Outlook border lines", () => {
    const input = "Join\n-::~:~::~:~::~:~::~:~::~:~::~:~::~:~::- \nlink";
    expect(cleanDescription(input)).toBe("Join\nlink");
  });

  it("keeps text between a lone < and the next tag", () => {
    expect(cleanDescription("a < b <br> c")).toBe("a < b  c");
  });

  it("keeps an unclosed tag at the end of the text", () => {
    expect(cleanDescription("Agenda <b>today</b> <a href=")).toBe("Agenda today <a href=");
  });

  it("returns a long run of < unchanged", () => {
    const hostile = "<".repeat(128_000);
    expect(cleanDescription(hostile) === hostile).toBe(true);
  });

  it("does work in proportion to the length of the text", () => {
    const penalty = largeInputPenalty((size) => "<".repeat(size), cleanDescription);
    expect(penalty).toBeLessThan(LINEAR_PENALTY_LIMIT);
  });
});
