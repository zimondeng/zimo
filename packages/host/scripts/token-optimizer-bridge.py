#!/usr/bin/env python3
"""Read-only bridge between Zimo Host and an external alexgreensh/token-optimizer checkout.

This script is original Zimo glue code. It contains NO code copied from
token-optimizer (PolyForm Noncommercial 1.0.0); it dynamically imports the
user's external checkout at runtime via --repo and performs strictly read-only
inspection of local worker session stores.
"""

from __future__ import annotations

import argparse
import inspect
import json
import math
import os
import sys
from pathlib import Path
from typing import Any, Optional

VALID_GRADES = frozenset({"S", "A", "B", "C", "D", "F"})
USD_TICKS_PER_USD = 10_000_000_000
UNPRICED_COST_SOURCES = frozenset({
    "",
    "unknown",
    "unavailable",
    "antigravity_no_cost_data",
    "grok_no_cost_data",
    "codex_no_cost_data",
    "claude_no_cost_data",
    "no_cost_data",
})


def _resolve_scripts_dir(repo_dir: Path) -> Optional[Path]:
    for candidate in (
        repo_dir / "skills" / "token-optimizer" / "scripts",
        repo_dir / "scripts",
    ):
        if (candidate / "measure.py").is_file():
            return candidate.resolve()
    return None


def _as_int(value: Any) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return int(value)
    return None


def _as_float(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
        return float(value)
    return None


def _normalize_grade(value: Any) -> Optional[str]:
    if isinstance(value, str):
        g = value.strip().upper()
        if g in VALID_GRADES:
            return g
    return None


def _normalize_quality(quality_obj: Any) -> tuple[Optional[float], Optional[str]]:
    if not isinstance(quality_obj, dict):
        return (None, None)
    score = _as_float(quality_obj.get("score"))
    grade = _normalize_grade(quality_obj.get("grade"))
    if score is not None and 0.0 <= score <= 100.0 and grade is not None:
        return (round(score, 2), grade)
    eff = _as_float(quality_obj.get("session_efficiency"))
    eff_grade = _normalize_grade(quality_obj.get("session_efficiency_grade"))
    if eff is not None and 0.0 <= eff <= 100.0 and eff_grade is not None:
        return (round(eff, 2), eff_grade)
    return (None, None)


def _model_candidates(model: str) -> list[str]:
    trimmed = model.strip()
    if not trimmed:
        return []
    candidates = [trimmed]
    if "/" in trimmed:
        tail = trimmed.split("/", 1)[1].strip()
        if tail and tail not in candidates:
            candidates.append(tail)
    if "@" in trimmed:
        no_ctx = trimmed.split("@", 1)[0].strip()
        if no_ctx and no_ctx not in candidates:
            candidates.append(no_ctx)
        if "/" in no_ctx:
            tail_no_ctx = no_ctx.split("/", 1)[1].strip()
            if tail_no_ctx and tail_no_ctx not in candidates:
                candidates.append(tail_no_ctx)
    return candidates


def _call_model_cost(
    measure: Any,
    model_id: str,
    fresh_input: int,
    output: int,
    cache_read: int = 0,
    cache_write: int = 0,
) -> Optional[float]:
    try:
        sig = inspect.signature(measure._get_model_cost)
        kwargs: dict[str, Any] = {}
        if "cache_read" in sig.parameters:
            kwargs["cache_read"] = cache_read
        if "cache_write" in sig.parameters:
            kwargs["cache_write"] = cache_write
        elif "cache_create" in sig.parameters:
            kwargs["cache_create"] = cache_write
        val = measure._get_model_cost(model_id, fresh_input, output, **kwargs)
        cost = _as_float(val)
        if cost is not None and cost > 0:
            return cost
    except Exception:
        return None
    return None


def _price_breakdown(
    measure: Any,
    breakdown: dict[str, Any],
    fallback_model: Optional[str] = None,
) -> tuple[Optional[float], bool, bool]:
    """Returns (cost_usd_or_none, any_priced, all_priced)."""
    if not isinstance(breakdown, dict) or not breakdown:
        return (None, False, False)

    total = 0.0
    any_priced = False
    all_priced = True

    for raw_model, parts in breakdown.items():
        if not isinstance(parts, dict):
            continue
        matched_model: Optional[str] = None
        for cand in _model_candidates(str(raw_model)):
            try:
                if measure._is_priced_model(cand):
                    matched_model = cand
                    break
            except Exception:
                continue
        if matched_model is None and fallback_model:
            for cand in _model_candidates(fallback_model):
                try:
                    if measure._is_priced_model(cand):
                        matched_model = cand
                        break
                except Exception:
                    continue
        if matched_model is None:
            all_priced = False
            continue

        any_priced = True
        requests = parts.get("requests")
        if isinstance(requests, list) and requests:
            for req in requests:
                if not isinstance(req, dict):
                    continue
                c = _call_model_cost(
                    measure,
                    matched_model,
                    _as_int(req.get("fresh_input")) or 0,
                    _as_int(req.get("output")) or 0,
                    cache_read=_as_int(req.get("cache_read")) or 0,
                    cache_write=_as_int(req.get("cache_create")) or 0,
                )
                if c is not None:
                    total += c
        else:
            c = _call_model_cost(
                measure,
                matched_model,
                _as_int(parts.get("fresh_input")) or 0,
                _as_int(parts.get("output")) or 0,
                cache_read=_as_int(parts.get("cache_read")) or 0,
                cache_write=_as_int(parts.get("cache_create")) or 0,
            )
            if c is not None:
                total += c

    if not any_priced or total <= 0:
        return (None, any_priced, all_priced)
    return (round(total, 8), any_priced, all_priced)


def _antigravity_home() -> Path:
    env_home = os.environ.get("TOKEN_OPTIMIZER_ANTIGRAVITY_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser()
    return Path.home() / ".gemini"


def _grok_home() -> Path:
    env_home = os.environ.get("GROK_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser()
    return Path.home() / ".grok"


def _claude_projects_dir() -> Path:
    cfg = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    if cfg:
        return Path(cfg).expanduser() / "projects"
    return Path.home() / ".claude" / "projects"


def _find_agy_db(session_id: str) -> tuple[Optional[str], Optional[Path]]:
    home = _antigravity_home()
    for surface in ("antigravity-cli", "antigravity", "antigravity-ide"):
        candidate = home / surface / "conversations" / f"{session_id}.db"
        if candidate.is_file():
            return (surface, candidate)
    return (None, None)


def _find_grok_session_dir(session_id: str) -> Optional[Path]:
    sessions_root = _grok_home() / "sessions"
    if not sessions_root.is_dir():
        return None
    try:
        for cwd_dir in sessions_root.iterdir():
            if not cwd_dir.is_dir():
                continue
            candidate = cwd_dir / session_id
            if candidate.is_dir():
                return candidate
    except OSError:
        return None
    return None


def _find_claude_jsonl(session_id: str) -> Optional[Path]:
    root = _claude_projects_dir()
    if not root.is_dir():
        return None
    target_name = f"{session_id}.jsonl"
    try:
        for project_dir in root.iterdir():
            if not project_dir.is_dir():
                continue
            direct = project_dir / target_name
            if direct.is_file():
                return direct
        for hit in root.rglob(target_name):
            if hit.is_file():
                return hit
    except OSError:
        return None
    return None


def _extract_codex_rollout_extras(jsonl_path: Path) -> tuple[Optional[int], Optional[int]]:
    """Read-only scan for reasoning_output_tokens and last input_tokens in Codex rollout."""
    reasoning_tokens: Optional[int] = None
    last_input_tokens: Optional[int] = None
    try:
        with jsonl_path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if '"token_count"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                payload = rec.get("payload")
                if not isinstance(payload, dict) or payload.get("type") != "token_count":
                    continue
                info = payload.get("info")
                if not isinstance(info, dict):
                    continue
                total = info.get("total_token_usage")
                if isinstance(total, dict):
                    r = _as_int(total.get("reasoning_output_tokens"))
                    if r is not None:
                        reasoning_tokens = r
                last = info.get("last_token_usage")
                if isinstance(last, dict):
                    li = _as_int(last.get("input_tokens"))
                    if li is not None:
                        last_input_tokens = li
    except OSError:
        pass
    return (reasoning_tokens, last_input_tokens)


def _read_grok_usage_fallback(session_dir: Path) -> dict[str, Any]:
    """Read Grok 1.0.116 usage.json or _x.ai/session/update turn_completed lines."""
    out: dict[str, Any] = {}
    usage_path = session_dir / "usage.json"
    if usage_path.is_file():
        try:
            data = json.loads(usage_path.read_text(encoding="utf-8"))
            sess = data.get("session") if isinstance(data, dict) else None
            if isinstance(sess, dict):
                out["inputTokens"] = _as_int(sess.get("inputTokens"))
                out["outputTokens"] = _as_int(sess.get("outputTokens"))
                out["cacheReadTokens"] = _as_int(sess.get("cachedReadTokens"))
                out["cacheCreationTokens"] = _as_int(sess.get("cacheCreationTokens"))
                out["reasoningTokens"] = _as_int(sess.get("reasoningTokens"))
                model_id = sess.get("primaryModelId")
                if isinstance(model_id, str) and model_id.strip():
                    out["model"] = model_id.strip()
                incomplete = sess.get("usageIsIncomplete") is True or sess.get("costIsPartial") is True
                ticks = _as_int(sess.get("costUsdTicks"))
                if not incomplete and ticks is not None and ticks > 0:
                    out["costUsd"] = round(ticks / USD_TICKS_PER_USD, 8)
                    out["costSource"] = "grok_cost_usd_ticks"
                    out["costEstimated"] = False
                return out
        except (OSError, ValueError):
            pass

    updates_path = session_dir / "updates.jsonl"
    if updates_path.is_file():
        in_sum = 0
        out_sum = 0
        cr_sum = 0
        cc_sum = 0
        rs_sum = 0
        ticks_sum = 0
        saw_turn = False
        saw_incomplete = False
        last_model: Optional[str] = None
        try:
            with updates_path.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if "turn_completed" not in line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    params = rec.get("params")
                    upd = params.get("update") if isinstance(params, dict) else None
                    if not isinstance(upd, dict) or upd.get("sessionUpdate") != "turn_completed":
                        continue
                    usage = upd.get("usage")
                    if not isinstance(usage, dict):
                        continue
                    saw_turn = True
                    in_sum += _as_int(usage.get("inputTokens")) or 0
                    out_sum += _as_int(usage.get("outputTokens")) or 0
                    cr_sum += _as_int(usage.get("cachedReadTokens")) or 0
                    cc_sum += _as_int(usage.get("cacheCreationTokens")) or 0
                    rs_sum += _as_int(usage.get("reasoningTokens")) or 0
                    if usage.get("usageIsIncomplete") is True or usage.get("costIsPartial") is True:
                        saw_incomplete = True
                    else:
                        ticks_sum += _as_int(usage.get("costUsdTicks")) or 0
                    mu = usage.get("modelUsage")
                    if isinstance(mu, dict) and mu:
                        last_model = str(next(iter(mu.keys())))
        except OSError:
            pass
        if saw_turn:
            out["inputTokens"] = in_sum
            out["outputTokens"] = out_sum
            out["cacheReadTokens"] = cr_sum
            out["cacheCreationTokens"] = cc_sum
            out["reasoningTokens"] = rs_sum
            if last_model:
                out["model"] = last_model
            if not saw_incomplete and ticks_sum > 0:
                out["costUsd"] = round(ticks_sum / USD_TICKS_PER_USD, 8)
                out["costSource"] = "grok_cost_usd_ticks"
                out["costEstimated"] = False
    return out


def _read_grok_context_signals(session_dir: Path) -> tuple[Optional[int], Optional[float]]:
    sig_path = session_dir / "signals.json"
    if not sig_path.is_file():
        return (None, None)
    try:
        sig = json.loads(sig_path.read_text(encoding="utf-8"))
        if not isinstance(sig, dict):
            return (None, None)
        ctx_win = _as_int(sig.get("contextWindowTokens"))
        ctx_used = _as_int(sig.get("contextTokensUsed"))
        fill = (
            round(ctx_used / ctx_win * 100.0, 2)
            if ctx_win and ctx_win > 0 and ctx_used is not None
            else None
        )
        return (ctx_win, fill)
    except (OSError, ValueError):
        return (None, None)


def _inspect_agy(measure: Any, agy_state: Any, agy_session: Any, session_id: str, fallback_model: Optional[str]) -> dict[str, Any]:
    surface, db_path = _find_agy_db(session_id)
    if db_path is None or surface is None:
        return {"ok": False, "worker": "agy", "nativeSessionId": session_id, "reason": "session_not_found"}

    raw = agy_state.read_conversation(db_path, surface=surface)
    if not raw:
        return {"ok": False, "worker": "agy", "nativeSessionId": session_id, "reason": "conversation_unreadable"}

    norm = agy_session.normalize_session(raw)
    if not norm:
        return {"ok": False, "worker": "agy", "nativeSessionId": session_id, "reason": "normalize_failed"}

    measure._price_antigravity_session(norm)

    cost_source = str(norm.get("cost_source") or "antigravity_no_cost_data")
    cost_usd = _as_float(norm.get("cost_usd"))
    cost_estimated = "estimate" in cost_source or "partial" in cost_source

    if cost_source in UNPRICED_COST_SOURCES or cost_usd is None or cost_usd <= 0:
        cost_usd = None
        if fallback_model:
            priced, any_priced, all_priced = _price_breakdown(
                measure,
                norm.get("model_usage_breakdown") or {},
                fallback_model=fallback_model,
            )
            if any_priced and priced is not None:
                cost_usd = priced
                cost_source = (
                    "antigravity_list_price_estimate"
                    if all_priced
                    else "antigravity_list_price_partial"
                )
                cost_estimated = True

    if cost_source in UNPRICED_COST_SOURCES:
        cost_usd = None
        cost_estimated = False

    ctx_win = _as_int(raw.get("last_max_context")) or _as_int(norm.get("model_context_window"))
    last_fill = _as_int(raw.get("last_fill"))
    if not last_fill:
        gens = raw.get("generations")
        if isinstance(gens, list) and gens:
            est_values = [_as_int(g.get("estimated_tokens_used")) for g in gens if isinstance(g, dict)]
            est_positive = [v for v in est_values if v is not None and v > 0]
            if est_positive:
                last_fill = est_positive[-1]
    fill_pct = (
        round(last_fill / ctx_win * 100.0, 2)
        if ctx_win and ctx_win > 0 and last_fill is not None and last_fill > 0
        else None
    )

    q_score, q_grade = _normalize_quality(norm.get("quality"))
    model_out = (
        fallback_model
        or norm.get("model_id")
        or norm.get("model")
        or None
    )

    return {
        "ok": True,
        "worker": "agy",
        "nativeSessionId": session_id,
        "inputTokens": _as_int(norm.get("total_input_tokens")),
        "outputTokens": _as_int(norm.get("total_output_tokens")),
        "cacheReadTokens": _as_int(norm.get("total_cache_read")),
        "cacheCreationTokens": _as_int(norm.get("total_cache_create")),
        "reasoningTokens": _as_int(norm.get("thinking_tokens")),
        "costUsd": cost_usd,
        "costSource": cost_source,
        "costEstimated": cost_estimated,
        "model": str(model_out) if model_out else None,
        "contextFillPct": fill_pct,
        "contextWindowTokens": ctx_win if ctx_win and ctx_win > 0 else None,
        "qualityScore": q_score,
        "qualityGrade": q_grade,
    }


def _inspect_codex(measure: Any, codex_session: Any, session_id: str, fallback_model: Optional[str]) -> dict[str, Any]:
    jsonl_path = codex_session.find_session_jsonl_exact(session_id) or codex_session.find_session_jsonl_by_id(session_id)
    if jsonl_path is None:
        return {"ok": False, "worker": "codex", "nativeSessionId": session_id, "reason": "session_not_found"}

    parsed = codex_session.parse_session_jsonl(jsonl_path)
    if not parsed:
        return {"ok": False, "worker": "codex", "nativeSessionId": session_id, "reason": "parse_failed"}

    breakdown = parsed.get("model_usage_breakdown") or {}
    model_out = fallback_model
    if not model_out and isinstance(breakdown, dict) and breakdown:
        model_out = str(next(iter(breakdown.keys())))

    priced, any_priced, all_priced = _price_breakdown(measure, breakdown, fallback_model=fallback_model)
    if any_priced and priced is not None:
        cost_usd: Optional[float] = priced
        cost_source = "codex_list_price_estimate" if all_priced else "codex_list_price_partial"
        cost_estimated = True
    else:
        cost_usd = None
        cost_source = "codex_no_cost_data"
        cost_estimated = False

    reasoning_tokens, last_input_tokens = _extract_codex_rollout_extras(Path(jsonl_path))
    ctx_win = _as_int(parsed.get("model_context_window"))
    fill_pct = (
        round(last_input_tokens / ctx_win * 100.0, 2)
        if ctx_win and ctx_win > 0 and last_input_tokens is not None
        else None
    )

    q_score: Optional[float] = None
    q_grade: Optional[str] = None
    try:
        q_input = codex_session.parse_jsonl_for_quality(jsonl_path)
        if q_input:
            q_obj = measure.score_session_quality(q_input)
            q_score, q_grade = _normalize_quality(q_obj)
    except Exception:
        pass

    return {
        "ok": True,
        "worker": "codex",
        "nativeSessionId": session_id,
        "inputTokens": _as_int(parsed.get("total_input_tokens")),
        "outputTokens": _as_int(parsed.get("total_output_tokens")),
        "cacheReadTokens": _as_int(parsed.get("total_cache_read")),
        "cacheCreationTokens": _as_int(parsed.get("total_cache_create")),
        "reasoningTokens": reasoning_tokens,
        "costUsd": cost_usd,
        "costSource": cost_source,
        "costEstimated": cost_estimated,
        "model": str(model_out) if model_out else None,
        "contextFillPct": fill_pct,
        "contextWindowTokens": ctx_win if ctx_win and ctx_win > 0 else None,
        "qualityScore": q_score,
        "qualityGrade": q_grade,
    }


def _inspect_grok(grok_state: Any, grok_session: Any, session_id: str, fallback_model: Optional[str]) -> dict[str, Any]:
    session_dir = _find_grok_session_dir(session_id)
    if session_dir is None:
        return {"ok": False, "worker": "grok", "nativeSessionId": session_id, "reason": "session_not_found"}

    raw = grok_state.read_session(session_dir)
    norm = grok_session.normalize_session(raw) if raw else None

    input_tokens = _as_int(norm.get("total_input_tokens")) if norm else None
    output_tokens = _as_int(norm.get("total_output_tokens")) if norm else None
    cache_read = _as_int(norm.get("total_cache_read")) if norm else None
    cache_create = _as_int(norm.get("total_cache_create")) if norm else None
    reasoning_tokens: Optional[int] = None
    cost_source = str(norm.get("cost_source") or "grok_no_cost_data") if norm else "grok_no_cost_data"
    raw_cost = _as_float(norm.get("cost_usd")) if norm else None
    cost_usd: Optional[float] = (
        raw_cost if raw_cost is not None and raw_cost > 0 and cost_source not in UNPRICED_COST_SOURCES else None
    )
    cost_estimated = False
    model_out = (norm.get("model") if norm else None) or fallback_model

    if (
        not input_tokens
        or cost_usd is None
        or cost_source in UNPRICED_COST_SOURCES
        or reasoning_tokens is None
    ):
        fb = _read_grok_usage_fallback(session_dir)
        if fb:
            if not input_tokens and fb.get("inputTokens") is not None:
                input_tokens = fb["inputTokens"]
            if not output_tokens and fb.get("outputTokens") is not None:
                output_tokens = fb["outputTokens"]
            if (cache_read is None or cache_read == 0) and fb.get("cacheReadTokens") is not None:
                cache_read = fb["cacheReadTokens"]
            if (cache_create is None or cache_create == 0) and fb.get("cacheCreationTokens") is not None:
                cache_create = fb["cacheCreationTokens"]
            if fb.get("reasoningTokens") is not None:
                reasoning_tokens = fb["reasoningTokens"]
            if fb.get("model"):
                model_out = fb["model"]
            if cost_usd is None and fb.get("costUsd") is not None:
                cost_usd = fb["costUsd"]
                cost_source = str(fb.get("costSource") or "grok_cost_usd_ticks")
                cost_estimated = bool(fb.get("costEstimated", False))

    ctx_win, fill_pct = _read_grok_context_signals(session_dir)
    if ctx_win is None and norm:
        ctx_win = _as_int(norm.get("model_context_window"))

    q_score, q_grade = _normalize_quality(norm.get("quality") if norm else None)

    return {
        "ok": True,
        "worker": "grok",
        "nativeSessionId": session_id,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read,
        "cacheCreationTokens": cache_create,
        "reasoningTokens": reasoning_tokens,
        "costUsd": cost_usd,
        "costSource": cost_source,
        "costEstimated": cost_estimated,
        "model": str(model_out) if model_out else None,
        "contextFillPct": fill_pct,
        "contextWindowTokens": ctx_win if ctx_win and ctx_win > 0 else None,
        "qualityScore": q_score,
        "qualityGrade": q_grade,
    }


def _inspect_claude(measure: Any, session_id: str, fallback_model: Optional[str]) -> dict[str, Any]:
    jsonl_path = _find_claude_jsonl(session_id)
    if jsonl_path is None:
        return {"ok": False, "worker": "claude", "nativeSessionId": session_id, "reason": "session_not_found"}

    parsed = measure._parse_session_jsonl(str(jsonl_path))
    if not parsed:
        return {"ok": False, "worker": "claude", "nativeSessionId": session_id, "reason": "parse_failed"}

    breakdown = parsed.get("model_usage_breakdown") or {}
    model_out = fallback_model
    if not model_out and isinstance(breakdown, dict) and breakdown:
        model_out = str(next(iter(breakdown.keys())))

    priced, any_priced, all_priced = _price_breakdown(measure, breakdown, fallback_model=fallback_model)
    if any_priced and priced is not None:
        cost_usd: Optional[float] = priced
        cost_source = "claude_list_price_estimate" if all_priced else "claude_list_price_partial"
        cost_estimated = True
    else:
        cost_usd = None
        cost_source = "claude_no_cost_data"
        cost_estimated = False

    q_score: Optional[float] = None
    q_grade: Optional[str] = None
    try:
        q_obj = measure.score_session_quality(parsed)
        q_score, q_grade = _normalize_quality(q_obj)
    except Exception:
        pass

    ctx_win = _as_int(parsed.get("model_context_window"))

    return {
        "ok": True,
        "worker": "claude",
        "nativeSessionId": session_id,
        "inputTokens": _as_int(parsed.get("total_input_tokens")),
        "outputTokens": _as_int(parsed.get("total_output_tokens")),
        "cacheReadTokens": _as_int(parsed.get("total_cache_read")),
        "cacheCreationTokens": _as_int(parsed.get("total_cache_create")),
        "reasoningTokens": None,
        "costUsd": cost_usd,
        "costSource": cost_source,
        "costEstimated": cost_estimated,
        "model": str(model_out) if model_out else None,
        "contextFillPct": None,
        "contextWindowTokens": ctx_win if ctx_win and ctx_win > 0 else None,
        "qualityScore": q_score,
        "qualityGrade": q_grade,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Zimo read-only token-optimizer bridge")
    parser.add_argument("--repo", required=True, help="Path to external token-optimizer checkout")
    parser.add_argument("--action", required=True, choices=("probe", "inspect-batch"))
    args = parser.parse_args()

    repo_dir = Path(args.repo).expanduser().resolve()
    scripts_dir = _resolve_scripts_dir(repo_dir)
    if scripts_dir is None:
        print(json.dumps({
            "ok": False,
            "reason": f"measure.py not found under {repo_dir}",
        }))
        return 2

    sys.path.insert(0, str(scripts_dir))
    try:
        import antigravity_session  # noqa: PLC0415
        import antigravity_state  # noqa: PLC0415
        import codex_session  # noqa: PLC0415
        import grok_session  # noqa: PLC0415
        import grok_state  # noqa: PLC0415
        import measure  # noqa: PLC0415
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "reason": f"Failed to import token-optimizer modules: {exc}",
        }))
        return 3

    pricing_path = scripts_dir.parent / "pricing" / "prices.json"
    if args.action == "probe":
        print(json.dumps({
            "ok": True,
            "pythonVersion": sys.version.splitlines()[0],
            "repoDir": str(repo_dir),
            "scriptsDir": str(scripts_dir),
            "pricingPath": str(pricing_path) if pricing_path.is_file() else None,
            "workers": ["agy", "codex", "claude", "grok"],
        }))
        return 0

    raw_stdin = sys.stdin.read().strip()
    if not raw_stdin:
        print(json.dumps({"ok": True, "results": {}}))
        return 0

    try:
        items = json.loads(raw_stdin)
    except ValueError as exc:
        print(json.dumps({"ok": False, "reason": f"Invalid stdin JSON: {exc}"}))
        return 4

    if not isinstance(items, list):
        print(json.dumps({"ok": False, "reason": "Expected JSON array on stdin"}))
        return 4

    results: dict[str, dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        dispatch_id = str(item.get("dispatchId") or "").strip()
        worker = str(item.get("worker") or "").strip()
        session_id = str(item.get("nativeSessionId") or "").strip()
        fallback_model_raw = item.get("model")
        fallback_model = (
            fallback_model_raw.strip()
            if isinstance(fallback_model_raw, str) and fallback_model_raw.strip()
            else None
        )
        if not dispatch_id:
            continue
        if not session_id:
            results[dispatch_id] = {
                "ok": False,
                "worker": worker,
                "nativeSessionId": None,
                "reason": "missing_session_id",
            }
            continue
        try:
            if worker == "agy":
                results[dispatch_id] = _inspect_agy(measure, antigravity_state, antigravity_session, session_id, fallback_model)
            elif worker == "codex":
                results[dispatch_id] = _inspect_codex(measure, codex_session, session_id, fallback_model)
            elif worker == "grok":
                results[dispatch_id] = _inspect_grok(grok_state, grok_session, session_id, fallback_model)
            elif worker == "claude":
                results[dispatch_id] = _inspect_claude(measure, session_id, fallback_model)
            else:
                results[dispatch_id] = {
                    "ok": False,
                    "worker": worker,
                    "nativeSessionId": session_id,
                    "reason": f"unsupported_worker:{worker}",
                }
        except Exception as exc:
            results[dispatch_id] = {
                "ok": False,
                "worker": worker,
                "nativeSessionId": session_id,
                "reason": str(exc),
            }

    print(json.dumps({"ok": True, "results": results}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
