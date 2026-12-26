use super::*;
use rusqlite::params;
use std::time::Instant;

impl Host {
    pub fn backfill(&self, p: &Value) -> Result<Value> {
        let start = Instant::now();
        let dry = p["dryRun"] == true;
        let limit = p["limit"].as_i64().unwrap_or(i64::MAX);
        let (mut scanned, mut inserted, mut counts) = (0, 0, json!({}));
        for (kind, table, col, condition) in [
            ("task.created", "tasks", "task_id", "1"),
            ("plan.frozen", "approvals", "approval_id", "1"),
            (
                "approval.decided",
                "approvals",
                "approval_id",
                "decided_at IS NOT NULL",
            ),
            (
                "execution.result",
                "executions",
                "dispatch_id",
                "status IN ('SUCCEEDED','FAILED','CANCELLED','UNKNOWN')",
            ),
            (
                "event.error",
                "events",
                "event_id",
                "event_type='error' OR (event_type='permission.decided' AND status='DENIED')",
            ),
        ] {
            let prefix = if kind == "event.error" { "event" } else { kind };
            let sql = format!(
                "SELECT rowid AS cursor,{col} AS source,NOT EXISTS(SELECT 1 FROM memory_entries WHERE idempotency_key='l2:{prefix}:'||{table}.{col}) AS missing FROM {table} WHERE rowid>? AND ({condition}) ORDER BY rowid LIMIT ?"
            );
            let mut cursor = 0;
            let mut count = 0;
            while scanned < limit {
                let tx = if dry {
                    self.db.unchecked_transaction()?
                } else {
                    self.begin()?
                };
                let batch = self.rows(&sql, params![cursor, (limit - scanned).min(200)])?;
                if batch.is_empty() {
                    break;
                }
                for item in batch {
                    scanned += 1;
                    cursor = item["cursor"].as_i64().unwrap();
                    if item["missing"] != 1 {
                        continue;
                    }
                    if !dry {
                        self.legacy(kind, text(&item, "source")?)?;
                    }
                    count += 1;
                }
                tx.commit()?;
            }
            if count > 0 {
                counts[kind] = json!(count);
                inserted += count;
            }
        }
        Ok(
            json!({"dryRun":dry,"scanned":scanned,"inserted":inserted,"skipped":scanned-inserted,"byKind":counts,"durationMs":start.elapsed().as_millis()}),
        )
    }

    fn legacy(&self, kind: &str, key: &str) -> Result<()> {
        let mut ctx=match kind{
            "event.error"=>self.one("SELECT e.*,t.workspace FROM events e LEFT JOIN tasks t USING(task_id) WHERE event_id=?",[key])?,
            "execution.result"=>self.one("SELECT e.*,t.run_id FROM executions e JOIN tasks t USING(task_id) WHERE dispatch_id=?",[key])?,
            "plan.frozen"|"approval.decided"=>self.one("SELECT a.*,t.run_id,t.workspace FROM approvals a JOIN tasks t USING(task_id) WHERE approval_id=?",[key])?,
            _=>self.task(key)?
        };
        ctx["entryTime"] = ctx[match kind {
            "approval.decided" => "decidedAt",
            "execution.result" => "endedAt",
            _ => "createdAt",
        }]
        .clone();
        let status = ctx["status"].as_str().unwrap_or_default();
        match kind {
            "event.error" => {
                let mut metadata = ctx["payload"].clone();
                storage::redact(&mut metadata, 0);
                self.remember(
                    &ctx,
                    kind,
                    key,
                    text(&ctx, "eventType")?,
                    &metadata.to_string(),
                    metadata,
                )
            }
            "task.created" => self.remember(
                &ctx,
                kind,
                key,
                text(&ctx, "goal")?,
                text(&ctx, "goal")?,
                json!({"constraints":ctx["constraints"],"acceptance":ctx["acceptance"]}),
            ),
            "approval.decided" => self.remember(
                &ctx,
                kind,
                key,
                status,
                ctx["comment"].as_str().unwrap_or(status),
                json!({"decidedBy":ctx["decidedBy"]}),
            ),
            _ => {
                let plan = kind == "plan.frozen";
                let art = self.one(
                    "SELECT * FROM artifacts WHERE task_id=? AND artifact_id=?",
                    params![
                        text(&ctx, "taskId")?,
                        ctx[if plan {
                            "artifactId"
                        } else {
                            "outputArtifactId"
                        }]
                        .as_str()
                    ],
                )?;
                let mut content = self.preview(&art, 65536).unwrap_or_default();
                let mut metadata = json!({});
                let title = if plan {
                    format!("Plan v{}", ctx["planVersion"])
                } else {
                    let err=self.one("SELECT * FROM artifacts WHERE task_id=? AND producer=? AND kind='stderr' LIMIT 1",params![text(&ctx,"taskId")?,format!("{}:{key}",text(&ctx,"worker")?)])?;
                    let stderr = self.preview(&err, 8192).unwrap_or_default();
                    if content.is_empty() {
                        content = ctx["errorMessage"].as_str().unwrap_or(&stderr).into()
                    }
                    let evt=self.one("SELECT payload_json FROM events WHERE dispatch_id=? AND event_type='worker.finished' ORDER BY seq DESC LIMIT 1",[key])?;
                    if evt["payload"].is_object() {
                        metadata = evt["payload"].clone()
                    }
                    metadata["stderr"] = json!(stderr);
                    metadata["status"] = json!(status);
                    format!("{} {status}", text(&ctx, "worker")?)
                };
                self.remember(&ctx, kind, key, &title, &content, metadata)
            }
        }
    }
}
