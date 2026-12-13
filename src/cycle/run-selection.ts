import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { cleanId } from "../core/ids.js";

async function recordedCreationTime(statusPath: string): Promise<number> {
  // Do not follow a replaced status symlink or block on a substituted FIFO.
  const file = await open(statusPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return Number.NaN;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024 * 1024) return Number.NaN;
    // Bound the read itself too, including a file growing after stat().
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > 1024 * 1024) return Number.NaN;
    const status = JSON.parse(bytes.subarray(0, length).toString("utf8"));
    return typeof status?.createdAt === "string" ? Date.parse(status.createdAt) : Number.NaN;
  } catch {
    return Number.NaN;
  } finally {
    await file.close();
  }
}

export async function latestRunDir(runsRoot: string, project: string): Promise<string> {
  const rootInfo = await lstat(runsRoot).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return "";
  const realRunsRoot = await realpath(runsRoot).catch(() => "");
  if (!realRunsRoot) return "";

  const containedDir = async (path: string) => {
    const info = await lstat(path).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return null;
    const realPath = await realpath(path).catch(() => "");
    if (!realPath) return null;
    const rel = relative(realRunsRoot, realPath);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith(sep)) return null;
    return info;
  };

  const base = join(runsRoot, cleanId(project));
  if (!(await containedDir(base))) return "";
  const entries: Array<{ dir: string; created: number }> = [];
  const children = await readdir(base, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    if (!child.isDirectory() || child.name === ".git") continue;
    const dir = join(base, child.name);
    if (!(await containedDir(dir))) continue;
    const created = await recordedCreationTime(join(dir, "status.json"));
    if (Number.isFinite(created)) entries.push({ dir, created });
  }
  entries.sort((a, b) => a.created - b.created || a.dir.localeCompare(b.dir));
  return entries.at(-1)?.dir || "";
}
