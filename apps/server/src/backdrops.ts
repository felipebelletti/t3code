// oxlint-disable effecttsgo/node-builtin-import -- uses lstatSync/O_NOFOLLOW to reject symlinked backdrop files safely.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const BACKDROPS_ROUTE_PATH = "/api/backdrops";
export const BACKDROP_FILE_ROUTE_PREFIX = "/api/backdrops/file";
export const MAX_BACKDROP_BYTES = 16 * 1024 * 1024;

const BACKDROP_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

export interface BackdropFilePayload {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly mtimeMs: number;
}

export function resolveBackdropsDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.T3CODE_BACKDROPS_DIR?.trim();
  if (configured && configured.length > 0) {
    return configured.startsWith("~/")
      ? NodePath.join(NodeOS.homedir(), configured.slice(2))
      : configured;
  }
  return NodePath.join(NodeOS.homedir(), ".config", "wezterm", "backdrops");
}

function backdropMimeType(fileName: string): string | null {
  const ext = NodePath.extname(fileName).toLowerCase();
  return BACKDROP_MIME_BY_EXT[ext] ?? null;
}

function isSafeBackdropFileName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return NodePath.basename(name) === name && backdropMimeType(name) !== null;
}

export function listBackdropFiles(dir: string = resolveBackdropsDir()): ReadonlyArray<string> {
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of entries.toSorted((a, b) => a.localeCompare(b))) {
    if (!isSafeBackdropFileName(name)) continue;
    try {
      const stat = NodeFS.lstatSync(NodePath.join(dir, name));
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BACKDROP_BYTES) continue;
      files.push(name);
    } catch {
      continue;
    }
  }
  return files;
}

export function readBackdropFile(
  rawName: string,
  dir: string = resolveBackdropsDir(),
): BackdropFilePayload | null {
  let name: string;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!isSafeBackdropFileName(name)) return null;
  const mimeType = backdropMimeType(name);
  if (mimeType === null) return null;

  const filePath = NodePath.join(dir, name);
  let fd: number | undefined;
  try {
    if (NodeFS.constants.O_NOFOLLOW === undefined && NodeFS.lstatSync(filePath).isSymbolicLink()) {
      return null;
    }
    fd = NodeFS.openSync(filePath, NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0));
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BACKDROP_BYTES) {
      return null;
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const bytes = buffer.subarray(0, offset);
    return {
      name,
      mimeType,
      bytes,
      size: bytes.byteLength,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
  }
}
