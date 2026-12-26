use super::*;
use rusqlite::params;

pub struct Queued {
    pub params: Value,
    pub ticket: Value,
    pub version: i64,
    pub workspace: PathBuf,
    run: String,
}

fn isolated(p: &Value, ws: &Path, stored: &Value) -> bool {
    p["mode"] == "workspace-write"
        && (!stored.is_null()
            || (p["useWorktree"] != false && ws.ancestors().any(|dir| dir.join(".git").exists())))
}

impl Queued {
    pub fn new(
        p: &Value,
        task: &Value,
        stored: &Value,
        ws: &Path,
        dispatch: String,
        attempt: i64,
    ) -> Result<Self> {
        let mut params = p.clone();
        let mut ticket = json!({"taskId":p["taskId"],"worker":p["worker"],"dispatchId":dispatch,
            "sessionId":format!("queued:{dispatch}"),"attempt":attempt,"status":"QUEUED","startedAt":now(),"idempotentHit":false});
        if isolated(p, ws, stored) {
            let requested = p["targetBranch"]
                .as_str()
                .or(stored["targetBranch"].as_str())
                .or(task["targetBranch"].as_str());
            let (target, _) = worktree::branch(ws, requested)?;
            ticket["targetBranch"] = json!(target);
            ticket["repoCommonDir"] = json!(worktree::common(ws)?);
            params["targetBranch"] = json!(target);
            params["useWorktree"] = json!(true);
        }
        Ok(Self {
            params,
            ticket,
            version: task["version"].as_i64().ok_or_else(tasks::state)?,
            workspace: ws.into(),
            run: text(task, "runId")?.into(),
        })
    }
}

impl Host {
    pub fn waiting(&self, p: &Value, ws: &Path, stored: &Value, queued: bool) -> Result<bool> {
        let mut waiting = false;
        for dep in p["dependsOn"].as_array().into_iter().flatten() {
            if dep == &p["taskId"] {
                return Err(invalid("Task cannot depend on itself"));
            }
            let id = dep.as_str().ok_or_else(tasks::state)?;
            let task = self.task(id)?;
            match text(&task, "status")? {
                "DONE" => (),
                status @ ("FAILED" | "CANCELLED" | "BLOCKED") => {
                    return Err(Failure(
                        "INVALID_STATE_TRANSITION",
                        format!("dependency_{}:{id}", status.to_ascii_lowercase()),
                    ));
                }
                _ => waiting = true,
            }
        }
        if waiting {
            return Ok(true);
        }
        let active = self.rows(
            "SELECT mode,workspace FROM executions WHERE status IN ('STARTING','RUNNING')",
            [],
        )?;
        let conflict = if active.len() >= 8 {
            Some(Failure(
                "TASK_ALREADY_RUNNING",
                "Host concurrency limit reached".into(),
            ))
        } else if p["mode"] == "workspace-write"
            && !isolated(p, ws, stored)
            && active.iter().any(|e| {
                e["mode"] == "workspace-write"
                    && e["workspace"].as_str().is_some_and(|other| {
                        ws.starts_with(other) || Path::new(other).starts_with(ws)
                    })
            })
        {
            Some(Failure(
                "WORKSPACE_WRITE_CONFLICT",
                "Workspace already has a writer".into(),
            ))
        } else {
            None
        };
        match conflict {
            None => Ok(false),
            Some(_) if queued || p["queueOnConflict"] == true => Ok(true),
            Some(error) => Err(error),
        }
    }

    pub fn stop_queued(&self, q: &Queued, status: &str, reason: &str) -> Result<bool> {
        let tx = self.begin()?;
        let changed = self.db.execute("UPDATE tasks SET status=?,stop_reason=?,updated_at=?,version=version+1 WHERE task_id=? AND version=? AND status IN ('READY','REVIEW')",
            params![status,reason,now(),text(&q.params,"taskId")?,q.version])? == 1;
        if changed {
            self.reconcile(&q.run)?;
        }
        tx.commit()?;
        Ok(changed)
    }

    pub fn drain_queue(&mut self, closing: bool) -> Result<()> {
        let mut entries = std::mem::take(&mut self.queued);
        entries.sort_by(|a, b| {
            b.params["priority"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a.params["priority"].as_i64().unwrap_or(0))
                .then_with(|| {
                    a.ticket["startedAt"]
                        .as_str()
                        .cmp(&b.ticket["startedAt"].as_str())
                })
                .then_with(|| {
                    a.ticket["taskId"]
                        .as_str()
                        .cmp(&b.ticket["taskId"].as_str())
                })
        });
        for mut q in entries {
            if closing {
                self.stop_queued(&q, "CANCELLED", "host_closed_before_dispatch")?;
                continue;
            }
            // Poll without a write lock. Dispatch repeats all gates in its transaction.
            let stored = self.worktree(text(&q.params, "taskId")?)?;
            if matches!(
                self.waiting(&q.params, &q.workspace, &stored, true),
                Ok(true)
            ) {
                self.queued.push(q);
                continue;
            }
            match self.dispatch(&q.params, false, Some(&q)) {
                Ok(result) if result["status"] == "QUEUED" => self.queued.push(q),
                Ok(_) => {
                    if let Some((ctx, result)) = self.pending.take() {
                        self.finish(ctx, result)?;
                    }
                }
                Err(err) => {
                    let reason = if err.1.starts_with("dependency_") {
                        err.1
                    } else {
                        format!("queued_dispatch_failed:{}", err.0)
                    };
                    self.stop_queued(&q, "BLOCKED", &reason)?;
                    q.ticket["runId"] = json!(q.run);
                    self.emit(&q.ticket, "error", "BLOCKED", json!({"reason":reason}))?;
                }
            }
        }
        Ok(())
    }
}
