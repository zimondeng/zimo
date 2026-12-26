use super::*;
use rusqlite::params;

pub fn mismatch() -> Failure {
    Failure(
        "APPROVAL_MISMATCH",
        "Invalid, expired or stale approval".into(),
    )
}
pub fn state() -> Failure {
    Failure(
        "INVALID_STATE_TRANSITION",
        "Task state does not allow this operation".into(),
    )
}

impl Host {
    pub fn budget(&self, task: &Value) -> Result<Value> {
        let mut limits = json!({"maxAttempts":12,"maxConsecutiveNoProgress":4});
        if let Some(opts) = task["budget"].as_object() {
            limits.as_object_mut().unwrap().extend(opts.clone());
        }
        let t = text(task, "taskId")?;
        let mut usage=self.one("SELECT count(*) attempts,coalesce(sum(max(0,round((julianday(ended_at)-julianday(started_at))*86400000))),0) active_duration_ms,sum(json_extract(usage_json,'$.costUsd')) known_cost_usd,count(json_extract(usage_json,'$.costUsd')) executions_with_cost FROM executions WHERE task_id=?",[t])?;
        let mut stalled = 0;
        let mut last = None;
        for e in self.rows("SELECT e.status,e.mode,a.sha256 FROM executions e LEFT JOIN artifacts a ON a.artifact_id=e.output_artifact_id WHERE e.task_id=? AND e.ended_at IS NOT NULL ORDER BY e.attempt DESC",[t])?{
            if matches!(e["status"].as_str(),Some("FAILED"|"UNKNOWN")){stalled+=1;last=None;continue}
            if e["status"]!="SUCCEEDED"||e["mode"]!="workspace-write"||e["sha256"].is_null(){break}
            if let Some(hash)=&last{
                if hash!=&e["sha256"]{break}
                stalled+=1;
            }
            last=Some(e["sha256"].clone());
        }
        usage["consecutiveNoProgress"] = json!(stalled);
        usage["limits"] = limits;
        Ok(usage)
    }

    pub fn idle(&self, t: &str) -> Result<()> {
        if self.queued.iter().any(|q| q.params["taskId"] == t) || self.db.query_row("SELECT EXISTS(SELECT 1 FROM executions WHERE task_id=? AND status IN ('STARTING','RUNNING','QUEUED'))",[t],|r|r.get::<_,bool>(0))?{
            return Err(Failure("TASK_ALREADY_RUNNING","Execution still active".into()))
        }
        Ok(())
    }
    pub fn create_task(&self, p: &Value) -> Result<Value> {
        let workspace = self.workspace(text(p, "workspace")?)?;
        let workspace = workspace
            .to_str()
            .ok_or_else(|| invalid("Invalid workspace"))?;
        let tx = self.begin()?;
        let parent = if let Some(key) = p["parentTaskId"].as_str() {
            let parent = self.task(key)?;
            if !parent["parentTaskId"].is_null() {
                return Err(state());
            }
            parent
        } else {
            Value::Null
        };
        let goal = text(p, "goal")?;
        let original = p["originalPrompt"]
            .as_str()
            .or(parent["originalPrompt"].as_str())
            .unwrap_or(goal);
        let at = now();
        let run = p["runId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| id("run"));
        storage::safe(&run)?;
        let t = id("task");
        let added=self.db.execute("INSERT INTO runs(run_id,goal,workspace,status,created_at,updated_at) VALUES(?,?,?,'ACTIVE',?,?) ON CONFLICT(run_id) DO NOTHING",params![run,goal,workspace,at,at])?;
        if added == 0 {
            self.db.execute(
                "UPDATE runs SET status='ACTIVE',updated_at=? WHERE run_id=?",
                params![at, run],
            )?;
        }
        let empty = json!([]);
        let constraints = p.get("constraints").unwrap_or(&empty);
        let acceptance = p.get("acceptance").unwrap_or(&empty);
        self.db.execute("INSERT INTO tasks(task_id,run_id,parent_task_id,goal,original_prompt,constraints_json,acceptance_json,workspace,status,budget_json,target_branch,integration_checks_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'READY',?,?,?,?,?)",
            params![t,run,p["parentTaskId"].as_str(),goal,original,constraints,acceptance,workspace,p.get("budget"),p["targetBranch"].as_str().map(|s|s.trim_start_matches("refs/heads/")),p.get("integrationChecks"),at,at])?;
        let task = self.task(&t)?;
        self.remember(
            &task,
            "task.created",
            &t,
            goal,
            goal,
            json!({"constraints":constraints,"acceptance":acceptance}),
        )?;
        let mut events = Vec::with_capacity(2);
        if added == 1 {
            events.push(self.record_event(
                &json!({"runId":run}),
                "run.created",
                "ACTIVE",
                json!({"goal":goal,"workspace":workspace}),
            )?);
        }
        events.push(self.record_event(
            &task,
            "task.created",
            "READY",
            json!({"goal":goal,"workspace":workspace,"parentTaskId":p["parentTaskId"]}),
        )?);
        tx.commit()?;
        self.publish(&events)?;
        Ok(
            json!({"taskId":t,"runId":run,"status":"READY","version":1,"workspace":workspace,"createdAt":at}),
        )
    }
    pub fn query_task(&self, p: &Value) -> Result<Value> {
        let mut out = json!({"task":null,"executions":[],"approvals":[],"latestApproval":null,"artifacts":[]});
        let tx = self.db.unchecked_transaction()?;
        let run = if let Some(t) = p["taskId"].as_str() {
            let task = self.one("SELECT * FROM tasks WHERE task_id=?", [t])?;
            if task.is_null() {
                return Ok(out);
            }
            out["budgetUsage"] = self.budget(&task)?;
            out["task"] = task;
            out["worktree"] = self.worktree(t)?;
            out["baseline"] = out["worktree"]["baseline"].clone();
            out["delivery"] = self.one(
                "SELECT * FROM task_deliveries WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
                [t],
            )?;
            out["integration"] = self.latest_merge(t)?;
            out["executions"] = json!(self.rows(
                "SELECT * FROM executions WHERE task_id=? ORDER BY attempt",
                [t]
            )?);
            out["sessions"]=json!(self.rows("SELECT session_id,worker,role,target_json,mode,model,status,reuse_count,last_used_at,(status='ACTIVE' AND native_session_id IS NOT NULL AND transport IN ('mock','native-cli','acp')) resumable FROM sessions WHERE task_id=? ORDER BY updated_at DESC",[t])?);
            out["approvals"] = json!(self.rows(
                "SELECT * FROM approvals WHERE task_id=? ORDER BY plan_version",
                [t]
            )?);
            out["latestApproval"] = out["approvals"]
                .as_array()
                .unwrap()
                .last()
                .cloned()
                .unwrap_or_default();
            out["artifacts"] = json!(self.rows(
                "SELECT * FROM artifacts WHERE task_id=? ORDER BY rowid",
                [t]
            )?);
            out["acceptanceResults"] = json!(self.rows(
                "SELECT * FROM task_acceptance WHERE task_id=? ORDER BY id",
                [t]
            )?);
            out["task"]["runId"].as_str()
        } else {
            let run = p["runId"].as_str();
            out["tasks"]=json!(self.rows("SELECT * FROM tasks WHERE (?1 IS NULL OR run_id=?1) ORDER BY created_at DESC LIMIT ?2",params![run,p["limit"].as_i64().unwrap_or(50)])?);
            run
        };
        if let Some(run) = run {
            let rec = self.one("SELECT status FROM runs WHERE run_id=?", [run])?;
            if !rec.is_null() {
                out["runStatus"] = rec["status"].clone();
            }
        }
        tx.commit()?;
        Ok(out)
    }
    pub fn request_approval(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let t = text(p, "taskId")?;
        let task = self.task(t)?;
        if matches!(
            task["status"].as_str(),
            Some("DONE" | "FAILED" | "CANCELLED")
        ) {
            return Err(state());
        }
        self.idle(t)?;
        let expires = p["expiresInMs"]
            .as_i64()
            .map(|ms| {
                chrono::TimeDelta::try_milliseconds(ms)
                    .and_then(|d| Utc::now().checked_add_signed(d))
                    .filter(|d| d.timestamp() < 253402300800)
                    .map(|d| d.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .ok_or_else(|| invalid("Expiry out of range"))
            })
            .transpose()?;
        let version = task["planVersion"].as_i64().ok_or_else(state)? + 1;
        let body = text(p, "planContent")?;
        let art = self.artifact(
            &task,
            "plan",
            version,
            &format!("plan-v{version}.md"),
            body,
            "host",
        )?;
        let a = id("apr");
        let at = now();
        self.db.execute("INSERT INTO approvals(approval_id,task_id,plan_version,artifact_id,action,status,expires_at,created_at) VALUES(?,?,?,?,?,'PENDING',?,?)",params![a,t,version,text(&art,"artifactId")?,p["action"].as_str().unwrap_or("approve_plan"),expires,at])?;
        self.db.execute("UPDATE tasks SET status='WAITING_USER',plan_version=?,version=version+1,updated_at=? WHERE task_id=?",params![version,at,t])?;
        self.remember(
            &task,
            "plan.frozen",
            &a,
            p["summary"].as_str().unwrap_or(&format!("Plan v{version}")),
            body,
            json!({"artifactId":art["artifactId"],"sha256":art["sha256"]}),
        )?;
        tx.commit()?;
        let result = json!({"approvalId":a,"taskId":t,"planVersion":version,"artifactId":art["artifactId"],"planPath":art["locator"],"sha256":art["sha256"],"status":"PENDING","taskStatus":"WAITING_USER","expiresAt":expires});
        self.emit(&task,"artifact.registered","WAITING_USER",json!({"artifactRef":art["artifactId"],"kind":"plan","version":version,"sha256":art["sha256"],"locator":art["locator"],"sizeBytes":art["sizeBytes"]}))?;
        self.emit(&task, "plan.versioned", "WAITING_USER", result.clone())?;
        self.emit(&task, "approval.requested", "PENDING", result.clone())?;
        Ok(result)
    }
    pub fn verify_plan(&self, task: &Value, a: &Value, p: &Value) -> Result<()> {
        if a.is_null()
            || task["taskId"] != a["taskId"]
            || task["planVersion"] != a["planVersion"]
            || ["taskId", "planVersion"]
                .iter()
                .any(|&k| p.get(k).is_some_and(|val| val != &a[k]))
        {
            return Err(mismatch());
        }
        let art=self.one("SELECT * FROM artifacts WHERE artifact_id=? AND task_id=? AND kind='plan' AND version=?",params![text(a,"artifactId")?,text(task,"taskId")?,task["planVersion"].as_i64()])?;
        self.verify(&art, io::sink()).map_err(|_| mismatch())?;
        Ok(())
    }
    pub fn decide_approval(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let key = text(p, "approvalId")?;
        let a = self.one("SELECT * FROM approvals WHERE approval_id=?", [key])?;
        if a["status"] != "PENDING" {
            return Err(mismatch());
        }
        let t = text(&a, "taskId")?;
        let task = self.task(t)?;
        self.verify_plan(&task, &a, p)?;
        if task["status"] != "WAITING_USER" {
            return Err(state());
        }
        let at = now();
        if a["expiresAt"].as_str().is_some_and(|s| s <= at.as_str()) {
            self.db.execute(
                "UPDATE approvals SET status='EXPIRED',decided_at=? WHERE approval_id=?",
                params![at, key],
            )?;
            tx.commit()?;
            return Err(mismatch());
        }
        let decision = text(p, "decision")?;
        let by = p["decidedBy"].as_str().unwrap_or("cli-user");
        let status = if decision == "APPROVED" {
            "READY"
        } else {
            p["nextTaskStatus"].as_str().unwrap_or("BLOCKED")
        };
        self.db.execute(
            "UPDATE approvals SET status=?,decided_by=?,comment=?,decided_at=? WHERE approval_id=?",
            params![decision, by, p["comment"].as_str(), at, key],
        )?;
        self.db.execute("UPDATE tasks SET status=?,version=version+1,updated_at=?,stop_reason=? WHERE task_id=?",params![status,at,(status=="BLOCKED").then_some("approval_rejected"),t])?;
        let mut result = json!({"approvalId":key,"taskId":t,"planVersion":a["planVersion"],"status":decision,"taskStatus":status,"decidedBy":by,"decidedAt":at,"comment":p["comment"]});
        if decision == "APPROVED" && p["authorizeAutoMerge"] == true {
            let mut grant = json!({"workspace":task["workspace"],"runId":task["runId"],"approvalId":key,"authorizedBy":by,
                "scope":p["mergeScope"].as_str().unwrap_or("task"),"taskIds":p.get("mergeTaskIds").cloned().unwrap_or(json!([t]))});
            for k in ["targetBranch", "integrationChecks"] {
                if let Some(v) = p.get(k) {
                    grant[k] = v.clone()
                }
            }
            result["mergeAuthorization"] = self.grant(&grant)?;
            self.db.execute(
                "UPDATE tasks SET target_branch=coalesce(target_branch,?) WHERE task_id=?",
                params![result["mergeAuthorization"]["targetBranch"].as_str(), t],
            )?;
        }
        self.reconcile(text(&task, "runId")?)?;
        self.remember(
            &task,
            "approval.decided",
            key,
            decision,
            p["comment"].as_str().unwrap_or(decision),
            result.clone(),
        )?;
        tx.commit()?;
        self.emit(&task, "approval.decided", decision, result.clone())?;
        Ok(result)
    }
}
