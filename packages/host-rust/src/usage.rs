use super::*;
use rusqlite::params;

fn aggregate(rows: &[&Value]) -> Value {
    let count = |status: &str| rows.iter().filter(|r| r["status"] == status).count();
    let mut metrics = json!({
        "executions":rows.len(),"succeeded":count("SUCCEEDED"),"failed":count("FAILED"),"cancelled":count("CANCELLED"),
        "activeMs":rows.iter().filter_map(|r|r["durationMs"].as_u64()).sum::<u64>()
    });
    let mut tokens = 0;
    let mut caches = 0;
    let mut read_sum = 0;
    let mut denominator = 0;
    let mut total = None;
    let mut uncached = None;
    let mut costs = [(0, 0.0); 3];
    let (mut scores, mut quality) = (0, 0.);
    for name in [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheCreationTokens",
        "reasoningTokens",
    ] {
        let mut values = rows
            .iter()
            .filter_map(|r| r["usage"][name].as_u64())
            .peekable();
        metrics[name] = if values.peek().is_some() {
            json!(values.sum::<u64>())
        } else {
            Value::Null
        };
    }
    for r in rows {
        let u = &r["usage"];
        let input = u["inputTokens"].as_u64();
        let read = u["cacheReadTokens"].as_u64();
        let write = u["cacheCreationTokens"].as_u64();
        if input.is_some() || !u["outputTokens"].is_null() {
            tokens += 1
        }
        if read.is_some() || write.is_some() || !u["cacheTokens"].is_null() {
            caches += 1
        }
        let semantics =
            u["inputSemantics"]
                .as_str()
                .unwrap_or(if u["source"] == "token_optimizer" {
                    "unknown"
                } else if matches!(r["worker"].as_str(), Some("codex" | "grok")) {
                    "inclusive_of_cache_read"
                } else {
                    "exclusive_of_cache"
                });
        let (normalized, new_input) = match (input, semantics) {
            (Some(n), "inclusive_of_cache_read") => (
                Some(n + write.unwrap_or(0)),
                Some(n.saturating_sub(read.unwrap_or(0))),
            ),
            (Some(n), "exclusive_of_cache") => {
                (Some(n + write.unwrap_or(0) + read.unwrap_or(0)), Some(n))
            }
            _ => (
                u["normalizedTotalInputTokens"].as_u64(),
                u["uncachedInputTokens"].as_u64(),
            ),
        };
        if let Some(n) = normalized {
            *total.get_or_insert(0u64) += n;
            if n > 0
                && let Some(read) = read
            {
                read_sum += read;
                denominator += n
            }
        }
        if let Some(n) = new_input {
            *uncached.get_or_insert(0u64) += n
        }
        if let Some(cost) = u["costUsd"].as_f64() {
            let estimated = u["costEstimated"] == true;
            let measured = u
                .get("measuredCostUsd")
                .map(Value::as_f64)
                .unwrap_or((!estimated).then_some(cost));
            let estimate = u
                .get("estimatedCostUsd")
                .map(Value::as_f64)
                .unwrap_or(estimated.then_some(cost));
            for ((count, sum), v) in costs.iter_mut().zip([Some(cost), measured, estimate]) {
                if let Some(n) = v {
                    *count += 1;
                    *sum += n
                }
            }
        }
        if let Some(n) = u["qualityScore"].as_f64() {
            scores += 1;
            quality += n
        }
    }
    for ((count, sum), (field, n)) in costs.into_iter().zip([
        ("costUsd", "withCost"),
        ("measuredCostUsd", "withMeasuredCost"),
        ("estimatedCostUsd", "withEstimatedCost"),
    ]) {
        metrics[field] = json!((count > 0).then(|| (sum * 1e8).round() / 1e8));
        metrics[n] = json!(count);
    }
    metrics["withTokens"] = json!(tokens);
    metrics["withCache"] = json!(caches);
    metrics["withQuality"] = json!(scores);
    metrics["avgQualityScore"] =
        json!((scores > 0).then(|| (quality * 100. / scores as f64).round() / 100.));
    metrics["normalizedTotalInputTokens"] = json!(total);
    metrics["uncachedInputTokens"] = json!(uncached);
    metrics["cacheHitRate"] =
        json!((denominator > 0).then(|| (read_sum as f64 / denominator as f64).min(1.)));
    metrics
}

impl Host {
    pub fn usage_summary(&self, p: &Value) -> Result<Value> {
        let since = p["sinceDays"].as_i64().map(|days| {
            (Utc::now() - chrono::TimeDelta::days(days))
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        });
        let rows=self.rows("SELECT e.dispatch_id,e.task_id,t.run_id,e.worker,e.role,e.transport,e.status,e.started_at,e.ended_at,e.usage_json,s.native_session_id,s.target_json,
            coalesce(json_extract(e.usage_json,'$.model'),nullif(trim(json_extract(f.payload_json,'$.model')),'')) model,
            coalesce(f.duration_ms,cast(max(0,round((julianday(e.ended_at)-julianday(e.started_at))*86400000)) as integer)) duration_ms
            FROM executions e JOIN tasks t ON e.task_id=t.task_id LEFT JOIN sessions s ON e.session_id=s.session_id
            LEFT JOIN events f ON f.seq=(SELECT seq FROM events WHERE event_type='worker.finished' AND dispatch_id=e.dispatch_id ORDER BY seq DESC LIMIT 1)
            WHERE (?1 IS NULL OR e.worker=?1) AND (?2 IS NULL OR t.run_id=?2) AND (?3 IS NULL OR e.task_id=?3) AND (?4 IS NULL OR e.started_at>=?4)
            ORDER BY e.started_at DESC LIMIT ?5",params![p["worker"].as_str(),p["runId"].as_str(),p["taskId"].as_str(),since,p["limit"].as_i64().unwrap_or(200)])?;
        let mut workers = vec![];
        for name in ["agy", "codex", "claude", "grok"] {
            let selected = rows
                .iter()
                .filter(|r| r["worker"] == name)
                .collect::<Vec<_>>();
            let mut metrics = aggregate(&selected);
            metrics["worker"] = json!(name);
            for key in ["runtime", "dashboardPort"] {
                metrics[key] = CONTRACT["telemetry"][name][key].clone()
            }
            let mut models = vec![];
            for model in selected.iter().filter_map(|r| r["model"].as_str()) {
                if !models.contains(&model) {
                    models.push(model)
                }
            }
            metrics["models"] = json!(models);
            metrics["latestGrade"] = json!(
                selected
                    .iter()
                    .find_map(|r| r["usage"]["qualityGrade"].as_str())
            );
            workers.push(metrics);
        }
        Ok(
            json!({"generatedAt":now(),"totals":aggregate(&rows.iter().collect::<Vec<_>>()),"byWorker":workers,"recentExecutions":&rows[..rows.len().min(50)],"backfilledCount":0,
            "engine":{"enabled":false,"available":false,"repoDir":null,"pythonPath":null,"reason":"Native Host uses recorded execution usage only"}}),
        )
    }
}
