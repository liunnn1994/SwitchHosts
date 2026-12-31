import { t } from "nsh/i18n";
import { nativeModule, platform } from "nsh";
import type { EditorDecoration } from "nsh/base";
export const kinds = ["local", "remote", "group", "folder"] as const;
export type Kind = (typeof kinds)[number];
export type Item = {
  id: string;
  title: string;
  type: Kind;
  on: boolean;
  children?: Item[];
  include?: string[];
  folder_mode?: number;
  url?: string;
  refresh_interval?: number;
  source?: string;
  domains?: string[];
  custom_ca_pem?: string;
  ca_removed?: boolean;
  ignore_certificate_errors?: boolean;
  auto?: boolean;
  last_attempt?: string;
  last_attempt_ms?: number;
  last_refresh?: string;
  last_refresh_ms?: number;
  domain_refresh_status?: string;
  domain_results?: {
    domain: string;
    status: "resolved" | "failed" | "stale";
    ips: string[];
    last_success?: string;
    error?: string;
    error_status?: number;
  }[];
};
function validDomain(value: string) {
  const labels = value.split(".");
  return (
    value.length <= 253 &&
    labels.length >= 2 &&
    labels[labels.length - 1].length >= 2 &&
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(value) &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export function domainKey(raw: string): string | null {
  const value = raw.trim();
  if (!value || /[\s\\]/.test(value)) return null;
  if (validDomain(value)) return value.toLowerCase();
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase();
  if (scheme && !["http", "https", "ftp", "ws", "wss"].includes(scheme)) return null;
  try {
    const host = new URL(scheme ? value : "https://" + value).hostname
      .toLowerCase()
      .replace(/\.$/, "");
    return validDomain(host) ? host : null;
  } catch {
    return null;
  }
}

export const MAX_DOMAINS = 100;

export function parseDomains(text: string) {
  const names = new Set<string>();
  const errors: { line: number; value: string }[] = [];
  let duplicates = 0,
    normalized = 0;
  text.split(/\r\n?|\n/).forEach((raw, index) => {
    const value = raw.trim();
    if (!value) return;
    const name = domainKey(value);
    if (!name) {
      errors.push({ line: index + 1, value });
      return;
    }
    if (name !== value) normalized++;
    if (names.has(name)) duplicates++;
    names.add(name);
  });
  return {
    domains: [...names],
    errors,
    duplicates,
    normalized,
    overLimit: names.size > MAX_DOMAINS,
  };
}

export function domainNames(item?: Item): string[] {
  if (item?.source !== "domain") return [];
  // Keep invalid imported lines visible for correction.
  const names = (item.domains ?? [item.url ?? ""]).map((raw) => domainKey(raw) ?? raw.trim());
  return [...new Set(names.filter(Boolean))];
}

export function refreshBlock(item: Item, web: boolean) {
  if (item.ca_removed) return "ca_skipped";
  if (item.source === "domain") {
    const names = domainNames(item);
    if (!names.length) return "domain_list_empty";
    if (names.length > MAX_DOMAINS || names.some((name) => !domainKey(name)))
      return "invalid_domain";
  } else if (web && /^file:/i.test(item.url?.trim() ?? "")) return "desktop_only";
}

export type Row = Item & { depth: number; parent: string };
export type Snapshot = {
  rev: number;
  root: Item[];
  entries: Record<string, string>;
  system: string;
  path: string;
  draftScope: string;
  standaloneWeb?: boolean;
  previousDraftScope?: string;
  preview: string;
  trash: Item[];
  history: { text: string; date: string }[];
  pending: boolean;
  pendingId: string | null;
  inSync: boolean;
  providers: Record<string, string>;
  proxy: string;
  dns: string;
  custom: string;
  startup: boolean;
  history_limit: number | null;
  no_history: boolean;
  commands: { stdout: string; stderr: string; success: boolean; add_time_ms: number }[];
  multi_chose_folder_switch_all: boolean;
  single: boolean;
  dedup: boolean;
  overwrite: boolean;
};
export function flatten(items: Item[], closed: string[] = [], parent = "", depth = 0): Row[] {
  return items.flatMap((n) => [{ ...n, parent, depth }, ...flattenChildren(n, closed, depth)]);
}
function flattenChildren(n: Item, closed: string[], depth: number): Row[] {
  return n.children && !closed.includes(n.id) ? flatten(n.children, closed, n.id, depth + 1) : [];
}
// Deleting a folder also removes its descendants, including collapsed rows.
export function afterTrash(rows: Row[], ids: string[], current: string) {
  const removed = new Set(ids);
  let first = -1,
    last = -1;
  rows.forEach((row, i) => {
    if (removed.has(row.parent)) removed.add(row.id);
    if (removed.has(row.id)) {
      if (first < 0) first = i;
      last = i;
    }
  });
  if (!removed.has(current)) return undefined;
  return rows[last + 1]?.id ?? rows[first - 1]?.id ?? null;
}
export function groupText(id: string, rows: Row[], entries: Record<string, string>) {
  const seen = new Set<string>(),
    parts: string[] = [];
  function add(key: string) {
    if (seen.has(key)) return;
    seen.add(key);
    const n = rows.find((r) => r.id === key);
    if (n?.type === "group") n.include?.forEach(add);
    else if (entries[key] !== undefined) parts.push(entries[key]);
  }
  add(id);
  return parts.join("\n\n");
}
export function draftStorageKey(scope: string, id: string) {
  return "draft:v2:" + scope + ":" + id;
}
export function commentLinks(line: string) {
  const hash = line.indexOf("#");
  if (hash < 0) return [];
  const links: { column: number; url: string }[] = [];
  for (const match of line
    .slice(hash)
    .matchAll(/https?:\/\/[^\s<>"'，。；：！？、【】《》“”‘’]+/gi)) {
    let url = match[0];
    const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{", "）": "（" };
    const balance: Record<string, number> = {};
    for (const char of url) balance[char] = (balance[char] ?? 0) + 1;
    while (url) {
      const last = url[url.length - 1],
        first = pairs[last];
      if (first ? balance[last] <= (balance[first] ?? 0) : !/[.,;:!?，。；]/u.test(last)) break;
      balance[last]--;
      url = url.slice(0, -1);
    }
    if (/^https?:\/\/[^/]/i.test(url)) links.push({ column: hash + match.index, url });
  }
  return links;
}
export function highlights(text: string): EditorDecoration[] {
  const out: EditorDecoration[] = [];
  text.split("\n").forEach((row, line) => {
    const add = (start: number, end: number, color: string) =>
      out.push({
        range: { start: { line, column: start }, end: { line, column: end } },
        class: color,
      });
    const ip = row.match(/^\s*[a-fA-F0-9:.]+(?=\s)/);
    if (ip) add(0, ip[0].length, "text-blue-500");
    const hash = row.indexOf("#");
    if (hash >= 0) {
      let start = hash;
      for (const link of commentLinks(row)) {
        if (start < link.column) add(start, link.column, "text-stone-500");
        start = link.column + link.url.length;
        add(link.column, start, "text-blue-500 underline");
      }
      if (start < row.length) add(start, row.length, "text-stone-500");
    }
  });
  return out;
}
export function dnsErrorMessage(result?: { error?: string; error_status?: number }) {
  const code = result?.error;
  if (!code) return "";
  switch (code) {
    case "dns_http":
    case "dns_status":
      return typeof result?.error_status === "number"
        ? t(code).replace("{0}", String(result.error_status))
        : t("refresh_failed");
    case "dns_timeout":
    case "dns_network":
    case "dns_parse":
    case "dns_no_ipv4":
    case "dns_provider":
    case "dns_template":
      return t(code);
    default:
      return t("refresh_failed");
  }
}
const serviceMessages = [
  "ca_removed",
  "dns_provider",
  "dns_template",
  "no_permission",
  "a_write_was_interrupted_check",
  "choose_file",
  "clear_all_history",
  "conflict",
  "damaged_draft",
  "desktop_only",
  "copy_switch_failed",
  "destination_exists",
  "directory_locked",
  "draft_conflict",
  "enter_a_name",
  "enter_a_nonnegative_interval_in",
  "invalid_backup",
  "invalid_certificate",
  "invalid_directory",
  "invalid_domain",
  "invalid_file_url",
  "invalid_limit",
  "invalid_password",
  "invalid_port",
  "invalid_subscription",
  "move",
  "move_current_profiles_to_trash",
  "no_matching_local_profiles",
  "one_domain_or_url_per",
  "overwrite_mode_may_replace_the",
  "parent_folder",
  "permanently_delete_all_items_in",
  "port_busy",
  "refresh_failed",
  "select",
  "select_import",
  "subscription_too_large",
  "trim_history",
  "unavailable",
  "web_hosts",
  "web_allow",
  "no_enabled_profiles",
  "web_stop_edit",
] as const;
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function serviceError(raw: string) {
  const code = raw.split(":", 1)[0];
  if (code === "no access") return new ServiceError("no_permission", t("no_permission"));
  const key = serviceMessages.find((k) => k === code);
  if (key) return new ServiceError(code, t(key) + raw.slice(code.length));
  if (code === "invalid_request" || code === "invalid_version" || code === "invalid_recording")
    return new ServiceError(code, t("failed") + " · " + raw);
  if (code === "rollback_failed")
    return new ServiceError(code, t("a_write_was_interrupted_check") + " · " + raw);
  if (code === "cyclic_reference") return new ServiceError(code, t("cycle"));
  if (code === "pending_write") return new ServiceError(code, t("a_write_was_interrupted_check"));
  if (
    /^(invalid_data|invalid_reference|duplicate_id|empty_import|missing_content|parse_error|new_version)/.test(
      code,
    )
  )
    return new ServiceError(code, t("invalid_backup") + " · " + raw);
  return new ServiceError(code, raw);
}
export async function request(token: string, params: object) {
  if (platform.os !== "web") {
    const { Hosts } = nativeModule<{ Hosts: { request(input: string): Promise<string> } }>(
      "host/switchhosts",
    );
    const reply = JSON.parse(await Hosts.request(JSON.stringify(params)));
    if (reply.error) throw serviceError(reply.error);
    return reply.data;
  }
  return post("/api", token, params);
}
export async function post(path: string, token: string, params: object) {
  // NSH's headless test host has no browser location and requires absolute URLs.
  const url = "location" in globalThis ? path : "http://127.0.0.1:50761" + path;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SwitchHosts": token },
    body: JSON.stringify(params),
  });
  const text = await r.text();
  if (!r.ok) throw serviceError(text || String(r.status));
  return JSON.parse(text);
}

export function related(rows: Row[], ids: string[]) {
  const found = new Set(ids);
  const byId = new Map(rows.map((n) => [n.id, n]));
  for (const id of found) {
    const n = byId.get(id);
    n?.include?.forEach((i) => found.add(i));
    n?.children?.forEach((c) => found.add(c.id));
  }
  return found;
}
// A removed dependency also removes every group that requires it.
export function dependents(rows: Row[], ids: string[]) {
  const reverse = new Map<string, string[]>();
  for (const row of rows) {
    for (const id of row.include ?? row.children?.map((n) => n.id) ?? []) {
      const list = reverse.get(id) ?? [];
      list.push(row.id);
      reverse.set(id, list);
    }
  }
  const found = new Set(ids);
  for (const id of found) reverse.get(id)?.forEach((key) => found.add(key));
  return found;
}
export function leaves(n: Item): string[] {
  return n.children?.length ? n.children.flatMap(leaves) : [n.id];
}
export function selectImports(rows: Row[], current: string[], n: Item, on: boolean) {
  const changed = new Set(leaves(n));
  if (on) {
    const relatedIds = related(rows, [...current, ...changed]);
    return rows.filter((r) => !r.children?.length && relatedIds.has(r.id)).map((r) => r.id);
  }
  const removed = dependents(rows, [...changed]);
  return current.filter((id) => !removed.has(id));
}
export function lineEdits(text: string, selections: import("nsh/base").EditorSelection[]) {
  const lines = text.split("\n"),
    chosen = new Set<number>();
  for (const { anchor, head } of selections) {
    const [a, b] = anchor.line <= head.line ? [anchor, head] : [head, anchor];
    const end = b.line - (b.line > a.line && b.column === 0 ? 1 : 0);
    for (let i = a.line; i <= end; i++) if (lines[i]?.trim()) chosen.add(i);
  }
  return [...chosen].map((line) => {
    const prefix = lines[line].match(/^(\s*)#\s*/);
    return {
      range: {
        start: { line, column: prefix?.[1].length ?? 0 },
        end: { line, column: prefix?.[0].length ?? 0 },
      },
      text: prefix ? "" : "# ",
    };
  });
}
// Resume from the nearest checkpoint instead of allocating a result row for every match.
function* matchesIn(text: string, re: RegExp, from = { index: 0, line: 0, start: 0 }) {
  let { index: cursor, line, start } = from;
  re.lastIndex = cursor;
  const iter = text.matchAll(re);
  re.lastIndex = 0;
  for (const match of iter) {
    const index = match.index;
    while (cursor < index)
      if (text[cursor++] === "\n") {
        line++;
        start = cursor;
      }
    yield { index, line, start, value: match[0] };
  }
}
export function* searchIndex(rows: Row[], entries: Record<string, string>, re: RegExp) {
  const blocks: { offset: number; row: Row; index: number; line: number; start: number }[] = [];
  const profiles: Row[] = [];
  let length = 0;
  let checked = 0;
  for (const row of rows) {
    if (row.type !== "local" && row.type !== "remote") continue;
    let count = 0;
    for (const { index, line, start } of matchesIn(entries[row.id] ?? "", re)) {
      if (!count) profiles.push(row);
      if (count++ % 128 === 0) blocks.push({ offset: length, row, index, line, start });
      if (++length % 2048 === 0) yield;
    }
    if (++checked % 64 === 0) yield;
  }
  function at(i: number) {
    let lo = 0,
      hi = blocks.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (blocks[mid].offset <= i) lo = mid;
      else hi = mid;
    }
    const block = blocks[lo],
      text = entries[block.row.id];
    let offset = block.offset;
    for (const { index, line, start, value } of matchesIn(text, re, block)) {
      if (offset++ !== i) continue;
      const parts = value.split("\n"),
        column = index - start;
      return {
        ...block.row,
        index,
        length: value.length,
        anchor: { line, column },
        head: {
          line: line + parts.length - 1,
          column: parts.length === 1 ? column + value.length : parts[parts.length - 1].length,
        },
        excerpt: text.slice(index, index + 100).split("\n")[0],
      };
    }
    throw RangeError(String(i));
  }
  function nextAfter(id: string, index: number) {
    const following = new Set(rows.slice(rows.findIndex((r) => r.id === id) + 1).map((r) => r.id));
    let start: (typeof blocks)[number] | undefined;
    for (const b of blocks) {
      if (following.has(b.row.id)) {
        if (!start) return b.offset;
        break;
      }
      if (b.row.id === id && (!start || b.index <= index)) start = b;
    }
    if (!start) return Math.max(0, length - 1);
    let offset = start.offset;
    for (const match of matchesIn(entries[id], re, start)) {
      if (match.index >= index) return offset;
      offset++;
    }
    return Math.min(offset, length - 1);
  }
  return { hits: { length, at }, profiles, re, nextAfter };
}
export function draftMatch(
  saved: string,
  text: string,
  re: RegExp,
  hit: { index: number; length: number },
) {
  const end = hit.index + hit.length;
  const index = text.endsWith(saved.slice(hit.index))
    ? hit.index + text.length - saved.length
    : text.startsWith(saved.slice(0, end))
      ? hit.index
      : -1;
  if (index < 0) return;
  const sticky = new RegExp(re.source, re.flags.replace("g", "y"));
  sticky.lastIndex = index;
  const match = sticky.exec(text);
  if (!match || match.index !== index || match[0] !== saved.slice(hit.index, end)) return;
  const point = (at: number) => {
    const lines = text.slice(0, at).split("\n");
    return { line: lines.length - 1, column: lines[lines.length - 1].length };
  };
  return { anchor: point(index), head: point(index + hit.length) };
}
export function replaceAt(text: string, re: RegExp, value: string, index?: number) {
  const pattern = index === undefined ? re : new RegExp(re.source, re.flags.replace("g", "y"));
  pattern.lastIndex = index ?? 0;
  return text.replace(pattern, () => value);
}
