import fs from "node:fs";
import path from "node:path";

export type SkillSource = "workspace" | "global" | "custom";

export interface LoadedSkill {
  name: string;
  description: string;
  filePath: string;
  source: SkillSource;
  body: string;
}

export interface DiscoverSkillsOptions {
  workspace: string;
  zimoHome: string;
  extraDirs?: readonly string[];
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Minimal dependency-free YAML frontmatter parser for SKILL.md files.
 * Extracts `name` and `description` (supports simple single-line and folded/literal blocks).
 */
export function parseSkillMarkdown(
  rawContent: string,
  fallbackName: string,
): { name: string; description: string; body: string } {
  const normalized = rawContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    const firstHeading = normalized
      .split("\n")
      .find((l) => l.trim().startsWith("#"))
      ?.replace(/^#+\s*/, "")
      .trim();
    return {
      name: fallbackName,
      description: firstHeading || `Skill loaded from ${fallbackName}`,
      body: normalized.trim(),
    };
  }

  const endIdx = normalized.indexOf("\n---\n", 4);
  const altEndIdx = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
  if (altEndIdx === -1) {
    return {
      name: fallbackName,
      description: `Skill loaded from ${fallbackName}`,
      body: normalized.trim(),
    };
  }

  const frontmatter = normalized.slice(4, altEndIdx);
  const body = normalized.slice(altEndIdx + 5).trim();
  const lines = frontmatter.split("\n");

  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1]!.toLowerCase();
    let value = match[2]!.trim();

    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const blockLines: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j]!;
        if (/^\s+\S/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i = j;
        } else if (nextLine.trim() === "") {
          i = j;
        } else {
          break;
        }
      }
      value = blockLines.join(value.startsWith(">") ? " " : "\n").trim();
    } else {
      value = unquoteYamlScalar(value);
    }

    if (key === "name" && value) {
      name = value;
    } else if (key === "description" && value) {
      description = value;
    }
  }

  return {
    name: (name || fallbackName).trim(),
    description: (description || `Skill: ${name || fallbackName}`).trim(),
    body,
  };
}

function scanSkillDir(
  dirPath: string,
  source: SkillSource,
  seen: Set<string>,
  results: LoadedSkill[],
): void {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  // Also support pointing directly at a folder containing SKILL.md.
  const directSkillFile = path.join(dirPath, "SKILL.md");
  if (fs.existsSync(directSkillFile) && fs.statSync(directSkillFile).isFile()) {
    try {
      const raw = fs.readFileSync(directSkillFile, "utf8");
      const parsed = parseSkillMarkdown(raw, path.basename(dirPath));
      const key = parsed.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          name: parsed.name,
          description: parsed.description,
          filePath: directSkillFile,
          source,
          body: parsed.body,
        });
      }
    } catch {
      // Skip unreadable skill file.
    }
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const candidateDir = path.join(dirPath, entry.name);
    const skillPath = path.join(candidateDir, "SKILL.md");
    if (!fs.existsSync(skillPath)) {
      continue;
    }
    try {
      if (!fs.statSync(skillPath).isFile()) {
        continue;
      }
      const raw = fs.readFileSync(skillPath, "utf8");
      const parsed = parseSkillMarkdown(raw, entry.name);
      const key = parsed.name.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      results.push({
        name: parsed.name,
        description: parsed.description,
        filePath: skillPath,
        source,
        body: parsed.body,
      });
    } catch {
      // Ignore unreadable individual skill directories.
    }
  }
}

/**
 * Discovers SKILL.md packages in precedence order (first match wins on duplicate name):
 *   1. `<workspace>/.zimo/skills/<name>/SKILL.md`
 *   2. `<workspace>/.agents/skills/<name>/SKILL.md`
 *   3. `<zimoHome>/skills/<name>/SKILL.md`
 *   4. Configured `extraDirs`
 */
export function discoverSkills(options: DiscoverSkillsOptions): LoadedSkill[] {
  const seen = new Set<string>();
  const results: LoadedSkill[] = [];

  const roots: Array<{ dir: string; source: SkillSource }> = [
    { dir: path.join(options.workspace, ".zimo", "skills"), source: "workspace" },
    { dir: path.join(options.workspace, ".agents", "skills"), source: "workspace" },
    { dir: path.join(options.zimoHome, "skills"), source: "global" },
    ...(options.extraDirs ?? []).map((dir) => ({
      dir: path.resolve(options.workspace, dir),
      source: "custom" as const,
    })),
  ];

  for (const root of roots) {
    scanSkillDir(root.dir, root.source, seen, results);
  }
  return results;
}

export function formatSkillsIndex(skills: readonly LoadedSkill[]): string {
  if (skills.length === 0) {
    return "";
  }
  const lines = [
    "## Available Skills (activate with /skill:<name>)",
    ...skills.map((s) => `- \`${s.name}\` [${s.source}]: ${s.description}`),
  ];
  return lines.join("\n");
}

export function formatActivatedSkills(skills: readonly LoadedSkill[]): string {
  if (skills.length === 0) {
    return "";
  }
  return skills
    .map(
      (s) =>
        `## Active Skill: ${s.name}\nSource: ${s.filePath}\n\n${s.body}`,
    )
    .join("\n\n");
}
