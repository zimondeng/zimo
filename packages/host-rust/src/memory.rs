use super::*;
use rusqlite::{
    OpenFlags,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params, params_from_iter,
    types::Value as Sql,
};
use std::time::{Duration, Instant};

pub fn clip(s: &str, mut limit: usize) -> &str {
    if s.len() <= limit {
        return s;
    }
    for (i, c) in s.char_indices() {
        if c.len_utf16() > limit {
            return &s[..i];
        }
        limit -= c.len_utf16()
    }
    s
}

impl Host {
    pub fn memory_read(&self, p: &Value) -> Result<Value> {
        let order = match p["order"].as_str() {
            Some("asc") => "ASC",
            None if p.get("fromSeq").or(p.get("toSeq")).is_some() => "ASC",
            _ => "DESC",
        };
        let limit = p["limit"].as_i64().unwrap_or(20);
        let mut remaining = p["maxChars"].as_u64().unwrap_or(32768) as usize;
        let rows=self.rows(&format!("SELECT *,count(*) OVER() total FROM memory_entries WHERE
             (?1 IS NULL OR entry_id=?1) AND (?2 IS NULL OR entry_id IN (SELECT value FROM json_each(?2)))
             AND (?3 IS NULL OR run_id=?3) AND (?4 IS NULL OR task_id=?4) AND (?5 IS NULL OR dispatch_id=?5)
             AND (?6 IS NULL OR session_id=?6) AND (?7 IS NULL OR workspace=?7) AND (?8 IS NULL OR worker=?8)
             AND (?9 IS NULL OR kind=?9) AND (?10 IS NULL OR seq>=?10) AND (?11 IS NULL OR seq<=?11)
             ORDER BY seq {order} LIMIT ?12"),
             params![p["entryId"].as_str(),p.get("entryIds"),p["runId"].as_str(),p["taskId"].as_str(),p["dispatchId"].as_str(),p["sessionId"].as_str(),p["workspace"].as_str(),p["worker"].as_str(),p["kind"].as_str(),p["fromSeq"].as_i64(),p["toSeq"].as_i64(),limit+1])?;
        let total = rows.first().and_then(|r| r["total"].as_u64()).unwrap_or(0);
        let mut entries = vec![];
        let mut next = Value::Null;
        let mut clipped = false;
        for mut row in rows {
            row.as_object_mut().unwrap().remove("total");
            let body = row["content"]
                .as_str()
                .ok_or_else(|| invalid("Invalid memory entry"))?;
            let len = body.encode_utf16().count();
            if !entries.is_empty() && (len > remaining || entries.len() == limit as usize) {
                next = row["seq"].clone();
                break;
            }
            if len > remaining {
                row["content"] = json!(clip(body, remaining));
                clipped = true;
            }
            remaining = remaining.saturating_sub(len);
            entries.push(row);
        }
        Ok(
            json!({"totalMatched":total,"entries":entries,"nextFromSeq":next,"truncated":clipped||entries.len()<total as usize}),
        )
    }
    pub fn remember(
        &self,
        ctx: &Value,
        kind: &str,
        source: &str,
        title: &str,
        body: &str,
        mut meta: Value,
    ) -> Result<()> {
        let mut content = json!(body);
        let mut title = json!(title);
        for v in [&mut title, &mut content, &mut meta] {
            storage::redact(v, 0)
        }
        let content = content.as_str().unwrap();
        if content.encode_utf16().count() > 65536 {
            meta["originalChars"] = json!(body.encode_utf16().count());
            if meta["artifactLocator"].is_null() {
                meta["artifactLocator"] = json!(source)
            }
        }
        let key = match kind {
            "event.error" => "event",
            "dispatch.prompt" if meta["previousSessionId"].is_string() => "fallback",
            _ => kind,
        };
        self.db.execute("INSERT INTO memory_entries(entry_id,idempotency_key,source_ref,run_id,task_id,dispatch_id,session_id,worker,role,workspace,kind,title,content,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING",
            params![id("mem"),format!("l2:{key}:{source}"),source,ctx["runId"].as_str(),ctx["taskId"].as_str(),ctx["dispatchId"].as_str(),ctx["sessionId"].as_str(),ctx["worker"].as_str(),ctx["role"].as_str(),ctx["workspace"].as_str(),kind,clip(title.as_str().unwrap(),256),clip(content,65536),meta,ctx["entryTime"].as_str().map(String::from).unwrap_or_else(now)])?;
        Ok(())
    }
    pub fn memory_stats(&self) -> Result<Value> {
        let mut stats=self.one("SELECT count(*) l2_total,min(created_at) oldest_entry_at,max(created_at) newest_entry_at,(SELECT count(*) FROM memory_notes) l1_total,(SELECT count(*) FROM memory_profiles) l0_profile_count,(SELECT count(*) FROM memory_brief_cache) l0_brief_count FROM memory_entries",[])?;
        for (key, table, col) in [
            ("l2ByKind", "memory_entries", "kind"),
            ("l1ByCategory", "memory_notes", "category"),
            ("l1ByStatus", "memory_notes", "status"),
        ] {
            stats[key] = json!({});
            for rec in self.rows(
                &format!("SELECT {col} label,count(*) n FROM {table} GROUP BY {col}"),
                [],
            )? {
                stats[key][text(&rec, "label")?] = rec["n"].clone();
            }
        }
        stats["fts5Available"] = json!(self.db.table_exists(None, "memory_entries_fts_u61")?);
        stats["fts5TrigramAvailable"] =
            json!(self.db.table_exists(None, "memory_entries_fts_tri")?);
        stats["dbSizeBytes"] = json!(self.home.join("state.sqlite").metadata()?.len());
        Ok(stats)
    }
    pub fn search(&self, p: &Value) -> Result<Value> {
        let query = p["query"]
            .as_str()
            .ok_or_else(|| invalid("Missing query"))?;
        let terms = query.split_whitespace().collect::<Vec<_>>();
        let limit = p["limit"].as_i64().unwrap_or(20);
        let mut hits = vec![];
        let mut total = 0;
        let mut engine = "like";
        let fts = terms
            .iter()
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" AND ");
        let use_fts = !terms.is_empty()
            && terms.iter().all(|s| s.chars().count() >= 3)
            && !query.contains('\0');
        for fulltext in [use_fts, false] {
            for (notes, table, body) in [
                (false, "memory_entries", "content"),
                (true, "memory_notes", "body"),
            ] {
                if (notes
                    && (p["layer"] == "l2"
                        || p.get("worker").is_some()
                        || p["kinds"].as_array().is_some_and(|a| !a.is_empty())))
                    || (!notes
                        && (p["layer"] == "l1"
                            || p["categories"].as_array().is_some_and(|a| !a.is_empty())))
                {
                    continue;
                }
                let (fields, filters, order, layer) = if notes {
                    ("note_id id,category,scope_type,scope_id,source_entry_ids_json",
                    "status=?4 AND (?5 IS NULL OR category IN (SELECT value FROM json_each(?5)))
                    AND (?3 IS NULL OR (scope_type='workspace' AND scope_id=?3)) AND (?6 IS NULL OR updated_at>=?6)
                    AND (status!='active' OR EXISTS(SELECT 1 FROM json_each(source_entry_ids_json) JOIN memory_entries ON entry_id=value))",
                    "version DESC,updated_at DESC,","l1")
                } else {
                    ("entry_id id,kind,workspace,worker",
                    "(?4 IS NULL OR worker=?4) AND (?5 IS NULL OR kind IN (SELECT value FROM json_each(?5)))
                    AND (?3 IS NULL OR workspace=?3) AND (?6 IS NULL OR created_at>=?6)","","l2")
                };
                let (join, priority, pattern) = if fulltext
                    && self
                        .db
                        .table_exists(None, format!("{table}_fts_u61").as_str())?
                {
                    engine = "fts5_u61";
                    let mut branches = format!(
                        "SELECT rowid rid,1 priority FROM {table}_fts_u61 WHERE {table}_fts_u61 MATCH ?7"
                    );
                    if self
                        .db
                        .table_exists(None, format!("{table}_fts_tri").as_str())?
                    {
                        engine = "fts5_dual";
                        branches += &format!(
                            " UNION ALL SELECT rowid rid,2 priority FROM {table}_fts_tri WHERE {table}_fts_tri MATCH ?7"
                        );
                    }
                    (
                        format!(
                            "JOIN (SELECT rid,min(priority) priority FROM ({branches}) GROUP BY rid) ON seq=rid WHERE"
                        ),
                        "priority",
                        fts.clone(),
                    )
                } else {
                    let tags = if notes {
                        " AND instr(lower(tags_json),lower(value))=0"
                    } else {
                        ""
                    };
                    (
                        format!(
                            "WHERE NOT EXISTS(SELECT 1 FROM json_each(?7) WHERE instr(lower(title),lower(value))=0 AND instr(lower({body}),lower(value))=0{tags}) AND"
                        ),
                        "3",
                        json!(terms).to_string(),
                    )
                };
                let sql = format!(
                    "SELECT {fields},seq,title,substr({body},1,320) snippet,run_id,task_id,created_at,{priority} AS priority,count(*) OVER() total FROM {table} {join} (?1 IS NULL OR run_id=?1) AND (?2 IS NULL OR task_id=?2) AND {filters} ORDER BY priority,{order}seq DESC LIMIT ?8"
                );
                let rows = self.rows(
                    &sql,
                    params![
                        p["runId"].as_str(),
                        p["taskId"].as_str(),
                        p["workspace"].as_str(),
                        if notes {
                            Some(p["status"].as_str().unwrap_or("active"))
                        } else {
                            p["worker"].as_str()
                        },
                        p.get(if notes { "categories" } else { "kinds" }),
                        p["since"].as_str(),
                        pattern,
                        limit
                    ],
                )?;
                total += rows.first().and_then(|r| r["total"].as_i64()).unwrap_or(0);
                for mut hit in rows {
                    let priority = hit["priority"].as_i64().unwrap_or(3);
                    hit["matchSource"] = json!(match priority {
                        1 => "fts_u61",
                        2 => "fts_tri",
                        _ => "like",
                    });
                    hit["score"] = json!(4 - priority);
                    hit["layer"] = json!(layer);
                    hit.as_object_mut().unwrap().remove("total");
                    hit.as_object_mut().unwrap().remove("priority");
                    hits.push(hit);
                }
            }
            if !hits.is_empty()
                || !fulltext
                || !query
                    .chars()
                    .any(|c| !c.is_alphanumeric() && !c.is_whitespace())
            {
                break;
            }
            engine = "like";
        }
        hits.sort_by_key(|h| std::cmp::Reverse(h["score"].as_i64()));
        hits.truncate(limit as usize);
        Ok(json!({"engine":engine,"hits":hits,"query":query,"totalMatched":total}))
    }
    pub fn sql(&self, p: &Value) -> Result<Value> {
        let start = Instant::now();
        let timeout = Duration::from_millis(p["timeoutMs"].as_u64().unwrap_or(5000));
        let sql = text(p, "sql")?.trim().trim_end_matches(';');
        if sql.contains([';', '\0'])
            || !matches!(
                sql.split_whitespace()
                    .next()
                    .map(str::to_ascii_lowercase)
                    .as_deref(),
                Some("select" | "with" | "explain")
            )
        {
            return Err(invalid("Expected one read-only query"));
        }
        let db = Connection::open_with_flags(
            self.home.join("state.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        db.busy_timeout(timeout)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 1 << 20)?;
        db.set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 32)?;
        db.progress_handler(1000, Some(move || start.elapsed() >= timeout));
        db.authorizer(Some(|ctx: AuthContext<'_>| {
            let allow = match ctx.action {
                AuthAction::Select => true,
                // COUNT(*) and constant projections can report no column or database.
                AuthAction::Read {
                    table_name,
                    column_name,
                } => {
                    (ctx.database_name == Some("main")
                        || (ctx.database_name.is_none() && column_name.is_empty()))
                        && CONTRACT["tables"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|x| x == table_name)
                }
                AuthAction::Function { function_name } => !matches!(
                    function_name.to_ascii_lowercase().as_str(),
                    "load_extension"
                        | "fts3_tokenizer"
                        | "edit"
                        | "randomblob"
                        | "zeroblob"
                        | "readfile"
                        | "writefile"
                ),
                _ => false,
            };
            if allow {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }));
        let err = |_: rusqlite::Error| {
            if start.elapsed() >= timeout {
                Failure("EXECUTION_TIMEOUT", "SQL timed out".into())
            } else {
                invalid("Invalid or unauthorized SQL")
            }
        };
        let mut stmt = db.prepare(sql).map_err(err)?;
        if !stmt.readonly() {
            return Err(invalid("Read-only SQL required"));
        }
        let columns = stmt
            .column_names()
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>();
        let args = p["params"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| match v {
                Value::String(s) => Sql::Text(s.clone()),
                Value::Number(n) => n
                    .as_i64()
                    .map(Sql::Integer)
                    .unwrap_or_else(|| Sql::Real(n.as_f64().unwrap())),
                _ => Sql::Null,
            });
        let mut cursor = stmt.query(params_from_iter(args)).map_err(err)?;
        let mut rows = vec![];
        let mut reason = None;
        let mut size = 2;
        while let Some(r) = cursor.next().map_err(err)? {
            if rows.len() >= p["maxRows"].as_u64().unwrap_or(100) as usize {
                reason = Some("max_rows");
                break;
            }
            let mut v = storage::row(r, true).map_err(err)?;
            for val in v.as_object_mut().unwrap().values_mut() {
                storage::redact(val, 0);
                if let Some(s) = val.as_str() {
                    *val = json!(s.chars().take(4096).collect::<String>())
                } else if val
                    .as_i64()
                    .is_some_and(|n| n.unsigned_abs() > 9_007_199_254_740_991)
                {
                    *val = json!(val.to_string())
                }
            }
            size += v.to_string().len() + usize::from(!rows.is_empty());
            if size > 65536 {
                reason = Some("max_bytes");
                break;
            }
            rows.push(v);
        }
        Ok(
            json!({"columns":columns,"rows":rows,"rowCount":rows.len(),"truncated":reason.is_some(),"truncationReason":reason,"durationMs":start.elapsed().as_millis()}),
        )
    }
}
