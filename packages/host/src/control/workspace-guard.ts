import fs from "node:fs";
import path from "node:path";
import { ZimoRpcError } from "@zimo/protocol";

function stripTrailingSeparators(p: string): string {
  const parsed = path.parse(p);
  if (p === parsed.root) {
    return p;
  }
  return p.replace(/[\\/]+$/, "");
}

function normalizeForCompare(p: string, platform: NodeJS.Platform): string {
  const stripped = stripTrailingSeparators(path.resolve(p));
  return platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isPathWithinRoot(
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizeForCompare(candidate, platform);
  const normRoot = normalizeForCompare(root, platform);

  if (normCandidate === normRoot) {
    return true;
  }
  const sep = path.sep;
  const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(rootPrefix);
}

export class WorkspaceGuard {
  private readonly platform: NodeJS.Platform;
  private readonly canonicalRoots: string[];

  constructor(
    allowedWorkspaces: readonly string[],
    platform: NodeJS.Platform = process.platform,
  ) {
    this.platform = platform;
    const seen = new Set<string>();
    const roots: string[] = [];

    for (const rawRoot of allowedWorkspaces) {
      if (typeof rawRoot !== "string" || rawRoot.trim().length === 0) {
        continue;
      }
      try {
        const real = fs.realpathSync(rawRoot);
        const stat = fs.statSync(real);
        if (!stat.isDirectory()) {
          continue;
        }
        const key = normalizeForCompare(real, this.platform);
        if (!seen.has(key)) {
          seen.add(key);
          roots.push(stripTrailingSeparators(real));
        }
      } catch {
        // Non-existent configured roots cannot authorize any existing workspace.
      }
    }

    this.canonicalRoots = roots;
  }

  contains(root: string, candidate: string): boolean {
    return isPathWithinRoot(candidate, root, this.platform);
  }

  overlaps(a: string, b: string): boolean {
    return isPathWithinRoot(a, b, this.platform) || isPathWithinRoot(b, a, this.platform);
  }

  getAllowedWorkspaces(): string[] {
    return [...this.canonicalRoots];
  }

  /**
   * Resolves `workspacePath` via `fs.realpathSync` and verifies it is an existing
   * directory contained inside one of the canonicalized `allowedWorkspaces`.
   * Rejects non-existent paths, `..` traversal escaping root, and symlink escapes
   * with `WORKSPACE_NOT_ALLOWED`.
   */
  assertAllowed(workspacePath: string): string {
    if (typeof workspacePath !== "string" || workspacePath.trim().length === 0) {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        "Workspace path must be a non-empty string",
      );
    }

    if (this.canonicalRoots.length === 0) {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        `Workspace is not allowed because no valid allowedWorkspaces are configured: ${workspacePath}`,
      );
    }

    let realTarget: string;
    try {
      realTarget = stripTrailingSeparators(fs.realpathSync(workspacePath));
    } catch {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        `Workspace path does not exist or cannot be resolved: ${workspacePath}`,
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        `Workspace path cannot be inspected: ${workspacePath}`,
      );
    }

    if (!stat.isDirectory()) {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        `Workspace path is not a directory: ${workspacePath}`,
      );
    }

    const allowed = this.canonicalRoots.some((root) =>
      isPathWithinRoot(realTarget, root, this.platform),
    );
    if (!allowed) {
      throw new ZimoRpcError(
        "WORKSPACE_NOT_ALLOWED",
        `Workspace is outside allowedWorkspaces: ${workspacePath}`,
        {
          requested: workspacePath,
          resolved: realTarget,
        },
      );
    }

    return realTarget;
  }
}
