//! Interactive import: parse into memory, preview, then commit the exact draft.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
#[derive(Debug, thiserror::Error, Serialize)]
#[serde(tag = "kind", content = "detail", rename_all = "snake_case")]
pub enum ImportError {
    #[error("{0}")]
    Invalid(String),
    #[error("cyclic_reference")]
    Cycle { group: String, member: String },
    #[error("循环引用修复已达到搜索上限，未创建副本。请在数据副本中手动解除部分循环后重试。")]
    RepairLimit,
}

fn invalid(code: &str) -> ImportError {
    ImportError::Invalid(code.into())
}

#[derive(Clone, Debug)]
pub struct Draft {
    pub root: Vec<Value>,
    pub contents: BTreeMap<String, String>,
    pub missing: Vec<GroupReference>,
}

#[derive(Clone, Debug)]
pub struct GroupReference {
    pub group: String,
    pub member: String,
}
impl Serialize for GroupReference {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        (&self.group, &self.member).serialize(serializer)
    }
}

const FORMAT: &str = "switchhosts-backup";
const VERSION: [u64; 4] = [5, 0, 0, 0];
const SCHEMA: u64 = 1;
const MANIFEST: &str = "switchhosts-data";
const TRASH: &str = "switchhosts-trashcan";

pub fn backup(manifest: Value, entries: impl Serialize, trash: Option<Value>) -> Value {
    json!({"format":FORMAT,"version":VERSION,"schemaVersion":SCHEMA,
        "manifest":manifest,"entries":entries,
        "trashcan":trash.unwrap_or_else(|| json!({"format":TRASH,"schemaVersion":SCHEMA,"items":[]}))})
}

pub fn export(root: Vec<Value>, entries: impl Serialize) -> Value {
    let mut data = backup(
        json!({"format":MANIFEST,"schemaVersion":SCHEMA,"root":root}),
        entries,
        None,
    );
    data["exportedAt"] = json!(chrono::Utc::now().to_rfc3339());
    data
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
pub fn kind(node: &Value) -> &str {
    node["type"].as_str().unwrap_or("local")
}
fn flatten<'a>(nodes: &'a [Value], out: &mut Vec<&'a Value>) {
    for node in nodes {
        out.push(node);
        flatten(children(node), out);
    }
}

/// Parse a SwitchHosts v5 backup without touching the data directory.
pub fn parse(bytes: &[u8]) -> Result<Draft, ImportError> {
    let draft = preview(bytes)?;
    if !draft.missing.is_empty() {
        return Err(invalid("invalid_reference"));
    }
    Ok(draft)
}

pub fn preview(bytes: &[u8]) -> Result<Draft, ImportError> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| invalid("parse_error"))?;
    let mut contents = BTreeMap::new();
    let version = data["version"]
        .as_array()
        .ok_or_else(|| invalid("invalid_backup"))?;
    if data["format"] != FORMAT
        || version.len() != VERSION.len()
        || version[0] != VERSION[0]
        || !version.iter().all(Value::is_u64)
        || data["manifest"]["format"] != MANIFEST
    {
        return Err(invalid("invalid_backup"));
    }
    if data["schemaVersion"] != SCHEMA || data["manifest"]["schemaVersion"] != SCHEMA {
        return Err(invalid("new_version"));
    }
    let items = match data.get("trashcan") {
        None => &[][..],
        Some(trash) => {
            if trash["format"] != TRASH || trash["schemaVersion"] != SCHEMA {
                return Err(invalid("invalid_backup"));
            }
            trash["items"]
                .as_array()
                .ok_or_else(|| invalid("invalid_backup"))?
                .as_slice()
        }
    };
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
    let root = import_v5_root(root);
    let mut seen = HashSet::new();
    let mut root = normalize(&root, &mut contents, &mut seen, 0)?;
    let mut missing = Vec::new();
    // Original v5 backups keep group links to trashed profiles, including folder children.
    let mut trash = Vec::new();
    for item in items {
        if let Some(node) = item.get("data") {
            flatten(std::slice::from_ref(node), &mut trash);
        }
    }
    let deleted: HashSet<_> = trash
        .into_iter()
        .filter_map(|n| string_id(&n["id"]).ok())
        .collect();
    // Missing members outside the trash require explicit approval of each group/member pair.
    retain_references(&mut root, &mut |group, member| {
        if seen.contains(member) {
            return true;
        }
        if !deleted.contains(member) {
            missing.push(GroupReference {
                group: group.to_owned(),
                member: member.to_owned(),
            });
        }
        false
    });
    if root.is_empty() {
        return Err(invalid("empty_import"));
    }
    // Orphan content and the backup's trash/history never enter the import.
    let mut content_ids = Vec::new();
    crate::tree::collect_content_ids(&root, &mut content_ids);
    let content_ids: HashSet<_> = content_ids.into_iter().collect();
    contents.retain(|key, _| content_ids.contains(key));
    let draft = Draft {
        root,
        contents,
        missing,
    };
    validate_references(&draft.root, false)?;
    Ok(draft)
}

// Check fields that the tolerant storage translator would otherwise discard.
// A damaged folder must not silently become an empty folder on import.
fn validate_v5_shape(nodes: &[Value]) -> Result<(), ImportError> {
    for node in nodes {
        if !node.is_object() || node.get("type").is_some_and(|v| !v.is_string()) {
            return Err(invalid("invalid_data"));
        }
        string_id(&node["id"])?;
        if node["extras"].as_object().is_some_and(|fields| {
            fields
                .keys()
                .any(|key| crate::tree_format::reserved_field(key))
        }) {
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

// Live directory trees can retain references to profiles moved to the trash.
// Keep malformed values for the normal import validator to reject.
pub fn retain_references(nodes: &mut [Value], retain: &mut impl FnMut(&str, &str) -> bool) {
    for node in nodes {
        if kind(node) == "group" {
            let group = string_id(&node["id"]).unwrap_or_default();
            let mut keep = |id: &Value| match string_id(id) {
                Ok(id) => retain(&group, &id),
                Err(_) => true,
            };
            for path in ["/include", "/group/include"] {
                if let Some(refs) = node.pointer_mut(path).and_then(Value::as_array_mut) {
                    refs.retain(&mut keep);
                }
            }
        }
        if let Some(children) = node.get_mut("children").and_then(Value::as_array_mut) {
            retain_references(children, retain);
        }
    }
}

pub fn string_id(value: &Value) -> Result<String, ImportError> {
    match value {
        Value::String(s) if !s.is_empty() => Ok(s.clone()),
        _ => Err(invalid("invalid_data")),
    }
}

fn normalize(
    nodes: &[Value],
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
        let node_kind = kind(raw);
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
        if raw["title"].as_str().is_none_or(|v| v.trim().is_empty()) {
            node.insert("title".into(), json!("Untitled"));
        }
        for key in ["last_refresh", "last_attempt"] {
            if raw.get(key).is_some_and(|v| !v.is_string()) {
                return Err(invalid("invalid_data"));
            }
        }
        for key in ["last_refresh_ms", "last_attempt_ms", "folder_mode"] {
            if raw.get(key).is_some_and(|v| v.as_u64().is_none()) {
                return Err(invalid("invalid_data"));
            }
        }
        if raw.get("customCaPem").is_some() {
            return Err(invalid("invalid_certificate"));
        }
        crate::remote::certificates(raw).map_err(|_| invalid("invalid_certificate"))?;
        if !crate::dns::valid_domain_fields(raw) {
            return Err(invalid("invalid_data"));
        }
        if raw
            .get("refresh_interval")
            .is_some_and(|v| crate::model::refresh_seconds(v).is_none())
        {
            return Err(invalid("invalid_data"));
        }
        if node_kind == "folder" {
            let source = match raw.get("children") {
                None => &[][..],
                Some(Value::Array(a)) => a,
                _ => return Err(invalid("invalid_data")),
            };
            node.insert(
                "children".into(),
                json!(normalize(source, contents, seen, depth + 1)?),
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
            let content = contents
                .get_mut(&key)
                .ok_or_else(|| invalid("missing_content"))?;
            *content = crate::hosts_text::normalize_line_endings(content);
            if node_kind == "remote" {
                crate::dns::sync_domain_target(&mut node, content);
            }
        }
        result.push(Value::Object(node));
    }
    Ok(result)
}

pub fn validate_references(root: &[Value], allow_missing: bool) -> Result<(), ImportError> {
    validate_graph(root, GraphMode::Validate { allow_missing }).map(|_| ())
}

#[cfg(test)]
thread_local! {
    pub(crate) static GRAPH_PASSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub enum GraphMode<'a> {
    Validate {
        allow_missing: bool,
    },
    Repair {
        trash: &'a [Value],
        max_passes: usize,
    },
}

pub fn validate_graph(
    root: &[Value],
    mode: GraphMode<'_>,
) -> Result<Vec<GroupReference>, ImportError> {
    let repair = matches!(mode, GraphMode::Repair { .. });
    let (trash, allow_missing, max_passes) = match mode {
        GraphMode::Validate { allow_missing } => (&[][..], allow_missing, 1),
        GraphMode::Repair { trash, max_passes } => (trash, true, max_passes),
    };
    let mut nodes = Vec::new();
    flatten(root, &mut nodes);
    flatten(trash, &mut nodes);
    let by_id: HashMap<_, _> = nodes.iter().enumerate().map(|(i, n)| (id(n), i)).collect();
    let mut edges = vec![Vec::new(); nodes.len()];
    let mut incoming = vec![0usize; nodes.len()];
    let mut connect = |from: usize, to: usize| {
        edges[from].push(to);
        incoming[to] += 1;
    };
    for (i, node) in nodes.iter().enumerate() {
        for child in children(node) {
            connect(i, by_id[id(child)]);
        }
        if kind(node) == "group" {
            for reference in node["include"].as_array().unwrap() {
                if let Some(&member) = by_id.get(reference.as_str().unwrap()) {
                    connect(i, member);
                } else if !allow_missing {
                    return Err(invalid("invalid_reference"));
                }
            }
        }
    }
    // Only top-level trash entries are restored separately. Missing parents fall back to root.
    for item in trash {
        if let Some(parent) = item["previous_parent"].as_str()
            && let Some(&folder) = by_id.get(parent)
            && kind(nodes[folder]) == "folder"
        {
            connect(folder, by_id[id(item)]);
        }
    }

    type Edge = (usize, usize);
    let reverse = std::cell::LazyCell::new(|| {
        let mut reverse = vec![Vec::new(); nodes.len()];
        for (from, links) in edges.iter().enumerate() {
            for &to in links {
                reverse[to].push(from);
            }
        }
        reverse
    });
    // Also bound total work on large graphs. Trials, backtracking and restoration all count.
    let pass_cost = nodes.len() + incoming.iter().sum::<usize>();
    let mut remaining = max_passes.min((16_777_216 / pass_cost.max(1)).max(1));
    let mut traverse = |cuts: &HashSet<Edge>| {
        remaining = remaining.checked_sub(1).ok_or(ImportError::RepairLimit)?;
        #[cfg(test)]
        GRAPH_PASSES.with(|count| count.set(count.get() + 1));
        let mut pending = incoming.clone();
        if !cuts.is_empty() {
            for (from, links) in edges.iter().enumerate() {
                for &to in links {
                    if cuts.contains(&(from, to)) {
                        pending[to] -= 1;
                    }
                }
            }
        }
        let mut depth = vec![0usize; nodes.len()];
        let mut ready: Vec<_> = (0..nodes.len()).filter(|&i| pending[i] == 0).collect();
        let mut folder_depth = vec![0usize; if trash.is_empty() { 0 } else { nodes.len() }];
        while let Some(i) = ready.pop() {
            let folder = !trash.is_empty() && kind(nodes[i]) == "folder";
            if folder && folder_depth[i] >= crate::model::MAX_FOLDER_DEPTH {
                return Err(invalid("invalid_data: depth"));
            }
            for &next in &edges[i] {
                if cuts.contains(&(i, next)) {
                    continue;
                }
                if folder {
                    folder_depth[next] = folder_depth[i] + 1;
                }
                depth[next] = depth[next].max(depth[i] + 1);
                pending[next] -= 1;
                if pending[next] == 0 {
                    ready.push(next);
                }
            }
        }
        Ok((pending, depth))
    };

    // Plan on indices only. A later component can reveal a path that is too deep
    // for a cut chosen upstream, so keep alternatives until the whole graph passes.
    let mut cuts = HashSet::new();
    let mut choices: Vec<(Edge, Vec<Edge>)> = Vec::new();
    loop {
        let (pending, depth) = traverse(&cuts)?;
        if let Some(end) = depth.iter().position(|&d| d > MAX_IMPORT_DEPTH) {
            if choices.is_empty() {
                return Err(invalid("invalid_data"));
            }
            // Undoing a cut can reconnect an ancestor, so use the original graph here.
            let ancestors = ancestors_of(end, &reverse, &HashSet::new());
            loop {
                let (old, mut alternatives) =
                    choices.pop().ok_or_else(|| invalid("invalid_data"))?;
                cuts.remove(&old);
                if ancestors[old.0]
                    && let Some(next) = alternatives.pop()
                {
                    cuts.insert(next);
                    choices.push((next, alternatives));
                    break;
                }
            }
            continue;
        }
        if pending.iter().all(|&n| n == 0) {
            // Later cuts may have made earlier ones redundant. Restoring edges can
            // only add paths, so a failed restoration never needs a second try.
            let mut removed = Vec::new();
            for (edge, _) in choices {
                cuts.remove(&edge);
                let (pending, depth) = traverse(&cuts)?;
                if pending.iter().any(|&n| n != 0) || depth.iter().any(|&d| d > MAX_IMPORT_DEPTH) {
                    cuts.insert(edge);
                    removed.push(GroupReference {
                        group: id(nodes[edge.0]).into(),
                        member: id(nodes[edge.1]).into(),
                    });
                }
            }
            return Ok(removed);
        }
        // The last DFS root in the residual graph belongs to a source SCC.
        // Its remaining ancestors are exactly that SCC, independent of other cycles.
        let mut visited = vec![false; nodes.len()];
        let mut start = 0;
        for i in 0..nodes.len() {
            if pending[i] == 0 || visited[i] {
                continue;
            }
            start = i;
            let mut stack = vec![i];
            while let Some(v) = stack.pop() {
                if std::mem::replace(&mut visited[v], true) {
                    continue;
                }
                stack.extend(
                    edges[v]
                        .iter()
                        .copied()
                        .filter(|&n| !cuts.contains(&(v, n))),
                );
            }
        }
        let component = ancestors_of(start, &reverse, &cuts);
        let inside = |i: usize| pending[i] > 0 && component[i];
        let mut path = Vec::new();
        let mut seen = HashMap::new();
        let mut i = start;
        let cycle = loop {
            if let Some(begin) = seen.insert(i, path.len()) {
                break &path[begin..];
            }
            let prev = reverse[i]
                .iter()
                .copied()
                .filter(|&p| inside(p) && !cuts.contains(&(p, i)))
                .min_by_key(|&p| id(nodes[p]))
                .ok_or_else(|| invalid("invalid_data"))?;
            path.push((prev, i));
            i = prev;
        };
        let mut candidates: Vec<Edge> = cycle
            .iter()
            .copied()
            .filter(|&(g, _)| kind(nodes[g]) == "group")
            .collect();
        candidates.sort_unstable_by_key(|&(g, _)| (depth[g], id(nodes[g])));
        let mut partial = Vec::new();
        let mut complete = Vec::new();
        let mut frontiers = HashSet::new();
        let mut too_deep = None;
        for edge @ (group, member) in candidates.into_iter().rev() {
            if !repair {
                return Err(ImportError::Cycle {
                    group: id(nodes[group]).into(),
                    member: id(nodes[member]).into(),
                });
            }
            if cycle.len() > MAX_IMPORT_DEPTH + 1 {
                partial.push(edge);
                continue;
            }
            cuts.insert(edge);
            let (trial, trial_depth) = traverse(&cuts)?;
            cuts.remove(&edge);
            if trial_depth.iter().any(|&d| d > MAX_IMPORT_DEPTH) {
                // Keep one witness for upstream backtracking if every cut fails.
                too_deep = Some(edge);
                continue;
            }
            if (0..nodes.len()).any(|n| inside(n) && trial[n] != 0) {
                partial.push(edge);
                continue;
            }
            // Once this source SCC is resolved, only the depths entering the
            // remaining graph can differ between cuts. Explore each state once.
            let frontier: Vec<_> = trial
                .iter()
                .zip(trial_depth)
                .filter_map(|(&n, d)| (n != 0).then_some(d as u8))
                .collect();
            if frontiers.insert(frontier) {
                complete.push(edge);
            }
        }
        let mut alternatives: Vec<_> = complete.into_iter().chain(partial).rev().collect();
        if alternatives.is_empty() {
            alternatives.extend(too_deep);
        }
        let next = alternatives.pop().ok_or_else(|| invalid("invalid_data"))?;
        cuts.insert(next);
        choices.push((next, alternatives));
    }
}

fn ancestors_of(start: usize, reverse: &[Vec<usize>], cuts: &HashSet<(usize, usize)>) -> Vec<bool> {
    let mut seen = vec![false; reverse.len()];
    let mut stack = vec![start];
    while let Some(v) = stack.pop() {
        if std::mem::replace(&mut seen[v], true) {
            continue;
        }
        stack.extend(
            reverse[v]
                .iter()
                .copied()
                .filter(|&p| !cuts.contains(&(p, v))),
        );
    }
    seen
}
