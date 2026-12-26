import assert from "node:assert/strict";
import { HostDatabase } from "../packages/host/dist/db/sqlite.js";

const db = new HostDatabase(":memory:");
try {
  db.raw.exec(`
    INSERT INTO runs VALUES ('r','goal','.','ACTIVE','0','0');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO tasks(task_id,run_id,goal,workspace,status,created_at,updated_at)
      SELECT i,'r','goal','.','READY','0','0' FROM n;
    INSERT INTO sessions(session_id,task_id,worker,status,created_at,updated_at,last_used_at)
      SELECT task_id,task_id,'codex','ACTIVE','0','0','1' FROM tasks;
  `);
  const ids = Array.from({ length: 50 }, (_, i) => String(1 + i * 997));
  function batch() {
    return ids.map(id => db.listSessionsByTask(id));
  }
  const expected = batch();
  assert.deepEqual(expected.map(rows => rows.map(s => s.sessionId)), ids.map(id => [id]));
  function median() {
    const times = Array.from({ length: 9 }, () => {
      const start = performance.now();
      const rows = batch();
      const elapsed = performance.now() - start;
      assert.deepEqual(rows, expected);
      return elapsed;
    });
    return times.sort((a, b) => a - b)[4];
  }
  const indexed = median();
  db.raw.exec("DROP INDEX idx_sessions_task_used");
  const scan = median();
  console.log("50 task lookups, median ms", { scan, indexed, speedup: scan / indexed });
} finally {
  db.close();
}
