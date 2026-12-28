use crate::{Service, dns, hosts_text, model::*, tree};
use serde_json::{Value, json};
use std::time::Duration;

pub fn domains(n: &Value) -> Result<Vec<String>> {
    let mut result = vec![];
    let list = match n["domains"].as_array() {
        Some(v) => v
            .iter()
            .map(|v| v.as_str().ok_or("域名无效"))
            .collect::<std::result::Result<Vec<_>, _>>()?,
        None => vec![n["url"].as_str().ok_or("缺少域名")?],
    };
    for raw in list {
        let text = raw.trim().to_ascii_lowercase();
        if text.is_empty() {
            continue;
        }
        let domain = if text.contains("://") {
            reqwest::Url::parse(&text)?
                .host_str()
                .ok_or("缺少域名")?
                .to_owned()
        } else {
            text
        };
        if !dns::is_valid_domain(&domain) {
            return Err(format!("无效域名 {domain}").into());
        }
        if !result.contains(&domain) {
            result.push(domain)
        }
    }
    if result.is_empty() || result.len() > dns::MAX_DOMAINS {
        return Err("请输入 1 到 100 个域名".into());
    }
    Ok(result)
}

impl Service {
    pub async fn fetch(&self, a: &mut Value) -> Result<()> {
        let (node, old_content, proxy, provider, custom) = {
            let s = self.store.lock().await;
            if a["action"] != "fetchBackup" && a["rev"] != s.data.rev {
                return Err("配置已改变，请刷新后重试".into());
            }
            let id = a["id"].as_str().unwrap_or("");
            let old = tree::find_node(&s.data.root, id);
            let node = if a["action"] == "refresh" {
                old.ok_or("找不到订阅")?
            } else {
                a.clone()
            };
            (
                node,
                s.data.entries.get(id).cloned().unwrap_or_default(),
                s.data.proxy.clone(),
                s.data.dns.clone(),
                s.data.custom.clone(),
            )
        };
        let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
        if !proxy.is_empty() {
            builder = builder.proxy(reqwest::Proxy::all(proxy)?)
        }
        if node["source"] == "domain" {
            let names = domains(&node)?;
            let provider = dns::provider_by_id(
                if provider.is_empty() {
                    "alidns"
                } else {
                    &provider
                },
                &custom,
            )
            .map_err(|e| e.to_string())?;
            let cached = dns::cached_domain_results(&node, &names, &old_content);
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
            if status == "failed" && results.iter().all(|r| r.ips.is_empty()) {
                return Err("没有成功解析的域名".into());
            }
            a["domains"] = json!(names);
            a["domain_results"] = json!(results);
            a["domain_refresh_status"] = json!(status);
            a["text"] = json!(dns::build_batch_hosts_content(&results, &provider.label));
            return Ok(());
        }
        if let Some(pem) = node["custom_ca_pem"]
            .as_str()
            .filter(|p| !p.trim().is_empty())
        {
            if pem.len() > 65536 {
                return Err("证书超过 64 KiB".into());
            }
            let certs = reqwest::Certificate::from_pem_bundle(pem.as_bytes())?;
            if certs.is_empty() {
                return Err("CA 证书格式错误".into());
            }
            for c in certs {
                builder = builder.add_root_certificate(c)
            }
        }
        if node["ignore_certificate_errors"] == true {
            builder = builder.danger_accept_invalid_certs(true)
        }
        let mut response = builder
            .build()?
            .get(remote_url(&node)?)
            .send()
            .await?
            .error_for_status()?;
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await? {
            if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
                return Err("订阅超过 32 MiB".into());
            }
            bytes.extend_from_slice(&chunk)
        }
        let text = String::from_utf8(bytes)?;
        hosts_text::validate_system_text(&text)?;
        if text.trim().is_empty() || text.trim_start().starts_with('<') {
            return Err("订阅为空或返回 HTML".into());
        }
        a["text"] = json!(text);
        Ok(())
    }
}
