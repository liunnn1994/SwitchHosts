use crate::{aggregate::*, hosts_apply::write, hosts_text, tree::*};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub fn nonce() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("OS randomness");
    u128::from_le_bytes(bytes).to_string()
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Data {
    pub rev: u64,
    pub root: Vec<Value>,
    pub entries: HashMap<String, String>,
    trash: Vec<Value>,
    history: Vec<Value>,
    pub proxy: String,
    pub dns: String,
    pub custom: String,
    pub startup: bool,
    pub history_limit: Option<usize>,
    pub no_history: bool,
    pub commands: Vec<Value>,
    #[serde(default)]
    multi_chose_folder_switch_all: bool,
    single: bool,
    dedup: bool,
    pub(crate) overwrite: bool,
}
pub struct Store {
    _lock: fs::File,
    pub standalone_web: bool,
    // Each open starts a distinct queue, even when switching back to the same path.
    pub instance: String,
    pub retry: HashMap<String, std::time::Instant>,
    pub file: PathBuf,
    pub target: PathBuf,
    pub data: Data,
}

#[derive(Clone, Copy, PartialEq)]
enum Visit {
    Validate,
    Disable,
    WebImport,
}
pub(crate) const MAX_FOLDER_DEPTH: usize = 32;
fn visit(nodes: &mut [Value], seen: &mut HashSet<String>, depth: usize, mode: Visit) -> Result<()> {
    if depth > MAX_FOLDER_DEPTH {
        return Err("invalid_data: depth".into());
    }
    for n in nodes {
        let id = n["id"].as_str().ok_or("invalid_data: id")?;
        if id.is_empty() || id == "0" || n["is_sys"] == true || !seen.insert(id.into()) {
            return Err("invalid_data: duplicate_id".into());
        }
        if mode != Visit::Validate {
            n["on"] = json!(false)
        }
        if n["title"].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err("enter_a_name".into());
        }
        if n["type"] == "folder" {
            visit(
                n["children"].as_array_mut().ok_or("invalid_data: folder")?,
                seen,
                depth + 1,
                mode,
            )?;
        } else if n.get("children").is_some()
            || !matches!(n["type"].as_str(), Some("local" | "remote" | "group"))
        {
            return Err("invalid_data: type".into());
        }
        if n.get("customCaPem").is_some() || n.get("source").is_some_and(|s| !s.is_string()) {
            return Err("invalid_data".into());
        }
        if !crate::dns::valid_domain_fields(n) {
            return Err("invalid_data".into());
        }
        if n["type"] == "remote" && n["source"] != "domain" {
            if remote_url(n)?.scheme() == "file" && mode == Visit::WebImport {
                return Err("desktop_only".into());
            }
        }
        if n["type"] == "group"
            && !n["include"].as_array().is_some_and(|ids| {
                ids.iter()
                    .all(|v| v.as_str().is_some_and(|id| !id.is_empty()))
            })
        {
            return Err("invalid_data: group".into());
        }
    }
    Ok(())
}
pub fn remote_url(n: &Value) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(n["url"].as_str().ok_or("invalid_subscription")?)?;
    if url.scheme() == "file" && url.host_str().is_none() {
        // url's Windows converter asserts that the drive is followed by a separator.
        #[cfg(windows)]
        if url
            .path_segments()
            .and_then(|mut parts| parts.nth(1))
            .is_none()
        {
            return Err("invalid_file_url".into());
        }
        url.to_file_path().map_err(|_| "invalid_file_url")?;
        return Ok(url);
    }
    if !matches!(url.scheme(), "http" | "https") {
        return Err("invalid_subscription".into());
    }
    Ok(url)
}

pub fn clear_refresh_times(node: &mut serde_json::Map<String, Value>) {
    for key in [
        "last_refresh",
        "last_refresh_ms",
        "last_attempt",
        "last_attempt_ms",
    ] {
        node.remove(key);
    }
}

fn stamp(node: &mut serde_json::Map<String, Value>, a: &Value) {
    let now = chrono::Utc::now();
    node.insert("last_attempt".into(), json!(now.to_rfc3339()));
    node.insert("last_attempt_ms".into(), json!(now.timestamp_millis()));
    let domain = node.get("source").is_some_and(|source| source == "domain");
    if !domain || a["domain_refresh_status"] != "failed" {
        node.insert("last_refresh".into(), json!(now.to_rfc3339()));
        node.insert("last_refresh_ms".into(), json!(now.timestamp_millis()));
    }
    if !domain || a["domain_refresh_status"] == "complete" {
        node.insert("auto".into(), json!(true));
    }
    if domain && a["domains"].is_array() {
        node.insert("domains".into(), a["domains"].clone());
    }
    for key in ["domain_results", "domain_refresh_status"] {
        if domain && !a[key].is_null() {
            node.insert(key.into(), a[key].clone());
        } else {
            node.remove(key);
        }
    }
}
pub fn refresh_seconds(value: &Value) -> Option<i64> {
    value.as_i64().filter(|seconds| *seconds >= 0)
}

pub fn due_stamp(n: &Value, startup: bool) -> Option<&Value> {
    if n["type"] != "remote" || n["auto"] != true || n["ca_removed"] == true {
        return None;
    }
    if !startup {
        let interval = refresh_seconds(&n["refresh_interval"])?;
        let last = n["last_attempt_ms"]
            .as_i64()
            .or_else(|| n["last_refresh_ms"].as_i64())
            .unwrap_or(0);
        if interval == 0
            || chrono::Utc::now().timestamp_millis().saturating_sub(last)
                < interval.saturating_mul(1000)
        {
            return None;
        }
    }
    if n["source"] == "domain" && crate::remote::domains(n).is_err() {
        return None;
    }
    Some(n.get("last_attempt").unwrap_or(&n["last_refresh"]))
}

fn selected_roots<'a>(root: &[Value], a: &'a Value) -> Result<Vec<&'a str>> {
    let mut paths = a["ids"]
        .as_array()
        .ok_or("invalid_request: missing_items")?
        .iter()
        .map(|value| {
            let id = value.as_str()?;
            Some((path_of(root, id)?, id))
        })
        .collect::<Option<Vec<_>>>()
        .ok_or("conflict")?;
    if paths.is_empty() {
        return Err("select".into());
    }
    paths.sort_unstable();
    let mut selected = Vec::new();
    let mut previous = None;
    for (path, id) in paths {
        if previous
            .as_ref()
            .is_some_and(|p: &Vec<usize>| path.starts_with(p))
        {
            continue;
        }
        selected.push(id);
        previous = Some(path);
    }
    Ok(selected)
}

fn append_import(target: &mut Vec<Value>, mut imported: Vec<Value>) {
    let mut titles: HashSet<String> = target
        .iter()
        .filter_map(|n| n["title"].as_str().map(str::to_owned))
        .collect();
    let mut suffixes = HashMap::new();
    for node in &mut imported {
        let title = node["title"].as_str().unwrap();
        if titles.insert(title.to_owned()) {
            continue;
        }
        let next = suffixes.entry(title.to_owned()).or_insert(2);
        loop {
            let candidate = format!("{title} ({next})");
            *next += 1;
            if titles.insert(candidate.clone()) {
                node["title"] = json!(candidate);
                break;
            }
        }
    }
    target.extend(imported);
}

impl Data {
    pub fn queued_refresh(&self, id: &str, stamp: &Value, startup: bool) -> Option<Value> {
        if startup && !self.startup {
            return None;
        }
        let n = find_node(&self.root, id)?;
        (due_stamp(&n, startup)? == stamp).then_some(n)
    }

    fn content(&self, id: Option<&str>) -> Result<String> {
        let mut text = source_ids(&self.root, id)
            .into_iter()
            .map(|i| {
                self.entries
                    .get(&i)
                    .map(|s| hosts_text::normalize(s))
                    .ok_or("invalid_data: missing_content")
            })
            .collect::<std::result::Result<Vec<_>, _>>()?
            .join("\n\n");
        if self.dedup && id.is_none() {
            text = remove_duplicate_records_pass(&text)
        }
        Ok(text)
    }
    fn read(file: &std::path::Path) -> Result<Self> {
        let bytes = fs::read(file)?;
        if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
            return Err("invalid_directory".into());
        }
        let mut data: Self = serde_json::from_slice(&bytes).map_err(|_| "invalid_directory")?;
        fn isolate_invalid_certificates(nodes: &mut [Value]) {
            for n in nodes {
                if crate::remote::certificates(n).is_err() {
                    n.as_object_mut().unwrap().remove("custom_ca_pem");
                    if n["type"] == "remote" && n["source"] != "domain" {
                        n["ca_removed"] = json!(true);
                        n["auto"] = json!(false);
                        n["ignore_certificate_errors"] = json!(false);
                    }
                }
                if let Some(children) = n.get_mut("children").and_then(Value::as_array_mut) {
                    isolate_invalid_certificates(children);
                }
            }
        }
        isolate_invalid_certificates(&mut data.root);
        isolate_invalid_certificates(&mut data.trash);
        Ok(data)
    }
    fn remove_contents(&mut self, nodes: &[Value]) {
        let mut ids = vec![];
        collect_content_ids(nodes, &mut ids);
        for key in ids {
            self.entries.remove(&key);
        }
    }
    fn validate_structure(&mut self) -> Result<()> {
        let mut seen = HashSet::new();
        visit(&mut self.root, &mut seen, 0, Visit::Validate)?;
        visit(&mut self.trash, &mut seen, 0, Visit::Validate)?;
        fn check_contents(
            nodes: &mut [Value],
            entries: &mut HashMap<String, String>,
        ) -> Result<usize> {
            let mut count = 0;
            for node in nodes {
                if let Some(children) = node.get_mut("children").and_then(Value::as_array_mut) {
                    count += check_contents(children, entries)?;
                } else if node["type"] == "local" || node["type"] == "remote" {
                    let content = entries
                        .get_mut(node["id"].as_str().ok_or("invalid_backup")?)
                        .ok_or("invalid_backup")?;
                    if node["type"] == "remote" {
                        crate::dns::sync_domain_target(
                            node.as_object_mut().ok_or("invalid_data")?,
                            content,
                        );
                    }
                    hosts_text::validate_system_text(content)?;
                    count += 1;
                }
            }
            Ok(count)
        }
        let count = check_contents(&mut self.root, &mut self.entries)?
            + check_contents(&mut self.trash, &mut self.entries)?;
        if count != self.entries.len()
            || self
                .history
                .iter()
                .any(|h| !h["date"].is_string() || !h["text"].is_string())
        {
            return Err("invalid_directory".into());
        }
        Ok(())
    }
    fn validate(&mut self) -> Result<()> {
        self.validate_structure()?;
        crate::import::validate_references(&self.root, true)?;
        Ok(())
    }
    pub fn backup(&self) -> Value {
        let mut root = self.root.clone();
        let mut live = HashSet::new();
        visit(&mut root, &mut live, 0, Visit::Validate).expect("validated tree");
        crate::import::retain_references(&mut root, &mut |_, id| live.contains(id));
        let mut ids = vec![];
        collect_content_ids(&self.root, &mut ids);
        let entries: HashMap<_, _> = ids.iter().map(|i| (i, &self.entries[i])).collect();
        crate::import::export(root, entries)
    }
    fn edit(&mut self, a: &Value, desktop: bool) -> Result<()> {
        let id = a["id"].as_str().unwrap_or("");
        let action = a["action"]
            .as_str()
            .ok_or("invalid_request: missing_action")?;
        let parent = a["parent"].as_str().filter(|s| !s.is_empty());
        let get = |nodes: &[Value]| find_node(nodes, id).ok_or("conflict");
        let batch = a
            .get("drafts")
            .map(|v| v.as_array().ok_or("invalid_request: drafts"))
            .transpose()?;
        let mut seen = HashSet::new();
        for d in a
            .get("draft")
            .filter(|v| !v.is_null())
            .into_iter()
            .chain(batch.into_iter().flatten())
        {
            if !matches!(action, "apply" | "save" | "toggle") {
                return Err("invalid_request: unsupported_draft".into());
            }
            let key = d["id"].as_str().ok_or("invalid_request: draft_id")?;
            if !seen.insert(key)
                || find_node(&self.root, key).ok_or("draft_conflict")?["type"] != "local"
                || self.entries.get(key).map(String::as_str) != d["base"].as_str()
            {
                return Err("draft_conflict".into());
            }
            self.entries.insert(
                key.into(),
                d["text"].as_str().ok_or("damaged_draft")?.into(),
            );
        }
        match action {
            "apply" | "save" => {}
            "toggle" => {
                get(&self.root)?;
                set_on_state_of_item(
                    &mut self.root,
                    id,
                    a["on"].as_bool().ok_or("invalid_request: switch")?,
                    if self.single { 1 } else { 2 },
                    self.multi_chose_folder_switch_all,
                )
            }
            "create" | "update" => {
                let new = action == "create";
                let key = if new { nonce() } else { id.into() };
                let mut n = if new {
                    json!({"id":key,"type":a["type"],"on":false})
                } else {
                    get(&self.root)?
                };
                n["title"] = a["title"].clone();
                match n["type"].as_str() {
                    Some("local") => {
                        if new {
                            self.entries
                                .insert(key.clone(), a["text"].as_str().unwrap_or("").into());
                        }
                    }
                    Some("remote") => {
                        if a["source"] != "domain" && !a["custom_ca_pem"].is_null() {
                            crate::remote::certificates(a)?;
                        }
                        if a["source"] == "domain"
                            && a.get("domains").is_some_and(|v| !v.is_array())
                        {
                            return Err("invalid_domain".into());
                        }
                        n.as_object_mut().unwrap().remove("ca_removed");
                        let was_domain = n["source"] == "domain";
                        let keep_empty = was_domain
                            && n["domains"].as_array().is_some_and(Vec::is_empty)
                            && n["domains"] == a["domains"];
                        let old_domains = if was_domain {
                            crate::remote::domains(&n).ok()
                        } else {
                            None
                        };
                        for field in [
                            "url",
                            "domains",
                            "source",
                            "custom_ca_pem",
                            "ignore_certificate_errors",
                            "refresh_interval",
                        ] {
                            if !a[field].is_null() {
                                n[field] = a[field].clone();
                            } else {
                                n.as_object_mut().unwrap().remove(field);
                            }
                        }
                        if let Some(interval) = n.get("refresh_interval")
                            && refresh_seconds(interval).is_none()
                        {
                            return Err("enter_a_nonnegative_interval_in".into());
                        }
                        if new {
                            n["auto"] = json!(true);
                        }
                        if was_domain != (n["source"] == "domain") {
                            clear_refresh_times(n.as_object_mut().unwrap());
                        }
                        if n["source"] == "domain" && !keep_empty {
                            let names = crate::remote::domains(&n)?;
                            if !new && old_domains.as_ref() != Some(&names) {
                                let text = self.entries.entry(key.clone()).or_default();
                                let cached = if was_domain {
                                    crate::dns::cached_domain_results(&n, &names, text)
                                } else {
                                    HashMap::new()
                                };
                                let kept: Vec<_> = names
                                    .iter()
                                    .filter_map(|name| cached.get(name).cloned())
                                    .collect();
                                *text = crate::dns::build_batch_hosts_content(&kept, "cache");
                                n["domain_results"] = json!(kept);
                                n.as_object_mut().unwrap().remove("domain_refresh_status");
                            }
                            n["domains"] = json!(names);
                        } else if n["source"] != "domain" {
                            if !desktop && remote_url(&n)?.scheme() == "file" {
                                return Err("desktop_only".into());
                            }
                            n.as_object_mut().unwrap().remove("domain_results");
                            n.as_object_mut().unwrap().remove("domain_refresh_status");
                        }
                        self.entries.entry(key.clone()).or_default();
                    }
                    Some("group") => n["include"] = a["include"].clone(),
                    Some("folder") => {
                        if new {
                            n["children"] = json!([])
                        }
                        n["folder_mode"] = json!(a["folder_mode"].as_u64().unwrap_or(0));
                    }
                    _ => return Err("invalid_request: unknown_kind".into()),
                }
                if !new {
                    let path = path_of(&self.root, id).unwrap();
                    let old = if path.len() > 1 {
                        node_at(&self.root, &path[..path.len() - 1]).unwrap()["id"].as_str()
                    } else {
                        None
                    };
                    if old == parent {
                        *node_at_mut(&mut self.root, &path).unwrap() = n;
                        return Ok(());
                    }
                    remove_node(&mut self.root, id);
                }
                if let Some(pid) = parent
                    && find_node(&self.root, pid).ok_or("parent_folder")?["type"] != "folder"
                {
                    return Err("parent_folder".into());
                }
                insert_node(&mut self.root, n, parent);
            }
            "move" => {
                let target = a["target"]
                    .as_str()
                    .ok_or("invalid_request: missing_target")?;
                let position = a["position"]
                    .as_str()
                    .ok_or("invalid_request: missing_position")?;
                let mut moving = Vec::new();
                for id in selected_roots(&self.root, a)? {
                    moving.push(remove_node(&mut self.root, id).ok_or("conflict")?.0);
                }
                // Resolve after removal so self-drops and moves into descendants fail atomically.
                let mut path = path_of(&self.root, target).ok_or("move")?;
                if position == "inside" {
                    if node_at(&self.root, &path).unwrap()["type"] != "folder" {
                        return Err("parent_folder".into());
                    }
                    for node in moving {
                        insert_node(&mut self.root, node, Some(target))
                    }
                } else {
                    let index = path.pop().unwrap()
                        + match position {
                            "before" => 0,
                            "after" => 1,
                            _ => return Err("invalid_request: move".into()),
                        };
                    let list = if path.is_empty() {
                        &mut self.root
                    } else {
                        node_at_mut(&mut self.root, &path).unwrap()["children"]
                            .as_array_mut()
                            .unwrap()
                    };
                    list.splice(index..index, moving);
                }
            }
            "up" | "down" => {
                let mut path = path_of(&self.root, id).ok_or("conflict")?;
                let index = path.pop().unwrap();
                let list = if path.is_empty() {
                    &mut self.root
                } else {
                    node_at_mut(&mut self.root, &path).unwrap()["children"]
                        .as_array_mut()
                        .unwrap()
                };
                let dest = if action == "up" {
                    index.saturating_sub(1)
                } else {
                    (index + 1).min(list.len() - 1)
                };
                list.swap(index, dest);
            }
            "refresh" => {
                let path = path_of(&self.root, id).ok_or("conflict")?;
                let n = node_at_mut(&mut self.root, &path).unwrap();
                if n["type"] != "remote" {
                    return Err("invalid_subscription".into());
                }
                stamp(n.as_object_mut().ok_or("invalid_request: remote")?, a);
                self.entries.insert(
                    id.into(),
                    a["text"].as_str().ok_or("invalid_request: fetch")?.into(),
                );
            }
            "replace" => {
                let replacements = a["entries"].as_object().ok_or("invalid_request: replace")?;
                for (key, value) in replacements {
                    if find_node(&self.root, key).ok_or("conflict")?["type"] != "local" {
                        return Err("no_matching_local_profiles".into());
                    }
                    self.entries.insert(
                        key.to_owned(),
                        value.as_str().ok_or("invalid_request: replace")?.into(),
                    );
                }
            }
            "emptyTrash" => {
                if a["confirm"] != true {
                    return Err("permanently_delete_all_items_in".into());
                }
                let trash = std::mem::take(&mut self.trash);
                self.remove_contents(&trash);
            }
            "deleteMany" => {
                for id in selected_roots(&self.root, a)? {
                    let (mut n, parent) = remove_node(&mut self.root, id).ok_or("conflict")?;
                    n["previous_parent"] = json!(parent);
                    self.trash.push(n);
                }
            }
            "delete" => {
                let (mut n, parent) = remove_node(&mut self.root, id).ok_or("conflict")?;
                n["previous_parent"] = json!(parent);
                self.trash.push(n)
            }
            "restore" | "purge" => {
                let i = self
                    .trash
                    .iter()
                    .position(|n| n["id"] == id)
                    .ok_or("conflict")?;
                let mut n = self.trash.remove(i);
                if action == "restore" {
                    let pid = n
                        .as_object_mut()
                        .unwrap()
                        .remove("previous_parent")
                        .unwrap_or_default();
                    visit(
                        std::slice::from_mut(&mut n),
                        &mut HashSet::new(),
                        0,
                        Visit::Disable,
                    )?;
                    insert_node(&mut self.root, n, pid.as_str());
                } else {
                    self.remove_contents(&[n]);
                }
            }
            "settings" => {
                if let Some(v) = a["multi_chose_folder_switch_all"].as_bool() {
                    self.multi_chose_folder_switch_all = v;
                }
                self.single = a["single"] == true;
                self.dedup = a["dedup"] == true;
                self.overwrite = a["overwrite"] == true;
            }
            "network" => {
                self.proxy = a["proxy"].as_str().unwrap_or_default().trim().into();
                if !self.proxy.is_empty() {
                    reqwest::Proxy::all(&self.proxy)?;
                }
                self.dns = a["dns"].as_str().unwrap_or("alidns").into();
                self.custom = a["custom"].as_str().unwrap_or_default().into();
                self.startup = a["startup"] == true;
                if !crate::dns::is_known_provider_id(&self.dns) {
                    return Err("invalid_domain".into());
                }
                crate::dns::provider_by_id(&self.dns, &self.custom).map_err(|e| e.code())?;
            }
            "recording" if a.get("limit").is_none() => {
                self.no_history = a["disabled"].as_bool().ok_or("invalid_recording")?;
            }
            "recording" => {
                let limit = a["limit"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or("invalid_limit")?;
                let removed = if limit == 0 {
                    0
                } else {
                    self.history.len().saturating_sub(limit)
                };
                if a.get("trimCount")
                    .is_some_and(|count| count.as_u64() != Some(removed as u64))
                {
                    return Err("conflict".into());
                }
                if removed > 0 && a["confirm"] != true {
                    return Err("trim_history".into());
                }
                self.history_limit = Some(limit);
                if let Some(disabled) = a["disabled"].as_bool() {
                    self.no_history = disabled;
                }
                if limit > 0 {
                    self.history.truncate(limit);
                }
            }
            "deleteHistory" | "clearHistory" if a["confirm"] != true => {
                return Err("clear_all_history".into());
            }
            "deleteHistory" if a["indices"].is_array() => {
                let mut indices: Vec<usize> = serde_json::from_value(a["indices"].clone())?;
                indices.sort_unstable();
                indices.dedup();
                if indices.last().is_none_or(|i| *i >= self.history.len()) {
                    return Err("conflict".into());
                }
                for i in indices.into_iter().rev() {
                    self.history.remove(i);
                }
            }
            "deleteHistory" | "deleteCommand" => {
                let records = if action == "deleteHistory" {
                    &mut self.history
                } else {
                    &mut self.commands
                };
                let i = a["index"]
                    .as_u64()
                    .ok_or("invalid_request: history_index")? as usize;
                if i >= records.len() {
                    return Err("conflict".into());
                }
                records.remove(i);
            }
            "clearCommands" => self.commands.clear(),
            "clearHistory" => self.history.clear(),
            "import" => {
                let bytes = serde_json::to_vec(&a["backup"])?;
                let draft = if let Some(approved) = a.get("skipMissing") {
                    let draft = crate::import::preview(&bytes)?;
                    if *approved != json!(draft.missing) {
                        return Err("invalid_reference".into());
                    }
                    draft
                } else {
                    crate::import::parse(&bytes)?
                };
                let mut root = draft.root;
                if let Some(keys) = a["selection"].as_array() {
                    let mut wanted: HashSet<String> = keys
                        .iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect();
                    fn expand(n: &Value, rows: &[Value], wanted: &mut HashSet<String>) {
                        if let Some(children) = n["children"].as_array() {
                            for child in children {
                                if wanted.insert(child["id"].as_str().unwrap().to_owned()) {
                                    expand(child, rows, wanted)
                                }
                            }
                        }
                        if let Some(refs) = n["include"].as_array() {
                            for key in refs.iter().filter_map(Value::as_str) {
                                if wanted.insert(key.to_owned())
                                    && let Some(item) = find_node(rows, key)
                                {
                                    expand(&item, rows, wanted)
                                }
                            }
                        }
                    }
                    let mut dependencies = HashSet::new();
                    for key in &wanted {
                        let item = find_node(&root, key).ok_or("select_import")?;
                        if item["type"] != "folder" {
                            expand(&item, &root, &mut dependencies)
                        }
                    }
                    wanted.extend(dependencies);
                    fn prune(nodes: &mut Vec<Value>, wanted: &HashSet<String>) {
                        nodes.retain_mut(|n| {
                            if let Some(c) = n.get_mut("children").and_then(Value::as_array_mut) {
                                prune(c, wanted);
                                if !c.is_empty() {
                                    return true;
                                }
                            }
                            wanted.contains(n["id"].as_str().unwrap())
                        })
                    }
                    prune(&mut root, &wanted);
                    if root.is_empty() {
                        return Err("select_import".into());
                    }
                }
                let mut seen = HashSet::new();
                visit(
                    &mut root,
                    &mut seen,
                    0,
                    if desktop {
                        Visit::Disable
                    } else {
                        Visit::WebImport
                    },
                )?;
                // Fresh IDs prevent a backup from binding to live groups or old drafts.
                let map: HashMap<_, _> = seen.into_iter().map(|key| (key, nonce())).collect();
                fn remap(nodes: &mut [Value], map: &HashMap<String, String>) {
                    for n in nodes {
                        n["id"] = json!(map[n["id"].as_str().unwrap()]);
                        if n["type"] == "remote" {
                            n["auto"] = json!(false);
                            n["ignore_certificate_errors"] = json!(false);
                        }
                        if let Some(include) = n["include"].as_array() {
                            n["include"] = json!(
                                include
                                    .iter()
                                    .filter_map(|v| map.get(v.as_str()?))
                                    .collect::<Vec<_>>()
                            );
                        }
                        if let Some(c) = n.get_mut("children").and_then(Value::as_array_mut) {
                            remap(c, map)
                        }
                    }
                }
                let mut ids = vec![];
                collect_content_ids(&root, &mut ids);
                for key in ids {
                    self.entries
                        .insert(map[&key].clone(), draft.contents[&key].clone());
                }
                remap(&mut root, &map);
                if a["replace"] == true {
                    if a["confirm"] != true {
                        return Err("move_current_profiles_to_trash".into());
                    }
                    self.trash.append(&mut self.root);
                    self.root = root;
                } else if let Some(folder) = a["folder"].as_str().filter(|f| !f.trim().is_empty()) {
                    append_import(
                        &mut self.root,
                        vec![
                            json!({"type":"folder","title":folder.trim(),"id":nonce(),"on":false,"children":root}),
                        ],
                    );
                } else if let Some(pid) = parent {
                    let path = path_of(&self.root, pid).ok_or("conflict")?;
                    let folder = node_at_mut(&mut self.root, &path).ok_or("conflict")?;
                    append_import(
                        folder["children"].as_array_mut().ok_or("parent_folder")?,
                        root,
                    );
                } else {
                    append_import(&mut self.root, root);
                }
            }
            _ => return Err("invalid_request: action".into()),
        }
        Ok(())
    }
}
#[derive(Serialize, Deserialize)]
struct Pending {
    // Older journals have no id. New writes always get a fresh one, even at the same rev.
    #[serde(default)]
    id: String,
    rev: u64,
    previous: Vec<u8>,
    expected: String,
}

#[derive(Debug, thiserror::Error)]
#[error("directory_locked: {0}")]
pub struct DirectoryLocked(std::fs::TryLockError);

#[derive(Debug, thiserror::Error)]
pub enum PersistAfterWrite {
    #[error("{0}")]
    RolledBack(String),
    #[error("rollback_failed: {0}")]
    Failed(String),
}

/// Work on a copy only. The source may also be the default directory that fails at startup.
pub fn repair_groups(source: &std::path::Path, destination: &std::path::Path) -> Result<()> {
    use crate::import::{GraphMode, GroupReference, validate_graph};
    use std::io::Write;
    let mut data = Data::read(&source.join("data.json"))?;
    // Validate a clone so the repaired copy retains unrelated DNS caches.
    data.clone().validate_structure()?;
    // Repair the graph as if all trashed items were restored, including cross-list links.
    let removed = validate_graph(
        &data.root,
        GraphMode::Repair {
            trash: &data.trash,
            max_passes: 4096,
        },
    )?;
    for GroupReference { group, member } in &removed {
        let node = [&mut data.root, &mut data.trash]
            .into_iter()
            .find_map(|tree| {
                let path = path_of(tree, group)?;
                node_at_mut(tree, &path)
            })
            .ok_or("invalid_reference")?;
        node["include"]
            .as_array_mut()
            .ok_or("invalid_reference")?
            .retain(|id| id != member);
    }
    if removed.is_empty() {
        return Err("没有发现循环引用，未创建副本".into());
    }
    // The budgeted plan already validated these exact cuts with trash restored.
    // Removing references preserves the structure checked before planning.
    let bytes = serde_json::to_vec(&data)?;
    fs::create_dir(destination)?;
    let mut output = fs::File::create_new(destination.join("data.json"))?;
    output.write_all(&bytes)?;
    output.sync_all()?;
    fn report_isolated(nodes: &[Value], location: &str) {
        for n in nodes {
            if n["type"] == "remote" && n["ca_removed"] == true {
                println!(
                    "副本中已隔离无效 CA，暂停刷新：{location} {} (ID {})",
                    n["title"], n["id"]
                );
            }
            if let Some(children) = n["children"].as_array() {
                report_isolated(children, location);
            }
        }
    }
    report_isolated(&data.root, "主列表");
    report_isolated(&data.trash, "回收站");
    for GroupReference { group, member } in removed {
        println!("移除循环引用 {group} -> {member}");
    }
    Ok(())
}

#[cfg_attr(not(any(feature = "desktop", test)), allow(dead_code))]
pub enum OpenMode<'a> {
    Startup,
    Existing,
    Copy(&'a Data),
}
impl Store {
    pub fn open(file: PathBuf, target: PathBuf, mode: OpenMode<'_>) -> Result<Self> {
        let file = file
            .parent()
            .ok_or("invalid_directory")?
            .canonicalize()?
            .join(file.file_name().ok_or("invalid_directory")?);
        let lock = fs::File::options()
            .read(true)
            .append(true)
            .create(true)
            .open(file.with_extension("lock"))?;
        lock.try_lock().map_err(DirectoryLocked)?;
        let mut data = match mode {
            OpenMode::Copy(source) => {
                if file.try_exists()? {
                    return Err("destination_exists".into());
                }
                source.clone()
            }
            OpenMode::Startup if !file.try_exists()? => Data::default(),
            _ => Data::read(&file)?,
        };
        data.validate()?;
        Ok(Self {
            file,
            target,
            data,
            _lock: lock,
            standalone_web: false,
            instance: nonce(),
            retry: HashMap::new(),
        })
    }
    pub fn persist(&self, data: &Data) -> Result<()> {
        let temp = self.file.with_extension("tmp");
        let bytes = serde_json::to_vec(data)?;
        let mut f = fs::File::create(&temp)?;
        use std::io::Write;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(temp, &self.file)?;
        Ok(())
    }
    #[cfg(feature = "desktop")]
    pub fn has_pending(&self) -> Result<bool> {
        Ok(self.pending()?.is_some())
    }
    fn pending(&self) -> Result<Option<Pending>> {
        let path = self.file.with_extension("pending");
        if !path.try_exists()? {
            return Ok(None);
        }
        let record: Pending = serde_json::from_slice(&fs::read(&path)?)?;
        if record.rev < self.data.rev || fs::read(&self.target).is_ok_and(|b| b == record.previous)
        {
            fs::remove_file(path)?;
            return Ok(None);
        }
        Ok(Some(record))
    }
    fn finish(&self) {
        if let Err(e) = fs::remove_file(self.file.with_extension("pending")) {
            eprintln!("无法清理恢复记录 {e}")
        }
    }
    pub(crate) fn draft_scope(&self) -> String {
        // FNV-1a over canonical native path bytes. The v1 prefix pins this storage format.
        #[cfg(windows)]
        let bytes = {
            use std::os::windows::ffi::OsStrExt;
            self.file
                .as_os_str()
                .encode_wide()
                .flat_map(u16::to_le_bytes)
        };
        #[cfg(not(windows))]
        let bytes = {
            use std::os::unix::ffi::OsStrExt;
            self.file.as_os_str().as_bytes().iter().copied()
        };
        let hash = bytes.fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        format!("v1-{hash:016x}")
    }
    fn previous_draft_scope(&self) -> String {
        // Read-only migration hint for clients that used the old toolchain-dependent keys.
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        self.file.hash(&mut hash);
        format!("{:016x}", hash.finish())
    }
    pub fn snapshot(&self) -> Result<Value> {
        let mut v = serde_json::to_value(&self.data)?;
        let pending = self.pending()?;
        v["pending"] = json!(pending.is_some());
        v["pendingId"] = json!(pending.map(|p| p.id));
        v["system"] = json!(write::read_system_hosts(&self.target)?);
        v["path"] = json!(self.target);
        v["draftScope"] = json!(self.draft_scope());
        v["standaloneWeb"] = json!(self.standalone_web);
        v["previousDraftScope"] = json!(self.previous_draft_scope());
        v["providers"] = json!(
            crate::dns::builtin_providers()
                .into_iter()
                .map(|p| (p.id, p.name))
                .collect::<HashMap<_, _>>()
        );
        v["inSync"] = json!(write::applied_content_matches_at(
            &self.target,
            &self.data.content(None)?,
            if self.data.overwrite {
                "overwrite"
            } else {
                "append"
            }
        ));
        v["preview"] = json!(self.data.content(None)?);
        Ok(v)
    }
    pub fn is_current(&self, a: &Value) -> bool {
        a["rev"].as_u64() == Some(self.data.rev)
            && a.get("draftScope")
                .is_none_or(|scope| scope == &self.draft_scope())
    }
    pub fn change(&mut self, a: &Value, desktop: bool) -> Result<bool> {
        if !self.is_current(a) {
            return Err("conflict".into());
        }
        if let Some(record) = self.pending()? {
            if a["pendingId"].as_str() != Some(record.id.as_str()) {
                return Err("conflict".into());
            }
            match a["action"].as_str() {
                Some("restorePending") => write::restore_at(
                    &self.target,
                    &hosts_text::decode_system(&record.previous)?,
                    &record.expected,
                    Some(&record.previous),
                )?,
                Some("acceptPending") if a["confirm"] == true => {}
                _ => return Err("a_write_was_interrupted_check".into()),
            }
            fs::remove_file(self.file.with_extension("pending"))?;
            return Ok(false);
        }
        let mut next = self.data.clone();
        next.edit(a, desktop)?;
        next.validate()?;
        next.rev = next.rev.checked_add(1).ok_or("invalid_version")?;
        let text = next.content(None)?;
        if a["action"] == "apply" && selected_source_ids(&next.root).is_empty() {
            return Err("no_enabled_profiles".into());
        }
        let apply = a["action"] != "import"
            && (a["action"] == "apply"
                || a["action"] == "toggle"
                || text != self.data.content(None)?
                || selected_source_ids(&next.root) != selected_source_ids(&self.data.root));
        let mut written = None;
        if apply {
            if next.overwrite
                && a["confirm"] != true
                && (a["action"] != "refresh" || text.is_empty())
            {
                return Err("overwrite_mode_may_replace_the".into());
            }
            let out = write::apply_recorded(
                &self.target,
                &text,
                if next.overwrite {
                    "overwrite"
                } else {
                    "append"
                },
                &self.file.with_extension("backups"),
                |previous, expected| {
                    let journal = self.file.with_extension("pending");
                    let tmp = self.file.with_extension("writing");
                    let mut f = fs::File::create(&tmp)?;
                    serde_json::to_writer(
                        &mut f,
                        &Pending {
                            id: nonce(),
                            rev: self.data.rev,
                            previous: previous.to_vec(),
                            expected: expected.into(),
                        },
                    )?;
                    f.sync_all()?;
                    drop(f);
                    fs::rename(tmp, journal)
                },
            )?;
            if !out.unchanged {
                if !next.no_history {
                    next.history.insert(
                        0,
                        json!({"date":chrono::Utc::now().to_rfc3339(),"text":out.previous_content}),
                    );
                    let limit = next.history_limit.unwrap_or(50);
                    if limit > 0 {
                        next.history.truncate(limit);
                    }
                }
                written = Some(out);
            }
        }
        if let Err(e) = self.persist(&next) {
            if let Some(out) = written {
                write::restore_at(
                    &self.target,
                    &out.previous_content,
                    &out.new_content,
                    Some(&out.previous_bytes),
                )
                .map_err(|r| PersistAfterWrite::Failed(format!("{e} / {r}")))?;
                self.finish();
                return Err(PersistAfterWrite::RolledBack(e.to_string()).into());
            }
            return Err(e);
        }
        if let Some(id) = a["id"].as_str()
            && self.retry.contains_key(id)
        {
            let target_changed = a["action"] == "update"
                && find_node(&self.data.root, id)
                    .zip(find_node(&next.root, id))
                    .is_some_and(|(old, new)| !crate::remote::same_target(&old, &new));
            if target_changed || a["action"] == "refresh" {
                self.retry.remove(id);
            }
        }
        self.data = next;
        if written.is_some() {
            self.finish()
        }
        Ok(written.is_some())
    }
}
