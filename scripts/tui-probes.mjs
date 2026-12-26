import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";

// Benchmark-only preload. Instrument the built modules in memory, never on disk.
const entry = path.basename(process.argv[1]);
if (!["zimo.js", "zimo-host.js"].includes(entry) || !process.env.ZIMO_HOME) {
  throw new Error("Use bench-tui.mjs --phases to load these probes");
}
const host = entry === "zimo-host.js";
const marks = { preload: performance.now() };
globalThis.zimoBenchMark = key => {
  marks[key] ??= performance.now();
  if (key === "ready") marks.memory = process.memoryUsage();
};
const probes = new Map();
function probe(file, statement, before, after) {
  const url = new URL("../packages/" + file, import.meta.url).href;
  if (!probes.has(url)) probes.set(url, []);
  const mark = key => key ? 'globalThis.zimoBenchMark("' + key + '");' : "";
  probes.get(url).push([statement, mark(before) + statement + mark(after)]);
}

if (host) {
  probe("host/dist/bin/zimo-host.js", "redirectConsoleToStderr();", "main");
  probe("host/dist/bin/zimo-host.js", "const hostService = createHostService(", "service");
  probe("host/dist/control/host-service.js", "this.db = new HostDatabase(", "db");
  probe("host/dist/control/host-service.js", "this.memoryStore = new MemoryStore(", "dbDone");
  probe("host/dist/db/sqlite.js", "initializeHostSchema(this.db);", "schema", "schemaDone");
  probe("host/dist/bin/zimo-host.js", "server.start();", null, "ready");
} else {
  probe("runner/dist/cli/entry.js", 'const { runCommand } = await import("./zimo.js");', "load", "loaded");
  probe("runner/dist/tui/zimo-tui.js", "this.superagent = new SuperagentRunner(", "agent");
  probe("runner/dist/superagent/superagent-runner.js", "this.store = new SuperagentSessionStore(dbPath);", "store", "storeDone");
  probe("runner/dist/tui/zimo-tui.js", "await this.superagent.init();", "init", "initialized");
  probe("runner/dist/rpc/host-client.js", "const child = spawn(command, args,", "spawn");
  probe("runner/dist/superagent/superagent-runner.js", "const next = res.contentMd", "brief");
  probe("runner/dist/superagent/superagent-runner.js", "this.recoveryAuditError = null;", "recovered");
  probe("runner/dist/tui/zimo-tui.js", "this.tui.start();", null, "ready");
}
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!probes.has(url)) return result;
    let source = result.source.toString();
    for (const [target, replacement] of probes.get(url)) {
      if (source.split(target).length !== 2) throw new Error("Check probe in " + url + ": " + target);
      source = source.replace(target, replacement);
    }
    return { ...result, source };
  },
});
process.on("exit", () => fs.writeFileSync(path.join(process.env.ZIMO_HOME,
  host ? "host.json" : "runner.json"), JSON.stringify(marks), { flag: "wx" }));
