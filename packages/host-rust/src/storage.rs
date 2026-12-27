use super::*;
use regex::Regex;
use rusqlite::{Transaction, TransactionBehavior, params, types::ValueRef};
use sha2::{Digest, Sha256};

pub fn open(home: &Path) -> Result<Connection> {
    let mut db = Connection::open(home.join("state.sqlite"))?;
    // Switching a newly created database to WAL can return BUSY without invoking the busy handler.
    for attempt in 1..=6 {
        match db.execute_batch(include_str!(concat!(env!("OUT_DIR"), "/pragmas.sql"))) {
            Err(err)
                if attempt < 6
                    && err.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(25 * attempt));
            }
            result => {
                result?;
                break;
            }
        }
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Use the transaction snapshot and only SQL exported from the build-time schema.
    let schema: Value =
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/schema.json")))?;
    let existing = tx
        .prepare("SELECT name FROM sqlite_schema")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
    let missing = schema["objects"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|obj| !existing.contains(obj["name"].as_str().unwrap()));
    for obj in missing.clone().filter(|obj| obj["type"] == "table") {
        tx.execute_batch(obj["sql"].as_str().unwrap())?;
    }
    for (table, columns) in schema["additions"].as_object().unwrap() {
        let names = tx
            .prepare(&format!("PRAGMA table_info({table})"))?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for col in columns.as_array().unwrap() {
            let definition = col.as_str().unwrap();
            if !names
                .iter()
                .any(|n| n == definition.split_whitespace().next().unwrap())
            {
                tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {definition}"))?;
            }
        }
    }
    for obj in missing.filter(|obj| obj["type"] != "table") {
        tx.execute_batch(obj["sql"].as_str().unwrap())?;
    }
    for source in ["memory_entries", "memory_notes"] {
        for suffix in ["u61", "tri", "zh"] {
            let name = format!("{source}_fts_{suffix}");
            if !existing.contains(&name) && tx.table_exists(None, name.as_str())? {
                if suffix == "zh" {
                    tx.execute_batch(&format!(
                        "INSERT OR IGNORE INTO {name}_pending SELECT seq FROM {source}"
                    ))?;
                } else {
                    tx.execute_batch(&format!("INSERT INTO {name}({name}) VALUES('rebuild')"))?;
                }
            }
        }
    }
    tx.commit()?;
    Ok(db)
}

pub fn row(r: &rusqlite::Row, raw: bool) -> rusqlite::Result<Value> {
    let mut obj = json!({});
    for (i, col) in r.as_ref().column_names().into_iter().enumerate() {
        let mut v = match r.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => json!(n),
            ValueRef::Real(n) => json!(n),
            ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
            ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidQuery),
        };
        if raw {
            obj[col] = v;
            continue;
        }
        let mut key = col;
        if let Some(k) = col.strip_suffix("_json") {
            key = k;
            if let Some(s) = v.as_str() {
                v = serde_json::from_str(s).map_err(|_| rusqlite::Error::InvalidQuery)?;
            }
        }
        if key == "integration_checks" && v.is_null() {
            v = json!([]);
        }
        if matches!(key, "session_reused" | "session_reuse_reason" | "target") && v.is_null() {
            continue;
        }
        if matches!(
            key,
            "session_reused" | "passed" | "active" | "no_changes" | "resumable"
        ) {
            v = json!(v == 1);
        }
        let mut parts = key.split('_');
        let mut name = parts.next().unwrap().to_owned();
        for part in parts {
            let mut chars = part.chars();
            if let Some(c) = chars.next() {
                name.push(c.to_ascii_uppercase());
                name.push_str(chars.as_str());
            }
        }
        obj[name] = v;
    }
    Ok(obj)
}

pub fn safe(name: &str) -> Result<&str> {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['/', '\\', ':', '\0'])
        || !matches!(
            Path::new(name).components().next(),
            Some(std::path::Component::Normal(_))
        )
    {
        return Err(invalid("Unsafe path component"));
    }
    Ok(name)
}
pub fn directory(home: &Path, parts: &[&str]) -> Result<PathBuf> {
    let mut path = home.to_owned();
    for part in parts {
        path.push(safe(part)?);
    }
    // Existing artifact and trace directories need no creation or per-parent mkdir calls.
    if path.is_dir() && dunce::canonicalize(&path)? == path {
        return Ok(path);
    }
    path = home.to_owned();
    for part in parts {
        path.push(part);
        if !path.is_dir()
            && let Err(err) = fs::create_dir(&path)
            && err.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(err.into());
        }
        if dunce::canonicalize(&path)? != path || !path.is_dir() {
            return Err(invalid("Unsafe storage directory"));
        }
    }
    Ok(path)
}

pub fn redact_text(text: &str) -> String {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?s:.*?)(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[a-z0-9._~+/=-]{8,}|\bsk-[a-z0-9_-]{16,}|\bgh[pousr]_[a-z0-9]{20,}|\bxox[baprs]-[a-z0-9-]{10,}|\bAIza[a-z0-9_-]{20,}|(?:API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*[^\s"'\x60]+"#).unwrap()
    });
    SECRET.replace_all(text, "[REDACTED]").into_owned()
}

pub fn redact(v: &mut Value, depth: u8) {
    static KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("(?i)api[_-]?key|secret|token|password|passwd|authorization|cookie|credential|private[_-]?key").unwrap()
    });
    if depth > 8 {
        *v = json!("[TRUNCATED]");
        return;
    }
    match v {
        Value::String(s) => *s = redact_text(s),
        Value::Array(a) => {
            for item in a {
                redact(item, depth + 1)
            }
        }
        Value::Object(o) => {
            for (k, item) in o {
                if KEY.is_match(k) {
                    *item = json!("[REDACTED]")
                } else {
                    redact(item, depth + 1)
                }
            }
        }
        _ => (),
    }
}

pub struct Capture {
    pub path: PathBuf,
    pub size: u64,
    pub sha: String,
}

impl Host {
    pub fn begin(&self) -> Result<Transaction<'_>> {
        Ok(Transaction::new_unchecked(
            &self.db,
            TransactionBehavior::Immediate,
        )?)
    }
    pub fn rows(&self, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>> {
        Ok(self
            .db
            .prepare_cached(sql)?
            .query_map(args, |r| row(r, false))?
            .collect::<rusqlite::Result<_>>()?)
    }
    pub fn one(&self, sql: &str, args: impl rusqlite::Params) -> Result<Value> {
        Ok(self
            .rows(sql, args)?
            .into_iter()
            .next()
            .unwrap_or(Value::Null))
    }
    pub fn task(&self, t: &str) -> Result<Value> {
        let task = self.one("SELECT * FROM tasks WHERE task_id=?", [t])?;
        if task.is_null() {
            return Err(invalid("Task not found"));
        }
        Ok(task)
    }
    pub fn artifact(
        &self,
        task: &Value,
        kind: &str,
        version: i64,
        name: &str,
        body: &str,
        producer: &str,
    ) -> Result<Value> {
        let (run, t) = (text(task, "runId")?, text(task, "taskId")?);
        let mut parts = vec!["artifacts", run, t];
        if producer.starts_with("host:integration:") {
            parts.push("integration");
        } else if let Some((_, dispatch)) = producer.split_once(':') {
            parts.push(dispatch)
        }
        let path = directory(&self.home, &parts)?.join(safe(name)?);
        let mut f = fs::File::create_new(&path)?;
        f.write_all(body.as_bytes())?;
        let captured = Capture {
            path,
            sha: format!("{:x}", Sha256::digest(body)),
            size: body.len() as u64,
        };
        self.register(task, kind, version, producer, &captured)
    }
    pub fn capture_optional(path: PathBuf) -> Option<Capture> {
        if !path.symlink_metadata().ok()?.is_file() || dunce::canonicalize(&path).ok()? != path {
            return None;
        }
        let mut file = fs::File::open(&path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut hash = Sha256::new();
        let size = io::copy(&mut file, &mut hash).ok()?;
        Some(Capture {
            path,
            size,
            sha: format!("{:x}", hash.finalize()),
        })
    }
    pub fn register(
        &self,
        task: &Value,
        kind: &str,
        version: i64,
        producer: &str,
        captured: &Capture,
    ) -> Result<Value> {
        let art = id("art");
        self.db.execute("INSERT INTO artifacts(artifact_id,run_id,task_id,kind,version,locator,sha256,producer,size_bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",params![art,text(task,"runId")?,text(task,"taskId")?,kind,version,captured.path.to_str(),captured.sha,producer,captured.size,now()])?;
        self.one("SELECT * FROM artifacts WHERE artifact_id=?", [art])
    }
    fn artifact_file(&self, art: &Value) -> Result<fs::File> {
        let path = Path::new(text(art, "locator")?);
        let mut parts = vec!["artifacts", text(art, "runId")?, text(art, "taskId")?];
        let producer = text(art, "producer")?;
        if producer.starts_with("host:integration:") {
            let subdir = path
                .parent()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
                .filter(|name| *name == "integration" || name.starts_with("integration-"))
                .ok_or_else(|| invalid("Invalid integration artifact path"))?;
            parts.push(subdir);
        } else if let Some((_, dispatch)) = producer.split_once(':') {
            parts.push(dispatch)
        }
        let dir = directory(&self.home, &parts)?;
        if path.parent() != Some(&dir) || dunce::canonicalize(path)? != path {
            return Err(invalid("Unexpected artifact path"));
        }
        let file = fs::File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err(invalid("Expected regular file"));
        }
        Ok(file)
    }
    pub fn preview(&self, art: &Value, limit: u64) -> Result<String> {
        use io::Read;
        let mut bytes = vec![];
        self.artifact_file(art)?
            .take(limit)
            .read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
    pub fn verify(&self, art: &Value, mut output: impl Write) -> Result<()> {
        let mut file = self.artifact_file(art)?;
        let mut hash = Sha256::new();
        let mut buf = [0; 64 * 1024];
        loop {
            let n = io::Read::read(&mut file, &mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            output.write_all(&buf[..n])?;
        }
        if art["sha256"] != format!("{:x}", hash.finalize()) {
            return Err(Failure(
                "APPROVAL_MISMATCH",
                "Artifact contents changed".into(),
            ));
        }
        Ok(())
    }
    pub fn contents(&self, art: &Value) -> Result<String> {
        let mut bytes = vec![];
        self.verify(art, &mut bytes)?;
        String::from_utf8(bytes).map_err(|_| invalid("Invalid artifact encoding"))
    }
    pub fn emit(&self, ctx: &Value, kind: &str, status: &str, payload: Value) -> Result<()> {
        self.publish(&[self.record_event(ctx, kind, status, payload)?])
    }
    pub fn record_event(
        &self,
        ctx: &Value,
        kind: &str,
        status: &str,
        mut payload: Value,
    ) -> Result<Value> {
        let run = text(ctx, "runId")?;
        let event = id("evt");
        let at = now();
        redact(&mut payload, 0);
        let source = match kind {
            "worker.progress" => "worker",
            "approval.decided" => "cli",
            _ => "host",
        };
        let frame = json!({"schemaVersion":CONTRACT["version"],"eventId":event,"runId":run,"taskId":ctx["taskId"],"dispatchId":ctx["dispatchId"],"sessionId":ctx["sessionId"],"eventType":kind,"source":source,"timestamp":at,"status":status,"durationMs":ctx["durationMs"],"artifactRef":payload["artifactRef"],"profileVersion":null,"model":null,"agentVersion":null,"usage":ctx["usage"],"payload":payload});
        if !ctx["usage"].is_null() {
            payload["usage"] = ctx["usage"].clone();
        }
        self.db.execute("INSERT INTO events(event_id,run_id,task_id,dispatch_id,session_id,event_type,source,status,duration_ms,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",params![event,run,ctx["taskId"].as_str(),ctx["dispatchId"].as_str(),ctx["sessionId"].as_str(),kind,source,status,ctx["durationMs"].as_u64(),payload.to_string(),at])?;
        Ok(frame)
    }
    // Publish committed events in order, with one append per run batch.
    pub fn publish(&self, frames: &[Value]) -> Result<()> {
        let run = text(frames.first().ok_or_else(tasks::state)?, "runId")?;
        let mut lines = Vec::new();
        for frame in frames {
            if frame["runId"] != run {
                return Err(tasks::state());
            }
            serde_json::to_writer(&mut lines, frame)?;
            lines.push(b'\n');
        }
        let path = directory(&self.home, &["logs", run])?.join("trace.jsonl");
        if path.symlink_metadata().is_ok() && dunce::canonicalize(&path)? != path {
            return Err(invalid("Unsafe trace path"));
        }
        fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)?
            .write_all(&lines)?;
        for frame in frames {
            send(&json!({"jsonrpc":"2.0","method":"event","params":frame}))?;
        }
        Ok(())
    }
}
