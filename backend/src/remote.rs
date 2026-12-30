use crate::{Service, dns, hosts_text, model::*, tree};
use serde_json::{Value, json};
use std::time::Duration;

const MAX_SUBSCRIPTION_BYTES: usize = 32 * 1024 * 1024;

pub fn certificates(node: &Value) -> Result<Vec<reqwest::Certificate>> {
    use rustls::pki_types::{CertificateDer, pem::PemObject};
    const INVALID: &str = "invalid_certificate";
    const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const END: &str = "-----END CERTIFICATE-----";
    let Some(raw) = node.get("custom_ca_pem") else {
        return Ok(vec![]);
    };
    let pem = raw.as_str().ok_or(INVALID)?;
    if pem.len() > 65536 {
        return Err(INVALID.into());
    }
    let mut rest = pem.trim();
    let mut certs = Vec::new();
    let mut roots = rustls::RootCertStore::empty();
    // A PEM scanner alone skips unknown blocks, including private keys.
    while !rest.is_empty() {
        let (body, tail) = rest
            .strip_prefix(BEGIN)
            .and_then(|s| s.split_once(END))
            .ok_or(INVALID)?;
        let body: String = body.split_whitespace().collect();
        if !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        {
            return Err(INVALID.into());
        }
        let block = format!("{BEGIN}\n{body}\n{END}\n");
        let der = CertificateDer::from_pem_slice(block.as_bytes()).map_err(|_| INVALID)?;
        let cert = reqwest::Certificate::from_der(&der).map_err(|_| INVALID)?;
        roots.add(der).map_err(|_| INVALID)?;
        certs.push(cert);
        rest = tail.trim_start();
    }
    Ok(certs)
}

pub fn domains(n: &Value) -> Result<Vec<String>> {
    let mut result = vec![];
    let list = match n.get("domains") {
        Some(value) => value.as_array().ok_or("invalid_domain")?.as_slice(),
        None => std::slice::from_ref(&n["url"]),
    };
    let mut seen = std::collections::HashSet::new();
    for raw in list {
        let text = raw.as_str().ok_or("invalid_domain")?.trim();
        if text.is_empty() {
            continue;
        }
        let domain = dns::extract_domain(text).ok_or("invalid_domain")?;
        if seen.insert(domain.clone()) {
            if result.len() == dns::MAX_DOMAINS {
                return Err("one_domain_or_url_per".into());
            }
            result.push(domain);
        }
    }
    if result.is_empty() {
        return Err("one_domain_or_url_per".into());
    }
    Ok(result)
}

pub fn same_target(old: &Value, new: &Value) -> bool {
    match (old["source"] == "domain", new["source"] == "domain") {
        (true, true) => domains(old).ok() == domains(new).ok(),
        (false, false) => {
            fn pem(node: &Value) -> &str {
                node["custom_ca_pem"].as_str().unwrap_or("").trim()
            }
            old["url"] == new["url"]
                && pem(old) == pem(new)
                && (old["ignore_certificate_errors"] == true)
                    == (new["ignore_certificate_errors"] == true)
        }
        _ => false,
    }
}

type Failure = Box<dyn std::error::Error + Send + Sync>;
#[derive(Debug, thiserror::Error)]
pub enum RefreshError {
    #[error("conflict")]
    Changed,
    #[error("invalid_subscription")]
    InvalidUrl,
    #[error(transparent)]
    Fetch(Failure),
    #[error(transparent)]
    Storage(Failure),
    #[error(transparent)]
    Apply(Failure),
    #[error(transparent)]
    RolledBack(Failure),
    #[error(transparent)]
    RollbackFailed(Failure),
    #[error("{source}")]
    Snapshot {
        source: Failure,
        changed: bool,
        data: Value,
    },
}

impl Service {
    pub async fn refresh_one(
        &self,
        mut a: Value,
        desktop: bool,
        expected: Option<&str>,
    ) -> std::result::Result<(Value, bool), RefreshError> {
        use RefreshError::*;
        let (instance, download) = {
            let store = self.store.lock().await;
            if expected.is_some_and(|key| key != store.instance) || !store.is_current(&a) {
                return Err(Changed);
            }
            let node =
                tree::find_node(&store.data.root, a["id"].as_str().unwrap_or("")).ok_or(Changed)?;
            if node["type"] != "remote"
                || (node["source"] != "domain" && remote_url(&node).is_err())
            {
                return Err(InvalidUrl);
            }
            (store.instance.clone(), Download::new(&store, node))
        };
        download.fetch(&mut a, desktop).await.map_err(Fetch)?;
        // Existing caches may predate LF normalization.
        let changed = if download.old_content.contains('\r') {
            a["text"] != hosts_text::normalize_line_endings(&download.old_content)
        } else {
            a["text"] != download.old_content
        };
        let mut store = self.store.lock().await;
        if store.instance != instance {
            return Err(Changed);
        }
        if !store.is_current(&a) {
            if !download.still_current(&store.data) {
                return Err(Changed);
            }
            a["rev"] = json!(store.data.rev);
        }
        let id = a["id"].as_str().ok_or(Changed)?;
        self.commit(&mut store, &a, desktop)
            .await
            .map_err(|error| match error.downcast_ref::<PersistAfterWrite>() {
                Some(PersistAfterWrite::RolledBack(_)) => RolledBack(error),
                Some(PersistAfterWrite::Failed(_)) => RollbackFailed(error),
                None if error.is::<crate::hosts_apply::error::HostsApplyError>() => Apply(error),
                None => Storage(error),
            })?;
        store
            .snapshot()
            .map(|snapshot| (snapshot, changed))
            .map_err(|source| Snapshot {
                source,
                changed,
                data: tree::find_node(&store.data.root, id).unwrap_or_default(),
            })
    }

    pub async fn refresh(&self) {
        let desktop = !self.store.lock().await.standalone_web;
        self.refresh_batch(desktop, true).await;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            self.refresh_batch(desktop, false).await;
        }
    }
    pub async fn refresh_batch(&self, desktop: bool, startup: bool) {
        fn allowed(node: &Value, desktop: bool) -> bool {
            desktop
                || node["source"] == "domain"
                || remote_url(node).is_ok_and(|u| u.scheme() != "file")
        }
        fn due(list: &[Value], ids: &mut Vec<(String, Value)>, startup: bool, desktop: bool) {
            for node in list {
                if let Some(stamp) = due_stamp(node, startup)
                    && allowed(node, desktop)
                {
                    ids.push((node["id"].as_str().unwrap().into(), stamp.clone()));
                }
                if let Some(children) = node["children"].as_array() {
                    due(children, ids, startup, desktop);
                }
            }
        }
        let mut ids = vec![];
        let instance = {
            let store = self.store.lock().await;
            if startup && !store.data.startup {
                return;
            }
            due(&store.data.root, &mut ids, startup, desktop);
            store.instance.clone()
        };
        for (id, stamp) in ids {
            let (rev, requested) = {
                let store = self.store.lock().await;
                if store.instance != instance {
                    return;
                }
                if store
                    .retry
                    .get(&id)
                    .is_some_and(|time| time.elapsed().as_secs() < 60)
                {
                    continue;
                }
                let Some(node) = store.data.queued_refresh(&id, &stamp, startup) else {
                    continue;
                };
                if !allowed(&node, desktop) {
                    continue;
                }
                (store.data.rev, node)
            };
            let action = json!({"action":"refresh","id":id,"rev":rev});
            match self.refresh_one(action, desktop, Some(&instance)).await {
                Ok(_) | Err(RefreshError::Changed) => {}
                Err(error) => {
                    let mut store = self.store.lock().await;
                    if store.instance != instance {
                        return;
                    }
                    // Unrelated edits must not cancel backoff for the same attempt.
                    if store
                        .data
                        .queued_refresh(&id, &stamp, startup)
                        .is_some_and(|current| same_target(&requested, &current))
                    {
                        store.retry.insert(id.clone(), std::time::Instant::now());
                    }
                    eprintln!("订阅更新失败 {id} {error}");
                }
            }
        }
    }
}

pub struct Download {
    node: Value,
    old_content: String,
    overwrite: bool,
    proxy: String,
    provider: String,
    custom: String,
}
impl Download {
    pub fn new(store: &Store, node: Value) -> Self {
        let data = &store.data;
        let old_content = node["id"]
            .as_str()
            .and_then(|id| data.entries.get(id))
            .cloned()
            .unwrap_or_default();
        Self {
            node,
            old_content,
            overwrite: data.overwrite,
            proxy: data.proxy.clone(),
            provider: data.dns.clone(),
            custom: data.custom.clone(),
        }
    }
    fn still_current(&self, data: &Data) -> bool {
        let Some(id) = self.node["id"].as_str() else {
            return false;
        };
        let Some(current) = tree::find_node(&data.root, id) else {
            return false;
        };
        current["type"] == "remote"
            && self.overwrite == data.overwrite
            && same_target(&self.node, &current)
            && self.proxy == data.proxy
            && (current["source"] != "domain"
                || (self.provider == data.dns && self.custom == data.custom))
            && data.entries.get(id) == Some(&self.old_content)
            && [
                "auto",
                "refresh_interval",
                "last_attempt",
                "last_attempt_ms",
                "last_refresh",
                "last_refresh_ms",
                "domain_results",
            ]
            .iter()
            .all(|key| self.node[*key] == current[*key])
    }

    pub async fn fetch(&self, a: &mut Value, desktop: bool) -> Result<()> {
        let Self {
            node,
            old_content,
            proxy,
            provider,
            custom,
            ..
        } = self;
        if node["ca_removed"] == true {
            return Err("ca_removed".into());
        }
        let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
        if !proxy.is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(proxy)?)
        }
        if node["source"] == "domain" {
            let names = domains(node)?;
            let provider = dns::provider_by_id(
                if provider.is_empty() {
                    "alidns"
                } else {
                    provider
                },
                custom,
            )
            .map_err(|e| e.code())?;
            let cached = dns::cached_domain_results(node, &names, old_content);
            let attempts = dns::resolve_domains(&builder.build()?, &provider, &names).await;
            let now = chrono::Utc::now();
            let results = dns::merge_domain_results(
                &names,
                attempts,
                &cached,
                &now.to_rfc3339(),
                now.timestamp_millis(),
            );
            let status = dns::domain_refresh_status(&results);

            a["domains"] = json!(names);
            a["domain_results"] = json!(results);
            a["domain_refresh_status"] = json!(status);
            a["text"] = json!(dns::build_batch_hosts_content(&results, &provider.label));
            return Ok(());
        }
        let url = remote_url(node)?;
        if url.scheme() == "file" {
            if !desktop || a["action"] != "refresh" {
                return Err("desktop_only".into());
            }
            use tokio::io::AsyncReadExt;
            let path = url.to_file_path().map_err(|_| "invalid_file_url")?;
            let raw = node["url"].as_str().ok_or("invalid_file_url")?;
            // Match URL serialization of Unicode without hiding raw spaces or normalized dot paths.
            let encoded: std::borrow::Cow<'_, str> =
                percent_encoding::utf8_percent_encode(raw, &percent_encoding::AsciiSet::EMPTY)
                    .into();
            let parsed = url.as_str();
            if url.query().is_some()
                || url.fragment().is_some()
                || url.path().contains("//")
                || (!encoded.eq_ignore_ascii_case(parsed)
                    && !encoded.eq_ignore_ascii_case(&parsed.replacen(
                        "file://",
                        "file://localhost",
                        1,
                    )))
            {
                return Err("invalid_file_url".into());
            }
            for escape in url.path().split('%').skip(1) {
                let hex = escape.get(..2).ok_or("invalid_file_url")?;
                if !hex.bytes().all(|b| b.is_ascii_hexdigit())
                    || matches!(hex, "00" | "2f" | "2F")
                    || (cfg!(windows) && matches!(hex, "5c" | "5C"))
                {
                    return Err("invalid_file_url".into());
                }
            }
            #[cfg(windows)]
            if path.components().any(|part| {
                part.as_os_str()
                    .to_str()
                    .is_some_and(|name| name.ends_with([' ', '.']))
            }) {
                return Err("invalid_file_url".into());
            }
            // url 2.5.9 appends a drive separator even to Unix names like "rules:" or "rules|".
            #[cfg(unix)]
            let path = if url.path().ends_with('/') {
                path.as_path()
            } else {
                path.components().as_path()
            };
            // Probe the original spelling, including mixed Unicode and percent escapes.
            for (name, decoded) in raw.rsplit('/').zip(path.ancestors()) {
                if name.contains('%')
                    && (name.len() <= 255 || (cfg!(windows) && name.encode_utf16().count() <= 255))
                    && tokio::fs::try_exists(decoded.with_file_name(name)).await?
                {
                    return Err("invalid_file_url".into());
                }
            }
            if !tokio::fs::metadata(&path).await?.is_file() {
                return Err("choose_file".into());
            }
            let mut bytes = Vec::new();
            tokio::fs::File::open(path)
                .await?
                .take(MAX_SUBSCRIPTION_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .await?;
            if bytes.len() > MAX_SUBSCRIPTION_BYTES {
                return Err("subscription_too_large".into());
            }
            return set_content(a, bytes);
        }
        if node["ignore_certificate_errors"] == true {
            builder = builder.danger_accept_invalid_certs(true)
        } else {
            for cert in certificates(node)? {
                builder = builder.add_root_certificate(cert);
            }
        }
        let mut response = builder.build()?.get(url).send().await?.error_for_status()?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status()).into());
        }
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await? {
            if bytes.len() + chunk.len() > MAX_SUBSCRIPTION_BYTES {
                return Err("subscription_too_large".into());
            }
            bytes.extend_from_slice(&chunk)
        }
        set_content(a, bytes)
    }
}
fn set_content(a: &mut Value, bytes: Vec<u8>) -> Result<()> {
    let text = String::from_utf8(bytes)?;
    let text = text.trim_start_matches('\u{feff}');
    hosts_text::validate_system_text(text)?;
    let body = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if body.is_empty() || body.starts_with('<') {
        return Err("invalid_subscription".into());
    }
    a["text"] = Value::String(hosts_text::normalize_line_endings(text));
    Ok(())
}
