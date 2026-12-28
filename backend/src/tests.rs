use super::*;
use std::path::PathBuf;

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn fixture() -> (Fixture, Store) {
    let dir = std::env::temp_dir().join(format!("switchhosts-test-{}", nonce()));
    fs::create_dir(&dir).unwrap();
    let target = dir.join("hosts");
    fs::write(&target, b"127.0.0.1 localhost\n").unwrap();
    let store = Store {
        file: dir.join("state.json"),
        target,
        data: Data::default(),
    };
    (Fixture(dir), store)
}
fn change(s: &mut Store, mut a: Value) {
    a["rev"] = json!(s.data.rev);
    s.change(&a).unwrap();
}
#[test]
fn draft_and_toggle_are_one_transaction() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"local","title":"dev","text":"# old"}),
    );
    let id = s.data.root[0]["id"].clone();
    let request = json!({"action":"toggle","on":true,"id":id,"rev":1,"draft":{"id":id,"base":"# old","text":"::1 dev.test"}});
    let old = fs::read(&s.target).unwrap();
    fs::create_dir(s.file.with_extension("tmp")).unwrap();
    assert!(s.change(&request).is_err());
    assert_eq!(fs::read(&s.target).unwrap(), old);
    assert_eq!(s.data.rev, 1);
    fs::remove_dir(s.file.with_extension("tmp")).unwrap();
    assert!(s.change(&request).unwrap());
    assert!(s.change(&request).is_err());
    let mut stale = request;
    stale["rev"] = json!(2);
    assert!(s.change(&stale).is_err());
    let text = fs::read_to_string(&s.target).unwrap();
    assert!(text.contains("localhost") && text.contains("::1 dev.test"));
    change(&mut s, json!({"action":"delete","id":id}));
    assert!(!fs::read_to_string(&s.target).unwrap().contains("dev.test"));
    assert_eq!(s.data.backup()["entries"], json!({}));
    change(&mut s, json!({"action":"restore","id":id}));
    assert_eq!(s.data.root[0]["on"], false);
    change(&mut s, json!({"action":"delete","id":id}));
    change(&mut s, json!({"action":"purge","id":id}));
    assert!(s.data.entries.is_empty());
}
#[test]
fn backup_remaps_references_without_binding_to_existing_sources() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"local","title":"a","text":"::1 dev.test"}),
    );
    let leaf = s.data.root[0]["id"].clone();
    change(
        &mut s,
        json!({"action":"create","type":"group","title":"group","include":[leaf]}),
    );
    let backup = s.data.backup();
    change(&mut s, json!({"action":"import","backup":backup}));
    assert_ne!(s.data.root[0]["id"], s.data.root[2]["id"]);
    assert_eq!(s.data.root[3]["include"][0], s.data.root[2]["id"]);
    let id = s.data.root[3]["id"].clone();
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    assert_eq!(s.snapshot().unwrap()["preview"], "::1 dev.test");
}
const HOST: &str = "127.0.0.1:39861";
fn local_access() -> web::Access {
    web::Access {
        hosts: vec![HOST.into()],
        clients: ["127.0.0.1".parse().unwrap()].into(),
        hashes: vec![],
    }
}
#[test]
fn requests_require_loopback_origin_and_token() {
    let (_dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        token: Some("secret".to_string()).into(),
        hook: String::new(),
    };
    let mut h = HeaderMap::new();
    h.insert("host", HOST.parse().unwrap());
    assert!(authorize(&svc, &h).is_err());
    h.insert("x-switchhosts", "secret".parse().unwrap());
    assert!(authorize(&svc, &h).is_ok());
    let access = local_access();
    let local = "127.0.0.1".parse().unwrap();
    assert!(access.permits(local, &h));
    h.insert("x-forwarded-for", "127.0.0.1".parse().unwrap());
    assert!(!access.permits("192.0.2.1".parse().unwrap(), &h));
    h.insert("origin", "https://example.com".parse().unwrap());
    assert!(!access.permits(local, &h));
    h.remove("origin");
    h.insert("host", "example.com".parse().unwrap());
    assert!(!access.permits(local, &h));
}
#[tokio::test]
async fn refresh_updates_active_content_only_after_success() {
    let (_dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        token: Default::default(),
        hook: String::new(),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hosts", listener.local_addr().unwrap());
    let content = Arc::new(Mutex::new("::1 dev.local".to_owned()));
    let value = content.clone();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route(
                "/hosts",
                get(move || async move { value.lock().await.clone() }),
            ),
        )
        .await
        .unwrap()
    });
    let first = svc
        .run(json!({"action":"create","type":"remote","title":"remote","url":url,"rev":0}))
        .await
        .unwrap();
    let id = &first["root"][0]["id"];
    let queued = &first["root"][0]["last_refresh"];
    svc.run(json!({"action":"toggle","id":id,"on":true,"rev":1}))
        .await
        .unwrap();
    *content.lock().await = "::1 test.local".into();
    let queued_rev = || async {
        svc.store
            .lock()
            .await
            .data
            .queued_refresh_rev(id.as_str().unwrap(), queued)
    };
    assert_eq!(queued_rev().await, Some(2));
    let next = svc
        .run(json!({"action":"refresh","id":id,"rev":2}))
        .await
        .unwrap();
    assert!(next["system"].as_str().unwrap().contains("test.local"));
    assert_eq!(queued_rev().await, None);
    *content.lock().await = "<html>login</html>".into();
    assert!(
        svc.run(json!({"action":"refresh","id":id,"rev":3}))
            .await
            .is_err()
    );
    assert_eq!(svc.store.lock().await.snapshot().unwrap(), next);
    server.abort();
}

#[test]
fn recovery_preserves_intervening_external_changes() {
    let (_dir, mut s) = fixture();
    let original = fs::read(&s.target).unwrap();
    let pending = s.file.with_extension("pending");
    fs::write(
        &pending,
        serde_json::to_vec(&json!({"rev":0,"previous":original,"expected":"::1 new"})).unwrap(),
    )
    .unwrap();
    fs::write(&s.target, "::1 other").unwrap();
    assert_eq!(s.snapshot().unwrap()["pending"], true);
    assert!(s.change(&json!({"rev":0,"action":"save"})).is_err());
    assert!(
        s.change(&json!({"rev":0,"action":"restorePending","pendingId":""}))
            .is_err()
    );
    assert_eq!(fs::read_to_string(&s.target).unwrap(), "::1 other");
    fs::write(&s.target, "::1 new").unwrap();
    change(&mut s, json!({"action":"restorePending","pendingId":""}));
    assert_eq!(fs::read(&s.target).unwrap(), original);
    assert!(!pending.exists());
}

#[tokio::test]
async fn recovery_decisions_are_bound_to_one_journal_even_at_the_same_revision() {
    let (_dir, s) = fixture();
    let journal = s.file.with_extension("pending");
    let previous = fs::read(&s.target).unwrap();
    fs::write(&s.target, "::1 new").unwrap();
    let svc = Service {
        store: Mutex::new(s),
        token: Default::default(),
        hook: String::new(),
    };
    for id in ["first", "second"] {
        fs::write(
            &journal,
            json!({"rev":0,"id":id,"previous":previous,"expected":"::1 new"}).to_string(),
        )
        .unwrap();
        let state = svc.run(json!({"action":"state","rev":0})).await.unwrap();
        assert_eq!(state["pendingId"], id);
        let stale = if id == "first" {
            Value::Null
        } else {
            json!("first")
        };
        for action in ["acceptPending", "restorePending"] {
            assert!(
                svc.run(json!({"action":action,"rev":0,"pendingId":stale,"confirm":true}))
                    .await
                    .is_err()
            );
            assert!(journal.exists());
        }
        svc.run(json!({"action":"acceptPending","rev":0,"pendingId":id,"confirm":true}))
            .await
            .unwrap();
        let poll = svc
            .run(json!({"action":"state","rev":0,"pendingId":id}))
            .await
            .unwrap();
        assert_eq!(poll["pending"], false);
        assert!(poll["pendingId"].is_null());
    }
}

#[test]
fn legacy_import_selects_dependencies_and_preserves_the_system_file() {
    let (_dir, mut s) = fixture();
    let original = fs::read(&s.target).unwrap();
    let backup = json!({"version":[3,1],"list":[
 {"id":1,"where":"local","title":"a","content":"::1 host","on":true},
 {"id":2,"where":"group","title":"group","include":[1]},
 {"id":3,"where":"local","title":"other","content":"::1 unused"}]});
    change(
        &mut s,
        json!({"action":"import","backup":backup,"selection":["2"]}),
    );
    assert_eq!(s.data.root.len(), 2);
    assert_eq!(s.data.root[0]["on"], false);
    assert_eq!(s.data.root[1]["include"][0], s.data.root[0]["id"]);
    let v4 = json!({"version":[4,2],"data":{"list":{"tree":[{"id":"other","title":"other","type":"local"}]},"collection":{"hosts":{"data":[]}}}});
    change(
        &mut s,
        json!({"action":"import","backup":v4,"replace":true,"confirm":true}),
    );
    assert_eq!(s.data.root.len(), 1);
    assert_eq!(s.snapshot().unwrap()["trash"].as_array().unwrap().len(), 2);
    assert_eq!(fs::read(&s.target).unwrap(), original);
}

#[tokio::test]
async fn web_control_is_optional_and_revokes_previous_access() {
    let (_dir, store) = fixture();
    let svc = Arc::new(Service {
        store: Mutex::new(store),
        token: Default::default(),
        hook: String::new(),
    });
    assert!(svc.run(json!({"action":"state"})).await.is_ok());
    assert!(svc.token.read().unwrap().is_none());
    let mut previous = String::new();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    for _ in 0..2 {
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let server = serve(svc.clone(), Router::new(), vec![socket], local_access());
        let get = |code: &str| {
            http.get(format!("http://{addr}/api/list"))
                .header("host", HOST)
                .header("x-switchhosts", code)
                .send()
        };
        assert_eq!(
            get(&previous).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get(server.code.as_ref().unwrap()).await.unwrap().status(),
            StatusCode::OK
        );
        previous = server.code.clone().unwrap();
        server.stop().await.unwrap();
        assert!(tokio::net::TcpStream::connect(addr).await.is_err());
        assert!(svc.token.read().unwrap().is_none());
    }
}

#[test]
fn web_arguments_keep_client_and_server_lists_separate() {
    let args = |s: &str| web::parse(s.split_whitespace().map(str::to_owned));
    assert!(args("--web-host localhost").is_err());
    assert!(args("--web --web-host 0.0.0.0").is_err());
    assert!(args("--web --web-allow ::").is_err());
    assert!(args("--web --web-host http://localhost").is_err());
    assert!(args("--web --web-password --sandbox").is_err());
    let (sandbox,options)=args("--sandbox --web --web-host LocalHost,127.0.0.1 --web-host ::1 --web-allow trusted.test --web-allow 192.0.2.1").unwrap();
    let settings = options.unwrap();
    assert!(sandbox);
    assert_eq!(settings.hosts, ["localhost", "127.0.0.1", "::1"]);
    assert_eq!(settings.allow, ["trusted.test", "192.0.2.1"]);
}

#[tokio::test]
async fn passwords_issue_a_token_only_to_allowed_clients() {
    let (_dir, store) = fixture();
    let service = Arc::new(Service {
        store: Mutex::new(store),
        token: Default::default(),
        hook: String::new(),
    });
    let mut access = local_access();
    access.hashes = web::hash(vec!["test-测试".into(), "second-password".into()]).unwrap();
    assert!(access.hashes.iter().all(|v| v.starts_with("$argon2id$")));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = serve(service, Router::new(), vec![listener], access);
    assert!(server.code.is_none());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let login = |host: &str, password: &str| {
        client
            .post(format!("http://{addr}/api/login"))
            .header("host", host)
            .header("content-type", "application/json")
            .body(json!({"password":password}).to_string())
            .send()
    };
    assert_eq!(
        login("wrong.test", "second-password")
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        login(HOST, "wrong").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    for password in ["test-测试", "second-password"] {
        let response = login(HOST, password).await.unwrap();
        assert!(response.status().is_success());
        let token =
            serde_json::from_str::<Value>(&response.text().await.unwrap()).unwrap()["token"]
                .as_str()
                .unwrap()
                .to_owned();
        assert_ne!(token, password);
        assert_eq!(
            client
                .get(format!("http://{addr}/api/list"))
                .header("host", HOST)
                .header("x-switchhosts", token)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }
    server.stop().await.unwrap();
}

#[test]
fn move_preserves_tree_order_and_rejects_descendant_drops() {
    let (_dir, mut s) = fixture();
    for (kind, title) in [
        ("local", "one"),
        ("folder", "folder"),
        ("local", "two"),
        ("folder", "other"),
    ] {
        change(
            &mut s,
            json!({"action":"create","type":kind,"title":title,"text":title}),
        );
    }
    let ids: Vec<_> = s.data.root.iter().map(|n| n["id"].clone()).collect();
    change(
        &mut s,
        json!({"action":"move","ids":[ids[2],ids[0]],"target":ids[1],"position":"inside"}),
    );
    assert_eq!(s.data.root[0]["children"][0]["id"], ids[0]);
    assert_eq!(s.data.root[0]["children"][1]["id"], ids[2]);
    let before = s.data.root.clone();
    assert!(s.change(&json!({"action":"move","rev":s.data.rev,"ids":[ids[1]],"target":ids[2],"position":"after"})).is_err());
    assert_eq!(s.data.root, before);
    change(
        &mut s,
        json!({"action":"move","ids":[ids[1],ids[0]],"target":ids[3],"position":"after"}),
    );
    assert_eq!(s.data.root[1]["children"][0]["id"], ids[0]);
    change(
        &mut s,
        json!({"action":"move","ids":[ids[0]],"target":ids[3],"position":"before"}),
    );
    assert_eq!(s.data.root[0]["id"], ids[0]);
}
