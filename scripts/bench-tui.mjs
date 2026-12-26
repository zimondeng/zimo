import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const entry = fileURLToPath(new URL("../packages/runner/dist/bin/zimo.js", import.meta.url));
// Exercise the CLI's ProcessTerminal on pipes without requiring a platform PTY.
const tty = "data:text/javascript," + encodeURIComponent(
  "process.stdin.isTTY=true;Object.assign(process.stdout,{isTTY:true,columns:120,rows:36})");
const prompt = "zimoProbe718";
const reply = "zimoAnswer719";

async function measure() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zimo-tui-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const choices = [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: "stop" }];
    res.end("data: " + JSON.stringify({ choices }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    fs.mkdirSync(home);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      schemaVersion: 1, allowedWorkspaces: [workspace],
      runner: { provider: "local", model: "test-custom", api: "openai-completions",
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", apiKeyEnv: "LOCAL_KEY" },
    }));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
      HOME: root, USERPROFILE: root, ZIMO_HOME: home, LOCAL_KEY: "fake",
      ZIMO_DISABLE_AUTO_UPDATE: "1", ZIMO_NO_UPDATE_CHECK: "1", NO_PROXY: "127.0.0.1" };
    const start = performance.now();
    const child = spawn(process.execPath, ["--import", tty, entry, "--mock-workers"], {
      cwd: workspace, env, windowsHide: true, timeout: 15000,
    });
    let screen = "", errors = "";
    let typed, submitted, feedback, answered;
    child.stderr.setEncoding("utf8").on("data", data => { errors += data; });
    child.stdout.setEncoding("utf8").on("data", data => {
      screen += data;
      const visible = stripVTControlCharacters(screen);
      if (!typed && visible.includes("Ready. Ask Zimo")) {
        typed = performance.now();
        child.stdin.write(prompt);
      } else if (typed && !submitted && visible.includes(prompt)) {
        submitted = performance.now();
        child.stdin.write("\r");
      } else if (submitted && !answered) {
        if (visible.includes("you ›")) feedback ??= performance.now();
        if (visible.includes(reply)) {
          answered = performance.now();
          child.stdin.end("/quit\r");
        }
      }
    });
    const [code, signal] = await once(child, "close");
    assert.equal(code, 0, [signal, errors, stripVTControlCharacters(screen).slice(-1000)].join("\n"));
    assert(typed && submitted && feedback && answered && feedback <= answered);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].messages.at(-1), { role: "user", content: [{ type: "text", text: prompt }] });
    return { firstFrameMs: typed - start, inputReadyMs: submitted - start, echoMs: submitted - typed,
      feedbackMs: feedback - submitted, answerMs: answered - submitted, inputToAnswerMs: answered - typed };
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const rows = [];
for (let i = 0; i < (process.argv.includes("--smoke") ? 1 : 33); i++) {
  const row = await measure();
  if (!i) console.log(JSON.stringify({ first: row }));
  if (i >= 3) rows.push(row);
}
if (rows.length) {
  const summary = {};
  for (const key of Object.keys(rows[0])) {
    const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
    summary[key] = { p50: (sorted[14] + sorted[15]) / 2, p95: sorted[28] };
  }
  console.log(JSON.stringify({ samples: rows.length, summary }));
}
