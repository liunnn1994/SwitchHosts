use super::*;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use std::{
    collections::BTreeSet,
    net::{IpAddr, SocketAddr},
};
use tokio::net::TcpListener;

pub const PORT: u16 = 39861;
#[derive(Default, serde::Serialize, serde::Deserialize)]
pub struct Settings {
    pub hosts: Vec<String>,
    pub allow: Vec<String>,
    pub hashes: Vec<String>,
}

pub fn names(text: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for name in text
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
    {
        let name = if let Ok(ip) = name.parse::<IpAddr>() {
            if ip.is_unspecified() || ip.is_multicast() || ip.to_canonical().is_unspecified() {
                return Err("请指定具体的单播 IP".into());
            }
            ip.to_string()
        } else {
            if name.len() > 253
                || name.split('.').any(|s| {
                    s.is_empty()
                        || s.len() > 63
                        || s.starts_with('-')
                        || s.ends_with('-')
                        || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
                || !name.bytes().any(|b| b.is_ascii_alphabetic())
            {
                return Err(format!("无效的 IP 或域名 {name}").into());
            }
            name.to_ascii_lowercase()
        };
        if !out.contains(&name) {
            out.push(name)
        }
    }
    Ok(out)
}

pub fn parse(args: impl Iterator<Item = String>) -> Result<(bool, Option<Settings>)> {
    let mut settings = Settings::default();
    let (mut web, mut sandbox, mut passwords) = (false, false, Vec::new());
    let mut args = args;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--web" => web = true,
            "--sandbox" => sandbox = true,
            "--web-host" | "--web-allow" => {
                let list = names(&args.next().ok_or("缺少 IP 或域名")?)?;
                if list.is_empty() {
                    return Err("缺少 IP 或域名".into());
                }
                if arg == "--web-host" {
                    settings.hosts.extend(list)
                } else {
                    settings.allow.extend(list)
                }
            }
            "--web-password" => {
                let password = args
                    .next()
                    .filter(|v| !v.starts_with("--"))
                    .ok_or("缺少 Web 密码")?;
                passwords.push(password);
            }
            _ => {
                return Err(concat!(
                    "SwitchHosts [--sandbox] [--web [--web-host IP/DOMAIN] ",
                    "[--web-allow IP/DOMAIN] [--web-password PASSWORD]]"
                )
                .into());
            }
        }
    }
    if !web && !(passwords.is_empty() && settings.hosts.is_empty() && settings.allow.is_empty()) {
        return Err("Web 参数需要 --web".into());
    }
    settings.hashes = hash(passwords)?;
    Ok((sandbox, web.then_some(settings)))
}

pub fn hash(passwords: Vec<String>) -> Result<Vec<String>> {
    passwords
        .into_iter()
        .map(|p| {
            if p.trim().is_empty() || p.len() > 1024 {
                return Err("密码不能为空或超过 1024 字节".into());
            }
            let mut bytes = [0; 16];
            getrandom::fill(&mut bytes).map_err(|_| "无法生成随机盐")?;
            let salt = SaltString::encode_b64(&bytes)?;
            Ok(Argon2::default()
                .hash_password(p.as_bytes(), &salt)?
                .to_string())
        })
        .collect()
}
async fn resolve(list: &[String]) -> Result<BTreeSet<IpAddr>> {
    let mut ips = BTreeSet::new();
    for name in list {
        let mut found = false;
        for addr in tokio::net::lookup_host((name.as_str(), PORT))
            .await
            .map_err(|e| format!("{name} {e}"))?
        {
            let ip = addr.ip().to_canonical();
            if ip.is_unspecified() || ip.is_multicast() {
                return Err(format!("无效地址 {ip}").into());
            }
            ips.insert(ip);
            found = true;
        }
        if !found {
            return Err(format!("无法解析 {name}").into());
        }
    }
    Ok(ips)
}
pub struct Access {
    pub hosts: Vec<String>,
    pub clients: BTreeSet<IpAddr>,
    pub hashes: Vec<String>,
}
impl Access {
    pub async fn prepare(settings: Settings) -> Result<(Self, Vec<TcpListener>)> {
        let normalize = |items: Vec<String>| -> Result<Vec<String>> {
            if items.is_empty() {
                return Ok(vec!["127.0.0.1".to_string()]);
            }
            let list = names(&items.join(","))?;
            if list.is_empty() {
                return Err("地址不能为空".into());
            }
            Ok(list)
        };
        let names = normalize(settings.hosts)?;
        let clients = resolve(&normalize(settings.allow)?).await?;
        let mut sockets = Vec::new();
        for ip in resolve(&names).await? {
            let addr = SocketAddr::new(ip, PORT);
            sockets.push(
                TcpListener::bind(addr)
                    .await
                    .map_err(|e| format!("无法监听 {addr} {e}"))?,
            );
        }
        let hosts = names
            .iter()
            .map(|n| {
                if n.contains(':') {
                    format!("[{n}]:{PORT}")
                } else {
                    format!("{n}:{PORT}")
                }
            })
            .collect();
        Ok((
            Self {
                hosts,
                clients,
                hashes: settings.hashes,
            },
            sockets,
        ))
    }
    pub fn permits(&self, peer: IpAddr, h: &HeaderMap) -> bool {
        let Some(host) = h.get("host").and_then(|h| h.to_str().ok()) else {
            return false;
        };
        self.clients.contains(&peer.to_canonical())
            && self.hosts.iter().any(|a| a.eq_ignore_ascii_case(host))
            && h.get("origin").is_none_or(|o| {
                o.as_bytes()
                    .eq_ignore_ascii_case(format!("http://{host}").as_bytes())
            })
    }
}

pub async fn login(
    State(s): State<Arc<Service>>,
    axum::Extension(access): axum::Extension<Arc<Access>>,
    Json(body): Json<Value>,
) -> std::result::Result<Json<Value>, StatusCode> {
    let password = body["password"]
        .as_str()
        .filter(|p| !p.is_empty() && p.len() <= 1024)
        .ok_or(StatusCode::UNAUTHORIZED)?
        .to_owned();
    let token = s
        .token
        .read()
        .unwrap()
        .clone()
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let valid = if access.hashes.is_empty() {
        password == token
    } else {
        static LIMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let permit = LIMIT
            .try_acquire()
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            access.hashes.iter().any(|hash| {
                PasswordHash::new(hash).is_ok_and(|parsed| {
                    Argon2::default()
                        .verify_password(password.as_bytes(), &parsed)
                        .is_ok()
                })
            })
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };
    if !valid {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(Json(json!({"token":token})))
}
