import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as catalog from "../agent/builtin-models.js";
import { ZimoConfigSchema } from "@zimo/protocol";
import { HostClient, PiRunner, editModelRoute, buildRunnerTools, loadZimoConfig, resolveModelChoice,
  resolvePiProvider, runParallelDirectWorkflow, runZimoCli, selectWorkerForRole } from "../index.js";

const sample = fs.readFileSync(new URL("../../../../docs/model-routes.example.json", import.meta.url), "utf8");
const { modelRoutes } = ZimoConfigSchema.parse(JSON.parse(sample));

it("skips the catalog only when a gateway URL is configured", () => {
  const config = { provider: "openai", model: "gpt-4o", apiKeyEnv: "LOCAL",
    apiKeyConfigured: false, source: "config" as const };
  const load = vi.spyOn(catalog, "builtinModels");
  try {
    const baseUrl = "http://127.0.0.1:11434/v1";
    expect(resolvePiProvider({ ...config, baseUrl }, {}).model.baseUrl).toBe(baseUrl);
    expect(load).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
  }
  const builtin = resolvePiProvider(config, {});
  expect(builtin.isCustomGateway).toBe(false);
  expect(builtin.model.id).toBe(config.model);
  const custom = resolvePiProvider({ ...config, provider: "deepseek", api: "openai-completions", model: "custom" }, {});
  expect(custom.isCustomGateway).toBe(true);
  expect(custom.model.baseUrl).toBe(builtin.models.getProvider("deepseek")?.baseUrl);
});

it("routes by task and candidate through Host, with independent brain settings", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-routes-"));
  const client = new HostClient({ zimoHome: home, allowedWorkspaces: [home], mockWorkers: true });
  try {
    fs.writeFileSync(path.join(home, "config.json"), sample);
    const config = loadZimoConfig({ zimoHome: home, env: {} });
    const runner = new PiRunner({ hostClient: client, config, env: {} });
    expect(runner.getModel().reasoning).toBe(true);
    expect(runner["agent"].state.thinkingLevel).toBe("medium");
    const backup = resolveModelChoice("backup", { loadedConfig: config,
      env: { ZIMO_LLM_API_KEY: "primary", XAI_API_KEY: "secondary" } });
    expect(resolveModelChoice("primary", { loadedConfig: config, env: {} }).rawRunner.model).toBe("gpt-6.3-astra");
    expect(backup.apiKey).toBe("secondary");
    expect(resolveModelChoice("backup", { loadedConfig: config, env: { ZIMO_LLM_API_KEY: "primary" } }).apiKey).toBeNull();
    expect(backup.runnerConfig.model).toBe("grok-4.7");

    const { workers } = await client.listWorkers();
    const available = workers.filter(w => w.name !== "codex");
    expect(selectWorkerForRole(available, "developer", undefined, false, { modelRoutes }).target)
      .toEqual({ model: "agy-neon", effort: "high" });
    const cooling = workers.map(w => w.name === "agy" ?
      { ...w, modelCooldowns: [{ model: "agy-helium", until: "later" }] } : w);
    const route = { modelRoutes, complexity: "simple" as const };
    expect(selectWorkerForRole(cooling, "developer", undefined, false, route)).toMatchObject({
      fallbackUsed: true, target: { model: "agy-hydrogen", effort: "xhigh" },
    });
    expect(selectWorkerForRole(cooling, "developer", undefined, false, { ...route, candidate: 1 }).worker).toBeNull();
    const dispatch = buildRunnerTools(client, { modelRoutes }).find(t => t.name === "dispatch_task")!;
    const { taskId } = await client.createTask({ workspace: home, goal: "check" });
    const params = { taskId, workspace: home, role: "developer", complexity: "simple",
      mode: "read-only", prompt: "check" };
    await dispatch.execute("call", { ...params, candidate: 2 });
    expect((await client.queryTask({ taskId })).sessions?.[0]).toMatchObject({
      worker: "agy", target: { model: "agy-hydrogen", effort: "xhigh" },
    });
    await dispatch.execute("invalid", { ...params, candidate: 4 });
    expect((await client.queryTask({ taskId })).executions).toHaveLength(1);
    expect((await client.usageSummary({ taskId })).recentExecutions[0]?.target)
      .toEqual({ model: "agy-hydrogen", effort: "xhigh" });
    let output = "";
    const exit = await runZimoCli(["run", "check", "--direct", "--workflow", "single",
      "--role", "developer", "--complexity", "simple", "--candidate", "2",
      "--mock-workers", "--workspace", home, "--zimo-home", home, "--json"], {
      env: { ZIMO_ALLOWED_WORKSPACES: home },
      stdout: { write: chunk => { output += String(chunk); return true; } },
    });
    expect(exit).toBe(0);
    editModelRoute(config, "simple agy/one@medium agy/one@high");
    expect(() => editModelRoute(config, "simple agy/one@typo")).toThrow();
    const reload = () => loadZimoConfig({ zimoHome: home, env: {} }).config;
    expect(reload().modelRoutes?.simple?.map(c => c.effort)).toEqual(["medium", "high"]);
    editModelRoute(config, "simple clear");
    expect(reload().modelRoutes?.simple).toBeUndefined();
    expect(reload().modelRoutes?.planner).toEqual(modelRoutes?.planner);
    expect(JSON.parse(output)).toMatchObject({ workerUsed: "agy",
      target: { model: "agy-hydrogen", effort: "xhigh" } });
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("keeps parallel planners on distinct models and routes the review separately", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-planners-"));
  const client = new HostClient({ zimoHome: home, allowedWorkspaces: [home], mockWorkers: true });
  try {
    const report = await runParallelDirectWorkflow(client, {
      workspace: home, modelRoutes: { ...modelRoutes, reviewer: [{ worker: "claude", model: "review", effort: "high" }] },
      branches: [1, 2, 3].map(candidate => ({
        id: "proposal-" + candidate, role: "planner", candidate, prompt: "Plan the migration",
      })),
      synthesize: { role: "reviewer", prompt: "Compare risks and recommend one plan" },
    });
    expect(report.status).toBe("SUCCEEDED");
    expect(report.branches.map(b => b.target?.model)).toEqual(["gpt-6.3-astra", "agy-neon", "agy-carbon"]);
    expect(report.synthesis).toMatchObject({ mode: "read-only", target: { model: "review", effort: "high" } });
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("rejects malformed targets and empty routes", () => {
  for (const simple of [[], [{ worker: "agy", model: "--flag" }],
    [{ worker: "agy", model: "test", effort: "unknown" }]]) {
    expect(ZimoConfigSchema.safeParse({ modelRoutes: { simple } }).success).toBe(false);
  }
});

it("sends custom model effort on the wire without downgrading xhigh", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-pi-wire-"));
  const bodies: unknown[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No local port");
    for (const effort of ["medium", "xhigh"] as const) {
      const env = { LOCAL: "fake" };
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ runner: {
        provider: "local", model: "test-custom", effort, api: "openai-responses",
        baseUrl: "http://127.0.0.1:" + addr.port + "/v1", apiKeyEnv: "LOCAL",
      } }));
      const config = loadZimoConfig({ zimoHome: home, env });
      await new PiRunner({ hostClient: new HostClient(), config, env }).prompt("test");
      expect(bodies.at(-1)).toMatchObject({ model: "test-custom", reasoning: { effort } });
    }
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
