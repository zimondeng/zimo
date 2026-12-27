use super::*;
use rusqlite::params;
use tasks::{mismatch, state};

fn unavailable() -> Value {
    json!({"inputTokens":null,"outputTokens":null,"cacheTokens":null,"costUsd":null,"source":"unavailable","reason":"No measured usage"})
}

impl Host {
    fn prompt(&self, p: &Value, task: &Value, reused: bool) -> Result<String> {
        if reused && let Some(delta) = p["deltaPrompt"].as_str() {
            return Ok(delta.into());
        }
        let h = &p["handoff"];
        let original = task["originalPrompt"]
            .as_str()
            .unwrap_or(text(task, "goal")?);
        if h.is_null() {
            if let Some(s) = p["prompt"].as_str() {
                return Ok(s.into());
            }
            let plan = self.one(
                "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' AND version=?",
                params![text(task, "taskId")?, task["planVersion"].as_i64()],
            )?;
            let summary = if plan.is_null() {
                String::new()
            } else {
                self.contents(&plan)?.chars().take(800).collect()
            };
            return Ok(format!(
                "{original}\nFrozen planVersion={} {summary}\n{}",
                task["planVersion"],
                text(p, "deltaPrompt")?
            ));
        }
        let mut sections = vec![];
        if let Some(s) = p["prompt"].as_str()
            && p["prompt"] != h["goal"]
        {
            sections.push(s.trim().into())
        }
        sections.push(format!("Goal:\n{}", text(h, "goal")?));
        if let Some(v) = h.get("planVersion") {
            sections.push(format!("Plan Version: v{v}"))
        }
        if let Some(s) = h["planSummary"].as_str()
            && h["planSummary"] != h["context"]
        {
            sections.push(format!("Plan Summary:\n{s}"))
        }
        for (key, label) in [
            ("constraints", "Constraints"),
            ("acceptanceCriteria", "Acceptance Criteria"),
            ("artifactRefs", "Referenced Artifacts"),
        ] {
            if let Some(items) = h[key].as_array()
                && !items.is_empty()
            {
                sections.push(format!(
                    "{label}:\n- {}",
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n- ")
                ));
            }
        }
        if let Some(s) = h["context"].as_str() {
            sections.push(format!("Context:\n{s}"))
        }
        let full = sections.join("\n\n");
        Ok(if full.contains(original) {
            full
        } else {
            format!("Original User Request (verbatim):\n{original}\n\n{full}")
        })
    }

    pub fn message(&mut self, p: &Value) -> Result<Value> {
        let session = self.one(
            "SELECT * FROM sessions WHERE task_id=? AND session_id=?",
            params![text(p, "taskId")?, text(p, "sessionId")?],
        )?;
        if session.is_null()
            || session["nativeSessionId"].is_null()
            || p.get("mode").is_some_and(|m| m != &session["mode"])
        {
            return Err(unsupported("Incompatible session scope"));
        }
        let mut req = json!({"taskId":p["taskId"],"workspace":session["workspace"],"worker":session["worker"],"role":session["role"],"mode":session["mode"],"prompt":p["prompt"],"idempotencyKey":p["idempotencyKey"],"preferredSessionId":p["sessionId"],"sessionPolicy":"require_resume"});
        for k in ["approvalId", "planVersion", "timeoutMs"] {
            if let Some(v) = p.get(k) {
                req[k] = v.clone()
            }
        }
        if let Some(target) = session.get("target") {
            req["target"] = target.clone()
        }
        self.dispatch(&req, true, None)
    }

    pub fn dispatch(
        &mut self,
        p: &Value,
        message: bool,
        queued: Option<&queue::Queued>,
    ) -> Result<Value> {
        if p["prompt"].is_null() && p["handoff"].is_null() && p["deltaPrompt"].is_null() {
            return Err(invalid("Missing prompt"));
        }
        let t = text(p, "taskId")?;
        let worker = text(p, "worker")?;
        let role = text(p, "role")?;
        let mode = text(p, "mode")?;
        let key = text(p, "idempotencyKey")?;
        if let Some(q) = self
            .queued
            .iter()
            .find(|q| q.params["idempotencyKey"] == key)
        {
            if ["taskId", "worker", "role", "mode", "target", "workspace"]
                .iter()
                .any(|&k| q.params[k] != p[k])
            {
                return Err(Failure(
                    "DUPLICATE_DISPATCH",
                    "Key belongs to another queued request".into(),
                ));
            }
            let mut result = q.ticket.clone();
            result["idempotentHit"] = json!(true);
            return Ok(result);
        }
        let tx = self.begin()?;
        let task = self.task(t)?;
        if queued.is_some_and(|q| q.version != task["version"]) {
            return Err(state());
        }
        let stored = self.worktree(t)?;
        let ws = if message && !stored.is_null() && p["workspace"] == stored["effectiveWorkspace"] {
            self.ownership(&stored)?;
            self.workspace(text(&task, "workspace")?)?
        } else {
            self.workspace(text(p, "workspace")?)?
        };
        if queued.is_some_and(|q| ws != q.workspace)
            || !ws.starts_with(self.workspace(text(&task, "workspace")?)?)
        {
            return Err(mismatch());
        }
        let existing = self.one("SELECT e.*,s.target_json,s.native_session_id FROM executions e LEFT JOIN sessions s USING(session_id) WHERE e.idempotency_key=?", [key])?;
        if !existing.is_null() {
            if ["taskId", "worker", "role", "mode"]
                .iter()
                .any(|&k| p[k] != existing[k])
                || (existing["workspace"] != json!(ws)
                    && existing["workspace"] != stored["effectiveWorkspace"])
                || existing["target"] != p["target"]
                || (message && existing["sessionId"] != p["preferredSessionId"])
            {
                return Err(Failure(
                    "DUPLICATE_DISPATCH",
                    "Key belongs to a different request".into(),
                ));
            }
            return Ok(
                json!({"dispatchId":existing["dispatchId"],"taskId":t,"sessionId":existing["sessionId"],"attempt":existing["attempt"],"worker":worker,"status":existing["status"],"nativeSessionId":existing["nativeSessionId"],"sessionReused":existing["sessionReused"]==true,"sessionReuseReason":existing["sessionReuseReason"],"idempotentHit":true,"startedAt":existing["startedAt"]}),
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
        if mode == "workspace-write"
            && p["dependsOnDrafts"] == true
            && p["includeBaselineDrafts"] != true
        {
            return Err(Failure(
                "INVALID_STATE_TRANSITION",
                "baseline_confirmation_required".into(),
            ));
        }
        let waiting = self.waiting(p, &ws, &stored, queued.is_some())?;
        let usage = self.budget(&task)?;
        for (used, limit, reason) in [
            ("attempts", "maxAttempts", "budget_exceeded:max_attempts"),
            (
                "activeDurationMs",
                "maxDurationMs",
                "budget_exceeded:max_duration_ms",
            ),
            ("knownCostUsd", "maxCostUsd", "budget_exceeded:max_cost_usd"),
            (
                "consecutiveNoProgress",
                "maxConsecutiveNoProgress",
                "no_progress",
            ),
        ] {
            if let (Some(n), Some(max)) = (usage[used].as_f64(), usage["limits"][limit].as_f64())
                && n >= max
            {
                self.db.execute("UPDATE tasks SET status='BLOCKED',version=version+1,updated_at=?,stop_reason=? WHERE task_id=?",params![now(),reason,t])?;
                self.reconcile(text(&task, "runId")?)?;
                tx.commit()?;
                self.emit(
                    &task,
                    "error",
                    "BLOCKED",
                    json!({"reason":reason,"budgetUsage":usage}),
                )?;
                return Err(Failure("INVALID_STATE_TRANSITION", reason.into()));
            }
        }
        let transport = self.transport(worker, !p["target"].is_null());
        if !self.mock && self.binary(worker, transport).is_none() {
            return Err(Failure("WORKER_UNAVAILABLE", "Worker unavailable".into()));
        }
        if p["sessionPolicy"] == "require_resume"
            && stored.is_null()
            && mode == "workspace-write"
            && p["useWorktree"] != false
            && ws.ancestors().any(|dir| dir.join(".git").exists())
        {
            return Err(unsupported("No isolated session"));
        }
        let attempt: i64 = self.db.query_row(
            "SELECT coalesce(max(attempt),0)+1 FROM executions WHERE task_id=?",
            [t],
            |r| r.get(0),
        )?;
        let dispatch = match queued {
            Some(q) if waiting => return Ok(q.ticket.clone()),
            Some(q)
                if q.ticket["repoCommonDir"].is_string()
                    && q.ticket["repoCommonDir"] != json!(worktree::common(&ws)?) =>
            {
                return Err(mismatch());
            }
            Some(q) => text(&q.ticket, "dispatchId")?.to_owned(),
            None => id("disp"),
        };
        if waiting {
            let entry = queue::Queued::new(p, &task, &stored, &ws, dispatch, attempt)?;
            let ticket = entry.ticket.clone();
            tx.commit()?;
            self.queued.push(entry);
            return Ok(ticket);
        }
        let mut pending = None;
        let wt = self.isolate(&task, p, &ws, &mut pending)?;
        let ws = wt["effectiveWorkspace"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or(ws);
        if mode == "workspace-write" && !wt.is_null() {
            for rec in self.rows("SELECT workspace FROM executions WHERE mode='workspace-write' AND status IN ('STARTING','RUNNING')",[])?{
                let other=Path::new(text(&rec,"workspace")?);
                if ws.starts_with(other)||other.starts_with(&ws){return Err(Failure("WORKSPACE_WRITE_CONFLICT","Workspace already has a writer".into()))}
            }
        }
        let at = now();
        let model = p["target"]["model"]
            .as_str()
            .or(self.config["workers"][worker]["defaultModel"].as_str());
        let forced = p["sessionPolicy"] == "force_new"
            || (p["sessionPolicy"] != "require_resume"
                && env::var("ZIMO_SESSION_AFFINITY").as_deref() == Ok("off"));
        let prior = if !forced && (transport != "native-cli" || message) {
            self.rows("SELECT * FROM sessions WHERE task_id=?1 AND worker=?2 AND role=?3 AND mode=?4 AND workspace=?5 AND transport=?6 AND model IS ?7 AND status='ACTIVE' AND native_session_id IS NOT NULL AND (?8 IS NULL OR session_id=?8) ORDER BY last_used_at DESC",
                params![t,worker,role,mode,ws.to_str(),transport,model,p["preferredSessionId"].as_str()])?.into_iter().find(|s|s["target"]==p["target"])
        } else {
            None
        };
        let reused = prior.is_some();
        if !reused && p["sessionPolicy"] == "require_resume" {
            return Err(unsupported("No compatible session"));
        }
        let reason = if message {
            "explicit_message"
        } else if reused {
            "affinity_match"
        } else if forced {
            "force_new"
        } else if transport == "native-cli" {
            "resume_unsupported"
        } else {
            "no_session"
        };
        let prior = prior.unwrap_or_default();
        let session = prior["sessionId"]
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| id("sess"));
        let mut assembled = self.prompt(p, &task, reused)?;
        if !wt.is_null() && !reused {
            let label = if mode == "workspace-write" {
                "Isolated Git Worktree"
            } else {
                "Read-Only Delivery Review Binding"
            };
            assembled = format!(
                "[{label}]\nworkspace: {}\nbranch: {}\nbaseCommit: {}\n\n{assembled}",
                ws.display(),
                text(&wt, "branch")?,
                text(&wt, "baseCommit")?
            );
        }
        if wt["baselineSnapshotId"].is_string() {
            assembled = format!(
                "Private baseline drafts are present. Exclude them from commits and restore the clean baseline before delivery.\n{assembled}"
            );
        }
        let prompt = assembled.as_str();
        let ctx = json!({"worktreePath":wt["path"],"worktreeBranch":wt["branch"],"baseCommit":wt["baseCommit"],"targetBranch":wt["targetBranch"],"repoCommonDir":wt["repoCommonDir"],"baseline":wt["baseline"],"sessionReused":reused,"sessionReuseReason":reason,"nativeSessionId":prior["nativeSessionId"],"runId":task["runId"],"taskId":t,"dispatchId":dispatch,"sessionId":session,"worker":worker,"role":role,"workspace":ws,"mode":mode,"attempt":attempt,"startedAt":at,"status":"RUNNING","idempotentHit":false,"transport":transport,"model":model});
        let dir = storage::directory(
            &self.home,
            &["artifacts", text(&task, "runId")?, t, &dispatch],
        )?;
        let cmd = if self.mock {
            None
        } else {
            Some(self.command(p, &ctx, prompt)?)
        };
        if reused {
            self.db.execute("UPDATE sessions SET reuse_count=reuse_count+1,last_used_at=?,updated_at=? WHERE session_id=?",params![at,at,session])?;
        } else {
            let target = p.get("target").map(|target| match target.get("effort") {
                Some(effort) => format!(r#"{{"model":{},"effort":{}}}"#, target["model"], effort),
                None => target.to_string(),
            });
            self.db.execute("INSERT INTO sessions(session_id,task_id,worker,status,created_at,updated_at,workspace,role,mode,transport,last_used_at,target_json,model) VALUES(?,?,?,'ACTIVE',?,?,?,?,?,?,?,?,?)",params![session,t,worker,at,at,ws.to_str(),role,mode,transport,at,target,model])?;
        }
        self.db.execute("INSERT INTO executions(dispatch_id,task_id,session_id,attempt,worker,transport,role,mode,plan_version,approval_id,idempotency_key,host_pid,workspace,status,started_at,session_reused,session_reuse_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'RUNNING',?,?,?)",params![dispatch,t,session,attempt,worker,transport,role,mode,version,approval,key,std::process::id(),ws.to_str(),at,reused,reason])?;
        self.db.execute(
            "UPDATE approvals SET status='CONSUMED' WHERE approval_id=?",
            [approval],
        )?;
        self.db.execute(
            "UPDATE tasks SET status='RUNNING',version=version+1,updated_at=? WHERE task_id=?",
            params![at, t],
        )?;
        self.remember(
            &ctx,
            if message {
                "worker.message"
            } else {
                "dispatch.prompt"
            },
            &dispatch,
            role,
            prompt,
            json!({"mode":mode}),
        )?;
        tx.commit()?;
        let snapshot = pending.take().and_then(|mut worktree| {
            worktree.committed = true;
            worktree.snapshot.take()
        });
        drop(pending);
        if snapshot.is_some_and(|manifest| drafts::apply(&wt, &manifest).is_err()) {
            self.pending = Some((
                ctx.clone(),
                process::Outcome {
                    error: Some(
                        "Worker launch failed: private draft snapshot could not be applied".into(),
                    ),
                    ..Default::default()
                },
            ));
        } else if let Some(cmd) = cmd {
            let ms = p["timeoutMs"]
                .as_u64()
                .or(self.config["defaults"]["timeoutMs"].as_u64())
                .unwrap_or(600000);
            let input = if transport == "acp" || matches!(worker, "codex" | "claude") {
                prompt.to_owned()
            } else {
                String::new()
            };
            match process::start(
                self.wake.clone(),
                dir,
                cmd,
                ctx.clone(),
                input,
                std::time::Duration::from_millis(ms),
            ) {
                Ok((pid, mut active)) => {
                    if reused
                        && transport == "acp"
                        && (p["sessionPolicy"].is_null() || p["sessionPolicy"] == "auto")
                    {
                        active.fallback = Some(p.clone());
                    }
                    self.active.insert(dispatch.clone(), active);
                    self.db.execute(
                        "UPDATE executions SET pid=? WHERE dispatch_id=?",
                        params![pid, dispatch],
                    )?;
                }
                Err(e) => {
                    self.pending = Some((
                        ctx.clone(),
                        process::Outcome {
                            error: Some(format!("Worker launch failed: {:?}", e.kind())),
                            ..Default::default()
                        },
                    ));
                }
            }
        } else {
            let output = format!(
                "[mock:{worker}] completed {role} task for prompt: {}",
                prompt.chars().take(120).collect::<String>()
            );
            self.pending = Some((
                ctx.clone(),
                process::Outcome {
                    output,
                    session: Some(
                        prior["nativeSessionId"]
                            .as_str()
                            .map(String::from)
                            .unwrap_or_else(|| id("mock")),
                    ),
                    code: Some(0),
                    ..Default::default()
                },
            ));
        }
        self.emit(
            &ctx,
            "worker.started",
            "RUNNING",
            json!({"worker":worker,"role":role,"mode":mode,"transport":transport}),
        )?;
        Ok(ctx)
    }

    pub fn fallback(&self, ctx: &mut Value, p: &Value) -> Result<String> {
        let tx = self.begin()?;
        let t = text(ctx, "taskId")?;
        let d = text(ctx, "dispatchId")?;
        let old = text(ctx, "sessionId")?;
        let task = self.task(t)?;
        let plan = self.one(
            "SELECT * FROM artifacts WHERE task_id=? AND kind='plan' AND version=?",
            params![t, task["planVersion"].as_i64()],
        )?;
        if ctx["mode"] == "workspace-write"
            && (plan.is_null()
                || p.get("planVersion")
                    .is_some_and(|v| v != &task["planVersion"]))
        {
            return Err(mismatch());
        }
        let frozen = if plan.is_null() {
            String::new()
        } else {
            self.contents(&plan)?
        };
        let mut prompt = self.prompt(p, &task, false)?;
        if let Some(delta) = p["deltaPrompt"].as_str()
            && !prompt.contains(delta)
        {
            prompt.push_str("\n\n");
            prompt.push_str(delta);
        }
        let original = task["originalPrompt"]
            .as_str()
            .unwrap_or(text(&task, "goal")?);
        let refs = self.rows(
            "SELECT artifact_id FROM artifacts WHERE task_id=? ORDER BY created_at",
            [t],
        )?;
        let refs = refs
            .iter()
            .filter_map(|a| a["artifactId"].as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let prompt = format!(
            "Original User Request (verbatim):
{original}
Frozen planVersion={}:
{frozen}
Referenced Artifacts: {refs}
Workspace: {}

{prompt}",
            task["planVersion"],
            text(ctx, "workspace")?
        );
        let new = id("sess");
        let at = now();
        if self.db.execute("INSERT INTO sessions(session_id,task_id,worker,status,created_at,updated_at,workspace,role,mode,transport,last_used_at,target_json,model)
            SELECT ?,task_id,worker,'ACTIVE',?,?,workspace,role,mode,transport,?,target_json,model FROM sessions WHERE session_id=? AND status='ACTIVE'",params![new,at,at,at,old])?!=1 {return Err(state())}
        self.db.execute(
            "UPDATE sessions SET status='CLOSED',updated_at=? WHERE session_id=?",
            params![at, old],
        )?;
        if self.db.execute("UPDATE executions SET session_id=?,session_reused=0,session_reuse_reason='resume_failed_fallback' WHERE dispatch_id=? AND session_id=? AND status='RUNNING'",params![new,d,old])?!=1 {return Err(state())}
        let mut next = ctx.clone();
        next["sessionId"] = json!(new);
        next["nativeSessionId"] = Value::Null;
        next["sessionReused"] = json!(false);
        next["sessionReuseReason"] = json!("resume_failed_fallback");
        self.remember(
            &next,
            "dispatch.prompt",
            d,
            "Session fallback",
            &prompt,
            json!({"mode":ctx["mode"],"previousSessionId":old}),
        )?;
        tx.commit()?;
        *ctx = next;
        Ok(prompt)
    }

    pub fn reap(&mut self, d: &str, grace: Option<u64>) -> Result<()> {
        let a = self
            .active
            .remove(d)
            .ok_or_else(|| invalid("No local worker"))?;
        if let Some(ms) = grace {
            let _ = a
                .control
                .send(process::Control::Cancel(std::time::Duration::from_millis(
                    ms,
                )));
        }
        // Release a pending resume handshake before waiting on the reader thread.
        drop(a.progress);
        let mut result = a.handle.join().unwrap_or_else(|_| process::Outcome {
            error: Some("Worker supervisor failed".into()),
            ..Default::default()
        });
        result.verification = a.baseline.and_then(worktree::Baseline::verify);
        let (cancelled, forced) = (result.cancelled, result.forced);
        let task_id = a.ctx["taskId"].clone();
        let status = self.finish(a.ctx, result)?;
        if !a.cancel_ids.is_empty() {
            let reply = json!({"taskId":task_id,"dispatchId":d,"status":status,"taskStatus":status,"cancelled":cancelled,"forcedKill":forced});
            for id in a.cancel_ids {
                send(&json!({"jsonrpc":"2.0","id":id,"result":reply}))?;
            }
        }
        Ok(())
    }
    pub fn cancel(&mut self, p: &Value, id: &Value) -> Result<Option<Value>> {
        let t = text(p, "taskId")?;
        let task = self.task(t)?;
        let d = p["dispatchId"].as_str();
        if let Some(index) = self.queued.iter().position(|q| q.params["taskId"] == t) {
            let q = &self.queued[index];
            let matches = d.is_none_or(|id| q.ticket["dispatchId"] == id);
            let cancelled = matches && self.stop_queued(q, "CANCELLED", "explicit_cancel")?;
            let status = self.task(t)?["status"].clone();
            let result = json!({"taskId":t,"dispatchId":d.or(q.ticket["dispatchId"].as_str()),"status":status,"taskStatus":status,"cancelled":cancelled,"forcedKill":false});
            if matches {
                self.queued.remove(index);
            }
            return Ok(Some(result));
        }
        let exec=self.one("SELECT * FROM executions WHERE task_id=?1 AND (?2 IS NULL OR dispatch_id=?2) ORDER BY attempt DESC LIMIT 1",params![t,d])?;
        if exec.is_null() && d.is_some() {
            return Err(invalid("Unknown dispatch for task"));
        }
        let mut cancelled = false;
        if matches!(
            exec["status"].as_str(),
            Some("STARTING" | "RUNNING" | "QUEUED")
        ) {
            let key = text(&exec, "dispatchId")?;
            let active = self
                .active
                .get_mut(key)
                .ok_or_else(|| unsupported("Execution owned by another Host"))?;
            if active.cancel_ids.is_empty() {
                let grace = p["gracePeriodMs"]
                    .as_u64()
                    .or(self.config["defaults"]["cancelGracePeriodMs"].as_u64())
                    .unwrap_or(5000);
                let _ = active.control.send(process::Control::Cancel(
                    std::time::Duration::from_millis(grace),
                ));
            }
            // Reap replies after the terminal state commits, without blocking other RPCs.
            active.cancel_ids.push(id.clone());
            return Ok(None);
        } else if d.is_none()
            && !matches!(
                task["status"].as_str(),
                Some("DONE" | "CANCELLED" | "FAILED")
            )
        {
            let tx = self.begin()?;
            self.idle(t)?;
            cancelled=self.db.execute("UPDATE tasks SET status='CANCELLED',updated_at=?,stop_reason='explicit_cancel',version=version+1 WHERE task_id=? AND version=?",params![now(),t,task["version"].as_i64()])?==1;
            self.reconcile(text(&task, "runId")?)?;
            tx.commit()?;
        }
        let status = self.task(t)?["status"].clone();
        Ok(Some(
            json!({"taskId":t,"dispatchId":exec["dispatchId"],"status":status,"taskStatus":status,"cancelled":cancelled,"forcedKill":false}),
        ))
    }

    pub fn finish(&self, mut ctx: Value, result: process::Outcome) -> Result<&'static str> {
        let tx = self.begin()?;
        let t = text(&ctx, "taskId")?;
        let worker = text(&ctx, "worker")?;
        let dispatch = text(&ctx, "dispatchId")?;
        let session = text(&ctx, "sessionId")?;
        let producer = format!("{worker}:{dispatch}");
        let status = result.status();
        let task_status = match status {
            "SUCCEEDED" if ctx["mode"] == "workspace-write" => "REVIEW",
            "SUCCEEDED" => "READY",
            other => other,
        };
        let usage = if result.usage.is_null() {
            unavailable()
        } else {
            result.usage
        };
        let at = now();
        let mut artifacts = vec![];
        if let Some((stdout, stderr)) = &result.logs {
            artifacts.push(self.register(&ctx, "stdout", 1, &producer, stdout)?);
            artifacts.push(self.register(&ctx, "stderr", 1, &producer, stderr)?);
        } else if self.mock {
            artifacts.push(self.artifact(
                &ctx,
                "stdout",
                1,
                "stdout.log",
                &result.output,
                &producer,
            )?);
            artifacts.push(self.artifact(&ctx, "stderr", 1, "stderr.log", "", &producer)?);
        }
        let output = self.artifact(&ctx, "output", 1, "output.txt", &result.output, &producer)?;
        let out = text(&output, "artifactId")?.to_owned();
        if result.logs.is_some() {
            let dir = Path::new(text(&output, "locator")?).parent().unwrap();
            for (name, kind) in [("diff.patch", "diff"), ("test-result.json", "test_result")] {
                if let Some(file) = Self::capture_optional(dir.join(name)) {
                    artifacts.push(self.register(&ctx, kind, 1, &producer, &file)?);
                }
            }
        }
        artifacts.push(output);
        let outcome = result.stop_reason.as_deref().unwrap_or(match status {
            "CANCELLED" => "cancelled",
            "SUCCEEDED" if self.mock => "completed",
            "SUCCEEDED" => "end_turn",
            _ if result.error.as_deref() == Some("EXECUTION_TIMEOUT") => "timeout",
            _ if result
                .error
                .as_deref()
                .is_some_and(|e| e.starts_with("Worker launch failed:")) =>
            {
                "launch_failed"
            }
            _ => "error",
        });
        self.db.execute("UPDATE executions SET status=?,exit_code=?,outcome=?,output_artifact_id=?,usage_json=?,ended_at=?,error_message=? WHERE dispatch_id=?",params![status,result.code,outcome,out,usage,at,result.error,dispatch])?;
        self.db.execute("UPDATE sessions SET status=?,native_session_id=coalesce(?,native_session_id),updated_at=?,last_used_at=? WHERE session_id=?",params![if status=="SUCCEEDED"{"ACTIVE"}else{"CLOSED"},result.session,at,at,session])?;
        self.db.execute("UPDATE tasks SET status=?,updated_at=?,version=version+1,stop_reason=? WHERE task_id=?",params![task_status,at,result.cancelled.then_some("explicit_cancel"),t])?;
        self.reconcile(text(&ctx, "runId")?)?;
        self.remember(
            &ctx,
            "execution.result",
            dispatch,
            status,
            &result.output,
            json!({"outputArtifactId":out}),
        )?;
        let mut events = Vec::with_capacity(artifacts.len() + 1);
        for art in &artifacts {
            events.push(self.record_event(&ctx,"artifact.registered",status,json!({"artifactRef":art["artifactId"],"kind":art["kind"],"locator":art["locator"],"sha256":art["sha256"],"sizeBytes":art["sizeBytes"]}))?);
        }
        let mut verification = result
            .verification
            .unwrap_or_else(|| json!({"gitChecked":false}));
        verification["emptyOutput"] = json!(result.output.trim().is_empty());
        verification["timedOut"] = json!(result.error.as_deref() == Some("EXECUTION_TIMEOUT"));
        verification["cancelled"] = json!(result.cancelled);
        let payload = json!({"verification":verification,"worker":worker,"role":ctx["role"],"mode":ctx["mode"],"exitCode":result.code,"errorMessage":result.error,"outputArtifactId":out,"artifactRef":out,"taskStatus":task_status,"cancelled":result.cancelled,"timedOut":result.error.as_deref()==Some("EXECUTION_TIMEOUT"),"transport":ctx["transport"],"sessionReused":ctx["sessionReused"],"sessionReuseReason":ctx["sessionReuseReason"],"nativeSessionId":result.session});
        ctx["usage"] = usage;
        ctx["durationMs"] = json!(result.duration_ms);
        events.push(self.record_event(&ctx, "worker.finished", status, payload)?);
        tx.commit()?;
        self.publish(&events)?;
        Ok(task_status)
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
