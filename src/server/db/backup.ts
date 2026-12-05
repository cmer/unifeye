import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { log } from "../util";
import type { Db } from "./index";

export interface BackupResult { file: string; bytes: number }
let lastBackup: { at: number; ok: boolean; error?: string; file?: string } | undefined;
export const backupStatus = () => lastBackup;

/**
 * Throws unless the file is a readable SQLite database that passes integrity_check. Opening a file
 * still in WAL mode (backups from earlier versions) creates `-wal` and `-shm` beside it even read-only;
 * any that weren't there before are removed again.
 */
export function verifyDatabaseFile(file: string): { schemaVersion: number } {
  const had = new Set(SIDECARS.filter((x) => existsSync(file + x)));
  const d = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const res = d.pragma("integrity_check", { simple: true });
    if (res !== "ok") throw new Error(`integrity_check failed: ${String(res)}`);
    const has = d.prepare("select name from sqlite_master where type='table' and name='__drizzle_migrations'").get();
    const schemaVersion = has ? (d.prepare("select count(*) c from __drizzle_migrations").get() as { c: number }).c : 0;
    return { schemaVersion };
  } finally {
    d.close();
    for (const x of SIDECARS) if (!had.has(x)) removeSidecar(file + x);
  }
}

const SIDECARS = ["-wal", "-shm"];
/** Removes a `-shm`, or a `-wal` with nothing in it. A `-wal` holding data is kept: it may be the only copy of some changes. */
function removeSidecar(path: string) {
  try { if (path.endsWith("-shm") || statSync(path).size === 0) { rmSync(path); return true; } } catch { /* not there */ }
  return false;
}

/**
 * Transactionally consistent backup through SQLite's online backup API (WAL-safe).
 * The file is written under a temporary name, verified, then renamed into place, so a
 * partial backup never looks complete. Backups hold user, session and permission data: mode 0600.
 */
export async function backupDatabase(db: Db, dir: string, reason: "daily" | "manual" | "pre-migration"): Promise<BackupResult> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const final = join(dir, `unifeye-${stamp}-${reason}.sqlite`);
  const tmp = `${final}.partial`;
  try {
    await db.$client.backup(tmp);
    // The copy keeps the live database's WAL mode, so opening it would leave -wal and -shm files beside
    // it. In rollback-journal mode it is one self-contained file; a restored copy is switched back to WAL when opened.
    const copy = new Database(tmp);
    try { copy.pragma("journal_mode = DELETE"); } finally { copy.close(); }
    verifyDatabaseFile(tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, final);
    const bytes = statSync(final).size;
    lastBackup = { at: Date.now(), ok: true, file: final };
    log("info", "backup complete", { file: final, bytes, reason });
    return { file: final, bytes };
  } catch (e) {
    for (const p of [tmp, ...SIDECARS.map((x) => tmp + x)]) rmSync(p, { force: true });
    lastBackup = { at: Date.now(), ok: false, error: (e as Error).message };
    log("error", "backup failed", { reason, error: e });
    throw e;
  }
}

/**
 * Removes daily backups older than the retention window. Manual and pre-migration backups are kept.
 * Also clears what earlier versions left behind, once over an hour old so a backup in progress is
 * never touched: unfinished `.partial` copies and the `-wal` and `-shm` files beside backups.
 */
export function pruneBackups(dir: string, retentionDays: number, nowMs = Date.now()): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (/^unifeye-.*\.sqlite(\.partial)?(-wal|-shm)$|^unifeye-.*\.sqlite\.partial$/.test(f)) {
      if (nowMs - statSync(p).mtimeMs > 36e5 && (f.endsWith(".partial") ? (rmSync(p), true) : removeSidecar(p))) removed.push(f);
      continue;
    }
    if (!/^unifeye-.*-daily\.sqlite$/.test(f)) continue;
    if (nowMs - statSync(p).mtimeMs > retentionDays * 864e5) {
      rmSync(p);
      removed.push(f);
    }
  }
  return removed;
}
