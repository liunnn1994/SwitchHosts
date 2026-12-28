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
#[serde(default)]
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
    single: bool,
    dedup: bool,
    overwrite: bool,
}
pub struct Store {
    pub file: PathBuf,
    pub target: PathBuf,
    pub data: Data,
}

fn visit(nodes: &mut [Value], seen: &mut HashSet<String>, depth: u32, disable: bool) -> Result<()> {
    if depth > 32 {
        return Err("文件夹层级过深".into());
    }
    for n in nodes {
        let id = n["id"].as_str().ok_or("ID 无效")?;
        if id.is_empty() || id == "0" || n["is_sys"] == true || !seen.insert(id.into()) {
            return Err("重复或保留的 ID".into());
        }
        if disable {
            n["on"] = json!(false)
        }
        if n["title"].as_str().is_none_or(|s| s.trim().is_empty()) {
            return Err("请输入名称".into());
        }
        if n["type"] == "folder" {
            visit(
                n["children"].as_array_mut().ok_or("文件夹格式错误")?,
                seen,
                depth + 1,
                disable,
            )?;
        } else if n.get("children").is_some()
            || !matches!(n["type"].as_str(), Some("local" | "remote" | "group"))
        {
            return Err("条目类型无效".into());
        }
        if n["type"] == "remote" && n["source"] != "domain" {
            remote_url(n)?;
        }
        if n["type"] == "group"
            && !n["include"]
                .as_array()
                .is_some_and(|ids| ids.iter().all(Value::is_string))
        {
            return Err("组合格式错误".into());
        }
    }
    Ok(())
}
pub fn remote_url(n: &Value) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(n["url"].as_str().ok_or("缺少订阅地址")?)?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 HTTP(S) 订阅".into());
    }
    Ok(url)
}

fn stamp(node: &mut serde_json::Map<String, Value>, a: &Value) {
    let now = chrono::Utc::now();
    node.insert("last_refresh".into(), json!(now.to_rfc3339()));
    node.insert("last_refresh_ms".into(), json!(now.timestamp_millis()));
    node.insert("auto".into(), json!(true));
    for key in ["domain_results", "domain_refresh_status"] {
        if !a[key].is_null() {
            node.insert(key.into(), a[key].clone());
        } else {
            node.remove(key);
        }
    }
}
impl Data {
    pub fn queued_refresh_rev(&self, id: &str, stamp: &Value) -> Option<u64> {
        let n = find_node(&self.root, id)?;
        (n["type"] == "remote" && n["auto"] == true && n["last_refresh"] == *stamp)
            .then_some(self.rev)
    }

    fn content(&self, id: Option<&str>) -> Result<String> {
        let mut text = source_ids(&self.root, id)
            .into_iter()
            .map(|i| {
                self.entries
                    .get(&i)
                    .map(|s| hosts_text::normalize(s))
                    .ok_or("条目内容缺失")
            })
            .collect::<std::result::Result<Vec<_>, _>>()?
            .join("\n\n");
        if self.dedup && id.is_none() {
            text = remove_duplicate_records_pass(&text)
        }
        Ok(text)
    }
    pub fn validate(&mut self) -> Result<()> {
        let mut seen = HashSet::new();
        visit(&mut self.root, &mut seen, 0, false)?;
        visit(&mut self.trash, &mut seen, 0, false)?;
        let mut ids = vec![];
        collect_content_ids(&self.root, &mut ids);
        collect_content_ids(&self.trash, &mut ids);
        for id in ids {
            hosts_text::validate_system_text(self.entries.get(&id).ok_or("备份缺少源文件")?)?
        }
        self.entries.retain(|id, _| seen.contains(id));
        Ok(())
    }
    pub fn backup(&self) -> Value {
        fn strip_missing(nodes: &mut [Value], ids: &HashSet<String>) {
            for n in nodes {
                if let Some(refs) = n.get_mut("include").and_then(Value::as_array_mut) {
                    refs.retain(|id| id.as_str().is_some_and(|s| ids.contains(s)))
                }
                if let Some(children) = n.get_mut("children").and_then(Value::as_array_mut) {
                    strip_missing(children, ids)
                }
            }
        }
        let mut root = self.root.clone();
        let mut live = HashSet::new();
        visit(&mut root, &mut live, 0, false).expect("validated tree");
        strip_missing(&mut root, &live);
        let mut ids = vec![];
        collect_content_ids(&self.root, &mut ids);
        let entries: HashMap<_, _> = ids.iter().map(|i| (i, &self.entries[i])).collect();
        json!({"format":"switchhosts-backup","schemaVersion":1,"version":[5,0,0,0],"exportedAt":chrono::Utc::now().to_rfc3339(),"manifest":{"format":"switchhosts-data","schemaVersion":1,"root":root},"entries":entries,"trashcan":{"format":"switchhosts-trashcan","schemaVersion":1,"items":[]}})
    }
    fn edit(&mut self, a: &Value) -> Result<()> {
        let id = a["id"].as_str().unwrap_or("");
        let action = a["action"].as_str().ok_or("缺少操作")?;
        let parent = a["parent"].as_str().filter(|s| !s.is_empty());
        let get = |nodes: &[Value]| find_node(nodes, id).ok_or("找不到条目");
        if let Some(d) = a.get("draft").filter(|v| v.is_object()) {
            if !matches!(action, "apply" | "save" | "toggle") {
                return Err("操作不支持草稿".into());
            }
            let key = d["id"].as_str().ok_or("草稿 ID 无效")?;
            if find_node(&self.root, key).ok_or("源已删除")?["type"] != "local"
                || self.entries.get(key).map(String::as_str) != d["base"].as_str()
            {
                return Err("源已更改，请保留草稿或重新加载".into());
            }
            self.entries
                .insert(key.into(), d["text"].as_str().ok_or("无效草稿")?.into());
        }
        match action {
            "apply" | "save" => {}
            "toggle" => {
                get(&self.root)?;
                set_on_state_of_item(
                    &mut self.root,
                    id,
                    a["on"].as_bool().ok_or("开关值无效")?,
                    if self.single { 1 } else { 2 },
                    true,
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
                        stamp(n.as_object_mut().ok_or("远程源无效")?, a);
                        self.entries
                            .insert(key.clone(), a["text"].as_str().ok_or("获取失败")?.into());
                    }
                    Some("group") => n["include"] = a["include"].clone(),
                    Some("folder") => {
                        if new {
                            n["children"] = json!([])
                        }
                        n["folder_mode"] = json!(a["folder_mode"].as_u64().unwrap_or(0));
                    }
                    _ => return Err("未知类型".into()),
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
                    && find_node(&self.root, pid).ok_or("无效的父文件夹")?["type"] != "folder"
                {
                    return Err("请选择文件夹".into());
                }
                insert_node(&mut self.root, n, parent);
            }
            "move" => {
                let target = a["target"].as_str().ok_or("缺少目标位置")?;
                let position = a["position"].as_str().ok_or("缺少移动方式")?;
                let mut paths = a["ids"]
                    .as_array()
                    .ok_or("缺少条目")?
                    .iter()
                    .map(|value| {
                        path_of(&self.root, value.as_str()?)
                            .map(|path| (path, value.as_str().unwrap()))
                    })
                    .collect::<Option<Vec<_>>>()
                    .ok_or("找不到条目")?;
                if paths.is_empty() {
                    return Err("请选择条目".into());
                }
                paths.sort_unstable();
                let mut moving = Vec::new();
                let mut previous = None;
                for (path, id) in paths {
                    if previous
                        .as_ref()
                        .is_some_and(|p: &Vec<usize>| path.starts_with(p))
                    {
                        continue;
                    }
                    moving.push(remove_node(&mut self.root, id).ok_or("找不到条目")?.0);
                    previous = Some(path);
                }
                // Resolve after removal so self-drops and moves into descendants fail atomically.
                let mut path = path_of(&self.root, target).ok_or("无效的移动位置")?;
                if position == "inside" {
                    if node_at(&self.root, &path).unwrap()["type"] != "folder" {
                        return Err("请选择文件夹".into());
                    }
                    for node in moving {
                        insert_node(&mut self.root, node, Some(target))
                    }
                } else {
                    let index = path.pop().unwrap()
                        + match position {
                            "before" => 0,
                            "after" => 1,
                            _ => return Err("无效的移动方式".into()),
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
                let mut path = path_of(&self.root, id).ok_or("找不到条目")?;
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
                let path = path_of(&self.root, id).ok_or("找不到条目")?;
                let n = node_at_mut(&mut self.root, &path).unwrap();
                if n["type"] != "remote" {
                    return Err("仅能刷新远程源".into());
                }
                stamp(n.as_object_mut().ok_or("远程源无效")?, a);
                self.entries
                    .insert(id.into(), a["text"].as_str().ok_or("获取失败")?.into());
            }
            "replace" => {
                let replacements = a["entries"].as_object().ok_or("无效的替换内容")?;
                for (key, value) in replacements {
                    if find_node(&self.root, key).ok_or("条目已删除")?["type"] != "local" {
                        return Err("仅可替换本地条目".into());
                    }
                    self.entries.insert(
                        key.to_owned(),
                        value.as_str().ok_or("无效的替换内容")?.into(),
                    );
                }
            }
            "emptyTrash" => {
                if a["confirm"] != true {
                    return Err("请确认清空回收站".into());
                }
                self.trash.clear()
            }
            "deleteMany" => {
                let keys = a["ids"].as_array().ok_or("缺少选择")?;
                for key in keys {
                    if let Some((mut n, parent)) =
                        remove_node(&mut self.root, key.as_str().ok_or("选择无效")?)
                    {
                        n["previous_parent"] = json!(parent);
                        self.trash.push(n)
                    }
                }
            }
            "delete" => {
                let (mut n, parent) = remove_node(&mut self.root, id).ok_or("找不到条目")?;
                n["previous_parent"] = json!(parent);
                self.trash.push(n)
            }
            "restore" | "purge" => {
                let i = self
                    .trash
                    .iter()
                    .position(|n| n["id"] == id)
                    .ok_or("回收站无此条目")?;
                let mut n = self.trash.remove(i);
                if action == "restore" {
                    let pid = n
                        .as_object_mut()
                        .unwrap()
                        .remove("previous_parent")
                        .unwrap_or_default();
                    visit(std::slice::from_mut(&mut n), &mut HashSet::new(), 0, true)?;
                    insert_node(&mut self.root, n, pid.as_str());
                }
            }
            "settings" => {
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
                    return Err("不支持的 DNS 服务".into());
                }
                crate::dns::provider_by_id(&self.dns, &self.custom).map_err(|e| e.to_string())?;
            }
            "recording" => {
                let limit = a["limit"]
                    .as_u64()
                    .filter(|n| (1..=1000).contains(n))
                    .ok_or("历史上限应为 1 到 1000")? as usize;
                if limit < self.history.len() && a["confirm"] != true {
                    return Err("请确认裁剪历史记录".into());
                }
                self.history_limit = Some(limit);
                self.no_history = a["disabled"] == true;
                self.history.truncate(limit);
            }
            "deleteHistory" | "deleteCommand" => {
                let records = if action == "deleteHistory" {
                    &mut self.history
                } else {
                    &mut self.commands
                };
                let i = a["index"].as_u64().ok_or("缺少历史序号")? as usize;
                if i >= records.len() {
                    return Err("历史已改变".into());
                }
                records.remove(i);
            }
            "clearCommands" => self.commands.clear(),
            "clearHistory" => self.history.clear(),
            "import" => {
                let draft = crate::import::parse(&serde_json::to_vec(&a["backup"])?)?;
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
                    for key in wanted.clone() {
                        expand(
                            &find_node(&root, &key).ok_or("无效选择")?,
                            &root,
                            &mut wanted,
                        )
                    }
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
                        return Err("请选择要导入的配置".into());
                    }
                }
                let mut seen = HashSet::new();
                visit(&mut root, &mut seen, 0, true)?;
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
                        return Err("请确认替换配置".into());
                    }
                    self.trash.append(&mut self.root);
                    self.root = root;
                } else if let Some(folder) = a["folder"].as_str().filter(|f| !f.trim().is_empty()) {
                    self.root.push(json!({"type":"folder","title":folder,"id":nonce(),"on":false,"children":root}));
                } else if let Some(pid) = parent {
                    if find_node(&self.root, pid).ok_or("找不到文件夹")?["type"] != "folder" {
                        return Err("目标不是文件夹".into());
                    }
                    for n in root {
                        insert_node(&mut self.root, n, Some(pid));
                    }
                } else {
                    self.root.extend(root);
                }
            }
            _ => return Err("未知操作".into()),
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

impl Store {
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
    pub fn snapshot(&self) -> Result<Value> {
        let mut v = serde_json::to_value(&self.data)?;
        let pending = self.pending()?;
        v["pending"] = json!(pending.is_some());
        v["pendingId"] = json!(pending.map(|p| p.id));
        v["system"] = json!(write::read_system_hosts(&self.target)?);
        v["path"] = json!(self.target);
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
    pub fn change(&mut self, a: &Value) -> Result<bool> {
        if a["rev"].as_u64() != Some(self.data.rev) {
            return Err("配置已改变，请刷新后重试".into());
        }
        if let Some(record) = self.pending()? {
            if a["pendingId"].as_str() != Some(record.id.as_str()) {
                return Err("恢复记录已改变，请同步后重试".into());
            }
            match a["action"].as_str() {
                Some("restorePending") => write::restore_at(
                    &self.target,
                    &hosts_text::decode_system(&record.previous)?,
                    &record.expected,
                    Some(&record.previous),
                )?,
                Some("acceptPending") if a["confirm"] == true => {}
                _ => return Err("有未完成的写入，请先确认系统 hosts".into()),
            }
            fs::remove_file(self.file.with_extension("pending"))?;
            return Ok(false);
        }
        let mut next = self.data.clone();
        next.edit(a)?;
        next.validate()?;
        next.rev += 1;
        let text = next.content(None)?;
        if a["action"] == "apply" && selected_source_ids(&next.root).is_empty() {
            return Err("没有启用的源，已保留系统文件".into());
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
                return Err("请先确认覆盖系统 hosts".into());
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
                    next.history.truncate(next.history_limit.unwrap_or(30));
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
                .map_err(|r| format!("保存失败 {e}，回滚失败 {r}"))?;
                self.finish();
            }
            return Err(e);
        }
        self.data = next;
        if written.is_some() {
            self.finish()
        }
        Ok(written.is_some())
    }
}
