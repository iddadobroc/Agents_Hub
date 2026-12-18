import { describe, it, expect } from "vitest";
import { foldLegacyGrokBots } from "../src/web/live.js";
import { BOT_PREFIX as P } from "../src/core/owner.js";

const bot = (label: string, account: string, o: Record<string, unknown> = {}) => ({
  name: `${label}@${account}`, label, display: label, kind: "grok", account, state: "idle",
  last: null as { ts: string } | null, items_today: 0, share_today: null as number | null, open_claims: 0, ...o,
});

describe("foldLegacyGrokBots", () => {
  it("uses configured accounts even when a Grok2 ticket got a checkpoint from Grok1", () => {
    const out = foldLegacyGrokBots([
      bot(`${P}-founders`, "acc1", { open_claims: 2, state: "working" }),
      bot(`${P}-enhancement`, "acc1"),
      bot(`${P}2-founders`, "acc1", { last: { ts: "2026-12-11T17:25:25Z" } }),
      bot(`${P}2-founders`, "acc2"),
      bot(`${P}-enhancement`, "acc2", { items_today: 3 }),
      bot(`${P}2-enhancement`, "acc2", { items_today: 2 }),
    ], {}, ["acc1", "acc2"]);
    expect(out.map((b) => b.name)).toEqual([
      `${P}-founders@acc1`, `${P}-enhancement@acc1`, `${P}2-founders@acc2`, `${P}2-enhancement@acc2`,
    ]);
    expect(out[0]).toMatchObject({ open_claims: 2, state: "working", last: null });
    expect(out[3].items_today).toBe(5);
  });

  it("folds account-2 legacy names into their <prefix>2-* twin and leaves account 1 alone", () => {
    const out = foldLegacyGrokBots([
      bot(`${P}-founders`, "acc1"),
      bot(`${P}-founders`, "acc2", { last: { ts: "2026-12-03T10:00:00Z" }, open_claims: 1, state: "working" }),
      bot(`${P}2-founders`, "acc2", { last: { ts: "2026-12-02T10:00:00Z" } }),
      bot(`${P}-funding-rounds`, "acc2"),
    ], {});
    expect(out.map((b) => b.name).sort()).toEqual([`${P}-founders@acc1`, `${P}2-founders@acc2`, `${P}2-funding-rounds@acc2`]);
    const f = out.find((b) => b.name === `${P}2-founders@acc2`)!;
    expect(f).toMatchObject({ state: "working", open_claims: 1, last: { ts: "2026-12-03T10:00:00Z" } });
  });

  it("ignores a never-active <prefix>2-* ghost on account 1 and keeps a new idle bot on account 2", () => {
    const out = foldLegacyGrokBots([
      bot(`${P}-enhancement`, "acc1", { last: { ts: "2026-12-10T10:00:00Z" } }),
      bot(`${P}-investor-portfolio`, "acc1"),
      bot(`${P}2-enhancement`, "acc1"),
      bot(`${P}2-enhancement`, "acc2", { last: { ts: "2026-12-10T11:00:00Z" } }),
      bot(`${P}2-investor-portfolio`, "acc2"),
    ], {});
    expect(out.map((b) => b.name).sort()).toEqual([
      `${P}-enhancement@acc1`, `${P}-investor-portfolio@acc1`, `${P}2-enhancement@acc2`, `${P}2-investor-portfolio@acc2`,
    ]);
  });
});
