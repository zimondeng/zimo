use super::*;
use rusqlite::{
    OpenFlags,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params, params_from_iter,
    types::Value as Sql,
};
use std::time::{Duration, Instant};

impl Host {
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
        self.db.execute("INSERT INTO memory_entries(entry_id,idempotency_key,source_ref,run_id,task_id,dispatch_id,session_id,worker,role,workspace,kind,title,content,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING",
            params![id("mem"),format!("l2:{kind}:{source}"),source,ctx["runId"].as_str(),ctx["taskId"].as_str(),ctx["dispatchId"].as_str(),ctx["sessionId"].as_str(),ctx["worker"].as_str(),ctx["role"].as_str(),ctx["workspace"].as_str(),kind,title.as_str().unwrap().chars().take(256).collect::<String>(),content.as_str(),meta,now()])?;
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
        let query = p["query"].as_str().unwrap().trim();
        let limit = p["limit"].as_i64().unwrap_or(20);
        let hits=self.rows("WITH matches AS (
            SELECT 'l2' layer,entry_id id,seq,title,substr(content,1,320) snippet,kind,NULL category,NULL scope_type,NULL scope_id,workspace,run_id,task_id,worker,created_at FROM memory_entries
            WHERE ?2!='l1' AND (?3 IS NULL OR worker=?3) AND (?4 IS NULL OR kind IN (SELECT value FROM json_each(?4))) AND (?5 IS NULL OR workspace=?5)
            AND (instr(lower(title),lower(?1)) OR instr(lower(content),lower(?1)))
            UNION ALL
            SELECT 'l1',note_id,seq,title,substr(body,1,320),NULL,category,scope_type,scope_id,NULL,run_id,task_id,NULL,created_at FROM memory_notes
            WHERE ?2!='l2' AND status=?6 AND (?7 IS NULL OR category IN (SELECT value FROM json_each(?7))) AND (?5 IS NULL OR (scope_type='workspace' AND scope_id=?5))
            AND (instr(lower(title),lower(?1)) OR instr(lower(body),lower(?1)) OR instr(lower(tags_json),lower(?1))))
            SELECT *,0 score,'like' match_source,count(*) OVER() total FROM matches WHERE (?8 IS NULL OR run_id=?8) AND (?9 IS NULL OR task_id=?9) AND (?10 IS NULL OR created_at>=?10) ORDER BY created_at DESC,seq DESC LIMIT ?11",
            params![query,p["layer"].as_str().unwrap_or("all"),p["worker"].as_str(),p.get("kinds"),p["workspace"].as_str(),p["status"].as_str().unwrap_or("active"),p.get("categories"),p["runId"].as_str(),p["taskId"].as_str(),p["since"].as_str(),limit])?;
        Ok(
            json!({"query":query,"hits":hits,"totalMatched":hits.first().map_or(0,|v|v["total"].as_i64().unwrap_or(0)),"engine":"like"}),
        )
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
