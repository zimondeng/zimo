use super::*;
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    process::{Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tasks::state;

pub struct PendingWorktree<'a> {
    host: &'a Host,
    root: PathBuf,
    path: String,
    branch: String,
    base: String,
    pub committed: bool,
    pub snapshot: Option<Value>,
}

impl Drop for PendingWorktree<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        // Never force removal or delete a branch that has advanced.
        let rollback = || -> Result<()> {
            if dirty(Path::new(&self.path), true)?["hasLocalChanges"] == true {
                return Err(state());
            }
            git(&self.root, &["worktree", "remove", &self.path])?;
            let (registry, mut entries) = self.host.registry()?;
            let count = entries.len();
            entries.retain(|r| r["path"] != self.path || r["branch"] != self.branch);
            if entries.len() != count {
                self.host.save_registry(&registry, &entries)?;
            }
            git(
                &self.root,
                &[
                    "update-ref",
                    "-d",
                    &format!("refs/heads/{}", self.branch),
                    &self.base,
                ],
            )?;
            Ok(())
        };
        if let Err(e) = rollback() {
            eprintln!("Worktree rollback incomplete for {}: {}", self.branch, e.1);
        }
    }
}

pub fn bounded_output(
    cmd: &mut Command,
    timeout: Duration,
    limit: u64,
) -> Result<std::process::Output> {
    let start = Instant::now();
    cmd.stdin(Stdio::null()).stdout(Stdio::piped());
    let mut child = process::spawn_group(cmd)?;
    let timed_out = || Failure("EXECUTION_TIMEOUT", "Command timed out".into());
    let result = (|| {
        // Drain both pipes concurrently, including inherited handles held by descendants.
        let (tx, rx) = mpsc::channel();
        let read = |mut pipe: Box<dyn Read + Send>, index: usize| {
            let tx = tx.clone();
            thread::Builder::new().spawn(move || {
                let mut bytes = Vec::new();
                let read = pipe.by_ref().take(limit + 1).read_to_end(&mut bytes);
                let _ = tx.send(read.map(|_| (index, bytes)));
            })
        };
        read(Box::new(child.inner().stdout.take().ok_or_else(state)?), 0)?;
        let mut pipes = 1;
        if let Some(stderr) = child.inner().stderr.take() {
            read(Box::new(stderr), 1)?;
            pipes += 1;
        }
        drop(tx);
        let mut output = [vec![], vec![]];
        for _ in 0..pipes {
            let (index, bytes) = rx
                .recv_timeout(timeout.saturating_sub(start.elapsed()))
                .map_err(|error| match error {
                    mpsc::RecvTimeoutError::Timeout => timed_out(),
                    mpsc::RecvTimeoutError::Disconnected => state(),
                })??;
            if bytes.len() as u64 > limit {
                return Err(Failure(
                    "INVALID_STATE_TRANSITION",
                    "Command output exceeds limit".into(),
                ));
            }
            output[index] = bytes;
        }
        let [stdout, stderr] = output;
        loop {
            if let Some(status) = child.inner().try_wait()? {
                return Ok(std::process::Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            if start.elapsed() >= timeout {
                return Err(timed_out());
            }
            thread::sleep(Duration::from_millis(1));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.inner().wait();
    }
    result
}

pub fn git_output(ws: &Path, args: &[&str]) -> Result<(ExitStatus, Vec<u8>)> {
    let mut cmd = process::child_command("git");
    cmd.current_dir(ws).env("GIT_TERMINAL_PROMPT", "0");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        cmd.env_remove(key);
    }
    cmd.args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "--no-pager",
    ])
    .args(args);
    let (seconds, limit) = if args.starts_with(&["status"]) && args.ends_with(&["--", "."]) {
        (5, 1024 * 1024)
    } else {
        (15, 16 * 1024 * 1024)
    };
    cmd.stderr(Stdio::null());
    let output = bounded_output(&mut cmd, Duration::from_secs(seconds), limit)?;
    Ok((output.status, output.stdout))
}

pub fn git(ws: &Path, args: &[&str]) -> Result<String> {
    let (status, stdout) = git_output(ws, args)?;
    if !status.success() {
        return Err(Failure(
            "INVALID_STATE_TRANSITION",
            format!("Git {} failed", args[0]),
        ));
    }
    Ok(String::from_utf8(stdout)
        .map_err(|_| invalid("Git path is not UTF-8"))?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}
pub fn common(ws: &Path) -> Result<PathBuf> {
    Ok(dunce::canonicalize(git(
        ws,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?)?)
}
pub fn branch(ws: &Path, requested: Option<&str>) -> Result<(String, String)> {
    let target = match requested {
        Some(s) => s.strip_prefix("refs/heads/").unwrap_or(s).to_owned(),
        None => git(ws, &["symbolic-ref", "--short", "HEAD"])?,
    };
    if target.starts_with('-') || target.is_empty() {
        return Err(invalid("Invalid branch"));
    }
    let reference = format!("refs/heads/{target}");
    git(ws, &["check-ref-format", &reference])?;
    let commit = git(
        ws,
        &["rev-parse", "--verify", &format!("{reference}^{{commit}}")],
    )?;
    Ok((target, commit))
}

fn status(ws: &Path, ignored: bool, scoped: bool) -> Result<String> {
    let mut args = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--no-renames",
    ];
    if ignored {
        args.push("--ignored")
    }
    if scoped {
        args.extend(["--", "."]);
    }
    git(ws, &args)
}

type Snapshot = std::collections::BTreeMap<String, (String, Option<String>)>;

pub struct Baseline {
    workspace: PathBuf,
    before: Snapshot,
}

impl Baseline {
    fn snapshot(ws: &Path, before: Option<&Snapshot>) -> Result<Snapshot> {
        let mut files = Snapshot::new();
        let status = status(ws, false, true)?;
        if status.is_empty() {
            return Ok(files);
        }
        let prefix = git(ws, &["rev-parse", "--show-prefix"])?;
        for line in status.split_terminator('\0') {
            let name = line
                .get(3..)
                .and_then(|p| p.strip_prefix(&prefix))
                .ok_or_else(state)?;
            let path = ws.join(name);
            // Newly dirty paths already count as changes regardless of content.
            let digest = if before.is_some_and(|files| !files.contains_key(name)) {
                None
            } else if line[..2].contains('D') && !path.try_exists().unwrap_or(true) {
                Some(String::from("deleted"))
            } else {
                Host::capture_optional(path).map(|file| file.sha)
            };
            files.insert(name.to_owned(), (line[..2].to_owned(), digest));
        }
        Ok(files)
    }
    pub fn capture(ws: &Path) -> Option<Self> {
        let before = Self::snapshot(ws, None).ok()?;
        Some(Self {
            workspace: ws.to_owned(),
            before,
        })
    }
    pub fn verify(self) -> Option<Value> {
        let after = Self::snapshot(&self.workspace, Some(&self.before)).ok()?;
        let mut changed = vec![];
        let mut untracked = vec![];
        let mut delta = std::collections::BTreeSet::new();
        for (name, entry) in &after {
            if entry.0 == "??" {
                untracked.push(name)
            } else {
                changed.push(name)
            }
            if entry.1.is_none() || self.before.get(name) != Some(entry) {
                delta.insert(name);
            }
        }
        // A restored tracked file or removed draft disappears from git status.
        for name in self.before.keys() {
            if !after.contains_key(name) {
                delta.insert(name);
            }
        }
        Some(
            json!({"gitChecked":true,"changedFiles":changed,"untrackedFiles":untracked,
            "preExistingFiles":self.before.keys().collect::<Vec<_>>(),"baselineDeltaFiles":delta}),
        )
    }
}

pub fn dirty(ws: &Path, ignored: bool) -> Result<Value> {
    let status = status(ws, ignored, false)?;
    let (mut staged, mut unstaged, mut untracked) = (vec![], vec![], vec![]);
    for line in status.split_terminator('\0') {
        let name = line.get(3..).ok_or_else(state)?;
        let bytes = line.as_bytes();
        if matches!(bytes[0], b'?' | b'!') {
            untracked.push(name);
            continue;
        }
        if bytes[0] != b' ' {
            staged.push(name)
        }
        if bytes[1] != b' ' {
            unstaged.push(name)
        }
    }
    Ok(
        json!({"stagedPaths":staged,"unstagedPaths":unstaged,"untrackedPaths":untracked,"hasLocalChanges":!status.is_empty(),"warnings":[]}),
    )
}

impl Host {
    fn registry(&self) -> Result<(PathBuf, Vec<Value>)> {
        let path = storage::directory(&self.home, &["worktrees"])?.join("registry.json");
        let entries = if path.try_exists()? {
            if dunce::canonicalize(&path)? != path {
                return Err(state());
            }
            serde_json::from_slice(&fs::read(&path)?)?
        } else {
            vec![]
        };
        Ok((path, entries))
    }
    fn save_registry(&self, registry: &Path, entries: &[Value]) -> Result<()> {
        let tmp = registry.with_file_name(id("registry"));
        fs::File::create_new(&tmp)?.write_all(&serde_json::to_vec_pretty(entries)?)?;
        fs::rename(tmp, registry)?;
        Ok(())
    }
    pub fn worktree(&self, t: &str) -> Result<Value> {
        self.one(
            "SELECT *,worktree_path AS path FROM task_worktrees WHERE task_id=?",
            [t],
        )
    }
    pub fn ownership(&self, wt: &Value) -> Result<PathBuf> {
        let t = text(wt, "taskId")?;
        let task = self.task(t)?;
        let ws = self.workspace(text(&task, "workspace")?)?;
        let root = dunce::canonicalize(text(wt, "repoRoot")?)?;
        let path = dunce::canonicalize(text(wt, "path")?)?;
        let rel = wt["relativeSubdir"].as_str().unwrap_or_default();
        let effective = dunce::canonicalize(path.join(rel))?;
        let registered = self.registry()?.1.into_iter().any(|r| {
            ["taskId", "path", "repoCommonDir", "branch", "baseCommit"]
                .iter()
                .all(|&k| r[k] == wt[k])
        });
        if !registered
            || !path.starts_with(self.home.join("worktrees"))
            || !effective.starts_with(&path)
            || !effective.is_dir()
            || effective != Path::new(text(wt, "effectiveWorkspace")?)
            || path != Path::new(text(wt, "path")?)
            || !root.join(rel).starts_with(&ws)
            || dunce::canonicalize(root.join(rel))? != root.join(rel)
            || common(&root)? != Path::new(text(wt, "repoCommonDir")?)
            || common(&path)? != Path::new(text(wt, "repoCommonDir")?)
            || git(&path, &["symbolic-ref", "--short", "HEAD"])? != text(wt, "branch")?
            || dunce::canonicalize(git(&path, &["rev-parse", "--show-toplevel"])?)? != path
            || !git(&root, &["worktree", "list", "--porcelain", "-z"])?
                .split('\0')
                .filter_map(|s| s.strip_prefix("worktree "))
                .any(|s| dunce::canonicalize(s).is_ok_and(|v| v == path))
        {
            return Err(Failure(
                "INVALID_STATE_TRANSITION",
                "Worktree ownership mismatch".into(),
            ));
        }
        Ok(effective)
    }
    pub fn isolate<'a>(
        &'a self,
        task: &Value,
        p: &Value,
        ws: &Path,
        pending: &mut Option<PendingWorktree<'a>>,
    ) -> Result<Value> {
        let t = text(task, "taskId")?;
        let existing = self.worktree(t)?;
        if p["mode"] != "workspace-write" && (existing.is_null() || p["role"] != "reviewer") {
            return Ok(Value::Null);
        }
        let requested = p["targetBranch"].as_str().or(task["targetBranch"].as_str());
        if !existing.is_null() {
            self.ownership(&existing)?;
            if common(ws)? != Path::new(text(&existing, "repoCommonDir")?)
                || requested.is_some_and(|name| {
                    name.trim_start_matches("refs/heads/") != existing["targetBranch"]
                })
            {
                return Err(state());
            }
            return Ok(existing);
        }
        if p["includeBaselineDrafts"] == true
            && (p["useWorktree"] == false || !ws.ancestors().any(|a| a.join(".git").exists()))
        {
            return Err(state());
        }
        if p["useWorktree"] == false {
            return Ok(Value::Null);
        }
        if !ws.ancestors().any(|a| a.join(".git").exists()) {
            if p["useWorktree"] == true {
                return Err(state());
            }
            return Ok(Value::Null);
        }
        let root = dunce::canonicalize(git(ws, &["rev-parse", "--show-toplevel"])?)?;
        let repo = common(ws)?;
        let rel = ws
            .strip_prefix(&root)
            .map_err(|_| state())?
            .to_str()
            .ok_or_else(state)?
            .replace('\\', "/");
        let (target, base) = branch(ws, requested)?;
        let repo_name = repo.to_str().ok_or_else(state)?;
        for dep in p["dependsOn"].as_array().into_iter().flatten() {
            let merged = self.latest_merge(dep.as_str().ok_or_else(state)?)?;
            if merged["stage"] == "MERGED"
                && merged["repoCommonDir"] == repo_name
                && merged["targetBranch"] == target
            {
                let commit = text(&merged, "mergedCommit")?;
                if !git_output(&root, &["merge-base", "--is-ancestor", commit, &base])?
                    .0
                    .success()
                {
                    return Err(Failure(
                        "INVALID_STATE_TRANSITION",
                        "dependency_not_merged".into(),
                    ));
                }
            }
        }
        let normalized = if cfg!(windows) {
            repo_name.to_lowercase()
        } else {
            repo_name.into()
        };
        let hash = format!("{:x}", Sha256::digest(normalized));
        let path =
            storage::directory(&self.home, &["worktrees", &hash[..12]])?.join(storage::safe(t)?);
        let name = format!("zimo/{t}");
        let (registry, mut entries) = self.registry()?;
        if entries.iter().any(|r| r["taskId"] == t) || path.symlink_metadata().is_ok() {
            return Err(state());
        }
        let mut baseline = dirty(&root, false)?;
        for (key, val) in [
            ("repoRoot", json!(root)),
            ("repoCommonDir", json!(repo)),
            ("relativeSubdir", json!(rel)),
            ("targetBranch", json!(target)),
            ("baseCommit", json!(base)),
        ] {
            baseline[key] = val;
        }
        let mut snapshot = None;
        if baseline["hasLocalChanges"] == true {
            if p["includeBaselineDrafts"] == true {
                snapshot = Some(self.snapshot_drafts(task, p, &mut baseline)?);
            } else {
                baseline["warnings"] =
                    json!(["Local drafts were excluded from the isolated worktree"])
            }
        }
        let location = path.to_str().ok_or_else(state)?;
        git(&root, &["worktree", "add", "-b", &name, location, &base])?;
        *pending = Some(PendingWorktree {
            host: self,
            root: root.clone(),
            path: location.into(),
            branch: name.clone(),
            base: base.clone(),
            committed: false,
            snapshot,
        });
        let effective = path.join(&rel);
        if !effective.is_dir()
            || dunce::canonicalize(&effective)? != effective
            || dunce::canonicalize(&path)? != path
        {
            return Err(state());
        }
        let at = now();
        let record = json!({"taskId":t,"baselineSnapshotId":baseline["snapshotId"],"path":path,"branch":name,"repoRoot":root,"repoCommonDir":repo,"relativeSubdir":rel,"effectiveWorkspace":effective,"targetBranch":target,"baseCommit":base,"createdAt":at});
        entries.push(record);
        self.db.execute("INSERT INTO task_worktrees(task_id,repo_root,repo_common_dir,relative_subdir,target_branch,worktree_path,effective_workspace,branch,base_commit,baseline_json,baseline_snapshot_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",params![t,root.to_str(),repo_name,rel,target,location,effective.to_str(),name,base,baseline,baseline["snapshotId"].as_str(),at,at])?;
        self.save_registry(&registry, &entries)?;
        self.worktree(t)
    }

    pub fn cleanup_done(&self, t: &str) -> Result<Value> {
        let item = self.latest_merge(t)?;
        if self.task(t)?["status"] != "DONE"
            || !matches!(item["stage"].as_str(), Some("MERGED" | "NO_CHANGES"))
        {
            return Err(state());
        }
        if item["cleanupStatus"] == "CLEANED" {
            return Ok(json!({"removed":false,"reason":"already_cleaned"}));
        }
        let result=self.manage(&json!({"action":"remove","taskId":t})).unwrap_or_else(|Failure(_,message)|json!({"removed":false,"reason":"cleanup_failed","message":message}));
        if result["removed"] != true {
            let tx = self.begin()?;
            let at = now();
            let error = result["message"].as_str().or(result["reason"].as_str());
            self.db.execute("UPDATE task_worktrees SET cleanup_status='FAILED',cleanup_error=?,updated_at=? WHERE task_id=? AND cleanup_status!='CLEANED'",params![error,at,t])?;
            self.db.execute("UPDATE merge_queue SET cleanup_status='FAILED',cleanup_error=?,next_action=?,updated_at=? WHERE queue_id=? AND cleanup_status!='CLEANED'",
                params![error,format!("Retry worktree cleanup: zimo worktree remove {t}"),at,text(&item,"queueId")?])?;
            tx.commit()?;
        }
        Ok(result)
    }

    pub fn manage(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let (registry, mut entries) = self.registry()?;
        if p["action"] == "list" {
            return Ok(json!({"worktrees":entries}));
        }
        let t = text(p, "taskId")?;
        self.idle(t)?;
        let wt = self.worktree(t)?;
        if wt.is_null() || !entries.iter().any(|r| r["taskId"] == t) {
            return Ok(json!({"removed":false,"reason":"not_managed"}));
        }
        self.ownership(&wt)?;
        let path = text(&wt, "path")?;
        let item = self.latest_merge(t)?;
        if matches!(item["stage"].as_str(), Some("MERGED" | "NO_CHANGES"))
            && git(Path::new(path), &["rev-parse", "HEAD"])? != item["headCommit"]
        {
            return Ok(json!({"removed":false,"reason":"worktree_head_changed"}));
        }
        let status = dirty(Path::new(path), true)?;
        if status["hasLocalChanges"] == true {
            let mut paths = vec![];
            for key in ["stagedPaths", "unstagedPaths", "untrackedPaths"] {
                paths.extend(status[key].as_array().unwrap())
            }
            return Ok(json!({"removed":false,"reason":"dirty_worktree","dirtyPaths":paths}));
        }
        git(
            Path::new(text(&wt, "repoRoot")?),
            &["worktree", "remove", path],
        )?;
        entries.retain(|r| r["taskId"] != t);
        self.save_registry(&registry, &entries)?;
        self.db.execute("UPDATE task_worktrees SET cleanup_status='CLEANED',cleanup_error=NULL,updated_at=? WHERE task_id=?",params![now(),t])?;
        self.db.execute("UPDATE merge_queue SET cleanup_status='CLEANED',cleanup_error=NULL,next_action=NULL,updated_at=? WHERE task_id=? AND stage IN ('MERGED','NO_CHANGES')",params![now(),t])?;
        tx.commit()?;
        Ok(json!({"removed":true,"reason":"removed"}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(script: &str) -> Command {
        let mut cmd = Command::new("node");
        cmd.args(["-e", script]);
        cmd
    }

    #[test]
    fn bounded_git_output_preserves_exit_and_rejects_truncation() {
        let mut cmd = node("process.stdout.write('a\\0b'); process.exitCode=1");
        let output = bounded_output(&mut cmd, Duration::from_secs(5), 3).unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert_eq!(output.stdout, b"a\0b");
        let err = bounded_output(&mut cmd, Duration::from_secs(5), 2).unwrap_err();
        assert_eq!(err.1, "Command output exceeds limit");
        let mut cmd = node("process.stderr.write('abcd'); setTimeout(()=>{}, 10000)");
        cmd.stderr(Stdio::piped());
        let err = bounded_output(&mut cmd, Duration::from_secs(5), 3).unwrap_err();
        assert_eq!(err.1, "Command output exceeds limit");
    }

    #[test]
    fn timeout_kills_the_entire_process_group() {
        let marker = env::temp_dir().join(id("git-descendant"));
        let mut cmd = node(
            r#"
            const child=require('node:child_process').spawn(process.execPath,['-e',
                "const fs=require('node:fs');fs.writeFileSync(process.argv[1],'ready');setTimeout(()=>fs.writeFileSync(process.argv[1],'survived'),1500)",
                process.argv[1]],{stdio:['ignore','inherit','ignore']});
            if(process.platform==='win32') {
                require('node:fs').closeSync(1);
                setTimeout(()=>{},4000);
            } else {
                child.unref();
            }
        "#,
        );
        cmd.arg(&marker);
        let err = bounded_output(&mut cmd, Duration::from_secs(1), 1024).unwrap_err();
        assert_eq!(err.0, "EXECUTION_TIMEOUT");
        thread::sleep(Duration::from_secs(1));
        let content = fs::read_to_string(&marker).unwrap();
        fs::remove_file(marker).unwrap();
        assert_eq!(content, "ready");
    }
}
