import { describe, expect, it } from "vitest";
import { OUTBOX_MAX_ATTEMPTS } from "../src/outbox-service.js";

describe("Outbox 与死信", () => {
  it("Outbox 最大尝试次数为 5", () => {
    expect(OUTBOX_MAX_ATTEMPTS).toBe(5);
  });
});
