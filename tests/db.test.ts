import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { lockDataDir, openDb, restorePglite } from "../src/db/client.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "hubdb-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("embedded database safety", () => {
  it("refuses a second opener while the lock holder is alive, and clears stale locks", () => {
    const dir = path.join(tmp, "a");
    const release = lockDataDir(dir);
    // Pretend another live process (our parent) holds it.
    writeFileSync(path.join(tmp, "a.lock"), String(process.ppid));
    expect(() => lockDataDir(dir)).toThrow(/in use by process/);
    // A dead holder is a stale lock: taken over.
    writeFileSync(path.join(tmp, "a.lock"), "999999");
    const again = lockDataDir(dir);
    again();
    expect(existsSync(path.join(tmp, "a.lock"))).toBe(false);
    release();
  });

  it("backs up and restores a database", async () => {
    const dir = path.join(tmp, "db");
    const db = await openDb({ dir });
    await db.query(`INSERT INTO kv (key, value) VALUES ('probe', 'kept')`);
    const file = await db.backup!(path.join(tmp, "backups"));
    await db.close();
    expect(existsSync(file)).toBe(true);

    const restored = path.join(tmp, "restored");
    await restorePglite(file, restored);
    const db2 = await openDb({ dir: restored });
    expect((await db2.query<{ value: string }>(`SELECT value FROM kv WHERE key = 'probe'`))[0].value).toBe("kept");
    await db2.close();
  }, 60_000);
});
