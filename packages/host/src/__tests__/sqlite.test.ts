import { expect, it } from "vitest";
import { HostDatabase } from "../db/sqlite.js";
import { initializeHostSchema } from "../db/schema.js";

it("upgrades partial schemas before indexing and tolerates repeated startup", () => {
  const db = new HostDatabase(":memory:");
  try {
    db.raw.exec("DROP INDEX idx_sessions_task_used");
    for (const [table, column] of [["sessions", "last_used_at"], ["executions", "transport"],
      ["executions", "host_pid"], ["tasks", "original_prompt"], ["tasks", "budget_json"], ["tasks", "stop_reason"]]) {
      db.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    initializeHostSchema(db.raw);
    initializeHostSchema(db.raw);
    expect(db.listSessionsByTask("absent")).toEqual([]);
    expect(db.raw.prepare("PRAGMA index_info(idx_sessions_task_used)").all().map(r => r.name))
      .toEqual(["task_id", "last_used_at"]);
    db.raw.prepare("SELECT transport, host_pid FROM executions");
    db.raw.prepare("SELECT original_prompt, budget_json, stop_reason FROM tasks");
  } finally {
    db.close();
  }
});

it("restores transaction nesting and data after callback or commit failure", () => {
  const db = new HostDatabase(":memory:");
  try {
    db.raw.exec("CREATE TABLE log(id INTEGER PRIMARY KEY, parent REFERENCES log(id) DEFERRABLE INITIALLY DEFERRED)");
    const write = db.raw.prepare("INSERT INTO log VALUES (?, ?)");
    for (let depth = 0; depth <= 5; depth++) {
      function nested(n: number, fail: boolean): void {
        db.transaction(() => {
          write.run(n, n === 0 ? (fail ? null : -1) : n - 1);
          if (n) nested(n - 1, fail);
          else if (fail) throw new Error("abort");
        });
      }
      expect(() => nested(depth, true)).toThrow("abort");
      expect(() => nested(depth, false)).toThrow(/FOREIGN KEY/);
      db.transaction(() => {
        write.run(10, null);
        expect(() => nested(depth, true)).toThrow("abort");
        expect(db.raw.prepare("SELECT id FROM log").all()).toEqual([{ id: 10 }]);
        db.raw.exec("DELETE FROM log");
      });
    }
  } finally {
    db.close();
  }
});

it("orders each task's sessions by recency then insertion across updates and rollback", () => {
  const db = new HostDatabase(":memory:");
  try {
    db.raw.exec(`
      INSERT INTO runs VALUES ('r','goal','.','ACTIVE','0','0');
      INSERT INTO tasks(task_id,run_id,goal,workspace,status,created_at,updated_at)
        VALUES ('a','r','goal','.','READY','0','0'), ('b','r','goal','.','READY','0','0');
    `);
    const insert = db.raw.prepare(`INSERT INTO sessions(session_id,task_id,worker,status,created_at,updated_at,last_used_at)
      VALUES (?,?,'agy','ACTIVE','0','0',?)`);
    const ids = (task: string) => db.listSessionsByTask(task).map(s => s.sessionId);
    for (const a of [null, "1", "2"]) for (const b of [null, "1", "2"]) {
      db.raw.exec("DELETE FROM sessions");
      insert.run("first", "a", a);
      insert.run("other", "b", "3");
      insert.run("second", "a", b);
      const expected = (a ?? "") > (b ?? "") ? ["first", "second"] : ["second", "first"];
      expect(ids("a")).toEqual(expected);
      expect(() => db.transaction(() => {
        db.raw.exec("UPDATE sessions SET task_id='b' WHERE session_id='first'");
        expect(ids("a")).toEqual(["second"]);
        throw new Error("undo");
      })).toThrow("undo");
      expect(ids("a")).toEqual(expected);
      expect(ids("b")).toEqual(["other"]);
    }
  } finally {
    db.close();
  }
});
