use super::*;
use rusqlite::params;
use tasks::state;
use worktree::{branch, dirty, git};

pub fn check_path(path: &str, subdir: &str) -> Result<()> {
    if !subdir.is_empty() && !path.starts_with(&format!("{subdir}/")) {
        return Err(Failure(
            "INVALID_STATE_TRANSITION",
            "out_of_scope_path".into(),
        ));
    }
    let name = path
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(
        name.as_str(),
        ".env.example" | ".env.sample" | ".env.template"
    ) && (matches!(
        name.as_str(),
        ".env" | ".npmrc" | "id_rsa" | "id_ed25519" | "credentials.json"
    ) || name.starts_with(".env.")
        || name.ends_with(".pem")
        || name.ends_with(".key"))
    {
        return Err(Failure(
            "INVALID_STATE_TRANSITION",
            "sensitive_file_detected".into(),
        ));
    }
    Ok(())
}
impl Host {
    pub fn inspect_delivery(&self, wt: &Value) -> Result<(String, Vec<String>)> {
        self.ownership(wt)?;
        let path = Path::new(text(wt, "path")?);
        if dirty(path, false)?["hasLocalChanges"] == true {
            return Err(Failure(
                "INVALID_STATE_TRANSITION",
                "uncommitted_changes".into(),
            ));
        }
        let head = git(path, &["rev-parse", "HEAD"])?;
        let base = text(wt, "baseCommit")?;
        let (_, target) = branch(path, Some(text(wt, "targetBranch")?))?;
        let merge_base = git(path, &["merge-base", &head, &target])?;
        git(path, &["merge-base", "--is-ancestor", base, &merge_base])?;
        let files = git(
            path,
            &[
                "diff",
                "--no-renames",
                "--name-only",
                "-z",
                &merge_base,
                &head,
                "--",
            ],
        )?;
        let mut changes = vec![];
        for file in files.split_terminator('\0') {
            check_path(file, wt["relativeSubdir"].as_str().unwrap_or_default())?;
            changes.push(file.to_owned())
        }
        drafts::verify(self, wt, &head, &changes)?;
        Ok((head, changes))
    }
    pub fn latest_merge(&self, t: &str) -> Result<Value> {
        self.one(
            "SELECT * FROM merge_queue WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
            [t],
        )
    }
    pub fn enqueue(
        &self,
        task: &Value,
        wt: &Value,
        p: &Value,
        head: &str,
        files: &[String],
        write: &Value,
    ) -> Result<Value> {
        let t = text(task, "taskId")?;
        let run = text(task, "runId")?;
        let target = text(wt, "targetBranch")?;
        let version = task["planVersion"].as_i64().ok_or_else(state)?;
        let previous = self.latest_merge(t)?;
        if matches!(
            previous["stage"].as_str(),
            Some("MERGING" | "MERGED" | "NO_CHANGES")
        ) {
            return Err(state());
        }
        let authorization_record = self.matching_grant(task, wt)?;
        let stage = if files.is_empty() {
            "NO_CHANGES"
        } else if authorization_record.is_null() {
            "AWAITING_AUTH"
        } else {
            "MERGE_PENDING"
        };
        let evidence=self.rows("SELECT evidence_artifact_id FROM task_acceptance WHERE task_id=? AND plan_version=? AND head_commit=? AND passed=1 AND evidence_artifact_id IS NOT NULL",params![t,version,head])?;
        let refs = evidence
            .iter()
            .map(|v| &v["evidenceArtifactId"])
            .collect::<Vec<_>>();
        let at = now();
        let delivery = id("delivery");
        let common = text(wt, "repoCommonDir")?;
        let name = text(wt, "branch")?;
        let dispatch = write["dispatchId"].as_str();
        self.db.execute("INSERT INTO task_deliveries(delivery_id,task_id,run_id,dispatch_id,plan_version,repo_common_dir,repo_root,relative_subdir,target_branch,worktree_branch,worktree_path,base_commit,head_commit,changed_files_json,no_changes,no_changes_reason,evidence_artifact_ids_json,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![delivery,t,run,dispatch,version,common,text(wt,"repoRoot")?,wt["relativeSubdir"].as_str(),target,name,text(wt,"path")?,text(wt,"baseCommit")?,head,json!(files),files.is_empty(),p["noChangesReason"].as_str(),json!(refs),at])?;
        if let Some(checks) = p.get("integrationChecks") {
            let mut all = task["integrationChecks"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for c in checks.as_array().into_iter().flatten() {
                if !all.contains(c) {
                    all.push(c.clone());
                }
            }
            self.db.execute(
                "UPDATE tasks SET integration_checks_json=? WHERE task_id=?",
                params![json!(all), t],
            )?;
        }
        let next_action = (stage == "AWAITING_AUTH")
            .then(|| format!("zimo merge authorize --task {t} --target-branch {target}"));
        self.db.execute("UPDATE merge_queue SET stage='BLOCKED',failure_reason='superseded_delivery',updated_at=? WHERE task_id=? AND stage IN ('AWAITING_AUTH','MERGE_PENDING','REWORK')",params![at,t])?;
        self.one("INSERT INTO merge_queue(queue_id,task_id,run_id,delivery_id,plan_version,repo_common_dir,target_branch,worktree_branch,head_commit,stage,authorization_id,failure_reason,next_action,enqueued_at,updated_at,max_attempts)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,plan_version,head_commit,target_branch) DO UPDATE SET max_attempts=excluded.max_attempts,delivery_id=excluded.delivery_id,stage=excluded.stage,authorization_id=excluded.authorization_id,failure_reason=excluded.failure_reason,next_action=excluded.next_action,updated_at=excluded.updated_at RETURNING *",
            params![id("mq"),t,run,delivery,version,common,target,name,head,stage,authorization_record["authorizationId"].as_str(),(stage=="AWAITING_AUTH").then_some("merge_authorization_required"),next_action,at,at,task["budget"]["maxReworkAttempts"].as_i64().unwrap_or(3)])
    }

    pub fn completion_result(
        &self,
        task: &Value,
        passed: bool,
        missing: Vec<&str>,
        failed: Vec<&str>,
        integration: &Value,
        reason: Option<&str>,
    ) -> Result<Value> {
        let t = text(task, "taskId")?;
        let current = self.task(t)?;
        let run = self.one(
            "SELECT status FROM runs WHERE run_id=?",
            [text(task, "runId")?],
        )?;
        let checks = self.rows(
            "SELECT * FROM task_acceptance WHERE task_id=? ORDER BY id",
            [t],
        )?;
        Ok(
            json!({"taskId":t,"runId":task["runId"],"taskStatus":current["status"],"runStatus":run["status"],"completed":current["status"]=="DONE"&&passed,
            "acceptancePassed":passed,"missingCriteria":missing,"failedCriteria":failed,"acceptanceResults":checks,
            "reason":reason.or(integration["failureReason"].as_str()),"integration":integration,"integrationStage":integration["stage"],"deliveryId":integration["deliveryId"],"mergedCommit":integration["mergedCommit"]}),
        )
    }
}
