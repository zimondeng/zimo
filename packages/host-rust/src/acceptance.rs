use super::*;
use rusqlite::params;
use std::collections::BTreeMap;

impl Host {
    pub fn reconcile(&self, run: &str) -> Result<String> {
        let status:String=self.db.query_row("SELECT CASE WHEN min(status='DONE') THEN 'COMPLETED' WHEN min(status='CANCELLED') THEN 'CANCELLED' WHEN min(status IN ('DONE','CANCELLED','FAILED','BLOCKED','UNKNOWN')) AND max(status IN ('FAILED','BLOCKED','UNKNOWN')) THEN 'FAILED' ELSE 'ACTIVE' END FROM tasks WHERE run_id=?",[run],|r|r.get(0))?;
        self.db.execute(
            "UPDATE runs SET status=?1,updated_at=?2 WHERE run_id=?3 AND status<>?1",
            params![status, now(), run],
        )?;
        Ok(status)
    }
    pub fn complete(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let t = text(p, "taskId")?;
        let task = self.task(t)?;
        let run = text(&task, "runId")?;
        if !matches!(task["status"].as_str(), Some("READY" | "REVIEW" | "DONE")) {
            return Err(tasks::state());
        }
        self.idle(t)?;
        if !self
            .one("SELECT 1 FROM task_worktrees WHERE task_id=?", [t])?
            .is_null()
        {
            return Err(unsupported("Worktree delivery required"));
        }
        let write=self.one("SELECT dispatch_id,attempt FROM executions WHERE task_id=? AND mode='workspace-write' ORDER BY attempt DESC LIMIT 1",[t])?;
        let mut latest = BTreeMap::new();
        let version = task["planVersion"].as_i64().ok_or_else(tasks::state)?;
        for c in self.rows("SELECT * FROM task_acceptance WHERE task_id=? AND plan_version=? AND write_dispatch_id IS ? ORDER BY id",params![t,version,write["dispatchId"].as_str()])?{
            latest.insert(text(&c,"criterion")?.to_owned(),c);
        }
        let checks = p["checks"].as_array().into_iter().flatten();
        for c in checks.clone() {
            latest.remove(text(c, "criterion")?.trim());
        }
        let retained = latest.values().cloned().collect::<Vec<_>>();
        for (c, old) in retained
            .iter()
            .map(|c| (c, true))
            .chain(checks.map(|c| (c, false)))
        {
            let criterion = text(c, "criterion")?.trim();
            if criterion.is_empty() {
                return Err(invalid("Empty criterion"));
            }
            let mut valid = c["passed"] == true;
            let mut dispatch = c["dispatchId"].as_str().map(String::from);
            let summary = c["evidenceSummary"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let evidence = c["evidenceArtifactId"].as_str();
            if let Some(k) = evidence {
                let art = self.one(
                    "SELECT * FROM artifacts WHERE artifact_id=? AND run_id=? AND task_id=?",
                    params![k, run, t],
                )?;
                valid &= !art.is_null()
                    && (art["kind"] != "plan" || art["version"] == version)
                    && self.verify(&art, io::sink()).is_ok();
                if let Some((_, d)) = art["producer"].as_str().and_then(|s| s.split_once(':'))
                    && d.starts_with("disp_")
                {
                    valid &= dispatch.as_deref().is_none_or(|s| s == d);
                    dispatch = Some(d.to_owned());
                }
            }
            if let Some(d) = &dispatch {
                let execution=self.one("SELECT 1 FROM executions WHERE task_id=? AND dispatch_id=? AND coalesce(plan_version,0)=? AND attempt>=? AND status='SUCCEEDED'",params![t,d,version,write["attempt"].as_i64().unwrap_or(0)])?;
                valid &= !execution.is_null();
            } else if evidence.is_none() && summary.is_none() {
                valid = false;
            }
            if old && (valid || c["passed"] != true) {
                continue;
            }
            self.db.execute("INSERT INTO task_acceptance(task_id,criterion,passed,evidence_artifact_id,evidence_summary,verified_by,dispatch_id,plan_version,write_dispatch_id,recorded_at) VALUES(?,?,?,(SELECT artifact_id FROM artifacts WHERE artifact_id=? AND task_id=?),?,?,(SELECT dispatch_id FROM executions WHERE dispatch_id=? AND task_id=?),?,?,?)",params![t,criterion,valid,evidence,t,summary,c["verifiedBy"].as_str().unwrap_or("host"),dispatch,t,version,write["dispatchId"].as_str(),now()])?;
            latest.insert(criterion.into(), json!({"passed":valid}));
        }
        let mut missing = vec![];
        let mut failed = vec![];
        let required = task["acceptance"].as_array().ok_or_else(tasks::state)?;
        if required.is_empty() {
            if latest.is_empty() {
                missing.push("verification_evidence");
            }
            for (k, c) in &latest {
                if c["passed"] != true {
                    failed.push(k.as_str());
                }
            }
        } else {
            for name in required {
                let key = name.as_str().ok_or_else(tasks::state)?.trim();
                match latest.get(key) {
                    None => missing.push(key),
                    Some(c) if c["passed"] != true => failed.push(key),
                    _ => (),
                }
            }
        }
        let done = missing.is_empty() && failed.is_empty();
        let status = if done { "DONE" } else { "REVIEW" };
        self.db.execute("UPDATE tasks SET status=?1,version=version+1,stop_reason=NULL,updated_at=?2 WHERE task_id=?3 AND status<>?1",params![status,now(),t])?;
        let run_status = self.reconcile(run)?;
        let results = self.rows(
            "SELECT * FROM task_acceptance WHERE task_id=? ORDER BY id",
            [t],
        )?;
        self.remember(
            &task,
            "execution.result",
            &format!("complete_task:{t}:{}:{done}", results.len()),
            status,
            p["reviewerSummary"].as_str().unwrap_or(status),
            json!({"completed":done,"missingCriteria":missing,"failedCriteria":failed}),
        )?;
        tx.commit()?;
        Ok(
            json!({"taskId":t,"runId":run,"taskStatus":status,"runStatus":run_status,"completed":done,"acceptancePassed":done,"missingCriteria":missing,"failedCriteria":failed,"acceptanceResults":results}),
        )
    }
}
