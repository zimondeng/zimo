const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const assert = require("node:assert/strict");

const scenario = process.env.ZIMO_BENCH_SCENARIO;
const mark = (kind, pid) => fs.writeFileSync(kind + "-" + pid + ".pid", "");
if (process.argv[2] === "helper") {
  process.stdin.resume();
  fs.writeFileSync(process.pid + ".ready", "");
  if (scenario === "success" || scenario === "slow")
    setTimeout(function finish() {
      // Keep short-lived peers observable until the sampler holds both process handles.
      if (fs.existsSync(process.pid + ".sampled") && fs.existsSync(process.ppid + ".sampled"))
        return process.stdin.destroy();
      setTimeout(finish, 5).unref();
    }, scenario === "slow" ? 150 : 30);
} else {
  const sessionId = String(process.pid);
  const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  const lines = createInterface({ input: process.stdin });
  let promptId;
  lines.on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize")
      return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") return send({ id, result: { sessionId } });
    if (method === "session/cancel") {
      assert.equal(params.sessionId, sessionId);
      if (scenario === "cancel") send({ id: promptId, result: { stopReason: "cancelled" } });
      return;
    }
    promptId = id;
    assert.equal(method, "session/prompt");
    assert.equal(params.sessionId, sessionId);
    const finish = () => {
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "accepted" },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
    };
    if (params.prompt[0].text.includes("warmup")) return finish();
    mark("worker", process.pid);
    const helper = spawn(process.execPath, [__filename, "helper"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    mark("helper", helper.pid);
    lines.once("close", () => helper.stdin.end());
    helper.once("exit", code => {
      if (scenario === "success" || scenario === "slow") {
        assert.equal(code, 0);
        finish();
      }
    });
  });
}
