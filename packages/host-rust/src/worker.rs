use super::*;
use rusqlite::params;
use tasks::{mismatch, state};

fn unavailable() -> Value {
    json!({"inputTokens":null,"outputTokens":null,"cacheTokens":null,"costUsd":null,"source":"unavailable","reason":"No measured usage"})
}

impl Host {
    pub fn dispatch(&mut self, p: &Value) -> Result<Value> {
        let prompt = p["prompt"]
            .as_str()
            .or(p["handoff"]["goal"].as_str())
            .or(p["deltaPrompt"].as_str())
            .ok_or_else(|| invalid("Missing prompt"))?;
        let t = text(p, "taskId")?;
        let worker = text(p, "worker")?;
        let role = text(p, "role")?;
        let mode = text(p, "mode")?;
        let key = text(p, "idempotencyKey")?;
        let tx = self.begin()?;
        let task = self.task(t)?;
        let ws = self.workspace(text(p, "workspace")?)?;
        if !ws.starts_with(self.workspace(text(&task, "workspace")?)?) {
            return Err(mismatch());
        }
        let existing = self.one("SELECT * FROM executions WHERE idempotency_key=?", [key])?;
        if !existing.is_null() {
            if ["taskId", "worker", "role", "mode"]
                .iter()
                .any(|&k| p[k] != existing[k])
                || existing["workspace"] != json!(ws)
            {
                return Err(Failure(
                    "DUPLICATE_DISPATCH",
                    "Key belongs to a different request".into(),
                ));
            }
            return Ok(
                json!({"dispatchId":existing["dispatchId"],"taskId":t,"sessionId":existing["sessionId"],"attempt":existing["attempt"],"worker":worker,"status":existing["status"],"idempotentHit":true,"startedAt":existing["startedAt"]}),
            );
        }
        self.idle(t)?;
        let version = task["planVersion"].as_i64().ok_or_else(state)?;
        if version > 0 && p.get("planVersion").is_some_and(|v| v != version) {
            return Err(mismatch());
        }
        let mut approval = None;
        if mode == "workspace-write" && (version > 0 || p["requireApproval"] == true) {
            let required = || Failure("APPROVAL_REQUIRED", "Approved plan required".into());
            let k = p["approvalId"].as_str().ok_or_else(required)?;
            let a = self.one("SELECT * FROM approvals WHERE approval_id=?", [k])?;
            self.verify_plan(&task, &a, p)?;
            if a["expiresAt"].as_str().is_some_and(|s| s <= now().as_str()) {
                self.db.execute("UPDATE approvals SET status='EXPIRED' WHERE approval_id=? AND status IN ('APPROVED','PENDING')",[k])?;
                tx.commit()?;
                return Err(mismatch());
            }
            if a["status"] == "PENDING" {
                return Err(required());
            }
            let action = text(&a, "action")?;
            if a["status"] != "APPROVED"
                || !(action.starts_with("approve_plan")
                    || matches!(
                        action,
                        "workspace-write" | "approve_rework" | "approve_edit"
                    ))
            {
                return Err(mismatch());
            }
            approval = Some(k);
        }
        if !matches!(task["status"].as_str(), Some("READY" | "REVIEW")) {
            return Err(state());
        }
        if !self.mock
            || p["useWorktree"] == true
            || p["sessionPolicy"] == "require_resume"
            || !p["dependsOn"].is_null()
            || !task["budget"].is_null()
            || !self
                .one("SELECT 1 FROM task_worktrees WHERE task_id=?", [t])?
                .is_null()
        {
            return Err(unsupported("Unsupported dispatch configuration"));
        }
        if mode == "workspace-write" {
            for rec in self.rows("SELECT workspace FROM executions WHERE mode='workspace-write' AND status IN ('STARTING','RUNNING')",[])?{
                let other=Path::new(text(&rec,"workspace")?);
                if ws.starts_with(other)||other.starts_with(&ws){return Err(Failure("WORKSPACE_WRITE_CONFLICT","Workspace already has a writer".into()))}
            }
        }
        let attempt: i64 = self.db.query_row(
            "SELECT coalesce(max(attempt),0)+1 FROM executions WHERE task_id=?",
            [t],
            |r| r.get(0),
        )?;
        let (dispatch, session, at) = (id("disp"), id("sess"), now());
        self.db.execute("INSERT INTO sessions(session_id,task_id,worker,status,created_at,updated_at,workspace,role,mode,transport,last_used_at) VALUES(?,?,?,'ACTIVE',?,?,?,?,?,'mock',?)",params![session,t,worker,at,at,ws.to_str(),role,mode,at])?;
        self.db.execute("INSERT INTO executions(dispatch_id,task_id,session_id,attempt,worker,transport,role,mode,plan_version,approval_id,idempotency_key,host_pid,workspace,status,started_at,session_reused) VALUES(?,?,?,?,?,'mock',?,?,?,?,?,?,?,'RUNNING',?,0)",params![dispatch,t,session,attempt,worker,role,mode,version,approval,key,std::process::id(),ws.to_str(),at])?;
        self.db.execute(
            "UPDATE approvals SET status='CONSUMED' WHERE approval_id=?",
            [approval],
        )?;
        self.db.execute(
            "UPDATE tasks SET status='RUNNING',version=version+1,updated_at=? WHERE task_id=?",
            params![at, t],
        )?;
        let ctx = json!({"runId":task["runId"],"taskId":t,"dispatchId":dispatch,"sessionId":session,"worker":worker,"role":role,"workspace":ws,"mode":mode,"attempt":attempt,"startedAt":at,"status":"RUNNING","idempotentHit":false});
        self.remember(
            &ctx,
            "dispatch.prompt",
            &dispatch,
            role,
            prompt,
            json!({"mode":mode}),
        )?;
        tx.commit()?;
        self.emit(
            &ctx,
            "worker.started",
            "RUNNING",
            json!({"worker":worker,"role":role,"mode":mode,"transport":"mock"}),
        )?;
        let output = format!(
            "[mock:{worker}] completed {role} task for prompt: {}",
            prompt.chars().take(120).collect::<String>()
        );
        self.pending.push((ctx.clone(), output));
        Ok(ctx)
    }
    pub fn finish(&self, mut ctx: Value, output: String) -> Result<()> {
        let tx = self.begin()?;
        let t = text(&ctx, "taskId")?;
        let worker = text(&ctx, "worker")?;
        let dispatch = text(&ctx, "dispatchId")?;
        let session = text(&ctx, "sessionId")?;
        let producer = format!("{worker}:{dispatch}");
        let usage = unavailable();
        let at = now();
        let mut artifacts = vec![];
        for (kind, file, body) in [
            ("stdout", "stdout.log", output.as_str()),
            ("stderr", "stderr.log", ""),
            ("output", "output.txt", output.as_str()),
        ] {
            artifacts.push(self.artifact(&ctx, kind, 1, file, body, &producer)?);
        }
        let out = text(&artifacts[2], "artifactId")?;
        self.db.execute("UPDATE executions SET status='SUCCEEDED',exit_code=0,outcome='completed',output_artifact_id=?,usage_json=?,ended_at=? WHERE dispatch_id=?",params![out,usage,at,dispatch])?;
        self.db.execute("UPDATE sessions SET native_session_id=?,updated_at=?,last_used_at=? WHERE session_id=?",params![id("mock"),at,at,session])?;
        self.db.execute(
            "UPDATE tasks SET status=?,updated_at=?,version=version+1 WHERE task_id=?",
            params![
                if ctx["mode"] == "workspace-write" {
                    "REVIEW"
                } else {
                    "READY"
                },
                at,
                t
            ],
        )?;
        self.remember(
            &ctx,
            "execution.result",
            dispatch,
            "SUCCEEDED",
            &output,
            json!({"outputArtifactId":out}),
        )?;
        tx.commit()?;
        for art in &artifacts {
            self.emit(&ctx,"artifact.registered","SUCCEEDED",json!({"artifactRef":art["artifactId"],"kind":art["kind"],"locator":art["locator"],"sha256":art["sha256"],"sizeBytes":art["sizeBytes"]}))?;
        }
        let payload = json!({"worker":worker,"role":ctx["role"],"mode":ctx["mode"],"exitCode":0,"outputArtifactId":out});
        ctx["usage"] = usage;
        self.emit(&ctx, "worker.finished", "SUCCEEDED", payload)
    }
    pub fn read_result(&self, p: &Value) -> Result<Value> {
        let (t, d) = (p["taskId"].as_str(), p["dispatchId"].as_str());
        if t.is_none() && d.is_none() {
            return Err(invalid("Missing task or dispatch"));
        }
        let mut rec=self.one("SELECT e.*,s.native_session_id FROM executions e LEFT JOIN sessions s USING(session_id) WHERE (?1 IS NULL OR e.task_id=?1) AND (?2 IS NULL OR e.dispatch_id=?2) ORDER BY attempt DESC LIMIT 1",params![t,d])?;
        if rec.is_null() {
            return Err(invalid("No matching execution"));
        }
        let producer = format!("{}:{}", text(&rec, "worker")?, text(&rec, "dispatchId")?);
        for (kind, key) in [
            ("stdout", "stdoutRef"),
            ("stderr", "stderrRef"),
            ("output", "outputRef"),
            ("diff", "diffRef"),
            ("test_result", "testResultRef"),
        ] {
            rec[key] = self.one(
                "SELECT * FROM artifacts WHERE task_id=? AND producer=? AND kind=? LIMIT 1",
                params![text(&rec, "taskId")?, producer, kind],
            )?;
        }
        rec["outputText"] = if rec["outputRef"].is_null() {
            Value::Null
        } else {
            json!(self.contents(&rec["outputRef"])?)
        };
        rec["summary"] = json!(
            rec["outputText"]
                .as_str()
                .map(|s| s.chars().take(500).collect::<String>())
        );
        if rec["usage"].is_null() {
            rec["usage"] = unavailable()
        }
        Ok(rec)
    }
}
