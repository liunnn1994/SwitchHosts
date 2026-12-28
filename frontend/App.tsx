import { t, setLocale } from "nsh/i18n";
import {
  openUrl,
  platform,
  setColorScheme,
  windowSize,
  mount,
  signal,
  computed,
  effect,
  cleanup,
  Text,
  View,
  Image,
  Scroll,
  Clipboard,
  Storage,
} from "nsh";
import { createMessages, MessageToast, MessageList } from "./Messages";
import { Choice, Glyph, Tool } from "./Controls";
import { Dialog, ContextMenu, MenuSeparator, Editor, Input, Switch, type EditorRef } from "nsh/base";
import { Tray, Application, currentWindow, isAvailable, FileDialog } from "nsh/desktop";
import fs from "fs/promises";

import { icons } from "./icons";
import {
  kinds,
  flatten,
  afterTrash,
  groupText,
  highlights,
  commentLinks,
  request,
  post,
  type Item,
  type Row,
  type Snapshot,
  type Kind,
} from "./hosts";

type Icon = keyof typeof icons;
const symbols: Record<Kind, Icon> = {
  local: "file",
  remote: "globe",
  group: "layers",
  folder: "folder",
};

const popup = "min-w-44 bg-background border border-border rounded-lg shadow-lg p-1";
const field = "rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground";
const row = "flex-row items-center gap-2";
const muted = "text-xs text-muted-foreground";
function Action(p: {
  label: string;
  icon?: Icon;
  run: () => void;
  primary?: boolean;
  selected?: boolean;
}) {
  return (
    <View
      role="button"
      focusable
      accessibilityLabel={p.label}
      onPress={() => p.run()}
      class={
        p.primary
          ? "flex-row items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 rounded-md px-4 py-2"
          : p.selected
            ? "flex-row items-center gap-2 rounded-md bg-blue-500/15 px-3 py-2"
            : "flex-row items-center gap-2 rounded-lg hover:bg-muted active:bg-blue-500/15 px-3 py-2"
      }
    >
      <If when={p.icon}>
        <Glyph icon={p.icon!} active={p.selected} small />
      </If>
      <Text class={p.primary ? "text-sm font-medium text-white" : "text-sm text-foreground"}>
        {p.label}
      </Text>
    </View>
  );
}
function Toggle(p: {
  label: string;
  value: boolean;
  change: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Switch
      accessibilityLabel={p.label}
      checked={p.value}
      disabled={p.disabled}
      onChange={(e) => p.change(e.checked)}
      trackClass={
        "w-7 h-4 rounded-full p-0.5 " +
        (p.value ? "bg-blue-600 dark:bg-blue-500" : "bg-slate-300 dark:bg-slate-600")
      }
      thumbClass="size-3 rounded-full bg-white checked:translate-x-3"
    />
  );
}
type Draft = { id: string; base: string; text: string };
function App() {
  const browser = platform.os === "web";
  const webCode = signal(""),
    webUrls = signal<string[]>([]),
    webHosts = signal(""),
    webAllow = signal(""),
    customPassword = signal(false),
    resetPassword = signal(false),
    passwords = signal([""]),
    loginPassword = signal("");
  async function webSettings(enabled?: boolean, save = false) {
    const entered = passwords().filter((p) => p.length > 0);
    const result = await request("", {
      action: "webControl",
      enabled,
      settings: save
        ? {
            hosts: webHosts(),
            allow: webAllow(),
            passwords: resetPassword() ? [] : entered.length ? entered : undefined,
          }
        : undefined,
    });
    webUrls.set(result.urls);
    webCode.set(result.code ?? "");
    if (enabled !== false) {
      webHosts.set(result.hosts);
      webAllow.set(result.allow);
      customPassword.set(result.custom);
      resetPassword.set(false);
      passwords.set([""]);
    }
    if (save || enabled !== undefined)
      messages.notify(
        t("saved"),
        t("web_control") +
          (enabled === undefined ? "" : " · " + (enabled ? t("enabled") : t("disabled"))),
      );
  }
  const token = signal(""),
    connected = signal(false),
    busy = signal(false),
    startupFailed = signal(false);
  const messages = createMessages();
  const state = signal<Snapshot>({
    pending: false,
    pendingId: null,
    inSync: false,
    providers: {},
    proxy: "",
    dns: "",
    custom: "",
    startup: false,
    history_limit: null,
    no_history: false,
    commands: [],
    rev: 0,
    root: [],
    entries: {},
    system: "",
    path: "",
    preview: "",
    trash: [],
    history: [],
    single: false,
    dedup: false,
    overwrite: false,
  });
  const showRecovery = signal(false);
  const pendingWrite = computed(() => state().pending);
  effect(() => showRecovery.set(pendingWrite()));
  const listSize = signal(268),
    infoSize = signal(232);
  const listWidth = computed(() => Math.min(listSize(), windowSize().width * 0.4));
  const infoWidth = computed(() => Math.min(infoSize(), windowSize().width * 0.31));
  let resizing: "left" | "right" | null = null;
  function finishResize() {
    if (!resizing) return;
    resizing = null;
    Storage.setItem("paneWidths", JSON.stringify([listSize(), infoSize()])).catch(fail);
  }
  Storage.getItem("paneWidths")
    .then((v) => {
      if (!v) return;
      const [left, right] = JSON.parse(v);
      if (Number.isFinite(left) && left >= 200) listSize.set(left);
      if (Number.isFinite(right) && right >= 200) infoSize.set(right);
    })
    .catch(fail);
  const hovered = signal(""),
    collapsed = signal(false),
    details = signal(false),
    filtering = signal(false),
    dropping = signal(""),
    anchor = signal(""),
    batch = signal(false),
    checked = signal<string[]>([]),
    stay = signal(false),
    login = signal(false),
    trayTitle = signal(false);
  const globalQuery = signal(""),
    globalRegex = signal(false),
    caseSensitive = signal(false),
    globalReplace = signal(""),
    findHistory = signal<string[]>([]);
  function changeLanguage(v: string) {
    setLocale(v);
    Storage.setItem("language", v).catch(fail);
  }
  Storage.getItem("language")
    .then((v) => {
      if (v) setLocale(v);
    })
    .catch(fail);
  const theme = signal<"system" | "light" | "dark">("system");
  Storage.getItem("theme")
    .then((t) => {
      if (t === "dark" || t === "light") {
        theme.set(t);
        setColorScheme(t);
      }
    })
    .catch(fail);
  const domain = signal(false),
    domainList = signal(""),
    pem = signal(""),
    insecure = signal(false);
  const proxy = signal(""),
    provider = signal("alidns"),
    custom = signal(""),
    startup = signal(false),
    backupUrl = signal(""),
    limit = signal("30"),
    disabled = signal(false);
  const narrow = computed(() => windowSize().width < 760),
    sidebar = signal(true);
  const rows = computed(() => flatten(state().root));
  const closed = signal<string[]>([]),
    filter = signal(""),
    key = signal("system"),
    page = signal("editor");
  const visible = computed(() =>
    filter()
      ? rows().filter((n) =>
          (n.title + " " + (state().entries[n.id] ?? "")).toLowerCase().includes(filter().toLowerCase()),
        )
      : flatten(state().root, closed()),
  );
  const results = computed(() => {
    if (page() !== "find" || !globalQuery()) return { error: "", hits: [] };
    try {
      const pattern = globalRegex()
        ? globalQuery()
        : globalQuery().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(pattern, caseSensitive() ? "g" : "gi");
      const hits = rows()
        .filter((r) => ["local", "remote"].includes(r.type))
        .flatMap((r) => {
          const text = state().entries[r.id] ?? "";
          const index = text.search(re);
          if (index < 0) return [];
          return [
            {
              ...r,
              line: text.slice(0, index).split("\n").length,
              excerpt: text.slice(index, index + 100).split("\n")[0],
              value: globalRegex()
                ? text.replace(re, globalReplace())
                : text.replace(re, () => globalReplace()),
            },
          ];
        });
      return { error: "", hits };
    } catch (e) {
      return { error: String(e), hits: [] };
    }
  });
  function remember() {
    const value = globalQuery();
    if (value) {
      findHistory.update((list) => [value, ...list.filter((q) => q !== value)].slice(0, 10));
      Storage.setItem("queries", JSON.stringify(findHistory())).catch(fail);
    }
  }
  function replaceAll(id?: string) {
    const entries: Record<string, string> = {};
    for (const hit of results().hits) {
      if (hit.type !== "local" || (id && id !== hit.id)) continue;
      if (drafts()[hit.id]) return fail(t("apply_or_discard_the_draft") + hit.title);
      entries[hit.id] = hit.value;
    }
    if (!Object.keys(entries).length) return fail(t("no_matching_local_profiles"));
    remember();
    run("replace", { entries });
  }
  const trashView = signal(false);
  const trashed = computed(() => state().trash.find((n) => n.id === key()));
  const selected = computed(() => rows().find((n) => n.id === key()));
  const drafts = signal<Record<string, Draft>>({}),
    draft = computed(() => drafts()[key()]);
  const name = signal(""),
    kind = signal<Kind>("local"),
    parent = signal(""),
    url = signal(""),
    interval = signal("0"),
    mode = signal(0),
    members = signal<string[]>([]),
    editing = signal(""),
    initial = signal("");
  const searching = signal(false),
    query = signal(""),
    replacement = signal(""),
    matches = signal(""),
    regex = signal(false);
  const preview = signal<{ root: Item[]; entries: Record<string, string>; rev: number } | null>(null);
  const selectedImports = signal<string[]>([]),
    destination = signal(""),
    replacing = signal(false),
    previewKey = signal("");
  const backup = signal(""),
    confirm = signal(""),
    historyIndex = signal(0);
  let editor: EditorRef | undefined;
  const content = computed(() => {
    if (key() === "system") return state().system;
    if (key() === "preview") return state().preview;
    if (key() === "history") return state().history[historyIndex()]?.text ?? "";
    if (trashed()) {
      const n = trashed()!;
      if (n.type === "folder")
        return flatten(n.children ?? [])
          .map((child) => "  ".repeat(child.depth) + child.title)
          .join("\n");
      if (n.type === "group")
        return groupText(n.id, flatten([...state().root, ...state().trash]), state().entries);
      return state().entries[n.id] ?? "";
    }
    if (selected()?.type === "group") return groupText(key(), rows(), state().entries);
    return draft()?.text ?? state().entries[key()] ?? "";
  });
  const infoItem = computed(() => selected() ?? trashed());
  const rules = computed(
    () =>
      content()
        .split("\n")
        .filter((line) => /^[^#\s]/.test(line.trim())).length,
  );
  const editable = computed(() => selected()?.type === "local");
  const title = computed(
    () =>
      selected()?.title ??
      trashed()?.title ??
      (key() === "preview"
        ? t("merged_preview")
        : key() === "history"
          ? t("snapshot")
          : t("system_hosts")),
  );
  function fail(e: unknown) {
    if (!connected()) startupFailed.set(true);
    messages.notify(t("failed"), e instanceof Error ? e.message : String(e), true);
  }
  async function guard(fn: () => Promise<void>) {
    if (busy()) return;
    busy.set(true);
    const timer = setTimeout(() => {
      messages.dismiss();
      messages.working.set(true);
    }, 400);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      clearTimeout(timer);
      messages.working.set(false);
      busy.set(false);
    }
  }
  const draftKey = () => "draft:" + state().path + ":" + key();
  function discard() {
    const k = key();
    Storage.removeItem(draftKey()).catch(fail);
    drafts.update((all) => {
      const copy = { ...all };
      delete copy[k];
      return copy;
    });
  }
  function edit(text: string) {
    if (!editable()) return;
    const d = { id: key(), text, base: draft()?.base ?? state().entries[key()] };
    if (text === d.base) {
      discard();
      return;
    }
    drafts.update((all) => ({ ...all, [d.id]: d }));
    Storage.setItem(draftKey(), JSON.stringify(d)).catch(fail);
  }
  async function open(id: string) {
    sidebar.set(false);
    if (narrow()) details.set(false);
    if (rows().some((n) => n.id === id)) trashView.set(false);
    key.set(id);
    page.set("editor");
    searching.set(false);
    confirm.set("");
    if (editable() && !draft()) {
      const stored = await Storage.getItem(draftKey());
      if (stored && !draft() && key() === id) {
        const d = JSON.parse(stored);
        if (d.id !== id || typeof d.text !== "string") throw Error(t("damaged_draft"));
        drafts.update((all) => ({ ...all, [id]: d }));
      }
    }
  }
  async function sync() {
    if (browser && !connected()) {
      try {
        const session = await post("/api/login", "", { password: loginPassword() });
        token.set(session.token);
        loginPassword.set("");
      } catch (e) {
        if (String(e) === "Error: 401") throw Error(t("invalid_password"));
        throw e;
      }
    }
    const data = (await request(token().trim(), { action: "state" })) as Snapshot;
    state.set(data);
    if (!connected()) messages.dismiss();
    if (!browser && !connected()) webSettings().catch(fail);
    connected.set(true);
  }
  let proceed = () => {};
  let pending = "";
  function run(action: string, params: object = {}, next?: string) {
    const d = ["save", "toggle", "apply"].includes(action) ? draft() : undefined;
    const confirmations: Record<string, string> = {
      replace: t("replace_saved_local_entries_and"),
      emptyTrash: t("permanently_delete_all_items_in"),
      acceptPending: t("keep_this_file_and_clear"),
      clearCommands: t("clear_command_history"),
      purge: t("delete_permanently"),
      clearHistory: t("clear_all_history"),
    };
    if (action === "import" && replacing()) confirmations.import = t("move_current_profiles_to_trash");
    if (action === "recording" && Number(limit()) < state().history.length)
      confirmations.recording = t("trim_history");
    const overwrite =
      state().overwrite &&
      [
        "save",
        "toggle",
        "apply",
        "settings",
        "delete",
        "deleteMany",
        "move",
        "up",
        "down",
        "restore",
      ].includes(action);
    const message = confirmations[action] ?? (overwrite ? t("overwrite_mode_may_replace_the") : "");
    const confirmation = message ? JSON.stringify([action, params, state().rev, state().pendingId, key(), d]) : "";
    if (message && (!confirm() || confirmation !== pending)) {
      pending = confirmation;
      proceed = () => run(action, params, next);
      confirm.set(message);
      return;
    }
    pending = "";
    guard(async () => {
      if (action === "state") {
        const manual = connected();
        await sync();
        if (manual) messages.notify(t("success"), t("sync"));
        return;
      }
      const target = "id" in params ? params.id : key();
      const profile = rows().find((n) => n.id === target) ?? state().trash.find((n) => n.id === target);
      const result = (await request(token().trim(), {
        action,
        id: key(),
        rev: state().rev,
        draft: d,
        confirm: !!message,
        ...params,
      })) as Snapshot;
      if (d && draft() === d) discard();
      else if (d && draft()?.id === d.id) {
        const newer = { ...draft()!, base: d.text };
        drafts.update((all) => ({ ...all, [d.id]: newer }));
        Storage.setItem(draftKey(), JSON.stringify(newer)).catch(fail);
      }
      const oldIds = flatten([...state().root, ...state().trash]);
      const liveIds = new Set(flatten([...result.root, ...result.trash]).map((n) => n.id));
      for (const n of oldIds) {
        if (!liveIds.has(n.id)) {
          Storage.removeItem("draft:" + state().path + ":" + n.id).catch(fail);
          drafts.update((all) => {
            const copy = { ...all };
            delete copy[n.id];
            return copy;
          });
        }
      }
      state.set(result);
      if (action === "deleteMany" || action === "delete" || action === "move") {
        checked.set([]);
        batch.set(false);
      }
      confirm.set("");
      const labels: Record<string, string> = {
        toggle: "on" in params && params.on ? t("enabled") : t("disabled"),
        refresh: t("refresh"),
        delete: t("move_to_trash"),
        restore: t("restore"),
        purge: t("delete_forever"),
        up: t("up"),
        down: t("down"),
        save: t("save_profile"),
      };
      const operations: Record<string, string> = {
        deleteMany: t("move_to_trash"),
        move: t("move"),
        apply: t("reapply"),
        replace: t("replace_all"),
        network: t("save_network_settings"),
        settings: t("settings_and_backups"),
        recording: t("save_limit"),
        clearHistory: t("clear_history"),
        deleteHistory: t("history"),
        deleteCommand: t("post_apply_command"),
        clearCommands: t("clear_command_history"),
        emptyTrash: t("empty_trash"),
        import: t("imported"),
        restorePending: t("restore_previous_content"),
        acceptPending: t("keep_current_file"),
      };
      const count = "ids" in params && Array.isArray(params.ids) ? params.ids.length : 0;
      messages.notify(
        t("saved"),
        labels[action]
          ? [labels[action], profile?.title].filter(Boolean).join(" · ")
          : (operations[action] ?? "") + (count ? " · " + count : ""),
      );
      if (next) await open(next);
      else if (action === "purge" || action === "emptyTrash" || action === "restore") {
        if (!trashed() && !selected()) await open("system");
        else if (selected() && action === "restore" && (!("id" in params) || params.id === key()))
          trashView.set(false);
      }
    });
  }
  const targets = (id: string) => (checked().includes(id) ? checked() : [id]);
  const isMarked = (id: string) => (checked().length ? checked().includes(id) : key() === id);
  function selectRow(id: string, m: { shift: boolean; control: boolean; platform: boolean }) {
    const ids = visible().map((n) => n.id);
    const start = ids.indexOf(anchor() || key()),
      end = ids.indexOf(id);
    if (m.shift && start >= 0) {
      checked.set(ids.slice(Math.min(start, end), Math.max(start, end) + 1));
    } else if (m.control || m.platform || batch()) {
      const list = checked().length || batch() ? checked() : ids.filter((i) => i === key());
      checked.set(list.includes(id) ? list.filter((i) => i !== id) : [...list, id]);
      anchor.set(id);
    } else {
      choose(id);
    }
  }
  function trashRows(id: string, ids = targets(id)) {
    const next = afterTrash(rows(), ids, key());
    if (ids.length > 1) run("deleteMany", { ids }, next);
    else run("delete", { id }, next);
  }
  function dropPosition(n: Row, y: number, h: number) {
    return n.type === "folder" && y > h / 4 && y < h * 0.75 ? "inside" : y < h / 2 ? "before" : "after";
  }
  function choose(id: string) {
    checked.set([]);
    batch.set(false);
    anchor.set(id);
    if (draft() && id !== key()) {
      run("save", {}, id);
      return;
    }
    guard(() => open(id));
  }
  function refreshAll() {
    guard(async () => {
      const failed: string[] = [];
      for (const n of rows().filter((n) => n.type === "remote")) {
        try {
          state.set(await request(token(), { action: "refresh", rev: state().rev, id: n.id }));
        } catch (e) {
          failed.push(n.title + " · " + String(e));
        }
      }
      if (failed.length) throw Error(failed.join("\n"));
      messages.notify(t("success"), t("refresh_all"));
    });
  }
  function toggle(n: Item, on: boolean) {
    run("toggle", { id: n.id, on });
  }
  function panel(value: string) {
    sidebar.set(false);
    if (value === "find") {
      Storage.getItem("queries")
        .then((v) => findHistory.set(v ? JSON.parse(v) : []))
        .catch(fail);
    }
    if (value === "settings") {
      if (isAvailable)
        Application.launchAtLogin()
          .then((v) => login.set(v))
          .catch(fail);
      proxy.set(state().proxy);
      provider.set(state().dns || "alidns");
      custom.set(state().custom);
      startup.set(state().startup);
    }
    if (value === "history") {
      limit.set(String(state().history_limit ?? 30));
      disabled.set(state().no_history);
    }
    confirm.set("");
    page.set(value);
    messages.dismiss();
  }
  function form(n?: Row, copy = false) {
    if (busy()) return;
    domain.set(n?.source === "domain");
    domainList.set(n?.domains?.join("\n") ?? (n?.source === "domain" ? (n.url ?? "") : ""));
    pem.set(n?.custom_ca_pem ?? "");
    insecure.set(!!n?.ignore_certificate_errors);
    editing.set(copy ? "" : (n?.id ?? ""));
    kind.set(n?.type ?? "local");
    name.set((n?.title ?? "") + (copy ? t("copy") : ""));
    parent.set(n?.parent ?? (selected()?.type === "folder" ? key() : ""));
    mode.set(n?.folder_mode ?? 0);
    url.set(n?.url ?? "");
    interval.set(String(n?.refresh_interval ?? 0));
    members.set(n?.include ?? []);
    initial.set(copy ? content() : "");
    trashView.set(false);
    panel("form");
  }
  function submit() {
    if (!name().trim()) return fail(t("enter_a_name"));
    if (kind() === "remote" && !/^\d+$/.test(interval()))
      return fail(t("enter_a_nonnegative_interval_in"));
    if (state().overwrite && editing() && !confirm()) {
      proceed = submit;
      confirm.set(t("applying_may_overwrite_system_hosts"));
      return;
    }
    guard(async () => {
      const old = new Set(rows().map((n) => n.id));
      const data = await request(token(), {
        action: editing() ? "update" : "create",
        confirm: !!confirm(),
        id: editing(),
        rev: state().rev,
        type: kind(),
        title: name().trim(),
        parent: parent(),
        folder_mode: mode(),
        include: members(),
        url: url().trim(),
        source: domain() ? "domain" : "url",
        domains: domain() ? domainList().split("\n") : undefined,
        custom_ca_pem: pem(),
        ignore_certificate_errors: insecure(),
        refresh_interval: Number(interval()),
        text: initial(),
      });
      state.set(data);
      await open(editing() || rows().find((n) => !old.has(n.id))?.id || "system");
      messages.notify(
        t("saved"),
        (editing() ? t("edit_profile") : t("new_profile")) + " · " + name().trim(),
      );
    });
  }
  function copy(text: string) {
    guard(async () => {
      await Clipboard.writeText(text);
      messages.notify(t("copied"));
    });
  }
  function exportData() {
    guard(async () => {
      const text = JSON.stringify(await request(token(), { action: "export" }), null, 2);
      if (isAvailable) {
        const file = await FileDialog.saveFile({ fileName: "SwitchHosts.json" });
        if (file) {
          await fs.writeFile(file, text);
          messages.notify(t("backup_exported"));
        }
      } else backup.set(text);
    });
  }
  function previewImport() {
    guard(async () => {
      const data = await request(token(), { action: "preview", backup: JSON.parse(backup()) });
      if (data.rev !== state().rev) throw Error(t("sync_and_preview_again_after"));
      preview.set(data);
      selectedImports.set(flatten(data.root).map((n) => n.id));
      destination.set("");
      replacing.set(false);
      previewKey.set("");
      panel("import");
    });
  }
  function commitImport() {
    try {
      run(
        "import",
        {
          backup: JSON.parse(backup()),
          rev: preview()!.rev,
          selection: selectedImports(),
          replace: replacing(),
          parent: destination(),
        },
        "system",
      );
    } catch (e) {
      fail(e);
    }
  }
  function previewUrl() {
    guard(async () =>
      backup.set(
        JSON.stringify(await request(token(), { action: "fetchBackup", url: backupUrl() }), null, 2),
      ),
    );
  }
  let polling = false,
    pollError = "";
  const timer = setInterval(() => {
    if (!polling && connected() && !busy() && page() === "editor" && !draft() && !confirm()) {
      polling = true;
      const revision = state().rev;
      const snapshot = state();
      request(token(), { action: "state", rev: revision, pendingId: snapshot.pendingId })
        .then(async (data) => {
          if (data.root === undefined && data.system === state().system) {
            pollError = "";
            return;
          }
          const result = data.root === undefined ? await request(token(), { action: "state" }) : data;
          pollError = "";
          if (connected() && !busy() && !draft() && !confirm() && state() === snapshot && result.rev >= revision)
            state.set(result);
        })
        .catch((e) => {
          if (connected() && pollError !== String(e)) {
            pollError = String(e);
            fail(e);
          }
        })
        .finally(() => (polling = false));
    }
  }, 2500);
  cleanup(() => clearInterval(timer));
  if (!browser) run("state");
  if (isAvailable) {
    const win = currentWindow();
    win.set({ title: "SwitchHosts" });
    Storage.getItem("stay")
      .then((v) => stay.set(v === "true"))
      .catch(fail);
    Storage.getItem("trayTitle")
      .then((v) => trayTitle.set(v === "true"))
      .catch(fail);
    effect(() => {
      win.set({ closeOnPress: !stay() });
    });
    cleanup(
      win.on("closePress", () => {
        if (stay()) win.hide();
      }),
    );
    effect(() => {
      const active = connected()
        ? rows()
            .filter((r) => r.on)
            .map((r) => r.title)
            .join(", ")
        : "";
      Tray.set({
        icon: icons.network,
        tooltip: active || "SwitchHosts",
        title: trayTitle() && active ? [{ text: active }] : [],
        menu: [
          { label: t("show_switchhosts"), onSelect: () => win.show() },
          ...(connected() ? rows() : []).map((n) => ({
            label: n.title,
            checked: n.on,
            onSelect: () => toggle(n, !n.on),
          })),
          { type: "separator" },
          { label: t("quit"), onSelect: () => Application.quit() },
        ],
      });
    });
  }
  return (
    <View
      class="flex-1 bg-background"
      onMouseMove={(e) => {
        if (!resizing) return;
        if (!e.pressedButton) return finishResize();
        if (resizing === "left")
          listSize.set(Math.max(210, Math.min(windowSize().width * 0.4, e.pagePosition.x - 44)));
        else
          infoSize.set(
            Math.max(
              200,
              Math.min(windowSize().width * 0.31, windowSize().width - e.pagePosition.x - 8),
            ),
          );
      }}
      onMouseUp={finishResize}
      onMouseLeave={finishResize}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          checked.set([]);
          batch.set(false);
          searching.set(false);
          filtering.set(false);
          filter.set("");
          if (page() !== "editor") panel("editor");
          return;
        }
        if (!e.modifiers.control && !e.modifiers.platform) return;
        if (e.key.toLowerCase() === "s" && editable() && page() === "editor") run("save");
        if (e.key.toLowerCase() === "f") {
          if (e.modifiers.shift) panel("find");
          else searching.set(true);
        }
        if (e.key.toLowerCase() === "n") form();
      }}
    >
      <If when={!connected() && !browser}>
        <View class="flex-1 items-center justify-center gap-4 bg-background">
          <Text class="text-2xl font-semibold text-foreground">SwitchHosts</Text>
          <If when={startupFailed()}>
            <Action label={t("sync")} run={() => run("state")} />
          </If>
        </View>
      </If>
      <If when={!connected() && browser}>
        <View class="flex-1 items-center justify-center bg-muted">
          <View
            class="gap-5 rounded-2xl border border-border bg-background p-8"
            style={{ width: Math.min(380, windowSize().width - 24) }}
          >
            <View class={row}>
              <Image src={icons.network} class="size-10" />
              <Text class="text-2xl font-semibold text-foreground">SwitchHosts</Text>
            </View>
            <Text class="text-sm text-muted-foreground">{t("enter_the_access_code_shown")}</Text>
            <Input
              class={field}
              masked
              placeholder={t("access_code")}
              value={loginPassword()}
              onChange={(e) => loginPassword.set(e.value)}
              onSubmit={() => run("state")}
            />
            <Action primary label={t("connect_to_local_service")} run={() => run("state")} />
            <View class={row}>
              <Action label="中文" run={() => changeLanguage("zh")} />
              <Action label="EN" run={() => changeLanguage("en")} />
            </View>
          </View>
        </View>
      </If>
      <If when={connected()}>
        <If when={state().pending && showRecovery() && !confirm()}>
          <Dialog
            role="alertdialog"
            animation="fade"
            backdropClass="bg-black/25"
            class="rounded-xl border border-border bg-background p-5 gap-4 shadow-lg"
            style={{ width: Math.min(460, windowSize().width - 24) }}
            onOpenChange={() => showRecovery.set(false)}
          >
            <View class={row}>
              <Glyph icon="warning" />
              <Text class="flex-1 text-base font-semibold text-foreground">{t("recovery")}</Text>
              <Tool icon="circlex" label={t("close")} run={() => showRecovery.set(false)} />
            </View>
            <Text class="text-sm text-foreground">{t("a_write_was_interrupted_check")}</Text>
            <Action
              label={t("restore_previous_content")}
              run={() => {
                showRecovery.set(false);
                run("restorePending", { pendingId: state().pendingId });
              }}
            />
            <Action
              label={t("keep_current_file")}
              run={() => {
                showRecovery.set(false);
                run("acceptPending", { pendingId: state().pendingId });
              }}
            />
          </Dialog>
        </If>
        <View class="flex-row items-center h-10 bg-muted/50 px-2">
          <View class="flex-row gap-1 items-center flex-1">
            <If when={!narrow() && platform.os !== "macos"}>
              <Image src={icons.network} class="size-6" />
              <Text class="mr-2 text-sm font-medium text-foreground">SwitchHosts</Text>
            </If>
            <Tool
              icon={(narrow() ? sidebar() : !collapsed()) ? "leftClose" : "leftOpen"}
              label={t("profiles")}
              run={() => (narrow() ? sidebar.update((v) => !v) : collapsed.update((v) => !v))}
            />
            <Tool icon="plus" label={t("new")} run={() => form()} />
          </View>
          <View
            class="flex-row items-center justify-center gap-2"
            style={{
              maxWidth: narrow() ? Math.max(36, windowSize().width - 244) : windowSize().width * 0.49,
            }}
          >
            <Glyph
              icon={
                trashed()
                  ? "trash"
                  : selected()
                    ? symbols[selected()!.type]
                    : key() === "preview"
                      ? "layers"
                      : "monitor"
              }
              small
            />
            <Text style={{ numberOfLines: 1 }} class="text-sm text-foreground shrink">
              {title()}
            </Text>
            <If when={!editable() && !narrow()}>
              <Text class="rounded bg-muted px-1 text-xs text-muted-foreground">{t("read_only")}</Text>
            </If>
          </View>
          <View class="flex-1 flex-row justify-end items-center">
            <If when={!!selected() && (narrow() ? !sidebar() : collapsed())}>
              <Toggle
                label={title()}
                value={!!selected()?.on}
                disabled={busy() || state().pending}
                change={(on) => toggle(selected()!, on)}
              />
            </If>
            <If when={!!draft()}>
              <Tool icon="save" label={t("apply")} run={() => run("save")} />
            </If>
            <If when={state().pending}>
              <Tool icon="warning" selected label={t("recovery")} run={() => showRecovery.set(true)} />
            </If>
            <Tool
              icon={messages.unread() ? "bellDot" : "bell"}
              label={t("messages")}
              selected={messages.unread()}
              run={messages.show}
            />
            <Tool
              icon={details() ? "rightClose" : "rightOpen"}
              label={t("details")}
              selected={details()}
              run={() => {
                panel("editor");
                details.update((v) => !v);
              }}
            />
          </View>
        </View>
        <View testID="workspace" class="flex-1 flex-row bg-muted/50 pr-2">
          <If when={!narrow() || sidebar()}>
            <View class="items-center gap-4 pt-2 pb-3 w-11">
              <Tool
                icon="list"
                label={t("profiles")}
                selected={page() === "editor" && !collapsed() && !trashView()}
                run={() => {
                  panel("editor");
                  collapsed.set(false);
                  trashView.set(false);
                  if (trashed()) choose("system");
                  sidebar.set(true);
                }}
              />
              <Tool
                icon="search"
                label={t("find_and_replace")}
                selected={page() === "find"}
                run={() => panel("find")}
              />
              <Tool
                icon="history"
                label={t("history")}
                selected={page() === "history"}
                run={() => panel("history")}
              />
              <View class="flex-1" />
              <Tool
                icon="layers"
                label={t("merged_preview")}
                selected={key() === "preview"}
                run={() => choose("preview")}
              />
              <Tool
                icon="trash"
                label={t("trash_alt_alt")}
                selected={trashView()}
                run={() => {
                  panel("editor");
                  checked.set([]);
                  batch.set(false);
                  trashView.set(true);
                  collapsed.set(false);
                  sidebar.set(true);
                }}
              />
              <Tool
                icon="settings"
                label={t("settings_and_backups")}
                selected={page() === "settings"}
                run={() => panel("settings")}
              />
            </View>
          </If>
          <If when={narrow() ? sidebar() : !collapsed()}>
            <View
              class="border border-border rounded-l-md bg-background px-2 pt-1"
              style={{ width: narrow() ? windowSize().width - 52 : listWidth() }}
            >
              <If when={trashView()}>
                <View class="flex-row h-9 items-center gap-2 px-2">
                  <Text class="flex-1 font-semibold text-sm text-foreground">{t("trash_alt_alt")}</Text>
                  <If when={state().trash.length}>
                    <Tool icon="trash" small label={t("empty_trash")} run={() => run("emptyTrash")} />
                  </If>
                </View>
                <Scroll class="flex-1">
                  <If when={!state().trash.length}>
                    <Text class="p-3 text-sm text-muted-foreground">{t("trash_is_empty")}</Text>
                  </If>
                  <Each of={state().trash} key={(n) => n.id}>
                    {(n) => (
                      <ContextMenu
                        popupClass={popup}
                        trigger={
                          <View
                            class={
                              "flex-row h-8 items-center gap-2 rounded px-2 " +
                              (key() === n().id ? "bg-blue-500/15" : "hover:bg-muted")
                            }
                          >
                            <View
                              role="button"
                              focusable
                              class="flex-1 h-full flex-row items-center gap-2"
                              onPress={() => choose(n().id)}
                            >
                              <Glyph icon={symbols[n().type]} small />
                              <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
                                {n().title}
                              </Text>
                            </View>
                            <Tool
                              icon="rotateccw"
                              small
                              label={t("restore")}
                              run={() => run("restore", { id: n().id })}
                            />
                            <Tool
                              icon="trash"
                              small
                              label={t("delete_forever")}
                              run={() => run("purge", { id: n().id })}
                            />
                          </View>
                        }
                      >
                        <Choice
                          icon="rotateccw"
                          label={t("restore")}
                          run={() => run("restore", { id: n().id })}
                        />
                        <MenuSeparator class="my-1 h-px bg-border" />
                        <Choice
                          danger
                          icon="trash"
                          label={t("delete_forever")}
                          run={() => run("purge", { id: n().id })}
                        />
                      </ContextMenu>
                    )}
                  </Each>
                </Scroll>
              </If>
              <If when={!trashView()}>
                <View class="flex-row items-center gap-1">
                  <View
                    role="button"
                    focusable
                    onPress={() => choose("system")}
                    class={
                      "flex-row flex-1 items-center gap-2 pl-5 h-8 rounded " +
                      (key() === "system" && !checked().length ? "bg-blue-500/15" : "hover:bg-muted")
                    }
                  >
                    <Glyph icon="monitor" small active={key() === "system"} />
                    <Text class="text-sm text-foreground">{t("system_hosts")}</Text>
                  </View>
                  <Tool
                    small
                    icon="search"
                    label={t("search_names_or_domains")}
                    selected={filtering()}
                    run={() => {
                      filtering.update((v) => !v);
                      filter.set("");
                    }}
                  />
                </View>
                <If when={filtering()}>
                  <Input
                    class={field + " mt-2"}
                    placeholder={t("search_names_or_domains")}
                    value={filter()}
                    onChange={(e) => filter.set(e.value)}
                  />
                </If>
                <ContextMenu
                  class="flex-1"
                  popupClass={popup}
                  trigger={
                    <Scroll class="flex-1">
                      <Each of={visible()} key={(n) => n.id}>
                        {(n) => (
                          <ContextMenu
                            popupClass={popup}
                            trigger={
                              <View
                                onMouseEnter={() => hovered.set(n().id)}
                                onMouseLeave={() => {
                                  if (hovered() === n().id) hovered.set("");
                                }}
                                onDragOver={(e) =>
                                  dropping.set(n().id + dropPosition(n(), e.y, e.height))
                                }
                                onDragLeave={() => dropping.set("")}
                                onDrop={(e) => {
                                  dropping.set("");
                                  hovered.set("");
                                  if (
                                    typeof e.value !== "string" ||
                                    !rows().some((r) => r.id === e.value) ||
                                    targets(e.value).includes(n().id)
                                  )
                                    return;
                                  const position = dropPosition(n(), e.y, e.height);
                                  run("move", { ids: targets(e.value), target: n().id, position });
                                  if (position === "inside")
                                    closed.update((c) => c.filter((i) => i !== n().id));
                                }}
                                class={
                                  "flex-row items-center h-8 rounded pr-1 gap-1 my-px " +
                                  (isMarked(n().id) ? "bg-blue-500/15" : "hover:bg-blue-500/10") +
                                  (dropping() === n().id + "before"
                                    ? " border-t-2 border-blue-500"
                                    : dropping() === n().id + "after"
                                      ? " border-b-2 border-blue-500"
                                      : dropping() === n().id + "inside"
                                        ? " border border-blue-500"
                                        : "")
                                }
                              >
                                <View
                                  class={
                                    isMarked(n().id) ? "h-full w-[3px] rounded bg-blue-600" : "w-[3px]"
                                  }
                                />
                                <View style={{ width: Math.min(64, n().depth * 16) }} />
                                <If when={n().type === "folder"} else={<View class="w-3" />}>
                                  <View
                                    role="button"
                                    accessibilityLabel={
                                      closed().includes(n().id) ? t("expand") : t("collapse")
                                    }
                                    onPress={() =>
                                      closed.update((c) =>
                                        c.includes(n().id)
                                          ? c.filter((i) => i !== n().id)
                                          : [...c, n().id],
                                      )
                                    }
                                  >
                                    <Glyph small icon={closed().includes(n().id) ? "right" : "down"} />
                                  </View>
                                </If>
                                <View
                                  role="button"
                                  focusable
                                  dragValue={n().id}
                                  onPress={(e) => selectRow(n().id, e.modifiers)}
                                  class="flex-1 flex-row h-full items-center gap-2"
                                >
                                  <Glyph
                                    small
                                    active={isMarked(n().id)}
                                    icon={
                                      n().type === "folder" && !closed().includes(n().id)
                                        ? "openFolder"
                                        : symbols[n().type]
                                    }
                                  />
                                  <Text
                                    style={{ numberOfLines: 1 }}
                                    class={
                                      isMarked(n().id)
                                        ? "flex-1 text-sm text-blue-700 dark:text-blue-300"
                                        : "flex-1 text-sm text-foreground"
                                    }
                                  >
                                    {n().title}
                                  </Text>
                                </View>
                                <If when={hovered() === n().id}>
                                  <Tool small icon="pencil" label={t("edit")} run={() => form(n())} />
                                </If>
                                <Toggle
                                  label={n().title}
                                  value={n().on}
                                  disabled={busy() || state().pending}
                                  change={(on) => toggle(n(), on)}
                                />
                              </View>
                            }
                          >
                            <Choice label={t("edit")} icon="pencil" run={() => form(n())} />
                            <If when={n().type === "remote"}>
                              <Choice
                                icon="sync"
                                label={t("refresh")}
                                run={() => run("refresh", { id: n().id })}
                              />
                            </If>
                            <MenuSeparator class="h-px bg-border my-1" />
                            <Choice
                              danger
                              icon="trash"
                              label={
                                targets(n().id).length > 1
                                  ? t("trash") + targets(n().id).length
                                  : t("move_to_trash")
                              }
                              run={() => trashRows(n().id)}
                            />
                          </ContextMenu>
                        )}
                      </Each>
                      <If when={!visible().length}>
                        <Text class="p-3 text-sm text-muted-foreground">
                          {filter() ? t("no_matches") : t("create_a_profile_or_import")}
                        </Text>
                      </If>
                    </Scroll>
                  }
                >
                  <Choice icon="plus" label={t("new")} run={() => form()} />
                </ContextMenu>
                <If when={batch() || checked().length > 0}>
                  <View class={row}>
                    <Action
                      label={t("cancel")}
                      run={() => {
                        batch.set(false);
                        checked.set([]);
                      }}
                    />
                    <If when={checked().length}>
                      <Action
                        icon="trash"
                        label={t("trash") + checked().length}
                        run={() => trashRows(checked()[0])}
                      />
                    </If>
                  </View>
                </If>
              </If>
            </View>
          </If>
          <If when={!narrow() && !collapsed()}>
            <View
              class="w-1 -mx-0.5 z-10 hover:bg-blue-500/50"
              style={{ cursor: "col-resize" }}
              onPressDown={() => (resizing = "left")}
            />
          </If>
          <If when={!narrow() || (!sidebar() && !(details() && page() === "editor"))}>
            <View class="flex-1 bg-background border-y border-r rounded-r-md border-border">
              <If when={page() === "editor" || page() === "form"}>
                <If when={searching()}>
                  <View class="flex-row flex-wrap items-center gap-2 p-3 border-b border-border">
                    <Input
                      class={field + " flex-1"}
                      placeholder={t("find")}
                      value={query()}
                      onChange={(e) => query.set(e.value)}
                    />
                    <Text class={muted}>{matches()}</Text>
                    <Action label={t("regex")} selected={regex()} run={() => regex.update((v) => !v)} />
                    <Action label={t("previous")} run={() => editor?.run("findPrevious")} />
                    <Action label={t("next")} run={() => editor?.run("findNext")} />
                    <If when={editable()}>
                      <Input
                        class={field + " flex-1"}
                        placeholder={t("replace_with")}
                        value={replacement()}
                        onChange={(e) => replacement.set(e.value)}
                      />
                      <Action label={t("replace_one")} run={() => editor?.replace(replacement())} />
                      <Action
                        label={t("replace_all")}
                        run={() => editor?.replaceAll(replacement()).catch(fail)}
                      />
                    </If>
                  </View>
                </If>
                <If
                  when={selected()?.type === "folder"}
                  else={
                    <Editor
                      ref={(r) => (editor = r)}
                      class="flex-1 bg-background"
                      value={content()}
                      lineNumbers
                      onLineNumberPress={({ line }) => {
                        if (!editable()) return;
                        const row = content().split("\n")[line];
                        if (!row?.trim()) return;
                        const column = row.length - row.trimStart().length;
                        const prefix = row.slice(column).match(/^# ?/)?.[0] ?? "";
                        editor?.edit([
                          {
                            range: {
                              start: { line, column },
                              end: { line, column: column + prefix.length },
                            },
                            text: prefix ? "" : "# ",
                          },
                        ]);
                      }}
                      onTextPress={({ position, modifiers }) => {
                        if (!(platform.os === "macos" ? modifiers.platform : modifiers.control)) return;
                        const link = commentLinks(content().split("\n")[position.line] ?? "").find(
                          (l) =>
                            position.column >= l.column && position.column < l.column + l.url.length,
                        );
                        if (link) openUrl(link.url).catch(fail);
                      }}
                      softWrap
                      fontSize={15}
                      lineHeight={20}
                      readOnly={!editable()}
                      onChange={(e) => edit(e.value)}
                      search={searching() ? { query: query(), regex: regex() } : null}
                      onSearchChange={(e) => matches.set(e.result.error ?? String(e.result.count))}
                      decorations={highlights(content())}
                    />
                  }
                >
                  <Scroll class="flex-1 p-5">
                    <Each of={selected()?.children}>
                      {(n) => (
                        <Action icon={symbols[n().type]} label={n().title} run={() => choose(n().id)} />
                      )}
                    </Each>
                    <Action icon="fileplus" label={t("add_child")} run={() => form()} />
                  </Scroll>
                </If>
                <View>
                  <If when={key() === "history"}>
                    <Action
                      icon="fileplus"
                      label={t("new_from_snapshot")}
                      run={() => {
                        form();
                        initial.set(content());
                        name.set(t("snapshot"));
                      }}
                    />
                  </If>
                </View>
              </If>
              <If when={page() !== "editor" && page() !== "form"}>
                <Scroll class="flex-1">
                  <View class="gap-4 p-6">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xl font-semibold text-foreground">
                        {page() === "find"
                          ? t("find_and_replace")
                          : page() === "import"
                            ? t("import_preview")
                            : page() === "settings"
                              ? t("settings_and_backups")
                              : page() === "history"
                                ? t("history")
                                : t("trash_alt_alt")}
                      </Text>
                      <Action
                        icon="circlex"
                        label={t("back")}
                        run={() => panel(page() === "import" ? "settings" : "editor")}
                      />
                    </View>
                    <If when={page() === "find"}>
                      <Input
                        class={field}
                        placeholder={t("search_all_saved_sources")}
                        value={globalQuery()}
                        onChange={(e) => globalQuery.set(e.value)}
                      />
                      <Input
                        class={field}
                        placeholder={t("replace_with")}
                        value={globalReplace()}
                        onChange={(e) => globalReplace.set(e.value)}
                      />
                      <View class="flex-row flex-wrap">
                        <Action
                          label={t("regex")}
                          selected={globalRegex()}
                          run={() => globalRegex.update((v) => !v)}
                        />
                        <Action
                          label={t("match_case")}
                          selected={caseSensitive()}
                          run={() => caseSensitive.update((v) => !v)}
                        />
                        <Action
                          primary
                          label={t("replace_all_local_matches")}
                          run={() => replaceAll()}
                        />
                      </View>
                      <If when={!globalQuery()}>
                        <View class="flex-row flex-wrap">
                          <Each of={findHistory()}>
                            {(q) => <Action label={q()} run={() => globalQuery.set(q())} />}
                          </Each>
                        </View>
                      </If>
                      <Text class={muted}>
                        {results().error || t("found") + results().hits.length + t("profiles_alt")}
                      </Text>
                      <Each of={results().hits}>
                        {(hit) => (
                          <View class="gap-1 border-b border-border py-2">
                            <View class={row}>
                              <Action
                                icon={symbols[hit().type]}
                                label={hit().title + " · " + hit().line}
                                run={() => {
                                  remember();
                                  guard(async () => {
                                    await open(hit().id);
                                    query.set(globalQuery());
                                    regex.set(globalRegex());
                                    searching.set(true);
                                    requestAnimationFrame(() => editor?.scrollToLine(hit().line - 1));
                                  });
                                }}
                              />
                              <If when={hit().type === "local"}>
                                <Action
                                  label={t("replace_in_profile")}
                                  run={() => replaceAll(hit().id)}
                                />
                              </If>
                            </View>
                            <Text class={muted}>{hit().excerpt}</Text>
                          </View>
                        )}
                      </Each>
                    </If>
                    <If when={page() === "settings"}>
                      <If when={!browser}>
                        <View class={row}>
                          <Toggle
                            label={t("web_control")}
                            value={webUrls().length > 0}
                            disabled={busy()}
                            change={(on) => guard(() => webSettings(on, on))}
                          />
                          <Text class="text-sm text-foreground">{t("web_control")}</Text>
                        </View>
                        <If when={!webUrls().length}>
                          <Text class={muted}>{t("web_hosts")}</Text>
                          <Input
                            class={field}
                            placeholder="127.0.0.1"
                            value={webHosts()}
                            onChange={(e) => webHosts.set(e.value)}
                          />
                          <Text class={muted}>{t("web_allow")}</Text>
                          <Input
                            class={field}
                            placeholder="127.0.0.1"
                            value={webAllow()}
                            onChange={(e) => webAllow.set(e.value)}
                          />
                          <Text class={muted}>{t("web_hint")}</Text>
                          <If when={!resetPassword()}>
                            <Each of={passwords().map((_, i) => i)}>
                              {(i) => (
                                <Input
                                  masked
                                  class={field}
                                  placeholder={
                                    customPassword() ? t("keep_password") : t("random_password")
                                  }
                                  value={passwords()[i()]}
                                  onChange={(e) =>
                                    passwords.update((list) =>
                                      list.map((v, n) => (n === i() ? e.value : v)),
                                    )
                                  }
                                />
                              )}
                            </Each>
                            <Action
                              label={t("more_password")}
                              run={() => passwords.update((list) => [...list, ""])}
                            />
                          </If>
                          <If when={customPassword()}>
                            <View class={row}>
                              <Toggle
                                label={t("reset_password")}
                                value={resetPassword()}
                                change={(v) => resetPassword.set(v)}
                              />
                              <Text class="text-sm text-foreground">{t("reset_password")}</Text>
                            </View>
                          </If>
                          <Action
                            label={t("web_save")}
                            run={() => guard(() => webSettings(undefined, true))}
                          />
                        </If>
                        <If when={!!webUrls().length}>
                          <Text class={muted}>{t("web_stop_edit")}</Text>
                          <Each of={webUrls()}>
                            {(url) => (
                              <Action
                                label={url()}
                                icon="globe"
                                run={() => openUrl(url()).catch(fail)}
                              />
                            )}
                          </Each>
                          <If when={!!webCode()}>
                            <Action
                              label={t("copy_web_access_code")}
                              icon="copy"
                              run={() => copy(webCode())}
                            />
                          </If>
                        </If>
                      </If>
                      <If when={isAvailable}>
                        <View class={row}>
                          <Toggle
                            label={t("keep_in_tray_on_close")}
                            value={stay()}
                            change={(on) => {
                              stay.set(on);
                              Storage.setItem("stay", String(on)).catch(fail);
                            }}
                          />
                          <Text class="text-sm text-foreground">{t("keep_in_tray_on_close")}</Text>
                        </View>
                        <View class={row}>
                          <Toggle
                            label={t("show_tray_title")}
                            value={trayTitle()}
                            change={(on) => {
                              trayTitle.set(on);
                              Storage.setItem("trayTitle", String(on)).catch(fail);
                            }}
                          />
                          <Text class="text-sm text-foreground">{t("show_active_profiles_in_the")}</Text>
                        </View>
                        <View class={row}>
                          <Toggle
                            label={t("launch_at_login")}
                            value={login()}
                            change={(on) =>
                              guard(async () => {
                                await Application.setLaunchAtLogin(on);
                                login.set(await Application.launchAtLogin());
                              })
                            }
                          />
                          <Text class="text-sm text-foreground">{t("launch_the_desktop_app_at")}</Text>
                        </View>
                      </If>
                      <View class={row}>
                        <Action label="简体中文" run={() => changeLanguage("zh")} />
                        <Action label="English" run={() => changeLanguage("en")} />
                      </View>
                      <View class={row}>
                        <Text class={muted}>{t("appearance")}</Text>
                        <Each of={["system", "light", "dark"] as const}>
                          {(option) => (
                            <Action
                              selected={option() === theme()}
                              label={
                                option() === "system"
                                  ? t("system")
                                  : option() === "light"
                                    ? t("light")
                                    : t("dark")
                              }
                              run={() => {
                                theme.set(option());
                                setColorScheme(option());
                                Storage.setItem("theme", option()).catch(fail);
                              }}
                            />
                          )}
                        </Each>
                      </View>
                      <Each of={["single", "dedup", "overwrite"] as const}>
                        {(k) => (
                          <View class={row}>
                            <Toggle
                              label={k()}
                              value={state()[k()]}
                              change={(on) =>
                                run("settings", {
                                  single: state().single,
                                  dedup: state().dedup,
                                  overwrite: state().overwrite,
                                  [k()]: on,
                                })
                              }
                            />
                            <Text class="text-foreground">
                              {k() === "single"
                                ? t("single_choice_by_default")
                                : k() === "dedup"
                                  ? t("remove_duplicate_records_when_merging")
                                  : t("overwrite_the_entire_hosts_file")}
                            </Text>
                          </View>
                        )}
                      </Each>
                      <Text class="text-base font-semibold text-foreground">
                        {t("subscriptions_and_dns")}
                      </Text>
                      <View class={row}>
                        <Toggle
                          label={t("refresh_on_startup")}
                          value={startup()}
                          change={(v) => startup.set(v)}
                        />
                        <Text class="text-sm text-foreground">
                          {t("refresh_authorized_sources_when_the")}
                        </Text>
                      </View>
                      <Input
                        class={field}
                        placeholder={t("optional_http_https_socks5_proxy")}
                        value={proxy()}
                        onChange={(e) => proxy.set(e.value)}
                      />
                      <View class="flex-row flex-wrap">
                        <Each of={["alidns", "dnspod", "cloudflare", "google", "custom"]}>
                          {(id) => (
                            <Action
                              label={id() === "custom" ? t("custom") : (state().providers[id()] ?? id())}
                              selected={provider() === id()}
                              run={() => provider.set(id())}
                            />
                          )}
                        </Each>
                      </View>
                      <If when={provider() === "custom"}>
                        <Input
                          class={field}
                          placeholder={t("doh_json_url_containing_domain")}
                          value={custom()}
                          onChange={(e) => custom.set(e.value)}
                        />
                      </If>
                      <Action
                        label={t("save_network_settings")}
                        icon="save"
                        run={() =>
                          run("network", {
                            proxy: proxy(),
                            dns: provider(),
                            custom: custom(),
                            startup: startup(),
                          })
                        }
                      />
                      <Text class="text-base font-semibold text-foreground">
                        {t("switchhosts_v3_v5_backups")}
                      </Text>
                      <Text class={muted}>{t("imports_start_disabled_refresh_remote")}</Text>
                      <View class={row}>
                        <Action icon="download" label={t("export")} run={exportData} />
                        <If when={isAvailable}>
                          <Action
                            icon="fileup"
                            label={t("choose_file")}
                            run={() =>
                              guard(async () => {
                                const f = await FileDialog.openFile();
                                if (f) backup.set(await fs.readFile(f, "utf8"));
                              })
                            }
                          />
                        </If>
                        <Action icon="copy" label={t("copy_json")} run={() => copy(backup())} />
                      </View>
                      <View class={row}>
                        <Input
                          class={field + " flex-1"}
                          placeholder={t("backup_url")}
                          value={backupUrl()}
                          onChange={(e) => backupUrl.set(e.value)}
                        />
                        <Action label={t("fetch_backup")} run={previewUrl} />
                      </View>
                      <Input
                        class={field + " h-40"}
                        multiline
                        placeholder={t("paste_backup_json")}
                        value={backup()}
                        onChange={(e) => backup.set(e.value)}
                      />
                      <Action primary label={t("preview_import")} run={previewImport} />
                      <If when={browser}>
                        <Action
                          label={t("disconnect")}
                          run={() => {
                            token.set("");
                            connected.set(false);
                            messages.clear();
                            pollError = "";
                            panel("editor");
                          }}
                        />
                      </If>
                    </If>
                    <If when={page() === "import"}>
                      <Text class={muted}>{t("folders_include_their_children_and")}</Text>
                      <View class={row}>
                        <Action
                          label={t("select_all")}
                          run={() => selectedImports.set(flatten(preview()!.root).map((n) => n.id))}
                        />
                        <Action label={t("clear_selection")} run={() => selectedImports.set([])} />
                      </View>
                      <Each of={flatten(preview()?.root ?? [])}>
                        {(n) => (
                          <View class={row} style={{ paddingLeft: n().depth * 12 }}>
                            <Toggle
                              label={n().title}
                              value={selectedImports().includes(n().id)}
                              change={(on) =>
                                selectedImports.update((ids) =>
                                  on ? [...ids, n().id] : ids.filter((x) => x !== n().id),
                                )
                              }
                            />
                            <Action
                              label={n().title}
                              icon={symbols[n().type]}
                              selected={previewKey() === n().id}
                              run={() => previewKey.set(n().id)}
                            />
                          </View>
                        )}
                      </Each>
                      <If when={previewKey()}>
                        <Input
                          class={field + " h-32"}
                          multiline
                          readonly
                          value={preview()?.entries[previewKey()] ?? ""}
                        />
                      </If>
                      <View class="flex-row flex-wrap">
                        <Action
                          label={t("merge_into_root")}
                          selected={!replacing() && !destination()}
                          run={() => {
                            replacing.set(false);
                            destination.set("");
                          }}
                        />
                        <Each of={rows().filter((n) => n.type === "folder")}>
                          {(f) => (
                            <Action
                              label={f().title}
                              icon="folder"
                              selected={!replacing() && destination() === f().id}
                              run={() => {
                                destination.set(f().id);
                                replacing.set(false);
                              }}
                            />
                          )}
                        </Each>
                        <Action
                          label={t("replace_all_profiles")}
                          selected={replacing()}
                          run={() => {
                            destination.set("");
                            replacing.set(true);
                          }}
                        />
                      </View>
                      <Action
                        primary
                        label={replacing() ? t("replace_with_import") : t("merge_import")}
                        run={commitImport}
                      />
                    </If>
                    <If when={page() === "history"}>
                      <Text class={muted}>{t("save_snapshots_before_writing_keep")}</Text>
                      <View class={row}>
                        <Toggle
                          label={t("record_history")}
                          value={!disabled()}
                          change={(v) => disabled.set(!v)}
                        />
                        <Input
                          class={field + " flex-1"}
                          value={limit()}
                          onChange={(e) => limit.set(e.value)}
                        />
                        <Action
                          label={t("save_limit")}
                          run={() => run("recording", { limit: Number(limit()), disabled: disabled() })}
                        />
                      </View>
                      <Each of={state().history}>
                        {(h, i) => (
                          <View class={row}>
                            <Action
                              label={new Date(h().date).toLocaleString()}
                              icon="history"
                              run={() => {
                                historyIndex.set(i());
                                choose("history");
                              }}
                            />
                            <Action
                              label={t("delete")}
                              icon="trash"
                              run={() => run("deleteHistory", { index: i() })}
                            />
                          </View>
                        )}
                      </Each>
                      <Action icon="trash" label={t("clear_history")} run={() => run("clearHistory")} />
                      <Text class="text-base font-semibold text-foreground">
                        {t("post_apply_command")}
                      </Text>
                      <Text class={muted}>{t("set_swh_after_apply_in")}</Text>
                      <Each of={state().commands}>
                        {(c, i) => (
                          <View class={row}>
                            <Text class="flex-1 text-sm text-foreground">
                              {new Date(c().add_time_ms).toLocaleString()} ·{" "}
                              {c().success ? t("success") : t("failed")} {c().stdout} {c().stderr}
                            </Text>
                            <Action
                              icon="trash"
                              label={t("delete")}
                              run={() => run("deleteCommand", { index: i() })}
                            />
                          </View>
                        )}
                      </Each>
                      <Action label={t("clear_command_history")} run={() => run("clearCommands")} />
                    </If>
                  </View>
                </Scroll>
              </If>
            </View>
          </If>
          <If when={details() && page() === "editor" && (!narrow() || !sidebar())}>
            <If when={!narrow()}>
              <View
                class="w-1 -mx-0.5 z-10 hover:bg-blue-500/50"
                style={{ cursor: "col-resize" }}
                onPressDown={() => (resizing = "right")}
              />
            </If>
            <Scroll
              class="border-y border-r border-border bg-background"
              style={{ width: narrow() ? windowSize().width - 8 : infoWidth() }}
            >
              <View class="gap-3 p-4">
                <Text class="text-base font-semibold text-foreground">{title()}</Text>
                <Text class={muted}>{infoItem() ? t(infoItem()!.type) : state().path}</Text>
                <If when={infoItem()?.type !== "folder" && infoItem()?.type !== "group"}>
                  <Text class={muted}>
                    {t("rules")} · {rules()}
                  </Text>
                </If>
                <If when={key() === "system"}>
                  <Text class={muted}>
                    {state().overwrite ? t("overwrite") : t("append")} ·{" "}
                    {rows().filter((n) => n.on).length} {t("active")}
                  </Text>
                  <Action icon="history" label={t("history")} run={() => panel("history")} />
                </If>
                <If when={trashed()}>
                  <Action icon="rotateccw" label={t("restore")} run={() => run("restore")} />
                  <Action icon="trash" label={t("delete_forever")} run={() => run("purge")} />
                </If>
                <If when={selected()}>
                  <View class={row}>
                    <Toggle
                      label={title()}
                      value={!!selected()?.on}
                      change={(on) => toggle(selected()!, on)}
                      disabled={busy() || state().pending}
                    />
                    <Text class={muted}>{selected()?.on ? t("enabled") : t("disabled")}</Text>
                  </View>
                  <Action icon="pencil" label={t("edit")} run={() => form(selected())} />
                  <If when={selected()?.type === "remote"}>
                    <Text class={muted}>{selected()?.domains?.join("\n") || selected()?.url}</Text>
                    <Text class={muted}>
                      {t("auto_refresh")} ·{" "}
                      {selected()?.refresh_interval
                        ? String(selected()?.refresh_interval) + " s"
                        : t("disabled")}
                    </Text>
                    <Text class={muted}>{selected()?.domain_refresh_status ?? ""}</Text>
                    <Text class={muted}>{selected()?.last_refresh ?? t("never_refreshed")}</Text>
                    <Action icon="sync" label={t("refresh")} run={() => run("refresh")} />
                  </If>
                  <If when={selected()?.type === "folder"}>
                    <Text class={muted}>
                      {t("choice_mode")} ·{" "}
                      {selected()?.folder_mode === 1
                        ? t("single")
                        : selected()?.folder_mode === 2
                          ? t("select")
                          : t("inherit")}
                    </Text>
                  </If>
                  <If when={selected()?.type === "group"}>
                    <Each of={selected()?.include}>
                      {(id) => (
                        <Action
                          icon="file"
                          label={rows().find((n) => n.id === id())?.title ?? id()}
                          run={() => {
                            if (rows().some((n) => n.id === id())) choose(id());
                          }}
                        />
                      )}
                    </Each>
                  </If>
                  <Action icon="upArrow" label={t("up")} run={() => run("up")} />
                  <Action icon="downArrow" label={t("down")} run={() => run("down")} />
                  <Action icon="copy" label={t("duplicate")} run={() => form(selected(), true)} />
                  <Action
                    icon="trash"
                    label={t("move_to_trash")}
                    run={() => trashRows(key(), [key()])}
                  />
                </If>
                <Action icon="copy" label={t("copy_alt")} run={() => copy(content())} />
                <Action icon="search" label={t("find")} run={() => searching.update((v) => !v)} />
                <Action
                  icon="list"
                  label={t("select")}
                  run={() => {
                    checked.set([]);
                    batch.update((v) => !v);
                    collapsed.set(false);
                  }}
                />
                <If when={rows().some((n) => n.type === "remote")}>
                  <Action icon="globe" label={t("refresh_all")} run={refreshAll} />
                </If>
              </View>
            </Scroll>
          </If>
        </View>
        <View class="h-7 bg-muted/50 flex-row items-center px-3 gap-2">
          <If when={!narrow() && !collapsed()}>
            <View style={{ width: listWidth() + 26 }} />
          </If>
          <Text style={{ numberOfLines: 1 }} class="flex-1 text-xs text-muted-foreground">
            {content().split("\n").length} {t("lines")} {content().length} {t("characters")}{" "}
            {draft() ? t("pending") : ""}
          </Text>
          <If when={!!draft()}>
            <Tool small icon="rotateccw" label={t("discard_draft")} run={discard} />
          </If>
          <If when={key() === "preview"}>
            <Action label={t("reapply")} run={() => run("apply")} />
          </If>
          <If when={!state().inSync && rows().some((n) => n.on)}>
            <Text class={muted}>{t("out_of_sync")}</Text>
          </If>
          <Tool
            small
            icon="search"
            label={t("find")}
            selected={searching()}
            run={() => searching.update((v) => !v)}
          />
          <Tool small icon="copy" label={t("copy_alt")} run={() => copy(content())} />
          <Tool small icon="sync" label={t("sync")} run={() => run("state")} />
        </View>
      </If>
      <If when={page() === "form"}>
        <Dialog
          animation="fade"
          accessibilityLabel={editing() ? t("edit_profile") : t("new_profile")}
          backdropClass="bg-black/25"
          class="absolute right-0 top-0 h-full bg-background shadow-xl"
          style={{ width: Math.min(540, windowSize().width) }}
          onOpenChange={() => panel("editor")}
        >
          <View class="flex-row items-center gap-2 border-b border-border px-5 py-4">
            <Glyph icon={editing() ? "pencil" : "plus"} />
            <Text class="flex-1 text-lg font-semibold text-foreground">
              {editing() ? t("edit_profile") : t("new_profile")}
            </Text>
            <Tool label={t("back")} icon="circlex" run={() => panel("editor")} />
          </View>
          <Scroll testID="profile-fields" class="flex-1">
            <View class="gap-4 p-5">
              <If when={!editing()}>
                <View class="flex-row flex-wrap gap-1">
                  <Each of={kinds}>
                    {(option) => (
                      <Action
                        icon={symbols[option()]}
                        label={t(option())}
                        selected={kind() === option()}
                        run={() => kind.set(option())}
                      />
                    )}
                  </Each>
                </View>
              </If>
              <Text class="text-sm font-medium text-foreground">{t("name")}</Text>
              <Input
                class={field}
                autoFocus
                placeholder={t("name")}
                value={name()}
                onChange={(e) => name.set(e.value)}
              />
              <If when={kind() === "remote"}>
                <View class={row}>
                  <Action
                    label={t("subscription_url")}
                    selected={!domain()}
                    run={() => domain.set(false)}
                  />
                  <Action label={t("dns_lookup")} selected={domain()} run={() => domain.set(true)} />
                </View>
                <If
                  when={domain()}
                  else={
                    <View class="gap-3">
                      <Input
                        class={field}
                        placeholder="https://example.org/hosts"
                        value={url()}
                        onChange={(e) => url.set(e.value)}
                      />
                      <Input
                        class={field + " h-20"}
                        multiline
                        placeholder={t("custom_ca_certificate_pem_optional")}
                        value={pem()}
                        onChange={(e) => pem.set(e.value)}
                      />
                      <View class={row}>
                        <Toggle
                          label={t("ignore_certificate_errors")}
                          value={insecure()}
                          change={(v) => insecure.set(v)}
                        />
                        <Text class="text-sm text-orange-600">
                          {t("ignore_certificate_errors_for_this")}
                        </Text>
                      </View>
                    </View>
                  }
                >
                  <Input
                    class={field + " h-36"}
                    multiline
                    placeholder={t("one_domain_or_url_per")}
                    value={domainList()}
                    onChange={(e) => domainList.set(e.value)}
                  />
                </If>
                <Text class={muted}>{t("refresh_interval_in_seconds_0")}</Text>
                <Input class={field} value={interval()} onChange={(e) => interval.set(e.value)} />
              </If>
              <If when={kind() === "folder"}>
                <View class={row}>
                  <Each of={[t("inherit"), t("single"), t("select")]}>
                    {(t, i) => (
                      <Action label={t()} selected={mode() === i()} run={() => mode.set(i())} />
                    )}
                  </Each>
                </View>
              </If>
              <If when={kind() === "group"}>
                <Text class={muted}>{t("group_members_merge_in_selection")}</Text>
                <Each of={rows().filter((r) => r.id !== editing() && r.type !== "folder")}>
                  {(r) => (
                    <View class={row}>
                      <Toggle
                        label={r().title}
                        value={members().includes(r().id)}
                        change={(on) =>
                          members.update((m) => (on ? [...m, r().id] : m.filter((x) => x !== r().id)))
                        }
                      />
                      <Text class="text-foreground">{r().title}</Text>
                    </View>
                  )}
                </Each>
              </If>
              <Text class={muted}>{t("parent_folder")}</Text>
              <View class="flex-row flex-wrap">
                <Action label={t("root")} selected={!parent()} run={() => parent.set("")} />
                <Each of={rows().filter((r) => r.type === "folder" && r.id !== editing())}>
                  {(r) => (
                    <Action
                      icon="folder"
                      label={r().title}
                      selected={parent() === r().id}
                      run={() => parent.set(r().id)}
                    />
                  )}
                </Each>
              </View>
            </View>
          </Scroll>

          <View class="flex-row flex-wrap items-center justify-between gap-2 p-4 border-t border-border">
            <If when={editing()}>
              <Action
                icon="trash"
                label={t("move_to_trash")}
                run={() => {
                  panel("editor");
                  trashRows(editing(), [editing()]);
                }}
              />
            </If>
            <View class={row}>
              <Action label={t("cancel")} run={() => panel("editor")} />
              <Action primary label={t("save_profile")} run={submit} />
            </View>
          </View>
          <MessageToast center={messages} />
        </Dialog>
      </If>
      <If when={confirm()}>
        <Dialog
          role="alertdialog"
          backdropClass="bg-black/30"
          animation="fade"
          class="rounded-xl border border-border bg-background p-5 gap-5 shadow-lg"
          style={{ width: Math.min(400, windowSize().width - 24) }}
          onOpenChange={() => confirm.set("")}
        >
          <Text class="text-foreground">{confirm()}</Text>
          <View class="flex-row justify-end gap-2">
            <Action label={t("cancel")} run={() => confirm.set("")} />
            <Action
              primary
              label={t("confirm_action")}
              run={() => {
                proceed();
                confirm.set("");
              }}
            />
          </View>
        </Dialog>
      </If>
      <If when={page() !== "form" && !confirm()}>
        <MessageToast center={messages} />
      </If>
      <MessageList center={messages} />
    </View>
  );
}
mount(App);
