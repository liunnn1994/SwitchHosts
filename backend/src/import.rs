//! Interactive import: parse into memory, preview, then commit the exact draft.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
#[derive(Debug, thiserror::Error, Serialize)]
#[serde(tag = "kind", content = "detail", rename_all = "snake_case")]
pub enum ImportError {
    #[error("{0}")]
    Invalid(String),
}

fn invalid(code: &str) -> ImportError {
    ImportError::Invalid(code.into())
}

#[derive(Clone, Debug)]
pub struct Draft {
    pub root: Vec<Value>,
    pub contents: BTreeMap<String, String>,
}

#[derive(Clone, Copy, PartialEq)]
enum BackupVersion {
    V3,
    V4,
    V5,
}

const MAX_IMPORT_DEPTH: usize = 60;

fn children(node: &Value) -> &[Value] {
    node.get("children")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn id(node: &Value) -> &str {
    node["id"].as_str().unwrap()
}
fn kind(node: &Value) -> &str {
    node["type"].as_str().unwrap_or("local")
}
fn flatten<'a>(nodes: &'a [Value], out: &mut Vec<&'a Value>) {
    for node in nodes {
        out.push(node);
        flatten(children(node), out);
    }
}

/// Parse all supported backup versions without touching the data directory.
pub fn parse(bytes: &[u8]) -> Result<Draft, ImportError> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| invalid("parse_error"))?;
    let mut contents = BTreeMap::new();
    let (root, version) = if data["format"] == "switchhosts-backup" {
        if data.get("schemaVersion").is_some_and(|v| v != 1)
            || data["manifest"]
                .get("schemaVersion")
                .is_some_and(|v| v != 1)
        {
            return Err(invalid("new_version"));
        }
        let root = data["manifest"]["root"]
            .as_array()
            .ok_or_else(|| invalid("invalid_data"))?;
        validate_v5_shape(root)?;
        let map = data["entries"]
            .as_object()
            .ok_or_else(|| invalid("invalid_data"))?;
        for (key, value) in map {
            contents.insert(
                key.clone(),
                value
                    .as_str()
                    .ok_or_else(|| invalid("invalid_data"))?
                    .into(),
            );
        }
        (import_v5_root(root), BackupVersion::V5)
    } else {
        match data["version"][0].as_u64() {
            Some(3) => (
                data["list"]
                    .as_array()
                    .ok_or_else(|| invalid("invalid_v3_data"))?
                    .clone(),
                BackupVersion::V3,
            ),
            Some(4) => {
                let inner = data["data"]
                    .as_object()
                    .ok_or_else(|| invalid("invalid_data_key"))?;
                let tree = inner
                    .get("list")
                    .and_then(|v| v.get("tree"))
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid("invalid_data"))?
                    .clone();
                let collection = inner
                    .get("collection")
                    .map(|v| v.as_object().ok_or_else(|| invalid("invalid_data")))
                    .transpose()?;
                let hosts = collection
                    .and_then(|v| v.get("hosts"))
                    .map(|v| v.as_object().ok_or_else(|| invalid("invalid_data")))
                    .transpose()?;
                let rows = hosts
                    .and_then(|v| v.get("data"))
                    .map(|v| v.as_array().ok_or_else(|| invalid("invalid_data")))
                    .transpose()?;
                if rows.is_none() {
                    // Sparse records represent untouched empty configurations;
                    // a missing collection cannot establish that their content
                    // was exported at all. Do not turn a truncated backup into
                    // empty files, especially for replacement imports.
                    let mut nodes = Vec::new();
                    flatten(&tree, &mut nodes);
                    if nodes.iter().any(|node| {
                        ["local", "remote"].contains(&kind(node))
                            && node["id"] != "0"
                            && node["id"] != 0
                            && node["is_sys"] != true
                            && node["isSys"] != true
                    }) {
                        return Err(invalid("missing_content"));
                    }
                }
                if let Some(rows) = rows {
                    for entry in rows {
                        let key = string_id(&entry["id"])?;
                        let content = entry["content"]
                            .as_str()
                            .ok_or_else(|| invalid("invalid_data"))?;
                        if contents.insert(key, content.into()).is_some() {
                            return Err(invalid("duplicate_id"));
                        }
                    }
                }
                (tree, BackupVersion::V4)
            }
            Some(n) if n > 4 => return Err(invalid("new_version")),
            _ => return Err(invalid("invalid_data")),
        }
    };
    let mut seen = HashSet::new();
    let root = normalize(&root, version, &mut contents, &mut seen, 0)?;
    if root.is_empty() {
        return Err(invalid("empty_import"));
    }
    // Orphan content and the backup's trash/history never enter the import.
    let mut content_ids = Vec::new();
    crate::tree::collect_content_ids(&root, &mut content_ids);
    let content_ids: HashSet<_> = content_ids.into_iter().collect();
    contents.retain(|key, _| content_ids.contains(key));
    let draft = Draft { root, contents };
    validate_references(&draft)?;
    Ok(draft)
}

// Check fields that the tolerant storage translator would otherwise discard.
// A damaged folder must not silently become an empty folder on import.
fn validate_v5_shape(nodes: &[Value]) -> Result<(), ImportError> {
    for node in nodes {
        if !node.is_object() || node.get("type").is_some_and(|v| !v.is_string()) {
            return Err(invalid("invalid_data"));
        }
        if let Some(nested) = node.get("children") {
            let nested = nested.as_array().ok_or_else(|| invalid("invalid_data"))?;
            if kind(node) != "folder" && !nested.is_empty() {
                return Err(invalid("invalid_data"));
            }
            validate_v5_shape(nested)?;
        }
        for key in ["group", "folder", "extras"] {
            if node.get(key).is_some_and(|v| !v.is_object()) {
                return Err(invalid("invalid_data"));
            }
        }
        if node
            .get("source")
            .is_some_and(|v| !v.is_object() && !v.is_string())
        {
            return Err(invalid("invalid_data"));
        }
    }
    Ok(())
}

// Backups exported by this app contain renderer-shaped nodes; on-disk v5
// nodes are accepted too. Translate their modeled fields without discarding
// top-level extension fields or the exported folder collapse state.
fn import_v5_root(nodes: &[Value]) -> Vec<Value> {
    nodes
        .iter()
        .map(|raw| {
            let fields: serde_json::Map<String, Value> = raw
                .as_object()
                .unwrap()
                .iter()
                .filter(|(key, _)| key.as_str() != "children")
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            let mut node = crate::tree_format::v5_root_to_legacy(&[json!(fields)], &[]).remove(0);
            let out = node.as_object_mut().unwrap();
            for (key, value) in fields {
                if ![
                    "source",
                    "group",
                    "folder",
                    "extras",
                    "isSys",
                    "contentFile",
                ]
                .contains(&key.as_str())
                {
                    out.entry(key).or_insert(value);
                }
            }
            if let Some(nested) = raw.get("children").and_then(Value::as_array) {
                out.insert("children".into(), json!(import_v5_root(nested)));
            }
            node
        })
        .collect()
}

fn string_id(value: &Value) -> Result<String, ImportError> {
    match value {
        Value::String(s) if !s.is_empty() => Ok(s.clone()),
        Value::Number(n) => Ok(n.to_string()),
        _ => Err(invalid("invalid_data")),
    }
}

fn normalize(
    nodes: &[Value],
    version: BackupVersion,
    contents: &mut BTreeMap<String, String>,
    seen: &mut HashSet<String>,
    depth: usize,
) -> Result<Vec<Value>, ImportError> {
    if depth > MAX_IMPORT_DEPTH {
        return Err(invalid("invalid_data"));
    }
    let mut result = Vec::new();
    for raw in nodes {
        let mut node = raw
            .as_object()
            .ok_or_else(|| invalid("invalid_data"))?
            .clone();
        let key = string_id(&raw["id"])?;
        if key == "0" || raw["is_sys"] == true || raw["isSys"] == true {
            continue;
        }
        if !seen.insert(key.clone()) {
            return Err(invalid("duplicate_id"));
        }
        if seen.len() > 10_000 {
            return Err(invalid("invalid_data"));
        }
        let type_field = if version == BackupVersion::V3 {
            raw.get("where").or(raw.get("type"))
        } else {
            raw.get("type")
        };
        if type_field.is_some_and(|v| !v.is_string()) {
            return Err(invalid("invalid_data"));
        }
        let node_kind = type_field.and_then(Value::as_str).unwrap_or("local");
        if !["local", "remote", "group", "folder"].contains(&node_kind) {
            return Err(invalid("invalid_data"));
        }
        node.insert("id".into(), json!(key));
        node.insert("type".into(), json!(node_kind));
        node.insert("on".into(), json!(false));
        for field in ["where", "content", "is_sys", "isSys", "contentFile"] {
            node.remove(field);
        }
        if raw.get("title").is_some_and(|v| !v.is_string()) {
            return Err(invalid("invalid_data"));
        }
        for key in [
            "url",
            "source",
            "last_refresh",
            "last_attempt",
            "domain_refresh_status",
        ] {
            if raw.get(key).is_some_and(|v| !v.is_string()) {
                return Err(invalid("invalid_data"));
            }
        }
        for key in [
            "refresh_interval",
            "last_refresh_ms",
            "last_attempt_ms",
            "folder_mode",
        ] {
            if raw.get(key).is_some_and(|v| v.as_u64().is_none()) {
                return Err(invalid("invalid_data"));
            }
        }
        if raw.get("domains").is_some_and(|v| {
            v.as_array()
                .is_none_or(|a| a.iter().any(|v| !v.is_string()))
        }) {
            return Err(invalid("invalid_data"));
        }
        if let Some(results) = raw.get("domain_results")
            && serde_json::from_value::<Vec<crate::dns::DomainResult>>(results.clone()).is_err()
        {
            return Err(invalid("invalid_data"));
        }
        if version == BackupVersion::V3
            && let Some(hours) = raw.get("refresh_interval")
        {
            let seconds = hours
                .as_u64()
                .and_then(|n| n.checked_mul(3600))
                .ok_or_else(|| invalid("invalid_data"))?;
            node.insert("refresh_interval".into(), json!(seconds));
        }
        if node_kind == "folder" {
            let source = match raw.get("children") {
                None => &[][..],
                Some(Value::Array(a)) => a,
                _ => return Err(invalid("invalid_data")),
            };
            node.insert(
                "children".into(),
                json!(normalize(source, version, contents, seen, depth + 1)?),
            );
        } else if raw
            .get("children")
            .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        {
            return Err(invalid("invalid_data"));
        } else {
            node.remove("children");
        }
        if node_kind == "group" {
            let refs = match raw.get("include") {
                None => vec![],
                Some(Value::Array(a)) => a.iter().map(string_id).collect::<Result<Vec<_>, _>>()?,
                _ => return Err(invalid("invalid_reference")),
            };
            node.insert("include".into(), json!(refs));
        } else {
            node.remove("include");
        }
        if ["local", "remote"].contains(&node_kind) {
            if version == BackupVersion::V3 {
                contents.insert(
                    key.clone(),
                    raw.get("content")
                        .map(|v| v.as_str().ok_or_else(|| invalid("invalid_data")))
                        .transpose()?
                        .unwrap_or("")
                        .into(),
                );
            }
            // PotDb creates content records lazily, so untouched v4 nodes
            // legitimately have no record. V5 exports always include every
            // content-owning node; a missing v5 entry remains an error.
            if version == BackupVersion::V4 {
                contents.entry(key.clone()).or_default();
            }
            let content = contents
                .get_mut(&key)
                .ok_or_else(|| invalid("missing_content"))?;
            *content = content.replace("\r\n", "\n").replace('\r', "\n");
        }
        result.push(Value::Object(node));
    }
    Ok(result)
}

fn validate_references(draft: &Draft) -> Result<(), ImportError> {
    let mut nodes = Vec::new();
    flatten(&draft.root, &mut nodes);
    let by_id: HashMap<_, _> = nodes.iter().map(|n| (id(n), *n)).collect();
    fn visit<'a>(
        key: &'a str,
        nodes: &HashMap<&'a str, &'a Value>,
        visiting: &mut HashSet<&'a str>,
        heights: &mut HashMap<&'a str, usize>,
        depth: usize,
    ) -> Result<usize, ImportError> {
        if depth > MAX_IMPORT_DEPTH {
            return Err(invalid("invalid_data"));
        }
        if let Some(&height) = heights.get(key) {
            // Reusing a validated subgraph must account for its full depth,
            // not just the single edge to it. Otherwise node ordering lets
            // arbitrarily deep chains bypass the limit and overflow the UI.
            return if depth + height <= MAX_IMPORT_DEPTH {
                Ok(height)
            } else {
                Err(invalid("invalid_data"))
            };
        }
        if !visiting.insert(key) {
            return Err(invalid("cyclic_reference"));
        }
        let node = nodes.get(key).ok_or_else(|| invalid("invalid_reference"))?;
        let mut height = 0;
        for child in children(node) {
            height = height.max(1 + visit(id(child), nodes, visiting, heights, depth + 1)?);
        }
        if kind(node) == "group" {
            for reference in node["include"].as_array().unwrap() {
                height = height.max(
                    1 + visit(
                        reference.as_str().unwrap(),
                        nodes,
                        visiting,
                        heights,
                        depth + 1,
                    )?,
                );
            }
        }
        visiting.remove(key);
        heights.insert(key, height);
        Ok(height)
    }
    let mut heights = HashMap::new();
    for node in nodes {
        visit(id(node), &by_id, &mut HashSet::new(), &mut heights, 0)?;
    }
    Ok(())
}
