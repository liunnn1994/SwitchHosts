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
    let store = Store::open(dir.join("state.json"), target, OpenMode::Startup).unwrap();
    (Fixture(dir), store)
}
fn change(s: &mut Store, mut a: Value) {
    a["rev"] = json!(s.data.rev);
    s.change(&a, false).unwrap();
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
    assert!(s.change(&request, false).is_err());
    assert_eq!(fs::read(&s.target).unwrap(), old);
    assert_eq!(s.data.rev, 1);
    fs::remove_dir(s.file.with_extension("tmp")).unwrap();
    assert!(s.change(&request, false).unwrap());
    assert!(s.change(&request, false).is_err());
    let mut stale = request;
    stale["rev"] = json!(2);
    assert!(s.change(&stale, false).is_err());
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
const HOST: &str = "127.0.0.1:50761";
fn local_access() -> web::Access {
    web::Access {
        listen: ["127.0.0.1".parse().unwrap()].into(),
        hosts: vec![HOST.into()],
        clients: ["127.0.0.1".parse().unwrap()].into(),
        hashes: vec![],
    }
}
#[test]
fn requests_require_loopback_origin_and_token() {
    let session: Session = Arc::new(Some("secret".to_string()).into());
    let mut h = HeaderMap::new();
    h.insert("host", HOST.parse().unwrap());
    assert!(authorize(&session, &h).is_err());
    h.insert("x-switchhosts", "secret".parse().unwrap());
    assert!(authorize(&session, &h).is_ok());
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
        hook: Mutex::new(String::new()),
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
    svc.store.lock().await.data.startup = true;
    let queued_node = || async {
        svc.store
            .lock()
            .await
            .data
            .queued_refresh(id.as_str().unwrap(), queued, true)
    };
    assert!(queued_node().await.is_some());
    let next = svc
        .run(json!({"action":"refresh","id":id,"rev":2,"domain_refresh_status":"failed","domain_results":[{"domain":"bad.test"}]}))
        .await
        .unwrap();
    let refreshed = &next["root"][0];
    assert!(refreshed["last_refresh"].is_string());
    assert!(refreshed["domain_refresh_status"].is_null());
    assert!(refreshed["domain_results"].is_null());
    assert!(next["system"].as_str().unwrap().contains("test.local"));
    assert_eq!(queued_node().await, None);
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
    assert!(s.change(&json!({"rev":0,"action":"save"}), false).is_err());
    assert!(
        s.change(
            &json!({"rev":0,"action":"restorePending","pendingId":""}),
            false
        )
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
        hook: Mutex::new(String::new()),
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

fn v5_backup(root: Value, entries: Value) -> Value {
    json!({"format":"switchhosts-backup","version":[5,0,0,0],"schemaVersion":1,
        "manifest":{"format":"switchhosts-data","schemaVersion":1,"root":root},"entries":entries})
}

#[test]
fn imports_only_accept_v5_backups() {
    let mut backup = v5_backup(
        json!([{"id":"one","type":"local"}]),
        json!({"one":"::1 example"}),
    );
    for old in [
        json!({"version":[3,1],"list":[{"id":1,"where":"local","content":"::1 example"}]}),
        json!({"version":[4,2],"data":{"list":{"tree":[{"id":"one","type":"local"}]},"collection":{"hosts":{"data":[]}}}}),
    ] {
        assert!(import::preview(&serde_json::to_vec(&old).unwrap()).is_err());
    }
    for trash in [
        json!({"format":"other","schemaVersion":1,"items":[]}),
        json!({"format":"switchhosts-trashcan","schemaVersion":2,"items":[]}),
        json!({"format":"switchhosts-trashcan","schemaVersion":1,"items":{}}),
        json!({"format":"switchhosts-trashcan","items":[]}),
    ] {
        let mut invalid = backup.clone();
        invalid["trashcan"] = trash;
        assert!(import::preview(&serde_json::to_vec(&invalid).unwrap()).is_err());
    }
    let mut missing = backup.clone();
    missing["manifest"]
        .as_object_mut()
        .unwrap()
        .remove("schemaVersion");
    assert!(import::preview(&serde_json::to_vec(&missing).unwrap()).is_err());
    for field in ["version", "schemaVersion"] {
        let mut missing = backup.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(import::preview(&serde_json::to_vec(&missing).unwrap()).is_err());
    }
    for version in [
        json!([3, 0, 0, 0]),
        json!([4, 0, 0, 0]),
        json!([6, 0, 0, 0]),
        json!(null),
        json!([5]),
        json!([5, "bad", null]),
        json!([5, 0, null, 0]),
        json!([5, 0, "0", 0]),
        json!([5, -1, 0, 0]),
        json!([5, 0, 0.5, 0]),
        json!([5, 0, 0, 0, 0]),
    ] {
        backup["version"] = version;
        assert!(import::preview(&serde_json::to_vec(&backup).unwrap()).is_err());
    }
}

#[test]
fn v5_rejects_reserved_extras_before_translating_nested_nodes() {
    for extras in [
        json!({"is_sys":true}),
        json!({"isSys":true}),
        json!({"id":"shadow"}),
        json!({"type":"folder"}),
        json!({"include":["ghost"]}),
        json!({"group":{"include":["ghost"]}}),
        json!({"children":[{"id":"ghost"}]}),
        json!({"source":"domain"}),
    ] {
        let backup = v5_backup(
            json!([{"id":"f","type":"folder","children":[
                {"id":"1","isSys":false,"extras":extras},{"id":"2"}
            ]}]),
            json!({"1":"a","2":"b","ghost":"c"}),
        );
        assert!(
            matches!(import::preview(&serde_json::to_vec(&backup).unwrap()), Err(import::ImportError::Invalid(code)) if code=="invalid_data"),
            "{extras}"
        );
    }
    let valid = v5_backup(
        json!([{"id":"1","extras":{"note":"keep"}}]),
        json!({"1":"a"}),
    );
    assert_eq!(
        import::parse(&serde_json::to_vec(&valid).unwrap())
            .unwrap()
            .root[0]["note"],
        "keep"
    );
}

#[test]
fn v5_import_selects_dependencies_and_preserves_the_system_file() {
    let (_dir, mut s) = fixture();
    let original = fs::read(&s.target).unwrap();
    let backup = v5_backup(
        json!([
 {"id":"1","type":"local","title":"a","on":true},
 {"id":"2","type":"group","title":"group","include":["1"]},
 {"id":"3","type":"local","title":"other"}]),
        json!({"1":"::1 host","3":"::1 unused"}),
    );
    change(
        &mut s,
        json!({"action":"import","backup":backup,"selection":["2"]}),
    );
    assert_eq!(s.data.root.len(), 2);
    assert_eq!(s.data.root[0]["on"], false);
    assert_eq!(s.data.root[1]["include"][0], s.data.root[0]["id"]);
    let replacement = v5_backup(
        json!([{"id":"other","title":"other","type":"local"}]),
        json!({"other":""}),
    );
    change(
        &mut s,
        json!({"action":"import","backup":replacement,"replace":true,"confirm":true}),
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
        hook: Mutex::new(String::new()),
    });
    assert!(svc.run(json!({"action":"state"})).await.is_ok());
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
        hook: Mutex::new(String::new()),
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
    assert!(s.change(&json!({"action":"move","rev":s.data.rev,"ids":[ids[1]],"target":ids[2],"position":"after"}),false).is_err());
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

#[test]
fn selected_folder_is_still_expanded_as_a_group_dependency() {
    let backup = v5_backup(
        json!([
          {"id":"1","type":"folder","title":"F","children":[{"id":"2","type":"local","title":"child"}]},
          {"id":"3","type":"group","title":"G","include":["1"]}
        ]),
        json!({"2":"::1 kept"}),
    );
    for selection in [json!(["3"]), json!(["3", "1"])] {
        let (_dir, mut s) = fixture();
        change(
            &mut s,
            json!({"action":"import","backup":backup,"selection":selection}),
        );
        let child = &s.data.root[0]["children"][0];
        assert_eq!(child["title"], "child");
        assert_eq!(s.data.entries[child["id"].as_str().unwrap()], "::1 kept");
    }
}

#[test]
fn folder_selection_is_opt_in_and_import_keeps_only_selected_leaves() {
    let (_dir, mut s) = fixture();
    let backup = v5_backup(
        json!([{"id":"1","type":"folder","title":"F","children":[
        {"id":"2","type":"local"},{"id":"3","type":"local","title":""}]}]),
        json!({"2":"::1 kept","3":"::1 skipped"}),
    );
    change(
        &mut s,
        json!({"action":"import","backup":backup,"selection":["1","2"]}),
    );
    let id = s.data.root[0]["id"].clone();
    assert_eq!(s.data.root[0]["children"].as_array().unwrap().len(), 1);
    assert_eq!(s.data.root[0]["children"][0]["title"], "Untitled");
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    assert_eq!(s.data.root[0]["children"][0]["on"], false);
    assert!(!fs::read_to_string(&s.target).unwrap().contains("kept"));
    change(
        &mut s,
        json!({"action":"settings","multi_chose_folder_switch_all":true}),
    );
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    assert_eq!(s.data.root[0]["children"][0]["on"], true);
}
#[test]
fn v5_backup_only_drops_references_confirmed_in_trash() {
    let mut backup = v5_backup(
        json!([
            {"id":"g","type":"group","group":{"include":["a","b","nested"]}},
            {"id":"b","type":"local"}
        ]),
        json!({"b":"::1 live.test"}),
    );
    backup["trashcan"] = json!({"format":"switchhosts-trashcan","schemaVersion":1,"items":[
        {"data":{"id":"a","type":"local"}},
        {"data":{"id":"folder","type":"folder","children":[{"id":"nested","type":"local"}]}},
        {"data":{"id":"b","type":"local"}}
    ]});
    let parse = |value: &Value| import::parse(&serde_json::to_vec(value).unwrap());
    let draft = parse(&backup).unwrap();
    assert_eq!(draft.root[0]["include"], json!(["b"]));
    assert_eq!(draft.contents["b"], "::1 live.test");
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"import","backup":backup,"selection":["g"]}),
    );
    assert_eq!(s.data.root.len(), 2);
    assert_eq!(s.data.root[0]["include"][0], s.data.root[1]["id"]);
    backup["trashcan"]["items"][0] = json!({"id":"a", "parent_id":"a"});
    assert_eq!(parse(&backup).unwrap_err().to_string(), "invalid_reference");
}

#[tokio::test]
async fn v5_permanently_deleted_members_require_exact_preview_approval() {
    let (_dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        hook: Default::default(),
    };
    let backup = v5_backup(
        json!([
            {"id":"g","type":"group","group":{"include":["gone","live"]}},
            {"id":"live","type":"local"}
        ]),
        json!({"live":"::1 live.test"}),
    );
    let preview = svc
        .run(json!({"action":"preview","backup":backup}))
        .await
        .unwrap();
    assert_eq!(preview["missing"], json!([["g", "gone"]]));
    assert_eq!(preview["root"][0]["include"], json!(["live"]));
    let mut request = json!({"action":"import","backup":backup,"selection":["g"],"rev":0});
    assert!(svc.run(request.clone()).await.is_err());
    request["skipMissing"] = json!([["other", "gone"]]);
    assert!(svc.run(request.clone()).await.is_err());
    request["skipMissing"] = preview["missing"].clone();
    for invalid in [json!("g"), json!(false), json!("another")] {
        let mut bad = request.clone();
        bad["backup"]["manifest"]["root"][0]["group"]["include"][1] = invalid;
        assert!(svc.run(bad).await.is_err());
    }
    let saved = svc.run(request).await.unwrap();
    assert_eq!(saved["root"].as_array().unwrap().len(), 2);
    assert_eq!(saved["root"][0]["include"], json!([saved["root"][1]["id"]]));
}

#[test]
fn indirect_group_cycles_are_rejected_before_persisting() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"group","title":"B","include":[]}),
    );
    let b = s.data.root[0]["id"].clone();
    change(
        &mut s,
        json!({"action":"create","type":"group","title":"A","include":[b]}),
    );
    let a = s.data.root.iter().find(|n| n["title"] == "A").unwrap()["id"].clone();
    let before = s.data.backup();
    assert!(
        s.change(
            &json!({"action":"update","rev":2,"id":b,"title":"B","include":[a]}),
            false
        )
        .is_err()
    );
    assert_eq!(s.data.backup()["manifest"], before["manifest"]);
    import::parse(&serde_json::to_vec(&before).unwrap()).unwrap();
}
#[tokio::test]
async fn standalone_web_never_schedules_file_subscriptions() {
    let (dir, mut store) = fixture();
    let path = dir.0.join("My Hosts");
    fs::write(&path, "::1 scheduled").unwrap();
    let url = reqwest::Url::from_file_path(path).unwrap().to_string();
    store.standalone_web = true;
    store.data.startup = true;
    store.data.root = vec![
        json!({"id":"r","type":"remote","title":"file","url":url,"auto":true,"refresh_interval":1}),
    ];
    store.data.entries.insert("r".into(), "::1 cached".into());
    let svc = Service {
        store: Mutex::new(store),
        hook: Default::default(),
    };
    assert_eq!(
        svc.run(json!({"action":"state"})).await.unwrap()["standaloneWeb"],
        true
    );
    svc.refresh_batch(false, true).await;
    svc.refresh_batch(false, false).await;
    {
        let mut store = svc.store.lock().await;
        assert!(store.retry.is_empty());
        assert_eq!(store.data.entries["r"], "::1 cached");
        store.standalone_web = false;
    }
    svc.refresh_batch(true, false).await;
    let state = svc.run(json!({"action":"state"})).await.unwrap();
    assert_eq!(state["standaloneWeb"], false);
    assert_eq!(state["entries"]["r"], "::1 scheduled");
}

#[tokio::test]
async fn file_refresh_accepts_localhost() {
    let (dir, store) = fixture();
    let path = dir.0.join("My Hosts #1.hosts");
    fs::write(&path, "::1 intended").unwrap();
    let url = reqwest::Url::from_file_path(path).unwrap();
    for host in ["localhost", "LOCALHOST"] {
        let source = url
            .as_str()
            .replacen("file://", &format!("file://{host}"), 1);
        let job = remote::Download::new(&store, json!({"url":source}));
        let mut action = json!({"action":"refresh"});
        job.fetch(&mut action, true).await.unwrap();
        assert_eq!(action["text"], "::1 intended");
    }
    for source in [
        url.as_str().replacen("file://", "file://other.test", 1),
        format!("{url}#fragment"),
        format!("{url}?query"),
    ] {
        let job = remote::Download::new(&store, json!({"url":source}));
        assert!(
            job.fetch(&mut json!({"action":"refresh"}), true)
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn file_refresh_accepts_equivalent_percent_escapes() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    for (name, encoded) in [
        ("A+B.hosts", "A%2BB.hosts"),
        ("A.hosts", "%41.hosts"),
        ("A(B).hosts", "A%28B%29.hosts"),
        ("x@y.hosts", "x%40y.hosts"),
    ] {
        fs::write(dir.0.join(name), "::1 intended").unwrap();
        let job = remote::Download::new(&store, json!({"url":format!("{base}{encoded}")}));
        let mut action = json!({"action":"refresh"});
        job.fetch(&mut action, true).await.unwrap();
        assert_eq!(action["text"], "::1 intended");
    }
}

#[tokio::test]
async fn file_refresh_accepts_unicode_and_encoded_paths() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    fs::create_dir(dir.0.join("目录")).unwrap();
    let file = dir.0.join("目录/规则 A");
    fs::write(&file, "::1 intended").unwrap();
    for source in [
        format!("{base}目录/规则%20A"),
        reqwest::Url::from_file_path(&file).unwrap().to_string(),
    ] {
        let job = remote::Download::new(&store, json!({"url":source}));
        let mut action = json!({"action":"refresh"});
        job.fetch(&mut action, true).await.unwrap();
        assert_eq!(action["text"], "::1 intended");
    }
}

#[tokio::test]
async fn file_refresh_rejects_malformed_escapes_and_path_rewrites() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    for name in [
        "bad%",
        "bad%2",
        "bad%xx",
        "目录/规则 ",
        "目录/../规则",
        "a%00b",
        "a%2fb",
        #[cfg(windows)]
        "a%5Cb",
        "a/%2e%2e/b",
        "a/../b",
        "a//b",
    ] {
        let job = remote::Download::new(&store, json!({"url":format!("{base}{name}")}));
        let err = job
            .fetch(&mut json!({"action":"refresh"}), true)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "invalid_file_url", "{name}");
    }
}

#[tokio::test]
#[cfg(unix)]
async fn file_refresh_accepts_unix_backslash_names() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    fs::write(dir.0.join(r"a\b.hosts"), "::1 intended").unwrap();
    for name in ["a%5Cb.hosts", "a%5cb.hosts"] {
        let job = remote::Download::new(&store, json!({"url":format!("{base}{name}")}));
        let mut action = json!({"action":"refresh"});
        job.fetch(&mut action, true).await.unwrap();
        assert_eq!(action["text"], "::1 intended");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn file_refresh_preserves_unix_colon_and_pipe_suffixes() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    for (name, encoded) in [("rules:", "rules%3A"), ("rules|", "rules%7C")] {
        fs::write(dir.0.join(name), "::1 intended").unwrap();
        for suffix in [name, encoded] {
            let job = remote::Download::new(&store, json!({"url":format!("{base}{suffix}")}));
            let mut action = json!({"action":"refresh"});
            job.fetch(&mut action, true).await.unwrap();
            assert_eq!(action["text"], "::1 intended");

            let job = remote::Download::new(&store, json!({"url":format!("{base}{suffix}/")}));
            assert!(
                job.fetch(&mut json!({"action":"refresh"}), true)
                    .await
                    .is_err()
            );
        }
    }
}

#[cfg(windows)]
#[test]
fn file_urls_require_an_absolute_drive_path() {
    for url in [
        "file:///C:",
        "file://localhost/C:",
        "file:///C%3A",
        "file://C:",
    ] {
        assert!(remote_url(&json!({"url":url})).is_err(), "{url}");
    }
    assert!(remote_url(&json!({"url":"file:///C:/"})).is_ok());
}

#[cfg(windows)]
#[tokio::test]
async fn file_refresh_rejects_windows_name_normalization() {
    let (dir, store) = fixture();
    let base = reqwest::Url::from_directory_path(&dir.0).unwrap();
    fs::write(dir.0.join("rules"), "::1 unintended").unwrap();
    for name in [
        "rules%20",
        "rules.",
        "rules%2E",
        "rules%2e%20",
        "sub%20/rules",
        "sub./rules",
    ] {
        let job = remote::Download::new(&store, json!({"url":format!("{base}{name}")}));
        let err = job
            .fetch(&mut json!({"action":"refresh"}), true)
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "invalid_file_url", "{name}");
    }
}

#[tokio::test]
async fn file_refresh_accepts_long_encoded_names() {
    let (dir, store) = fixture();
    let path = dir.0.join(format!("{}.hosts", "中".repeat(30)));
    fs::write(&path, "::1 intended").unwrap();
    let url = reqwest::Url::from_file_path(path).unwrap();
    let job = remote::Download::new(&store, json!({"url":url.as_str()}));
    let mut action = json!({"action":"refresh"});
    job.fetch(&mut action, true).await.unwrap();
    assert_eq!(action["text"], "::1 intended");
}

#[tokio::test]
async fn ambiguous_file_urls_preserve_cache_until_correctly_encoded() {
    for (parent, literal, other) in [
        ("", "My%20Hosts", "My Hosts"),
        ("", "A%2BB.hosts", "A+B.hosts"),
        ("目录", "规则%20A", "规则 A"),
        ("", "Hosts#1.hosts", "Hosts"),
        ("My Folder", "My%20Hosts", "My Hosts"),
        ("中文", "My%20Hosts", "My Hosts"),
        ("My Folder/中文/sub folder", "My%20Hosts", "My Hosts"),
    ] {
        let (dir, mut store) = fixture();
        let folder = dir.0.join(parent);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(literal), "::1 intended").unwrap();
        fs::write(folder.join(other), "::1 unintended").unwrap();
        let base = reqwest::Url::from_directory_path(&folder).unwrap();
        store.data.root =
            vec![json!({"id":"r","title":"file","type":"remote","url":format!("{base}{literal}")})];
        store.data.entries.insert("r".into(), "::1 cached".into());
        let svc = Service {
            store: Mutex::new(store),
            hook: Default::default(),
        };
        let request = json!({"action":"refresh","id":"r","rev":0});
        let error = svc.dispatch(request.clone(), true).await.unwrap_err();
        assert_eq!(error.to_string(), "invalid_file_url");
        {
            let mut store = svc.store.lock().await;
            assert_eq!(store.data.entries["r"], "::1 cached");
            store.data.root[0]["url"] = json!(
                reqwest::Url::from_file_path(folder.join(literal))
                    .unwrap()
                    .to_string()
            );
        }
        let fresh = svc.dispatch(request, true).await.unwrap();
        assert_eq!(fresh["entries"]["r"], "::1 intended");
    }
}

#[tokio::test]
async fn imported_file_refresh_compares_and_stores_lf_content() {
    let (dir, store) = fixture();
    let svc = Service {
        store: Mutex::new(store),
        hook: Default::default(),
    };
    let path = dir.0.join("windows.hosts");
    let url = reqwest::Url::from_file_path(&path).unwrap().to_string();
    let windows = "::1 one.test\r\n::1 two.test\r\n";
    fs::write(&path, windows).unwrap();
    let backup = v5_backup(
        json!([{"id":"one","type":"remote","url":url}]),
        json!({"one":windows}),
    );
    let imported = svc
        .dispatch(json!({"action":"import","backup":backup,"rev":0}), true)
        .await
        .unwrap();
    let key = imported["root"][0]["id"].as_str().unwrap();
    let lf = "::1 one.test\n::1 two.test\n";
    assert_eq!(imported["entries"][key], lf);
    let refresh = |rev| json!({"action":"refresh","id":key,"rev":rev});
    let (saved, changed) = svc.refresh_one(refresh(1), true, None).await.unwrap();
    assert!(!changed);
    assert_eq!(saved["entries"][key], lf);
    svc.store
        .lock()
        .await
        .data
        .entries
        .insert(key.to_owned(), windows.into());
    fs::write(&path, "::1 one.test\r::1 two.test\n").unwrap();
    let (saved, changed) = svc.refresh_one(refresh(2), true, None).await.unwrap();
    assert!(!changed);
    assert_eq!(saved["entries"][key], lf);
    fs::write(&path, "::1 changed.test\r\n").unwrap();
    let (saved, changed) = svc.refresh_one(refresh(3), true, None).await.unwrap();
    assert!(changed);
    assert_eq!(saved["entries"][key], "::1 changed.test\n");
}

#[tokio::test]
async fn only_desktop_refresh_can_read_a_file_and_failed_refresh_keeps_cache() {
    let (dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        hook: Default::default(),
    };
    let path = dir.0.join("local hosts");
    let url = reqwest::Url::from_file_path(&path).unwrap().to_string();
    let create = json!({"action":"create","type":"remote","title":"offline","url":url,"rev":0});
    assert!(svc.run(create.clone()).await.is_err());
    let data = svc.dispatch(create, true).await.unwrap();
    let id = &data["root"][0]["id"];
    let refresh = json!({"action":"refresh","rev":1,"id":id,"domain_refresh_status":"failed","domain_results":[{"domain":"bad.test"}]});
    assert!(svc.dispatch(refresh.clone(), true).await.is_err());
    fs::write(&path, "\u{feff}::1 demo").unwrap();
    assert!(svc.run(refresh.clone()).await.is_err());
    assert!(
        svc.run(json!({"action":"fetchBackup","url":url}))
            .await
            .is_err()
    );
    let saved = svc.dispatch(refresh, true).await.unwrap();
    let refreshed = &saved["root"][0];
    assert!(refreshed["last_refresh"].is_string());
    assert!(refreshed["domain_refresh_status"].is_null());
    assert!(refreshed["domain_results"].is_null());
    assert_eq!(saved["entries"][id.as_str().unwrap()], "::1 demo");
    for bad in ["\u{feff}", "\u{feff}  <html>login</html>"] {
        fs::write(&path, bad).unwrap();
        assert!(
            svc.dispatch(json!({"action":"refresh","rev":2,"id":id}), true)
                .await
                .is_err()
        );
        assert_eq!(svc.store.lock().await.snapshot().unwrap(), saved);
    }
    fs::remove_file(path).unwrap();
    let data=svc.dispatch(json!({"action":"update","id":id,"rev":2,"title":"changed","url":url,"refresh_interval":120}),true).await.unwrap();
    assert_eq!(data["entries"][id.as_str().unwrap()], "::1 demo");
    assert!(
        svc.dispatch(json!({"action":"refresh","rev":3,"id":id}), true)
            .await
            .is_err()
    );
    let backup = svc.run(json!({"action":"export"})).await.unwrap();
    let import = json!({"action":"import","rev":3,"backup":backup});
    assert!(svc.run(import.clone()).await.is_err());
    assert!(svc.dispatch(import, true).await.is_ok());
}
const TEST_CA: &str = include_str!("test-ca.pem");

#[test]
fn reject_non_certificate_content_before_publishing_or_persisting() {
    let (dir, mut s) = fixture();
    let mut a = json!({"action":"create","type":"remote","title":"URL","url":"https://example.test","ignore_certificate_errors":true,"custom_ca_pem":format!("{TEST_CA}\n{TEST_CA}")});
    change(&mut s, a.clone());
    let before = fs::read(&s.file).unwrap();
    let private =
        format!("{TEST_CA}\n-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----");
    for invalid in [
        &private[..],
        "-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----",
        "not PEM",
    ] {
        a["custom_ca_pem"] = json!(invalid);
        a["id"] = s.data.root[0]["id"].clone();
        a["rev"] = json!(s.data.rev);
        for action in ["create", "update"] {
            a["action"] = json!(action);
            assert_eq!(
                s.change(&a, false).unwrap_err().to_string(),
                "invalid_certificate"
            );
        }
        let backup = v5_backup(
            json!([{"type":"remote","id":"a","source":{"url":"https://example.test","customCaPem":invalid}}]),
            json!({"a":""}),
        );
        assert_eq!(
            import::preview(&serde_json::to_vec(&backup).unwrap())
                .unwrap_err()
                .to_string(),
            "invalid_certificate"
        );
    }
    assert_eq!(fs::read(&s.file).unwrap(), before);
    let file = dir.0.join("legacy.json");
    s.data.root[0]["custom_ca_pem"] = json!(private);
    fs::write(&file, serde_json::to_vec(&s.data).unwrap()).unwrap();
    let loaded = Store::open(file, s.target.clone(), OpenMode::Startup).unwrap();
    assert!(
        !loaded
            .snapshot()
            .unwrap()
            .to_string()
            .contains("PRIVATE KEY")
    );
    assert!(!loaded.data.backup().to_string().contains("PRIVATE KEY"));
}

#[tokio::test]
async fn invalid_ca_is_isolated_in_live_and_trashed_subscriptions() {
    let (dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"local","title":"Good","text":"::1 good.test"}),
    );
    for name in ["Live", "Trash"] {
        change(
            &mut s,
            json!({"action":"create","type":"remote","url":"https://example.test","title":name,"refresh_interval":60}),
        );
        s.data.root.last_mut().unwrap()["custom_ca_pem"] = json!("private material");
    }
    let trash = s.data.root[2]["id"].clone();
    // Simulate an existing data file, bypassing the save-time PEM checks.
    let mut data = serde_json::to_value(&s.data).unwrap();
    let trashed = data["root"].as_array_mut().unwrap().pop().unwrap();
    data["trash"] = json!([trashed]);
    let file = dir.0.join("existing.json");
    fs::write(&file, serde_json::to_vec(&data).unwrap()).unwrap();
    let mut opened = Store::open(file, s.target.clone(), OpenMode::Startup).unwrap();
    let snapshot = opened.snapshot().unwrap();
    assert_eq!(
        snapshot["entries"][s.data.root[0]["id"].as_str().unwrap()],
        "::1 good.test"
    );
    assert!(!snapshot.to_string().contains("private material"));
    assert!(
        !opened
            .data
            .backup()
            .to_string()
            .contains("private material")
    );
    for node in [&snapshot["root"][1], &snapshot["trash"][0]] {
        assert_eq!(node["ca_removed"], true);
        assert_eq!(node["auto"], false);
        assert!(due_stamp(node, true).is_none());
        assert!(due_stamp(node, false).is_none());
        let job = remote::Download::new(&opened, node.clone());
        assert_eq!(
            job.fetch(&mut json!({}), false)
                .await
                .unwrap_err()
                .to_string(),
            "ca_removed"
        );
    }
    change(&mut opened, json!({"action":"restore","id":trash}));
    assert_eq!(opened.data.root[2]["ca_removed"], true);
    change(
        &mut opened,
        json!({"action":"update","id":trash,"title":"Fixed","url":"https://example.test","custom_ca_pem":TEST_CA}),
    );
    assert!(opened.data.root[2].get("ca_removed").is_none());
    assert_eq!(opened.data.root[2]["auto"], false);
    assert!(
        !fs::read_to_string(&opened.file)
            .unwrap()
            .contains("private material")
    );
}

#[tokio::test]
async fn download_requires_success_and_skips_ignored_ca() {
    let (_dir, s) = fixture();
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let app = Router::new()
            .route("/", get(|| async { "::1 valid" }))
            .route(
                "/redirect",
                get(|| async { (axum::http::StatusCode::FOUND, "::1 wrong") }),
            );
        axum::serve(socket, app).await.unwrap();
    });
    for path in ["redirect", ""] {
        let mut action = json!({"action":"refresh","text":"::1 cached"});
        let download = remote::Download::new(
            &s,
            json!({"url":format!("http://{addr}/{path}"),"custom_ca_pem":"bad","ignore_certificate_errors":true}),
        );
        let result = download.fetch(&mut action, false).await;
        if path.is_empty() {
            result.unwrap();
            assert_eq!(action["text"], "::1 valid");
        } else {
            assert_eq!(result.unwrap_err().to_string(), "HTTP 302 Found");
            assert_eq!(action["text"], "::1 cached");
        }
    }
    task.abort();
}

#[test]
fn batch_delete_keeps_the_subtree_in_both_orders() {
    for ids in [json!(["a", "f"]), json!(["f", "a"])] {
        let (_dir, mut s) = fixture();
        s.data.root = vec![
            json!({"id":"f","type":"folder","title":"F","children":[{"id":"a","type":"local","title":"A"}]}),
        ];
        s.data.entries.insert("a".into(), "::1 a".into());
        change(&mut s, json!({"action":"deleteMany","ids":ids}));
        assert_eq!(s.snapshot().unwrap()["trash"].as_array().unwrap().len(), 1);
        change(&mut s, json!({"action":"restore","id":"f"}));
        assert_eq!(s.data.root[0]["children"][0]["id"], "a");
    }
}

#[test]
fn append_import_uses_unique_sibling_titles() {
    let (_dir, mut s) = fixture();
    let backup = v5_backup(
        json!([{"id":"a","type":"local","title":"A"}]),
        json!({"a":""}),
    );
    for folder in [json!(null), json!("F")] {
        for _ in 0..2 {
            change(
                &mut s,
                json!({"action":"import","backup":backup,"folder":folder}),
            );
        }
    }
    assert_eq!(s.data.root[1]["title"], "A (2)");
    assert_eq!(s.data.root[3]["title"], "F (2)");
    let parent = s.data.root[2]["id"].clone();
    change(
        &mut s,
        json!({"action":"import","backup":backup,"parent":parent}),
    );
    assert_eq!(s.data.root[2]["children"][1]["title"], "A (2)");
}

#[test]
fn empty_group_member_fails_at_all_entry_points() {
    let (dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"group","title":"G","include":[]}),
    );
    for action in ["create", "update"] {
        assert!(s.change(&json!({"action":action,"id":s.data.root[0]["id"],"rev":1,"type":"group","title":"G","include":[""]}),false).is_err());
    }
    let file = dir.0.join("bad.json");
    s.data.root[0]["include"] = json!([""]);
    fs::write(&file, serde_json::to_vec(&s.data).unwrap()).unwrap();
    assert!(Store::open(file, s.target.clone(), OpenMode::Startup).is_err());
}

#[test]
fn changing_subscription_source_resets_trust_and_refresh_times() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"remote","title":"URL","source":"url","url":"https://example.test","custom_ca_pem":TEST_CA,"ignore_certificate_errors":true}),
    );
    let id = s.data.root[0]["id"].clone();
    assert_eq!(s.data.root[0]["ignore_certificate_errors"], true);
    for source in ["domain", "url"] {
        let times = [
            "last_attempt",
            "last_attempt_ms",
            "last_refresh",
            "last_refresh_ms",
        ];
        for field in times {
            s.data.root[0][field] = if field.ends_with("_ms") {
                json!(123)
            } else {
                json!("old")
            };
        }
        let mut action = json!({"action":"update","title":"test","source":source,"id":id,"url":"https://new.test"});
        if source == "domain" {
            action["custom_ca_pem"] = json!("old");
            action["ignore_certificate_errors"] = json!(true);
        }
        change(&mut s, action);
        for field in times
            .into_iter()
            .chain(["custom_ca_pem", "ignore_certificate_errors"])
        {
            assert!(
                s.data.root[0].get(field).is_none(),
                "{field} survived switch to {source}"
            );
        }
    }
}

#[test]
fn retry_backoff_tracks_the_subscription_target() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","title":"URL","type":"remote","url":"https://old.test"}),
    );
    let id = s.data.root[0]["id"].as_str().unwrap().to_owned();
    for (source, url, domains, keep) in [
        ("url", "https://old.test", json!(null), true),
        ("url", "https://new.test", json!(null), false),
        ("domain", "new.test", json!(["new.test"]), false),
        ("domain", "new.test", json!(["NEW.test"]), true),
        (
            "domain",
            "new.test",
            json!(["new.test", "second.test"]),
            false,
        ),
        ("url", "https://new.test", json!(null), false),
    ] {
        s.retry.insert(id.clone(), std::time::Instant::now());
        change(
            &mut s,
            json!({"action":"update","title":"renamed","id":id,"source":source,"url":url,"domains":domains}),
        );
        assert_eq!(s.retry.contains_key(&id), keep, "{source} {url} {domains}");
    }
    for (pem, insecure, keep) in [
        ("", false, true),
        (TEST_CA, false, false),
        (TEST_CA, true, false),
        (TEST_CA, true, true),
        ("", true, false),
    ] {
        s.retry.insert(id.clone(), std::time::Instant::now());
        change(
            &mut s,
            json!({"action":"update","title":"url","id":id,"url":"https://new.test","custom_ca_pem":pem,"ignore_certificate_errors":insecure}),
        );
        assert_eq!(
            s.retry.contains_key(&id),
            keep,
            "CA={pem}, insecure={insecure}"
        );
    }
}

#[tokio::test]
async fn explicit_invalid_domains_never_fall_back_to_url() {
    let (_dir, store) = fixture();
    let svc = Service {
        store: Mutex::new(store),
        hook: Default::default(),
    };
    let initial=svc.run(json!({"action":"create","type":"remote","source":"domain","title":"DNS","url":"good.test","rev":0})).await.unwrap();
    assert_eq!(initial["root"][0]["domains"], json!(["good.test"]));
    for domains in [json!(null), json!("bad"), json!({}), json!([])] {
        for action in ["create", "update"] {
            let a = json!({"action":action,"id":initial["root"][0]["id"],"type":"remote","source":"domain","title":"DNS","domains":domains,"url":"old.test","rev":1});
            assert!(svc.run(a.clone()).await.is_err(), "{a}");
            assert!(crate::remote::domains(&a).is_err());
        }
    }
    assert_eq!(svc.store.lock().await.snapshot().unwrap(), initial);
}

#[test]
fn domain_limit_stops_before_invalid_tail() {
    let mut names: Vec<_> = (0..100).map(|i| json!(format!("d{i}.test"))).collect();
    names.push(json!("D0.test"));
    assert_eq!(
        crate::remote::domains(&json!({"domains":names}))
            .unwrap()
            .len(),
        100
    );
    names.extend([json!("extra.test"), json!(false)]);
    let n =
        json!({"domains":names,"source":"domain","type":"remote","auto":true,"refresh_interval":0});
    assert_eq!(
        crate::remote::domains(&n).unwrap_err().to_string(),
        "one_domain_or_url_per"
    );
    assert!(crate::model::due_stamp(&n, false).is_none());
    assert!(crate::model::due_stamp(&n, true).is_none());
}

#[test]
fn url_content_never_becomes_domain_cache() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"remote","title":"URL","source":"url","url":"https://example.test/list"}),
    );
    let id = s.data.root[0]["id"].as_str().unwrap().to_owned();
    let generated = crate::dns::build_domain_hosts_content(
        "old.test",
        &["127.0.0.5".parse().unwrap()],
        "Test DNS",
    );
    s.data.entries.insert(id.clone(), generated);
    change(
        &mut s,
        json!({"action":"update","id":id,"title":"DNS","source":"domain","domains":["old.test"]}),
    );
    assert_eq!(s.data.root[0]["domain_results"], json!([]));
    assert!(!s.data.entries[&id].contains("127.0.0.5"));
}

#[test]
fn empty_imported_domain_list_stays_empty_on_rename() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"import","backup":v5_backup(json!([{"id":"1","title":"old","type":"remote","source":"domain","url":"old.test","domains":[],"domain_refresh_status":"complete","last_refresh":"old","domain_results":[{"domain":"old.test","status":"resolved","ips":["127.0.0.1"]}]}]),json!({"1":"127.0.0.1 old.test"}))}),
    );
    let id = s.data.root[0]["id"].clone();
    let backup = s.data.backup();
    assert_eq!(backup["entries"][id.as_str().unwrap()], "");
    assert_eq!(backup["manifest"]["root"][0]["url"], "");
    assert!(
        backup["manifest"]["root"][0]
            .get("domain_results")
            .is_none()
    );
    change(
        &mut s,
        json!({"action":"update","id":id,"title":"renamed","source":"domain","url":"old.test","domains":[]}),
    );
    assert_eq!(s.data.root[0]["domains"], json!([]));
    assert_eq!(s.data.root[0]["url"], "");
    assert!(crate::remote::domains(&s.data.root[0]).is_err());
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    assert!(!fs::read_to_string(&s.target).unwrap().contains("old.test"));
    assert_eq!(s.data.entries[id.as_str().unwrap()], "");
    for field in ["last_refresh", "domain_refresh_status", "domain_results"] {
        assert!(s.data.root[0].get(field).is_none());
    }
}

#[test]
fn dns_import_never_applies_obsolete_content() {
    for target in [
        json!({"domains":["new.test"],"url":"old.test"}),
        json!({"url":""}),
        json!({}),
    ] {
        let (_dir, mut s) = fixture();
        let mut item = json!({"id":"1","title":"DNS","type":"remote","source":"domain"});
        item.as_object_mut()
            .unwrap()
            .extend(target.as_object().unwrap().clone());
        change(
            &mut s,
            json!({"action":"import","backup":v5_backup(json!([item]),json!({"1":"127.0.0.1 old.test"}))}),
        );
        let id = s.data.root[0]["id"].clone();
        change(&mut s, json!({"action":"toggle","id":id,"on":true}));
        assert!(
            !fs::read_to_string(&s.target).unwrap().contains("old.test"),
            "{target}"
        );
        assert!(s.data.entries[id.as_str().unwrap()].is_empty());
    }
}

#[test]
fn dns_existing_directory_only_applies_matching_cache_through_groups() {
    let (dir, mut s) = fixture();
    s.data.root = vec![
        json!({"id":"r","type":"remote","title":"DNS","source":"domain","domains":["new.test","cached.test"],"domain_results":[
            {"domain":"old.test","ips":["127.0.0.1"],"status":"resolved"},
            {"domain":"new.test","ips":["192.0.2.1"],"status":"resolved"},
            {"domain":"cached.test","ips":["192.0.2.2"],"status":"stale"}
        ]}),
        group("g", &["r"]),
    ];
    s.data
        .entries
        .insert("r".into(), "127.0.0.1 old.test".into());
    let file = dir.0.join("data.json");
    fs::write(&file, serde_json::to_vec(&s.data).unwrap()).unwrap();
    let mut opened = Store::open(file, s.target.clone(), OpenMode::Existing).unwrap();
    change(&mut opened, json!({"action":"toggle","id":"g","on":true}));
    let text = fs::read_to_string(&s.target).unwrap();
    assert!(!text.contains("old.test"));
    assert!(text.contains("192.0.2.1 new.test"));
    assert!(text.contains("192.0.2.2 cached.test"));
    assert_eq!(
        opened.data.root[0]["domain_results"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn dns_failed_ips_cannot_be_reused_after_edit() {
    let (_dir, mut s) = fixture();
    let results =
        json!([{"domain":"a.test","ips":["192.0.2.3"],"status":"failed","error":"timeout"}]);
    let backup = v5_backup(
        json!([{"id":"1","title":"DNS","type":"remote","source":"domain","domains":["a.test"],"domain_results":results}]),
        json!({"1":"192.0.2.3 a.test"}),
    );
    change(&mut s, json!({"action":"import","backup":backup}));
    let id = s.data.root[0]["id"].clone();
    assert_eq!(s.data.root[0]["domain_results"][0]["error"], "timeout");
    assert_eq!(s.data.root[0]["domain_results"][0]["ips"], json!([]));
    s.data.root[0]["domain_results"] = results;
    change(
        &mut s,
        json!({"action":"update","id":id,"title":"DNS","source":"domain","domains":["a.test","b.test"]}),
    );
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    assert!(!fs::read_to_string(&s.target).unwrap().contains("192.0.2.3"));
}

#[test]
fn dns_import_preserves_only_matching_legacy_generator_output() {
    let generated = crate::dns::build_domain_hosts_content(
        "old.test",
        &["192.0.2.5".parse().unwrap()],
        "Provider",
    );
    for url in ["old.test", "new.test"] {
        let backup = v5_backup(
            json!([{"id":"1","title":"DNS","type":"remote","source":"domain","url":url}]),
            json!({"1":generated}),
        );
        let draft = import::parse(&serde_json::to_vec(&backup).unwrap()).unwrap();
        assert_eq!(draft.contents["1"].contains("192.0.2.5"), url == "old.test");
        if url == "old.test" {
            let row = &draft.root[0]["domain_results"][0];
            assert_eq!(row["domain"], url);
            assert_eq!(row["status"], "stale");
            assert_eq!(row["ips"], json!(["192.0.2.5"]));
        } else {
            assert!(draft.root[0].get("domain_results").is_none());
        }
    }
}

#[test]
fn dns_existing_directory_clears_empty_subscription_in_groups() {
    let (dir, mut s) = fixture();
    s.data.root = vec![
        json!({"id":"r","type":"remote","title":"DNS","source":"domain","domains":[],"url":"old.test","auto":true,"on":false}),
        group("g", &["r"]),
    ];
    s.data
        .entries
        .insert("r".into(), "127.0.0.1 old.test".into());
    let file = dir.0.join("data.json");
    fs::write(&file, serde_json::to_vec(&s.data).unwrap()).unwrap();
    let mut opened = Store::open(file, s.target.clone(), OpenMode::Existing).unwrap();
    change(&mut opened, json!({"action":"toggle","id":"g","on":true}));
    assert!(!fs::read_to_string(&s.target).unwrap().contains("old.test"));
    assert_eq!(opened.data.root[0]["url"], "");
    assert!(crate::model::due_stamp(&opened.data.root[0], true).is_none());
}

#[test]
fn dns_existing_directory_rejects_malformed_fields_without_rewriting() {
    let (dir, mut s) = fixture();
    let file = dir.0.join("data.json");
    s.data.entries.insert("r".into(), String::new());
    for (field, value) in [
        ("domains", json!([123])),
        (
            "domain_results",
            json!([["x.test", [], "failed", null, null, null]]),
        ),
        ("url", json!(123)),
    ] {
        let mut node = json!({"id":"r","type":"remote","title":"DNS","source":"domain","on":false});
        node[field] = value;
        s.data.root = vec![node];
        let bytes = serde_json::to_vec(&s.data).unwrap();
        fs::write(&file, &bytes).unwrap();
        assert!(
            Store::open(file.clone(), s.target.clone(), OpenMode::Existing).is_err(),
            "{field}"
        );
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }
}

#[test]
fn dns_import_syncs_legacy_target_before_export() {
    let (_dir, mut s) = fixture();
    let backup = v5_backup(
        json!([{"id":"1","title":"DNS","type":"remote","source":"domain","url":"old.test","domains":["https://NEW.test/path","second.test"]}]),
        json!({"1":""}),
    );
    let draft = import::parse(&serde_json::to_vec(&backup).unwrap()).unwrap();
    assert_eq!(draft.root[0]["url"], "new.test");
    change(&mut s, json!({"action":"import","backup":backup}));
    let exported = s.data.backup();
    let n = &exported["manifest"]["root"][0];
    assert_eq!(n["url"], "new.test");
    assert_eq!(n["domains"], json!(["new.test", "second.test"]));
}

#[test]
fn domain_targets_follow_original_extraction_rules() {
    for invalid in [
        "https://example.test:bad/path",
        "https://first.test/ https://second.test",
        "https://example.org:443,second.test",
        "https://",
        "192.168.1.1/x",
        r"https://first.test\@second.test/path",
        "file://first.test/path",
        "javascript://example.org",
        "custom://example.org/path",
        "https://127.10/path",
        "https://example.org:65536/path",
        "example.org:api.example.org",
    ] {
        let (_dir, mut s) = fixture();
        let request = json!({"action":"create","type":"remote","source":"domain","domains":[invalid],"title":"DNS","rev":0});
        assert!(s.change(&request, false).is_err(), "{invalid}");
        assert!(s.data.root.is_empty());
    }
    for valid in [
        "example.org.",
        "example.org:443/path",
        "example.org/path",
        "https://example.org./path",
        "ftp://example.org/file",
        "ws://example.org:8080/path",
        "wss://example.org",
        "http://user:pass@example.org:8080/a/b",
    ] {
        assert_eq!(
            crate::remote::domains(&json!({"url":valid})).unwrap(),
            ["example.org"],
            "{valid}"
        );
    }
    assert_eq!(
        crate::remote::domains(&json!({"url":"bücher.de/path"})).unwrap(),
        ["xn--bcher-kva.de"]
    );
    assert_eq!(
        crate::remote::domains(&json!({"domains":[" BÜCHER.de ","xn--bcher-kva.de"]})).unwrap(),
        ["xn--bcher-kva.de"]
    );
    assert_eq!(
        crate::remote::domains(&json!({"url":"https://bücher.de/path"})).unwrap(),
        ["xn--bcher-kva.de"]
    );
}

#[test]
fn dns_import_rejects_positional_cache_rows() {
    let backup = v5_backup(
        json!([{"id":"1","title":"old","type":"remote","source":"domain","domains":["a.test"],
        "domain_results":[["a.test",["192.0.2.1"],"resolved",null,null,null]]}]),
        json!({"1":""}),
    );
    assert_eq!(
        import::parse(&serde_json::to_vec(&backup).unwrap())
            .unwrap_err()
            .to_string(),
        "invalid_data"
    );
    let (_dir, mut store) = fixture();
    let error = store
        .change(&json!({"action":"import","rev":0,"backup":backup}), false)
        .unwrap_err();
    assert_eq!(error.to_string(), "invalid_data");
    assert!(store.data.root.is_empty());
}

#[test]
fn dns_export_tracks_first_domain_after_edit() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"remote","title":"DNS","source":"domain","url":"old.test"}),
    );
    let id = s.data.root[0]["id"].clone();
    change(
        &mut s,
        json!({"action":"update","id":id,"title":"DNS","source":"domain","url":"old.test","domains":["https://New.Test/path","other.test"]}),
    );
    let exported = s.data.backup();
    let node = &exported["manifest"]["root"][0];
    assert_eq!(node["domains"], json!(["new.test", "other.test"]));
    assert_eq!(node["url"], "new.test");
}

#[test]
fn imported_dns_duplicates_keep_the_first_normalized_record() {
    let (_dir, mut s) = fixture();
    let results = json!([
        {"domain":"BÜCHER.de","ips":["192.0.2.1"],"status":"resolved"},
        {"domain":"xn--bcher-kva.de","ips":["192.0.2.2"],"status":"resolved"}
    ]);
    let backup = v5_backup(
        json!([{"id":"1","title":"old","type":"remote","source":"domain","domains":[" BÜCHER.de ","xn--bcher-kva.de"],"domain_results":results}]),
        json!({"1":""}),
    );
    change(&mut s, json!({"action":"import","backup":backup}));
    let n = &s.data.root[0];
    assert_eq!(n["domains"], json!(["xn--bcher-kva.de"]));
    assert_eq!(n["domain_results"].as_array().unwrap().len(), 1);
    assert_eq!(n["domain_results"][0]["domain"], "xn--bcher-kva.de");
    assert_eq!(n["domain_results"][0]["ips"][0], "192.0.2.1");
    let id = n["id"].clone();
    // Already persisted duplicates must follow the same policy on the next edit.
    s.data.root[0]["domain_results"] = results;
    change(
        &mut s,
        json!({"action":"update","id":id,"source":"domain","title":"DNS","domains":["bücher.de","other.test"]}),
    );
    assert_eq!(s.data.root[0]["domain_results"][0]["ips"][0], "192.0.2.1");
}

#[test]
fn domain_edits_preserve_only_matching_records() {
    let (_dir, mut s) = fixture();
    change(
        &mut s,
        json!({"action":"create","type":"remote","title":"test","source":"domain","domains":["a.test","b.test"]}),
    );
    let id = s.data.root[0]["id"].clone();
    s.data.root[0]["domain_results"] = json!([{"domain":"a.test","status":"resolved","ips":["127.0.0.1"]},{"domain":" B.Test ","status":"resolved","ips":["127.0.0.2"]}]);
    change(
        &mut s,
        json!({"action":"update","id":id,"title":"changed","source":"domain","domains":["b.test","c.test"]}),
    );
    let results = &s.data.root[0]["domain_results"];
    assert_eq!(results.as_array().unwrap().len(), 1);
    assert_eq!(results[0]["ips"][0], "127.0.0.2");
}
#[test]
fn unlimited_history_and_batch_deletion() {
    let (_dir, mut s) = fixture();
    let mut data = serde_json::to_value(&s.data).unwrap();
    data["history"] = json!(
        (0..55)
            .map(|i| json!({"date":"2026-12-27","text":i.to_string()}))
            .collect::<Vec<_>>()
    );
    s.data = serde_json::from_value(data).unwrap();
    change(&mut s, json!({"action":"recording","limit":0}));
    change(
        &mut s,
        json!({"action":"deleteHistory","indices":[0,2,2],"confirm":true}),
    );
    let v = s.snapshot().unwrap();
    assert_eq!(v["history"].as_array().unwrap().len(), 53);
    assert_eq!(v["history"][1]["text"], "3");
    let mut trim = json!({"action":"recording","limit":50,"rev":2,"confirm":true,"trimCount":2});
    assert_eq!(s.change(&trim, false).unwrap_err().to_string(), "conflict");
    assert_eq!(s.snapshot().unwrap(), v);
    assert!(
        s.change(&json!({"action":"recording","limit":50,"rev":2}), false)
            .is_err()
    );
    trim["trimCount"] = json!(3);
    s.change(&trim, false).unwrap();
    assert_eq!(
        s.snapshot().unwrap()["history"].as_array().unwrap().len(),
        50
    );
}
#[tokio::test]
async fn configured_port_detects_conflict() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let parse = || {
        web::parse(["--web".into(), "--web-port".into(), port.to_string()].into_iter())
            .unwrap()
            .1
            .unwrap()
    };
    assert!(web::Access::prepare(parse(), None).await.is_err());
    drop(listener);
    assert_eq!(
        web::Access::prepare(parse(), None).await.unwrap().0.hosts,
        [format!("127.0.0.1:{port}")]
    );
}

#[test]
fn copying_same_ids_to_another_directory_changes_draft_scope() {
    let (dir, mut store) = fixture();
    change(
        &mut store,
        json!({"action":"create","type":"local","title":"dev"}),
    );
    let copy_dir = dir.0.join("copy");
    fs::create_dir(&copy_dir).unwrap();
    let file = copy_dir.join("state.json");
    let copy = Store::open(
        file.clone(),
        store.target.clone(),
        OpenMode::Copy(&store.data),
    )
    .unwrap();
    assert_eq!(copy.data.root, store.data.root);
    let scope = copy.snapshot().unwrap()["draftScope"].clone();
    assert_ne!(scope, store.snapshot().unwrap()["draftScope"]);
    copy.persist(&copy.data).unwrap();
    assert!(Store::open(file.clone(), store.target.clone(), OpenMode::Existing).is_err());
    drop(copy);
    let reopened = Store::open(file, store.target.clone(), OpenMode::Existing).unwrap();
    assert_eq!(scope, reopened.snapshot().unwrap()["draftScope"]);
}
#[tokio::test]
async fn web_checks_file_access_only_for_the_final_import_set() {
    let (dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        hook: Default::default(),
    };
    let url = reqwest::Url::from_file_path(dir.0.join("private"))
        .unwrap()
        .to_string();
    let backup = v5_backup(
        json!([
        {"type":"local","id":"1","title":"local"},
        {"type":"remote","id":"2","title":"file","url":url},
        {"type":"group","id":"3","title":"indirect","include":["2"]}]),
        json!({"1":"::1 ok","2":"::1 old"}),
    );
    let import = |id: &str| json!({"action":"import","rev":0,"backup":backup,"selection":[id]});
    for id in ["2", "3"] {
        assert_eq!(
            svc.run(import(id)).await.unwrap_err().to_string(),
            "desktop_only"
        );
    }
    assert_eq!(
        svc.run(import("1")).await.unwrap()["root"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[tokio::test]
async fn imported_subscriptions_stay_off_until_manual_refresh() {
    let (dir, s) = fixture();
    let svc = Service {
        store: Mutex::new(s),
        hook: Default::default(),
    };
    let file = dir.0.join("hosts.txt");
    fs::write(&file, "::1 refreshed").unwrap();
    let url = reqwest::Url::from_file_path(file).unwrap().to_string();
    let imported=svc.dispatch(json!({"action":"import","rev":0,"backup":v5_backup(json!([{"id":"1","title":"old","type":"remote","url":url}]),json!({"1":"::1 old"}))}),true).await.unwrap();
    let id = &imported["root"][0]["id"];
    let edited=svc.dispatch(json!({"action":"update","id":id,"rev":1,"title":"new","url":url,"auto":true,"refresh_interval":1}),true).await.unwrap();
    assert_eq!(edited["root"][0]["auto"], false);
    assert_eq!(edited["entries"][id.as_str().unwrap()], "::1 old");
    let fresh = svc
        .dispatch(json!({"action":"refresh","rev":2,"id":id}), true)
        .await
        .unwrap();
    assert_eq!(fresh["root"][0]["auto"], true);
}
async fn test_dns_service(s: &mut Store) -> tokio::task::JoinHandle<()> {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            socket,
            Router::new().fallback(|uri: axum::http::Uri| async move {
                if uri.query() == Some("name=good.test") {
                    (
                        StatusCode::OK,
                        Json(json!({"Status":0,"Answer":[{"type":1,"data":"192.0.2.1"}]})),
                    )
                } else {
                    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})))
                }
            }),
        )
        .await
        .unwrap()
    });
    s.data.dns = "custom".into();
    s.data.custom = format!("http://{addr}/?name={{domain}}");
    server
}

#[tokio::test]
async fn invalid_legacy_dns_body_requires_manual_refresh() {
    for records in [
        None,
        Some(json!([])),
        Some(json!([{"domain":"removed.test","status":"resolved","ips":["127.0.0.1"]}])),
        Some(json!([{"domain":"good.test","status":"failed","ips":[],"error":"timeout"}])),
    ] {
        check_manual_refresh(records).await;
    }
}

async fn check_manual_refresh(records: Option<Value>) {
    let (dir, mut store) = fixture();
    let server = test_dns_service(&mut store).await;
    store.data.startup = true;
    change(
        &mut store,
        json!({"action":"create","title":"DNS","type":"remote","source":"domain","domains":["good.test"],"refresh_interval":1}),
    );
    let n = &mut store.data.root[0];
    assert!(crate::model::due_stamp(n, false).is_some());
    let id = n["id"].as_str().unwrap().to_owned();
    n["on"] = json!(true);
    n["domain_refresh_status"] = json!("complete");
    n["last_refresh"] = json!("old");
    n["last_attempt_ms"] = json!(1);
    if let Some(rows) = records {
        n["domain_results"] = rows;
    }
    store
        .data
        .entries
        .insert(id.clone(), "127.0.0.1 removed.test".into());
    let file = dir.0.join("data.json");
    fs::write(&file, serde_json::to_vec(&store.data).unwrap()).unwrap();
    let opened = Store::open(file, store.target.clone(), OpenMode::Existing).unwrap();
    let svc = Service {
        store: Mutex::new(opened),
        hook: Default::default(),
    };
    svc.refresh_batch(true, true).await;
    svc.refresh_batch(true, false).await;
    let before = svc.store.lock().await.snapshot().unwrap();
    assert!(
        !before["entries"][&id]
            .as_str()
            .unwrap()
            .contains("127.0.0.1")
    );
    assert!(
        before["entries"][&id]
            .as_str()
            .unwrap()
            .lines()
            .all(|line| line.starts_with('#'))
    );
    assert!(!before["system"].as_str().unwrap().contains("good.test"));
    let n = &before["root"][0];
    assert_eq!(n["auto"], false);
    for key in ["domain_refresh_status", "last_refresh", "last_attempt_ms"] {
        assert!(n.get(key).is_none());
    }
    let fresh = svc
        .run(json!({"action":"refresh","id":id,"rev":before["rev"]}))
        .await
        .unwrap();
    assert_eq!(fresh["root"][0]["auto"], true);
    assert!(
        fresh["system"]
            .as_str()
            .unwrap()
            .contains("192.0.2.1 good.test")
    );
    server.abort();
}

#[tokio::test]
async fn dns_import_requires_complete_refresh_before_scheduling() {
    let (_dir, mut store) = fixture();
    let server = test_dns_service(&mut store).await;
    let both = json!(["good.test", "bad.test"]);
    let backup = v5_backup(
        json!([{"id":"1","title":"DNS","type":"remote","source":"domain","domains":both}]),
        json!({"1":""}),
    );
    change(&mut store, json!({"action":"import","backup":backup}));
    let id = store.data.root[0]["id"].clone();
    let svc = Service {
        store: Mutex::new(store),
        hook: Default::default(),
    };
    for (rev, status, auto) in [
        (1, "partial", false),
        (3, "complete", true),
        (5, "partial", true),
    ] {
        if rev > 1 {
            let names = if rev == 3 {
                json!(["good.test"])
            } else {
                both.clone()
            };
            svc.run(json!({"action":"update","rev":rev-1,"id":id,"title":"DNS","source":"domain","domains":names})).await.unwrap();
        }
        let result = svc
            .run(json!({"action":"refresh","rev":rev,"id":id}))
            .await
            .unwrap();
        let n = &result["root"][0];
        assert_eq!(n["domain_refresh_status"], status);
        assert_eq!(n["domain_results"][0]["ips"][0], "192.0.2.1");
        assert_eq!(n["auto"], auto);
        assert_eq!(crate::model::due_stamp(n, true).is_some(), auto);
    }
    server.abort();
}

#[tokio::test]
async fn legacy_domain_refresh_persists_normalized_name_even_on_failure() {
    let (dir, mut store) = fixture();
    let server = test_dns_service(&mut store).await;
    let svc = Service {
        store: Mutex::new(store),
        hook: Default::default(),
    };
    let backup = v5_backup(
        json!([{"id":"1","title":"old","type":"remote","source":"domain","url":"  Legacy.Test  "}]),
        json!({"1":""}),
    );
    let imported = svc
        .run(json!({"action":"import","rev":0,"backup":backup}))
        .await
        .unwrap();
    let result = svc
        .run(json!({"action":"refresh","id":imported["root"][0]["id"],"rev":1}))
        .await
        .unwrap();
    server.abort();
    let disk: Value = serde_json::from_slice(&fs::read(dir.0.join("state.json")).unwrap()).unwrap();
    for n in [&result["root"][0], &disk["root"][0]] {
        assert_eq!(n["domain_results"][0]["domain"], "legacy.test");
        assert_eq!(n["domain_results"][0]["status"], "failed");
        assert_eq!(n["domain_results"][0]["error"], "dns_http");
        assert_eq!(n["domain_results"][0]["error_status"], 503);
        assert_eq!(n["domains"], json!(["legacy.test"]));
        assert_eq!(n["url"], "legacy.test");
    }
}

#[tokio::test]
async fn failed_dns_attempt_does_not_restore_removed_domains_or_advance_success() {
    let (_dir, mut s) = fixture();
    let server = test_dns_service(&mut s).await;
    change(
        &mut s,
        json!({"action":"create","type":"remote","source":"domain","domains":["a.test"],"title":"DNS"}),
    );
    let id = s.data.root[0]["id"].as_str().unwrap().to_string();
    s.data.entries.insert(
        id.clone(),
        crate::dns::build_domain_hosts_content(
            "a.test",
            &["127.0.0.1".parse().unwrap()],
            "Test DNS",
        ),
    );
    s.data.root[0]["last_refresh"] = json!("old");
    s.data.root[0]["last_refresh_ms"] = json!(1);
    change(&mut s, json!({"action":"toggle","id":id,"on":true}));
    change(
        &mut s,
        json!({"action":"update","id":id,"source":"domain","domains":["b.test"],"title":"DNS"}),
    );
    assert!(!s.data.entries[&id].contains("a.test"));
    let svc = Service {
        store: Mutex::new(s),
        hook: Default::default(),
    };
    let result = svc
        .run(json!({"action":"refresh","id":id,"rev":3}))
        .await
        .unwrap();
    server.abort();
    let n = &result["root"][0];
    assert_eq!(n["domain_refresh_status"], "failed");
    assert_eq!(n["last_refresh"], "old");
    assert_eq!(n["last_refresh_ms"], 1);
    assert!(n["last_attempt_ms"].as_i64().unwrap() > 1);
    assert!(!result["system"].as_str().unwrap().contains("a.test"));
    assert!(result["entries"][&id].as_str().unwrap().contains("b.test"));
}

#[test]
fn refresh_reply_reports_dns_failures_and_preserves_data() {
    for status in ["partial", "failed", "complete"] {
        let data = json!({"domain_refresh_status":status});
        let reply = refresh_reply(data.clone(), true);
        assert_eq!(reply["data"], data);
        assert_eq!(reply["changed"], true);
        assert_eq!(reply["success"], status == "complete");
        if status != "complete" {
            assert_eq!(reply["code"], format!("domain_{status}"));
            assert!(reply["message"].as_str().is_some_and(|s| !s.is_empty()));
        }
    }
    assert_eq!(refresh_reply(json!({}), false)["success"], true);
}

#[test]
fn errors_identify_client_list_and_empty_selection() {
    assert_eq!(
        web::names("0.0.0.0", "web_allow").unwrap_err().to_string(),
        "web_allow"
    );
    let (_dir, mut s) = fixture();
    assert_eq!(
        s.change(&json!({"action":"apply","rev":s.data.rev}), false)
            .unwrap_err()
            .to_string(),
        "no_enabled_profiles"
    );
}

#[test]
fn default_http_port_accepts_only_matching_origins() {
    let mut access = local_access();
    access.hosts = vec!["example.test:80".into(), "[::1]:80".into()];
    let peer = "127.0.0.1".parse().unwrap();
    for (host, origin, allowed) in [
        ("example.test", "http://example.test:80", true),
        ("[::1]:80", "http://[::1]", true),
        ("example.test:81", "http://example.test", false),
        ("example.test", "https://example.test", false),
        ("example.test", "http://other.test", false),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert("host", host.parse().unwrap());
        headers.insert("origin", origin.parse().unwrap());
        assert_eq!(access.permits(peer, &headers), allowed);
    }
}
#[test]
fn batch_drafts_roll_back_on_any_conflict() {
    let (_dir, mut s) = fixture();
    for title in ["a", "b"] {
        change(
            &mut s,
            json!({"action":"create","title":title,"type":"local","text":"# before"}),
        );
    }
    let mut a = json!({"action":"toggle","rev":2,"id":s.data.root[0]["id"],"on":true,"drafts":[
       {"id":s.data.root[0]["id"],"base":"# before","text":"::1 new.test"},
       {"id":s.data.root[1]["id"],"base":"wrong","text":"# after"}]});
    let before = fs::read(&s.target).unwrap();
    assert_eq!(
        s.change(&a, false).unwrap_err().to_string(),
        "draft_conflict"
    );
    assert_eq!(fs::read(&s.target).unwrap(), before);
    assert_eq!(s.data.rev, 2);
    assert!(s.data.entries.values().all(|v| v == "# before"));
    a["drafts"][1]["base"] = json!("# before");
    a["draftScope"] = json!("another-directory");
    assert_eq!(s.change(&a, false).unwrap_err().to_string(), "conflict");
    a["draftScope"] = s.snapshot().unwrap()["draftScope"].clone();
    s.change(&a, false).unwrap();
    assert!(
        fs::read_to_string(&s.target)
            .unwrap()
            .contains("::1 new.test")
    );
    assert!(s.data.entries.values().any(|v| v == "# after"));
}

#[tokio::test]
async fn refresh_endpoint_uses_json_for_failure_codes() {
    let (_dir, mut store) = fixture();
    change(
        &mut store,
        json!({"action":"create","type":"local","title":"dev"}),
    );
    let local = store.data.root[0]["id"].as_str().unwrap().to_owned();
    let bad = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", bad.local_addr().unwrap());
    change(
        &mut store,
        json!({"action":"create","type":"remote","url":url,"title":"remote"}),
    );
    let remote = store
        .data
        .root
        .iter()
        .find(|n| n["type"] == "remote")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let svc = Arc::new(Service {
        store: Mutex::new(store),
        hook: Mutex::new(String::new()),
    });
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let server = serve(svc, Router::new(), vec![socket], local_access());
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    drop(bad);
    for (id, code) in [
        ("", "bad_id"),
        ("unknown", "invalid_id"),
        (&local, "not_remote"),
        (&remote, "fetch_failed"),
    ] {
        let response = http
            .get(format!("http://{addr}/api/refresh?id={id}"))
            .header("host", HOST)
            .header("x-switchhosts", server.code.as_ref().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let v: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(v["code"], code);
        assert_eq!(v["success"], false);
        assert!(v["message"].as_str().is_some_and(|s| !s.is_empty()));
    }
    server.stop().await.unwrap();
}

#[tokio::test]
async fn simultaneous_listeners_never_share_credentials() {
    let (_dir, store) = fixture();
    let svc = Arc::new(Service {
        store: Mutex::new(store),
        hook: Mutex::new(String::new()),
    });
    let start = || async {
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        (
            addr,
            serve(svc.clone(), Router::new(), vec![socket], local_access()),
        )
    };
    let (a, old) = start().await;
    let (b, new) = start().await;
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let check = |addr, server: &Server| {
        http.get(format!("http://{addr}/api/list"))
            .header("host", HOST)
            .header("x-switchhosts", server.code.as_ref().unwrap())
            .send()
    };
    assert_eq!(check(a, &old).await.unwrap().status(), StatusCode::OK);
    assert_eq!(
        check(a, &new).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        check(b, &old).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let previous = old.session.clone();
    old.stop().await.unwrap();
    assert!(previous.read().unwrap().is_none());
    assert_eq!(check(b, &new).await.unwrap().status(), StatusCode::OK);
    new.stop().await.unwrap();
}

#[test]
fn draft_namespace_is_stable() {
    let (_dir, mut store) = fixture();
    store.file = "abc".into();
    #[cfg(windows)]
    assert_eq!(
        store.snapshot().unwrap()["draftScope"],
        "v1-cec64e155111225d"
    );
    #[cfg(not(windows))]
    assert_eq!(
        store.snapshot().unwrap()["draftScope"],
        "v1-e71fa2190541574b"
    );
}
#[tokio::test]
async fn refresh_distinguishes_bad_body_and_rolled_back_apply() {
    let (_dir, mut store) = fixture();
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", socket.local_addr().unwrap());
    let body = Arc::new(Mutex::new(String::new()));
    let response = body.clone();
    let mock = tokio::spawn(async move {
        axum::serve(
            socket,
            Router::new().route(
                "/",
                get(move || async move { response.lock().await.clone() }),
            ),
        )
        .await
        .unwrap();
    });
    change(
        &mut store,
        json!({"action":"create","type":"remote","title":"test","url":url}),
    );
    let id = store.data.root[0]["id"].clone();
    change(&mut store, json!({"action":"toggle","id":id,"on":true}));
    let before = store.data.root[0].clone();
    store.target = _dir.0.clone();
    let svc = Arc::new(Service {
        store: Mutex::new(store),
        hook: Mutex::new(String::new()),
    });
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let server = serve(svc.clone(), Router::new(), vec![socket], local_access());
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    for (content, code) in [
        ("", "fetch_failed"),
        ("<html>login</html>", "fetch_failed"),
        ("\u{feff}", "fetch_failed"),
        ("\u{feff} \n<html>login</html>", "fetch_failed"),
        ("::1 new.test", "apply_failed"),
    ] {
        *body.lock().await = content.to_owned();
        let response = http
            .get(format!(
                "http://{addr}/api/refresh?id={}",
                id.as_str().unwrap()
            ))
            .header("host", HOST)
            .header("x-switchhosts", server.code.as_ref().unwrap())
            .send()
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(v["code"], code);
        if code == "apply_failed" {
            assert_eq!(v["changed"], false);
            assert_eq!(v["data"], before);
        }
    }
    let get = || {
        http.get(format!(
            "http://{addr}/api/refresh?id={}",
            id.as_str().unwrap()
        ))
        .header("host", HOST)
        .header("x-switchhosts", server.code.as_ref().unwrap())
        .send()
    };
    let file;
    {
        let mut s = svc.store.lock().await;
        s.target = _dir.0.join("hosts");
        file = s.file.clone();
        fs::create_dir(file.with_extension("tmp")).unwrap();
    }
    let reply: Value =
        serde_json::from_slice(&get().await.unwrap().bytes().await.unwrap()).unwrap();
    assert_eq!(reply["code"], "storage_failed");
    assert_eq!(reply["rolledBack"], true);
    assert_eq!(reply["data"], before);
    fs::remove_dir(file.with_extension("tmp")).unwrap();
    {
        let mut s = svc.store.lock().await;
        change(&mut s, json!({"action":"toggle","id":id,"on":false}));
        s.target = _dir.0.clone();
    }
    let reply: Value =
        serde_json::from_slice(&get().await.unwrap().bytes().await.unwrap()).unwrap();
    let saved: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(reply["code"], "snapshot_failed");
    assert_eq!(reply["changed"], true);
    assert_eq!(reply["data"], saved["root"][0]);
    assert_eq!(saved["entries"][id.as_str().unwrap()], "::1 new.test");
    svc.store.lock().await.target = _dir.0.join("hosts");
    for (text, changed) in [
        ("::1 another.test\n", true),
        ("::1 another.test\r\n", false),
        ("::1 another.test\r", false),
    ] {
        *body.lock().await = text.into();
        let reply: Value =
            serde_json::from_slice(&get().await.unwrap().bytes().await.unwrap()).unwrap();
        assert_eq!(reply["success"], true);
        assert_eq!(reply["changed"], changed);
        assert_eq!(
            svc.store.lock().await.data.entries[id.as_str().unwrap()],
            "::1 another.test\n"
        );
    }
    server.stop().await.unwrap();
    mock.abort();
}

#[tokio::test]
async fn late_http_failure_does_not_throttle_a_new_dns_target() {
    http_during_edit(DuringEdit::Target, false).await;
}

#[tokio::test]
async fn late_http_failure_keeps_backoff_after_history_change() {
    http_during_edit(DuringEdit::History, false).await;
}

#[tokio::test]
async fn startup_refresh_survives_history_change_but_not_target_change() {
    http_during_edit(DuringEdit::History, true).await;
    http_during_edit(DuringEdit::Target, true).await;
}

#[tokio::test]
async fn startup_refresh_cannot_switch_to_overwrite_in_flight() {
    http_during_edit(DuringEdit::Overwrite, true).await;
}

#[derive(Clone, Copy, PartialEq)]
enum DuringEdit {
    Target,
    History,
    Overwrite,
}

async fn http_during_edit(edit: DuringEdit, success: bool) {
    let switch_target = edit == DuringEdit::Target;
    let (_dir, mut store) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    change(
        &mut store,
        json!({"action":"create","type":"remote","title":"old","url":url,"refresh_interval":if success {0}else{1}}),
    );
    store.data.startup = true;
    if edit == DuringEdit::Overwrite {
        store.data.root[0]["on"] = json!(true);
    }
    let id = store.data.root[0]["id"].clone();
    let svc = Arc::new(Service {
        store: Mutex::new(store),
        hook: Mutex::new(String::new()),
    });
    let worker = svc.clone();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = calls.clone();
    let mock = tokio::spawn(async move {
        let route = get(move || {
            let worker = worker.clone();
            let id = id.clone();
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                let mut s = worker.store.lock().await;
                if switch_target {
                    change(
                        &mut s,
                        json!({"action":"update","id":id,"title":"new","source":"domain","domains":["new.test"],"refresh_interval":if success {0}else{1}}),
                    );
                } else if edit == DuringEdit::Overwrite {
                    change(
                        &mut s,
                        json!({"action":"settings","overwrite":true,"confirm":true}),
                    );
                } else {
                    change(&mut s, json!({"action":"recording","disabled":true}));
                }
                if success {
                    (StatusCode::OK, "127.0.0.1 refreshed.test")
                } else {
                    (StatusCode::SERVICE_UNAVAILABLE, "")
                }
            }
        });
        axum::serve(listener, Router::new().route("/", route))
            .await
            .unwrap();
    });
    svc.refresh_batch(true, success).await;
    if !switch_target && !success {
        svc.refresh_batch(true, false).await;
    }
    mock.abort();
    let s = svc.store.lock().await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(s.data.root[0]["source"] == "domain", switch_target);
    if edit == DuringEdit::Overwrite {
        assert_eq!(
            fs::read_to_string(&s.target).unwrap(),
            "127.0.0.1 localhost\n"
        );
        assert!(s.data.root[0].get("last_refresh").is_none());
        return;
    }
    assert_eq!(s.data.no_history, !switch_target);
    if success {
        assert_eq!(s.data.root[0]["last_refresh"].is_string(), !switch_target);
        assert_eq!(
            s.data
                .entries
                .values()
                .next()
                .unwrap()
                .contains("refreshed.test"),
            !switch_target
        );
    } else {
        assert!(crate::model::due_stamp(&s.data.root[0], false).is_some());
        assert_eq!(s.retry.is_empty(), switch_target);
    }
}

#[tokio::test]
async fn switching_directory_cancels_inflight_and_queued_subscriptions() {
    switch_during_refresh(false, true, "::1 from-old-queue.test").await;
    // Neither a matching revision and startup flag nor a download error can carry work across opens.
    switch_during_refresh(true, false, "::1 from-old-queue.test").await;
    switch_during_refresh(true, false, "<html>failed</html>").await;
}
async fn switch_during_refresh(startup: bool, bump_rev: bool, body: &'static str) {
    use tokio::sync::Notify;
    let (_a, mut a) = fixture();
    let (_b, mut b) = fixture();
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", socket.local_addr().unwrap());
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (start, go, count) = (started.clone(), release.clone(), calls.clone());
    let mock = tokio::spawn(async move {
        axum::serve(
            socket,
            Router::new().route(
                "/",
                get(move || {
                    let (start, go, count) = (start.clone(), go.clone(), count.clone());
                    async move {
                        if count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                            start.notify_one();
                            go.notified().await;
                        }
                        body
                    }
                }),
            ),
        )
        .await
        .unwrap();
    });
    for title in ["one", "two"] {
        change(
            &mut a,
            json!({"action":"create","type":"remote","title":title,"url":url,"refresh_interval":0}),
        );
    }
    a.data.startup = true;
    for n in &mut a.data.root {
        n["on"] = json!(true);
    }
    b.data = a.data.clone();
    b.data.startup = startup;
    if bump_rev {
        b.data.rev += 1;
    }
    let entries = b.data.entries.clone();
    let hosts = fs::read(&b.target).unwrap();
    let svc = Arc::new(Service {
        store: Mutex::new(a),
        hook: Mutex::new(String::new()),
    });
    let worker = svc.clone();
    let task = tokio::spawn(async move {
        worker.refresh_batch(true, true).await;
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    *svc.store.lock().await = b;
    release.notify_one();
    task.await.unwrap();
    mock.abort();
    let current = svc.store.lock().await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(current.retry.is_empty());
    assert_eq!(current.data.entries, entries);
    assert_eq!(fs::read(&current.target).unwrap(), hosts);
}

#[test]
fn refresh_intervals_must_fit_the_scheduler() {
    let (_dir, mut store) = fixture();
    for invalid in [json!(-1), json!(i64::MAX as u64 + 1)] {
        let action = json!({"action":"create","rev":0,"type":"remote","title":"URL","url":"https://example.test","refresh_interval":invalid});
        assert_eq!(
            store.change(&action, false).unwrap_err().to_string(),
            "enter_a_nonnegative_interval_in"
        );
    }
    let backup = v5_backup(
        json!([{"id":"1","type":"remote","url":"https://example.test","refresh_interval":i64::MAX as u64 + 1}]),
        json!({"1":""}),
    );
    assert!(import::parse(&serde_json::to_vec(&backup).unwrap()).is_err());
    assert_eq!(
        crate::model::refresh_seconds(&json!(i64::MAX)),
        Some(i64::MAX)
    );
    assert_eq!(crate::model::refresh_seconds(&json!(0)), Some(0));
}

#[test]
fn queued_refresh_rechecks_startup_and_interval_even_when_stamp_matches() {
    let mut data = Data::default();
    data.root.push(json!({"id":"r","type":"remote","auto":true,"refresh_interval":10,"last_attempt":"stamp","last_attempt_ms":1}));
    let stamp = json!("stamp");
    assert_eq!(data.queued_refresh("r", &stamp, true), None);
    assert!(data.queued_refresh("r", &stamp, false).is_some());
    data.root[0]["refresh_interval"] = json!(0);
    assert_eq!(data.queued_refresh("r", &stamp, false), None);
    data.startup = true;
    assert!(data.queued_refresh("r", &stamp, true).is_some());
    data.root[0]["auto"] = json!(false);
    assert_eq!(data.queued_refresh("r", &stamp, true), None);
}

#[test]
fn foreign_directories_never_become_empty_profiles() {
    let (dir, store) = fixture();
    let file = dir.0.join("data.json");
    for value in [
        json!({"app":"external","records":[1,2,3]}),
        json!({}),
        json!({"rev":1,"root":[],"entries":{},"records":[1]}),
        json!({"root":"bad","entries":[]}),
    ] {
        let original = serde_json::to_vec(&value).unwrap();
        fs::write(&file, &original).unwrap();
        for mode in [OpenMode::Existing, OpenMode::Startup] {
            assert!(Store::open(file.clone(), store.target.clone(), mode).is_err());
            assert_eq!(fs::read(&file).unwrap(), original);
        }
    }
}

#[test]
fn existing_directory_rejects_cycles_without_writing() {
    let (dir, mut store) = fixture();
    store.data.root = vec![
        json!({"type":"group","title":"A","id":"a","on":false,"include":["b"]}),
        json!({"type":"group","title":"B","id":"b","on":false,"include":["a"]}),
        json!({"id":"dns","type":"remote","title":"DNS","source":"domain","domains":["good.test"],"auto":true}),
    ];
    store
        .data
        .entries
        .insert("dns".into(), "127.0.0.1 obsolete.test".into());
    let file = dir.0.join("data.json");
    let bytes = serde_json::to_vec(&store.data).unwrap();
    fs::write(&file, &bytes).unwrap();
    assert!(
        matches!(Store::open(file.clone(),store.target.clone(),OpenMode::Existing),Err(e) if e.to_string()=="cyclic_reference")
    );
    let destination = dir.0.join("repaired");
    repair_groups(&dir.0, &destination).unwrap();
    assert!(repair_groups(&dir.0, &destination).is_err());
    let copy: Value =
        serde_json::from_slice(&fs::read(destination.join("data.json")).unwrap()).unwrap();
    assert_eq!(copy["entries"], json!(store.data.entries));
    assert_eq!(copy["root"][2], store.data.root[2]);
    let mut repaired = Store::open(
        destination.join("data.json"),
        store.target.clone(),
        OpenMode::Existing,
    )
    .unwrap();
    assert_eq!(repaired.data.root[0]["include"], json!(["b"]));
    assert_eq!(repaired.data.root[1]["include"], json!([]));
    change(&mut repaired, json!({"action":"recording","disabled":true}));
    assert_eq!(fs::read(&file).unwrap(), bytes);
}

#[test]
fn repair_groups_isolates_bad_ca_in_live_and_trashed_folders() {
    for location in ["root", "trash"] {
        let (dir, store) = fixture();
        let mut data = json!(store.data);
        data["root"] = json!([{"type":"group","title":"Cycle","id":"g","include":["g"]}]);
        data[location].as_array_mut().unwrap().push(json!({
            "type":"folder","title":"Folder","id":"f","children":[{
                "type":"remote","title":"Remote","id":"r","url":"https://example.test",
                "custom_ca_pem":"INVALID_SECRET","auto":true
            }]
        }));
        data["entries"]["r"] = json!("::1 cached.test");
        let original = serde_json::to_vec(&data).unwrap();
        let source = dir.0.join("data.json");
        fs::write(&source, &original).unwrap();
        let dest = dir.0.join("repaired");
        repair_groups(&dir.0, &dest).unwrap();
        assert_eq!(fs::read(source).unwrap(), original);
        let file = dest.join("data.json");
        let text = fs::read_to_string(&file).unwrap();
        assert!(!text.contains("INVALID_SECRET"));
        let copy: Value = serde_json::from_str(&text).unwrap();
        let remote = &copy[location].as_array().unwrap().last().unwrap()["children"][0];
        assert_eq!(remote["ca_removed"], true);
        assert_eq!(remote["auto"], false);
        assert_eq!(copy["entries"], data["entries"]);
        let reopened = Store::open(file, store.target.clone(), OpenMode::Existing).unwrap();
        assert_eq!(reopened.data.root[0]["include"], json!([]));
    }
}

#[test]
fn repair_groups_keeps_incoming_edges_in_both_orders() {
    let x = json!({"type":"group","id":"x","title":"X","include":["g"]});
    let f = json!({"type":"folder","id":"f","title":"F","children":[
        {"type":"group","id":"g","title":"G","include":["f"]}
    ]});
    for root in [vec![x.clone(), f.clone()], vec![f, x]] {
        let (dir, mut store) = fixture();
        store.data.root = root;
        fs::write(
            dir.0.join("data.json"),
            serde_json::to_vec(&store.data).unwrap(),
        )
        .unwrap();
        let dest = dir.0.join("fixed");
        repair_groups(&dir.0, &dest).unwrap();
        let fixed = Store::open(
            dest.join("data.json"),
            store.target.clone(),
            OpenMode::Existing,
        )
        .unwrap();
        assert_eq!(
            crate::tree::find_node(&fixed.data.root, "x").unwrap()["include"],
            json!(["g"])
        );
        assert_eq!(
            crate::tree::find_node(&fixed.data.root, "g").unwrap()["include"],
            json!([])
        );
    }
}

fn reopen_repaired(dir: &Fixture, store: &Store, data: Value) -> Store {
    fs::write(dir.0.join("data.json"), data.to_string()).unwrap();
    let dest = dir.0.join("fixed");
    repair_groups(&dir.0, &dest).unwrap();
    Store::open(
        dest.join("data.json"),
        store.target.clone(),
        OpenMode::Existing,
    )
    .unwrap()
}

#[test]
fn repair_groups_allows_restoring_cyclic_trash() {
    let (dir, store) = fixture();
    let mut data = serde_json::to_value(&store.data).unwrap();
    data["trash"] = json!([{"type":"folder","id":"f","title":"F","children":[
        {"type":"group","id":"a","title":"A","include":["b"]},
        {"type":"group","id":"b","title":"B","include":["a"]}
    ]}]);
    let mut fixed = reopen_repaired(&dir, &store, data);
    assert!(fixed.data.root.is_empty());
    change(&mut fixed, json!({"action":"restore","id":"f"}));
    assert_eq!(fixed.data.root[0]["children"][1]["include"], json!([]));
}

#[test]
fn repair_groups_handles_cycles_across_trash_and_live_items() {
    let (dir, store) = fixture();
    let mut data = serde_json::to_value(&store.data).unwrap();
    data["root"] = json!([{"type":"group","id":"b","title":"B","include":["a"]}]);
    data["trash"] = json!([{"type":"group","id":"a","title":"A","include":["b"]}]);
    let mut fixed = reopen_repaired(&dir, &store, data);
    assert_eq!(fixed.data.root[0]["include"], json!([]));
    change(&mut fixed, json!({"action":"restore","id":"a"}));
    assert_eq!(
        crate::tree::find_node(&fixed.data.root, "a").unwrap()["include"],
        json!(["b"])
    );
}

#[test]
fn repair_groups_accounts_for_restore_parent() {
    let (dir, store) = fixture();
    let mut data = serde_json::to_value(&store.data).unwrap();
    data["root"] = json!([{"type":"folder","id":"f","title":"F","children":[]}]);
    data["trash"] =
        json!([{"type":"group","id":"g","title":"G","previous_parent":"f","include":["f"]}]);
    let mut fixed = reopen_repaired(&dir, &store, data);
    assert_eq!(fixed.data.root[0]["children"], json!([]));
    change(&mut fixed, json!({"action":"restore","id":"g"}));
    assert_eq!(fixed.data.root[0]["children"][0]["include"], json!([]));
}

fn group(id: &str, include: &[&str]) -> Value {
    json!({"type":"group","id":id,"title":id,"include":include})
}

fn group_chain(length: usize) -> Vec<Value> {
    (0..length)
        .map(|i| {
            let id = format!("g{i}");
            if i + 1 == length {
                group(&id, &[])
            } else {
                group(&id, &[&format!("g{}", i + 1)])
            }
        })
        .collect()
}

#[test]
fn repair_groups_checks_depth_after_cutting_the_cycle() {
    for (length, rotation) in [(62, 0), (62, 60), (63, 0)] {
        let (dir, mut store) = fixture();
        store.data.root = group_chain(length);
        store.data.root[length - 1]["include"] = json!([format!("g{}", length - 2)]);
        store.data.root.rotate_left(rotation);
        fs::write(
            dir.0.join("data.json"),
            serde_json::to_vec(&store.data).unwrap(),
        )
        .unwrap();
        let dest = dir.0.join("fixed");
        let result = repair_groups(&dir.0, &dest);
        if length == 63 {
            assert_eq!(result.unwrap_err().to_string(), "invalid_data");
            assert!(!dest.exists());
            continue;
        }
        result.unwrap();
        let fixed = Store::open(
            dest.join("data.json"),
            store.target.clone(),
            OpenMode::Existing,
        )
        .unwrap();
        assert_eq!(
            crate::tree::find_node(&fixed.data.root, "g60").unwrap()["include"],
            json!([])
        );
        assert_eq!(
            crate::tree::find_node(&fixed.data.root, "g61").unwrap()["include"],
            json!(["g60"])
        );
    }
}

#[test]
fn repair_groups_preserves_downstream_depth_under_id_swaps() {
    for (a, b) in [("z", "a"), ("a", "z")] {
        let (dir, mut store) = fixture();
        store.data.root = vec![
            json!({"type":"group","id":a,"title":"A","include":[b,"g0"]}),
            json!({"type":"group","id":b,"title":"B","include":[a]}),
        ];
        store.data.root.extend(group_chain(60));
        fs::write(
            dir.0.join("data.json"),
            serde_json::to_vec(&store.data).unwrap(),
        )
        .unwrap();
        let dest = dir.0.join("fixed");
        repair_groups(&dir.0, &dest).unwrap();
        let fixed = Store::open(
            dest.join("data.json"),
            store.target.clone(),
            OpenMode::Existing,
        )
        .unwrap();
        assert_eq!(fixed.data.root[0]["include"], json!([b, "g0"]));
        assert_eq!(fixed.data.root[1]["include"], json!([]));
    }
}

#[test]
fn repair_groups_checks_restored_folder_depth() {
    for count in [32, 31] {
        let (dir, store) = fixture();
        let mut data = serde_json::to_value(&store.data).unwrap();
        let mut root = json!([]);
        for i in 0..count {
            root = json!([{"type":"folder","title":"F","id":format!("f{i}"),"children":root}]);
        }
        data["root"] = root;
        data["trash"] = json!([{"type":"folder","title":"deleted","id":"d","previous_parent":"f0","children":[
            {"type":"group","id":"a","title":"A","include":["b"]},
            {"type":"group","id":"b","title":"B","include":["a"]}
        ]}]);
        fs::write(dir.0.join("data.json"), data.to_string()).unwrap();
        let dest = dir.0.join("fixed");
        let result = repair_groups(&dir.0, &dest);
        if count == 32 {
            assert_eq!(result.unwrap_err().to_string(), "invalid_data: depth");
            assert!(!dest.exists());
        } else {
            result.unwrap();
            let mut fixed = Store::open(
                dest.join("data.json"),
                store.target.clone(),
                OpenMode::Existing,
            )
            .unwrap();
            change(&mut fixed, json!({"action":"restore","id":"d"}));
        }
    }
}

#[test]
fn repair_groups_prefers_a_cut_that_resolves_overlapping_cycles() {
    for independent in [false, true] {
        let (dir, mut store) = fixture();
        store.data.root = vec![
            json!({"type":"group","id":"a","title":"A","include":["b"]}),
            json!({"type":"group","id":"b","title":"B","include":["a","c"]}),
            json!({"type":"group","id":"c","title":"C","include":["a"]}),
        ];
        if independent {
            store.data.root.extend([
                json!({"type":"group","id":"x","title":"X","include":["y"]}),
                json!({"type":"group","id":"y","title":"Y","include":["x"]}),
            ]);
        }
        fs::write(
            dir.0.join("data.json"),
            serde_json::to_vec(&store.data).unwrap(),
        )
        .unwrap();
        let dest = dir.0.join("fixed");
        repair_groups(&dir.0, &dest).unwrap();
        let fixed = Store::open(
            dest.join("data.json"),
            store.target.clone(),
            OpenMode::Existing,
        )
        .unwrap();
        assert_eq!(fixed.data.root[0]["include"], json!([]));
        assert_eq!(fixed.data.root[1]["include"], json!(["a", "c"]));
        assert_eq!(fixed.data.root[2]["include"], json!(["a"]));
    }
}

#[test]
fn repair_groups_considers_connected_cycles_before_committing_a_cut() {
    for (a, b) in [("z", "a"), ("a", "z")] {
        let (dir, mut store) = fixture();
        store.data.root = vec![
            json!({"type":"group","id":a,"title":"A","include":[b,"c"]}),
            json!({"type":"group","id":b,"title":"B","include":[a]}),
            json!({"type":"group","id":"c","title":"C","include":["d","g0"]}),
            json!({"type":"group","id":"d","title":"D","include":["c"]}),
        ];
        store.data.root.extend(group_chain(59));
        fs::write(
            dir.0.join("data.json"),
            serde_json::to_vec(&store.data).unwrap(),
        )
        .unwrap();
        let dest = dir.0.join("fixed");
        repair_groups(&dir.0, &dest).unwrap();
        let fixed = Store::open(
            dest.join("data.json"),
            store.target.clone(),
            OpenMode::Existing,
        )
        .unwrap();
        assert_eq!(fixed.data.root[0]["include"], json!([b, "c"]));
        assert_eq!(fixed.data.root[1]["include"], json!([]));
    }
}

#[test]
fn repair_groups_restores_redundant_cuts() {
    let (dir, mut store) = fixture();
    store.data.root = vec![
        group("a", &["c"]),
        group("b", &["c", "d"]),
        group("c", &["b"]),
        group("d", &["a", "b"]),
    ];
    fs::write(
        dir.0.join("data.json"),
        serde_json::to_vec(&store.data).unwrap(),
    )
    .unwrap();
    let dest = dir.0.join("fixed");
    repair_groups(&dir.0, &dest).unwrap();
    let fixed = Store::open(
        dest.join("data.json"),
        store.target.clone(),
        OpenMode::Existing,
    )
    .unwrap();
    assert_eq!(fixed.data.root[3]["include"], json!(["a"]));
    assert_eq!(
        fixed
            .data
            .root
            .iter()
            .map(|n| n["include"].as_array().unwrap().len())
            .sum::<usize>(),
        4
    );
}

// Either cut in each pair leaves the same longest path into both nodes of the next pair.
fn paired_cycles(count: usize) -> Vec<Value> {
    let mut root = group_chain(62);
    for pair in 0..count {
        let next = 2 * pair + 2;
        for i in next - 2..next {
            let mut links = vec![format!("g{}", i ^ 1), format!("g{next}")];
            if pair + 1 < count {
                links.push(format!("g{}", next + 1));
            }
            root[i]["include"] = json!(links);
        }
    }
    root
}

#[test]
fn repair_groups_prunes_equivalent_paths() {
    for count in [6, 9, 12, 30] {
        let root = paired_cycles(count);
        let start = std::time::Instant::now();
        let error = crate::import::validate_graph(
            &root,
            crate::import::GraphMode::Repair {
                trash: &[],
                max_passes: 4 * count,
            },
        )
        .unwrap_err();
        eprintln!("{count} pairs: {:?}", start.elapsed());
        assert_eq!(error.to_string(), "invalid_data");
    }
}

#[test]
fn repair_budget_includes_final_restoration() {
    use crate::import::{GraphMode, ImportError, validate_graph};
    let root = [group("a", &["b"]), group("b", &["a"])];
    // Initial pass, two trial cuts, and the resulting DAG use four passes.
    let run = |max_passes| {
        validate_graph(
            &root,
            GraphMode::Repair {
                trash: &[],
                max_passes,
            },
        )
    };
    assert!(matches!(run(4), Err(ImportError::RepairLimit)));
    assert_eq!(run(5).unwrap().len(), 1);
}

#[test]
fn repair_command_reuses_the_budgeted_graph_validation() {
    let (dir, mut store) = fixture();
    store.data.root = (1..=1365)
        .map(|i| group(&i.to_string(), &[&i.to_string()]))
        .collect();
    fs::write(
        dir.0.join("data.json"),
        serde_json::to_vec(&store.data).unwrap(),
    )
    .unwrap();
    crate::import::GRAPH_PASSES.set(0);
    repair_groups(&dir.0, &dir.0.join("fixed")).unwrap();
    assert_eq!(crate::import::GRAPH_PASSES.get(), 4096);
    let repaired = Store::open(
        dir.0.join("fixed/data.json"),
        store.target.clone(),
        OpenMode::Existing,
    )
    .unwrap();
    assert_eq!(repaired.data.root.len(), 1365);
    assert!(
        repaired
            .data
            .root
            .iter()
            .all(|node| node["include"].as_array().unwrap().is_empty())
    );
}
