use super::*;
use rusqlite::params;

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use winapi::um::{
        handleapi::CloseHandle, processthreadsapi::OpenProcess, synchapi::WaitForSingleObject,
        winbase::WAIT_OBJECT_0, winnt::SYNCHRONIZE,
    };
    // SAFETY: we only wait on a successful OpenProcess and close the handle once.
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if h.is_null() {
            return io::Error::last_os_error().raw_os_error() != Some(87);
        }
        let running = WaitForSingleObject(h, 0) != WAIT_OBJECT_0;
        CloseHandle(h);
        running
    }
}
#[cfg(unix)]
fn alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: signal zero checks existence without delivering a signal.
    unsafe {
        libc::kill(pid, 0) == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

impl Host {
    pub fn recover(&self) -> Result<()> {
        let tx = self.begin()?;
        let mut stale = vec![];
        let at = now();
        for e in self.rows("SELECT e.*,t.run_id FROM executions e JOIN tasks t USING(task_id) WHERE e.status IN ('STARTING','RUNNING')",[])?{
            if let Some(pid)=e["hostPid"].as_u64().and_then(|n|u32::try_from(n).ok()) && pid!=std::process::id() && pid>0 && alive(pid){continue}
            self.db.execute("UPDATE sessions SET status='CLOSED',updated_at=? WHERE session_id=?",params![at,e["sessionId"].as_str()])?;
            self.db.execute("UPDATE executions SET status='UNKNOWN',error_message='host_restarted_before_completion',ended_at=? WHERE dispatch_id=?",params![at,text(&e,"dispatchId")?])?;
            self.db.execute("UPDATE tasks SET status='UNKNOWN',version=version+1,updated_at=?,stop_reason='host_restarted_before_completion' WHERE task_id=? AND status='RUNNING'",params![at,text(&e,"taskId")?])?;
            self.reconcile(text(&e,"runId")?)?;
            stale.push(e);
        }
        tx.commit()?;
        for item in self.rows("SELECT * FROM merge_queue WHERE stage='MERGING'", [])? {
            let Some(_lock) = self.merge_lock(&item)? else {
                continue;
            };
            let t = text(&item, "taskId")?;
            let task = self.task(t)?;
            let Ok(ws) = self.workspace(text(&task, "workspace")?) else {
                continue;
            };
            let wt = self.worktree(t)?;
            let repo = Path::new(text(&wt, "repoRoot")?);
            let current = (|| {
                let common = worktree::common(&ws)?;
                if common != Path::new(text(&item, "repoCommonDir")?)
                    || worktree::common(repo)? != common
                {
                    return Err(tasks::state());
                }
                Ok(worktree::branch(repo, Some(text(&item, "targetBranch")?))?.1)
            })();
            let candidate = item["candidateCommit"].as_str();
            let (stage, status, reason) = match current {
                Ok(ref head)
                    if candidate.is_some_and(|c| {
                        c.len() >= 40
                            && c.bytes().all(|b| b.is_ascii_hexdigit())
                            && worktree::git(repo, &["merge-base", "--is-ancestor", c, head])
                                .is_ok()
                    }) =>
                {
                    ("MERGED", "DONE", None)
                }
                Ok(ref head) if item["expectedTargetCommit"] == *head => (
                    "MERGE_PENDING",
                    "REVIEW",
                    Some("interrupted_before_target_update"),
                ),
                _ => (
                    "BLOCKED",
                    "BLOCKED",
                    Some("interrupted_merge_ambiguous_state"),
                ),
            };
            let tx = self.begin()?;
            if self.latest_merge(t)? != item || self.task(t)? != task {
                continue;
            }
            self.db.execute("UPDATE merge_queue SET stage=?1,merged_commit=CASE WHEN ?1='MERGED' THEN candidate_commit END,candidate_commit=CASE WHEN ?1!='MERGE_PENDING' THEN candidate_commit END,failure_reason=?2,merge_intent_phase='NONE',updated_at=?3 WHERE queue_id=?4",params![stage,reason,at,text(&item,"queueId")?])?;
            self.db.execute("UPDATE tasks SET status=?,stop_reason=?,updated_at=?,version=version+1 WHERE task_id=? AND status!='CANCELLED'",params![status,reason,at,t])?;
            self.reconcile(text(&task, "runId")?)?;
            tx.commit()?;
        }
        for e in stale {
            self.emit(
                &e,
                "error",
                "UNKNOWN",
                json!({"reason":"host_restarted_before_completion","previousStatus":e["status"]}),
            )?;
        }
        Ok(())
    }
    pub fn recovery_status(&self) -> Result<Value> {
        let external=self.rows("SELECT host_pid FROM executions WHERE status IN ('STARTING','RUNNING') AND host_pid<>?",[std::process::id()])?.iter().filter(|row|row["hostPid"].as_u64().and_then(|n|u32::try_from(n).ok()).is_some_and(|p|p>0&&alive(p))).count();
        Ok(json!({
            "liveExternalCount":external,
            "unknownExecutions":self.rows("SELECT * FROM executions WHERE status='UNKNOWN' ORDER BY started_at DESC",[])?,
            "pendingApprovals":self.rows("SELECT * FROM approvals WHERE status='PENDING' ORDER BY created_at DESC",[])?,
            "approvedUnconsumed":self.rows("SELECT * FROM approvals WHERE status='APPROVED' ORDER BY created_at DESC",[])?,
            "explicitlyCancelledTasks":self.rows("SELECT * FROM tasks WHERE status='CANCELLED' ORDER BY updated_at DESC",[])?,
            "pendingIntegrations":self.rows("SELECT * FROM merge_queue WHERE stage IN ('AWAITING_AUTH','MERGE_PENDING','REWORK')",[])?,
            "blockedIntegrations":self.rows("SELECT * FROM merge_queue WHERE stage='BLOCKED'",[])?,
            "interruptedMerges":self.rows("SELECT * FROM merge_queue WHERE stage='MERGING'",[])?,
            "blockedTasks":self.rows("SELECT * FROM tasks WHERE status='BLOCKED' ORDER BY updated_at DESC",[])?
        }))
    }
}

#[test]
fn own_process_is_live() {
    assert!(alive(std::process::id()));
}
