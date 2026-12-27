use super::*;
use rusqlite::params;
use std::{
    process::Stdio,
    time::{Duration, Instant},
};
use tasks::state;
use worktree::{branch, dirty, git};

fn commit_message(task: &Value, delivery: &Value) -> Result<String> {
    let goal = storage::redact_text(text(task, "goal")?)
        .split(['\r', '\n'])
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let goal = goal.trim().chars().take(72).collect::<String>();
    let title = if goal.is_empty() {
        "task delivery"
    } else {
        &goal
    };
    let t = text(task, "taskId")?;
    let mut message = format!(
        "zimo({t}): {title}\n\nZimo-Task: {t}\nZimo-Run: {}\nZimo-Delivery: {}\nZimo-Plan-Version: v{}\nZimo-Base-Commit: {}\nZimo-Head-Commit: {}\nZimo-Target-Branch: {}",
        text(task, "runId")?,
        text(delivery, "deliveryId")?,
        delivery["planVersion"],
        text(delivery, "baseCommit")?,
        text(delivery, "headCommit")?,
        text(delivery, "targetBranch")?
    );
    let ids = delivery["evidenceArtifactIds"]
        .as_array()
        .ok_or_else(state)?;
    if !ids.is_empty() {
        let evidence = ids
            .iter()
            .map(|id| id.as_str().ok_or_else(state))
            .collect::<Result<Vec<_>>>()?;
        message.push_str(&format!("\nZimo-Evidence: {}", evidence.join(",")));
    }
    Ok(message)
}

fn run_pumping<T: Send + 'static>(
    host: &mut Host,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T> {
    let child = std::thread::Builder::new().spawn(work)?;
    while !child.is_finished() {
        match host.pump(true) {
            Ok(false) => (),
            Ok(true) => break,
            Err(err) => {
                // Never leave a check or Git child running while its worktree is cleaned up.
                let _ = child.join();
                return Err(err);
            }
        }
    }
    child.join().map_err(|_| state())
}

fn git_pumping(host: &mut Host, ws: &Path, args: &[&str]) -> Result<String> {
    let ws = ws.to_owned();
    let owned: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
    run_pumping(host, move || {
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        git(&ws, &refs)
    })?
}

fn git_output_pumping(host: &mut Host, ws: &Path, args: &[&str]) -> Result<(std::process::ExitStatus, Vec<u8>)> {
    let ws = ws.to_owned();
    let owned: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
    run_pumping(host, move || {
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        worktree::git_output(&ws, &refs)
    })?
}

fn check_command(host: &mut Host, task: &Value, path: &Path, check: &Value) -> Result<Value> {
    let name = text(check, "name")?;
    let command = text(check, "command")?;
    let args = check["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    let mut cmd = process::child_command(command);
    cmd.current_dir(path).args(&args).stderr(Stdio::piped());
    let start = Instant::now();
    let timeout = Duration::from_millis(check["timeoutMs"].as_u64().unwrap_or(120000));
    let (code, stdout, stderr) = match run_pumping(host, move || {
        worktree::bounded_output(&mut cmd, timeout, 16 * 1024 * 1024)
    })? {
        Ok(out) => (
            out.status.code(),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        ),
        Err(err) => (None, String::new(), err.1),
    };
    let duration = start.elapsed().as_millis();
    let command = std::iter::once(command)
        .chain(args)
        .collect::<Vec<_>>()
        .join(" ");
    let log = storage::redact_text(&format!(
        "# Integration check: {name}\ncommand: {command}\nexitCode: {}\n\n## stdout\n{stdout}\n\n## stderr\n{stderr}",
        json!(code)
    ));
    let art = host.artifact(
        task,
        "test_result",
        task["planVersion"].as_i64().unwrap_or(1).max(1),
        &format!("{}.log", id("check")),
        &log,
        &format!("host:integration:{}", storage::redact_text(name)),
    )?;
    let summary = if !stderr.trim().is_empty() {
        stderr.trim()
    } else if !stdout.trim().is_empty() {
        stdout.trim()
    } else if code == Some(0) {
        "passed"
    } else {
        "failed"
    };
    let summary = storage::redact_text(summary)
        .replace(['\r', '\n'], " ")
        .chars()
        .take(240)
        .collect::<String>();
    Ok(json!({
        "name":storage::redact_text(name), "command":storage::redact_text(&command),
        "exitCode":code,"passed":code==Some(0),"durationMs":duration,
        "artifactId":art["artifactId"],"summary":summary
    }))
}

impl Host {
    // Serialize checks and ref updates without keeping SQLite locked across child processes.
    pub fn merge_lock(&self, item: &Value) -> Result<Option<fs::File>> {
        use sha2::{Digest, Sha256};
        let key = format!(
            "{}\0{}",
            text(item, "repoCommonDir")?,
            text(item, "targetBranch")?
        );
        let path = storage::directory(&self.home, &["worktrees", "locks"])?
            .join(format!("{:x}", Sha256::digest(key)));
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(e)) => Err(e.into()),
        }
    }

    fn merge_gate(&self, item: &Value) -> Result<(Value, Value, Value, Value)> {
        let t = text(item, "taskId")?;
        let task = self.task(t)?;
        self.idle(t)?;
        let wt = self.worktree(t)?;
        let current = self.latest_merge(t)?;
        if current["queueId"] != item["queueId"]
            || current["deliveryId"] != item["deliveryId"]
            || current["stage"] != item["stage"]
            || task["status"] != "REVIEW"
            || task["planVersion"] != item["planVersion"]
            || wt["targetBranch"] != item["targetBranch"]
            || wt["repoCommonDir"] != item["repoCommonDir"]
        {
            return Err(state());
        }
        let grant = self.matching_grant(&task, &wt)?;
        if grant.is_null() || grant["authorizationId"] != current["authorizationId"] {
            return Err(tasks::mismatch());
        }
        let (head, files) = self.inspect_delivery(&wt)?;
        if item["headCommit"] != head || files.is_empty() {
            return Err(state());
        }
        let delivery = self.one(
            "SELECT * FROM task_deliveries WHERE delivery_id=?",
            [text(item, "deliveryId")?],
        )?;
        let write=self.one("SELECT dispatch_id FROM executions WHERE task_id=? AND mode='workspace-write' ORDER BY attempt DESC LIMIT 1",[t])?;
        if delivery["dispatchId"] != write["dispatchId"]
            || delivery["headCommit"] != head
            || delivery["taskId"] != t
        {
            return Err(state());
        }
        let checks=self.rows("SELECT c.* FROM task_acceptance c WHERE c.id IN (SELECT max(id) FROM task_acceptance WHERE task_id=? AND head_commit=? AND plan_version=? AND write_dispatch_id IS ? GROUP BY criterion)",
            params![t,head,task["planVersion"].as_i64(),write["dispatchId"].as_str()])?;
        let required = task["acceptance"].as_array().ok_or_else(state)?;
        if checks.is_empty()
            || required.iter().any(|key| {
                !checks.iter().any(|c| {
                    c["criterion"] == key.as_str().unwrap_or_default().trim() && c["passed"] == true
                })
            })
        {
            return Err(state());
        }
        for c in checks {
            if c["passed"] != true {
                if required.is_empty() {
                    return Err(state());
                }
                continue;
            }
            if let Some(k) = c["evidenceArtifactId"].as_str() {
                let art = self.one(
                    "SELECT * FROM artifacts WHERE task_id=? AND artifact_id=?",
                    params![t, k],
                )?;
                self.verify(&art, io::sink())?;
            }
            if let Some(d)=c["dispatchId"].as_str()&&self.one("SELECT 1 FROM executions WHERE task_id=? AND dispatch_id=? AND status='SUCCEEDED' AND coalesce(plan_version,0)=?",params![t,d,task["planVersion"].as_i64()])?.is_null(){return Err(state())}
        }
        Ok((task, wt, grant, delivery))
    }

    pub fn process_merge(&mut self, item: &Value) -> Result<Value> {
        let _lock = self.merge_lock(item)?.ok_or_else(state)?;
        self.try_candidate(item, 3)
    }

    fn try_candidate(&mut self, item: &Value, remaining: u8) -> Result<Value> {
        let t = text(item, "taskId")?;
        let q = text(item, "queueId")?;
        if item["stage"] != "MERGE_PENDING" {
            return Err(state());
        }
        let (task, wt, grant, delivery) = self.merge_gate(item)?;
        if !self.one("SELECT 1 FROM merge_queue WHERE repo_common_dir=? AND target_branch=? AND stage='MERGING'",params![text(item,"repoCommonDir")?,text(item,"targetBranch")?])?.is_null(){return Err(state())}
        let root = Path::new(text(&wt, "repoRoot")?);
        let target = text(item, "targetBranch")?;
        let (_, base) = branch(root, Some(target))?;
        let head = text(item, "headCommit")?;
        let (status, stdout) = git_output_pumping(
            self,
            root,
            &[
                "merge-tree",
                "--write-tree",
                "--name-only",
                "-z",
                &base,
                head,
            ],
        )?;
        let tree = String::from_utf8(stdout).map_err(|_| invalid("Git path is not UTF-8"))?;
        let mut fields = tree.split_terminator('\0');
        let mut conflicts = vec![];
        let mut failure = None;
        let mut results = vec![];
        let mut candidate = None;
        if status.success() {
            let tree = fields.next().ok_or_else(state)?;
            let message = commit_message(&task, &delivery)?;
            let commit = git_pumping(
                self,
                root,
                &["commit-tree", tree, "-p", &base, "-m", &message],
            )?;
            let checks = grant["integrationChecks"].as_array().ok_or_else(state)?;
            if task["integrationChecks"]
                .as_array()
                .is_some_and(|list| list.iter().any(|c| !checks.contains(c)))
            {
                failure = Some("integration_check_requires_authorization")
            } else if !checks.is_empty() {
                let path = storage::directory(&self.home, &["worktrees", "integration"])?
                    .join(id("check"));
                let s = path.to_str().ok_or_else(state)?;
                git_pumping(self, root, &["worktree", "add", "--detach", s, &commit])?;
                for check in checks {
                    if self.matching_grant(&task, &wt)? != grant {
                        break;
                    }
                    let result = match check_command(self, &task, &path, check) {
                        Ok(result) => result,
                        Err(_) => {
                            failure = Some("integration_evidence_failed");
                            break;
                        }
                    };
                    if result["passed"] != true {
                        failure = Some("integration_check_failed")
                    }
                    results.push(result);
                    if failure.is_some() {
                        break;
                    }
                }
                let check_head = git_pumping(self, &path, &["rev-parse", "HEAD"])?;
                let check_dirty = {
                    let check_path = path.clone();
                    run_pumping(self, move || dirty(&check_path, false))??
                };
                if check_head != commit || check_dirty["hasLocalChanges"] == true {
                    failure = Some("integration_workspace_changed")
                }
                if git_pumping(self, root, &["worktree", "remove", s]).is_err() {
                    failure = Some("integration_cleanup_failed")
                }
            }
            candidate = Some(commit);
        } else if status.code() == Some(1) {
            conflicts.extend(fields.skip(1).take_while(|path| !path.is_empty()));
            failure = Some("merge_conflict")
        } else {
            failure = Some("git_error")
        }
        let failed = results
            .iter()
            .filter(|v| v["passed"] != true)
            .collect::<Vec<_>>();
        let tx = self.begin()?;
        let latest = self.latest_merge(t)?;
        if latest["queueId"] == q
            && latest["deliveryId"] == item["deliveryId"]
            && latest["stage"] == "AWAITING_AUTH"
        {
            return Ok(latest);
        }
        if latest != *item || self.task(t)? != task || self.matching_grant(&task, &wt)? != grant {
            return Err(state());
        }
        // Only rebuild before recording any intent to update the ref. Keep the branch
        // lock and recheck authorization, HEAD and evidence for every new candidate.
        if failure.is_none() && branch(root, Some(target))?.1 != base {
            if remaining > 1 {
                drop(tx);
                return self.try_candidate(item, remaining - 1);
            }
            failure = Some("target_branch_kept_advancing");
        }
        let at = now();
        let attempts: i64 = self.db.query_row(
            "SELECT coalesce(sum(attempt),0) FROM merge_queue WHERE task_id=? AND plan_version=?",
            params![t, item["planVersion"].as_i64()],
            |r| r.get(0),
        )?;
        let exhausted = attempts + 1 >= item["maxAttempts"].as_i64().ok_or_else(state)?;
        let stage = if failure.is_some() {
            if matches!(failure, Some("git_error" | "target_branch_kept_advancing")) || exhausted {
                "BLOCKED"
            } else {
                "REWORK"
            }
        } else {
            "MERGING"
        };
        let next_action =
            (stage == "REWORK").then(|| format!("Rework task {t} and re-submit delivery"));
        self.db.execute("UPDATE merge_queue SET stage=?,attempt=attempt+1,expected_target_commit=?,candidate_commit=?,check_results_json=?,failed_checks_json=?,conflict_files_json=?,failure_reason=?,next_action=?,merge_intent_phase=?,updated_at=? WHERE queue_id=?",
            params![stage,base,candidate,json!(results),json!(failed),json!(conflicts),failure,next_action,if failure.is_none(){"UPDATING_REF"}else{"NONE"},at,q])?;
        if let Some(reason) = failure {
            let (status, stop) = if reason == "target_branch_kept_advancing" {
                ("BLOCKED", reason.to_owned())
            } else if exhausted {
                ("BLOCKED", "rework_budget_exhausted".to_owned())
            } else if stage == "REWORK" {
                ("REVIEW", format!("integration_{reason}"))
            } else {
                ("BLOCKED", reason.to_owned())
            };
            self.db.execute("UPDATE tasks SET status=?,stop_reason=?,version=version+1,updated_at=? WHERE task_id=?",params![status,stop,at,t])?;
            self.reconcile(text(&task, "runId")?)?;
            tx.commit()?;
            let current = self.latest_merge(t)?;
            self.emit(&task, "integration.updated", stage, current.clone())?;
            return Ok(current);
        }
        tx.commit()?;
        let tx = self.begin()?;
        let current = self.latest_merge(t)?;
        let commit = candidate.ok_or_else(state)?;
        if current["queueId"] != q
            || current["stage"] != "MERGING"
            || current["candidateCommit"] != commit
        {
            return Err(state());
        }
        let apply = || -> Result<()> {
            self.merge_gate(&current)?;
            if branch(root, Some(target))?.1 != base {
                return Err(state());
            }
            let reference = format!("refs/heads/{target}");
            let worktrees = git(root, &["worktree", "list", "--porcelain", "-z"])?;
            let mut checkout = None;
            let mut location = None;
            for line in worktrees.split('\0') {
                if let Some(s) = line.strip_prefix("worktree ") {
                    location = Some(s)
                }
                if line.strip_prefix("branch ") == Some(reference.as_str()) {
                    checkout = location
                }
            }
            if let Some(path) = checkout {
                let path = dunce::canonicalize(path)?;
                if path != root
                    || git(root, &["symbolic-ref", "HEAD"])? != reference
                    || dirty(root, false)?["hasLocalChanges"] == true
                {
                    return Err(state());
                }
                git(
                    root,
                    &["merge", "--ff-only", "--no-overwrite-ignore", &commit],
                )?;
            } else {
                git(root, &["update-ref", &reference, &commit, &base])?;
            }
            if branch(root, Some(target))?.1 != commit {
                return Err(state());
            }
            Ok(())
        };
        // The ref may already have moved. Leave the committed intent for recovery.
        let success = match apply() {
            Err(err @ Failure("EXECUTION_TIMEOUT", _)) => return Err(err),
            other => other.is_ok(),
        };
        let stage = if success { "MERGED" } else { "BLOCKED" };
        self.db.execute("UPDATE merge_queue SET stage=?,merged_commit=?,failure_reason=?,next_action=NULL,merge_intent_phase='NONE',updated_at=? WHERE queue_id=?",params![stage,success.then_some(&commit),(!success).then_some("target_or_delivery_changed"),now(),q])?;
        self.db.execute(
            "UPDATE tasks SET status=?,stop_reason=NULL,version=version+1,updated_at=? WHERE task_id=?",
            params![if success { "DONE" } else { "REVIEW" }, now(), t],
        )?;
        self.reconcile(text(&task, "runId")?)?;
        tx.commit()?;
        if success {
            self.cleanup_done(t)?;
        }
        let updated = self.latest_merge(t)?;
        self.emit(&task, "integration.updated", stage, updated.clone())?;
        Ok(updated)
    }

    pub fn merge_manage(&mut self, p: &Value) -> Result<Value> {
        let action = text(p, "action")?;
        let repo = self.repo_filter(p)?;
        let target = p["targetBranch"]
            .as_str()
            .map(|s| s.trim_start_matches("refs/heads/"));
        let items=self.rows("SELECT * FROM merge_queue WHERE (?1 IS NULL OR task_id=?1) AND (?2 IS NULL OR run_id=?2) AND (?3 IS NULL OR repo_common_dir=?3) AND (?4 IS NULL OR target_branch=?4) ORDER BY rowid",params![p["taskId"].as_str(),p["runId"].as_str(),repo,target])?;
        if action == "status" {
            return Ok(json!({"integrations":items}));
        }
        if action == "process" {
            let mut processed = vec![];
            for item in items {
                if item["stage"] == "MERGE_PENDING" {
                    processed.push(self.process_merge(&item)?);
                }
            }
            return Ok(json!({"processed":processed}));
        }
        let t = text(p, "taskId")?;
        let Some(item) = items.last() else {
            return Ok(json!({"cancelled":false,"reason":"no_integration_found"}));
        };
        if matches!(item["stage"].as_str(), Some("MERGED" | "NO_CHANGES")) {
            if action == "retry" {
                let cleanup = self.cleanup_done(t)?;
                let updated = self.latest_merge(t)?;
                self.emit(
                    &self.task(t)?,
                    "integration.updated",
                    text(&updated, "stage")?,
                    updated.clone(),
                )?;
                return Ok(
                    json!({"cleanup":cleanup,"integrations":[updated],"mergedCommit":item["mergedCommit"]}),
                );
            }
            return Ok(
                json!({"cancelled":false,"reason":"already_merged_no_rollback","mergedCommit":item["mergedCommit"]}),
            );
        }
        if action == "retry" && p["retryCleanup"] == true {
            return Err(state());
        }
        let tx = self.begin()?;
        self.idle(t)?;
        let q = text(item, "queueId")?;
        if self.latest_merge(t)? != *item || item["stage"] == "MERGING" {
            return Err(state());
        }
        if action == "cancel" {
            self.db.execute("UPDATE merge_queue SET stage='BLOCKED',failure_reason=?,updated_at=? WHERE queue_id=?",params![p["reason"].as_str().unwrap_or("cancelled"),now(),q])?;
            self.db.execute("UPDATE tasks SET status='CANCELLED',version=version+1,updated_at=? WHERE task_id=?",params![now(),t])?;
            self.reconcile(text(item, "runId")?)?;
            tx.commit()?;
            return Ok(json!({"cancelled":true}));
        }
        let task = self.task(t)?;
        let advanced = task["status"] == "BLOCKED"
            && task["stopReason"] == "target_branch_kept_advancing"
            && item["stage"] == "BLOCKED"
            && item["failureReason"] == "target_branch_kept_advancing";
        if task["status"] != "REVIEW" && !advanced {
            return Err(state());
        }
        let grant = self.matching_grant(&task, &self.worktree(t)?)?;
        if grant.is_null() {
            return Err(tasks::mismatch());
        }
        if advanced {
            self.db.execute("UPDATE tasks SET status='REVIEW',stop_reason=NULL,updated_at=?,version=version+1 WHERE task_id=?",params![now(),t])?;
            self.reconcile(text(&task, "runId")?)?;
        }
        self.db.execute("UPDATE merge_queue SET stage='MERGE_PENDING',authorization_id=?,failure_reason=NULL,next_action=NULL,updated_at=? WHERE queue_id=?",params![text(&grant,"authorizationId")?,now(),q])?;
        tx.commit()?;
        Ok(json!({"processed":[self.process_merge(&self.latest_merge(t)?)?]}))
    }
}
