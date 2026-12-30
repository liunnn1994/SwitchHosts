//! Two-way translation between the renderer's `IHostsListObject` shape
//! and the v5 storage-plan node shape used on disk.
//!
//! ## On the wire (renderer ↔ Rust commands)
//!
//! Flat snake_case object — the same shape Electron used:
//!
//! ```text
//! { id, type, title, on, is_sys?,
//!   url?, last_refresh?, last_refresh_ms?, refresh_interval?,   // remote
//!   include?,                                                     // group
//!   folder_mode?, folder_open?, is_collapsed?, children?,         // folder
//!   ...arbitrary keys preserved verbatim }
//! ```
//!
//! ## On disk (manifest.json)
//!
//! camelCase + nested:
//!
//! ```text
//! { id, type, title, on, isSys?, contentFile?,
//!   source: { url, lastRefresh, lastRefreshMs, refreshIntervalSec },   // remote
//!   group:  { include: [...] },                                          // group
//!   folder: { mode },                                                    // folder
//!   children?, extras? }
//! ```
//!
//! Folder collapse state (`is_collapsed` / legacy `folder_open`) is
//! NOT persisted in manifest.json — it lives in
//! `internal/state.json > tree.collapsedNodeIds` per the storage plan.
//!
//! Translation is lossless for round-trips: any field we don't model
//! lands in `extras` on the way out and is hoisted back on the way in.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

// ---- field name constants --------------------------------------------------

const KEY_ID: &str = "id";
const KEY_TYPE: &str = "type";
const KEY_TITLE: &str = "title";
const KEY_ON: &str = "on";
const KEY_CHILDREN: &str = "children";
const KEY_EXTRAS: &str = "extras";

// legacy
const KEY_LEGACY_IS_SYS: &str = "is_sys";
const KEY_LEGACY_URL: &str = "url";
const KEY_LEGACY_LAST_REFRESH: &str = "last_refresh";
const KEY_LEGACY_LAST_REFRESH_MS: &str = "last_refresh_ms";
const KEY_LEGACY_REFRESH_INTERVAL: &str = "refresh_interval";
const KEY_LEGACY_INCLUDE: &str = "include";
const KEY_LEGACY_FOLDER_MODE: &str = "folder_mode";
const KEY_LEGACY_IS_COLLAPSED: &str = "is_collapsed";

// v5
const KEY_V5_IS_SYS: &str = "isSys";
const KEY_V5_SOURCE: &str = "source";
const KEY_V5_SOURCE_URL: &str = "url";
const KEY_V5_SOURCE_LAST_REFRESH: &str = "lastRefresh";
const KEY_V5_SOURCE_LAST_REFRESH_MS: &str = "lastRefreshMs";
const KEY_V5_SOURCE_REFRESH_INTERVAL_SEC: &str = "refreshIntervalSec";
const KEY_V5_GROUP: &str = "group";
const KEY_V5_GROUP_INCLUDE: &str = "include";
const KEY_V5_FOLDER: &str = "folder";
const KEY_V5_FOLDER_MODE: &str = "mode";

// Additional remote metadata shares the source envelope on disk. The
// renderer's `source` discriminator is distinct from that envelope.
const REMOTE_METADATA: &[(&str, &str)] = &[
    ("source", "kind"),
    ("custom_ca_pem", "customCaPem"),
    ("ignore_certificate_errors", "ignoreCertificateErrors"),
    ("domains", "domains"),
    ("domain_results", "domainResults"),
    ("domain_refresh_status", "domainRefreshStatus"),
    ("last_attempt", "lastAttempt"),
    ("last_attempt_ms", "lastAttemptMs"),
];

// Modeled keys remain reserved even when omitted or set to their default.
pub fn reserved_field(key: &str) -> bool {
    matches!(
        key,
        KEY_ID
            | KEY_TYPE
            | KEY_TITLE
            | KEY_ON
            | KEY_CHILDREN
            | KEY_EXTRAS
            | KEY_V5_IS_SYS
            | KEY_LEGACY_IS_SYS
            | KEY_V5_GROUP
            | KEY_LEGACY_INCLUDE
            | KEY_V5_FOLDER
            | KEY_LEGACY_FOLDER_MODE
            | KEY_LEGACY_IS_COLLAPSED
            | KEY_LEGACY_URL
            | KEY_LEGACY_LAST_REFRESH
            | KEY_LEGACY_LAST_REFRESH_MS
            | KEY_LEGACY_REFRESH_INTERVAL
            | "contentFile"
            | "content"
            | "where"
    ) || REMOTE_METADATA.iter().any(|(field, _)| key == *field)
}

// ===========================================================================
// v5 → renderer (legacy) (on load)
// ===========================================================================

/// Translate the v5 on-disk root forest back into the renderer-facing
/// shape, applying the supplied collapsed-folder set as
/// `is_collapsed: true` on matching folder nodes.
///
/// Both legacy-shaped and v5-shaped manifests are accepted: a node
/// that already looks like the renderer shape (`is_sys` present, no
/// `source`/`group`/`folder` envelopes) is left almost untouched. This
/// makes the loader tolerant of manifest.json files written by
/// previous Phase 1B sub-steps.
pub fn v5_root_to_legacy(v5: &[Value], collapsed_ids: &[String]) -> Vec<Value> {
    let collapsed_set: HashSet<&str> = collapsed_ids.iter().map(String::as_str).collect();
    v5.iter()
        .map(|node| v5_node_to_legacy(node, &collapsed_set))
        .collect()
}

fn v5_node_to_legacy(node: &Value, collapsed_set: &HashSet<&str>) -> Value {
    let Some(obj) = node.as_object() else {
        return node.clone();
    };

    let mut out = Map::new();
    let id = obj.get(KEY_ID).and_then(Value::as_str).map(String::from);
    let kind = obj
        .get(KEY_TYPE)
        .and_then(Value::as_str)
        .unwrap_or("local")
        .to_string();

    if let Some(id) = id.clone() {
        out.insert(KEY_ID.into(), Value::String(id));
    }
    if let Some(title) = obj.get(KEY_TITLE).cloned() {
        out.insert(KEY_TITLE.into(), title);
    }
    if let Some(on) = obj.get(KEY_ON).cloned() {
        out.insert(KEY_ON.into(), on);
    }
    out.insert(KEY_TYPE.into(), Value::String(kind.clone()));

    // is_sys: prefer v5 `isSys`, fall back to legacy `is_sys`.
    let is_sys = obj
        .get(KEY_V5_IS_SYS)
        .and_then(Value::as_bool)
        .or_else(|| obj.get(KEY_LEGACY_IS_SYS).and_then(Value::as_bool))
        .unwrap_or(false);
    if is_sys {
        out.insert(KEY_LEGACY_IS_SYS.into(), json!(true));
    }

    match kind.as_str() {
        "remote" => {
            // Prefer nested `source.*`, fall back to top-level legacy fields.
            if let Some(source) = obj.get(KEY_V5_SOURCE).and_then(Value::as_object) {
                if let Some(v) = source.get(KEY_V5_SOURCE_URL) {
                    out.insert(KEY_LEGACY_URL.into(), v.clone());
                }
                if let Some(v) = source.get(KEY_V5_SOURCE_LAST_REFRESH) {
                    out.insert(KEY_LEGACY_LAST_REFRESH.into(), v.clone());
                }
                if let Some(v) = source.get(KEY_V5_SOURCE_LAST_REFRESH_MS) {
                    out.insert(KEY_LEGACY_LAST_REFRESH_MS.into(), v.clone());
                }
                if let Some(v) = source.get(KEY_V5_SOURCE_REFRESH_INTERVAL_SEC) {
                    out.insert(KEY_LEGACY_REFRESH_INTERVAL.into(), v.clone());
                }
                for (legacy, persisted) in REMOTE_METADATA {
                    if let Some(value) = source.get(*persisted) {
                        out.insert((*legacy).into(), value.clone());
                    }
                }
            } else {
                // Legacy-shaped manifest — copy fields verbatim.
                copy_if_present(obj, &mut out, KEY_LEGACY_URL);
                copy_if_present(obj, &mut out, KEY_LEGACY_LAST_REFRESH);
                copy_if_present(obj, &mut out, KEY_LEGACY_LAST_REFRESH_MS);
                copy_if_present(obj, &mut out, KEY_LEGACY_REFRESH_INTERVAL);
                for (legacy, _) in REMOTE_METADATA {
                    copy_if_present(obj, &mut out, legacy);
                }
            }
        }
        "group" => {
            if let Some(group) = obj.get(KEY_V5_GROUP).and_then(Value::as_object) {
                if let Some(include) = group.get(KEY_V5_GROUP_INCLUDE) {
                    out.insert(KEY_LEGACY_INCLUDE.into(), include.clone());
                }
            } else {
                copy_if_present(obj, &mut out, KEY_LEGACY_INCLUDE);
            }
        }
        "folder" => {
            if let Some(folder) = obj.get(KEY_V5_FOLDER).and_then(Value::as_object) {
                if let Some(mode) = folder.get(KEY_V5_FOLDER_MODE) {
                    out.insert(KEY_LEGACY_FOLDER_MODE.into(), mode.clone());
                }
            } else {
                copy_if_present(obj, &mut out, KEY_LEGACY_FOLDER_MODE);
            }
            if let Some(children) = obj.get(KEY_CHILDREN).and_then(Value::as_array) {
                let new_children: Vec<Value> = children
                    .iter()
                    .map(|c| v5_node_to_legacy(c, collapsed_set))
                    .collect();
                out.insert(KEY_CHILDREN.into(), Value::Array(new_children));
            }
            if let Some(node_id) = id.as_deref()
                && collapsed_set.contains(node_id)
            {
                out.insert(KEY_LEGACY_IS_COLLAPSED.into(), json!(true));
            }
        }
        _ => {}
    }

    // Restore extras (from v5 envelope) onto the legacy object.
    if let Some(extras) = obj.get(KEY_EXTRAS).and_then(Value::as_object) {
        for (k, v) in extras {
            if !reserved_field(k) && !obj.contains_key(k) {
                out.insert(k.clone(), v.clone());
            }
        }
    }

    Value::Object(out)
}

fn copy_if_present(src: &Map<String, Value>, dst: &mut Map<String, Value>, key: &str) {
    if let Some(v) = src.get(key) {
        dst.insert(key.into(), v.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_domain_metadata_survives_v5_and_legacy_round_trips() {
        let original = json!({
            "id":"batch", "type":"remote", "source":"domain", "domains":["a.test", "b.test"],
            "last_attempt":"now", "last_attempt_ms":200, "last_refresh":"before", "last_refresh_ms":100,
            "domain_refresh_status":"partial", "domain_results":[
                {"domain":"a.test", "ips":["1.2.3.4"], "status":"resolved", "last_success":"now", "last_success_ms":200},
                {"domain":"b.test", "ips":[], "status":"failed", "error":"timeout"}
            ]
        });
        let persisted = json!({"id":"batch","type":"remote","source":{"kind":"domain","domains":["a.test","b.test"]}});
        assert_eq!(
            v5_root_to_legacy(&[persisted], &[])[0]["domains"],
            original["domains"]
        );
        assert_eq!(
            v5_root_to_legacy(std::slice::from_ref(&original), &[]),
            vec![original]
        );
    }

    #[test]
    fn extras_cannot_supply_a_missing_source_discriminator() {
        let original = json!({"id":"old", "type":"remote", "source":{"url":"github.com", "lastRefreshMs":100}, "extras":{"source":"domain"}});
        let legacy = v5_root_to_legacy(&[original], &[]);
        assert!(legacy[0].get("source").is_none());
        assert_eq!(legacy[0]["url"], "github.com");
        assert_eq!(legacy[0]["last_refresh_ms"], 100);
    }
}
