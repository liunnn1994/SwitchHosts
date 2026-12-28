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
  ignore_certificate_errors?: boolean;
  last_refresh?: string;
  domain_refresh_status?: string;
};
export type Row = Item & { depth: number; parent: string };
export type Snapshot = {
  rev: number;
  root: Item[];
  entries: Record<string, string>;
  system: string;
  path: string;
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
  return rows[last + 1]?.id ?? rows[first - 1]?.id ?? "system";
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
export function commentLinks(line: string) {
  const hash = line.indexOf("#");
  if (hash < 0) return [];
  const links: { column: number; url: string }[] = [];
  for (const match of line.slice(hash).matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const url = match[0].replace(/[.,;:!?)\]}，。；）]+$/u, "");
    if (/^https?:\/\/[^/]/i.test(url)) links.push({ column: hash + match.index, url });
  }
  return links;
}
export function highlights(text: string): EditorDecoration[] {
  const out: EditorDecoration[] = [];
  text.split("\n").forEach((row, line) => {
    const add = (start: number, end: number, color: string) =>
      out.push({ range: { start: { line, column: start }, end: { line, column: end } }, class: color });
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
export async function request(token: string, params: object) {
  if (platform.os !== "web") {
    const { Hosts } = nativeModule<{ Hosts: { request(input: string): Promise<string> } }>(
      "host/switchhosts",
    );
    const reply = JSON.parse(await Hosts.request(JSON.stringify(params)));
    if (reply.error) throw new Error(reply.error);
    return reply.data;
  }
  return post("/api", token, params);
}
export async function post(path: string, token: string, params: object) {
  // NSH's headless test host has no browser location and requires absolute URLs.
  const url = "location" in globalThis ? path : "http://127.0.0.1:39861" + path;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-SwitchHosts": token },
    body: JSON.stringify(params),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text || String(r.status));
  return JSON.parse(text);
}
