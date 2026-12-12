import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

let identity: string | undefined;

export async function currentProcessIdentity(): Promise<string> {
  identity ??= await readProcessIdentity(process.pid);
  return identity;
}

export async function readProcessIdentity(pid: number): Promise<string> {
  try {
    if (process.platform === "linux") {
      const [bootId, status] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readFile(`/proc/${pid}/stat`, "utf8"),
      ]);
      const startTicks = status.slice(status.lastIndexOf(")") + 2).split(" ")[19];
      if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error("invalid process start time");
      return `${bootId.trim()}:${startTicks}`;
    }
    const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 5_000,
    });
    if (!stdout.trim()) throw new Error("missing process start time");
    return stdout.trim();
  } catch (error) {
    if (!isProcessAlive(pid)) return "exited";
    throw error;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      (error.code === "ESRCH" || error.code === "EINVAL")
    );
  }
}
