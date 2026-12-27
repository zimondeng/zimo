use regex::Regex;
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex};

static PATTERNS: Mutex<Option<HashMap<String, Regex>>> = Mutex::new(None);

fn matches_pattern(pattern: &str, text: &str) -> bool {
    let mut guard = PATTERNS.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    if let Some(re) = cache.get(pattern) {
        return re.is_match(text);
    }
    let Ok(re) = Regex::new(pattern) else {
        return false;
    };
    let matched = re.is_match(text);
    cache.insert(pattern.to_owned(), re);
    matched
}

fn is_valid_uri(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once(':') else {
        return false;
    };
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return false;
    }
    !rest.is_empty()
        && value
            .bytes()
            .all(|b| b > 0x20 && b != 0x7f)
}

fn matches_type(kind: &str, value: &Value) -> bool {
    match kind {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "number" => value.is_number(),
        "integer" => {
            value.is_i64()
                || value.is_u64()
                || value
                    .as_f64()
                    .is_some_and(|n| n.is_finite() && n.fract() == 0.0)
        }
        _ => false,
    }
}

pub fn validate(schema: &Value, value: &Value) -> bool {
    if let Some(b) = schema.as_bool() {
        return b;
    }
    let Some(obj) = schema.as_object() else {
        return false;
    };
    for (key, rule) in obj {
        match key.as_str() {
            "$schema" | "default" => (),
            "type" => {
                let ok = match rule {
                    Value::String(s) => matches_type(s, value),
                    Value::Array(list) => list
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|s| matches_type(s, value)),
                    _ => false,
                };
                if !ok {
                    return false;
                }
            }
            "const" => {
                if value != rule {
                    return false;
                }
            }
            "enum" => {
                if !rule.as_array().is_some_and(|arr| arr.contains(value)) {
                    return false;
                }
            }
            "anyOf" => {
                if !rule
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|sub| validate(sub, value)))
                {
                    return false;
                }
            }
            "minLength" => {
                if let Some(s) = value.as_str()
                    && let Some(min) = rule.as_u64()
                    && (s.chars().count() as u64) < min
                {
                    return false;
                }
            }
            "maxLength" => {
                if let Some(s) = value.as_str()
                    && let Some(max) = rule.as_u64()
                    && (s.chars().count() as u64) > max
                {
                    return false;
                }
            }
            "pattern" => {
                if let Some(s) = value.as_str()
                    && (!rule
                        .as_str()
                        .is_some_and(|pat| matches_pattern(pat, s)))
                {
                    return false;
                }
            }
            "format" => {
                if let Some(s) = value.as_str() {
                    let ok = match rule.as_str() {
                        Some("date-time") => chrono::DateTime::parse_from_rfc3339(s).is_ok(),
                        Some("uri") => is_valid_uri(s),
                        _ => false,
                    };
                    if !ok {
                        return false;
                    }
                }
            }
            "minimum" => {
                if let Some(n) = value.as_f64()
                    && let Some(min) = rule.as_f64()
                    && n < min
                {
                    return false;
                }
            }
            "maximum" => {
                if let Some(n) = value.as_f64()
                    && let Some(max) = rule.as_f64()
                    && n > max
                {
                    return false;
                }
            }
            "exclusiveMinimum" => {
                if let Some(n) = value.as_f64()
                    && let Some(min) = rule.as_f64()
                    && n <= min
                {
                    return false;
                }
            }
            "items" => {
                if let Some(arr) = value.as_array()
                    && !arr.iter().all(|item| validate(rule, item))
                {
                    return false;
                }
            }
            "minItems" => {
                if let Some(arr) = value.as_array()
                    && let Some(min) = rule.as_u64()
                    && (arr.len() as u64) < min
                {
                    return false;
                }
            }
            "maxItems" => {
                if let Some(arr) = value.as_array()
                    && let Some(max) = rule.as_u64()
                    && (arr.len() as u64) > max
                {
                    return false;
                }
            }
            "required" => {
                if let Some(map) = value.as_object()
                    && !rule.as_array().is_some_and(|keys| {
                        keys.iter()
                            .filter_map(Value::as_str)
                            .all(|k| map.contains_key(k))
                    })
                {
                    return false;
                }
            }
            "properties" => {
                if let Some(map) = value.as_object()
                    && let Some(props) = rule.as_object()
                {
                    for (prop, sub) in props {
                        if let Some(val) = map.get(prop)
                            && !validate(sub, val)
                        {
                            return false;
                        }
                    }
                }
            }
            "propertyNames" => {
                if let Some(map) = value.as_object()
                    && !map.keys().all(|k| validate(rule, &Value::String(k.clone())))
                {
                    return false;
                }
            }
            "additionalProperties" => {
                if let Some(map) = value.as_object() {
                    let props = obj.get("properties").and_then(Value::as_object);
                    for (k, v) in map {
                        if props.is_some_and(|p| p.contains_key(k)) {
                            continue;
                        }
                        if !validate(rule, v) {
                            return false;
                        }
                    }
                }
            }
            // Fail closed if contract.json ever introduces an unsupported keyword.
            _ => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CONTRACT;

    fn check_keywords(schema: &Value, path: &str) {
        if schema.is_boolean() {
            return;
        }
        let obj = schema.as_object().unwrap_or_else(|| panic!("non-object schema at {path}"));
        for (k, v) in obj {
            match k.as_str() {
                "$schema" | "default" | "type" | "const" | "enum" | "minLength" | "maxLength"
                | "pattern" | "minimum" | "maximum" | "exclusiveMinimum" | "minItems"
                | "maxItems" | "required" => (),
                "format" => assert!(
                    matches!(v.as_str(), Some("date-time" | "uri")),
                    "unsupported format {v} at {path}"
                ),
                "anyOf" => {
                    for (i, sub) in v.as_array().unwrap().iter().enumerate() {
                        check_keywords(sub, &format!("{path}.anyOf[{i}]"));
                    }
                }
                "items" | "propertyNames" | "additionalProperties" => {
                    check_keywords(v, &format!("{path}.{k}"));
                }
                "properties" => {
                    for (prop, sub) in v.as_object().unwrap() {
                        check_keywords(sub, &format!("{path}.properties.{prop}"));
                    }
                }
                other => panic!("unsupported JSON Schema keyword '{other}' at {path}"),
            }
        }
    }

    #[test]
    fn supports_all_contract_keywords() {
        check_keywords(&CONTRACT["config"], "config");
        for (method, schema) in CONTRACT["params"].as_object().unwrap() {
            check_keywords(schema, method);
        }
    }

    #[test]
    fn validates_formats_numbers_and_objects() {
        assert!(validate(
            &serde_json::json!({"type":"string","format":"uri"}),
            &serde_json::json!("http://127.0.0.1:8080/v1")
        ));
        assert!(!validate(
            &serde_json::json!({"type":"string","format":"uri"}),
            &serde_json::json!("not a uri")
        ));
        assert!(validate(
            &serde_json::json!({"type":"string","format":"date-time"}),
            &serde_json::json!("2026-12-27T12:00:00Z")
        ));
        assert!(!validate(
            &serde_json::json!({"type":"string","format":"date-time"}),
            &serde_json::json!("2026-13-99")
        ));
        assert!(!validate(
            &serde_json::json!({"type":"integer","exclusiveMinimum":0}),
            &serde_json::json!(0)
        ));
        assert!(!validate(
            &serde_json::json!({"type":"integer"}),
            &serde_json::json!(1.5)
        ));
        assert!(validate(
            &serde_json::json!({"type":"object","required":["a"],"properties":{"a":{"type":"integer"}},"additionalProperties":false}),
            &serde_json::json!({"a":1})
        ));
        assert!(!validate(
            &serde_json::json!({"type":"object","properties":{"a":{"type":"integer"}},"additionalProperties":false}),
            &serde_json::json!({"a":1,"b":2})
        ));
        assert!(!validate(
            &serde_json::json!({"unknownKeyword":true}),
            &serde_json::json!(1)
        ));
    }
}
