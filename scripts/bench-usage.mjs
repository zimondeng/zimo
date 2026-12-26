import { HostDatabase } from "../packages/host/dist/db/sqlite.js";
import assert from "node:assert/strict";

const db = new HostDatabase(":memory:");
try {
  db.raw.exec(`
    INSERT INTO runs VALUES ('r','goal','.','ACTIVE','0','0');
    INSERT INTO tasks(task_id,run_id,goal,workspace,status,created_at,updated_at)
      VALUES ('t','r','goal','.','READY','0','0');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
    INSERT INTO executions(dispatch_id,task_id,attempt,worker,role,mode,idempotency_key,status,started_at)
      SELECT i,'t',i,'codex','developer','read-only',i,'SUCCEEDED',printf('%03d',i) FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO events(event_id,dispatch_id,event_type,source,duration_ms,payload_json,created_at)
      SELECT i,1+(i-1)/250,CASE WHEN i%250 IN (0,249) THEN 'worker.finished' ELSE 'worker.progress' END,
        'host',i,json_object('model','m'||i),'0' FROM n;
  `);
  const rows = db.listExecutionsForUsage();
  assert.equal(rows.length, 200);
  for (const [i, row] of rows.entries()) {
    const seq = (200 - i) * 250;
    assert.equal(row.durationMs, seq);
    assert.equal(row.model, "m" + seq);
  }
  const times = Array.from({ length: 9 }, () => {
    const start = performance.now();
    db.listExecutionsForUsage();
    return performance.now() - start;
  });
  console.log("median ms", times.sort((a, b) => a - b)[4]);

  db.raw.exec("DELETE FROM events WHERE dispatch_id = '200' AND event_type = 'worker.finished'");
  const [missing] = db.listExecutionsForUsage({ limit: 1 });
  assert.equal(missing.dispatchId, "200");
  assert.equal(missing.durationMs, null);
  assert.equal(missing.model, null);
} finally {
  db.close();
}
