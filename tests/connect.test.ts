import { describe, it, expect, afterAll } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { Hub } from "../src/core/hub.js";
import { allowedDir, claudeProjectKey, connectFolder, WORKERS_ROOT } from "../src/core/connect.js";

const dir = path.join(WORKERS_ROOT, "vitest-tmp-worker");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("connectFolder", () => {
  it("only allows the project root or workers/*", () => {
    expect(allowedDir(".")).toBe(true);
    expect(allowedDir("workers/a")).toBe(true);
    expect(allowedDir("workers")).toBe(false);
    expect(allowedDir("..")).toBe(false);
    expect(allowedDir("workers/../../x")).toBe(false);
    expect(allowedDir("C:/Windows")).toBe(false);
  });

  it("matches Claude Code's transcript folder naming", () => {
    expect(claudeProjectKey("C:\\Users\\me\\Documents\\Agents_Platform")).toBe("C--Users-me-Documents-Agents-Platform");
  });

  it("writes MCP config, worker CLAUDE.md and links usage", async () => {
    const db = await openDb({ dir: "memory://" });
    const hub = new Hub(db);
    const res = await connectFolder(hub, { name: "claude-test-1", dir, baseUrl: "http://localhost:8787" });
    expect(res.role).toBe("worker");
    const mcp = JSON.parse(readFileSync(path.join(dir, ".mcp.json"), "utf8"));
    const auth: string = mcp.mcpServers["agents-hub"].headers.Authorization;
    expect(await hub.agentByToken(auth.replace("Bearer ", ""))).not.toBeNull();
    expect(readFileSync(path.join(dir, "CLAUDE.md"), "utf8")).toContain("claude-test-1");
    expect(existsSync(path.join(dir, ".claude", "settings.local.json"))).toBe(true);
    expect((await hub.agentByExternalId(`claude-code:project:${claudeProjectKey(dir)}`))?.name).toBe("claude-test-1");
    await db.close();
  }, 30000);
});
