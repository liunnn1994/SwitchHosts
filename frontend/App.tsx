import { t, setLocale } from "nsh/i18n";
import {
  type InputRef,
  locale,
  localeSettings,
  keymap,
  lifecycle,
  PanResponder,
  openUrl,
  platform,
  setColorScheme,
  windowSize,
  mount,
  signal,
  untracked,
  computed,
  effect,
  cleanup,
  Text,
  View,
  Image,
  Scroll,
  List,
  Clipboard,
  Storage,
} from "nsh";
import { createMessages, MessageToast, MessageList } from "./Messages";
import { createWorkspace } from "./workspace";
import { createWebSettings, type WebOperation } from "./webSettings";
import {
  createDraftStore,
  draftConflicts,
  parseDraft,
  sameDraft,
  acknowledgeDraft,
  type Draft,
} from "./drafts";
import { Choice, Glyph, Tool } from "./Controls";
import {
  Dialog,
  ContextMenu,
  MenuSeparator,
  Editor,
  Input,
  Switch,
  Select,
  Checkbox,
  type EditorRef,
  type ContextMenuProps,
} from "nsh/base";
import { checkForUpdate, downloadUpdate, installAndRestart } from "nsh/updater";
import {
  Window,
  displays,
  Tray,
  Application,
  currentWindow,
  isAvailable,
  FileDialog,
} from "nsh/desktop";
import fs from "fs/promises";

import { icons } from "./icons";
import {
  ServiceError,
  serviceError,
  draftStorageKey,
  domainKey,
  dnsErrorMessage,
  MAX_DOMAINS,
  parseDomains,
  domainNames,
  refreshBlock,
  dependents,
  leaves,
  selectImports,
  searchIndex,
  draftMatch,
  replaceAt,
  lineEdits,
  kinds,
  flatten,
  afterTrash,
  groupText,
  highlights,
  commentLinks,
  request as serviceRequest,
  post,
  type Item,
  type Row,
  type Snapshot,
  type Kind,
} from "./hosts";

const languages = {
  ar: "العربية",
  de: "Deutsch",
  en: "English",
  es: "Español",
  fr: "Français",
  it: "Italiano",
  ja: "日本語",
  ko: "한국어",
  nl: "Nederlands",
  pl: "Polski",
  pt: "Português",
  ru: "Русский",
  th: "ไทย",
  tr: "Türkçe",
  vi: "Tiếng Việt",
  "zh-Hant": "繁體中文",
  zh: "简体中文",
};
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
const wrap = "flex-row flex-wrap items-center gap-2";
const section = "gap-3 rounded-xl border border-border p-4";
const heading = "text-base font-semibold text-foreground";
const treeIndent = (depth: number) => Math.min(64, depth * 16);
const muted = "text-xs text-muted-foreground";
function Action(p: {
  label: string;
  icon?: Icon;
  run: () => void;
  disabled?: boolean;
  primary?: boolean;
  compact?: boolean;
  menu?: boolean;
  selected?: boolean;
}) {
  return (
    <View
      role="button"
      focusable
      accessibilityLabel={p.label}
      accessibilityState={{ pressed: p.selected }}
      disabled={p.disabled}
      onPress={() => {
        if (!p.disabled) p.run();
      }}
      class={
        "max-w-full flex-row items-center gap-2 rounded-md border disabled:opacity-50 focus-visible:border-blue-500 " +
        (p.menu ? "" : "justify-center ") +
        (p.compact ? "px-2 py-1 " : "px-3 py-2 ") +
        (p.primary
          ? "border-blue-600 bg-blue-600 hover:bg-blue-700 active:bg-blue-800"
          : p.selected
            ? "border-blue-500/40 bg-blue-500/15 hover:bg-blue-500/20 active:bg-blue-500/25"
            : p.menu
              ? "border-transparent hover:bg-muted active:bg-blue-500/10"
              : "border-border bg-background hover:bg-muted active:bg-blue-500/10")
      }
    >
      <If when={p.icon}>
        <Glyph
          icon={p.icon!}
          inverse={p.primary}
          danger={p.icon === "trash"}
          active={p.selected}
          small
        />
      </If>
      <Text
        class={
          (p.compact ? "text-xs " : "text-sm ") +
          "shrink " +
          (p.primary
            ? "font-medium text-white"
            : p.icon === "trash"
              ? "text-rose-700 dark:text-rose-400"
              : p.selected
                ? "font-medium text-blue-700 dark:text-blue-300"
                : "text-foreground")
        }
      >
        {p.label}
      </Text>
    </View>
  );
}
function Toggle(p: {
  checkbox?: boolean;
  partial?: boolean;
  label: string;
  value: boolean;
  change: (on: boolean) => void;
  disabled?: boolean;
}) {
  if (p.checkbox)
    return (
      <Checkbox
        accessibilityLabel={p.label}
        checked={p.value}
        indeterminate={p.partial}
        disabled={p.disabled}
        hitSlop={4}
        indicatorClass="size-4 rounded border border-slate-400 checked:border-blue-600 checked:bg-blue-600 indeterminate:bg-blue-600 items-center justify-center"
        indicator={
          p.partial ? (
            <View class="w-2 h-0.5 bg-white" />
          ) : p.value ? (
            <Text class="text-xs font-bold text-white">✓</Text>
          ) : null
        }
        onChange={(e) => p.change(e.checked)}
      />
    );
  return (
    <Switch
      class="disabled:opacity-50"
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
type EditorTarget =
  | string
  | { view: "system" | "preview" }
  | { view: "history"; date: string; text: string };

// A manual sync shows the server value first. Only the user's edits can be restored.
function setting<T>(initial: T) {
  const value = signal(initial),
    pending = signal<T>();
  let saved = initial,
    edited = false;
  function set(next: T) {
    edited = true;
    pending.set(undefined);
    value.set(next);
  }
  function load(next: T, review = false) {
    const edit = value() === saved ? pending() : value();
    pending.set(review && edit !== next ? edit : undefined);
    saved = next;
    edited = false;
    value.set(next);
  }
  function committed(submitted: unknown, next: T) {
    // Reopening the panel while saving can reload the previous server value.
    if (!edited || value() === submitted) return load(next);
    saved = next;
    pending.set(undefined);
  }
  function restore() {
    const edit = pending();
    if (edit !== undefined) set(edit);
  }
  return { value, set, load, committed, pending, restore };
}
const systemView = { view: "system" } as const;

function App() {
  const browser = platform.os === "web";
  const command = signal(""),
    dataDir = signal(""),
    fixedDir = signal(true),
    sandbox = signal(true),
    release = signal<{ tag: string; url: string; canInstall?: boolean } | null>(null);
  async function checkUpdate(manual = false) {
    const native = await checkForUpdate();
    const result = native
      ? { tag: native.version, url: native.url, canInstall: native.canInstall }
      : await request("", { action: "checkUpdate" });
    release.set(result);
    if (result) messages.notify(t("update_available"), result.tag);
    else if (manual) messages.notify(t("no_update"));
  }
  function getUpdate() {
    const update = release();
    if (!update) return;
    if (!update.canInstall) {
      openUrl(update.url).catch(fail);
      return;
    }
    proceed = () =>
      guard(async () => {
        await downloadUpdate();
        await installAndRestart();
      });
    confirm.set(t("install") + " " + update.tag + "?");
  }
  let localLoaded = false,
    localLoading = false;
  async function localSettings() {
    if (browser || localLoaded || localLoading) return;
    localLoading = true;
    try {
      const v = await request("", { action: "localSettings" });
      localLoaded = true;
      dataDir.set(v.path);
      command.set(v.command);
      fixedDir.set(v.fixed);
      sandbox.set(v.sandbox);
      if (v.recovery) {
        panel("settings");
        fail(t("recovery_dir") + " · " + serviceError(v.recovery).message);
      }
    } finally {
      localLoading = false;
    }
  }
  function directory(action: "legacy" | "copy" | "open") {
    guard(async () => {
      const revision = backupRevision;
      const visit = navigationVersion;
      const path = await FileDialog.openFolder();
      if (!path) return;
      if (action === "legacy") {
        if (visit !== navigationVersion) return;
        const data = await request("", { action: "legacyBackup", path }, visit);
        if (acceptBackup(revision, JSON.stringify(data), path)) await loadPreview();
        return;
      }
      confirmDirectory(path, action === "copy");
    });
  }
  function confirmDirectory(path: string, copy: boolean, notice = "") {
    proceed = () =>
      guard(async () => {
        let data: Snapshot;
        try {
          // Keep the current directory on disk until its legacy history claim survives restart.
          await protectDrafts();
          await workspace.persistHistoryOwner();
          data = await request("", {
            action: "switchDirectory",
            path,
            copy,
            rev: state().rev,
          });
        } catch (e) {
          if (copy && e instanceof ServiceError && e.code === "copy_switch_failed") {
            confirmDirectory(path, false, e.message + "\n");
            return;
          }
          throw e;
        }
        dataDir.set(path);
        await workspace.activate(data);
        await open(systemView);
        await cleanDrafts(data);
        await webSettings("read");
      });
    confirm.set(notice + (copy ? t("copy_data") : t("open_data")) + " · " + path + "?");
  }
  const loginPassword = signal("");
  const {
    webScope,
    webPort,
    webCode,
    webUrls,
    webHosts,
    webAllow,
    customPassword,
    resetPassword,
    passwords,
    clearWebSettings,
    update: updateWeb,
  } = createWebSettings(
    () => state().draftScope,
    (params) => request("", params),
  );
  async function webSettings(operation: WebOperation) {
    await updateWeb(operation);
    if (operation !== "read")
      messages.notify(
        t("saved"),
        t("web_control") +
          (operation === "save"
            ? ""
            : " · " + (operation === "start" ? t("enabled") : t("disabled"))),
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
    draftScope: "",
    preview: "",
    trash: [],
    history: [],
    multi_chose_folder_switch_all: false,
    single: false,
    dedup: false,
    overwrite: false,
  });
  let sessionVersion = 0;
  function editBase({ rev, draftScope } = state()) {
    return { rev, draftScope };
  }
  function isCurrent(base: Pick<Snapshot, "rev" | "draftScope">) {
    return base.rev === state().rev && base.draftScope === state().draftScope;
  }
  let profileBase = editBase(),
    networkBase = editBase(),
    limitBase = editBase();
  const showRecovery = signal(false);
  const pendingWrite = computed(() => state().pending);
  effect(() => showRecovery.set(pendingWrite()));
  const listSize = signal(268),
    infoSize = signal(232);
  const listWidth = computed(() => Math.min(listSize(), windowSize().width * 0.4));
  const infoWidth = computed(() => Math.min(infoSize(), windowSize().width * 0.31));
  const resultSize = signal(200);
  const maxResultWidth = () =>
    Math.max(120, Math.floor((windowSize().width - (collapsed() ? 0 : listWidth()) - 100) * 0.6));
  const resultWidth = () => Math.min(maxResultWidth(), resultSize());
  let resizing: "left" | "right" | null = null;
  let resultOrigin = 0;
  const resizeResult = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      resultOrigin = resultWidth();
    },
    onPanResponderMove: (_, g) =>
      resultSize.set(Math.round(Math.max(120, Math.min(maxResultWidth(), resultOrigin + g.dx)))),
    onPanResponderRelease: saveWidths,
    onPanResponderTerminate: saveWidths,
  });
  function finishResize() {
    if (!resizing) return;
    resizing = null;
    saveWidths();
  }
  function savePreference(key: string, value: string) {
    Storage.setItem(key, value).catch(localFailure());
  }
  function saveWidths() {
    savePreference("paneWidths", JSON.stringify([listSize(), infoSize(), resultSize()]));
  }
  Storage.getItem("paneWidths")
    .then((v) => {
      if (!v) return;
      const [left, right, result] = JSON.parse(v);
      if (Number.isFinite(result) && result >= 120) resultSize.set(result);
      if (Number.isFinite(left) && left >= 200) listSize.set(left);
      if (Number.isFinite(right) && right >= 200) infoSize.set(right);
    })
    .catch(localFailure());
  const hovered = signal(""),
    collapsed = signal(false),
    details = signal(false),
    filtering = signal(false),
    dropping = signal(""),
    anchor = signal(""),
    batch = signal(false),
    checked = signal<string[]>([]),
    login = signal(false);
  const desktopPrefs = {
    stay: signal(true),
    mini: signal(true),
    hidden: signal(false),
    autoUpdate: signal(true),
    lightweight: signal(false),
    hideDock: signal(false),
    systemFrame: signal(true),
    trayTitle: signal(false),
  };
  const { stay, mini, lightweight, systemFrame, trayTitle } = desktopPrefs;
  const desktopKeys = (Object.keys(desktopPrefs) as (keyof typeof desktopPrefs)[]).filter((key) =>
    key === "trayTitle"
      ? platform.os !== "windows"
      : key === "hideDock"
        ? platform.os === "macos"
        : key === "systemFrame"
          ? platform.os === "linux"
          : true,
  );
  const prefLabel = (key: keyof typeof desktopPrefs) =>
    t(key === "stay" ? "keep_in_tray_on_close" : key === "trayTitle" ? "show_tray_title" : key);
  async function setDesktopPref(key: keyof typeof desktopPrefs, on: boolean, initial = false) {
    if (key === "hideDock") await request("", { action: "setDockHidden", hidden: on });
    desktopPrefs[key].set(on);
    if (!initial) savePreference(key, String(on));
    else if (key === "hidden" && on) mainWindow?.hide();
    else if (key === "autoUpdate" && on) checkUpdate().catch(() => {});
  }
  const pendingSearch = signal<number>();
  const globalQuery = signal(""),
    globalRegex = signal(false),
    caseSensitive = signal(true),
    globalReplace = signal("");
  function searchOptions(regex: boolean, matchCase: boolean) {
    globalRegex.set(regex);
    caseSensitive.set(matchCase);
    savePreference("searchOptions", JSON.stringify({ regex, caseSensitive: matchCase }));
  }
  Storage.getItem("searchOptions")
    .then((raw) => {
      if (!raw) return;
      const options = JSON.parse(raw);
      globalRegex.set(options.regex === true);
      caseSensitive.set(options.caseSensitive !== false);
    })
    .catch(localFailure());
  const workspace = createWorkspace<Snapshot>((data) => {
    if (data.draftScope !== state().draftScope) {
      clearWebSettings();
      clearBackup();
      if (page() === "form" || page() === "import") page.set("editor");
      if (page() === "settings") loadNetwork(data);
      if (page() === "history") loadLimit(data);
      resetViewer();
      drafts.set(new Map());
      records.failed.clear();
      damaged.set("");
      blocked.set(null);
    }
    state.set(data);
  });
  const cancelled = Error("cancelled");
  // Local reads and queued writes can outlive both the login and the directory.
  function localTask() {
    const version = sessionVersion,
      scope = state().draftScope;
    return () => {
      if (version !== sessionVersion || scope !== state().draftScope) throw cancelled;
    };
  }
  function localFailure() {
    const version = sessionVersion,
      scope = untracked(() => state().draftScope);
    return (e: unknown) => {
      if (version === sessionVersion && scope === state().draftScope) fail(e);
    };
  }
  async function request(
    token: string,
    params: { action: string; [key: string]: unknown },
    visit?: number,
  ) {
    if (!workspace.canRequest(params.action)) throw Error(t("migration_failed"));
    const version = sessionVersion;
    if (browser && !token) throw cancelled;
    try {
      return await serviceRequest(token, params);
    } finally {
      if (version !== sessionVersion || (visit !== undefined && visit !== navigationVersion))
        throw cancelled;
    }
  }
  const { ready: historyScope, queries: findHistory, replacements: replaceHistory } = workspace;
  effect(() => {
    if (!historyScope()) {
      globalQuery.set("");
      globalReplace.set("");
    }
  });
  const language = signal("");
  const openMenus = new Set<symbol>();
  function trackMenu() {
    const id = Symbol();
    cleanup(() => {
      openMenus.delete(id);
    });
    return ({ open }: { open: boolean }) => {
      if (open) openMenus.add(id);
      else openMenus.delete(id);
    };
  }
  function ProfileMenu(p: Pick<ContextMenuProps, "trigger" | "children" | "class">) {
    const onOpenChange = trackMenu();
    return (
      <ContextMenu
        class={p.class}
        trigger={p.trigger}
        popupClass={popup}
        onOpenChange={onOpenChange}
      >
        {p.children}
      </ContextMenu>
    );
  }
  function LanguageOptions() {
    const onOpenChange = trackMenu();
    const current = computed(() => {
      for (const tag of [language(), ...localeSettings().languages, locale()]) {
        const parts = tag.split("-");
        while (parts.length) {
          const code = parts.join("-");
          if (Object.hasOwn(languages, code)) return code as keyof typeof languages;
          parts.pop();
        }
      }
      return "en";
    });
    return (
      <Select
        onOpenChange={onOpenChange}
        accessibilityLabel={t("language")}
        items={Object.entries(languages).map(([value, title]) => ({ value, title }))}
        value={current()}
        onChange={(e) => {
          if (e.value) changeLanguage(e.value);
        }}
        popupClass="bg-background rounded-lg border border-border shadow-lg p-1"
        listStyle={{ maxHeight: 280 }}
        itemClass="text-sm text-foreground px-3 py-2 rounded-md hover:bg-muted selected:bg-blue-500/15"
        trigger={
          <View class="flex-row items-center gap-2 border border-border rounded-md px-3 py-2 hover:bg-muted">
            <Glyph icon="globe" small />
            <Text class="text-sm text-foreground">{languages[current()]}</Text>
            <Glyph icon="down" small />
          </View>
        }
      />
    );
  }
  function changeLanguage(v: string) {
    language.set(v);
    setLocale(v);
    savePreference("language", v);
  }
  Storage.getItem("language")
    .then((v) => {
      if (v) {
        language.set(v);
        setLocale(v);
      }
    })
    .catch(localFailure());
  const theme = signal<"system" | "light" | "dark">("system");
  Storage.getItem("theme")
    .then((t) => {
      if (t === "dark" || t === "light") {
        theme.set(t);
        setColorScheme(t);
      }
    })
    .catch(localFailure());
  const domain = signal(false),
    domainList = signal(""),
    parsedDomains = computed(() => parseDomains(domainList())),
    validateDomains = signal(false),
    pem = signal(""),
    insecure = signal(false);
  const proxy = setting(""),
    provider = setting("alidns"),
    custom = setting(""),
    startup = setting(false),
    backupName = signal(""),
    backupUrl = signal(""),
    limit = setting("50");
  const networkFields = [proxy, provider, custom, startup];
  const narrow = computed(() => windowSize().width < 760),
    sidebar = signal(true);
  const rows = computed(() => flatten(state().root));
  const closed = signal<string[]>([]),
    filter = signal(""),
    editorTarget = signal<EditorTarget>(systemView),
    key = computed(() => {
      const target = editorTarget();
      return typeof target === "string" ? target : "";
    }),
    specialView = computed(() => {
      const target = editorTarget();
      return typeof target === "string" ? undefined : target.view;
    }),
    page = signal("editor");
  const settingsActive = () => page() === "settings" || page() === "import";
  const openingSearch = () => pendingSearch() !== undefined;
  const globalSearchVisible = () => openingSearch() || page() === "find";
  const panelPage = () => openingSearch() || (page() !== "editor" && page() !== "form");
  const detailsVisible = computed(
    () => details() && page() === "editor" && !openingSearch() && (!narrow() || !sidebar()),
  );
  const railHeight = signal(0);
  const listVisible = computed(() => (narrow() ? sidebar() : !collapsed()));
  const contentVisible = computed(() => !narrow() || (!sidebar() && !detailsVisible()));
  const editorVisible = () => page() === "editor" && !openingSearch() && contentVisible();
  const previewVisible = computed(() => editorVisible() && specialView() === "preview");
  const visible = computed(() =>
    filter()
      ? rows().filter((n) =>
          (n.title + " " + (state().entries[n.id] ?? ""))
            .toLowerCase()
            .includes(filter().toLowerCase()),
        )
      : flatten(state().root, closed()),
  );
  type SearchIndex =
    ReturnType<typeof searchIndex> extends Generator<unknown, infer R, unknown> ? R : never;
  let revealHit: ((i: number) => void) | undefined;
  const activeHit = signal(0);
  const searchKey = () =>
    JSON.stringify([historyScope(), globalQuery(), globalRegex(), caseSensitive()]);
  let advance: { id: string; index: number; query: string } | undefined;
  function navigateHit(i: number) {
    const count = results()?.hits.length;
    if (!count) return;
    const target = Math.max(0, Math.min(i, count - 1));
    activeHit.set(target);
    requestAnimationFrame(() => {
      if ((results()?.hits.length ?? 0) > target) revealHit?.(target);
    });
  }
  const results = signal<SearchIndex | null>(null),
    searchError = signal("");
  effect(() => {
    results.set(null);
    searchError.set("");
    if (page() !== "find" || !globalQuery() || advance?.query !== searchKey()) advance = undefined;
    if (page() !== "find" || !globalQuery()) return;
    const pattern = globalRegex()
      ? globalQuery()
      : globalQuery().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const flags = caseSensitive() ? "gu" : "giu";
    const items = rows(),
      entries = state().entries;
    let scan: ReturnType<typeof searchIndex> | undefined;
    function step() {
      try {
        scan ??= searchIndex(items, entries, new RegExp(pattern, flags));
        const until = Date.now() + 8;
        do {
          const next = scan.next();
          if (next.done) {
            results.set(next.value);
            navigateHit(advance ? next.value.nextAfter(advance.id, advance.index) : 0);
            advance = undefined;
            remember();
            return;
          }
        } while (Date.now() < until);
        timer = setTimeout(step, 0);
      } catch (e) {
        searchError.set(String(e));
      }
    }
    let timer = setTimeout(step, 150);
    cleanup(() => clearTimeout(timer));
  });
  function remember() {
    const value = globalQuery();
    if (!value) return;
    if (globalRegex()) {
      try {
        new RegExp(value, "u");
      } catch {
        return;
      }
    }
    const option = {
      value,
      regex: globalRegex(),
      caseSensitive: caseSensitive(),
    };
    workspace.remember(option).catch(localFailure());
  }
  function replaceAll(id?: string, index?: number, length?: number) {
    const search = results();
    if (!search) return;
    const value = globalReplace(),
      query = searchKey();
    const entries: Record<string, string> = Object.create(null);
    for (const hit of search.profiles) {
      if (hit.type !== "local" || (id && id !== hit.id)) continue;
      if (drafts().get(hit.id)) return fail(t("apply_or_discard_the_draft") + hit.title);
      entries[hit.id] = replaceAt(state().entries[hit.id], search.re, value, index);
    }
    if (!Object.keys(entries).length) return fail(t("no_matching_local_profiles"));
    remember();
    run("replace", { entries }, () => {
      if (id && index !== undefined && page() === "find" && query === searchKey())
        advance = {
          id,
          query,
          index: index + value.length + (length === 0 ? 1 : 0),
        };
      workspace.remember(value).catch(localFailure());
    });
  }
  const trashView = signal(false);
  let navigationVersion = 0;
  function toggleSidebar() {
    if (!narrow()) return collapsed.update((v) => !v);
    cancelPendingSearch();
    navigationVersion++;
    sidebar.update((v) => !v);
  }
  const trashed = computed(() => state().trash.find((n) => n.id === key()));
  const selected = computed(() => rows().find((n) => n.id === key()));
  function isolatedPaths(list: Row[]) {
    const path: string[] = [],
      names: string[] = [];
    for (const n of list) {
      path.length = n.depth;
      path.push(n.title);
      if (n.type === "remote" && n.ca_removed) names.push(path.join(" / "));
    }
    return names;
  }
  const isolatedLive = computed(() => isolatedPaths(rows()));
  const isolatedTrash = computed(() => isolatedPaths(flatten(state().trash)));
  const isolatedCount = () => isolatedLive().length + isolatedTrash().length;
  const canRefresh = (n?: Item) => n?.type === "remote" && !refreshBlock(n, browser);
  const refreshableIds = computed(
    () =>
      new Set(
        rows()
          .filter(canRefresh)
          .map((n) => n.id),
      ),
  );
  const autoRefreshLabel = computed(() => {
    const item = selected();
    if (item && refreshBlock(item, !!state().standaloneWeb)) return t("disabled");
    if (item?.auto === false) return t("waiting_first_refresh");
    return item?.auto && item.refresh_interval
      ? String(item.refresh_interval) + " s"
      : t("disabled");
  });
  const drafts = signal(new Map<string, Draft>()),
    draft = computed(() => (selected()?.type === "local" ? drafts().get(key()) : undefined));
  const name = signal(""),
    kind = signal<Kind>("local"),
    parent = signal(""),
    url = signal(""),
    interval = signal("0"),
    mode = signal(0),
    members = signal<string[]>([]),
    editing = signal(""),
    initial = signal("");
  const blockedMembers = computed(() => dependents(rows(), [editing()]));
  const searching = signal(false),
    query = signal(""),
    replacement = signal(""),
    matches = signal(""),
    editorCase = signal(false),
    regex = signal(false);
  const preview = signal<{
    backup: unknown;
    draftScope: string;
    root: Item[];
    entries: Record<string, string>;
    rev: number;
    missing?: [string, string][];
  } | null>(null);
  const skipMissing = signal(false);
  const missingMembers = computed(() => preview()?.missing ?? []);
  const needsApproval = computed(() => missingMembers().length > 0 && !skipMissing());
  const selectedImports = signal<string[]>([]),
    newFolder = signal(""),
    destination = signal(""),
    replacing = signal(false),
    previewKey = signal("");
  const importIds = computed(() => new Set(selectedImports()));
  const incoming = computed(() => flatten(preview()?.root ?? []));
  const missingLabels = computed(() => {
    if (!missingMembers().length) return [];
    const titles = new Map(incoming().map((item) => [item.id, item.title]));
    return missingMembers().map(([group, member]) =>
      [titles.get(group), group + " → " + member].filter(Boolean).join(" · "),
    );
  });
  const currentTitles = computed(() => new Set(rows().map((r) => r.title)));
  const currentTexts = computed(
    () =>
      new Set(
        rows()
          .filter((r) => r.type === "local" || r.type === "remote")
          .map((r) => state().entries[r.id]),
      ),
  );
  function sameContent(id: string) {
    const text = preview()?.entries[id];
    return typeof text === "string" && currentTexts().has(text);
  }
  const backup = signal(""),
    confirm = signal(""),
    historySelection = signal<number[]>([]);
  // Indices are valid only for the history array that was displayed when selected.
  effect(() => {
    state().history;
    historySelection.set([]);
  });
  effect(() => {
    const target = editorTarget();
    if (typeof target === "string" || target.view !== "history") return;
    if (!state().history.some((h) => h.date === target.date && h.text === target.text))
      editorTarget.set(systemView);
  });
  const workspaceLoaded = signal(false);
  Storage.getItem("workspace")
    .then((v) => {
      if (v) {
        const saved = JSON.parse(v);
        closed.set(saved.closed ?? []);
        collapsed.set(!!saved.collapsed);
        details.set(!!saved.details);
      }
      workspaceLoaded.set(true);
    })
    .catch(localFailure());
  effect(() => {
    if (workspaceLoaded())
      savePreference(
        "workspace",
        JSON.stringify({
          closed: closed(),
          collapsed: collapsed(),
          details: details(),
        }),
      );
  });
  let editor: EditorRef | undefined;
  let focusedEditor: EditorRef | undefined;
  const canComment = () =>
    !!editor &&
    editor === focusedEditor &&
    editorVisible() &&
    editable() &&
    !overlayOpen() &&
    connected();
  const content = computed(() => {
    if (specialView() === "system") return state().system;
    if (specialView() === "preview") return state().preview;
    const target = editorTarget();
    if (typeof target !== "string" && target.view === "history") return target.text;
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
  const loadedDraft = signal("");
  const leaving = signal(false);
  const editable = computed(
    () => !leaving() && selected()?.type === "local" && loadedDraft() === draftKey(),
  );
  const title = computed(
    () =>
      selected()?.title ??
      trashed()?.title ??
      (specialView() === "preview"
        ? t("merged_preview")
        : specialView() === "history"
          ? t("snapshot")
          : t("system_hosts")),
  );
  function fail(e: unknown) {
    if (e === cancelled) return;
    if (!connected()) startupFailed.set(true);
    messages.notify(t("failed"), e instanceof Error ? e.message : String(e), true);
  }
  let workingTimer: ReturnType<typeof setTimeout> | undefined;
  function releaseBusy() {
    clearTimeout(workingTimer);
    leaving.set(false);
    messages.working.set(false);
    busy.set(false);
  }
  async function guard(fn: () => Promise<void>, revealFailure = false) {
    if (busy()) return;
    const version = sessionVersion;
    busy.set(true);
    workingTimer = setTimeout(() => {
      messages.dismiss();
      messages.working.set(true);
    }, 400);
    let resumeSearch = false;
    try {
      await fn();
      resumeSearch = pendingSearch() === navigationVersion && page() === "editor";
    } catch (e) {
      if (version !== sessionVersion || e === cancelled) return;
      deferredBlur = "";
      if (revealFailure && mainWindow && !mainWindow.state()?.focused) {
        mainWindow.show();
        mainWindow.focus();
      }
      fail(e);
    } finally {
      if (version === sessionVersion) {
        releaseBusy();
        if (resumeSearch && draft()) run("save");
        // A failed save or an overwrite prompt leaves the search on the last saved data.
        if (openingSearch() && !busy()) {
          cancelBlurSave();
          if (pendingSearch() === navigationVersion && page() === "editor") page.set("find");
          pendingSearch.set(undefined);
        } else if (deferredBlur && deferredBlur === draftKey()) scheduleSave();
        else deferredBlur = "";
      }
    }
  }

  const records = createDraftStore();
  const damaged = signal("");
  let damagedRaw: string | null = null;
  const blocked = signal<{ id: string; scope: string; reason: string } | null>(null);
  const problem = computed(() => {
    const issue = blocked();
    return issue && issue.scope === state().draftScope && rows().some((n) => n.id === issue.id)
      ? issue
      : null;
  });
  function draftError(id: string, reason: string) {
    blocked.set({ id, scope: state().draftScope, reason });
    return Error(reason + " · " + rows().find((n) => n.id === id)?.title);
  }
  const legacyDrafts = signal<string[]>([]);
  async function copyDraft(k: string, current?: Draft) {
    const check = localTask();
    const text = await records.copyText(k, current);
    check();
    if (text !== undefined) await writeClipboard(text);
  }
  async function recoverDraft(k: string) {
    const check = localTask();
    const { draftScope, path } = state();
    if (!draftScope || workspace.ready() !== draftScope) throw Error(t("migration_failed"));
    const raw = await records.get(k);
    check();
    if (raw == null) return;
    let old: Draft;
    try {
      old = JSON.parse(raw);
    } catch {
      throw Error(t("draft_conflict"));
    }
    if (!old) throw Error(t("draft_conflict"));
    const id = old.id;
    if (
      typeof id !== "string" ||
      typeof old.text !== "string" ||
      typeof old.base !== "string" ||
      k !== "draft:" + path + ":" + id ||
      !rows().some((n) => n.id === id && n.type === "local") ||
      old.base !== state().entries[id]
    )
      throw Error(t("draft_conflict"));
    await records.update(draftStorageKey(draftScope, id), (raw) => {
      check();
      if (drafts().get(id) || raw !== null) throw Error(t("apply_or_discard_the_draft") + id);
      return JSON.stringify({ id, text: old.text, base: old.base });
    });
    check();
    await open(id);
  }
  const draftKey = (id = key()) => draftStorageKey(state().draftScope, id);
  function forget(id: string) {
    records.failed.delete(draftKey(id));
    if (damaged() === draftKey(id)) damaged.set("");
    if (problem()?.id === id) blocked.set(null);
    drafts.update((all) => {
      const copy = new Map(all);
      copy.delete(id);
      return copy;
    });
  }
  async function discard(id = key(), expected = drafts().get(id)) {
    const check = localTask();
    const scope = draftKey(id),
      current = drafts().get(id),
      broken = damaged() === scope ? damagedRaw : null;
    const replaced = await records.discard(scope, id, expected, broken, check);
    check();
    if (scope !== draftKey(id) || current !== drafts().get(id)) return;
    forget(id);
    if (replaced && key() === id) await loadDraft();
  }
  async function persistDraft(d: Draft, previous = drafts().get(d.id)) {
    const check = localTask();
    const scope = draftKey(d.id);
    drafts.update((all) => new Map(all).set(d.id, d));
    const next = await records.save(scope, d, previous, () => {
      check();
      return draftError(d.id, t("draft_conflict"));
    });
    check();
    if (scope !== draftKey(d.id) || drafts().get(d.id) !== d) return;
    if (next.text === next.base && next.pending === undefined) forget(d.id);
    else if (next !== d) drafts.update((all) => new Map(all).set(d.id, next));
  }
  let blurTimer: ReturnType<typeof setTimeout> | undefined,
    deferredBlur = "";
  let blurVersion = 0;
  function cancelBlurSave() {
    blurVersion++;
    if (blurTimer !== undefined) clearTimeout(blurTimer);
    blurTimer = undefined;
    deferredBlur = "";
  }
  const folderSelected = () => selected()?.type === "folder";
  const findVisible = () => editorVisible() && !folderSelected() && searching();
  let findInput: InputRef | undefined,
    filterInput: InputRef | undefined,
    globalInput: InputRef | undefined;
  type SearchOrigin = "editor" | "filter" | "find";
  let localOrigin: SearchOrigin = "editor";
  let globalOrigin: SearchOrigin | undefined;
  let focusFilter = false,
    focusFind = false,
    focusGlobal = false,
    focusEditor = false;

  // A toolbar click blurs the input before the button's press handler runs.
  const fromFilter = () => activeArea === "filter" && filtering() && listVisible() && !trashView();

  function restoreFilter() {
    if (!filtering() || trashView()) return;
    activeArea = "filter";
    if (listVisible()) filterInput?.focus();
    else {
      focusFilter = true;
      if (narrow()) sidebar.set(true);
      else collapsed.set(false);
    }
  }
  function cancelPendingSearch() {
    if (!openingSearch()) return;
    pendingSearch.set(undefined);
    navigationVersion++;
  }
  function closeGlobalSearch() {
    const origin = globalOrigin;
    globalOrigin = undefined;
    const pending = openingSearch();
    focusFind = origin === "find" && searching();
    focusEditor = !pending && origin === "editor";
    if (pending) cancelPendingSearch();
    else panel("editor");
    if (origin === "filter") return restoreFilter();
    if (!pending || origin !== "editor" || !editorVisible()) return;
    editor?.focus();
    const visit = navigationVersion;
    // The web editor can only take focus once its hidden style has been removed.
    requestAnimationFrame(() => {
      if (
        visit === navigationVersion &&
        editorVisible() &&
        !findVisible() &&
        !overlayOpen() &&
        activeArea === "content" &&
        !focusedEditor
      )
        editor?.focus();
    });
  }
  function beginGlobalSearch() {
    if (openingSearch() && contentVisible()) {
      globalInput?.focus();
      return;
    }
    activeArea = "content";
    focusGlobal = true;
    sidebar.set(false);
    pendingSearch.set(++navigationVersion);
  }
  function setEditorFind(show = !findVisible()) {
    if (folderSelected()) return;
    if (!show) {
      searching.set(false);
      if (localOrigin === "filter") restoreFilter();
      else if (editorVisible()) editor?.focus();
      return;
    }
    navigationVersion++;
    if (fromFilter()) localOrigin = "filter";
    else if (openingSearch() && globalOrigin === "filter") localOrigin = "filter";
    else if (!searching() || focusedEditor) localOrigin = "editor";
    focusFind = !findVisible();
    pendingSearch.set(undefined);
    if (narrow()) {
      sidebar.set(false);
      details.set(false);
    }
    activeArea = "content";
    searching.set(true);
    if (!focusFind) findInput?.focus();
  }
  const hasMatches = () => !!query() && Number(matches()) > 0;
  const mainWindow = isAvailable ? currentWindow() : null;
  const renderWorkspace = computed(() => {
    if (!connected()) return false;
    if (!lightweight() || !stay()) return true;
    const win = mainWindow?.state();
    return !win || win.visible || win.minimized;
  });
  let switching = false,
    switchBlur = false;
  function canAutoSave() {
    const win = mainWindow?.state();
    return (
      lifecycle() === "active" && (!mainWindow || (win?.visible && win.focused && !win.minimized))
    );
  }
  function suspendAutoSave() {
    switching = switchBlur = false;
    cancelBlurSave();
  }
  effect(() => {
    if (!canAutoSave()) suspendAutoSave();
  });
  if (browser && typeof window !== "undefined") {
    // NSH runs the app in a hidden frame. The containing page owns focus.
    const pageWindow = window.frameElement?.ownerDocument.defaultView ?? window;
    const visibility = () => {
      if (pageWindow.document.hidden) suspendAutoSave();
    };
    pageWindow.addEventListener("blur", suspendAutoSave);
    pageWindow.addEventListener("pagehide", suspendAutoSave);
    pageWindow.document.addEventListener("visibilitychange", visibility);
    cleanup(() => {
      pageWindow.removeEventListener("blur", suspendAutoSave);
      pageWindow.removeEventListener("pagehide", suspendAutoSave);
      pageWindow.document.removeEventListener("visibilitychange", visibility);
    });
  }
  cleanup(cancelBlurSave);
  function scheduleSave() {
    cancelBlurSave();
    const current = draft();
    if (!current || !canAutoSave() || confirm() || problem()) return;
    if (switching) {
      switchBlur = true;
      return;
    }
    if (busy()) {
      deferredBlur = draftKey();
      return;
    }
    const version = blurVersion;
    const valid = () =>
      version === blurVersion &&
      !switching &&
      connected() &&
      !!canAutoSave() &&
      !confirm() &&
      page() === "editor" &&
      !problem();
    blurTimer = setTimeout(() => {
      blurTimer = undefined;
      if (!valid() || draft() !== current) return;
      if (busy()) deferredBlur = draftKey();
      else run("save", {}, undefined, { valid });
    }, 100);
  }
  function edit(text: string) {
    if (!editable()) return;
    const d = {
      ...draft(),
      id: key(),
      text,
      base: draft()?.base ?? state().entries[key()],
    };
    // Undo during an in-flight save is a new edit against the value being written.
    damaged.set("");
    persistDraft(d).catch(localFailure());
  }
  function resetViewer() {
    cancelBlurSave();
    pendingSearch.set(undefined);
    loadedDraft.set("");
    editorTarget.set(systemView);
    historySelection.set([]);
    trashView.set(false);
    resetSelection();
    searching.set(false);
    query.set("");
    replacement.set("");
    matches.set("");
    editorCase.set(false);
    filtering.set(false);
    filter.set("");
  }
  function resetSelection(selecting = false) {
    checked.set([]);
    if (selecting) activeArea = "list";
    batch.set(selecting);
    anchor.set("");
  }
  async function open(target: EditorTarget) {
    resetSelection();
    if (page() === "find") remember();
    sidebar.set(false);
    if (narrow()) details.set(false);
    page.set("editor");
    await setTarget(target);
  }
  async function setTarget(target: EditorTarget) {
    if (typeof target === "string") trashView.set(state().trash.some((n) => n.id === target));
    else if (target.view === "preview") trashView.set(false);
    loadedDraft.set("");
    editorTarget.set(target);
    editorCase.set(false);
    searching.set(false);
    matches.set("");
    confirm.set("");
    if (selected()?.type === "local") await loadDraft();
  }
  async function readDraft(id: string, mode: "load" | "recheck" = "load") {
    const check = localTask();
    const scope = draftKey(id);
    const raw = await records.get(scope);
    check();
    if (mode === "recheck" && (scope !== draftKey(id) || problem()?.id !== id)) return;
    let stored: Draft | undefined;
    try {
      stored = parseDraft(raw, id);
    } catch {
      if (key() === id) {
        damaged.set(scope);
        damagedRaw = raw;
      }
      const error = draftError(id, t("damaged_draft"));
      if (mode === "recheck") return;
      throw error;
    }
    if (scope === draftKey(id)) {
      if (damaged() === scope) damaged.set("");
      if (problem()?.id === id) {
        if (draftConflicts(drafts().get(id), stored, state().entries[id]))
          blocked.set({
            id,
            scope: state().draftScope,
            reason: t("draft_conflict"),
          });
        else blocked.set(null);
      }
    }
    return stored;
  }
  async function loadDraft() {
    if (!workspace.ready()) return;
    const check = localTask();
    const id = key(),
      storageKey = draftKey();
    // Locating a blocked draft must capture the damaged bytes even with an in-memory edit.
    const stored = !draft() || problem()?.id === id ? await readDraft(id) : undefined;
    check();
    const d = draft() ?? stored;
    if (draftKey() !== storageKey || !selected()) return;
    if (d) {
      const saved = state().entries[id];
      if (d.pending !== undefined && saved === d.pending) {
        if (d.text === saved) await discard(id, d);
        else await persistDraft({ id, text: d.text, base: saved }, d);
      } else drafts.update((all) => new Map(all).set(id, d));
    }
    check();
    if (draftKey() === storageKey) loadedDraft.set(storageKey);
  }

  // Trash and directory changes must preserve edits without applying them to hosts.
  async function protectDrafts(ids?: Set<string>) {
    if (!drafts().size) return;
    const check = localTask();
    leaving.set(true);
    await records.queued();
    check();
    for (const [id, edit] of drafts()) {
      if (ids && !ids.has(id)) continue;
      if (records.failed.has(draftKey(id))) await persistDraft(edit);
      else if ((await readDraft(id))?.text !== edit.text) throw draftError(id, t("draft_conflict"));
      check();
    }
  }

  async function captureDrafts(valid?: () => boolean) {
    const check = localTask();
    const keys = new Set(await records.keys());
    check();
    const local = rows().filter((n) => n.type === "local");
    const stored = new Map<string, Draft>();
    for (const { id } of local) {
      const edit = drafts().get(id);
      if (edit && records.failed.has(draftKey(id))) {
        await persistDraft(edit);
        check();
        keys.add(draftKey(id));
      }
      if (keys.has(draftKey(id)) || problem()?.id === id) {
        const d = await readDraft(id);
        if (d) stored.set(id, d);
      }
    }
    const snapshot = drafts();
    const batch: Draft[] = [];
    let retry = false;
    for (const { id } of local) {
      const memory = snapshot.get(id),
        d = stored.get(id);
      const saved = state().entries[id];
      if (draftConflicts(memory, d, saved)) throw draftError(id, t("draft_conflict"));
      if (!d) continue;
      if (d.pending !== undefined && d.pending !== saved && d.pending !== d.text) retry = true;
      batch.push({ id, base: saved, text: d.text });
    }
    if (valid && !valid()) return [];
    if (retry) {
      const current = await request(token().trim(), { action: "state" });
      if (
        snapshot !== drafts() ||
        current.rev !== state().rev ||
        current.draftScope !== state().draftScope
      )
        throw Error(t("draft_conflict"));
    }
    if (valid && !valid()) return [];
    // A lost response must be distinguishable from an unrelated edit on restart.
    if (batch.length) {
      if (snapshot !== drafts()) throw Error(t("draft_conflict"));
      const writes = await Promise.allSettled(
        batch.map(async (d) => {
          const { id } = d;
          const marked = { ...d, pending: d.text };
          await records.update(draftKey(id), (raw) => {
            if (valid && !valid()) throw cancelled;
            if (!sameDraft(parseDraft(raw, id), stored.get(id)))
              throw draftError(id, t("draft_conflict"));
            return JSON.stringify(marked);
          });
          return marked;
        }),
      );
      check();
      // Only publish persisted markers, without replacing edits made while writing.
      const current = new Map(drafts());
      for (const result of writes) {
        if (result.status !== "fulfilled") continue;
        const marked = result.value;
        if (current.get(marked.id) === snapshot.get(marked.id)) current.set(marked.id, marked);
      }
      drafts.set(current);
      const failure = writes.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    }
    return batch;
  }
  async function acknowledge(d: Draft) {
    const check = localTask();
    const scope = draftKey(d.id),
      current = drafts().get(d.id);
    await records.update(scope, (raw) => {
      check();
      return acknowledgeDraft(raw, d, current);
    });
    check();
    if (scope !== draftKey(d.id) || drafts().get(d.id) !== current) return;
    if (current?.pending === d.text) {
      if (current.text === d.text) forget(d.id);
      else
        drafts.update((all) =>
          new Map(all).set(d.id, {
            id: d.id,
            base: d.text,
            text: current.text,
          }),
        );
    }
  }
  async function cleanDrafts(data: Snapshot) {
    const check = localTask();
    const scope = data.draftScope;
    if (!scope || workspace.ready() !== scope) return;
    const prefix = draftStorageKey(scope, "");
    const live = new Set(flatten([...data.root, ...data.trash]).map((n) => n.id));
    const stored = new Set(await records.keys());
    check();
    if (state().draftScope !== scope || state().rev !== data.rev) return;
    for (const [id, d] of drafts()) {
      // Another tab may have applied this exact edit and removed the shared record.
      if (
        live.has(id) &&
        d.text === data.entries[id] &&
        !stored.has(prefix + id) &&
        (d.text !== d.base || d.pending === undefined || d.pending === d.text)
      )
        forget(id);
    }
    // Another tab can repair or discard a blocked draft without changing the server revision.
    const issue = problem();
    if (issue) await readDraft(issue.id, "recheck");
    const ids = new Set(drafts().keys());
    for (const k of stored) if (k.startsWith(prefix)) ids.add(k.slice(prefix.length));
    const removed = [...ids].filter((id) => !live.has(id));
    check();
    if (!removed.length) return;
    // A different tab may already have created a new profile since this snapshot.
    const current = await request(token(), { action: "state", rev: data.rev });
    if (current.rev !== data.rev || (current.draftScope && current.draftScope !== scope)) return;
    for (const id of removed) {
      if (state().draftScope !== scope || state().rev !== data.rev) return;
      const raw = await records.get(prefix + id);
      await records.update(prefix + id, (value) => {
        check();
        return value === raw ? null : undefined;
      });
      check();
      if (state().draftScope === scope) forget(id);
    }
  }
  function latestSnapshot(reply: Snapshot) {
    const current = state();
    return connected() && reply.draftScope === current.draftScope && reply.rev < current.rev
      ? current
      : reply;
  }
  async function sync() {
    const version = sessionVersion;
    if (browser && !connected()) {
      try {
        const session = await post("/api/login", "", {
          password: loginPassword(),
        });
        if (version !== sessionVersion) throw cancelled;
        token.set(session.token);
        loginPassword.set("");
      } catch (e) {
        if (String(e) === "Error: 401") throw Error(t("invalid_password"));
        throw e;
      }
    }
    const data = latestSnapshot(await request(token().trim(), { action: "state" }));
    if (connected() && state().draftScope !== data.draftScope) await protectDrafts();
    if (version !== sessionVersion) throw cancelled;
    loadedDraft.set("");
    await workspace.activate(data);
    if (version !== sessionVersion) throw cancelled;
    if (!connected()) messages.dismiss();
    localSettings().catch(fail);
    connected.set(true);
    await cleanDrafts(data);
    if (version !== sessionVersion) throw cancelled;
    if (selected()?.type === "local") await loadDraft();
    if (!browser && webScope() !== data.draftScope) await webSettings("read");
  }
  let proceed = () => {};
  type Trim = {
    limit: number;
    rev: number;
    trimCount: number;
    draftScope: string;
  };
  let pendingTrim: Trim & { input: string };
  function confirmLimit() {
    saveLimit(pendingTrim);
  }
  function loadLimit(data: Snapshot, review = false) {
    limitBase = editBase(data);
    limit.load(String(data.history_limit ?? 50), review);
  }
  function saveLimit(approved?: typeof pendingTrim) {
    if (!approved && !isCurrent(limitBase)) return fail(t("conflict"));
    if (!approved && (!/^\d+$/.test(limit.value()) || !Number.isSafeInteger(Number(limit.value()))))
      return fail(t("invalid_limit"));
    const input = approved?.input ?? limit.value();
    const value = approved?.limit ?? Number(input);
    function plan(): Trim {
      const { rev, history, draftScope } = state();
      return {
        limit: value,
        rev,
        draftScope,
        trimCount: value ? Math.max(0, history.length - value) : 0,
      };
    }
    function prompt(error = "") {
      pendingTrim = { ...plan(), input };
      proceed = confirmLimit;
      confirm.set(
        error +
          t("save_limit") +
          " " +
          value +
          "\n" +
          t("trim_history") +
          " · " +
          t("delete") +
          " " +
          pendingTrim.trimCount +
          "?",
      );
    }
    const current = plan();
    if (
      approved
        ? approved.rev !== current.rev ||
          approved.trimCount !== current.trimCount ||
          approved.draftScope !== current.draftScope
        : current.trimCount > 0
    ) {
      prompt();
      return;
    }
    guard(async () => {
      try {
        const data = await request(token(), {
          action: "recording",
          ...current,
          confirm: !!approved,
        });
        const latest = applyWriteResult(data, "limit");
        limit.committed(input, String(latest.history_limit ?? value));
        confirm.set("");
        messages.notify(t("saved"), t("save_limit"));
      } catch (error) {
        if (error === cancelled) throw error;
        if (error instanceof ServiceError && error.code === "conflict") {
          try {
            await sync();
          } catch (e) {
            if (e === cancelled) throw e;
            prompt(String(e) + "\n");
            return;
          }
        }
        if (current.draftScope !== state().draftScope) {
          confirm.set("");
          return fail(error);
        }
        if (approved || plan().trimCount > 0) prompt(String(error) + "\n");
        else fail(error);
      }
    });
  }
  function run(
    action: string,
    params: Record<string, unknown> = {},
    next?: EditorTarget | (() => void),
    options?: { valid?: () => boolean; onStart?: () => void },
  ) {
    if (confirm() || busy()) return;
    const version = sessionVersion;
    const applyDrafts = ["save", "toggle", "apply"].includes(action);
    const confirmations: Record<string, string> = {
      replace: t("replace_saved_local_entries_and"),
      emptyTrash: t("permanently_delete_all_items_in"),
      acceptPending: t("keep_this_file_and_clear"),
      clearCommands: t("clear_command_history"),
      purge: t("delete_permanently"),
      clearHistory: t("clear_all_history"),
    };
    if (action === "import" && replacing())
      confirmations.import = t("move_current_profiles_to_trash");
    if (action === "deleteHistory")
      confirmations.deleteHistory =
        t("delete") +
        " · " +
        ("indices" in params && Array.isArray(params.indices) ? params.indices.length : 1) +
        "?";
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
    if (message) {
      const snapshot = state(),
        target = key(),
        current = draft();
      proceed = () => {
        if (
          version !== sessionVersion ||
          snapshot !== state() ||
          target !== key() ||
          current !== draft()
        )
          return fail(t("conflict"));
        guard(execute, action === "toggle");
      };
      if (isAvailable) {
        const win = Window.get("main");
        win?.show();
        win?.focus();
      }
      confirm.set(message);
      return;
    }
    guard(execute, action === "toggle");
    async function execute() {
      options?.onStart?.();
      const visit = navigationVersion;
      if (action === "state") {
        const manual = connected(),
          scope = state().draftScope;
        await sync();
        if (version !== sessionVersion || !manual || !connected() || workspace.failure()) return;
        if (scope === state().draftScope) {
          if (settingsActive()) loadNetwork(state(), true);
          if (page() === "history") loadLimit(state(), true);
        }
        messages.notify(t("success"), t("sync"));
        return;
      }
      // Check before captureDrafts persists pending edits.
      if (!workspace.canRequest(action)) throw Error(t("migration_failed"));
      const target = "id" in params ? params.id : key();
      const profile =
        rows().find((n) => n.id === target) ?? state().trash.find((n) => n.id === target);
      if (action === "refresh" && !refreshableIds().has(String(target))) return;
      if (action === "replace" && "entries" in params && params.entries) {
        const stored = new Set(await records.keys());
        for (const id of Object.keys(params.entries)) {
          if (drafts().get(id) || stored.has(draftKey(id)))
            throw Error(t("apply_or_discard_the_draft") + rows().find((n) => n.id === id)?.title);
        }
      }
      if (action === "delete" || action === "deleteMany") {
        const removed = new Set(
          "ids" in params && Array.isArray(params.ids) ? params.ids : [target],
        );
        for (const row of rows()) if (removed.has(row.parent)) removed.add(row.id);
        await protectDrafts(removed);
      } else if (action === "import" && replacing()) await protectDrafts();
      // An explicit confirmation starts a user action, independent of the blur timer.
      const stillValid = () =>
        version === sessionVersion && (!!message || !options?.valid || options.valid());
      const submitted = applyDrafts ? await captureDrafts(stillValid) : [];
      if (!stillValid()) return;
      let result: Snapshot;
      try {
        result = await request(token().trim(), {
          action,
          id: key(),
          rev: state().rev,
          draftScope: state().draftScope,
          drafts: submitted.length ? submitted : undefined,
          ...params,
          confirm: !!message,
        });
      } catch (e) {
        if (action === "replace" && e instanceof ServiceError && e.code === "conflict") {
          advance = undefined;
          results.set(null);
          await sync();
        }
        throw e;
      }
      const latest = applyWriteResult(result, action === "network" ? "network" : undefined);
      if (action === "network") {
        proxy.committed(params.proxy, latest.proxy);
        provider.committed(params.dns, latest.dns || "alidns");
        custom.committed(params.custom, latest.custom);
        startup.committed(params.startup, latest.startup);
      }
      if (action === "purge" || action === "emptyTrash") await cleanDrafts(latest);
      await Promise.all(submitted.map(acknowledge));
      if (version !== sessionVersion) return;
      if (applyDrafts && selected()?.type === "local" && loadedDraft() !== draftKey())
        await loadDraft();
      if (version !== sessionVersion) return;
      if (["deleteMany", "delete", "move", "import"].includes(action)) {
        resetSelection();
      }
      confirm.set("");
      if (action === "refresh" && refreshWarning(result, String(target))) return;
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
      if (applyDrafts && draft()) return;
      if (visit !== navigationVersion && action !== "replace") {
        // Keep the new page, but don't leave a removed or restored target behind it.
        if (key() && !selected() && (!trashed() || !trashView())) await setTarget(systemView);
        else if (action === "restore" && selected() && target === key()) await setTarget(key());
        return;
      }
      if (typeof next === "function") next();
      else if (next) await open(next);
      else if (action === "purge" || action === "emptyTrash" || action === "restore") {
        if (!trashed() && !selected()) await open(systemView);
        else if (selected() && action === "restore" && (!("id" in params) || params.id === key()))
          await open(key());
      }
    }
  }
  effect(() => {
    const rows = visible();
    const ids = untracked(checked);
    if (!ids.length) return;
    const shown = new Set(rows.map((n) => n.id));
    const remaining = ids.filter((id) => shown.has(id));
    if (remaining.length !== ids.length) {
      checked.set(remaining);
      anchor.set("");
    }
  });
  const targets = (id: string) => (checked().includes(id) ? checked() : [id]);
  const canRefreshTargets = (id: string) =>
    targets(id).some((target) => refreshableIds().has(target));
  const systemMarked = () => specialView() === "system" && !batch() && !checked().length;
  const isMarked = (id: string) =>
    batch() || checked().length ? checked().includes(id) : key() === id;
  function selectRow(id: string, m: { shift: boolean; control: boolean; platform: boolean }) {
    const ids = visible().map((n) => n.id);
    const start = ids.indexOf(anchor() || key()),
      end = ids.indexOf(id);
    if (m.shift && start >= 0) {
      checked.set(ids.slice(Math.min(start, end), Math.max(start, end) + 1));
    } else if (m.control || m.platform || batch()) {
      const list = checked().length || batch() ? checked() : ids.filter((i) => i === key());
      checked.set(list.includes(id) ? list.filter((i) => i !== id) : [...list, id]);
      anchor.set(checked().includes(id) ? id : "");
    } else {
      choose(id);
    }
  }
  function trashRows(id: string, ids = targets(id)) {
    const neighbor = afterTrash(rows(), ids, key());
    const next = neighbor === null ? systemView : neighbor;
    if (ids.length > 1) run("deleteMany", { ids }, next);
    else run("delete", { id }, next);
  }
  function dropPosition(n: Row, y: number, h: number) {
    return n.type === "folder" && y > h / 4 && y < h * 0.75
      ? "inside"
      : y < h / 2
        ? "before"
        : "after";
  }
  function showProfiles() {
    panel("editor");
    collapsed.set(false);
    trashView.set(false);
    if (trashed()) choose(systemView);
    if (narrow()) details.set(false);
    sidebar.set(true);
  }
  function choose(target: EditorTarget) {
    const id = typeof target === "string" ? target : "";
    if (draft() && id !== key() && problem()?.id !== id && problem()?.id !== key()) {
      run("save", {}, target);
      return;
    }
    guard(() => open(target));
  }
  function sameSource(a: Item, b: Item) {
    return (
      a.url === b.url &&
      a.source === b.source &&
      JSON.stringify(a.domains) === JSON.stringify(b.domains) &&
      a.custom_ca_pem === b.custom_ca_pem &&
      a.ca_removed === b.ca_removed &&
      a.ignore_certificate_errors === b.ignore_certificate_errors
    );
  }
  // Unrelated writes can advance the library revision without replacing this subscription's result.
  function currentSubscription(item: Item) {
    const current = rows().find((r) => r.id === item.id);
    if (
      current?.type === "remote" &&
      sameSource(current, item) &&
      current.last_attempt_ms === item.last_attempt_ms &&
      current.last_refresh_ms === item.last_refresh_ms &&
      current.last_attempt === item.last_attempt &&
      current.last_refresh === item.last_refresh &&
      current.domain_refresh_status === item.domain_refresh_status &&
      JSON.stringify(current.domain_results) === JSON.stringify(item.domain_results)
    )
      return current;
  }
  function refreshWarning(snapshot: Snapshot, id: string, failures?: string[]) {
    const item = flatten(snapshot.root).find((r) => r.id === id);
    if (!item?.domain_refresh_status || item.domain_refresh_status === "complete") return false;
    const current = currentSubscription(item);
    if (!current) return false;
    const domains = current.domain_results
      ?.filter((r) => r.status !== "resolved")
      .map((r) => r.domain)
      .join(", ");
    const detail = current.title + " · " + (domains || t("refresh_failed"));
    if (failures) failures.push(detail);
    else messages.notify(t("refresh_failed"), detail, true);
    return true;
  }
  function applyWriteResult(reply: Snapshot, saved?: "network" | "limit") {
    const result = latestSnapshot(reply);
    // A refresh can include another client's edits made during the download.
    const before = state();
    if (before.draftScope === result.draftScope) {
      if (
        saved === "network" ||
        (settingsActive() &&
          isCurrent(networkBase) &&
          before.proxy === result.proxy &&
          before.dns === result.dns &&
          before.custom === result.custom &&
          before.startup === result.startup)
      )
        networkBase = editBase(result);
      if (
        saved === "limit" ||
        (page() === "history" &&
          isCurrent(limitBase) &&
          before.history_limit === result.history_limit)
      )
        limitBase = editBase(result);
    }
    if (result !== before) state.set(result);
    return result;
  }
  function refreshAll(ids?: string[]) {
    guard(async () => {
      const failed: string[] = [];
      const selectedIds = ids && new Set(ids);
      const subscriptions = rows().filter(
        (n) => n.type === "remote" && (!selectedIds || selectedIds.has(n.id)),
      );
      const skipped = new Map<NonNullable<ReturnType<typeof refreshBlock>>, string[]>();
      let refreshed = 0;
      for (const n of subscriptions) {
        const reason = refreshBlock(n, browser);
        if (reason) {
          const names = skipped.get(reason) ?? [];
          names.push(n.title);
          skipped.set(reason, names);
          continue;
        }
        try {
          const result = await request(token(), {
            action: "refresh",
            rev: state().rev,
            draftScope: state().draftScope,
            id: n.id,
          });
          applyWriteResult(result);
          refreshed++;
          refreshWarning(result, n.id, failed);
        } catch (e) {
          if (e === cancelled) throw e;
          failed.push(n.title + " · " + String(e));
        }
      }
      const skippedMessage = [...skipped]
        .map(([reason, names]) => t(reason) + " · " + names.length + " · " + names.join(", "))
        .join("\n");
      if (failed.length) throw Error([...failed, skippedMessage].filter(Boolean).join("\n"));
      if (skippedMessage) {
        messages.notify(t("refresh") + " · " + refreshed, skippedMessage);
        return;
      }
      messages.notify(
        t("success"),
        ids ? t("refresh") + " · " + subscriptions.length : t("refresh_all"),
      );
    });
  }
  const canToggle = () => connected() && !busy() && !confirm() && !state().pending;
  function toggle(n: Item, on: boolean) {
    if (!canToggle()) return;
    cancelBlurSave();
    run("toggle", { id: n.id, on });
  }
  function FolderArrow(p: { id: string }) {
    return (
      <View
        role="button"
        focusable
        accessibilityLabel={closed().includes(p.id) ? t("expand") : t("collapse")}
        onPress={() =>
          closed.update((c) => (c.includes(p.id) ? c.filter((i) => i !== p.id) : [...c, p.id]))
        }
      >
        <Glyph small icon={closed().includes(p.id) ? "right" : "down"} />
      </View>
    );
  }
  function ProfileToggle(p: { item: Item; label: string }) {
    return (
      <View
        onTouchStartCapture={() => {
          if (!canToggle()) return;
          switchBlur = blurTimer !== undefined;
          switching = true;
          cancelBlurSave();
        }}
        onTouchEndCapture={() => (switching = false)}
        onTouchCancelCapture={() => {
          if (!switching) return;
          switching = false;
          if (switchBlur) scheduleSave();
        }}
      >
        <Toggle
          label={p.label}
          value={!!p.item?.on}
          disabled={!canToggle()}
          change={(on) => toggle(p.item, on)}
        />
      </View>
    );
  }
  function loadNetwork(data: Snapshot, review = false) {
    networkBase = editBase(data);
    proxy.load(data.proxy, review);
    provider.load(data.dns || "alidns", review);
    custom.load(data.custom, review);
    startup.load(data.startup, review);
  }
  const needsSaveBeforeLeaving = () => page() === "editor" && !!draft();
  const panelBlocked = () => busy() && needsSaveBeforeLeaving();
  function backToParent() {
    if (globalSearchVisible()) return closeGlobalSearch();
    panel(page() === "import" ? "settings" : "editor");
  }
  function GlobalSearchInput() {
    return (
      <Input
        class={field}
        testID="global-search"
        placeholder={t("search_all_saved_sources")}
        autoFocus={focusGlobal}
        ref={(r) => (globalInput = r)}
        onFocus={() => (focusGlobal = false)}
        value={globalQuery()}
        onChange={(e) => globalQuery.set(e.value)}
      />
    );
  }
  function panel(value: string) {
    if (value === "editor") cancelPendingSearch();
    if (value === "find" && fromFilter()) globalOrigin = "filter";
    else if (value === "find" && !globalSearchVisible()) {
      globalOrigin = findVisible() ? "find" : focusedEditor && editorVisible() ? "editor" : undefined;
    }
    if (page() === "find" && value !== "find") remember();
    if (value !== "editor" && needsSaveBeforeLeaving()) {
      if (value === "find") {
        if (busy()) beginGlobalSearch();
        else run("save", {}, undefined, { onStart: beginGlobalSearch });
      } else run("save", {}, () => panel(value));
      return;
    }
    activeArea = "content";
    if (value === "find") {
      focusGlobal = page() !== "find" || !contentVisible();
      if (!focusGlobal) globalInput?.focus();
    }
    if (value !== page() || narrow() || (value === "editor" && trashView())) navigationVersion++;
    sidebar.set(value === "trash");
    if (value === "settings") localSettings().catch(fail);
    if (value === page() && (value === "settings" || value === "history")) return;
    if (value === "trash") {
      resetSelection();
      trashView.set(true);
      collapsed.set(false);
      value = "editor";
    }
    if (value === "settings") {
      const check = localTask();
      Storage.keys()
        .then((keys) => {
          check();
          legacyDrafts.set(
            keys.filter((k) => k.startsWith("draft:") && !k.startsWith("draft:v2:")),
          );
        })
        .catch(localFailure());
      if (isAvailable)
        Application.launchAtLogin()
          .then((v) => login.set(v))
          .catch(fail);
      if (page() !== "import") loadNetwork(state());
    }
    if (value === "history") {
      historySelection.set([]);
      loadLimit(state());
    }
    confirm.set("");
    page.set(value);
    messages.dismiss();
  }
  function form(n?: Row, copy = false) {
    if (busy()) return;
    if (needsSaveBeforeLeaving()) {
      run("save", {}, () => showForm(n, copy));
      return;
    }
    showForm(n, copy);
  }
  function showForm(n?: Row, copy = false) {
    profileBase = editBase();
    if (n) {
      const id = n.id;
      n = rows().find((row) => row.id === id);
      if (!n) return fail(t("conflict"));
    }
    domain.set(n?.source === "domain");
    validateDomains.set(false);
    domainList.set(n?.source === "domain" ? (n.domains ?? [n.url ?? ""]).join("\n") : "");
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
  const keepEmptyDomains = computed(() =>
    rows().some((n) => n.id === editing() && n.source === "domain" && n.domains?.length === 0),
  );
  const formLocked = () => busy() || !!confirm();
  function closeForm() {
    if (!formLocked()) panel("editor");
  }
  function submit() {
    if (!name().trim()) return fail(t("enter_a_name"));
    if (kind() === "remote" && !/^\d+$/.test(interval()))
      return fail(t("enter_a_nonnegative_interval_in"));
    const dns = kind() === "remote" && domain();
    const file = kind() === "remote" && !dns && /^\s*file:/i.test(url());
    const address = file ? url() : url().trim();
    if (file) {
      if (/^\s|[\x00-\x1f]| (?:[\\/]|$)/.test(address)) return fail(t("invalid_file_url"));
      if (address.includes(" ")) return fail(t("invalid_file_url") + " · ␠ → %20");
    }
    const ca = kind() === "remote" && !dns ? pem() : "";
    if (/PRIVATE KEY/i.test(ca)) return fail(t("invalid_certificate"));
    const { domains, errors, overLimit } = parsedDomains();
    if (dns) {
      validateDomains.set(true);
      if (errors.length || overLimit) return;
      if (!domains.length && !keepEmptyDomains()) return;
    }
    if (confirm() || busy()) return;
    const overwrite = state().overwrite && !!editing();
    const profile = {
      action: editing() ? "update" : "create",
      confirm: overwrite,
      id: editing(),
      ...profileBase,
      type: kind(),
      title: name().trim(),
      parent: parent(),
      folder_mode: mode(),
      include: members(),
      url: dns ? (domains[0] ?? "") : address,
      source: domain() ? "domain" : "url",
      domains: dns ? domains : undefined,
      custom_ca_pem: ca,
      ignore_certificate_errors: !dns && insecure(),
      refresh_interval: Number(interval()),
      text: initial(),
    };
    if (overwrite) {
      proceed = () => guard(saveProfile);
      confirm.set(t("applying_may_overwrite_system_hosts"));
      return;
    }
    guard(saveProfile);
    async function saveProfile() {
      const old = new Set(rows().map((n) => n.id));
      const previous = rows().find((n) => n.id === profile.id);
      const data = await request(token(), profile);
      applyWriteResult(data);
      const id = profile.id || rows().find((n) => !old.has(n.id))?.id || "";
      const version = sessionVersion;
      await open(id || systemView);
      if (version !== sessionVersion) return;
      const current = rows().find((n) => n.id === id);
      if (
        current &&
        canRefresh(current) &&
        current.auto !== false &&
        (!previous?.last_refresh || !sameSource(previous, current))
      )
        request(token(), {
          action: "refresh",
          id,
          rev: data.rev,
          draftScope: data.draftScope,
        })
          .then((result) => {
            const current = state();
            if (
              !connected() ||
              current.draftScope !== data.draftScope ||
              result.draftScope !== current.draftScope
            )
              return;
            if (result.rev > current.rev) applyWriteResult(result);
            refreshWarning(result, id);
          })
          .catch((e) => {
            if (
              e !== cancelled &&
              connected() &&
              state().draftScope === data.draftScope &&
              currentSubscription(current)
            )
              fail(t("refresh_failed") + " · " + String(e));
          });
      messages.notify(
        t("saved"),
        (profile.id ? t("edit_profile") : t("new_profile")) + " · " + profile.title,
      );
    }
  }
  async function writeClipboard(text: string) {
    const check = localTask();
    await Clipboard.writeText(text);
    check();
    messages.notify(t("copied"));
  }
  function copy(text: string) {
    guard(() => writeClipboard(text));
  }
  let backupRevision = 0;
  function clearBackup() {
    backupRevision++;
    backup.set("");
    backupName.set("");
    backupUrl.set("");
    preview.set(null);
    selectedImports.set([]);
    skipMissing.set(false);
    destination.set("");
    newFolder.set("");
    replacing.set(false);
    previewKey.set("");
  }
  function acceptBackup(revision: number, text: string, name: string) {
    if (revision !== backupRevision) return false;
    backup.set(text);
    backupName.set(name);
    return true;
  }
  function exportData() {
    guard(async () => {
      const revision = backupRevision;
      const text = JSON.stringify(await request(token(), { action: "export" }), null, 2);
      if (isAvailable) {
        const file = await FileDialog.saveFile({
          fileName: "SwitchHosts.json",
        });
        if (file) {
          await fs.writeFile(file, text);
          messages.notify(t("backup_exported"));
        }
      } else acceptBackup(revision, text, "");
    });
  }
  function previewImport() {
    guard(loadPreview);
  }
  async function loadPreview() {
    const visit = navigationVersion;
    const revision = backupRevision;
    const base = editBase();
    const snapshot = JSON.parse(backup());
    const filename = backupName().split(/[?#]/)[0].split(/[\\/]/).pop();
    const data = await request(
      token(),
      {
        action: "preview",
        backup: snapshot,
      },
      visit,
    );
    if (revision !== backupRevision) throw Error(t("backup_input_changed"));
    if (data.rev !== base.rev || !isCurrent(base)) throw Error(t("sync_and_preview_again_after"));
    newFolder.set(filename?.replace(/\.json$/i, "").trim() || "import");
    skipMissing.set(false);
    preview.set({ ...data, ...base, backup: snapshot });
    selectedImports.set(data.root.flatMap(leaves));
    destination.set("");
    replacing.set(false);
    previewKey.set("");
    panel("import");
  }
  function selectIncoming(n: Row, on: boolean) {
    const ids = selectImports(incoming(), selectedImports(), n, on);
    if (!on) {
      const direct = new Set(leaves(n)),
        remaining = new Set(ids);
      const removed = incoming().filter(
        (r) =>
          r.type === "group" && importIds().has(r.id) && !direct.has(r.id) && !remaining.has(r.id),
      );
      if (removed.length)
        messages.notify(t("dependencies_removed"), removed.map((r) => r.title).join(", "));
    }
    selectedImports.set(ids);
  }
  function commitImport() {
    if (needsApproval()) return fail(t("skip_missing_members"));
    if (!selectedImports().length) return fail(t("select_import"));
    const current = preview();
    if (!current) return;
    run(
      "import",
      {
        backup: current.backup,
        rev: current.rev,
        draftScope: current.draftScope,
        selection: selectedImports(),
        skipMissing: skipMissing() ? current.missing : undefined,
        replace: replacing(),
        folder: newFolder().trim(),
        parent: destination(),
      },
      systemView,
    );
  }
  function previewUrl() {
    guard(async () => {
      const revision = backupRevision;
      const source = backupUrl();
      const data = await request(token(), {
        action: "fetchBackup",
        url: source,
      });
      acceptBackup(revision, JSON.stringify(data, null, 2), source);
    });
  }
  let polling = false,
    pollError = "";
  const timer = setInterval(() => {
    if (!polling && connected() && !busy() && page() === "editor" && !draft() && !confirm()) {
      polling = true;
      const version = sessionVersion;
      const revision = state().rev;
      const snapshot = state();
      request(token(), {
        action: "state",
        rev: revision,
        pendingId: snapshot.pendingId,
      })
        .then(async (data) => {
          if (data.root === undefined && data.system === state().system) {
            pollError = "";
            return;
          }
          const result =
            data.root === undefined ? await request(token(), { action: "state" }) : data;
          pollError = "";
          if (
            connected() &&
            !busy() &&
            !draft() &&
            !confirm() &&
            state() === snapshot &&
            result.rev >= revision
          ) {
            const wasLocal = selected()?.type === "local";
            const switched = result.draftScope !== snapshot.draftScope;
            if (switched) {
              if (page() === "form") return;
              await guard(async () => {
                await protectDrafts();
                if (version !== sessionVersion) return;
                await workspace.activate(result);
                if (version !== sessionVersion) return;
                await cleanDrafts(result);
                if (!browser) await webSettings("read");
              });
              return;
            }
            if (!wasLocal) loadedDraft.set("");
            state.set(result);
            await cleanDrafts(result);
            if (version !== sessionVersion) return;
            if (
              selected()?.type === "local" &&
              loadedDraft() !== draftKey() &&
              problem()?.id !== key()
            )
              await guard(loadDraft);
          }
        })
        .catch((e) => {
          if (
            version === sessionVersion &&
            e !== cancelled &&
            connected() &&
            pollError !== String(e)
          ) {
            pollError = String(e);
            fail(e);
          }
        })
        .finally(() => {
          if (version === sessionVersion) polling = false;
        });
    }
  }, 2500);
  cleanup(() => clearInterval(timer));
  const dialogOpen = () =>
    page() === "form" || !!confirm() || messages.open() || (pendingWrite() && showRecovery());
  const overlayOpen = () => dialogOpen() || openMenus.size > 0;
  const searchReady = () => connected() && !overlayOpen();
  const shortcutReady = () => searchReady() && !busy();
  let activeArea: "list" | "filter" | "content" = "content";
  effect(() => {
    // A bound Escape consumes the key even if the handler returns early.
    if (!connected() || dialogOpen()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          if (openMenus.size) return;
          const list = listVisible() && !trashView();
          const filterVisible = list && filtering();
          if (findVisible() && activeArea === "content") setEditorFind(false);
          else if (
            list &&
            (batch() || checked().length) &&
            !(filterVisible && activeArea === "filter")
          )
            resetSelection();
          else if (
            filterVisible &&
            (activeArea !== "content" || narrow() || (editorVisible() && !findVisible()))
          ) {
            filtering.set(false);
            filter.set("");
          } else if (narrow() && sidebar()) toggleSidebar();
          else if (panelPage()) backToParent();
          else if (findVisible()) setEditorFind(false);
          else resetSelection();
        },
        { when: "always", overFocused: true },
      ),
    );
  });
  keymap.bind(
    {
      "mod+s": () => {
        if (shortcutReady() && editable() && page() === "editor") run("save");
      },
      "mod+f": () => {
        if (searchReady() && page() === "editor") setEditorFind(true);
      },
      "mod+shift+f": () => {
        if (searchReady()) panel("find");
      },
      "mod+n": () => {
        if (shortcutReady()) form();
      },
      "mod+,": () => {
        if (shortcutReady()) panel("settings");
      },
      "mod+/": () => {
        if (!editor || !canComment()) return;
        const ref = editor,
          id = key();
        ref
          .selections()
          .then(async (selections) => {
            if (ref !== editor || key() !== id || !canComment()) return;
            const text = content();
            const edits = lineEdits(text, selections);
            if (!edits.length) return;
            await ref.edit(edits);
            if (selections.length !== 1 || ref !== editor || key() !== id || !canComment()) return;
            const { anchor, head } = selections[0];
            if (anchor.line !== head.line || anchor.column !== head.column) return;
            const lines = text.split("\n"),
              edit = edits[0];
            const next =
              anchor.line + 1 < lines.length
                ? { line: anchor.line + 1, column: 0 }
                : {
                    line: anchor.line,
                    column:
                      lines[anchor.line].length +
                      edit.text.length -
                      (edit.range.end.column - edit.range.start.column),
                  };
            await ref.setSelections([{ anchor: next, head: next }]);
          })
          .catch(fail);
      },
    },
    { overFocused: true },
  );
  if (!browser) run("state");
  if (isAvailable) {
    const win = currentWindow();
    win.set({ title: "SwitchHosts", closeOnPress: false });
    cleanup(
      Application.on("reopen", () => {
        win.show();
        win.focus();
      }),
    );
    for (const key of desktopKeys) {
      const fallback = desktopPrefs[key]();
      Storage.getItem(key)
        .then((v) => setDesktopPref(key, v == null ? fallback : v === "true", true))
        .catch(localFailure());
    }
    if (platform.os === "linux")
      effect(() => {
        win.set({
          frame: systemFrame() ? "default" : "none",
          titleBar: { style: systemFrame() ? "default" : "hidden" },
        });
      });
    function recoverFromTray() {
      showRecovery.set(true);
      win.show();
      win.focus();
    }
    function quickWindow(bounds: import("nsh").Bounds | null) {
      const existing = Window.get("quick");
      if (existing) {
        existing.close();
        return;
      }
      const at = bounds?.origin;
      const screen =
        at &&
        displays().find(
          (d) =>
            at.x >= d.bounds.origin.x &&
            at.x < d.bounds.origin.x + d.bounds.size.width &&
            at.y >= d.bounds.origin.y &&
            at.y < d.bounds.origin.y + d.bounds.size.height,
        );
      const area = screen?.visibleBounds;
      function showMain() {
        const state = win.state();
        if (area && state && state.display?.id !== screen?.id) {
          const size = state.placement.bounds.size;
          win.setBounds({
            origin: {
              x: area.origin.x + Math.max(0, (area.size.width - size.width) / 2),
              y: area.origin.y + Math.max(0, (area.size.height - size.height) / 2),
            },
          });
        }
        win.show();
        win.focus();
      }
      const position =
        at && area
          ? {
              x: Math.max(
                area.origin.x,
                Math.min(at.x - 150, area.origin.x + area.size.width - 300),
              ),
              y: Math.max(area.origin.y, Math.min(at.y, area.origin.y + area.size.height - 400)),
            }
          : undefined;
      Window.open(
        () => (
          <View class="flex-1 bg-background p-2 gap-1">
            <Action label={t("show_switchhosts")} run={showMain} />
            <If when={state().pending}>
              <Action label={t("recovery")} run={recoverFromTray} />
            </If>
            <Scroll class="flex-1">
              <Each of={flatten(state().root, closed())}>
                {(n) => (
                  <View class={wrap} style={{ paddingLeft: treeIndent(n().depth) }}>
                    <If when={n().type === "folder"} else={<View class="w-3" />}>
                      <FolderArrow id={n().id} />
                    </If>
                    <Toggle
                      label={n().title}
                      value={n().on}
                      disabled={!canToggle()}
                      change={(on) => toggle(n(), on)}
                    />
                    <View
                      role="button"
                      focusable
                      disabled={busy()}
                      class="flex-1 py-2 disabled:opacity-50"
                      onPress={(e) => {
                        if (!confirm() && !busy() && (e.clickCount === 2 || !e.clickCount)) {
                          const id = n().id;
                          filter.set("");
                          collapsed.set(false);
                          const parents = dependents(rows(), [id]);
                          closed.update((ids) => ids.filter((k) => !parents.has(k)));
                          showMain();
                          choose(id);
                        }
                      }}
                    >
                      <Text class="text-foreground">{n().title}</Text>
                    </View>
                  </View>
                )}
              </Each>
            </Scroll>
          </View>
        ),
        {
          id: "quick",
          kind: "popup",
          defaultSize: { width: 300, height: 400 },
          defaultPosition: position,
          closeOnBlur: true,
          closeOnEscape: true,
        },
      );
    }
    effect(() => {
      win.set({ closeOnPress: !stay() });
    });
    cleanup(
      win.on("closePress", () => {
        suspendAutoSave();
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
        onClick: mini() ? (e) => quickWindow(e.bounds) : undefined,
        title: trayTitle() && active ? [{ text: active }] : [],
        menu: [
          { label: t("show_switchhosts"), onSelect: () => win.show() },
          state().pending && {
            label: t("recovery"),
            onSelect: recoverFromTray,
          },
          ...(connected() ? rows() : []).map((n) => ({
            disabled: !canToggle(),
            label: "    ".repeat(n.depth) + n.title,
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
    >
      <If when={!connected() && !browser}>
        <View class="flex-1 items-center justify-center gap-4 bg-background">
          <Text class="text-2xl font-semibold text-foreground">SwitchHosts</Text>
          <If when={startupFailed()}>
            <Action disabled={busy()} label={t("sync")} run={() => run("state")} />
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
            <Action
              disabled={busy()}
              primary
              label={t("connect_to_local_service")}
              run={() => run("state")}
            />
            <View class={row}>
              <Action label="中文" run={() => changeLanguage("zh")} />
              <Action label="EN" run={() => changeLanguage("en")} />
              <LanguageOptions />
            </View>
          </View>
        </View>
      </If>
      <If when={renderWorkspace()}>
        <If when={platform.os === "linux" && !systemFrame()}>
          <View
            desktop={{ windowDrag: true }}
            class="items-center justify-center bg-muted"
            style={{ height: Math.max(36, mainWindow?.titleBar().height ?? 0) }}
          >
            <Text class="text-sm text-foreground">SwitchHosts</Text>
          </View>
        </If>
        <If when={state().pending && showRecovery() && !confirm()}>
          <Dialog
            role="alertdialog"
            animation="fade"
            backdropClass="bg-black/25"
            class="m-auto rounded-xl border border-border bg-background p-5 gap-4 shadow-lg"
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
              disabled={busy()}
              label={t("restore_previous_content")}
              run={() => {
                showRecovery.set(false);
                run("restorePending", { pendingId: state().pendingId });
              }}
            />
            <Action
              disabled={busy()}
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
              run={toggleSidebar}
            />
            <Tool disabled={busy()} icon="plus" label={t("new")} run={() => form()} />
          </View>
          <View
            class="flex-row items-center justify-center gap-2"
            style={{
              maxWidth: narrow()
                ? Math.max(36, windowSize().width - 244)
                : windowSize().width * 0.49,
            }}
          >
            <Glyph
              icon={
                trashed()
                  ? "trash"
                  : selected()
                    ? symbols[selected()!.type]
                    : specialView() === "preview"
                      ? "layers"
                      : "monitor"
              }
              small
            />
            <Text style={{ numberOfLines: 1 }} class="text-sm text-foreground shrink">
              {title()}
            </Text>
            <If when={!editable() && !narrow()}>
              <Text class="rounded bg-muted px-1 text-xs text-muted-foreground">
                {t("read_only")}
              </Text>
            </If>
          </View>
          <View class="flex-1 flex-row justify-end items-center">
            <If when={!!selected() && (narrow() ? !sidebar() : collapsed())}>
              <ProfileToggle item={selected()!} label={title()} />
            </If>
            <If when={!!draft()}>
              <Tool disabled={busy()} icon="save" label={t("apply")} run={() => run("save")} />
            </If>
            <If when={state().pending}>
              <Tool
                icon="warning"
                selected
                label={t("recovery")}
                run={() => showRecovery.set(true)}
              />
            </If>
            <Tool
              icon={messages.unread() ? "bellDot" : "bell"}
              label={t("messages")}
              selected={messages.unread()}
              run={messages.show}
            />
            <Tool
              icon={detailsVisible() ? "rightClose" : "rightOpen"}
              label={t("details")}
              selected={detailsVisible()}
              run={() => {
                const show = !detailsVisible();
                panel("editor");
                details.set(show);
              }}
            />
          </View>
        </View>
        <If when={isolatedCount() > 0}>
          <View class="bg-muted px-3 py-2 gap-1">
            <View class={row}>
              <Glyph icon="warning" />
              <Text class="flex-1 text-sm text-foreground">
                {isolatedCount() + " · " + t("ca_removed")}
              </Text>
            </View>
            <Scroll style={{ maxHeight: Math.min(112, windowSize().height * 0.2) }}>
              <If when={isolatedLive().length > 0}>
                <Text class={muted}>{t("profiles") + " · " + isolatedLive().join(", ")}</Text>
              </If>
              <If when={isolatedTrash().length > 0}>
                <Text class={muted}>
                  {t("ca_restore_first") + " · " + isolatedTrash().join(", ")}
                </Text>
              </If>
            </Scroll>
          </View>
        </If>
        <View testID="workspace" class="flex-1 flex-row bg-muted/50 pr-2">
          <If when={!narrow() || sidebar()}>
            <Scroll
              class="w-11"
              onLayout={(e) => railHeight.set(e.bounds.size.height)}
              contentClass={
                "grow items-center pt-2 pb-3 " + (railHeight() < 308 ? "gap-1" : "gap-4")
              }
            >
              <Tool
                rail
                icon="list"
                label={t("profiles")}
                selected={
                  page() === "editor" &&
                  !openingSearch() &&
                  listVisible() &&
                  !trashView() &&
                  !previewVisible()
                }
                disabled={!!trashed() && busy()}
                run={showProfiles}
              />
              <Tool
                rail
                icon="search"
                label={t("find_and_replace")}
                selected={globalSearchVisible()}
                disabled={panelBlocked()}
                run={() => panel("find")}
              />
              <Tool
                rail
                icon="history"
                label={t("history")}
                selected={page() === "history"}
                disabled={panelBlocked()}
                run={() => panel("history")}
              />
              <View class="flex-1" />
              <Tool
                disabled={busy()}
                rail
                icon="layers"
                label={t("merged_preview")}
                selected={previewVisible() && !(listVisible() && trashView())}
                run={() => choose({ view: "preview" })}
              />
              <Tool
                rail
                icon="trash"
                label={t("trash_alt_alt")}
                selected={page() === "editor" && !openingSearch() && listVisible() && trashView()}
                disabled={panelBlocked()}
                run={() => panel("trash")}
              />
              <Tool
                rail
                icon="settings"
                label={t("settings_and_backups")}
                selected={settingsActive()}
                disabled={panelBlocked()}
                run={() => panel("settings")}
              />
            </Scroll>
          </If>
          <If when={listVisible()}>
            <View
              onTouchStartCapture={() => (activeArea = "list")}
              class="border border-border rounded-l-md bg-background px-2 pt-1"
              style={{
                width: narrow() ? windowSize().width - 52 : listWidth(),
              }}
            >
              <If when={trashView()}>
                <View class="flex-row h-9 items-center gap-2 px-2">
                  <Text class="flex-1 font-semibold text-sm text-foreground">
                    {t("trash_alt_alt")}
                  </Text>
                  <If when={state().trash.length}>
                    <Tool
                      disabled={busy()}
                      icon="trash"
                      small
                      label={t("empty_trash")}
                      run={() => run("emptyTrash")}
                    />
                  </If>
                </View>
                <Scroll class="flex-1">
                  <If when={!state().trash.length}>
                    <Text class="p-3 text-sm text-muted-foreground">{t("trash_is_empty")}</Text>
                  </If>
                  <Each of={state().trash} key={(n) => n.id}>
                    {(n) => (
                      <ProfileMenu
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
                              class="flex-1 h-full flex-row items-center gap-2 disabled:opacity-50"
                              disabled={busy()}
                              onPress={() => choose(n().id)}
                            >
                              <Glyph icon={symbols[n().type]} small />
                              <Text
                                class="flex-1 text-sm text-foreground"
                                style={{ numberOfLines: 1 }}
                              >
                                {n().title}
                              </Text>
                            </View>
                            <Tool
                              disabled={busy()}
                              icon="rotateccw"
                              small
                              label={t("restore")}
                              run={() => run("restore", { id: n().id })}
                            />
                            <Tool
                              disabled={busy()}
                              icon="trash"
                              small
                              label={t("delete_forever")}
                              run={() => run("purge", { id: n().id })}
                            />
                          </View>
                        }
                      >
                        <Choice
                          disabled={busy()}
                          icon="rotateccw"
                          label={t("restore")}
                          run={() => run("restore", { id: n().id })}
                        />
                        <MenuSeparator class="my-1 h-px bg-border" />
                        <Choice
                          disabled={busy()}
                          danger
                          icon="trash"
                          label={t("delete_forever")}
                          run={() => run("purge", { id: n().id })}
                        />
                      </ProfileMenu>
                    )}
                  </Each>
                </Scroll>
              </If>
              <If when={!trashView()}>
                <View class="flex-row items-center gap-1">
                  <View
                    role="button"
                    focusable
                    disabled={busy()}
                    onPress={() => choose(systemView)}
                    class={
                      "flex-row flex-1 items-center gap-2 pl-5 h-8 rounded disabled:opacity-50 " +
                      (systemMarked() ? "bg-blue-500/15" : "hover:bg-muted")
                    }
                  >
                    <Glyph icon="monitor" small active={systemMarked()} />
                    <Text class="text-sm text-foreground">{t("system_hosts")}</Text>
                  </View>
                  <Tool
                    small
                    icon="search"
                    label={t("search_names_or_domains")}
                    selected={filtering()}
                    run={() => {
                      activeArea = filtering() ? "list" : "filter";
                      filtering.update((v) => !v);
                      filter.set("");
                    }}
                  />
                </View>
                <If when={filtering()}>
                  <Input
                    class={field + " mt-2"}
                    testID="profile-filter"
                    placeholder={t("search_names_or_domains")}
                    ref={(r) => (filterInput = r)}
                    autoFocus={focusFilter}
                    onFocus={() => {
                      focusFilter = false;
                      activeArea = "filter";
                    }}
                    onTouchStartCapture={() => (activeArea = "filter")}
                    value={filter()}
                    onChange={(e) => filter.set(e.value)}
                  />
                </If>
                <ProfileMenu
                  class="flex-1"
                  trigger={
                    <Scroll class="flex-1" onFocusIn={() => (activeArea = "list")}>
                      <Each of={visible()} key={(n) => n.id}>
                        {(n) => (
                          <ProfileMenu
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
                                    busy() ||
                                    typeof e.value !== "string" ||
                                    !rows().some((r) => r.id === e.value) ||
                                    targets(e.value).includes(n().id)
                                  )
                                    return;
                                  const position = dropPosition(n(), e.y, e.height);
                                  run("move", {
                                    ids: targets(e.value),
                                    target: n().id,
                                    position,
                                  });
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
                                    isMarked(n().id)
                                      ? "h-full w-[3px] rounded bg-blue-600"
                                      : "w-[3px]"
                                  }
                                />
                                <View style={{ width: treeIndent(n().depth) }} />
                                <If when={n().type === "folder"} else={<View class="w-3" />}>
                                  <FolderArrow id={n().id} />
                                </If>
                                <View
                                  role="button"
                                  focusable
                                  disabled={busy()}
                                  accessibilityState={{ selected: isMarked(n().id) }}
                                  dragValue={busy() ? undefined : n().id}
                                  onPress={(e) => selectRow(n().id, e.modifiers)}
                                  class="flex-1 flex-row h-full items-center gap-2 disabled:opacity-50"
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
                                  <Tool
                                    disabled={busy()}
                                    small
                                    icon="pencil"
                                    label={t("edit")}
                                    run={() => form(n())}
                                  />
                                </If>
                                <ProfileToggle item={n()} label={n().title} />
                              </View>
                            }
                          >
                            <Choice
                              disabled={busy()}
                              label={t("edit")}
                              icon="pencil"
                              run={() => form(n())}
                            />
                            <If when={n().type === "remote" || canRefreshTargets(n().id)}>
                              <Choice
                                icon="sync"
                                label={t("refresh")}
                                disabled={busy() || !canRefreshTargets(n().id)}
                                run={() => {
                                  const ids = targets(n().id);
                                  if (ids.length > 1) refreshAll(ids);
                                  else run("refresh", { id: n().id });
                                }}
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
                              disabled={busy()}
                              run={() => trashRows(n().id)}
                            />
                          </ProfileMenu>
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
                  <Choice disabled={busy()} icon="plus" label={t("new")} run={() => form()} />
                </ProfileMenu>
                <If when={batch() || checked().length > 0}>
                  <View class={row}>
                    <Action label={t("cancel")} run={() => resetSelection()} />
                    <If when={checked().length}>
                      <Action
                        disabled={busy()}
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
          <If when={contentVisible()}>
            <View
              class="flex-1 bg-background border-y border-r rounded-r-md border-border"
              onFocusIn={() => (activeArea = "content")}
              onTouchStartCapture={() => (activeArea = "content")}
            >
              <If when={page() === "editor" || page() === "form"}>
                <If when={findVisible()}>
                  <Scroll class="border-b border-border" style={{ maxHeight: "45%" }}>
                    <View class="gap-2 p-3">
                      <View class={wrap}>
                        <Input
                          class={field + " flex-1 min-w-32"}
                          testID="editor-find"
                          autoFocus={focusFind}
                          onFocus={() => (focusFind = false)}
                          ref={(r) => (findInput = r)}
                          placeholder={t("find")}
                          value={query()}
                          onChange={(e) => query.set(e.value)}
                        />
                        <Text class={muted}>{matches()}</Text>
                        <Action
                          label={t("regex")}
                          selected={regex()}
                          run={() => regex.update((v) => !v)}
                        />
                        <Action
                          label={t("match_case")}
                          selected={editorCase()}
                          run={() => editorCase.update((v) => !v)}
                        />
                        <Action
                          disabled={!hasMatches()}
                          label={t("previous")}
                          run={() => editor?.run("findPrevious")}
                        />
                        <Action
                          disabled={!hasMatches()}
                          label={t("next")}
                          run={() => editor?.run("findNext")}
                        />
                      </View>
                      <If when={editable()}>
                        <View class={wrap}>
                          <Input
                            class={field + " flex-1 min-w-32"}
                            placeholder={t("replace_with")}
                            value={replacement()}
                            onChange={(e) => replacement.set(e.value)}
                          />
                          <Action
                            disabled={!hasMatches()}
                            label={t("replace_one")}
                            run={() => editor?.replace(replacement())}
                          />
                          <Action
                            disabled={!hasMatches()}
                            label={t("replace_all")}
                            run={() => editor?.replaceAll(replacement()).catch(fail)}
                          />
                        </View>
                      </If>
                    </View>
                  </Scroll>
                </If>
                <If
                  when={folderSelected()}
                  else={
                    <Editor
                      autoFocus={focusEditor}
                      onFocus={() => {
                        focusEditor = false;
                        focusedEditor = editor;
                        suspendAutoSave();
                      }}
                      onBlur={() => {
                        focusedEditor = undefined;
                        scheduleSave();
                      }}
                      ref={(r) => (editor = r)}
                      class={openingSearch() ? "hidden" : "flex-1 bg-background"}
                      value={content()}
                      lineNumbers
                      onLineNumberPress={({ line }) => {
                        if (!editable()) return;
                        const at = { line, column: 0 };
                        editor?.edit(lineEdits(content(), [{ anchor: at, head: at }]));
                      }}
                      onTextPress={({ position, modifiers }) => {
                        if (!(platform.os === "macos" ? modifiers.platform : modifiers.control))
                          return;
                        const link = commentLinks(content().split("\n")[position.line] ?? "").find(
                          (l) =>
                            position.column >= l.column &&
                            position.column < l.column + l.url.length,
                        );
                        if (link) openUrl(link.url).catch(localFailure());
                      }}
                      softWrap
                      fontSize={15}
                      lineHeight={20}
                      readOnly={!editable()}
                      onChange={(e) => edit(e.value)}
                      search={
                        searching()
                          ? {
                              query: query(),
                              regex: regex(),
                              caseSensitive: editorCase(),
                            }
                          : null
                      }
                      onSearchChange={(e) => matches.set(e.result.error ?? String(e.result.count))}
                      decorations={highlights(content())}
                    />
                  }
                >
                  <Scroll class="flex-1 p-5">
                    <Each of={selected()?.children}>
                      {(n) => (
                        <Action
                          disabled={busy()}
                          icon={symbols[n().type]}
                          label={n().title}
                          run={() => choose(n().id)}
                        />
                      )}
                    </Each>
                    <Action
                      disabled={busy()}
                      icon="fileplus"
                      label={t("add_child")}
                      run={() => form()}
                    />
                  </Scroll>
                </If>
                <View>
                  <If when={specialView() === "history"}>
                    <Action
                      disabled={busy()}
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
                <If when={editorVisible() && !confirm()}>
                  <MessageToast center={messages} inline />
                </If>
              </If>
              <If when={panelPage()}>
                <Scroll class="flex-1">
                  <View class="gap-4 p-6">
                    <View class={wrap}>
                      <Text class="flex-1 text-xl font-semibold text-foreground">
                        {globalSearchVisible()
                          ? t("find_and_replace")
                          : page() === "import"
                            ? t("import_preview")
                            : page() === "settings"
                              ? t("settings_and_backups")
                              : page() === "history"
                                ? t("history")
                                : t("trash_alt_alt")}
                      </Text>
                      <Action icon="circlex" label={t("back")} run={backToParent} />
                    </View>
                    <If when={globalSearchVisible()}>
                      <GlobalSearchInput />
                      <Input
                        testID="global-replace"
                        class={field}
                        placeholder={t("replace_with")}
                        value={globalReplace()}
                        onChange={(e) => globalReplace.set(e.value)}
                      />
                      <View class={wrap}>
                        <Action
                          label={t("regex")}
                          selected={globalRegex()}
                          run={() => searchOptions(!globalRegex(), caseSensitive())}
                        />
                        <Action
                          label={t("match_case")}
                          selected={caseSensitive()}
                          run={() => searchOptions(globalRegex(), !caseSensitive())}
                        />
                        <Action
                          primary
                          disabled={
                            busy() || !results()?.profiles.some((hit) => hit.type === "local")
                          }
                          label={t("replace_all_local_matches")}
                          run={() => replaceAll()}
                        />
                      </View>
                      <If when={replaceHistory().length > 0}>
                        <View class={wrap}>
                          <Each of={replaceHistory()}>
                            {(v) => <Action label={v()} run={() => globalReplace.set(v())} />}
                          </Each>
                        </View>
                      </If>
                      <If when={!globalQuery() && findHistory().length > 0}>
                        <View class={wrap}>
                          <Each of={findHistory()}>
                            {(q) => (
                              <Action
                                label={q().value}
                                run={() => {
                                  const saved = q();
                                  searchOptions(saved.regex, saved.caseSensitive);
                                  globalQuery.set(saved.value);
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      </If>
                      <Text class={muted}>
                        {searchError() ||
                          (globalQuery() && !results()
                            ? t("working")
                            : t("found") + (results()?.hits.length ?? 0) + t("profiles_alt"))}
                      </Text>
                      <If when={!!results()?.hits.length}>
                        <View class={row}>
                          <Action
                            label={t("previous")}
                            disabled={activeHit() === 0}
                            run={() => navigateHit(activeHit() - 1)}
                          />
                          <Text class={muted}>
                            {activeHit() + 1} / {results()!.hits.length}
                          </Text>
                          <Action
                            label={t("next")}
                            disabled={activeHit() + 1 >= results()!.hits.length}
                            run={() => navigateHit(activeHit() + 1)}
                          />
                        </View>
                      </If>
                      <If when={!!results()?.hits.length && !narrow()}>
                        <View class="flex-row items-center border-b border-border">
                          <Text testID="result-name" class={muted} style={{ width: resultWidth() }}>
                            {t("name")}
                          </Text>
                          <View
                            testID="resize-results"
                            {...resizeResult.panHandlers}
                            class="w-3 h-7 items-center justify-center hover:bg-blue-500/30"
                            style={{ cursor: "col-resize" }}
                          >
                            <View class="w-px h-5 bg-border" />
                          </View>
                          <Text class={muted}>{t("matched_text")}</Text>
                        </View>
                      </If>
                      <If when={results()}>
                        <List
                          ref={(r) => {
                            revealHit = (i) => r.scrollToIndex({ index: i, viewPosition: 0.5 });
                          }}
                          each={results()!.hits}
                          viewport="parent"
                          estimatedItemSize={narrow() ? 74 : 54}
                          keyExtractor={(_, i) => String(i)}
                        >
                          {(hit, i) => (
                            <View
                              class={
                                "gap-1 border-b border-border py-2" +
                                (i() === activeHit() ? " bg-blue-500/15" : "")
                              }
                            >
                              <View class="flex-row items-center gap-2">
                                <View
                                  class={narrow() ? "flex-1" : ""}
                                  style={{
                                    width: narrow() ? undefined : resultWidth(),
                                  }}
                                >
                                  <Action
                                    disabled={busy()}
                                    icon={symbols[hit().type]}
                                    label={
                                      hit().title +
                                      " · " +
                                      (hit().anchor.line + 1) +
                                      ":" +
                                      (hit().anchor.column + 1)
                                    }
                                    run={() => {
                                      guard(async () => {
                                        const match = hit(),
                                          search = results()!;
                                        const saved = state().entries[match.id];
                                        await open(match.id);
                                        const target =
                                          content() === saved
                                            ? match
                                            : draftMatch(saved, content(), search.re, match);
                                        if (!target)
                                          throw Error(
                                            t("apply_or_discard_the_draft") + match.title,
                                          );
                                        query.set(globalQuery());
                                        regex.set(globalRegex());
                                        editorCase.set(caseSensitive());
                                        setEditorFind(true);
                                        requestAnimationFrame(() =>
                                          editor?.setSelections([
                                            {
                                              anchor: target.anchor,
                                              head: target.head,
                                            },
                                          ]),
                                        );
                                      });
                                    }}
                                  />
                                </View>
                                <If when={!narrow()}>
                                  <Text class={muted + " flex-1 pl-1"} style={{ numberOfLines: 2 }}>
                                    {hit().excerpt}
                                  </Text>
                                </If>
                                <If when={hit().type === "local"}>
                                  <Action
                                    label={t("replace_one")}
                                    disabled={busy()}
                                    run={() => replaceAll(hit().id, hit().index, hit().length)}
                                  />
                                </If>
                              </View>
                              <If when={narrow()}>
                                <Text class={muted}>{hit().excerpt}</Text>
                              </If>
                            </View>
                          )}
                        </List>
                      </If>
                    </If>
                    <If when={page() === "settings"}>
                      <View class={section}>
                        <View class={wrap}>
                          <Text class="flex-1 text-sm text-foreground">{t("language")}</Text>
                          <LanguageOptions />
                        </View>
                        <View class={wrap}>
                          <Text class="text-sm text-foreground mr-auto">{t("appearance")}</Text>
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
                                  savePreference("theme", option());
                                }}
                              />
                            )}
                          </Each>
                        </View>
                      </View>
                      <View class={section}>
                        <Text class={heading}>{t("profiles")}</Text>
                        <Each
                          of={
                            [
                              "single",
                              "multi_chose_folder_switch_all",
                              "dedup",
                              "overwrite",
                            ] as const
                          }
                        >
                          {(k) => {
                            const label = () =>
                              k() === "single"
                                ? t("single_choice_by_default")
                                : k() === "multi_chose_folder_switch_all"
                                  ? t("switch_all")
                                  : k() === "dedup"
                                    ? t("remove_duplicate_records_when_merging")
                                    : t("overwrite_the_entire_hosts_file");
                            return (
                              <View class={row}>
                                <Toggle
                                  label={label()}
                                  disabled={busy()}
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
                                <Text class="flex-1 text-sm text-foreground">{label()}</Text>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                      <If when={isAvailable}>
                        <View class={section}>
                          <Text class={heading}>SwitchHosts</Text>
                          <View class={row}>
                            <Toggle
                              disabled={busy()}
                              label={t("launch_at_login")}
                              value={login()}
                              change={(on) =>
                                guard(async () => {
                                  await Application.setLaunchAtLogin(on);
                                  login.set(await Application.launchAtLogin());
                                })
                              }
                            />
                            <Text class="text-sm text-foreground">
                              {t("launch_the_desktop_app_at")}
                            </Text>
                          </View>
                          <Each of={desktopKeys}>
                            {(key) => (
                              <View class={row}>
                                <Toggle
                                  label={prefLabel(key())}
                                  value={desktopPrefs[key()]()}
                                  disabled={key() === "lightweight" && !stay()}
                                  change={(v) => setDesktopPref(key(), v).catch(localFailure())}
                                />
                                <Text class="flex-1 text-sm text-foreground">
                                  {prefLabel(key())}
                                </Text>
                              </View>
                            )}
                          </Each>
                          <Action
                            disabled={busy()}
                            label={t("check_update")}
                            run={() => guard(() => checkUpdate(true))}
                          />
                          <If when={release()}>
                            <Action
                              label={
                                t(release()?.canInstall ? "install" : "download") +
                                " " +
                                release()?.tag
                              }
                              run={getUpdate}
                            />
                          </If>
                        </View>
                      </If>
                      <View class={section}>
                        <Text class={heading}>{t("subscriptions_and_dns")}</Text>
                        <View class={row}>
                          <Toggle
                            label={t("refresh_on_startup")}
                            value={startup.value()}
                            change={(v) => startup.set(v)}
                          />
                          <Text class="flex-1 text-sm text-foreground">
                            {t("refresh_authorized_sources_when_the")}
                          </Text>
                        </View>
                        <Text class={muted}>{t("optional_http_https_socks5_proxy")}</Text>
                        <Input
                          class={field}
                          accessibilityLabel={t("optional_http_https_socks5_proxy")}
                          value={proxy.value()}
                          onChange={(e) => proxy.set(e.value)}
                        />
                        <Text class={muted}>DNS</Text>
                        <View class={wrap}>
                          <Each of={["alidns", "dnspod", "cloudflare", "google", "custom"]}>
                            {(id) => (
                              <Action
                                label={
                                  id() === "custom"
                                    ? t("custom")
                                    : (state().providers[id()] ?? id())
                                }
                                selected={provider.value() === id()}
                                run={() => provider.set(id())}
                              />
                            )}
                          </Each>
                        </View>
                        <If when={provider.value() === "custom"}>
                          <Input
                            class={field}
                            placeholder={t("doh_json_url_containing_domain")}
                            value={custom.value()}
                            onChange={(e) => custom.set(e.value)}
                          />
                        </If>
                        <If when={networkFields.some((field) => field.pending() !== undefined)}>
                          <Action
                            label={t("restore_edits")}
                            run={() => networkFields.forEach((field) => field.restore())}
                          />
                        </If>
                        <Action
                          primary
                          disabled={busy()}
                          label={t("save_network_settings")}
                          icon="save"
                          run={() =>
                            run("network", {
                              ...networkBase,
                              proxy: proxy.value(),
                              dns: provider.value(),
                              custom: custom.value(),
                              startup: startup.value(),
                            })
                          }
                        />
                      </View>
                      <If when={!browser}>
                        <View class={section}>
                          <Text class={heading}>Web</Text>
                          <If when={!browser && !webScope()}>
                            <Action
                              icon="sync"
                              disabled={busy()}
                              label={t("sync") + " · " + t("web_control")}
                              run={() => guard(() => webSettings("read"))}
                            />
                          </If>
                          <If when={!browser && !!webScope()}>
                            <View class={row}>
                              <Toggle
                                label={t("web_control")}
                                value={webUrls().length > 0}
                                disabled={busy()}
                                change={(on) => guard(() => webSettings(on ? "start" : "stop"))}
                              />
                              <Text class="text-sm text-foreground">{t("web_control")}</Text>
                            </View>
                            <View class={row}>
                              <Text class={muted}>{t("port")}</Text>
                              <Input
                                class={field + " flex-1"}
                                value={webPort()}
                                onChange={(e) => webPort.set(e.value)}
                              />
                              <If when={webUrls().length > 0}>
                                <Action
                                  disabled={busy()}
                                  label={t("web_save")}
                                  run={() => guard(() => webSettings("start"))}
                                />
                              </If>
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
                                disabled={busy()}
                                label={t("web_save")}
                                run={() => guard(() => webSettings("save"))}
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
                                  disabled={busy()}
                                  label={t("copy_web_access_code")}
                                  icon="copy"
                                  run={() => copy(webCode())}
                                />
                              </If>
                            </If>
                          </If>
                        </View>
                      </If>
                      <If when={isAvailable}>
                        <If when={!sandbox()}>
                          <View class={section}>
                            <Text class={heading}>{t("post_apply_command")}</Text>
                            <Text class={muted}>{t("command_hint")}</Text>
                            <Input
                              class={field}
                              placeholder={t("post_apply_command")}
                              value={command()}
                              onChange={(e) => command.set(e.value)}
                            />
                            <Action
                              disabled={busy()}
                              label={t("save_command")}
                              run={() => {
                                const value = command();
                                proceed = () =>
                                  guard(async () => {
                                    await request("", {
                                      action: "saveCommand",
                                      command: value,
                                    });
                                    messages.notify(t("saved"));
                                  });
                                confirm.set(t("command_hint") + " · " + value + "?");
                              }}
                            />
                          </View>
                        </If>
                      </If>
                      <View class={section}>
                        <Text class={heading}>{t("switchhosts_v5_backups")}</Text>
                        <Text class={muted}>{t("imports_start_disabled_refresh_remote")}</Text>
                        <View class={wrap}>
                          <Action
                            disabled={busy()}
                            icon="download"
                            label={t("export")}
                            run={exportData}
                          />
                          <If when={isAvailable}>
                            <Action
                              disabled={busy()}
                              icon="fileup"
                              label={t("choose_file")}
                              run={() =>
                                guard(async () => {
                                  const revision = backupRevision;
                                  const f = await FileDialog.openFile();
                                  if (f) acceptBackup(revision, await fs.readFile(f, "utf8"), f);
                                })
                              }
                            />
                          </If>
                          <Action
                            disabled={busy() || !backup()}
                            icon="copy"
                            label={t("copy_json")}
                            run={() => copy(backup())}
                          />
                        </View>
                        <View class={row}>
                          <Input
                            class={field + " flex-1"}
                            testID="backup-url"
                            placeholder={t("backup_url")}
                            value={backupUrl()}
                            onChange={(e) => {
                              backupRevision++;
                              backupUrl.set(e.value);
                            }}
                          />
                          <Action
                            disabled={busy() || !backupUrl().trim()}
                            label={t("fetch_backup")}
                            run={previewUrl}
                          />
                        </View>
                        <Input
                          class={field + " h-40"}
                          multiline
                          placeholder={t("paste_backup_json")}
                          testID="backup-json"
                          value={backup()}
                          onChange={(e) => {
                            backupRevision++;
                            backup.set(e.value);
                            backupName.set("");
                          }}
                        />
                        <Action
                          primary
                          disabled={busy() || !backup().trim()}
                          label={t("preview_import")}
                          run={previewImport}
                        />
                        <If when={isAvailable}>
                          <Text class={muted}>{t("data_dir") + " · " + dataDir()}</Text>
                          <View class={wrap}>
                            <Action
                              disabled={busy()}
                              label={t("legacy_data")}
                              run={() => directory("legacy")}
                            />
                            <If when={!fixedDir()}>
                              <Action
                                disabled={busy()}
                                label={t("copy_data")}
                                run={() => directory("copy")}
                              />
                              <Action
                                disabled={busy()}
                                label={t("open_data")}
                                run={() => directory("open")}
                              />
                            </If>
                          </View>
                        </If>
                      </View>
                      <Each of={legacyDrafts()}>
                        {(k) => (
                          <View class={row}>
                            <Text class={muted}>
                              {t("legacy_draft")} · {k().slice(6)}
                            </Text>
                            <Action
                              disabled={busy()}
                              label={t("copy_alt")}
                              run={() => guard(() => copyDraft(k()))}
                            />
                            <Action
                              disabled={busy()}
                              label={t("restore")}
                              run={() => {
                                const source = k();
                                proceed = () => guard(() => recoverDraft(source));
                                confirm.set(
                                  t("restore") +
                                    " · " +
                                    source.slice(6) +
                                    " → " +
                                    (dataDir() || state().draftScope) +
                                    "?",
                                );
                              }}
                            />
                          </View>
                        )}
                      </Each>
                      <If when={browser}>
                        <Action
                          label={t("disconnect")}
                          run={() => {
                            sessionVersion++;
                            resetViewer();
                            clearBackup();
                            workspace.invalidate();
                            legacyDrafts.set([]);
                            releaseBusy();
                            polling = false;
                            suspendAutoSave();
                            token.set("");
                            connected.set(false);
                            confirm.set("");
                            proceed = () => {};
                            messages.clear();
                            pollError = "";
                            panel("editor");
                          }}
                        />
                      </If>
                    </If>
                    <If when={page() === "import"}>
                      <Text class={muted}>{t("folders_include_their_children_and")}</Text>
                      <If when={missingMembers().length > 0}>
                        <View class={row}>
                          <Toggle
                            disabled={busy()}
                            label={t("skip_missing_members")}
                            value={skipMissing()}
                            change={(on) => skipMissing.set(on)}
                          />
                          <Text>{t("skip_missing_members")}</Text>
                        </View>
                        <Text class={muted}>{missingLabels().join("\n")}</Text>
                      </If>
                      <View class={row}>
                        <Action
                          disabled={busy()}
                          label={t("select_all")}
                          run={() => selectedImports.set(preview()!.root.flatMap(leaves))}
                        />
                        <Action
                          disabled={busy()}
                          label={t("clear_selection")}
                          run={() => selectedImports.set([])}
                        />
                      </View>
                      <Each of={incoming()}>
                        {(n) => (
                          <View class={wrap} style={{ paddingLeft: treeIndent(n().depth) }}>
                            <Toggle
                              checkbox
                              disabled={busy()}
                              partial={
                                leaves(n()).some((id) => importIds().has(id)) &&
                                !leaves(n()).every((id) => importIds().has(id))
                              }
                              label={n().title}
                              value={leaves(n()).every((id) => importIds().has(id))}
                              change={(on) => selectIncoming(n(), on)}
                            />

                            <If when={currentTitles().has(n().title)}>
                              <Text class={muted}>{t("same_name")}</Text>
                            </If>
                            <If when={sameContent(n().id)}>
                              <Text class={muted}>{t("same_text")}</Text>
                            </If>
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
                      <View class={wrap}>
                        <Action
                          disabled={busy()}
                          label={t("merge_into_root")}
                          selected={!replacing() && !destination() && !newFolder().trim()}
                          run={() => {
                            replacing.set(false);
                            newFolder.set("");
                            destination.set("");
                          }}
                        />
                        <Each of={rows().filter((n) => n.type === "folder")}>
                          {(f) => (
                            <Action
                              disabled={busy()}
                              label={f().title}
                              icon="folder"
                              selected={!replacing() && destination() === f().id}
                              run={() => {
                                newFolder.set("");
                                destination.set(f().id);
                                replacing.set(false);
                              }}
                            />
                          )}
                        </Each>
                        <Action
                          disabled={busy()}
                          label={t("replace_all_profiles")}
                          selected={replacing()}
                          run={() => {
                            newFolder.set("");
                            destination.set("");
                            replacing.set(true);
                          }}
                        />
                      </View>
                      <Input
                        class={field}
                        testID="import-folder"
                        readonly={busy()}
                        placeholder={t("new_folder")}
                        value={newFolder()}
                        onChange={(e) => {
                          newFolder.set(e.value);
                          destination.set("");
                          replacing.set(false);
                        }}
                      />
                      <Text class={muted}>
                        {t("imported_count") +
                          " " +
                          incoming().filter((n) => leaves(n).some((id) => importIds().has(id)))
                            .length +
                          " · " +
                          t("move_to_trash") +
                          " " +
                          (replacing() ? rows().length : 0)}
                      </Text>
                      <If when={replacing()}>
                        <Text class={muted}>
                          {rows()
                            .map((n) => n.title)
                            .join(", ")}
                        </Text>
                      </If>
                      <If when={!selectedImports().length}>
                        <Text class={muted}>{t("select_import")}</Text>
                      </If>
                      <Action
                        primary
                        disabled={!selectedImports().length || needsApproval() || busy()}
                        label={replacing() ? t("replace_with_import") : t("merge_import")}
                        run={commitImport}
                      />
                    </If>
                    <If when={page() === "history"}>
                      <Text class={muted}>{t("save_snapshots_before_writing_keep")}</Text>
                      <View class={row}>
                        <Toggle
                          label={t("record_history")}
                          value={!state().no_history}
                          disabled={busy()}
                          change={(v) => run("recording", { disabled: !v })}
                        />
                        <Text class="text-sm text-foreground">{t("record_history")}</Text>
                      </View>
                      <View class={row}>
                        <Input
                          class={field + " flex-1"}
                          testID="history-limit"
                          value={limit.value()}
                          onChange={(e) => limit.set(e.value)}
                        />
                        <Action disabled={busy()} label={t("save_limit")} run={() => saveLimit()} />
                      </View>
                      <If when={limit.pending() !== undefined}>
                        <Action label={t("restore_edits")} run={limit.restore} />
                      </If>
                      <If when={historySelection().length > 0}>
                        <Action
                          disabled={busy()}
                          label={t("delete") + " · " + historySelection().length}
                          run={() =>
                            run("deleteHistory", {
                              indices: historySelection(),
                            })
                          }
                        />
                      </If>
                      <Each of={state().history}>
                        {(h, i) => (
                          <View class={wrap}>
                            <Toggle
                              disabled={busy()}
                              checkbox
                              label={h().date}
                              value={historySelection().includes(i())}
                              change={(on) =>
                                historySelection.update((ids) =>
                                  on ? [...ids, i()] : ids.filter((id) => id !== i()),
                                )
                              }
                            />
                            <Action
                              disabled={busy()}
                              label={new Date(h().date).toLocaleString()}
                              icon="history"
                              run={() =>
                                choose({
                                  view: "history",
                                  date: h().date,
                                  text: h().text,
                                })
                              }
                            />
                            <Action
                              disabled={busy()}
                              label={t("delete")}
                              icon="trash"
                              run={() => run("deleteHistory", { index: i() })}
                            />
                          </View>
                        )}
                      </Each>
                      <Action
                        disabled={busy()}
                        icon="trash"
                        label={t("clear_history")}
                        run={() => run("clearHistory")}
                      />
                      <If when={state().commands.length > 0}>
                        <Text class={heading}>{t("post_apply_command")}</Text>

                        <Each of={state().commands}>
                          {(c, i) => (
                            <View class={row}>
                              <Text class="flex-1 text-sm text-foreground">
                                {new Date(c().add_time_ms).toLocaleString()} ·{" "}
                                {c().success ? t("success") : t("failed")} {c().stdout} {c().stderr}
                              </Text>
                              <Action
                                disabled={busy()}
                                icon="trash"
                                label={t("delete")}
                                run={() => run("deleteCommand", { index: i() })}
                              />
                            </View>
                          )}
                        </Each>
                        <Action
                          disabled={busy()}
                          label={t("clear_command_history")}
                          run={() => run("clearCommands")}
                        />
                      </If>
                    </If>
                  </View>
                </Scroll>
              </If>
            </View>
          </If>
          <If when={detailsVisible()}>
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
              <View class="gap-2 p-3">
                <Text class={heading}>{title()}</Text>
                <Text class={muted}>{infoItem() ? t(infoItem()!.type) : state().path}</Text>
                <If when={infoItem()?.type !== "folder" && infoItem()?.type !== "group"}>
                  <Text class={muted}>
                    {t("rules")} · {rules()}
                  </Text>
                </If>
                <If when={specialView() === "system"}>
                  <Text class={muted}>
                    {state().overwrite ? t("overwrite") : t("append")} ·{" "}
                    {rows().filter((n) => n.on).length} {t("active")}
                  </Text>
                  <Action
                    menu
                    icon="history"
                    label={t("history")}
                    disabled={panelBlocked()}
                    run={() => panel("history")}
                  />
                </If>
                <If when={trashed()}>
                  <Action
                    disabled={busy()}
                    menu
                    icon="rotateccw"
                    label={t("restore")}
                    run={() => run("restore")}
                  />
                  <Action
                    disabled={busy()}
                    menu
                    icon="trash"
                    label={t("delete_forever")}
                    run={() => run("purge")}
                  />
                </If>
                <If when={selected()}>
                  <View class={row}>
                    <ProfileToggle item={selected()!} label={title()} />
                    <Text class={muted}>{selected()?.on ? t("enabled") : t("disabled")}</Text>
                  </View>
                  <Action
                    disabled={busy()}
                    menu
                    icon="pencil"
                    label={t("edit")}
                    run={() => form(selected())}
                  />
                  <If when={selected()?.type === "remote"}>
                    <Text class={muted}>
                      {selected()?.source === "domain"
                        ? domainNames(selected()).join("\n")
                        : selected()?.url}
                    </Text>
                    <Text class={muted}>
                      {t("auto_refresh")} · {autoRefreshLabel()}
                    </Text>
                    <Each of={domainNames(selected())}>
                      {(domain) => {
                        const result = () =>
                          selected()?.domain_results?.find((r) => domainKey(r.domain) === domain());
                        return (
                          <View class="gap-1">
                            <Text class="text-sm text-foreground">
                              {domain() +
                                " · " +
                                t(
                                  result()?.status === "stale" && result()?.error
                                    ? "stale_failed"
                                    : (result()?.status ?? "unresolved"),
                                )}
                            </Text>
                            <Text class={muted}>
                              {[
                                result()?.ips?.join(", "),
                                result()?.last_success,
                                dnsErrorMessage(result()),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                    <Text class={muted}>{selected()?.last_refresh ?? t("never_refreshed")}</Text>
                    <If
                      when={
                        selected()?.last_attempt &&
                        selected()?.last_attempt !== selected()?.last_refresh
                      }
                    >
                      <Text class={muted}>
                        {t("last_attempt")} {selected()?.last_attempt}
                      </Text>
                    </If>
                    <Action
                      menu
                      icon="sync"
                      label={t("refresh")}
                      disabled={busy() || !canRefresh(selected())}
                      run={() => run("refresh")}
                    />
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
                          disabled={busy()}
                          menu
                          icon="file"
                          label={rows().find((n) => n.id === id())?.title ?? id()}
                          run={() => {
                            if (rows().some((n) => n.id === id())) choose(id());
                          }}
                        />
                      )}
                    </Each>
                  </If>
                  <Action
                    disabled={busy()}
                    menu
                    icon="upArrow"
                    label={t("up")}
                    run={() => run("up")}
                  />
                  <Action
                    disabled={busy()}
                    menu
                    icon="downArrow"
                    label={t("down")}
                    run={() => run("down")}
                  />
                  <Action
                    disabled={busy()}
                    menu
                    icon="copy"
                    label={t("duplicate")}
                    run={() => form(selected(), true)}
                  />
                  <Action
                    disabled={busy()}
                    menu
                    icon="trash"
                    label={t("move_to_trash")}
                    run={() => trashRows(key(), [key()])}
                  />
                </If>
                <View class="border-t border-border" />
                <Action
                  disabled={busy()}
                  menu
                  icon="copy"
                  label={t("copy_alt")}
                  run={() => copy(content())}
                />
                <Action
                  menu
                  icon="search"
                  disabled={folderSelected()}
                  selected={findVisible()}
                  label={t("find")}
                  run={setEditorFind}
                />
                <Action
                  disabled={busy()}
                  menu
                  icon="list"
                  selected={batch()}
                  label={t("select")}
                  run={() => {
                    const start = !batch();
                    if (start) showProfiles();
                    resetSelection(start);
                  }}
                />
                <If when={rows().some((n) => n.type === "remote")}>
                  <Action
                    menu
                    icon="globe"
                    label={t("refresh_all")}
                    disabled={busy() || !refreshableIds().size}
                    run={() => refreshAll()}
                  />
                </If>
              </View>
            </Scroll>
          </If>
        </View>
        <If when={workspace.ready() && workspace.damagedHistory().length > 0}>
          <View class="flex-row items-center gap-2 px-3 bg-muted">
            <Glyph icon="warning" />
            <Action
              icon="sync"
              disabled={busy()}
              label={t("reset_search_history")}
              run={() => guard(workspace.resetHistory)}
            />
          </View>
        </If>
        <If when={workspace.failure()}>
          <View class="flex-row items-center gap-2 px-3 bg-muted">
            <Glyph icon="warning" />
            <Text class="flex-1 text-sm text-foreground">
              {t("migration_failed")} · {workspace.failure()}
            </Text>
          </View>
        </If>
        <If when={problem()}>
          {(issue) => (
            <View class="bg-muted flex-row items-center px-3 gap-2">
              <Glyph icon="warning" />
              <Text class="flex-1 text-sm text-foreground">{issue().reason}</Text>
              <Action
                icon="search"
                disabled={busy()}
                label={t("find") + " · " + rows().find((n) => n.id === issue().id)?.title}
                run={() => {
                  cancelBlurSave();
                  guard(() => open(issue().id));
                }}
              />
              <If when={key() === issue().id}>
                <Action
                  disabled={busy()}
                  icon="copy"
                  label={t("copy_alt")}
                  run={() => guard(() => copyDraft(draftKey(), draft()))}
                />
              </If>
            </View>
          )}
        </If>
        <If when={page() !== "form" && !editorVisible() && !confirm()}>
          <MessageToast center={messages} inline />
        </If>
        <View class="h-9 bg-muted/50 flex-row items-center px-3 gap-2">
          <If when={!narrow() && !collapsed()}>
            <View style={{ width: listWidth() + 26 }} />
          </If>
          <Text style={{ numberOfLines: 1 }} class="flex-1 text-xs text-muted-foreground">
            {content().split("\n").length} {t("lines")} {content().length} {t("characters")}{" "}
          </Text>
          <If when={!!draft()}>
            <If
              when={narrow()}
              else={
                <Action compact disabled={busy()} label={t("pending")} run={() => run("save")} />
              }
            >
              <Tool
                small
                disabled={busy()}
                icon="save"
                label={t("pending")}
                run={() => run("save")}
              />
            </If>
          </If>
          <If when={!!draft() || damaged() === draftKey()}>
            <Tool
              disabled={busy()}
              small
              icon="rotateccw"
              label={t("discard_draft")}
              run={() => {
                if (busy()) return;
                cancelBlurSave();
                const check = localTask();
                const current = draft(),
                  scope = draftKey();
                proceed = () =>
                  guard(async () => {
                    if (scope === draftKey() && current === draft()) {
                      await discard();
                      check();
                      loadedDraft.set(scope);
                    }
                  });
                confirm.set(t("discard_draft") + "?");
              }}
            />
          </If>
          <If when={previewVisible()}>
            <If
              when={narrow()}
              else={
                <Action compact disabled={busy()} label={t("reapply")} run={() => run("apply")} />
              }
            >
              <Tool
                small
                disabled={busy()}
                icon="rotateccw"
                label={t("reapply")}
                run={() => run("apply")}
              />
            </If>
          </If>
          <If when={!state().inSync && rows().some((n) => n.on)}>
            <Text
              class={muted + " shrink"}
              style={{ numberOfLines: 1 }}
              accessibilityLabel={t("out_of_sync")}
            >
              {t("out_of_sync")}
            </Text>
          </If>
          <If when={page() === "editor"}>
            <Tool
              small
              icon="search"
              label={t("find")}
              disabled={folderSelected()}
              selected={findVisible()}
              run={setEditorFind}
            />
            <Tool
              disabled={busy()}
              small
              icon="copy"
              label={t("copy_alt")}
              run={() => copy(content())}
            />
          </If>
          <Tool disabled={busy()} small icon="sync" label={t("sync")} run={() => run("state")} />
        </View>
      </If>
      <If when={page() === "form"}>
        <Dialog
          animation="fade"
          accessibilityLabel={editing() ? t("edit_profile") : t("new_profile")}
          backdropClass="bg-black/25"
          class="absolute right-0 top-0 h-full bg-background shadow-xl"
          style={{ width: Math.min(540, windowSize().width) }}
          closeOnEscape={!formLocked()}
          closeOnBackdropPress={!formLocked()}
          closeOnSwipe={!formLocked()}
          onOpenChange={closeForm}
        >
          <View class="flex-row items-center gap-2 border-b border-border px-5 py-4">
            <Glyph icon={editing() ? "pencil" : "plus"} />
            <Text class="flex-1 text-lg font-semibold text-foreground">
              {editing() ? t("edit_profile") : t("new_profile")}
            </Text>
            <Tool label={t("back")} icon="circlex" run={closeForm} />
          </View>
          <View class="flex-1">
            <Scroll testID="profile-fields" class="flex-1">
              <View class="gap-3 p-5">
                <If when={!editing()}>
                  <View class={wrap}>
                    <Each of={kinds}>
                      {(option) => (
                        <Action
                          disabled={formLocked()}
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
                  readonly={formLocked()}
                  class={field}
                  autoFocus
                  placeholder={t("name")}
                  value={name()}
                  onChange={(e) => name.set(e.value)}
                />
                <If when={kind() === "remote"}>
                  <View class={wrap}>
                    <Action
                      disabled={formLocked()}
                      label={t("subscription_url")}
                      selected={!domain()}
                      run={() => domain.set(false)}
                    />
                    <Action
                      disabled={formLocked()}
                      label={t("dns_lookup")}
                      selected={domain()}
                      run={() => domain.set(true)}
                    />
                  </View>
                  <If
                    when={domain()}
                    else={
                      <View class="gap-3">
                        <Input
                          readonly={formLocked()}
                          class={field}
                          placeholder="https://example.org/hosts"
                          value={url()}
                          onChange={(e) => url.set(e.value)}
                        />
                        <Input
                          readonly={formLocked()}
                          class={field + " h-20"}
                          multiline
                          placeholder={t("custom_ca_certificate_pem_optional")}
                          value={pem()}
                          onChange={(e) => pem.set(e.value)}
                        />
                        <View class={row}>
                          <Toggle
                            disabled={formLocked()}
                            label={t("ignore_certificate_errors")}
                            value={insecure()}
                            change={(v) => insecure.set(v)}
                          />
                          <Text class="flex-1 text-sm text-orange-700 dark:text-orange-300">
                            {t("ignore_certificate_errors_for_this")}
                          </Text>
                        </View>
                      </View>
                    }
                  >
                    <Input
                      readonly={formLocked()}
                      class={field + " h-36"}
                      multiline
                      placeholder={t("one_domain_or_url_per")}
                      value={domainList()}
                      onChange={(e) => domainList.set(e.value)}
                    />
                    <If when={parsedDomains().duplicates > 0}>
                      <Text class={muted}>
                        {t("domain_duplicates").replace("{0}", String(parsedDomains().duplicates))}
                      </Text>
                    </If>
                    <If when={parsedDomains().normalized > 0}>
                      <Text class={muted}>
                        {t("domain_normalized").replace("{0}", String(parsedDomains().normalized))}
                      </Text>
                    </If>
                    <If when={parsedDomains().overLimit}>
                      <Text class="text-sm text-red-600">
                        {t("domain_limit_exceeded").replace("{0}", String(MAX_DOMAINS))}
                      </Text>
                    </If>
                    <If when={validateDomains()}>
                      <If when={!domainList().trim() && !keepEmptyDomains()}>
                        <Text class="text-sm text-red-600">{t("domain_list_empty")}</Text>
                      </If>
                      <Each of={parsedDomains().errors}>
                        {(error) => (
                          <Text class="text-sm text-red-600">
                            {t("domain_line_error")
                              .replace("{0}", String(error().line))
                              .replace("{1}", () => error().value)}
                          </Text>
                        )}
                      </Each>
                    </If>
                  </If>
                  <Text class={muted}>{t("refresh_interval_in_seconds_0")}</Text>
                  <Input
                    readonly={formLocked()}
                    class={field}
                    value={interval()}
                    onChange={(e) => interval.set(e.value)}
                  />
                </If>
                <If when={kind() === "folder"}>
                  <View class={wrap}>
                    <Each of={[t("inherit"), t("single"), t("select")]}>
                      {(t, i) => (
                        <Action
                          disabled={formLocked()}
                          label={t()}
                          selected={mode() === i()}
                          run={() => mode.set(i())}
                        />
                      )}
                    </Each>
                  </View>
                </If>
                <If when={kind() === "group"}>
                  <Text class={muted}>{t("group_members_merge_in_selection")}</Text>
                  <Each
                    of={rows().filter((r) => r.type !== "folder" && !blockedMembers().has(r.id))}
                  >
                    {(r) => (
                      <View class={row}>
                        <Toggle
                          checkbox
                          disabled={formLocked()}
                          label={r().title}
                          value={members().includes(r().id)}
                          change={(on) =>
                            members.update((m) =>
                              on ? [...m, r().id] : m.filter((x) => x !== r().id),
                            )
                          }
                        />
                        <Text class="text-foreground">{r().title}</Text>
                      </View>
                    )}
                  </Each>
                </If>
                <Text class={muted}>{t("parent_folder")}</Text>
                <View class={wrap}>
                  <Action
                    disabled={formLocked()}
                    label={t("root")}
                    selected={!parent()}
                    run={() => parent.set("")}
                  />
                  <Each of={rows().filter((r) => r.type === "folder" && r.id !== editing())}>
                    {(r) => (
                      <Action
                        disabled={formLocked()}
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
            <MessageToast center={messages} inline />
          </View>
          <View class="flex-row flex-wrap items-center justify-end gap-2 p-4 border-t border-border">
            <If when={editing()}>
              <Action
                disabled={formLocked()}
                icon="trash"
                label={t("move_to_trash")}
                run={() => {
                  panel("editor");
                  trashRows(editing(), [editing()]);
                }}
              />
            </If>
            <View class="flex-1" />
            <View class={wrap}>
              <Action disabled={formLocked()} label={t("cancel")} run={closeForm} />
              <Action disabled={formLocked()} primary label={t("save_profile")} run={submit} />
            </View>
          </View>
        </Dialog>
      </If>
      <If when={confirm()}>
        <Dialog
          role="alertdialog"
          backdropClass="bg-black/30"
          animation="fade"
          class="m-auto rounded-xl border border-border bg-background p-5 gap-5 shadow-lg"
          style={{ width: Math.min(400, windowSize().width - 24) }}
          backdropTestID="confirm-backdrop"
          closeOnEscape={!busy()}
          closeOnBackdropPress={!busy()}
          closeOnSwipe={!busy()}
          onOpenChange={() => {
            if (!busy()) confirm.set("");
          }}
        >
          <Text class="text-foreground">{confirm()}</Text>
          <View class="flex-row flex-wrap justify-end gap-2">
            <Action disabled={busy()} label={t("cancel")} run={() => confirm.set("")} />
            <Action
              primary
              disabled={busy()}
              label={t("confirm_action")}
              run={() => {
                if (!confirm() || busy()) return;
                const action = proceed;
                if (action !== confirmLimit) {
                  proceed = () => {};
                  confirm.set("");
                }
                action();
              }}
            />
          </View>
        </Dialog>
      </If>
      <If when={!connected() && !confirm()}>
        <MessageToast center={messages} />
      </If>
      <MessageList center={messages} />
    </View>
  );
}
mount(App);
