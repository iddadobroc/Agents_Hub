import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (env: Record<string, string>) => {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import("../src/core/owner.js");
};

describe("owner settings", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to a generic owner", async () => {
    const o = await load({ OWNER_HANDLE: "", OWNER_NAME: "", OWNER_BOT_PREFIX: "" });
    expect([o.OWNER, o.OWNER_NAME, o.BOT_PREFIX]).toEqual(["owner", "Owner", "grok-owner"]);
  });

  it("reads handle, name and bot prefix from the environment", async () => {
    const o = await load({ OWNER_HANDLE: "@Alex", OWNER_NAME: "Alex Doe", OWNER_BOT_PREFIX: "" });
    expect([o.OWNER, o.OWNER_NAME, o.BOT_PREFIX]).toEqual(["alex", "Alex Doe", "grok-alex"]);
    expect(o.ORCHESTRATOR_LABEL.test("grok-alex")).toBe(true);
    expect(o.ORCHESTRATOR_LABEL.test("grok-alex2")).toBe(true);
    expect(o.ORCHESTRATOR_LABEL.test("grok-alex-founders")).toBe(false);
    expect(o.ORCHESTRATOR_AGENT.test("grok-alex2@alex-2")).toBe(true);
    expect("grok-alex2-enhancement".replace(o.PREFIX_STRIP, "")).toBe("enhancement");
    expect(new RegExp(o.WORKER_SQL_REGEX).test("grok-alex-founders-2")).toBe(true);
    expect(new RegExp(o.WORKER_SQL_REGEX).test("grok-alex")).toBe(false);
  });

  it("takes an explicit bot prefix", async () => {
    const o = await load({ OWNER_HANDLE: "alex", OWNER_BOT_PREFIX: "grok-team.a" });
    expect(o.ORCHESTRATOR_LABEL.test("grok-team.a2")).toBe(true);
    expect(o.ORCHESTRATOR_LABEL.test("grok-teamxa")).toBe(false); // the dot is literal
  });
});
