use super::*;
use rusqlite::params;
use tasks::{mismatch, state};
use worktree::{branch, common};

impl Host {
    pub fn repo_filter(&self, p: &Value) -> Result<Option<String>> {
        if let Some(s) = p["workspace"].as_str() {
            let dir = common(&self.workspace(s)?)?;
            if p.get("repoCommonDir").is_some_and(|v| *v != json!(dir)) {
                return Err(mismatch());
            }
            Ok(Some(dir.to_str().ok_or_else(state)?.into()))
        } else {
            Ok(p["repoCommonDir"].as_str().map(String::from))
        }
    }
    pub fn matching_grant(&self, task: &Value, wt: &Value) -> Result<Value> {
        self.one("SELECT * FROM merge_authorizations WHERE active=1 AND repo_common_dir=? AND target_branch=?
            AND ((scope='run' AND run_id=?) OR (scope='task' AND ? IN (SELECT value FROM json_each(allowed_task_ids_json))))
            ORDER BY scope='task' DESC,rowid DESC LIMIT 1",params![text(wt,"repoCommonDir")?,text(wt,"targetBranch")?,text(task,"runId")?,text(task,"taskId")?])
    }
    pub fn grant(&self, p: &Value) -> Result<Value> {
        let mut ids = p
            .get("taskIds")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(t) = p.get("taskId")
            && !ids.contains(t)
        {
            ids.push(t.clone())
        }
        let task = if let Some(t) = ids.first() {
            self.task(t.as_str().ok_or_else(state)?)?
        } else {
            Value::Null
        };
        let kind = p["scope"]
            .as_str()
            .unwrap_or(if ids.is_empty() { "run" } else { "task" });
        let run = if kind == "run" {
            ids.clear();
            Some(
                p["runId"]
                    .as_str()
                    .or(task["runId"].as_str())
                    .ok_or_else(|| invalid("Missing runId"))?,
            )
        } else {
            if ids.is_empty() {
                return Err(invalid("Missing task ids"));
            }
            None
        };
        let fallback = self.one("SELECT workspace FROM runs WHERE run_id=?", [run])?;
        let ws = self.workspace(
            p["workspace"]
                .as_str()
                .or(task["workspace"].as_str())
                .or(fallback["workspace"].as_str())
                .ok_or_else(|| invalid("Missing workspace"))?,
        )?;
        let repo = common(&ws)?;
        if p.get("repoCommonDir").is_some_and(|v| *v != json!(repo)) {
            return Err(mismatch());
        }
        let (target, _) = branch(
            &ws,
            p["targetBranch"].as_str().or(task["targetBranch"].as_str()),
        )?;
        for key in &ids {
            let t = self.task(key.as_str().ok_or_else(state)?)?;
            if common(&self.workspace(text(&t, "workspace")?)?)? != repo {
                return Err(mismatch());
            }
        }
        let grant = id("mauth");
        self.db.execute("INSERT INTO merge_authorizations(authorization_id,repo_common_dir,target_branch,scope,run_id,allowed_task_ids_json,integration_checks_json,approval_id,authorized_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            params![grant,repo.to_str(),target,kind,run,json!(ids),p.get("integrationChecks").unwrap_or(&json!([])),p["approvalId"].as_str(),p["authorizedBy"].as_str().unwrap_or("cli-user"),now()])?;
        self.db.execute("UPDATE merge_queue SET stage='MERGE_PENDING',authorization_id=?,failure_reason=NULL,next_action=NULL,updated_at=? WHERE repo_common_dir=? AND target_branch=? AND stage='AWAITING_AUTH' AND (run_id=? OR task_id IN(SELECT value FROM json_each(?)))",params![grant,now(),repo.to_str(),target,run,json!(ids)])?;
        self.one(
            "SELECT * FROM merge_authorizations WHERE authorization_id=?",
            [grant],
        )
    }

    pub fn authorize(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let result = match text(p, "action")? {
            "grant" => {
                let record = self.grant(p)?;
                let mut response = json!({});
                response["authorization"] = record;
                response
            }
            action => {
                let repo = self.repo_filter(p)?;
                let target = p["targetBranch"]
                    .as_str()
                    .map(|s| s.trim_start_matches("refs/heads/"));
                let auths=self.rows("SELECT * FROM merge_authorizations WHERE (?1 IS NULL OR repo_common_dir=?1) AND (?2 IS NULL OR target_branch=?2) AND (?3 IS NULL OR authorization_id=?3) AND (?4 IS NULL OR run_id=?4) AND (?5 IS NULL OR ?5 IN (SELECT value FROM json_each(allowed_task_ids_json))) ORDER BY rowid DESC",params![repo,target,p["authorizationId"].as_str(),p["runId"].as_str(),p["taskId"].as_str()])?;
                if action == "list" {
                    return Ok(json!({"authorizations":auths}));
                }
                let mut count = 0;
                for a in auths {
                    let key = text(&a, "authorizationId")?;
                    count+=self.db.execute("UPDATE merge_authorizations SET active=0,revoked_at=?,revoked_by=?,revoke_reason=? WHERE authorization_id=? AND active=1",params![now(),p["authorizedBy"].as_str().unwrap_or("cli-user"),p["reason"].as_str(),key])?;
                    self.db.execute("UPDATE merge_queue SET stage='AWAITING_AUTH',authorization_id=NULL,failure_reason='merge_authorization_revoked',updated_at=? WHERE authorization_id=? AND stage='MERGE_PENDING'",params![now(),key])?;
                }
                json!({"revokedCount":count})
            }
        };
        tx.commit()?;
        Ok(result)
    }
}
