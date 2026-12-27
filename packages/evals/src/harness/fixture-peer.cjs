const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const lines = input => require("node:readline").createInterface({ input });
const assert = require("node:assert/strict");
let sessionId;
lines(process.stdin).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/load" && process.env.REJECT_RESUME === "1")
    return send({ id, error: { code: -32000, message: "load rejected" } });
  if (method === "session/new" || method === "session/load") {
    sessionId = params.sessionId ?? require("node:crypto").randomUUID();
    return send({ id, result: { sessionId } });
  }
  assert.equal(method, "session/prompt");
  assert.equal(params.sessionId, sessionId);
  const socket = require("node:net").connect(process.env.FIXTURE_PIPE);
  socket.write(JSON.stringify({ pid: process.pid, workspace: process.cwd(), prompt: params.prompt[0].text, nativeSessionId: sessionId }) + "\n");
  lines(socket).once("line", async line => {
    const { outputText, chunks, usage, hang, delayMs, exitCode } = JSON.parse(line);
    if (typeof delayMs === "number" && delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    if (Array.isArray(chunks)) {
      for (const text of chunks) {
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      }
    } else if (typeof outputText === "string") {
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outputText } } } });
    }
    if (typeof exitCode === "number" && exitCode !== 0) process.exit(exitCode);
    if (hang) return;
    send({ id, result: { stopReason: "end_turn", usage } });
  });
});
