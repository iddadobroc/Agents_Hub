import { readFileSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, existsSync, readdirSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Minimal query interface shared by PGlite (local) and node-postgres (production). */
export interface Db {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run fn inside a transaction; the Db passed to fn must be used for all statements. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Embedded database only: write a full compressed copy to `dir`, keeping the newest `keep`. Returns the file. */
  backup?(dir: string, keep?: number): Promise<string>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = () => readFileSync(path.join(here, "schema.sql"), "utf8");

/** Open a database. `url` empty → embedded PGlite at `dir` ("memory://" for tests). */
export async function openDb(opts: { url?: string; dir?: string }): Promise<Db> {
  const db = opts.url ? await openPg(opts.url) : await openPglite(opts.dir || "./data/pglite");
  await db.query(schemaSql());
  return db;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * PGlite has no multi-process locking: two processes on one data directory corrupt it. Every opener (the hub and
 * the scripts) takes this lock file first; a live holder makes the second opener fail before touching the data.
 */
export function lockDataDir(dir: string): () => void {
  const lockPath = path.join(path.dirname(path.resolve(dir)), path.basename(dir) + ".lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      let released = false;
      const release = () => { if (released) return; released = true; try { unlinkSync(lockPath); } catch { /* ignore */ } };
      process.once("exit", release);
      return release;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const holder = Number(readFileSync(lockPath, "utf8").trim());
      if (holder && holder !== process.pid && alive(holder)) {
        throw new Error(`The hub database is in use by process ${holder} (another Agents Hub or script). Stop it first (scripts\\stop-hub.ps1).`);
      }
      try { unlinkSync(lockPath); } catch { /* stale lock: retry */ }
    }
  }
  throw new Error(`Could not lock ${dir}`);
}

async function openPglite(dir: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const inMemory = dir.startsWith("memory://");
  let release = () => {};
  if (!inMemory) {
    mkdirSync(dir, { recursive: true });
    release = lockDataDir(dir);
  }
  let pg: InstanceType<typeof PGlite>;
  try {
    pg = new PGlite(dir);
    await pg.waitReady;
  } catch (e) {
    release();
    throw e;
  }

  const wrap = (q: { query: typeof pg.query; exec: typeof pg.exec }): Db => ({
    async query(sql, params) {
      // Multi-statement SQL (the schema) needs exec(); parameterised single statements use query().
      if (!params || params.length === 0) {
        if (sql.includes(";") && sql.trim().split(";").filter((s) => s.trim()).length > 1) {
          const res = await q.exec(sql);
          return (res.at(-1)?.rows ?? []) as any[];
        }
      }
      const res = await q.query(sql, params as any[]);
      return res.rows as any[];
    },
    async tx(fn) {
      return pg.transaction(async (t) => fn(wrap(t as any))) as any;
    },
    async close() {
      await pg.close();
      release();
    },
    async backup(backupDir, keep = 10) {
      mkdirSync(backupDir, { recursive: true });
      const blob = await pg.dumpDataDir("gzip");
      const file = path.join(backupDir, `pglite-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz`);
      writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
      const old = readdirSync(backupDir).filter((f) => f.startsWith("pglite-") && f.endsWith(".tar.gz"))
        .map((f) => ({ f, t: statSync(path.join(backupDir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(keep);
      for (const o of old) { try { unlinkSync(path.join(backupDir, o.f)); } catch { /* ignore */ } }
      return file;
    },
  });
  return wrap(pg);
}

/** Restore an embedded database from a backup made by `backup()` into an empty directory. */
export async function restorePglite(backupFile: string, dir: string): Promise<void> {
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const { PGlite } = await import("@electric-sql/pglite");
  mkdirSync(dir, { recursive: true });
  const release = lockDataDir(dir);
  try {
    const pg = new PGlite(dir, { loadDataDir: new Blob([readFileSync(backupFile)]) });
    await pg.waitReady;
    await pg.close();
  } finally {
    release();
  }
}

async function openPg(url: string): Promise<Db> {
  const { default: pgmod } = await import("pg");
  const pool = new pgmod.Pool({ connectionString: url, max: 10 });
  const fromClient = (c: { query: (s: string, p?: unknown[]) => Promise<{ rows: any[] }> }): Db => ({
    async query(sql, params) {
      return (await c.query(sql, params)).rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(fromClient(client));
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  });
  return fromClient(pool);
}
