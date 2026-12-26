export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function isValidSemver(value: string): boolean {
  if (!value || value.length > 128) {
    return false;
  }
  return SEMVER_RE.test(value);
}

export function normalizeVersionInput(raw: string): string {
  const trimmed = raw.trim().replace(/^[vV]/, "");
  if (!isValidSemver(trimmed)) {
    throw new Error(`Invalid semantic version: "${raw}"`);
  }
  return trimmed;
}

function parseSemver(version: string): ParsedSemver {
  if (!isValidSemver(version)) {
    throw new Error(`Invalid semantic version: "${version}"`);
  }
  const dashIdx = version.indexOf("-");
  const core = dashIdx === -1 ? version : version.slice(0, dashIdx);
  const pre = dashIdx === -1 ? "" : version.slice(dashIdx + 1);
  const parts = core.split(".");
  return {
    major: Number.parseInt(parts[0]!, 10),
    minor: Number.parseInt(parts[1]!, 10),
    patch: Number.parseInt(parts[2]!, 10),
    prerelease: pre ? pre.split(".") : [],
  };
}

const NUMERIC_RE = /^\d+$/;

function comparePrereleaseIdentifiers(a: string, b: string): -1 | 0 | 1 {
  if (a === b) {
    return 0;
  }
  const aIsNum = NUMERIC_RE.test(a);
  const bIsNum = NUMERIC_RE.test(b);
  if (aIsNum && bIsNum) {
    const an = BigInt(a);
    const bn = BigInt(b);
    return an < bn ? -1 : an > bn ? 1 : 0;
  }
  // SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric.
  if (aIsNum) {
    return -1;
  }
  if (bIsNum) {
    return 1;
  }
  return a < b ? -1 : 1;
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) {
    return pa.major < pb.major ? -1 : 1;
  }
  if (pa.minor !== pb.minor) {
    return pa.minor < pb.minor ? -1 : 1;
  }
  if (pa.patch !== pb.patch) {
    return pa.patch < pb.patch ? -1 : 1;
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) {
    return 0;
  }
  // A version without prerelease has higher precedence than one with prerelease.
  if (aPre.length === 0) {
    return 1;
  }
  if (bPre.length === 0) {
    return -1;
  }

  const minLen = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < minLen; i += 1) {
    const cmp = comparePrereleaseIdentifiers(aPre[i]!, bPre[i]!);
    if (cmp !== 0) {
      return cmp;
    }
  }

  if (aPre.length === bPre.length) {
    return 0;
  }
  return aPre.length < bPre.length ? -1 : 1;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0;
}
