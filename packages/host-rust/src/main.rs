mod acceptance;
mod acp;
mod authorization;
mod backfill;
mod delivery;
mod drafts;
mod memory;
mod merge;
mod notes;
mod process;
mod queue;
mod recovery;
mod storage;
mod tasks;
mod usage;
#[cfg(windows)]
mod windows_job;
mod worker;
mod worktree;

use chrono::{SecondsFormat, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};

static CONTRACT: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/contract.json"))).unwrap()
});

type Result<T> = std::result::Result<T, Failure>;
#[derive(Debug)]
struct Failure(&'static str, String);
fn invalid(msg: &str) -> Failure {
    Failure("INVALID_PARAMS", msg.into())
}
fn unsupported(msg: &str) -> Failure {
    Failure("UNSUPPORTED_CAPABILITY", msg.into())
}
impl From<rusqlite::Error> for Failure {
    fn from(_: rusqlite::Error) -> Self {
        Self("INTERNAL_ERROR", "SQLite operation failed".into())
    }
}
impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        Self("INTERNAL_ERROR", format!("Host I/O failed: {:?}", e.kind()))
    }
}
impl From<serde_json::Error> for Failure {
    fn from(_: serde_json::Error) -> Self {
        invalid("Invalid JSON data")
    }
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}
fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(key))
}
fn send(frame: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{frame}")?;
    out.flush()?;
    Ok(())
}

enum Input {
    Frame(io::Result<Vec<u8>>),
    Finished(String),
    Closed,
}

type Wake = std::sync::mpsc::SyncSender<Input>;

struct Host {
    wake: Wake,
    inbox: std::sync::mpsc::Receiver<Input>,
    deferred: std::collections::VecDeque<Vec<u8>>,
    eof: bool,
    queued: Vec<queue::Queued>,
    pending: Option<(Value, process::Outcome)>,
    active: HashMap<String, process::Active>,
    config: Value,
    db: Connection,
    home: PathBuf,
    roots: Vec<PathBuf>,
    privileged: bool,
    mock: bool,
    validators: HashMap<String, jsonschema::Validator>,
}

impl Host {
    fn open(wake: Wake, inbox: std::sync::mpsc::Receiver<Input>) -> Result<Self> {
        let mut home = env::var_os("ZIMO_HOME").map(PathBuf::from);
        let mut allowed = Vec::new();
        let (mut privileged, mut mock) = (false, false);
        let mut args = env::args().skip(1);
        while let Some(arg) = args.next() {
            let (key, inline) = arg
                .split_once('=')
                .map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
            let mut value = || {
                inline
                    .map(String::from)
                    .or_else(|| args.next())
                    .filter(|s| !s.is_empty() && !s.starts_with("--"))
                    .ok_or_else(|| invalid(key))
            };
            match key {
                "--zimo-home" => home = Some(value()?.into()),
                "--allowed-workspace" => allowed.push(PathBuf::from(value()?)),
                "--privileged-cli" if inline.is_none() => privileged = true,
                "--mock-workers" if inline.is_none() => mock = true,
                _ => return Err(invalid("Unknown Host option")),
            }
        }
        let home = home
            .or_else(|| env::home_dir().map(|h| h.join(".zimo")))
            .filter(|h| !h.as_os_str().is_empty())
            .ok_or_else(|| invalid("Missing Zimo home"))?;
        fs::create_dir_all(&home)?;
        let home = dunce::canonicalize(home)?;
        let config_path = home.join("config.json");
        let mut config = json!({});
        if config_path.exists() {
            config = serde_json::from_slice(&fs::read(config_path)?)?;
            if !valid_config(&config) {
                return Err(invalid("Invalid config.json"));
            }
            if let Some(items) = config.get("allowedWorkspaces") {
                for path in items
                    .as_array()
                    .ok_or_else(|| invalid("allowedWorkspaces"))?
                {
                    allowed.push(path.as_str().ok_or_else(|| invalid("workspace"))?.into());
                }
            }
        }
        if let Some(paths) = env::var_os("ZIMO_ALLOWED_WORKSPACES") {
            allowed.extend(env::split_paths(&paths));
        }
        let mut roots = Vec::new();
        for raw in allowed {
            if raw.as_os_str().to_string_lossy().trim().is_empty() {
                continue;
            }
            if let Ok(path) = dunce::canonicalize(raw)
                && path.is_dir()
                && !roots.contains(&path)
            {
                roots.push(path);
            }
        }
        let db = storage::open(&home)?;
        Ok(Self {
            wake,
            inbox,
            deferred: Default::default(),
            eof: false,
            db,
            home,
            roots,
            privileged,
            mock,
            validators: HashMap::new(),
            pending: None,
            queued: Vec::new(),
            active: HashMap::new(),
            config,
        })
    }

    fn workspace(&self, raw: &str) -> Result<PathBuf> {
        let denied = || {
            Failure(
                "WORKSPACE_NOT_ALLOWED",
                "Workspace outside authorized directories".into(),
            )
        };
        let path = dunce::canonicalize(raw).map_err(|_| denied())?;
        if !path.is_dir() || !self.roots.iter().any(|root| path.starts_with(root)) {
            return Err(denied());
        }
        Ok(path)
    }

    fn call(&mut self, req: &Value) -> Result<Option<Value>> {
        let method = text(req, "method")?;
        let p = &req["params"];
        if req["jsonrpc"] != "2.0" || p["schemaVersion"] != CONTRACT["version"] {
            return Err(invalid("Invalid JSON-RPC envelope or version"));
        }
        let schema = &CONTRACT["params"][method];
        if schema.is_null() {
            return Err(invalid("Unknown RPC method"));
        }
        if !self.privileged
            && CONTRACT["privileged"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s == method)
        {
            return Err(Failure(
                "APPROVAL_MISMATCH",
                format!("{method} is restricted to privileged CLI sessions"),
            ));
        }
        let validator = self
            .validators
            .entry(method.into())
            .or_insert_with(|| jsonschema::validator_for(schema).expect("generated Zimo schema"));
        if !validator.is_valid(p) {
            return Err(invalid("Parameter validation failed"));
        }
        match method {
            "host.info" => Ok(
                json!({"protocolVersion":CONTRACT["version"],"hostImpl":"rust","zimoHome":self.home,"allowedWorkspaces":self.roots}),
            ),
            "list_workers" if self.mock => Ok(json!({"workers":CONTRACT["mocks"]})),
            "list_workers" => Ok(self.workers()),
            "cancel_task" => return self.cancel(p, &req["id"]),
            "recovery_status" => self.recovery_status(),
            "usage_summary" => self.usage_summary(p),
            "worktree_manage" => self.manage(p),
            "merge_authorize" => self.authorize(p),
            "merge_manage" => self.merge_manage(p),
            "create_task" => self.create_task(p),
            "query_task" => self.query_task(p),
            "dispatch_task" => self.dispatch(p, false, None),
            "message_worker" => self.message(p),
            "read_result" => self.read_result(p),
            "complete_task" => self.complete(p),
            "request_approval" => self.request_approval(p),
            "decide_approval" => self.decide_approval(p),
            "memory_stats" => self.memory_stats(),
            "memory_profile" => self.profile(p),
            "memory_get_brief" => self.brief(p),
            "memory_upsert_note" => self.upsert_note(p),
            "memory_read" => self.memory_read(p),
            "memory_backfill" => self.backfill(p),
            "memory_search" => self.search(p),
            "memory_query_sql" => self.sql(p),
            _ => Err(unsupported("Method not yet available in native Host")),
        }.map(Some)
    }

    fn frame(&mut self, line: Vec<u8>, during_check: bool) -> Option<Value> {
        let req: Value = serde_json::from_slice(&line).unwrap_or(Value::Null);
        // Do not reenter delivery or start a competing write from inside a check.
        if during_check
            && !matches!(
                req["method"].as_str(),
                Some(
                    "host.info"
                        | "query_task"
                        | "read_result"
                        | "cancel_task"
                        | "merge_authorize"
                        | "list_workers"
                        | "usage_summary"
                        | "recovery_status"
                )
            )
            && !(req["method"] == "merge_manage" && req["params"]["action"] == "status")
        {
            self.deferred.push_back(line);
            return None;
        }
        let id = &req["id"];
        let valid = id.as_str().is_some_and(|s| !s.is_empty())
            || id
                .as_i64()
                .is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991);
        let result = if valid {
            self.call(&req)
        } else {
            Err(invalid("Malformed frame or invalid request id"))
        };
        let id = if valid { id } else { &Value::Null };
        Some(match result {
            Ok(None) => return None,
            Ok(Some(value)) => json!({"jsonrpc":"2.0","id":id,"result":value}),
            Err(Failure(code, msg)) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":CONTRACT["errors"][code],"message":msg,"data":{"errorCode":code}}})
            }
        })
    }
}
const MAX_FRAME: usize = 16 * 1024 * 1024;

fn read_frame(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let n = io::Read::take(&mut *reader, MAX_FRAME as u64 + 1).read_until(b'\n', line)?;
    if line.last() == Some(&b'\n') {
        line.pop();
    } else if n > MAX_FRAME {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(n != 0)
}

impl Host {
    fn pump(&mut self, during_check: bool) -> Result<bool> {
        let next = if !during_check && let Some(line) = self.deferred.pop_front() {
            Input::Frame(Ok(line))
        } else if self.eof {
            Input::Closed
        } else if during_check
            && (self.deferred.len() >= 32
                || self.deferred.iter().map(Vec::len).sum::<usize>() >= MAX_FRAME)
        {
            // Apply backpressure while continuing to service Worker progress.
            std::thread::sleep(std::time::Duration::from_millis(10));
            Input::Frame(Ok(vec![]))
        } else if !during_check && self.active.is_empty() && self.queued.is_empty() {
            self.inbox.recv().unwrap_or(Input::Closed)
        } else {
            let delay = if during_check || !self.active.is_empty() {
                10
            } else {
                100
            };
            match self
                .inbox
                .recv_timeout(std::time::Duration::from_millis(delay))
            {
                Ok(input) => input,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Input::Frame(Ok(vec![])),
                Err(_) => Input::Closed,
            }
        };
        let closing = matches!(next, Input::Closed);
        let finished = match next {
            Input::Closed => None,
            Input::Finished(id) => Some(id),
            Input::Frame(line) => {
                let line = line?;
                if !line.trim_ascii().is_empty()
                    && let Some(reply) = self.frame(line, during_check)
                {
                    send(&reply)?
                }
                None
            }
        };
        if let Some((ctx, result)) = self.pending.take() {
            self.finish(ctx, result)?;
        }
        let mut fallbacks = Vec::new();
        for (d, a) in &self.active {
            for update in a.progress.try_iter().take(32) {
                match update {
                    process::Progress::Chunk(chunk) => self.emit(
                        &a.ctx,
                        "worker.progress",
                        "RUNNING",
                        json!({"worker":a.ctx["worker"],"chunk":chunk}),
                    )?,
                    process::Progress::Permission(event, ack)
                        if !closing && a.cancel_ids.is_empty() =>
                    {
                        let status = if event["allowed"] == true {
                            "ALLOWED"
                        } else {
                            "DENIED"
                        };
                        // Grant nothing if the event cannot be persisted and published.
                        if self
                            .emit(&a.ctx, "permission.decided", status, event)
                            .is_ok()
                        {
                            let _ = ack.send(());
                        }
                    }
                    process::Progress::ResumeFailed(reply)
                        if !closing && a.cancel_ids.is_empty() && a.fallback.is_some() =>
                    {
                        fallbacks.push((d.clone(), reply))
                    }
                    _ => (),
                }
            }
        }
        for (d, reply) in fallbacks {
            let mut a = self.active.remove(&d).unwrap();
            if let Some(p) = a.fallback.take()
                && let Ok(prompt) = self.fallback(&mut a.ctx, &p)
            {
                let _ = reply.send(prompt);
            }
            self.active.insert(d, a);
        }
        let ready: Vec<_> = self
            .active
            .iter()
            .filter(|(d, a)| closing || finished.as_ref() == Some(*d) || a.handle.is_finished())
            .map(|(d, _)| d.clone())
            .collect();
        for d in ready {
            self.reap(&d, closing.then_some(0))?;
        }
        self.eof |= closing;
        Ok(closing)
    }
}

fn main() -> Result<()> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let mut host = Host::open(tx.clone(), rx)?;
    host.recover()?;
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            match read_frame(&mut input, &mut line) {
                Ok(false) => break,
                Ok(true) => (),
                Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                    // Discard the entire oversized frame, never execute its suffix.
                    if input.skip_until(b'\n').is_err() {
                        break;
                    }
                    line.clear();
                    line.push(b'?');
                }
                Err(e) => {
                    let _ = tx.send(Input::Frame(Err(e)));
                    break;
                }
            }
            if tx.send(Input::Frame(Ok(line))).is_err() {
                break;
            }
        }
        let _ = tx.send(Input::Closed);
    });
    let mut db_version = None;
    loop {
        let closing = host.pump(false)?;
        if !host.queued.is_empty() {
            let version = (
                host.db.total_changes(),
                host.db
                    .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))?,
            );
            if closing || db_version != Some(version) {
                db_version = Some(version);
                host.drain_queue(closing)?;
            }
        }
        if closing {
            break;
        }
    }
    Ok(())
}

fn valid_config(config: &Value) -> bool {
    // Compile only present config sections. Keep required keys and unknown-key rejection.
    let mut schema = CONTRACT["config"].clone();
    schema["properties"]
        .as_object_mut()
        .unwrap()
        .retain(|key, _| config.get(key).is_some());
    jsonschema::validator_for(&schema)
        .expect("generated config schema")
        .is_valid(config)
}

#[test]
fn validates_present_config_sections() {
    assert!(valid_config(&json!({})));
    assert!(valid_config(&json!({"workers":{"agy":{"preferAcp":true}}})));
    for invalid in [
        json!(null),
        json!({"unknown":true}),
        json!({"workers":{"unknown":{}}}),
        json!({"workers":{"agy":{"preferAcp":"yes"}}}),
        json!({"workers":{"agy":{"unknown":true}}}),
    ] {
        assert!(!valid_config(&invalid), "{invalid}");
    }
}
