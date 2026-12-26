import fs from "node:fs";
import path from "node:path";

const DEFAULT_REPO = "zimondeng/zimo";

function parseArgs(argv) {
  const opts = {
    dir: path.resolve("release-dist"),
    repo: DEFAULT_REPO,
    channel: "stable",
    baseUrl: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") {
      opts.dir = path.resolve(argv[++i]);
    } else if (arg === "--repo") {
      opts.repo = argv[++i];
    } else if (arg === "--channel") {
      opts.channel = argv[++i];
    } else if (arg === "--base-url") {
      opts.baseUrl = argv[++i].replace(/\/+$/, "");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.dir)) {
    throw new Error(`Release directory does not exist: ${opts.dir}`);
  }

  const metaFiles = fs
    .readdirSync(opts.dir)
    .filter((name) => /^asset-.+\.json$/.test(name))
    .sort();

  if (metaFiles.length === 0) {
    throw new Error(`No asset-*.json metadata files found in ${opts.dir}`);
  }

  let version = null;
  let tag = null;
  const assets = {};
  const checksumLines = [];

  for (const name of metaFiles) {
    const fullPath = path.join(opts.dir, name);
    const meta = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    if (!meta.target || !meta.fileName || !meta.sha256 || !meta.archiveType || !meta.version || !meta.tag) {
      throw new Error(`Invalid asset metadata in ${fullPath}`);
    }
    if (version === null) {
      version = meta.version;
      tag = meta.tag;
    } else if (meta.version !== version || meta.tag !== tag) {
      throw new Error(
        `Version mismatch across asset metadata: expected ${version}/${tag}, found ${meta.version}/${meta.tag} in ${name}`,
      );
    }

    const url = opts.baseUrl ? `${opts.baseUrl}/${meta.fileName}` : meta.url;
    assets[meta.target] = {
      fileName: meta.fileName,
      url,
      sha256: String(meta.sha256).toLowerCase(),
      ...(typeof meta.size === "number" ? { size: meta.size } : {}),
      archiveType: meta.archiveType,
    };
  }

  const sortedAssets = {};
  for (const key of Object.keys(assets).sort()) {
    sortedAssets[key] = assets[key];
    checksumLines.push(`${assets[key].sha256}  ${assets[key].fileName}`);
  }

  const manifest = {
    schemaVersion: 1,
    version,
    tag,
    channel: opts.channel,
    publishedAt: new Date().toISOString(),
    minNodeMajor: 24,
    releaseNotesUrl: `https://github.com/${opts.repo}/releases/tag/${tag}`,
    assets: sortedAssets,
  };

  const manifestPath = path.join(opts.dir, "latest.json");
  const checksumsPath = path.join(opts.dir, "SHA256SUMS.txt");

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(checksumsPath, `${checksumLines.join("\n")}\n`, "utf8");

  console.log(`Generated ${manifestPath} (${Object.keys(sortedAssets).length} targets, version=${version})`);
  console.log(`Generated ${checksumsPath}`);
}

main();
