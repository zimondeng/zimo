use super::*;
use process::Outcome;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::SyncSender,
    },
};
use storage::Capture;

pub struct Channel {
    pub writer: SyncSender<Value>,
    session: OnceLock<String>,
    cancelled: AtomicBool,
}

impl Channel {
    pub fn new(writer: SyncSender<Value>) -> Self {
        Self {
            writer,
            session: OnceLock::new(),
            cancelled: AtomicBool::new(false),
        }
    }
    pub fn cancel(&self) -> bool {
        self.cancelled.store(true, Ordering::Release);
        self.session.get().is_some_and(|session|self.writer.try_send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}})).is_ok())
    }
    fn send(&self, frame: Value) -> io::Result<()> {
        self.writer
            .send(frame)
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
    }
}

pub fn run(
    stdout: impl Read,
    channel: &Channel,
    path: PathBuf,
    ctx: &Value,
    mut prompt: String,
    tx: SyncSender<process::Progress>,
) -> io::Result<(Capture, Outcome)> {
    let mut log = io::BufWriter::new(fs::File::create_new(&path)?);
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut out = Outcome::default();
    let mut id = 1;
    let mut method = "initialize";
    let mut params = json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":ctx["mode"]=="workspace-write"}},"clientInfo":{"name":"zimo-host","version":env!("CARGO_PKG_VERSION")}});
    let mut reader = io::BufReader::new(stdout);
    let mut line = Vec::new();
    let mut exchange = || -> io::Result<()> {
        'exchange: loop {
            if channel.cancelled.load(Ordering::Acquire) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            channel.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
            if method == "session/prompt"
                && let Some(session) = &out.session
            {
                let _ = channel.session.set(session.clone());
            }
            let result = loop {
                if !read_frame(&mut reader, &mut line)? {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                let frame: Value = serde_json::from_slice(&line)?;
                if frame["jsonrpc"] != "2.0" {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                // Avoid copying peer-supplied file contents and replayed session history into logs.
                let record = format!(
                    "{}\n",
                    json!({"id":frame["id"],"method":frame["method"],"request":method})
                );
                log.write_all(record.as_bytes())?;
                hash.update(record.as_bytes());
                size += record.len() as u64;
                if let Some(name) = frame["method"].as_str() {
                    let p = &frame["params"];
                    let current = !channel.cancelled.load(Ordering::Acquire)
                        && method == "session/prompt"
                        && p["sessionId"].as_str() == out.session.as_deref();
                    if let Some(peer_id) = frame.get("id") {
                        let mut decision = None;
                        let response = if current
                            && let Some(value) = peer_request(ctx, name, p, &mut decision)
                        {
                            json!({"jsonrpc":"2.0","id":peer_id,"result":value})
                        } else {
                            json!({"jsonrpc":"2.0","id":peer_id,"error":{"code":-32602,"message":"Denied ACP request"}})
                        };
                        if let Some(event) = decision {
                            let (ack, committed) = std::sync::mpsc::channel();
                            tx.send(process::Progress::Permission(event, ack))
                                .map_err(|_| io::ErrorKind::BrokenPipe)?;
                            if committed.recv().is_err() {
                                method = "permission audit";
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                            if channel.cancelled.load(Ordering::Acquire) {
                                return Err(io::ErrorKind::Interrupted.into());
                            }
                        }
                        channel.send(response)?;
                    } else if current && name == "session/update" {
                        let update = &p["update"];
                        if update["sessionUpdate"] == "agent_message_chunk"
                            && update["content"]["type"] == "text"
                            && let Some(text) = update["content"]["text"].as_str()
                        {
                            if out.output.len() + text.len() > MAX_FRAME {
                                return Err(io::ErrorKind::InvalidData.into());
                            }
                            out.output.push_str(text);
                            let _ = tx.try_send(process::Progress::Chunk(
                                text.chars().take(4096).collect(),
                            ));
                        }
                        if update["sessionUpdate"] == "usage_update"
                            || update.get("_meta").is_some()
                        {
                            usage::observe(&mut out.usage, update);
                        }
                    }
                    continue;
                }
                // Only a correlated rejection before the first prompt permits a fresh session.
                if matches!(method, "session/load" | "session/resume")
                    && frame["id"] == id
                    && frame["error"]["code"].is_i64()
                    && frame["error"]["message"].is_string()
                    && frame.get("result").is_none()
                    && !channel.cancelled.load(Ordering::Acquire)
                {
                    let (reply, response) = std::sync::mpsc::channel();
                    tx.send(process::Progress::ResumeFailed(reply))
                        .map_err(|_| io::ErrorKind::BrokenPipe)?;
                    prompt = response
                        .recv()
                        .map_err(|_| io::ErrorKind::PermissionDenied)?;
                    method = "session/new";
                    params = json!({"cwd":ctx["workspace"],"mcpServers":[]});
                    id += 1;
                    continue 'exchange;
                }
                if frame["id"] != id || frame.get("error").is_some() || !frame["result"].is_object()
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                break frame["result"].clone();
            };
            id += 1;
            match method {
                "initialize" => {
                    if result["protocolVersion"] != 1 {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    params = json!({"cwd":ctx["workspace"],"mcpServers":[]});
                    method = "session/new";
                    if ctx["nativeSessionId"].is_string() {
                        let caps = &result["agentCapabilities"];
                        method = if caps["sessionCapabilities"]["resume"].is_object() {
                            "session/resume"
                        } else if caps["loadSession"] == true {
                            "session/load"
                        } else {
                            return Err(io::ErrorKind::Unsupported.into());
                        };
                        params["sessionId"] = ctx["nativeSessionId"].clone();
                    }
                }
                "session/prompt" => {
                    let stop = result["stopReason"]
                        .as_str()
                        .ok_or(io::ErrorKind::InvalidData)?;
                    out.stop_reason = Some(stop.into());
                    out.cancelled = stop == "cancelled";
                    out.code = Some(0);
                    if !out.cancelled
                        && !matches!(stop, "end_turn" | "max_tokens" | "max_turn_requests")
                    {
                        out.error = Some("ACP turn failed".into());
                    }
                    usage::observe(&mut out.usage, &result);
                    return Ok(());
                }
                _ => {
                    if method != "session/set_mode" {
                        if method != "session/new" {
                            let restored = result["configOptions"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .find(|opt| {
                                    opt["category"] == "model"
                                        || opt["id"]
                                            .as_str()
                                            .is_some_and(|s| s.to_lowercase().contains("model"))
                                })
                                .and_then(|opt| opt["currentValue"].as_str());
                            if result
                                .get("sessionId")
                                .is_some_and(|v| v != &ctx["nativeSessionId"])
                                || restored.is_some_and(|value| {
                                    ctx["model"].is_string() && ctx["model"] != value
                                })
                            {
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                        }
                        let session = if method == "session/new" {
                            if ctx["nativeSessionId"].is_string()
                                && result["sessionId"] == ctx["nativeSessionId"]
                            {
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                            &result["sessionId"]
                        } else {
                            &ctx["nativeSessionId"]
                        };
                        out.session = Some(
                            session
                                .as_str()
                                .filter(|id| !id.is_empty())
                                .ok_or(io::ErrorKind::InvalidData)?
                                .into(),
                        );
                        let modes = &result["modes"];
                        if let Some(available) =
                            modes["availableModes"].as_array().filter(|a| !a.is_empty())
                        {
                            let safe = if ctx["mode"] == "read-only" && ctx["worker"] == "claude" {
                                &["default", "plan", "read-only", "ask", "architect"][..]
                            } else if ctx["mode"] == "read-only" {
                                &["plan", "read-only", "ask", "architect"][..]
                            } else {
                                &["acceptEdits", "workspace-write", "edit", "code", "default"][..]
                            };
                            let desired = safe
                                .iter()
                                .find(|s| available.iter().any(|m| m["id"] == **s))
                                .ok_or(io::ErrorKind::PermissionDenied)?;
                            if modes["currentModeId"] != *desired {
                                method = "session/set_mode";
                                params = json!({"sessionId":out.session,"modeId":desired});
                                continue;
                            }
                        }
                    }
                    method = "session/prompt";
                    params =
                        json!({"sessionId":out.session,"prompt":[{"type":"text","text":prompt}]});
                }
            }
        }
    };
    if let Err(err) = exchange() {
        out.error = Some(format!("ACP {method} failed: {:?}", err.kind()));
    }
    log.flush()?;
    Ok((
        Capture {
            path,
            size,
            sha: format!("{:x}", hash.finalize()),
        },
        out,
    ))
}

fn scoped(root: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty() || dunce::canonicalize(root).ok()? != root {
        return None;
    }
    let target = root.join(name);
    let rel = target.strip_prefix(root).ok()?;
    let mut path = root.to_owned();
    for component in rel.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        path.push(storage::safe(part.to_str()?).ok()?);
        match path.symlink_metadata() {
            Ok(meta) if meta.is_symlink() || dunce::canonicalize(&path).ok()? != path => {
                return None;
            }
            Err(e) if e.kind() != io::ErrorKind::NotFound => return None,
            _ => (),
        }
    }
    Some(path)
}

fn has_outer_matching_quotes(input: &str) -> bool {
    let bytes = input.as_bytes();
    if bytes.len() < 2 {
        return false;
    }
    let quote = bytes[0];
    if (quote != b'"' && quote != b'\'') || bytes[bytes.len() - 1] != quote {
        return false;
    }
    let mut i = 1;
    while i < bytes.len() - 1 {
        if quote == b'"' && bytes[i] == b'\\' && i + 1 < bytes.len() - 1 {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return false;
        }
        i += 1;
    }
    true
}

fn extract_primary_command(tool: &Value) -> String {
    let raw = &tool["rawInput"];
    if let Some(s) = raw.as_str() {
        return s.trim().to_owned();
    }
    if let Some(obj) = raw.as_object() {
        for key in ["command", "cmd", "shell_command"] {
            if let Some(val) = obj.get(key) {
                if let Some(s) = val.as_str()
                    && !s.trim().is_empty()
                {
                    return s.trim().to_owned();
                }
                if let Some(arr) = val.as_array()
                    && !arr.is_empty()
                {
                    let items: Vec<String> = arr
                        .iter()
                        .map(|v| v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()))
                        .collect();
                    let flag_idx = items.iter().position(|tok| {
                        matches!(
                            tok.to_ascii_lowercase().as_str(),
                            "-command" | "-c" | "/c" | "-lc"
                        )
                    });
                    if let Some(idx) = flag_idx
                        && idx + 1 < items.len()
                    {
                        let rest = items[idx + 1..].join(" ");
                        if !rest.trim().is_empty() {
                            return rest.trim().to_owned();
                        }
                    }
                    return items.join(" ").trim().to_owned();
                }
            }
        }
    }
    tool["title"].as_str().unwrap_or_default().trim().to_owned()
}

fn strip_single_shell_wrapper(command: &str) -> String {
    static WRAPPERS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        vec![
            Regex::new(r#"(?is)^(?:"(?:(?:[A-Za-z]:)?[^"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"|'(?:(?:[A-Za-z]:)?[^']*[\\/])?(?:powershell|pwsh)(?:\.exe)?'|(?:(?:[A-Za-z]:)?[^\s]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)(?:\s+(?:-noprofile|-noninteractive|-nologo|-sta|-mta|-executionpolicy\s+\S+))*\s+(?:-command|-c)\s+(.+)$"#).unwrap(),
            Regex::new(r#"(?is)^(?:"(?:(?:[A-Za-z]:)?[^"]*[\\/])?cmd(?:\.exe)?"|'(?:(?:[A-Za-z]:)?[^']*[\\/])?cmd(?:\.exe)?'|(?:(?:[A-Za-z]:)?[^\s]*[\\/])?cmd(?:\.exe)?)(?:\s+(?:/d|/s|/q))*\s+/c\s+(.+)$"#).unwrap(),
            Regex::new(r#"(?is)^(?:"(?:[^"]*[\\/])?(?:bash|sh|zsh)"|'(?:[^']*[\\/])?(?:bash|sh|zsh)'|(?:[^\s]*[\\/])?(?:bash|sh|zsh))\s+-l?c\s+(.+)$"#).unwrap(),
        ]
    });
    let mut body = command.trim().to_owned();
    for pat in WRAPPERS.iter() {
        if let Some(cap) = pat.captures(&body)
            && let Some(m) = cap.get(1)
        {
            body = m.as_str().trim().to_owned();
            break;
        }
    }
    if has_outer_matching_quotes(&body) {
        body = body[1..body.len() - 1].trim().to_owned();
    }
    body
}

fn tokenize_segment(segment: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = segment.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if q == '"' && ch == '\\'
                && let Some(next) = chars.next()
            {
                current.push(next);
                continue;
            }
            if ch == q {
                quote = None;
                continue;
            }
            current.push(ch);
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            continue;
        }
        if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn normalize_verb(raw: &str) -> String {
    let stripped = raw.trim_matches(|c| c == '\'' || c == '"');
    stripped
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(stripped)
        .to_ascii_lowercase()
}

fn is_safe_ps_expr(expr: &str) -> bool {
    static SINGLE_Q: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"'[^']*'").unwrap());
    static DOUBLE_Q: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#""(?:\\.|[^"\\])*""#).unwrap());
    static PS_VAR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\$[A-Za-z_][A-Za-z0-9_?:]*$").unwrap());
    static PS_OP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^-?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|and|or|not)$").unwrap()
    });
    static PS_NUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?\d+(?:\.\d+)?$").unwrap());
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    let stripped = SINGLE_Q.replace_all(trimmed, " '' ");
    let stripped = DOUBLE_Q.replace_all(&stripped, " \"\" ");
    let stripped = stripped
        .replace("@(", " ")
        .replace(['(', ')', ','], " ");
    for tok in stripped.split_whitespace() {
        if matches!(tok, "''" | "\"\"" | "in" | "*")
            || PS_VAR.is_match(tok)
            || PS_OP.is_match(tok)
            || PS_NUM.is_match(tok)
        {
            continue;
        }
        return false;
    }
    true
}

fn is_safe_control_or_literal_segment(segment: &str) -> bool {
    static PS_VAR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\$[A-Za-z_][A-Za-z0-9_?:]*$").unwrap());
    static CONTROL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)^(?:foreach|if|elseif)\s*\((.+)\)$").unwrap());
    static ASSIGN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)^\$[A-Za-z_][A-Za-z0-9_?:]*\s*=\s*(.+)$").unwrap());
    static RHS_IF: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)^if\s*\((.+)\)$").unwrap());
    let trimmed = segment.trim();
    if trimmed.is_empty()
        || matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "break" | "continue" | "else"
        )
        || PS_VAR.is_match(trimmed)
        || (trimmed.starts_with("@(") && trimmed.ends_with(')') && is_safe_ps_expr(trimmed))
        || has_outer_matching_quotes(trimmed)
    {
        return true;
    }
    if let Some(cap) = CONTROL.captures(trimmed)
        && is_safe_ps_expr(&cap[1])
    {
        return true;
    }
    if let Some(cap) = ASSIGN.captures(trimmed) {
        let rhs = cap[1].trim();
        if let Some(if_cap) = RHS_IF.captures(rhs)
            && is_safe_ps_expr(&if_cap[1])
        {
            return true;
        }
        if is_safe_ps_expr(rhs) {
            return true;
        }
    }
    false
}

fn is_safe_curl_args(tokens: &[String]) -> bool {
    static BLOCKED_LONG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^--(?:config|cookie|cookie-jar|dump-header|output-dir|next|upload-file|data|data-raw|data-binary|data-urlencode|data-ascii|form|json|output|remote-name)\b").unwrap()
    });
    static BLOCKED_SHORT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^-[A-Za-z]*[oOTdFXKcbD]").unwrap());
    let mut i = 1;
    while i < tokens.len() {
        let tok = tokens[i].as_str();
        if BLOCKED_LONG.is_match(tok) || BLOCKED_SHORT.is_match(tok) {
            return false;
        }
        if tok == "--request" {
            if let Some(method) = tokens.get(i + 1).map(|s| s.to_ascii_uppercase())
                && !matches!(method.as_str(), "GET" | "HEAD")
            {
                return false;
            }
            i += 2;
            continue;
        }
        if let Some(method) = tok.strip_prefix("--request=")
            && !matches!(method.to_ascii_uppercase().as_str(), "GET" | "HEAD")
        {
            return false;
        }
        i += 1;
    }
    true
}

fn is_safe_git_args(root: &Path, tokens: &[String]) -> bool {
    static SAFE_GIT: LazyLock<std::collections::HashSet<&'static str>> = LazyLock::new(|| {
        CONTRACT["acp"]["safeGitSubcommands"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect()
    });
    let mut i = 1;
    while i < tokens.len() {
        let tok = tokens[i].as_str();
        if tok == "-C" {
            let Some(target) = tokens.get(i + 1) else {
                return false;
            };
            if target != "." && scoped(root, target).is_none() {
                return false;
            }
            i += 2;
            continue;
        }
        if matches!(tok, "--no-pager" | "-p" | "--paginate") {
            i += 1;
            continue;
        }
        if tok.starts_with('-') {
            return false;
        }
        break;
    }
    let Some(sub) = tokens.get(i).map(|s| s.to_ascii_lowercase()) else {
        return false;
    };
    if !SAFE_GIT.contains(sub.as_str()) {
        return false;
    }
    let rest = &tokens[i + 1..];
    if rest.iter().any(|arg| {
        matches!(
            arg.as_str(),
            "--ext-diff" | "--textconv" | "--open-files-in-pager"
        ) || arg.starts_with("--output")
            || (sub == "grep" && arg.starts_with("-O"))
    }) {
        return false;
    }
    if sub == "remote" {
        return rest.is_empty()
            || matches!(
                rest[0].to_ascii_lowercase().as_str(),
                "-v" | "--verbose" | "show" | "get-url"
            );
    }
    if sub == "branch" {
        return rest.iter().all(|arg| {
            arg.starts_with('-')
                && !matches!(
                    arg.as_str(),
                    "-d" | "-D"
                        | "-m"
                        | "-M"
                        | "-c"
                        | "-C"
                        | "-f"
                        | "--delete"
                        | "--move"
                        | "--copy"
                        | "--force"
                        | "--set-upstream-to"
                        | "-u"
                        | "--unset-upstream"
                )
        });
    }
    true
}

fn is_safe_gh_args(tokens: &[String]) -> bool {
    let s1 = tokens.get(1).map(|s| s.to_ascii_lowercase());
    let s2 = tokens.get(2).map(|s| s.to_ascii_lowercase());
    match (s1.as_deref(), s2.as_deref()) {
        (Some("status"), _) => true,
        (Some("repo"), Some("view")) => true,
        (Some("pr"), Some("view" | "list" | "diff")) => true,
        (Some("issue" | "release"), Some("view" | "list")) => true,
        (Some("api"), _) => {
            let mut i = 2;
            while i < tokens.len() {
                let tok = tokens[i].as_str();
                if matches!(tok, "-f" | "-F" | "--field" | "--raw-field" | "--input")
                    || tok.starts_with("--field=")
                    || tok.starts_with("--raw-field=")
                    || tok.starts_with("--input=")
                {
                    return false;
                }
                if matches!(tok, "-X" | "--method")
                    && let Some(method) = tokens.get(i + 1).map(|s| s.to_ascii_uppercase())
                    && !matches!(method.as_str(), "GET" | "HEAD")
                {
                    return false;
                }
                i += 1;
            }
            true
        }
        _ => false,
    }
}

fn scan_and_split_shell_segments(body: &str) -> (Vec<String>, Option<&'static str>) {
    static FD_DUP: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^>&[12](?:$|[\s;|)&}])").unwrap());
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let chars: Vec<(usize, char)> = body.char_indices().collect();
    let mut idx = 0;
    let flush = |cur: &mut String, segs: &mut Vec<String>| {
        let trimmed = cur.trim();
        if !trimmed.is_empty() {
            segs.push(trimmed.to_owned());
        }
        cur.clear();
    };
    while idx < chars.len() {
        let (byte_i, ch) = chars[idx];
        let next = chars.get(idx + 1).map(|x| x.1);
        if quote == Some('\'') {
            current.push(ch);
            if ch == '\'' {
                quote = None;
            }
            idx += 1;
            continue;
        }
        if quote == Some('"') {
            if ch == '`' {
                return (vec![], Some("read_only_rejected_backtick"));
            }
            if ch == '$' && next == Some('(') {
                return (vec![], Some("read_only_rejected_substitution"));
            }
            current.push(ch);
            if ch == '\\'
                && let Some((_, next_ch)) = chars.get(idx + 1)
            {
                current.push(*next_ch);
                idx += 2;
                continue;
            }
            if ch == '"' {
                quote = None;
            }
            idx += 1;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            current.push(ch);
            idx += 1;
            continue;
        }
        if ch == '`' {
            return (vec![], Some("read_only_rejected_backtick"));
        }
        if matches!((ch, next), ('$' | '<', Some('('))) {
            return (vec![], Some("read_only_rejected_substitution"));
        }
        if ch == '>' && next == Some('&') {
            if let Some(m) = FD_DUP.find(&body[byte_i..]) {
                if idx > 0
                    && matches!(chars[idx - 1].1, '1' | '2')
                    && (idx == 1 || chars[idx - 2].1.is_whitespace())
                {
                    current.pop();
                    current = current.trim_end().to_owned();
                }
                let target_end = byte_i + m.end();
                while idx < chars.len() && chars[idx].0 < target_end {
                    idx += 1;
                }
                continue;
            }
            return (vec![], Some("read_only_rejected_redirect"));
        }
        if ch == '>' || ch == '<' {
            return (vec![], Some("read_only_rejected_redirect"));
        }
        if ch == '&' && next == Some('&') {
            flush(&mut current, &mut segments);
            idx += 2;
            continue;
        }
        if ch == '|' {
            flush(&mut current, &mut segments);
            idx += if next == Some('|') { 2 } else { 1 };
            continue;
        }
        if ch == '&' {
            return (vec![], Some("read_only_rejected_background"));
        }
        if matches!(ch, ';' | '\n' | '\r' | '{' | '}') {
            flush(&mut current, &mut segments);
            idx += 1;
            continue;
        }
        current.push(ch);
        idx += 1;
    }
    flush(&mut current, &mut segments);
    (segments, None)
}

fn evaluate_read_only_execute(root: &Path, tool: &Value) -> (bool, String) {
    static DENYLIST: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        CONTRACT["acp"]["readOnlyDenylist"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| Regex::new(&format!("(?i){}", s.as_str().unwrap())).unwrap())
            .collect()
    });
    static FORBIDDEN_VERBS: LazyLock<std::collections::HashSet<&'static str>> =
        LazyLock::new(|| {
            CONTRACT["acp"]["readOnlyForbiddenVerbs"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect()
        });
    static SAFE_VERBS: LazyLock<std::collections::HashSet<&'static str>> = LazyLock::new(|| {
        CONTRACT["acp"]["safeReadOnlyVerbs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect()
    });
    static NET_TITLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^https?\s+network\s+access\s+to\s+").unwrap());
    static HTTP_URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^https?://").unwrap());

    let raw = &tool["rawInput"];
    if let Some(ap) = raw.get("additionalPermissions")
        && !ap.is_null()
    {
        let disallowed = match ap.as_object() {
            Some(map) => map.iter().any(|(key, val)| {
                if val.is_null() || val == false || key == "network" {
                    return false;
                }
                if let Some(arr) = val.as_array() {
                    return !arr.is_empty();
                }
                if let Some(obj) = val.as_object() {
                    return !obj.is_empty();
                }
                true
            }),
            None => ap != false,
        };
        if disallowed {
            return (false, "read_only_rejected_additional_permissions".into());
        }
    }

    let is_network = NET_TITLE.is_match(tool["title"].as_str().unwrap_or_default())
        && raw["url"].as_str().is_some_and(|u| HTTP_URL.is_match(u));
    let has_explicit_command = raw["command"].is_string()
        || raw["command"].is_array()
        || raw["cmd"].is_string()
        || raw["cmd"].is_array()
        || raw["shell_command"].is_string();
    if is_network && !has_explicit_command {
        return (true, "read_only_allowed_network_access".into());
    }

    let body = strip_single_shell_wrapper(&extract_primary_command(tool));
    if body.is_empty() {
        return (false, "read_only_rejected_kind:execute".into());
    }
    if DENYLIST.iter().any(|r| r.is_match(&body)) {
        return (false, "read_only_rejected_kind:execute".into());
    }
    let (segments, rejected) = scan_and_split_shell_segments(&body);
    if let Some(reason) = rejected {
        return (false, reason.into());
    }
    if segments.is_empty() {
        return (false, "read_only_rejected_kind:execute".into());
    }
    let mut has_allowlisted = false;
    for segment in &segments {
        if is_safe_control_or_literal_segment(segment) {
            continue;
        }
        let tokens = tokenize_segment(segment);
        if tokens.is_empty() {
            continue;
        }
        let verb = normalize_verb(&tokens[0]);
        if FORBIDDEN_VERBS.contains(verb.as_str()) || !SAFE_VERBS.contains(verb.as_str()) {
            return (false, "read_only_rejected_kind:execute".into());
        }
        if matches!(verb.as_str(), "git" | "git.exe") && !is_safe_git_args(root, &tokens) {
            return (false, "read_only_rejected_kind:execute".into());
        }
        if matches!(verb.as_str(), "gh" | "gh.exe") && !is_safe_gh_args(&tokens) {
            return (false, "read_only_rejected_kind:execute".into());
        }
        if matches!(verb.as_str(), "curl" | "curl.exe") && !is_safe_curl_args(&tokens) {
            return (false, "read_only_rejected_kind:execute".into());
        }
        has_allowlisted = true;
    }
    if !has_allowlisted {
        return (false, "read_only_rejected_kind:execute".into());
    }
    (
        true,
        if is_network {
            "read_only_allowed_network_access"
        } else {
            "read_only_allowed_safe_execute"
        }
        .into(),
    )
}

fn permission(ctx: &Value, tool: &Value, paths: &[&str]) -> (bool, String) {
    static FORBIDDEN: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        CONTRACT["acp"]["forbidden"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| {
                (
                    Regex::new(&format!("(?i){}", pair[0].as_str().unwrap())).unwrap(),
                    pair[1].as_str().unwrap(),
                )
            })
            .collect()
    });
    static RO_ALLOW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            "(?i){}",
            CONTRACT["acp"]["readOnlyToolAllow"].as_str().unwrap()
        ))
        .unwrap()
    });
    static MUT_DENY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            "(?i){}",
            CONTRACT["acp"]["mutatingToolDeny"].as_str().unwrap()
        ))
        .unwrap()
    });
    let root = Path::new(ctx["workspace"].as_str().unwrap());
    for path in paths {
        if scoped(root, path).is_none() {
            return (false, format!("path_outside_workspace:{path}"));
        }
    }
    let kind = tool["kind"].as_str().unwrap_or("other");
    let raw = &tool["rawInput"];
    let title = tool["title"].as_str().unwrap_or_default();
    let name = tool["name"].as_str().unwrap_or_default();
    let mut commands = Vec::new();
    if let Some(command) = raw.as_str() {
        commands.push(command.to_owned());
    }
    for key in ["command", "cmd", "script", "shell_command", "args"] {
        if let Some(command) = raw[key].as_str() {
            commands.push(command.to_owned());
        }
        if let Some(args) = raw[key].as_array() {
            commands.push(
                args.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }
    }
    let command_text = format!("{title} {}", commands.join(" "));
    for (pattern, reason) in FORBIDDEN.iter() {
        if pattern.is_match(&command_text) {
            return (false, reason.to_string());
        }
    }
    if ctx["mode"] == "workspace-write" {
        return (true, format!("workspace_write_allowed:{kind}"));
    }
    if matches!(kind, "read" | "think" | "fetch" | "search") {
        return (true, format!("read_only_allowed_kind:{kind}"));
    }
    if kind == "execute" {
        return evaluate_read_only_execute(root, tool);
    }
    if matches!(kind, "edit" | "delete" | "move" | "switch_mode") {
        return (false, format!("read_only_rejected_kind:{kind}"));
    }
    let descriptor = format!("{name} {title}").trim().to_owned();
    if commands.is_empty()
        && !descriptor.is_empty()
        && RO_ALLOW.is_match(&descriptor)
        && !MUT_DENY.is_match(&descriptor)
    {
        return (true, "read_only_allowed_descriptor".into());
    }
    (false, "read_only_default_deny".into())
}

fn select_option(options: &[Value], allow: bool) -> Option<&str> {
    static DECLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bdecline\b").unwrap());
    static CONTINUE_WITHOUT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)continue without").unwrap());
    static CANCEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bcancel\b").unwrap());
    if allow {
        return ["allow_once", "allow_always"].iter().find_map(|kind| {
            options
                .iter()
                .find(|o| o["kind"] == *kind)
                .and_then(|o| o["optionId"].as_str())
        });
    }
    let predicates: [fn(&Value) -> bool; 5] = [
        |o| {
            o["kind"] == "reject_once"
                && (DECLINE.is_match(o["optionId"].as_str().unwrap_or_default())
                    || CONTINUE_WITHOUT.is_match(o["name"].as_str().unwrap_or_default()))
        },
        |o| {
            o["kind"] == "reject_once"
                && !CANCEL.is_match(o["optionId"].as_str().unwrap_or_default())
        },
        |o| {
            o["kind"] == "reject_always"
                && !CANCEL.is_match(o["optionId"].as_str().unwrap_or_default())
        },
        |o| o["kind"] == "reject_once",
        |o| o["kind"] == "reject_always",
    ];
    predicates.iter().find_map(|pred| {
        options
            .iter()
            .find(|o| pred(o))
            .and_then(|o| o["optionId"].as_str())
    })
}

fn peer_request(
    ctx: &Value,
    method: &str,
    p: &Value,
    decision: &mut Option<Value>,
) -> Option<Value> {
    let root = Path::new(ctx["workspace"].as_str()?);
    if method == "session/request_permission" {
        let tool = &p["toolCall"];
        tool["toolCallId"].as_str()?;
        let mut paths = tool["locations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|loc| loc["path"].as_str())
            .collect::<Vec<_>>();
        for key in [
            "path",
            "file_path",
            "filePath",
            "target_path",
            "targetPath",
            "source_path",
            "dest_path",
            "cwd",
            "workdir",
            "directory",
            "dir",
        ] {
            if let Some(path) = tool["rawInput"][key].as_str() {
                paths.push(path);
            }
        }
        let (allowed, reason) = permission(ctx, tool, &paths);
        let options = p["options"].as_array()?;
        let mut ids = std::collections::HashSet::new();
        for option in options {
            if !ids.insert(option["optionId"].as_str()?) {
                return None;
            }
        }
        let selected = select_option(options, allowed);
        let outcome = match selected {
            Some(id) => json!({"outcome":"selected","optionId":id}),
            None => json!({"outcome":"cancelled"}),
        };
        *decision = Some(
            json!({"worker":ctx["worker"],"role":ctx["role"],"mode":ctx["mode"],"sourceChannel":"request_permission",
            "allowed":allowed && selected.is_some(),"reason":reason,"kind":tool["kind"].as_str().unwrap_or("other"),"title":tool["title"],"paths":paths,
            "toolCallId":tool["toolCallId"],"selectedOptionId":selected,"selectedOutcome":outcome["outcome"]}),
        );
        return Some(json!({"outcome":outcome}));
    }
    let write = match method {
        "fs/write_text_file" => true,
        "fs/read_text_file" => false,
        _ => return None,
    };
    let name = p["path"].as_str()?;
    let target = scoped(root, name);
    let reason = if write && ctx["mode"] != "workspace-write" {
        Some("read_only_rejected_fs_write".to_owned())
    } else if target.is_none() {
        Some(format!("path_outside_workspace:{name}"))
    } else {
        None
    };
    if let Some(reason) = reason {
        *decision = Some(
            json!({"worker":ctx["worker"],"role":ctx["role"],"mode":ctx["mode"],"allowed":false,
            "reason":reason,"title":method,"paths":[name],"kind":if write{"edit"}else{"read"},"sourceChannel":if write{"fs_write"}else{"fs_read"}}),
        );
        return None;
    }
    let path = target?;
    if write {
        let content = p["content"].as_str()?;
        fs::create_dir_all(path.parent()?).ok()?;
        if scoped(root, name)? != path {
            return None;
        }
        // Replace the directory entry without modifying another hard link to the old file.
        let tmp = path.parent()?.join(id("acp"));
        let mut file = fs::File::create_new(&tmp).ok()?;
        let written = file.write_all(content.as_bytes());
        drop(file);
        if written.is_err() || fs::rename(&tmp, &path).is_err() {
            let _ = fs::remove_file(tmp);
            return None;
        }
        Some(json!({}))
    } else {
        if !path.is_file() {
            return None;
        }
        let mut content = fs::read_to_string(path).ok()?;
        if p["line"].is_number() || p["limit"].is_number() {
            let start = p["line"].as_u64().unwrap_or(1).saturating_sub(1) as usize;
            let limit = p["limit"].as_u64().unwrap_or(u64::MAX) as usize;
            content = content
                .lines()
                .skip(start)
                .take(limit)
                .collect::<Vec<_>>()
                .join("\n");
        }
        Some(json!({"content":content}))
    }
}
