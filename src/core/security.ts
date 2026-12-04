import { lstatSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";

const RESERVED_DEVICE_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const MAX_RELATIVE_PATH_LENGTH = 512;

export type RelativePathCheck =
  | { ok: true; value: string }
  | { ok: false; reason: string };

function reject(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/**
 * True when `child` is `parent` itself or is located below it.
 * Uses path.relative so drive changes and absolute escape results are rejected.
 */
export function isPathInside(parent: string, child: string): boolean {
  if (typeof parent !== "string" || typeof child !== "string") return false;
  if (parent.length === 0 || child.length === 0) return false;

  const relative = path.relative(parent, child);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  if (relative === "..") return false;
  if (relative.startsWith(`..${path.sep}`)) return false;
  // Guard the separator form even when path.sep differs from the input style.
  if (relative.startsWith("../")) return false;
  return true;
}

/**
 * Validates a scan-relative path before it is joined to a root.
 * The value is only ever a POSIX-style, non-empty, relative path with no
 * Windows device-name, ADS or traversal segments.
 */
export function checkRelativePath(rel: string): RelativePathCheck {
  if (typeof rel !== "string") return reject("not-a-string");
  if (rel.length === 0) return reject("empty");
  if (rel.length > MAX_RELATIVE_PATH_LENGTH) return reject("too-long");
  if (rel.includes("\0")) return reject("nul-byte");
  if (rel.startsWith("//") || rel.startsWith("\\\\")) return reject("unc");
  if (rel.includes("\\")) return reject("backslash");
  if (/^[A-Za-z]:/.test(rel)) return reject("drive-letter");
  if (path.win32.isAbsolute(rel) || rel.startsWith("/")) {
    return reject("absolute");
  }

  const segments = rel.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return reject("empty-segment");
    if (segment === ".") return reject("dot-segment");
    if (segment === "..") return reject("parent-segment");
    if (segment.includes(":")) return reject("ads");
    if (RESERVED_DEVICE_NAME.test(segment)) {
      return reject("reserved-device-name");
    }
  }

  return { ok: true, value: rel };
}

/**
 * realpath that never throws. Missing or looping links are expected during a
 * scan and yield null.
 */
export function safeRealpath(p: string): string | null {
  if (typeof p !== "string" || p.length === 0) return null;
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

function formatStamp(stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeMs: bigint;
  ctimeMs: bigint;
}): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/** Cache stamp for a path's own inode (does not follow a final symlink). */
export function lstatStamp(p: string): string | null {
  try {
    return formatStamp(lstatSync(p, { bigint: true }));
  } catch {
    return null;
  }
}

/** Cache stamp for a path after following a final symlink. */
export function statStamp(p: string): string | null {
  try {
    return formatStamp(statSync(p, { bigint: true }));
  } catch {
    return null;
  }
}

/**
 * Whitelist check for a resolved symlink target. Both the root and every
 * allowed target are realpath'd first; a missing allowed target is ignored
 * rather than failing the whole check.
 */
export function isAllowedLinkTarget(
  linkReal: string,
  rootReal: string,
  allowedTargets: string[],
): boolean {
  if (typeof linkReal !== "string" || linkReal.length === 0) return false;

  const root = safeRealpath(rootReal);
  if (root !== null && isPathInside(root, linkReal)) return true;

  if (Array.isArray(allowedTargets)) {
    for (const target of allowedTargets) {
      const targetReal = safeRealpath(target);
      if (targetReal !== null && isPathInside(targetReal, linkReal)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Normalizes a path for cache-key and whitelist comparisons. On Windows this
 * unifies separators, drive-letter case and overall case (NTFS is
 * case-insensitive).
 */
export function normalizeForCompare(p: string): string {
  if (typeof p !== "string") return "";

  let normalized = p.replace(/\\/g, "/");
  normalized = normalized.replace(
    /^([A-Za-z]):/,
    (_match: string, drive: string) => `${drive.toLowerCase()}:`,
  );
  if (process.platform === "win32") normalized = normalized.toLowerCase();
  return normalized;
}
