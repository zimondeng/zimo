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
    pub fn complete(&mut self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let t = text(p, "taskId")?;
        let task = self.task(t)?;
        let run = text(&task, "runId")?;
        if !matches!(task["status"].as_str(), Some("READY" | "REVIEW" | "DONE")) {
            return Err(tasks::state());
        }
        self.idle(t)?;
        let wt = self.worktree(t)?;
        let mut changes = vec![];
        let head = if !wt.is_null() {
            let previous = self.latest_merge(t)?;
            if task["status"] == "DONE"
                && matches!(previous["stage"].as_str(), Some("MERGED" | "NO_CHANGES"))
            {
                return self.completion_result(&task, true, vec![], vec![], &previous, None);
            }
            let (commit, files) = match self.inspect_delivery(&wt) {
                Ok(v) => v,
                Err(Failure(_, reason)) => {
                    return self.completion_result(
                        &task,
                        false,
                        vec![],
                        vec![],
                        &Value::Null,
                        Some(&reason),
                    );
                }
            };
            if files.is_empty()
                && p["noChangesReason"]
                    .as_str()
                    .is_none_or(|s| s.trim().is_empty())
            {
                return self.completion_result(
                    &task,
                    false,
                    vec![],
                    vec![],
                    &Value::Null,
                    Some("no_changes_reason_required"),
                );
            }
            changes = files;
            Some(commit)
        } else {
            None
        };
        let write=self.one("SELECT dispatch_id,attempt FROM executions WHERE task_id=? AND mode='workspace-write' ORDER BY attempt DESC LIMIT 1",[t])?;
        let mut latest = BTreeMap::new();
        let version = task["planVersion"].as_i64().ok_or_else(tasks::state)?;
        for c in self.rows("SELECT * FROM task_acceptance WHERE task_id=? AND plan_version=? AND write_dispatch_id IS ? AND head_commit IS ? ORDER BY id",params![t,version,write["dispatchId"].as_str(),head])?{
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
            self.db.execute("INSERT INTO task_acceptance(task_id,criterion,passed,evidence_artifact_id,evidence_summary,verified_by,dispatch_id,plan_version,write_dispatch_id,head_commit,recorded_at) VALUES(?,?,?,(SELECT artifact_id FROM artifacts WHERE artifact_id=? AND task_id=?),?,?,(SELECT dispatch_id FROM executions WHERE dispatch_id=? AND task_id=?),?,?,?,?)",params![t,criterion,valid,evidence,t,summary,c["verifiedBy"].as_str().unwrap_or("host"),dispatch,t,version,write["dispatchId"].as_str(),head,now()])?;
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
        let passed = missing.is_empty() && failed.is_empty();
        let mut integration = if passed && let Some(head) = &head {
            self.enqueue(&task, &wt, p, head, &changes, &write)?
        } else {
            Value::Null
        };
        let done = passed && (head.is_none() || integration["stage"] == "NO_CHANGES");
        let status = if done { "DONE" } else { "REVIEW" };
        self.db.execute("UPDATE tasks SET status=?1,version=version+1,stop_reason=NULL,updated_at=?2 WHERE task_id=?3 AND status<>?1",params![status,now(),t])?;
        self.reconcile(run)?;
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
        if integration["stage"] == "NO_CHANGES" {
            self.cleanup_done(t)?;
            integration = self.latest_merge(t)?;
        }
        if !integration.is_null() {
            self.emit(
                &task,
                "integration.updated",
                text(&integration, "stage")?,
                integration.clone(),
            )?;
            if integration["stage"] == "MERGE_PENDING" && p["autoProcessMerge"] != false {
                integration = self.process_merge(&integration)?;
            }
        }
        self.completion_result(&task, passed, missing, failed, &integration, None)
    }
}
