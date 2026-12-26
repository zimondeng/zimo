use super::*;
use rusqlite::params;
use sha2::{Digest, Sha256};

fn scope(p: &Value) -> Result<(&str, &str)> {
    let kind = p["scopeType"].as_str().unwrap_or("global");
    if kind == "global" {
        return Ok((kind, ""));
    }
    let key = text(p, "scopeId")?.trim();
    if key.is_empty() {
        return Err(invalid("Missing scopeId"));
    }
    Ok((kind, key))
}

fn clean(mut val: Value) -> Value {
    storage::redact(&mut val, 0);
    val
}

impl Host {
    pub fn upsert_note(&self, p: &Value) -> Result<Value> {
        let tx = self.begin()?;
        let (kind, key) = scope(p)?;
        let slug = text(p, "slug")?;
        let old = self.one(
            "SELECT note_id FROM memory_notes WHERE scope_type=? AND scope_id=? AND slug=?",
            params![kind, key, slug],
        )?;
        if !old.is_null() && p.get("noteId").is_some_and(|note| note != &old["noteId"]) {
            return Err(invalid("Slug already assigned"));
        }
        let note = p["noteId"]
            .as_str()
            .or(old["noteId"].as_str())
            .map(String::from)
            .unwrap_or_else(|| id("note"));
        if let Some(other) = p["supersededBy"].as_str() {
            if other == note
                || self
                    .one("SELECT 1 FROM memory_notes WHERE note_id=?", [other])?
                    .is_null()
            {
                return Err(invalid("Invalid replacement note"));
            }
        } else if p["status"] == "superseded" {
            return Err(invalid("Missing supersededBy"));
        }
        let mut sources = p["sourceEntryIds"].clone();
        if sources.as_array().is_none_or(Vec::is_empty) {
            let manual = &p["manualSource"];
            let mut ctx = json!({"taskId":p["taskId"],"runId":p["runId"],"workspace":(kind=="workspace").then_some(key)});
            for field in ["taskId", "runId", "workspace"] {
                if let Some(value) = manual.get(field) {
                    ctx[field] = value.clone()
                }
            }
            let source = id("manual");
            self.remember(
                &ctx,
                "manual.note",
                &source,
                text(manual, "title")?,
                text(manual, "content")?,
                json!({}),
            )?;
            sources = json!([self.one(
                "SELECT entry_id FROM memory_entries WHERE idempotency_key=?",
                [format!("l2:manual.note:{source}")]
            )?["entryId"]]);
        }
        if !self.one("SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT entry_id FROM memory_entries) LIMIT 1",[&sources])?.is_null(){return Err(invalid("Unknown source entry"))}
        let at = now();
        let row=self.one("INSERT INTO memory_notes(note_id,slug,scope_type,scope_id,category,title,body,tags_json,source_entry_ids_json,run_id,task_id,status,superseded_by,confidence,created_by,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(note_id) DO UPDATE SET slug=excluded.slug,scope_type=excluded.scope_type,scope_id=excluded.scope_id,category=excluded.category,title=excluded.title,body=excluded.body,tags_json=excluded.tags_json,source_entry_ids_json=excluded.source_entry_ids_json,run_id=excluded.run_id,task_id=excluded.task_id,status=excluded.status,superseded_by=excluded.superseded_by,confidence=excluded.confidence,version=version+1,updated_at=excluded.updated_at RETURNING *",
            params![note,slug,kind,key,text(p,"category")?,clean(p["title"].clone()).as_str(),clean(p["body"].clone()).as_str(),clean(p.get("tags").cloned().unwrap_or(json!([]))),sources,p["runId"].as_str(),p["taskId"].as_str(),p["status"].as_str().unwrap_or("active"),p["supersededBy"].as_str(),p["confidence"].as_f64(),p["createdBy"].as_str().unwrap_or("cli-user"),at,at])?;
        tx.commit()?;
        Ok(json!({"created":row["version"]==1,"note":row}))
    }

    pub fn profile(&self, p: &Value) -> Result<Value> {
        let action = text(p, "action")?;
        let scope = p["scope"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("global");
        let key = if action == "list" {
            p["key"].as_str()
        } else {
            Some(text(p, "key")?)
        };
        let mut result = json!({"action":action,"profiles":[],"profile":null,"deleted":false});
        let at = now();
        match action {
            "delete" => {
                result["deleted"] = json!(
                    self.db.execute(
                        "DELETE FROM memory_profiles WHERE scope=? AND key=?",
                        params![scope, key]
                    )? == 1
                )
            }
            "set" => {
                let value = p.get("value").ok_or_else(|| invalid("Missing value"))?;
                let expires = p["expiresAt"]
                    .as_str()
                    .map(|s| {
                        chrono::DateTime::parse_from_rfc3339(s)
                            .map(|t| {
                                t.with_timezone(&Utc)
                                    .to_rfc3339_opts(SecondsFormat::Millis, true)
                            })
                            .map_err(|_| invalid("Invalid expiry"))
                    })
                    .transpose()?;
                result["profile"]=self.one("INSERT INTO memory_profiles(scope,key,value,source_entry_ids_json,expires_at,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value,source_entry_ids_json=excluded.source_entry_ids_json,expires_at=excluded.expires_at,updated_by=excluded.updated_by,updated_at=excluded.updated_at RETURNING *",
                    params![scope,key,clean(value.clone()).as_str(),p.get("sourceEntryIds").unwrap_or(&json!([])),expires,p["updatedBy"].as_str().unwrap_or("cli-user"),at,at])?;
            }
            _ => {
                let profiles=self.rows("SELECT * FROM memory_profiles WHERE scope=?1 AND (?2 IS NULL OR key=?2) AND (?3 OR expires_at IS NULL OR expires_at>?4) ORDER BY key",params![scope,key,p["includeExpired"]==true,at])?;
                if action == "list" {
                    result["profiles"] = json!(profiles)
                } else {
                    result["profile"] = profiles.into_iter().next().unwrap_or_default()
                }
            }
        }
        Ok(result)
    }

    pub fn brief(&self, p: &Value) -> Result<Value> {
        let (kind, key) = scope(p)?;
        let scope_key = if kind == "global" {
            "global".into()
        } else {
            format!("{kind}:{key}")
        };
        let global = p["includeGlobalRules"] != false;
        let recent = p["includeRecentEntries"] != false;
        let limit = p["maxChars"].as_u64().unwrap_or(4000) as usize;
        let profiles=self.rows("SELECT scope,key,value FROM memory_profiles WHERE (scope=? OR (? AND scope='global')) AND (expires_at IS NULL OR expires_at>?) ORDER BY scope,key",params![scope_key,global,now()])?;
        let notes=self.rows("SELECT note_id,title,body,category,version,scope_type,source_entry_ids_json FROM memory_notes WHERE status='active'
            AND ((scope_type=? AND scope_id=?) OR (? AND scope_type='global'))
            AND (category IN ('rule','decision','pitfall') OR (? AND category='open_question'))
            AND EXISTS(SELECT 1 FROM json_each(source_entry_ids_json) JOIN memory_entries ON entry_id=value)
            ORDER BY category IN ('rule','decision') DESC,scope_type!='global' DESC,version DESC,updated_at DESC,seq DESC",params![kind,key,global,recent])?;
        let entries = if recent {
            let filter = match kind {
                "workspace" => "workspace=?",
                "run" => "run_id=?",
                "task" => "task_id=?",
                _ => "?=''",
            };
            self.rows(&format!("SELECT entry_id,kind,title,substr(content,1,500) content FROM memory_entries WHERE kind IN ('plan.frozen','approval.decided','execution.result','event.error') AND {filter} ORDER BY seq DESC LIMIT 10"),[key])?
        } else {
            vec![]
        };
        let watermark = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!([
                limit, global, profiles, notes, entries
            ]))?)
        );
        if p["forceRefresh"] != true {
            let cached = self.one(
                "SELECT * FROM memory_brief_cache WHERE scope_key=? AND source_watermark=?",
                params![scope_key, watermark],
            )?;
            if !cached.is_null() {
                let mut result = cached["stats"].clone();
                for k in ["scopeKey", "contentMd", "updatedAt"] {
                    result[k] = cached[k].clone()
                }
                result["cacheHit"] = json!(true);
                result["watermark"] = json!(watermark);
                return Ok(result);
            }
        }
        let mut sections = vec![];
        let mut add = |heading: &str, lines: Vec<String>| {
            if !lines.is_empty() {
                sections.push(format!("## {heading}\n{}", lines.join("\n")))
            }
        };
        add(
            "Profiles",
            profiles
                .iter()
                .map(|r| {
                    format!(
                        "- {}: {}",
                        r["key"].as_str().unwrap(),
                        r["value"].as_str().unwrap()
                    )
                })
                .collect(),
        );
        for (heading, main) in [
            ("Rules and decisions", true),
            ("Pitfalls and open questions", false),
        ] {
            add(
                heading,
                notes
                    .iter()
                    .filter(|n| matches!(n["category"].as_str(), Some("rule" | "decision")) == main)
                    .map(|n| {
                        format!(
                            "- [{}] {}: {}",
                            n["noteId"].as_str().unwrap(),
                            n["title"].as_str().unwrap(),
                            n["body"].as_str().unwrap()
                        )
                    })
                    .collect(),
            );
        }
        add(
            "Recent entries",
            entries
                .iter()
                .map(|r| {
                    format!(
                        "- [{}] {}: {}",
                        r["entryId"].as_str().unwrap(),
                        r["title"].as_str().unwrap(),
                        r["content"].as_str().unwrap()
                    )
                })
                .collect(),
        );
        let mut content = sections.join("\n\n");
        let truncated = content.encode_utf16().count() > limit;
        if truncated {
            content = format!("{}…", super::memory::clip(&content, limit - 1).trim_end())
        }
        let mut result = json!({"profileCount":profiles.len(),"noteCount":notes.len(),"entryCount":entries.len(),"truncated":truncated});
        let at = now();
        self.db.execute("INSERT OR REPLACE INTO memory_brief_cache(scope_key,content_md,stats_json,source_watermark,updated_at) VALUES(?,?,?,?,?)",params![scope_key,content,result,watermark,at])?;
        result["scopeKey"] = json!(scope_key);
        result["watermark"] = json!(watermark);
        result["cacheHit"] = json!(false);
        result["contentMd"] = json!(content);
        result["updatedAt"] = json!(at);
        Ok(result)
    }
}
