// Vitest worker count. Precedence: VITEST_MAX_WORKERS, then CI (Vitest's default), then
// TEST_TURBO=0 (2 in an agent worktree, 4 otherwise), then turbo: more workers while the machine is idle.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const inWorktree = /\/\.t3\/worktrees\//.test(process.cwd()) || !!process.env.CONDUCTOR_WORKSPACE_PATH || !!process.env.SUPERCONDUCTOR_WORKTREE_PATH;
const base = inWorktree ? 2 : 4;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const memPercent = () => process.platform === "darwin"
  ? Number(execFileSync("sysctl", ["-n", "kern.memorystatus_level"]).toString())
  : (([avail, total]) => (100 * avail) / total)(["MemAvailable", "MemTotal"].map((k) => Number(fs.readFileSync("/proc/meminfo", "utf8").match(new RegExp(`${k}:\\s+(\\d+)`))![1])));

function turbo(): number {
  try {
    const dir = path.join(process.env.TMPDIR || "/tmp", "agent-test-workers");
    fs.mkdirSync(dir, { recursive: true });
    let claimed = 0;
    for (const f of fs.readdirSync(dir)) {
      const pid = Number(f);
      if (pid === process.pid) continue;
      if (!pid || !alive(pid)) { fs.rmSync(path.join(dir, f), { force: true }); continue; }
      claimed += Number(fs.readFileSync(path.join(dir, f), "utf8")) || 0;
    }
    const ncpu = os.availableParallelism(), load = os.loadavg()[0], mem = memPercent();
    if (!(mem >= 35)) throw new Error("memory");
    const ceiling = Number(process.env.TEST_TURBO_MAX) || Math.floor(ncpu / 2);
    const n = Math.max(base, Math.min(ceiling, Math.floor((ncpu - Math.max(load, claimed) - 2) * 0.75)));
    const file = path.join(dir, String(process.pid));
    fs.writeFileSync(file, String(n));
    process.on("exit", () => fs.rmSync(file, { force: true }));
    console.log(`test workers: ${n} (turbo; load ${load.toFixed(1)}/${ncpu}, mem ${Math.round(mem)}%, others ${claimed})`);
    return n;
  } catch {
    console.log(`test workers: ${base} (turbo unavailable)`);
    return base;
  }
}

export function testWorkers(): number | undefined {
  const override = Number.parseInt(process.env.VITEST_MAX_WORKERS ?? "", 10);
  if (override > 0) return override;
  if (process.env.CI) return undefined;
  if (process.env.TEST_TURBO === "0") { console.log(`test workers: ${base} (static)`); return base; }
  return turbo();
}
