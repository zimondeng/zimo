use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use tasks::state;
use worktree::{git, git_output};

fn paths<'a>(base: &'a Value, key: &str) -> Result<Vec<&'a str>> {
    base[key]
        .as_array()
        .ok_or_else(state)?
        .iter()
        .map(|v| v.as_str().ok_or_else(state))
        .collect()
}

fn copy_new(source: &Path, root: &Path, relative: &str) -> Result<String> {
    if !source.symlink_metadata()?.is_file() || dunce::canonicalize(source)? != source {
        return Err(state());
    }
    let mut parts = relative.split('/').collect::<Vec<_>>();
    let name = storage::safe(parts.pop().ok_or_else(state)?)?;
    let dest = storage::directory(root, &parts)?.join(name);
    let mut output = fs::File::create_new(&dest)?;
    io::copy(&mut fs::File::open(source)?, &mut output)?;
    Ok(Host::capture_optional(dest).ok_or_else(state)?.sha)
}

impl Host {
    pub fn snapshot_drafts(&self, task: &Value, params: &Value, base: &mut Value) -> Result<Value> {
        let root = Path::new(text(base, "repoRoot")?);
        let subdir = base["relativeSubdir"].as_str().unwrap_or_default();
        let selected = params["baselineDraftPaths"].as_array();
        let included = |name: &&str| {
            selected.is_none_or(|items| items.is_empty() || items.iter().any(|v| v == *name))
        };
        if let Some(items) = selected {
            for item in items {
                let name = item.as_str().ok_or_else(state)?;
                for part in name.split('/') {
                    storage::safe(part)?;
                }
                if !["stagedPaths", "unstagedPaths", "untrackedPaths"]
                    .iter()
                    .any(|key| {
                        base[key]
                            .as_array()
                            .is_some_and(|paths| paths.contains(item))
                    })
                {
                    return Err(Failure(
                        "INVALID_STATE_TRANSITION",
                        "Draft path is not a local change".into(),
                    ));
                }
            }
        }
        let tracked = paths(base, "stagedPaths")?
            .into_iter()
            .chain(paths(base, "unstagedPaths")?)
            .filter(included)
            .collect::<BTreeSet<_>>();
        let untracked = paths(base, "untrackedPaths")?
            .into_iter()
            .filter(included)
            .collect::<Vec<_>>();
        let mut hashes = json!({});
        for &name in tracked.iter().chain(&untracked) {
            delivery::check_path(name, subdir)?;
            for part in name.split('/') {
                storage::safe(part)?;
                if part.eq_ignore_ascii_case(".git") {
                    return Err(state());
                }
            }
            let path = root.join(name);
            if path.try_exists()? {
                hashes[name] = json!(Self::capture_optional(path).ok_or_else(state)?.sha);
            } else if tracked.contains(name) && path.symlink_metadata().is_err() {
                hashes[name] = json!("__deleted__");
            } else {
                return Err(state());
            }
        }
        let key = id("snap");
        let dir = storage::directory(
            &self.home,
            &[
                "artifacts",
                text(task, "runId")?,
                text(task, "taskId")?,
                &format!("baseline-{key}"),
            ],
        )?;
        let mut patch_sha = Value::Null;
        if !tracked.is_empty() {
            let mut args = vec![
                "--literal-pathspecs",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--binary",
                "HEAD",
                "--",
            ];
            args.extend(tracked);
            let (status, patch) = git_output(root, &args)?;
            if !status.success() {
                return Err(state());
            }
            if !patch.is_empty() {
                fs::File::create_new(dir.join("tracked.patch"))?.write_all(&patch)?;
                patch_sha = json!(format!("{:x}", Sha256::digest(patch)));
            }
        }
        if !untracked.is_empty() {
            let saved = storage::directory(&dir, &["untracked"])?;
            for &name in &untracked {
                if hashes[name] != copy_new(&root.join(name), &saved, name)? {
                    return Err(state());
                }
            }
        }
        let names = hashes.as_object().unwrap().keys().collect::<Vec<_>>();
        let sha = digest(&base["baseCommit"], &patch_sha, &hashes, &[]);
        let manifest = json!({"snapshotId":key,"repoRoot":root,"repoCommonDir":base["repoCommonDir"],
            "baseCommit":base["baseCommit"],"stagedPaths":base["stagedPaths"],"unstagedPaths":base["unstagedPaths"],
            "untrackedPaths":base["untrackedPaths"],"includedUntrackedPaths":untracked,"patchSha256":patch_sha,
            "fileHashes":hashes,"snapshotSha256":sha,"createdAt":now()});
        fs::File::create_new(dir.join("manifest.json"))?
            .write_all(&serde_json::to_vec(&manifest)?)?;
        base["snapshotId"] = json!(key);
        base["snapshotPath"] = json!(dir);
        base["snapshotPaths"] = json!(names);
        base["snapshotSha256"] = json!(sha);
        base["warnings"] = json!(["Private baseline drafts must not enter the delivery commit"]);
        Ok(manifest)
    }
}

pub fn apply(wt: &Value, manifest: &Value) -> Result<()> {
    let path = Path::new(text(wt, "path")?);
    let base = &wt["baseline"];
    let dir = Path::new(text(base, "snapshotPath")?);
    if let Some(hash) = manifest["patchSha256"].as_str() {
        let patch = dir.join("tracked.patch");
        if Host::capture_optional(patch.clone()).ok_or_else(state)?.sha != hash {
            return Err(state());
        }
        git(
            path,
            &["apply", "--binary", "--", patch.to_str().ok_or_else(state)?],
        )?;
    }
    for name in paths(manifest, "includedUntrackedPaths")? {
        if manifest["fileHashes"][name] != copy_new(&dir.join("untracked").join(name), path, name)?
        {
            return Err(state());
        }
    }
    Ok(())
}

fn digest(base: &Value, patch: &Value, hashes: &Value, untracked: &[&str]) -> String {
    // JSON.stringify enumerates integer property names first, then insertion order.
    let mut keys = hashes.as_object().unwrap().keys().collect::<Vec<_>>();
    let group = untracked.iter().copied().collect::<BTreeSet<_>>();
    keys.sort_by_cached_key(|name| {
        let index = name
            .parse::<u32>()
            .ok()
            .filter(|n| n.to_string() == **name)
            .unwrap_or(u32::MAX);
        (
            index,
            group.contains(name.as_str()),
            name.encode_utf16().collect::<Vec<_>>(),
        )
    });
    let fields = keys
        .iter()
        .map(|k| format!("{}:{}", json!(k), hashes[*k]))
        .collect::<Vec<_>>();
    let hashes = format!("{{{}}}", fields.join(","));

    let body = format!(r#"{{"baseCommit":{base},"patchSha256":{patch},"fileHashes":{hashes}}}"#);
    format!("{:x}", Sha256::digest(body))
}

pub fn verify(host: &Host, wt: &Value, head: &str, changes: &[String]) -> Result<()> {
    let base = &wt["baseline"];
    if wt["baselineSnapshotId"].is_null() && base["snapshotId"].is_null() {
        return Ok(());
    }
    // Use the task database as the authority even if the on-disk manifest was edited.
    if text(wt, "baselineSnapshotId")? != text(base, "snapshotId")? {
        return Err(state());
    }
    let leaked = || {
        Failure(
            "INVALID_STATE_TRANSITION",
            "baseline_draft_in_delivery".into(),
        )
    };
    let private = paths(base, "snapshotPaths")?
        .into_iter()
        .collect::<BTreeSet<_>>();
    let normalize = |s: &str| {
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s.to_owned()
        }
    };
    let reserved = private
        .iter()
        .map(|s| normalize(s))
        .collect::<BTreeSet<_>>();
    if changes
        .iter()
        .any(|file| reserved.contains(&normalize(file)))
    {
        return Err(leaked());
    }
    let path = Path::new(text(base, "snapshotPath")?).join("manifest.json");
    let task = host.one(
        "SELECT run_id FROM tasks WHERE task_id=?",
        [text(wt, "taskId")?],
    )?;
    let expected = host
        .home
        .join("artifacts")
        .join(storage::safe(text(&task, "runId")?)?)
        .join(storage::safe(text(wt, "taskId")?)?)
        .join(format!(
            "baseline-{}",
            storage::safe(text(base, "snapshotId")?)?
        ));
    if path.parent() != Some(expected.as_path())
        || dunce::canonicalize(&path)? != path
        || !path.symlink_metadata()?.is_file()
        || path.metadata()?.len() > MAX_FRAME as u64
    {
        return Err(state());
    }
    let manifest: Value = serde_json::from_slice(&fs::read(path)?)?;
    let hashes = manifest["fileHashes"].as_object().ok_or_else(state)?;
    if manifest["snapshotId"] != base["snapshotId"]
        || manifest["baseCommit"] != wt["baseCommit"]
        || hashes.keys().map(String::as_str).collect::<BTreeSet<_>>() != private
    {
        return Err(state());
    }
    let valid = |untracked: &[&str]| {
        digest(
            &wt["baseCommit"],
            &manifest["patchSha256"],
            &manifest["fileHashes"],
            untracked,
        ) == base["snapshotSha256"]
    };
    if !valid(&[]) && !valid(&paths(&manifest, "includedUntrackedPaths")?) {
        return Err(state());
    }
    let fingerprints = hashes
        .values()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    let root = Path::new(text(wt, "path")?);
    for file in changes {
        let source = root.join(file);
        if git(
            root,
            &["--literal-pathspecs", "ls-tree", "-z", head, "--", file],
        )?
        .is_empty()
        {
            continue;
        }
        let (status, blob) = git_output(root, &["cat-file", "blob", &format!("{head}:{file}")])?;
        if !status.success() {
            return Err(state());
        }
        let captured = Host::capture_optional(source).ok_or_else(state)?;
        if (captured.size > 0 && fingerprints.contains(captured.sha.as_str()))
            || (!blob.is_empty()
                && fingerprints.contains(format!("{:x}", Sha256::digest(blob)).as_str()))
        {
            return Err(leaked());
        }
    }
    Ok(())
}
