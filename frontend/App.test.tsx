import { expect, open, test } from "nsh/test";
import { createWorkspace } from "./workspace";
import { createWebSettings } from "./webSettings";
import {
  createDraftStore,
  draftConflicts,
  acknowledgeDraft,
  parseDraft,
  sameDraft,
} from "./drafts";
import {
  draftStorageKey,
  domainNames,
  refreshBlock,
  draftMatch,
  lineEdits,
  searchIndex,
  replaceAt,
  selectImports,
  leaves,
  afterTrash,
  commentLinks,
  flatten,
  groupText,
  highlights,
  type Item,
  type Snapshot,
} from "./hosts";

test("directory switch isolates web settings until a retry succeeds", async () => {
  let scope = "a",
    broken = true;
  const writes: unknown[] = [];
  const form = createWebSettings(
    () => scope,
    async (req) => {
      if (req.settings) writes.push(req);
      if (scope === "b" && broken) throw Error("broken settings");
      return {
        port: scope === "a" ? 50761 : 50762,
        hosts: scope + ".test",
        allow: scope + ".client",
        custom: false,
        urls: [],
      };
    },
  );
  await form.update("read");
  form.passwords.set(["do-not-copy"]);
  scope = "b";
  form.clearWebSettings();
  expect(await form.update("read").catch(String)).toContain("broken settings");
  expect(form.webScope()).toBe("");
  expect(form.webHosts()).toBe("");
  expect(form.webAllow()).toBe("");
  expect(form.passwords()).toEqual([""]);
  await form.update("start").catch(() => {});
  expect(writes.length).toBe(0);
  broken = false;
  await form.update("read");
  await form.update("start");
  expect(writes).toMatchObject([
    {
      draftScope: "b",
      settings: { allow: "b.client", hosts: "b.test", port: 50762 },
    },
  ]);
  expect(JSON.stringify(writes).includes("do-not-copy")).toBe(false);
});

test("running Web port updates never submit or discard hidden edits", async () => {
  const requests: unknown[] = [];
  const form = createWebSettings(
    () => "one",
    async (req) => {
      requests.push(req);
      return {
        port: 50761,
        hosts: "active",
        allow: "client",
        custom: true,
        urls: req.enabled ? ["http://localhost"] : [],
      };
    },
  );
  await form.update("read");
  const start = form.update("start");
  form.webHosts.set("unsaved");
  form.webAllow.set("pending");
  form.passwords.set(["secret"]);
  await start;
  form.webPort.set("50762");
  await form.update("start");
  expect(requests[2]).toEqual({
    action: "webControl",
    enabled: true,
    draftScope: "one",
    settings: { port: 50762 },
  });
  await form.update("stop");
  expect(form.webHosts()).toBe("unsaved");
  expect(form.webAllow()).toBe("pending");
  expect(form.passwords()).toEqual(["secret"]);
});

test("Web settings responses preserve newer edits and clear only submitted passwords", async () => {
  const form = createWebSettings(
    () => "one",
    async () => ({
      port: 50761,
      hosts: "old.test",
      allow: "old.client",
      custom: true,
      urls: [],
    }),
  );
  await form.update("read");
  form.passwords.set(["first"]);
  const saving = form.update("save");
  form.webPort.set("50762");
  form.webHosts.set("new.test");
  form.webAllow.set("new.client");
  form.passwords.set(["second"]);
  await saving;
  expect(form.webPort()).toBe("50762");
  expect(form.webHosts()).toBe("new.test");
  expect(form.webAllow()).toBe("new.client");
  expect(form.passwords()).toEqual(["second"]);
  const next = form.update("save");
  form.resetPassword.set(true);
  await next;
  expect(form.resetPassword()).toBe(true);
  expect(form.passwords()).toEqual([""]);
  await form.update("save");
  expect(form.resetPassword()).toBe(false);
});

test("web requires an access code", async () => {
  const app = await open("./App.tsx", {
    platform: "web",
    locale: "zh-CN",
    width: 1050,
    height: 680,
  });
  await app.press("中文");
  await app.waitFor("连接本机服务");
  await app.waitFor("label:语言");
  expect(app.texts()).toContain("SwitchHosts");
});
test("language picker follows preferred translations and explicit changes", async () => {
  const app = await open("./App.tsx", {
    platform: "web",
    locale: "en-US",
    localeSettings: { languages: ["zh-CN", "en-US"] },
  });
  await app.waitFor("连接本机服务");
  await app.waitFor("简体中文");
  await app.press("EN");
  await app.waitFor("Connect to local service");
  await app.waitFor("English");
});
for (const locale of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW"]) {
  test("language picker matches login translation for " + locale, async () => {
    const app = await open("./App.tsx", { platform: "web", locale });
    const traditional = locale.startsWith("zh-Hant");
    expect(app.texts()).toContain(traditional ? "連線至本機服務" : "连接本机服务");
    expect(app.texts()).toContain(traditional ? "繁體中文" : "简体中文");
  });
}
test("group previews resolve cycles and each leaf once, even in collapsed folders", () => {
  const tree: Item[] = [
    {
      type: "folder",
      id: "folder",
      title: "folder",
      on: false,
      children: [{ id: "a", type: "local", title: "A", on: false }],
    },
    {
      type: "group",
      id: "g",
      title: "G",
      on: true,
      include: ["a", "g", "a", "missing"],
    },
  ];
  expect(flatten(tree, ["folder"]).length).toBe(2);
  expect(groupText("g", flatten(tree), { a: "::1 localhost" })).toBe("::1 localhost");
  expect(highlights("::1 localhost # local").length).toBe(2);
});

for (const platform of ["windows", "macos", "linux"] as const) {
  test("desktop skips web login without a host on " + platform, async () => {
    const app = await open("./App.tsx", { platform, locale: "en" });
    await app.waitFor("Sync");
    expect(app.texts().includes("Connect to local service")).toBe(false);
  });
}
function responseGate() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}
async function loggedIn(
  pending = false,
  rejectSave = false,
  options: {
    width?: number;
    height?: number;
    errorCode?: string;
    previewError?: boolean;
    content?: string;
    storage?: Record<string, string>;
    delay?: number;
    syncDelay?: number;
    changedOnSync?: boolean;
    snapshots?: Record<string, Partial<Snapshot>>;
    overwrite?: boolean;
    hold?: (action: string, count: number) => Promise<void> | undefined;
    poll?: () => void;
    scope?: () => string;
    emptyHistory?: () => boolean;
    conflict?: boolean;
    replaceConflict?: boolean;
    secondLocal?: boolean;
    extra?: Item[];
    trash?: Item[];
    purged?: () => boolean;
    previousScope?: string;
    missing?: [string, string][];
    imported?: boolean;
    legacyDomain?: boolean;
    remote?: Partial<Item>;
    standaloneWeb?: boolean;
    deleted?: boolean;
  } = {},
) {
  let serverRev = 2;
  let replacement: string | undefined;
  let newer = false,
    deleted = !!options.deleted;
  const requests: unknown[] = [];
  const app = await open("./App.tsx", {
    platform: "web",
    width: options.width ?? 1060,
    height: options.height ?? 700,
    locale: "en",
    storage: options.storage,
    network: {
      "POST http://127.0.0.1:*/api/login": () => ({ body: { token: "test" } }),
      "POST http://127.0.0.1:*/api": async (req) => {
        const action = JSON.parse(req.body!);
        const delayedPoll = action.action === "state" && action.rev !== undefined && !!options.poll;
        if (delayedPoll) {
          newer = true;
          options.poll?.();
        }
        if (action.action !== "state" || action.rev === undefined) requests.push(action);
        if (
          options.snapshots &&
          ["network", "recording"].includes(action.action) &&
          action.rev !== serverRev
        )
          return { status: 400, body: "conflict" };
        if (options.hold) await options.hold(action.action, requests.length);
        if (options.snapshots) {
          if (action.action === "state" && action.rev === serverRev && !pending)
            return { body: { rev: serverRev, system: "" } };
          const reply = options.snapshots[action.action];
          // A delayed reply need not represent the active directory's latest revision.
          if (
            reply?.rev !== undefined &&
            (!reply.draftScope || reply.draftScope === (options.scope?.() ?? "one"))
          )
            serverRev = Math.max(serverRev, reply.rev);
        }
        if (rejectSave && ["save", "update", "create"].includes(action.action))
          return { status: 400, body: "write failed" };
        if (
          options.poll &&
          newer &&
          ["update", "create", "network"].includes(action.action) &&
          action.rev !== 3
        )
          return { status: 400, body: "conflict" };
        if (options.conflict && action.action === "recording" && !newer) {
          newer = true;
          return { status: 400, body: "conflict", delay: options.delay };
        }
        if (action.action === "fetchBackup" || action.action === "export")
          return { delay: options.delay, body: testBackup("::1 fetched") };
        if (action.action === "preview" && options.previewError)
          return { status: 400, body: "invalid backup", delay: options.delay };
        if (action.action === "preview")
          return {
            delay: options.delay,
            body: {
              rev: 2,
              root: [
                { id: "d", type: "local", title: "Dependency", on: false },
                {
                  id: "g",
                  type: "group",
                  title: "Dependent",
                  on: false,
                  include: ["d"],
                },
                { id: "u", type: "local", title: "Unrelated", on: false },
              ],
              entries: action.backup.entries ?? { d: "::1 a", u: "::1 b" },
              missing: options.missing,
            },
          };
        if (options.errorCode && action.action === "refresh")
          return { status: 400, body: options.errorCode };
        if (action.action === "delete") deleted = true;
        if (action.action === "restore") deleted = false;
        if (action.action === "replace" && options.replaceConflict && !newer) {
          newer = true;
          replacement = "::1 dev.test dev.test";
          return { status: 400, body: "conflict" };
        }
        if (action.action === "replace") replacement = action.entries["1"];
        const on = action.action === "toggle";
        if (options.changedOnSync && action.action === "state" && requests.length > 1) newer = true;
        const changed = (options.poll || options.changedOnSync) && newer;
        const dev = {
          type: "local",
          id: "1",
          title: changed ? "Updated elsewhere" : "Dev",
          on,
        };
        return {
          delay: delayedPoll
            ? 500
            : action.action === "state" && requests.length > 1
              ? options.syncDelay
              : action.action === "save" || action.action === "replace"
                ? options.delay
                : 0,
          body: {
            draftScope: options.scope?.() ?? "one",
            standaloneWeb: options.standaloneWeb,
            proxy: action.proxy?.trim() ?? (changed ? "http://new.test" : "http://old.test"),
            dns: changed ? "google" : "alidns",
            custom: "",
            startup: false,
            previousDraftScope: options.previousScope,
            overwrite: options.overwrite,
            history_limit: action.limit ?? (changed ? 4 : 1),
            root: [
              ...(deleted || options.purged?.() ? [] : [dev]),
              ...(options.extra ?? []),
              ...(options.secondLocal
                ? [{ type: "local", id: "3", title: "Other", on: false }]
                : []),
              {
                type: "remote",
                id: "2",
                title: "Team",
                auto: !options.imported,
                ...(options.legacyDomain
                  ? {
                      source: "domain",
                      url: "  Legacy.Test  ",
                      domain_results: [
                        {
                          domain: "legacy.test",
                          status: "failed",
                          ips: [],
                          error: "dns_http",
                          error_status: 503,
                        },
                      ],
                    }
                  : {
                      url: changed ? "https://new.test/hosts" : "https://example.test/hosts",
                    }),
                ...options.remote,
                on: false,
              },
            ],
            entries: {
              ...Object.fromEntries(
                (options.extra ?? []).map((n) => [n.id, "::1 " + n.id + ".test"]),
              ),
              ...(options.secondLocal ? { "3": "other saved" } : {}),
              "1": action.drafts?.[0]?.text ?? replacement ?? options.content ?? "::1 dev.test",
            },
            rev: on || newer ? 3 : serverRev,
            pending,
            pendingId: pending ? "journal-1" : null,
            system: "",
            path: "sandbox.hosts",
            history:
              options.emptyHistory?.() || action.action === "clearHistory"
                ? []
                : [
                    ...(newer ? [{ date: "2026-12-28T01:02:03Z", text: "new" }] : []),
                    { date: "2026-12-27T01:02:03Z", text: "first" },
                    { date: "2026-12-26T01:02:03Z", text: "second" },
                  ]
                    .filter((_, i) => action.action !== "deleteHistory" || action.index !== i)
                    .slice(0, action.limit || undefined),
            trash: options.trash ?? (deleted && !options.purged?.() ? [dev] : []),
            preview: "",
            commands: [],
            providers: {},
            ...options.snapshots?.[action.action],
          },
        };
      },
    },
  });
  if (!app.shows("Connect to local service")) await app.press("EN");
  await app.waitFor("Connect to local service");
  await app.type("text:Access code", "fixture");
  await app.press("Connect to local service");
  await app.waitFor(options.deleted ? "label:Team" : "label:Dev");
  return { app, requests };
}
for (const exit of ["Cancel", "Select", "Escape", "filter"]) {
  test("selection resets shift anchor via " + exit, async () => {
    const { app, requests } = await loggedIn(false, false, { secondLocal: true });
    await app.press("text:Dev");
    await app.press("label:Details");
    await app.press("label:Select");
    const dev = () => app.accessibility("role:button[Dev]")?.selected;
    expect(dev()).toBe(false);
    await app.press("text:Dev");
    expect(dev()).toBe(true);
    await app.press("text:Dev");
    expect(dev()).toBe(false);
    await app.press("text:Team");
    if (exit === "filter") {
      await app.press("label:Search names or domains");
      await app.type("text:Search names or domains", "Dev");
      await app.keyboard.press("Escape");
      expect(app.shows("text:Team")).toBe(true);
      expect(dev()).toBe(false);
    } else if (exit === "Escape") await app.keyboard.press("Escape");
    else await app.press("label:" + exit);
    expect(app.shows("label:Trash · 1")).toBe(false);
    await app.keyboard.down("shift");
    await app.press("text:Other");
    await app.keyboard.up("shift");
    await app.press("label:Trash · 2");
    await app.waitUntil(() => requests.length === 2);
    expect(requests[1]).toMatchObject({ action: "deleteMany", ids: ["1", "3"] });
  });
}
for (const focus of ["Find", "Search names or domains"]) {
  test("escape closes only the focused search in " + focus, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    await app.press("label:Search names or domains");
    await app.keyboard.press("mod+f");
    await app.type("text:" + focus, "dev");
    await app.keyboard.press("Escape");
    expect(app.shows("label:Previous")).toBe(focus !== "Find");
    expect(app.accessibility("label:Search names or domains")?.pressed).toBe(
      focus === "Find" ? "true" : "false",
    );
    await app.keyboard.press("Escape");
    expect(app.shows("label:Previous")).toBe(false);
    expect(app.accessibility("label:Search names or domains")?.pressed).toBe("false");
  });
}
test("collapse clears shift anchor", async () => {
  const { app } = await loggedIn(false, false, {
    extra: [
      {
        id: "folder",
        type: "folder",
        title: "Folder",
        on: false,
        children: [{ id: "inside", type: "local", title: "Inside", on: false }],
      },
    ],
  });
  await app.press("text:Dev");
  await app.press("label:Details");
  await app.press("label:Select");
  await app.press("text:Inside");
  await app.press("label:Collapse");
  await app.press("label:Expand");
  await app.keyboard.down("shift");
  await app.press("text:Team");
  await app.keyboard.up("shift");
  expect(app.shows("label:Trash · 4")).toBe(true);
});

for (const overlay of ["Messages", "Confirm", "Context"])
  test("escape closes only " + overlay, async () => {
    const { app } = await loggedIn();
    await app.press("label:History");
    if (overlay === "Messages") await app.press("label:Messages");
    if (overlay === "Confirm") await app.press("label:Clear history");
    if (overlay === "Context") await app.rightClick("text:Dev");
    const control =
      overlay === "Messages"
        ? "label:Close"
        : overlay === "Confirm"
          ? "label:Confirm"
          : "Move to trash";
    await app.waitFor(control);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows(control));
    expect(app.shows("label:Save limit")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Save limit")).toBe(false);
  });
test("escape clears ctrl selection", async () => {
  const { app } = await loggedIn();
  await app.keyboard.down("ctrl");
  await app.press("text:Team");
  await app.keyboard.up("ctrl");
  expect(app.shows("label:Trash · 1")).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("label:Trash · 1")).toBe(false);
});
for (const focus of ["Find", "Replace with", "editor"]) {
  test("escape closes find from " + focus, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+f");
    if (focus !== "editor") await app.type("text:" + focus, "dev");
    expect(app.shows("label:Previous")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Previous")).toBe(false);
  });
}
for (const [page, label] of [
  ["History", "label:Save limit"],
  ["Settings and backups", "label:Language"],
  ["Find and replace", "id:global-search"],
]) {
  test("escape exits " + page, async () => {
    const { app } = await loggedIn();
    await app.press("label:" + page);
    if (page === "Find and replace") await app.type(label, "dev");
    if (page === "Settings and backups") {
      await app.press(label);
      await app.keyboard.press("Escape");
    }
    expect(app.shows(label)).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows(label)).toBe(false);
    expect(app.shows("label:Find")).toBe(true);
  });
}
test("submitted import locks choices but allows preview", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    extra: [{ type: "folder", id: "4", title: "Dest", on: false }],
    missing: [["g", "gone"]],
    hold: (action) => (action === "import" ? gate.waiting : undefined),
  });
  await app.press("label:Settings and backups");
  await app.type("id:backup-json", "{}");
  await app.press("label:Preview import");
  await app.waitFor("label:Skip missing group members");
  await app.press("label:Skip missing group members");
  await app.press("label:Replace all profiles");
  await app.press("label:Replace with import");
  await app.press("label:Confirm");
  await app.waitUntil(() => requests.length === 3);
  try {
    for (const label of [
      "Skip missing group members",
      "Clear selection",
      "Select all",
      "Merge into root",
      "Replace all profiles",
      "Dest >> nth=1",
      "Replace with import",
    ])
      expect(app.accessibility("label:" + label)?.disabled).toBe(true);
    expect(app.accessibility("role:checkbox[Dependency]")?.disabled).toBe(true);
    await expect(app.type("id:import-folder", "test")).rejects.toMatchObject({
      message: "the input `id:import-folder` is not editable",
    });
    expect(app.accessibility("label:Replace all profiles")?.pressed).toBe("true");
    await app.press("role:button[Dependency]");
    expect(app.shows("::1 a")).toBe(true);
    expect(requests[2]).toMatchObject({
      action: "import",
      selection: ["d", "g", "u"],
      replace: true,
    });
  } finally {
    gate.release();
  }
  await app.waitFor("Saved");
});
for (const [section, marker] of [
  ["Settings and backups", "label:Language"],
  ["History", "label:Save limit"],
  ["Find and replace", "id:global-search"],
]) {
  test("focused sidebar escape preserves " + section, async () => {
    const { app } = await loggedIn();
    await app.press("label:" + section);
    if (section === "Settings and backups") await app.type("text:http://old.test", "/edit");
    await app.press("label:Search names or domains");
    await app.type("text:Search names or domains", "Dev");
    expect(app.shows("text:Team")).toBe(false);
    await app.keyboard.press("Escape");
    expect(app.shows(marker)).toBe(true);
    expect(app.shows("text:Team")).toBe(true);
    if (section === "Settings and backups")
      expect(app.value("label:Optional HTTP / HTTPS / SOCKS5 proxy URL")).toBe(
        "http://old.test/edit",
      );
  });
  for (const width of [640, 1060])
    test("toast allows back from " + section + " " + width, async () => {
      const { app } = await loggedIn(false, false, { width });
      await app.press("label:" + section);
      await app.press("label:Sync");
      await app.waitFor("Success");
      expect(app.shows("id:message-toast")).toBe(true);
      await app.press("label:Back");
      expect(app.shows(marker)).toBe(false);
      expect(app.shows("label:Find")).toBe(true);
    });
}
for (const [route, target] of [
  ["label:History", "label:Save limit"],
  ["label:New", "Save profile"],
  ["label:Merged preview", "label:Reapply"],
  ["text:Other", "text:other saved"],
]) {
  test("resize keeps pending save destination " + route, async () => {
    const { app, requests } = await loggedIn(false, false, { delay: 500, secondLocal: true });
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    await app.press(route);
    await app.waitUntil(() => requests.length === 2);
    await app.setViewport(640, 700);
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    expect(requests[1]).toMatchObject({ action: "save" });
    expect(app.shows(target)).toBe(true);
  });
}
for (const width of [640, 1060]) {
  test("resize keeps pending preview from " + width, async () => {
    const { app, requests } = await loggedIn(false, false, { width, delay: 500 });
    await app.press("label:Settings and backups");
    await app.type("id:backup-json", "{}");
    await app.press("label:Preview import");
    await app.waitUntil(() => requests.length === 2);
    if (width === 1060) await app.press("label:Settings and backups");
    await app.setViewport(width === 640 ? 1060 : 640, 700);
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    expect(app.shows("label:Merge import")).toBe(true);
  });
}
const proxyInput = "label:Optional HTTP / HTTPS / SOCKS5 proxy URL";
for (const field of ["query", "replace", "filter", "select all"]) {
  test("failed search keeps typing in " + field, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, true, {
      hold: (a) => (a === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    const input =
      field === "replace"
        ? "id:global-replace"
        : field === "filter"
          ? "id:profile-filter"
          : "id:global-search";
    try {
      await app.keyboard.press("mod+shift+f");
      await app.waitUntil(() => requests.length === 2);
      if (field === "filter") await app.press("label:Search names or domains");
      if (field === "replace" || field === "filter") await app.type(input, "d");
      else await app.keyboard.press("d");
    } finally {
      gate.release();
    }
    await app.waitFor("write failed");
    if (field === "select all") {
      await app.keyboard.press("mod+a");
      await app.keyboard.press("x");
    } else {
      await app.keyboard.press("e");
      await app.keyboard.press("v");
    }
    expect(app.value(input)).toBe(field === "select all" ? "x" : "dev");
    await app.press("label:Back");
    await app.wait(180);
    expect(app.shows("text:# ::1 dev.test")).toBe(true);
    expect(requests.length).toBe(2);
    await app.press("label:Pending");
    await app.waitUntil(() => requests.length === 3);
    expect(requests[2]).toMatchObject({
      action: "save",
      drafts: [{ id: "1", base: "::1 dev.test", text: "# ::1 dev.test" }],
    });
  });
}
for (const layout of ["wide", "narrow", "resize"]) {
  for (const exit of ["Escape", "button"]) {
    test("filter origin from Find button " + layout + " " + exit, async () => {
      const { app, requests } = await loggedIn(false, false, {
        width: layout === "narrow" ? 640 : 1060,
      });
      await app.press("text:Dev");
      if (layout === "narrow") await app.press("label:Profiles");
      await app.press("label:Search names or domains");
      await app.type("id:profile-filter", "de");
      await app.press("label:Find");
      if (layout === "resize") await app.setViewport(640, 700);
      if (exit === "Escape") await app.keyboard.press("Escape");
      else await app.press("label:Find");
      await app.keyboard.press("mod+a");
      await app.keyboard.press("v");
      expect(app.value("id:profile-filter")).toBe("v");
      await app.press("label:Settings and backups");
      await app.waitFor("label:Language");
      expect(requests.length).toBe(1);
      expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
    });
  }
}
for (const width of [640, 1060]) {
  for (const nested of [false, true]) {
    for (const save of ["clean", "success", "failure", "pending"]) {
      test("filter origin after global " + width + " nested " + nested + " " + save, async () => {
        const gate = responseGate();
        const { app, requests } = await loggedIn(false, save === "failure", {
          width,
          hold: (a) => (a === "save" ? gate.waiting : undefined),
        });
        await app.press("text:Dev");
        try {
          if (save !== "clean") {
            await app.press("text:::1 dev.test");
            await app.keyboard.press("mod+/");
            await app.waitFor("label:Pending");
            await app.keyboard.press("mod+s");
            await app.waitUntil(() => requests.length === 2);
          }
          if (width === 640) await app.press("label:Profiles");
          await app.press("label:Search names or domains");
          await app.type("id:profile-filter", "de");
          if (nested) await app.keyboard.press("mod+f");
          await app.keyboard.press("mod+shift+f");
          await app.keyboard.press("d");
          expect(app.value("id:global-search")).toBe("d");
          if (save !== "pending") {
            gate.release();
            await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
          }
          await app.keyboard.press("Escape");
          if (nested) {
            await app.keyboard.press("e");
            expect(app.value("id:editor-find")).toBe("e");
            await app.keyboard.press("Escape");
          }
          await app.keyboard.press("mod+a");
          await app.keyboard.press("x");
          expect(app.value("id:profile-filter")).toBe("x");
        } finally {
          gate.release();
        }
        await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
        await app.press("label:Settings and backups");
        if (save === "failure") {
          await app.waitUntil(() => requests.length === 3);
          expect(requests[2]).toMatchObject({
            action: "save",
            drafts: [{ id: "1", text: "# ::1 dev.test" }],
          });
        } else {
          await app.waitFor("label:Language");
          expect(requests.length).toBe(save === "clean" ? 1 : 2);
        }
      });
    }
  }
}
test("repeated global search keeps editor origin", async () => {
  const { app } = await loggedIn();
  await app.press("text:Dev");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("mod+shift+f");
  await app.keyboard.press("mod+shift+f");
  await app.keyboard.press("Escape");
  await app.keyboard.press("mod+/");
  await app.waitFor("text:# ::1 dev.test");
});
for (const mode of ["wide", "narrow", "nested", "pending", "saved", "failed"]) {
  test("global search reentered from filter " + mode, async () => {
    const gate = responseGate();
    const saving = ["pending", "saved", "failed"].includes(mode);
    const { app, requests } = await loggedIn(false, mode === "failed", {
      width: mode === "narrow" ? 640 : 1060,
      hold: (action) => (action === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    if (mode === "nested") await app.keyboard.press("mod+f");
    if (saving) {
      await app.keyboard.press("mod+/");
      await app.waitFor("label:Pending");
    }
    try {
      await app.keyboard.press("mod+shift+f");
      if (saving) await app.waitUntil(() => requests.length === 2);
      if (mode === "narrow") await app.press("label:Profiles");
      await app.press("label:Search names or domains");
      await app.type("id:profile-filter", "de");
      await app.keyboard.press("mod+shift+f");
      await app.keyboard.press("d");
      expect(app.value("id:global-search")).toBe("d");
      if (mode === "nested") await app.keyboard.press("mod+shift+f");
      if (mode !== "pending") {
        gate.release();
        await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
      }
      await app.keyboard.press("Escape");
      await app.keyboard.press("mod+a");
      await app.keyboard.press("v");
    } finally {
      gate.release();
    }
    const filter = app.value("id:profile-filter");
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    await app.keyboard.press("mod+,");
    if (mode === "failed") {
      await app.waitUntil(() => requests.length === 3);
      expect(requests[2]).toMatchObject({ drafts: [{ id: "1", text: "# ::1 dev.test" }] });
    } else {
      await app.waitFor("label:Language");
      expect(requests.slice(saving ? 2 : 1)).toEqual([]);
    }
    expect(filter).toBe("v");
  });
}
for (const mode of ["narrow", "resize", "pending"]) {
  test("search returns to hidden filter " + mode, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      width: mode === "resize" ? 1060 : 640,
      hold: (a) => (a === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    try {
      if (mode === "pending") {
        await app.press("text:::1 dev.test");
        await app.keyboard.press("mod+/");
        await app.waitFor("label:Pending");
      }
      if (mode !== "resize") await app.press("label:Profiles");
      await app.press("label:Search names or domains");
      await app.type("id:profile-filter", "de");
      await app.keyboard.press(mode === "pending" ? "mod+shift+f" : "mod+f");
      if (mode === "resize") await app.setViewport(640, 700);
      if (mode === "pending") await app.waitUntil(() => requests.length === 2);
      await app.keyboard.press("Escape");
      await app.keyboard.press("mod+a");
      await app.keyboard.press("v");
      expect(app.value("id:profile-filter")).toBe("v");
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    await app.press("label:Settings and backups");
    await app.waitFor("label:Language");
    expect(requests.length).toBe(mode === "pending" ? 2 : 1);
    expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
  });
}
for (const exit of ["Cancel", "Escape", "backdrop", "Confirm"]) {
  test("deferred overwrite search via " + exit, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      overwrite: true,
      hold: (_, count) => (count === 2 ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    try {
      await app.press("label:Sync");
      await app.press("text:::1 dev.test");
      await app.keyboard.press("mod+/");
      await app.waitFor("label:Pending");
      await app.keyboard.press("mod+shift+f");
      for (const c of "dev") await app.keyboard.press(c);
    } finally {
      gate.release();
    }
    await app.waitFor("label:Confirm");
    if (exit === "Escape") await app.keyboard.press("Escape");
    else if (exit === "backdrop")
      await app.press("id:confirm-backdrop", { position: { x: 5, y: 5 } });
    else await app.press("label:" + exit);
    await app.waitFor("Found 1 matches");
    expect(app.value("id:global-search")).toBe("dev");
    expect(requests.length).toBe(exit === "Confirm" ? 3 : 2);
    if (exit !== "Confirm") expect(app.shows("label:Pending")).toBe(true);
  });
}
for (const mode of ["filter", "batch"]) {
  test("pending global escape handles " + mode, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      hold: (a) => (a === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    if (mode === "batch") {
      await app.press("label:Details");
      await app.press("label:Select");
      await app.press("text:Team");
    }
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    try {
      await app.keyboard.press("mod+shift+f");
      await app.waitUntil(() => requests.length === 2);
      await app.keyboard.press("d");
      if (mode === "filter") {
        await app.press("label:Search names or domains");
        await app.type("id:profile-filter", "dev");
      }
      await app.keyboard.press("Escape");
      expect(app.value("id:global-search")).toBe("d");
      expect(app.shows(mode === "filter" ? "id:profile-filter" : "label:Trash · 1")).toBe(false);
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    expect(app.value("id:global-search")).toBe("d");
  });
}
for (const route of [
  "label:History",
  "label:New",
  "label:Settings and backups",
  "text:Other",
  "label:Merged preview",
])
  for (const global of [true, false]) {
    test("latest search wins " + route + " global " + global, async () => {
      const gate = responseGate();
      const { app, requests } = await loggedIn(false, false, {
        secondLocal: true,
        hold: (a) => (a === "save" ? gate.waiting : undefined),
      });
      await app.press("text:Dev");
      await app.press("text:::1 dev.test");
      await app.keyboard.press("mod+/");
      await app.waitFor("label:Pending");
      try {
        await app.press(route);
        await app.waitUntil(() => requests.length === 2);
        await app.keyboard.press(global ? "mod+shift+f" : "mod+f");
        await app.keyboard.press("x");
      } finally {
        gate.release();
      }
      await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
      await app.keyboard.press("y");
      expect(app.value(global ? "id:global-search" : "id:editor-find")).toBe("xy");
      expect(requests.length).toBe(2);
    });
  }
for (const mode of [
  "overwrite",
  "sidebar",
  "details",
  "filter",
  "resize",
  "selection",
  "Escape",
  "failure",
  "local",
  "button",
]) {
  test("pending search input " + mode, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, mode === "failure", {
      width: ["sidebar", "details", "filter"].includes(mode) ? 640 : 1060,
      overwrite: mode === "overwrite",
      hold: (a) => (a === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    if (mode === "resize") await app.press("label:Details");
    await app.press("text:::1 dev.test");
    if (mode === "button") {
      await app.press("label:Find");
      await app.keyboard.press("Escape");
      await app.keyboard.press("mod+/");
      expect(app.shows("text:# ::1 dev.test")).toBe(true);
      return;
    }
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    const restore = ["Escape", "local"].includes(mode);
    try {
      if (mode === "sidebar" || mode === "filter") await app.press("label:Profiles");
      if (mode === "details") await app.press("label:Details");
      if (mode === "filter") {
        await app.press("label:Search names or domains");
        await app.type("id:profile-filter", "de");
      }
      await app.keyboard.press("mod+shift+f");
      if (mode === "overwrite") await app.press("label:Confirm");
      await app.waitUntil(() => requests.length === 2);
      if (mode === "resize") await app.setViewport(640, 700);
      if (mode === "selection") {
        for (const k of "abcd") await app.keyboard.press(k);
        await app.keyboard.press("mod+a");
      } else if (restore) {
        if (mode === "local") await app.keyboard.press("mod+f");
        await app.keyboard.press("Escape");
      } else {
        await app.keyboard.press("mod+a");
        await app.keyboard.press("x");
      }
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    if (restore) {
      await app.keyboard.press("mod+a");
      await app.keyboard.press("z");
      expect(app.shows("text:z")).toBe(true);
      return;
    }
    await app.keyboard.press(mode === "selection" ? "x" : "y");
    expect(app.value("id:global-search")).toBe(mode === "selection" ? "x" : "xy");
    expect(requests[1]).toMatchObject({
      action: "save",
      confirm: mode === "overwrite",
      drafts: [{ text: "# ::1 dev.test" }],
    });
    expect(requests.length).toBe(2);
    if (mode === "failure") {
      await app.press("label:Back");
      expect(app.shows("text:# ::1 dev.test")).toBe(true);
      expect(app.shows("label:Pending")).toBe(true);
    } else expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
  });
}
for (const mode of ["save", "sync", "repeat", "global", "global while saving", "global failure"]) {
  test("search focus during " + mode, async () => {
    const gate = responseGate();
    const global = mode.startsWith("global");
    const { app, requests } = await loggedIn(false, mode === "global failure", {
      hold: (_, count) => (count === 2 ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    if (mode === "repeat") await app.keyboard.press("mod+f");
    if (mode === "sync") await app.press("label:Sync");
    await app.press("text:::1 dev.test");
    try {
      if (mode !== "sync") {
        await app.keyboard.press("mod+/");
        await app.waitFor("label:Pending");
        await app.keyboard.press(
          mode === "global" || mode === "global failure" ? "mod+shift+f" : "mod+s",
        );
      }
      await app.waitUntil(() => requests.length === 2);
      if (mode === "global while saving") await app.keyboard.press("mod+shift+f");
      if (!global) await app.keyboard.press("mod+f");
      await app.keyboard.press("mod+a");
      await app.keyboard.press("x");
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    if (mode === "global failure") {
      await app.waitFor("write failed");
      expect(app.value("id:global-search")).toBe("x");
      await app.press("label:Back");
      expect(app.shows("text:# ::1 dev.test")).toBe(true);
      expect(requests.length).toBe(2);
      return;
    }
    const input = global ? "id:global-search" : "id:editor-find";
    expect(app.value(input)).toBe("x");
    await app.keyboard.press("y");
    expect(app.value(input)).toBe("xy");
    await app.press("label:History");
    await app.waitFor("label:Save limit");
    expect(requests.length).toBe(2);
    if (mode !== "sync")
      expect(requests[1]).toMatchObject({ action: "save", drafts: [{ text: "# ::1 dev.test" }] });
    expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
  });
}
for (const exit of ["Escape", "mod+f"]) {
  test("search focus cancels pending navigation via " + exit, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      hold: (action) => (action === "save" ? gate.waiting : undefined),
    });
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    try {
      await app.keyboard.press("mod+shift+f");
      await app.waitUntil(() => requests.length === 2);
      await app.keyboard.press("x");
      expect(app.value("id:global-search")).toBe("x");
      await app.keyboard.press(exit);
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    expect(app.shows("id:global-search")).toBe(false);
    expect(app.shows("text:# ::1 dev.test")).toBe(true);
    expect(app.shows("id:editor-find")).toBe(exit === "mod+f");
  });
}
test("search focus global without draft", async () => {
  const { app } = await loggedIn();
  await app.press("text:Dev");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("mod+shift+f");
  await app.keyboard.press("x");
  expect(app.value("id:global-search")).toBe("x");
});
for (const source of ["editor", "repeat", "comment", "sidebar"]) {
  test("search focus returns to " + source, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    if (source === "sidebar") {
      await app.press("label:Search names or domains");
      await app.type("id:profile-filter", "de");
    } else await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+f");
    await app.keyboard.press("d");
    if (source === "repeat") await app.keyboard.press("mod+f");
    await app.keyboard.press("Escape");
    if (source === "sidebar") {
      await app.keyboard.press("v");
      expect(app.value("id:profile-filter")).toBe("dev");
    } else if (source === "comment") {
      await app.keyboard.press("mod+/");
      await app.waitFor("text:# ::1 dev.test");
    } else {
      await app.keyboard.press("mod+a");
      await app.keyboard.press("x");
      expect(app.shows("text:x")).toBe(true);
    }
  });
}
test("search focus survives wider layout", async () => {
  const { app } = await loggedIn(false, false, { width: 640 });
  await app.press("text:Dev");
  await app.keyboard.press("mod+f");
  await app.type("id:editor-find", "d");
  await app.press("label:Profiles");
  await app.press("label:Search names or domains");
  await app.type("id:profile-filter", "de");
  await app.setViewport(1060, 700);
  await app.keyboard.press("x");
  expect(app.value("id:profile-filter")).toBe("dex");
  expect(app.value("id:editor-find")).toBe("d");
});
for (const section of ["History", "Settings and backups", "Find and replace"]) {
  test("search focus leaves sidebar for " + section, async () => {
    const { app } = await loggedIn();
    await app.press("label:Search names or domains");
    await app.type("id:profile-filter", "Dev");
    await app.keyboard.press("Tab");
    await app.press("label:" + section);
    await app.keyboard.press("Escape");
    expect(app.value("id:profile-filter")).toBe("Dev");
    expect(app.shows("label:Back")).toBe(false);
  });
}
for (const source of ["editor", "repeat", "sidebar", "narrow"]) {
  test("find shortcut directs typing from " + source, async () => {
    const content = "127.0.0.1 dev.test\n::1 other.test";
    const { app, requests } = await loggedIn(false, false, {
      content,
      width: source === "narrow" ? 320 : 1060,
    });
    await app.press("text:Dev");
    if (source === "repeat") await app.keyboard.press("mod+f");
    if (source === "sidebar") {
      await app.press("label:Search names or domains");
      await app.type("text:Search names or domains", "dev");
    } else await app.press("text:127.0.0.1 dev.test");
    await app.keyboard.press("mod+f");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("x");
    const query = app.value("id:editor-find");
    if (source === "narrow") await app.press("label:Profiles");
    await app.press("label:History");
    await app.waitFor("label:Save limit");
    expect(requests.length).toBe(1);
    expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
    expect(query).toBe("x");
  });
}
for (const exit of ["Escape", "Cancel", "Tab"]) {
  test("sidebar filter survives focus change via " + exit, async () => {
    const { app } = await loggedIn();
    await app.press("label:Settings and backups");
    await app.type(proxyInput, "/edit");
    await app.press("label:Search names or domains");
    await app.type("text:Search names or domains", "Dev");
    if (exit === "Tab") await app.keyboard.press("Tab");
    else {
      await app.keyboard.down("ctrl");
      await app.press("text:Dev");
      await app.keyboard.up("ctrl");
      expect(app.shows("label:Cancel")).toBe(true);
      if (exit === "Escape") await app.keyboard.press("Escape");
      else await app.press("label:Cancel");
      expect(app.shows("label:Cancel")).toBe(false);
      expect(app.shows("text:Team")).toBe(false);
    }
    await app.keyboard.press("Escape");
    expect(app.shows("text:Team")).toBe(true);
    expect(app.value(proxyInput)).toBe("http://old.test/edit");
  });
}
for (const change of ["removed", "url", "refreshed", "history"]) {
  test("auto refresh error after " + change, async () => {
    const gate = responseGate();
    const remote: Item = {
      id: "2",
      type: "remote",
      title: "Team",
      url: "https://example.test/hosts",
      on: false,
    };
    const snapshots: Record<string, Partial<Snapshot>> = { update: { rev: 3, root: [remote] } };
    const { app, requests } = await loggedIn(false, false, {
      snapshots,
      errorCode: "invalid_subscription",
      hold: (a) => (a === "refresh" ? gate.waiting : undefined),
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.press("Save profile");
    try {
      await app.waitUntil(() => requests.length === 3);
      const current = { ...remote };
      if (change === "url") current.url = "https://other.test/hosts";
      if (change === "refreshed") current.last_attempt_ms = 1234;
      snapshots.state = { rev: 5, history_limit: 10, root: change === "removed" ? [] : [current] };
      await app.press("label:Sync");
      await app.waitFor("Success");
    } finally {
      gate.release();
    }
    await app.wait(200);
    await app.press("label:Messages");
    expect(app.shows("Messages · " + (change === "history" ? 3 : 2))).toBe(true);
  });
}
test("batch DNS failure has one detailed message", async () => {
  const remote: Item = {
    id: "2",
    type: "remote",
    title: "Team",
    source: "domain",
    domains: ["dev.test", "bad.test"],
    url: "dev.test",
    on: false,
  };
  const { app } = await loggedIn(false, false, {
    remote,
    snapshots: {
      refresh: {
        rev: 3,
        root: [
          {
            ...remote,
            domain_refresh_status: "partial",
            domain_results: [{ domain: "bad.test", status: "failed", ips: [] }],
          },
        ],
      },
    },
  });
  await app.press("label:Details");
  await app.press("label:Refresh all");
  await app.waitFor("id:message-toast");
  await app.press("label:Messages");
  expect(app.shows("Messages · 1")).toBe(true);
  expect(app.texts().some((t) => t.includes("Team") && t.includes("bad.test"))).toBe(true);
});
for (const back of ["Escape", "Back"]) {
  test("import keeps network draft via " + back, async () => {
    const { app, requests } = await loggedIn();
    await app.press("label:Settings and backups");
    await app.type(proxyInput, "/edit");
    await app.press("label:Refresh on startup");
    await app.press("label:Custom");
    await app.type("text:DoH JSON URL containing {domain}", "https://dns.test/{domain}");
    await app.type("id:backup-json", "{}");
    await app.press("label:Preview import");
    await app.waitFor("label:Merge import");
    if (back === "Escape") await app.keyboard.press("Escape");
    else await app.press("label:Back");
    expect(app.shows("label:Preview import")).toBe(true);
    await app.press("label:Save network settings");
    await app.waitUntil(() => requests.length === 3);
    expect(requests[2]).toMatchObject({
      action: "network",
      proxy: "http://old.test/edit",
      startup: true,
      dns: "custom",
      custom: "https://dns.test/{domain}",
    });
  });
}
for (const modifier of ["ctrl", "shift"]) {
  test("wide selection escape keeps settings via " + modifier, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    await app.press("label:Settings and backups");
    await app.type(proxyInput, "/edit");
    await app.keyboard.down(modifier);
    await app.press("text:Team");
    await app.keyboard.up(modifier);
    expect(app.shows("label:Trash · 2")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Trash · 2")).toBe(false);
    expect(app.value(proxyInput)).toBe("http://old.test/edit");
    await app.keyboard.press("Escape");
    expect(app.shows("label:Language")).toBe(false);
  });
}
for (const [field, change] of Object.entries({
  startup: { startup: true },
  proxy: { proxy: "http://other.test" },
  dns: { dns: "google" },
  custom: { custom: "https://other.test/{domain}" },
  limit: { history_limit: 10 },
})) {
  test("refresh all protects concurrent " + field, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      snapshots: { state: { history_limit: 2 }, refresh: { rev: 4, history_limit: 2, ...change } },
      hold: (a) => (a === "refresh" ? gate.waiting : undefined),
    });
    await app.press("label:Details");
    await app.press("label:Refresh all");
    try {
      await app.waitUntil(() => requests.length === 2);
      await app.press(field === "limit" ? "label:History >> nth=0" : "label:Settings and backups");
    } finally {
      gate.release();
    }
    await app.waitFor("Success");
    if (field === "limit") {
      await app.press("label:Save limit");
      expect(app.shows("Data changed. Sync and retry.")).toBe(true);
      expect(requests.length).toBe(2);
    } else {
      await app.type(proxyInput, "/edit");
      await app.press("label:Save network settings");
      await app.waitFor("Data changed. Sync and retry.");
      expect(requests[2]).toMatchObject({
        action: "network",
        rev: 2,
        proxy: "http://old.test/edit",
      });
    }
  });
}
test("limit save advances settings opened during request", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    snapshots: { recording: { rev: 3 } },
    hold: (a) => (a === "recording" ? gate.waiting : undefined),
  });
  await app.press("label:History");
  await app.type("id:history-limit", "0");
  await app.press("label:Save limit");
  try {
    await app.waitUntil(() => requests.length === 2);
    await app.press("label:Settings and backups");
  } finally {
    gate.release();
  }
  await app.waitFor("Saved");
  await app.type(proxyInput, "/edit");
  await app.press("label:Save network settings");
  await app.waitUntil(() => requests.length === 3);
  expect(requests[2]).toMatchObject({ action: "network", rev: 3, proxy: "http://old.test/edit" });
});
for (const focus of ["Find", "Replace with", "editor"]) {
  test("escape keeps batch while closing find from " + focus, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    await app.press("label:Details");
    await app.press("label:Select");
    await app.press("text:Team");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+f");
    if (focus !== "editor") await app.type("text:" + focus, "dev");
    expect(app.shows("label:Previous")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Previous")).toBe(false);
    expect(app.shows("label:Trash · 1")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Trash · 1")).toBe(false);
  });
}
for (const remote of [false, true])
  for (const height of remote ? [320, 420, 520, 620] : [420]) {
    test(
      "form notice leaves parent usable " + (remote ? "remote " : "local ") + height,
      async () => {
        const { app } = await loggedIn(false, false, {
          width: 320,
          height,
          extra: [{ id: "4", type: "folder", title: "Dest", on: false }],
        });
        await app.press("label:New");
        if (remote) await app.press("label:Remote");
        await app.press("label:Save profile");
        await app.waitFor("Enter a name");
        const dest = "id:profile-fields >> label:Dest";
        if (!app.shows(dest) || app.layout(dest)?.clipped)
          await app.scroll("id:profile-fields", 1200);
        await app.press(dest);
        expect(app.accessibility(dest)?.pressed).toBe("true");
        expect(app.shows("id:message-toast")).toBe(true);
        await app.press("label:Cancel");
      },
    );
  }
test("escape clears sidebar selection while find remains open", async () => {
  const { app } = await loggedIn();
  await app.press("text:Dev");
  await app.keyboard.press("mod+f");
  await app.type("text:Find", "dev");
  await app.keyboard.down("ctrl");
  await app.press("text:Team");
  await app.keyboard.up("ctrl");
  expect(app.shows("label:Trash · 2")).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("label:Trash · 2")).toBe(false);
  expect(app.shows("label:Previous")).toBe(true);
});
for (const action of ["state", "network", "recording"]) {
  for (const network of action === "state" ? [true, false] : [action === "network"]) {
    test(
      "newer refresh survives delayed " + action + " on " + (network ? "settings" : "history"),
      async () => {
        const refresh = responseGate(),
          delayed = responseGate();
        const latest = action === "state" ? 4 : 5;
        const root: Item[] = [
          {
            id: "2",
            type: "remote",
            title: "Refreshed",
            on: false,
            url: "https://example.test/hosts",
          },
        ];
        const snapshots: Record<string, Partial<Snapshot>> = {
          update: { rev: 3, history_limit: 2 },
          refresh: {
            rev: latest,
            root,
            history_limit: action === "recording" ? 20 : 2,
            proxy: action === "network" ? "http://old.test/edit" : "http://old.test",
          },
        };
        const { app, requests } = await loggedIn(false, false, {
          snapshots,
          hold: (a, count) =>
            a === "refresh"
              ? refresh.waiting
              : a === action && count === 4
                ? delayed.waiting
                : undefined,
        });
        const save = network ? "label:Save network settings" : "label:Save limit";
        await app.rightClick("text:Team");
        await app.press("text:Edit");
        await app.press("Save profile");
        try {
          await app.waitUntil(() => requests.length === 3);
          await app.press(network ? "label:Settings and backups" : "label:History");
          snapshots[action] = {
            rev: action === "state" ? 3 : 4,
            history_limit: action === "recording" ? 20 : 2,
          };
          if (action === "network") await app.type(proxyInput, "/edit");
          if (action === "recording") await app.type("id:history-limit", "0");
          await app.press(action === "state" ? "label:Sync" : save);
          await app.waitUntil(() => requests.length === 4);
          refresh.release();
          await app.waitFor("role:button[Refreshed]");
        } finally {
          refresh.release();
          delayed.release();
        }
        await app.waitFor(action === "state" ? "Success" : "Saved");
        expect(app.shows("role:button[Refreshed]")).toBe(true);
        await app.press(save);
        await app.waitUntil(
          () => requests.length === 5 || app.shows("Data changed. Sync and retry."),
        );
        expect(requests[4]).toMatchObject({
          rev: latest,
          action: network ? "network" : "recording",
        });
      },
    );
  }
}
for (const [section, marker] of [
  ["Settings and backups", "label:Language"],
  ["History", "label:Save limit"],
  ["Find and replace", "id:global-search"],
  ["Find", "label:Previous"],
]) {
  test("escape closes just opened filter over " + section, async () => {
    const { app } = await loggedIn();
    await app.press("label:" + section);
    if (section === "Settings and backups") await app.type(proxyInput, "/edit");
    const search = "label:Search names or domains";
    await app.press(search);
    expect(app.accessibility(search)?.pressed).toBe("true");
    await app.keyboard.press("Escape");
    expect(app.accessibility(search)?.pressed).toBe("false");
    expect(app.shows(marker)).toBe(true);
    if (section === "Settings and backups")
      expect(app.value(proxyInput)).toBe("http://old.test/edit");
  });
}
test("escape exits details batch before editor find", async () => {
  const { app } = await loggedIn();
  await app.press("text:Dev");
  await app.keyboard.press("mod+f");
  await app.press("label:Details");
  await app.press("label:Select");
  expect(app.shows("label:Cancel")).toBe(true);
  await app.keyboard.press("Escape");
  expect(app.shows("label:Cancel")).toBe(false);
  expect(app.shows("label:Previous")).toBe(true);
});
for (const change of ["same revision", "history", "new attempt", "changed results", "removed"]) {
  test("delayed DNS warning after " + change, async () => {
    const gate = responseGate();
    const dns: Item = {
      type: "remote",
      id: "2",
      title: "Team",
      on: false,
      source: "domain",
      domains: ["dev.test", "bad.test"],
      url: "dev.test",
    };
    const result: Snapshot["root"] = [
      {
        ...dns,
        last_refresh: "2026-12-30 10:00:00",
        last_attempt: "2026-12-30 10:00:00",
        last_attempt_ms: 1000,
        domain_refresh_status: "partial",
        domain_results: [{ domain: "bad.test", status: "failed", ips: [] }],
      },
    ];
    const snapshots: Record<string, Partial<Snapshot>> = {
      update: { rev: 3, root: [dns] },
      refresh: { rev: 4, root: result },
    };
    const { app, requests } = await loggedIn(false, false, {
      remote: dns,
      snapshots,
      hold: (a) => (a === "refresh" ? gate.waiting : undefined),
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.press("Save profile");
    try {
      await app.waitUntil(() => requests.length === 3);
      const current = { ...result[0] };
      if (change === "new attempt") current.last_attempt_ms = 1200;
      if (change === "changed results")
        current.domain_results = [{ domain: "dev.test", status: "failed", ips: [] }];
      snapshots.state =
        change === "same revision"
          ? snapshots.refresh
          : {
              rev: 5,
              history_limit: 10,
              root: change === "removed" ? [] : [current],
            };
      await app.press("label:Sync");
      await app.waitFor("Success");
    } finally {
      gate.release();
    }
    const warn = change === "same revision" || change === "history";
    const warning = "Subscription refresh incomplete. Check results and connectivity.";
    if (warn) await app.waitFor(warning);
    else await app.wait(150);
    await app.press("label:Messages");
    expect(app.shows(warning)).toBe(warn);
    expect(app.shows("Team · bad.test")).toBe(warn);
  });
}
for (const control of [
  "Regex",
  "Match case",
  "Previous",
  "Next",
  "Replace",
  "Replace all",
  "Find",
  "shortcut",
]) {
  test("escape prioritizes find interaction " + control, async () => {
    const { app } = await loggedIn(false, false, { content: "dev dev" });
    await app.press("text:Dev");
    await app.press("label:Details");
    await app.press("label:Select");
    await app.press("text:Team");
    await app.press("label:Details");
    if (control === "Find") await app.press("label:Find");
    else await app.keyboard.press("mod+f");
    if (control !== "Find" && control !== "shortcut") {
      await app.type("text:Find", "dev");
      if (control.startsWith("Replace")) await app.type("text:Replace with", "x");
      await app.press("label:" + control);
    }
    expect(app.shows("label:Previous")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.shows("label:Previous")).toBe(false);
    expect(app.shows("label:Trash · 1")).toBe(true);
  });
}
for (const stale of ["older", "other directory"]) {
  test("automatic refresh ignores " + stale + " snapshot after sync", async () => {
    const gate = responseGate();
    const snapshots: Record<string, Partial<Snapshot>> = {
      update: { rev: 3 },
      refresh: { rev: 4, draftScope: stale === "older" ? "one" : "two", root: [] },
    };
    const { app, requests } = await loggedIn(false, false, {
      snapshots,
      hold: (a) => (a === "refresh" ? gate.waiting : undefined),
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.press("Save profile");
    try {
      await app.waitUntil(() => requests.length === 3);
      await app.press("label:Settings and backups");
      snapshots.state = { rev: stale === "older" ? 5 : 3 };
      await app.press("label:Sync");
      await app.waitFor("Success");
    } finally {
      gate.release();
    }
    await app.wait(150);
    expect(app.shows("role:button[Team]")).toBe(true);
    await app.press("label:Save network settings");
    await app.waitFor("Saved");
    expect(requests[4]).toMatchObject({
      action: "network",
      rev: snapshots.state.rev,
      draftScope: "one",
    });
  });
}
for (const manualSync of [false, true])
  for (const network of [true, false]) {
    test(
      "automatic refresh advances " +
        (network ? "network" : "history") +
        " after remote edit, manual sync " +
        manualSync,
      async () => {
        const gate = responseGate();
        const { app, requests } = await loggedIn(false, false, {
          snapshots: {
            state: { history_limit: 2 },
            update: { rev: 3, history_limit: 2 },
            refresh: {
              rev: 4,
              history_limit: 2,
              root: [
                {
                  id: "2",
                  type: "remote",
                  title: "Refreshed",
                  on: false,
                  url: "https://example.test/hosts",
                },
              ],
            },
          },
          hold: (a) => (a === "refresh" ? gate.waiting : undefined),
        });
        await app.rightClick("text:Team");
        await app.press("text:Edit");
        await app.press("Save profile");
        try {
          await app.waitUntil(() => requests.length === 3);
          await app.press(network ? "label:Settings and backups" : "label:History");
          if (manualSync) {
            await app.press("label:Sync");
            await app.waitFor("Success");
          }
          if (network) await app.type(proxyInput, "/edit");
        } finally {
          gate.release();
        }
        await app.waitFor("text:Refreshed >> nth=0");
        await app.press(network ? "label:Save network settings" : "label:Save limit");
        const index = manualSync ? 4 : 3;
        await app.waitFor("Saved");
        expect(requests[index]).toMatchObject(
          network
            ? { action: "network", rev: 4, proxy: "http://old.test/edit" }
            : { action: "recording", rev: 4, limit: 2 },
        );
      },
    );
  }
for (const source of ["toggle", "sync"]) {
  test("network draft follows import " + source, async () => {
    const { app, requests } = await loggedIn(false, false, { changedOnSync: source === "sync" });
    await app.press("label:Settings and backups");
    await app.type(proxyInput, "/edit");
    await app.press("label:Refresh on startup");
    await app.type("id:backup-json", "{}");
    await app.press("label:Preview import");
    await app.waitFor("label:Merge import");
    await app.press(source === "toggle" ? "label:Dev" : "label:Sync");
    await app.waitFor(source === "toggle" ? "Saved" : "Success");
    await app.press("label:Back");
    if (source === "sync") {
      expect(app.value(proxyInput)).toBe("http://new.test");
      expect(app.accessibility("label:google")?.pressed).toBe("true");
      await app.press("label:Restore my edits");
    }
    expect(app.value(proxyInput)).toBe("http://old.test/edit");
    await app.press("label:Save network settings");
    await app.waitUntil(() => requests.length === 4);
    expect(requests[3]).toMatchObject({
      action: "network",
      rev: 3,
      draftScope: "one",
      proxy: "http://old.test/edit",
      startup: true,
      dns: source === "sync" ? "google" : "alidns",
    });
  });
}
for (const mode of ["ctrl", "batch"]) {
  test("narrow escape clears selection before sidebar " + mode, async () => {
    const { app } = await loggedIn(false, false, { width: 640 });
    if (mode === "batch") {
      await app.press("label:Details");
      await app.press("label:Select");
    } else await app.keyboard.down("ctrl");
    await app.press("text:Team");
    if (mode === "ctrl") await app.keyboard.up("ctrl");
    expect(app.shows("label:Trash · 1")).toBe(true);
    await app.keyboard.press("Escape");
    expect(app.accessibility("role:button[Team]")?.selected).toBe(false);
    expect(app.shows("label:Cancel")).toBe(false);
    await app.keyboard.press("Escape");
    await app.press("label:Profiles");
    expect(app.shows("label:Trash · 1")).toBe(false);
    await app.press("text:Dev");
    expect(app.shows("text:::1 dev.test")).toBe(true);
  });
}
for (const width of [320, 640, 760, 1060]) {
  test("sync notice leaves sidebar usable at " + width, async () => {
    const { app, requests } = await loggedIn(false, false, { width });
    await app.press("label:Sync");
    await app.waitFor("Success");
    await app.press("label:Search names or domains");
    await app.press("label:Search names or domains");
    expect(app.shows("id:message-toast")).toBe(true);
    await app.press("label:Dev");
    await app.waitUntil(() => requests.length === 3);
    expect(requests[2]).toMatchObject({ action: "toggle", id: "1" });
  });
  test("sync notice leaves trash usable at " + width, async () => {
    const { app } = await loggedIn(false, false, { width, deleted: true });
    await app.press("label:Trash");
    await app.press("label:Sync");
    await app.waitFor("Success");
    await app.press("label:Empty trash");
    expect(app.shows("label:Confirm")).toBe(true);
  });
  test("sync notice leaves first line usable at " + width, async () => {
    const { app } = await loggedIn(false, false, { width });
    await app.press("text:Dev");
    await app.press("label:Sync");
    await app.waitFor("Success");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
  });
}
for (const search of [true, false])
  test("sidebar escape keeps settings draft with filtering " + search, async () => {
    const { app } = await loggedIn(false, false, { width: 640 });
    await app.press("label:Settings and backups");
    await app.type(proxyInput, "/edit");
    await app.press("label:Profiles");
    if (search) {
      await app.press("label:Search names or domains");
      await app.type("text:Search names or domains", "Dev");
      await app.keyboard.press("Escape");
      expect(app.shows("text:Team")).toBe(true);
    }
    await app.keyboard.press("Escape");
    expect(app.value(proxyInput)).toBe("http://old.test/edit");
  });
for (const width of [320, 640, 1060])
  test("sync notice leaves find controls usable at " + width, async () => {
    const { app } = await loggedIn(false, false, { width, content: "dev dev" });
    await app.press("text:Dev");
    await app.keyboard.press("mod+f");
    await app.type("text:Find", "dev");
    const bounds = app.layout("id:workspace");
    await app.press("label:Sync");
    await app.waitFor("Success");
    expect(app.layout("id:workspace")).toEqual(bounds);
    for (const name of ["Regex", "Match case", "Previous", "Next"]) {
      expect(app.shows("id:message-toast")).toBe(true);
      await app.press("label:" + name);
    }
  });
for (const [action, area] of [
  ["delete", "sidebar"],
  ["delete", "details"],
  ["restore", "sidebar"],
  ["restore", "details"],
  ["import", "sidebar"],
  ["preview", "sidebar"],
]) {
  test("narrow navigation keeps " + area + " during " + action, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      width: 640,
      deleted: action === "restore",
      hold: (a) => (a === action ? gate.waiting : undefined),
    });
    if (action === "import" || action === "preview") {
      await app.press("label:Settings and backups");
      await app.type("id:backup-json", "{}");
      await app.press("label:Preview import");
      if (action === "import") {
        await app.waitFor("label:Merge import");
        await app.press("label:Merge import");
      }
    } else {
      if (action === "restore") await app.press("label:Trash");
      await app.press("text:Dev");
      await app.press("label:Details");
      await app.press(action === "restore" ? "label:Restore" : "label:Move to trash");
    }
    try {
      await app.waitUntil(() => requests.length === (action === "import" ? 3 : 2));
      if (area === "details") {
        await app.press("label:Details");
        await app.press("label:Details");
      } else await app.press("label:Profiles");
    } finally {
      gate.release();
    }
    await app.waitUntil(() => app.accessibility("label:Sync")?.disabled === false);
    if (area === "details") expect(app.shows("label:Select")).toBe(true);
    else {
      expect(app.shows("id:workspace >> label:Profiles")).toBe(true);
      if (action === "preview") {
        await app.press("label:Profiles >> nth=0");
        expect(app.shows("label:Preview import")).toBe(true);
      }
    }
  });
}
for (const [action, destination] of [
  ["delete", "History"],
  ["restore", "History"],
  ["emptyTrash", "History"],
  ["import", "History"],
  ["import", "Settings and backups"],
]) {
  test("late write keeps " + destination + " after " + action, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      deleted: action === "restore" || action === "emptyTrash",
      hold: (a) => (a === action ? gate.waiting : undefined),
    });
    if (action === "import") {
      await app.press("label:Details");
      await app.press("label:Select");
      await app.press("text:Team");
      await app.press("label:Settings and backups");
      await app.type("id:backup-json", "{}");
      await app.press("label:Preview import");
      await app.waitFor("label:Merge import");
      await app.press("label:Merge import");
    } else if (action === "delete") {
      await app.press("text:Dev");
      await app.rightClick("role:button[Dev]");
      await app.press("text:Move to trash");
    } else {
      await app.press("label:Trash");
      await app.press("text:Dev");
      if (action === "restore") await app.press("label:Restore");
      else {
        await app.press("label:Empty trash");
        await app.press("label:Confirm");
      }
    }
    await app.waitUntil(() => requests.length === (action === "import" ? 3 : 2));
    try {
      await app.press("label:" + destination);
    } finally {
      gate.release();
    }
    await app.waitFor("Saved");
    expect(app.shows(destination === "History" ? "label:Save limit" : "label:Language")).toBe(true);
    if (action === "delete") expect(app.shows("text:Dev")).toBe(false);
    if (action === "restore" || action === "import") {
      await app.keyboard.press("Escape");
      if (action === "import") await app.press("text:Dev");
      expect(app.shows("text:::1 dev.test")).toBe(true);
      expect(app.shows("label:Trash · 2")).toBe(false);
      expect(app.accessibility("id:workspace >> label:Profiles")?.pressed).toBe("true");
    }
  });
}
for (const field of ["Find", "Replace with", "Search names or domains"]) {
  test("comment shortcut ignores input " + field, async () => {
    const { app, requests } = await loggedIn();
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    if (field === "Search names or domains") await app.press("label:Search names or domains");
    else await app.keyboard.press("mod+f");
    await app.type("text:" + field, "dev");
    await app.keyboard.press("mod+/");
    await app.press("label:History");
    await app.waitFor("label:Save limit");
    expect(requests.length).toBe(1);
    expect(app.storage()[draftStorageKey("one", "1")]).toBe(undefined);
  });
}
for (const width of [640, 1060]) {
  test("batch from trash leaves the deleted target at " + width, async () => {
    const { app } = await loggedIn(false, false, {
      width,
      trash: [{ id: "gone", title: "Gone", type: "local", on: false }],
    });
    await app.press("label:Trash");
    await app.press("text:Gone");
    await app.press("label:Details");
    await app.press("label:Select");
    await app.press("text:Dev");
    expect(app.shows("label:Trash · 1")).toBe(true);
    if (width === 640) await app.press("label:Details");
    expect(app.shows("label:Delete forever")).toBe(false);
    expect(app.shows("label:Restore")).toBe(false);
    expect(app.shows("text:sandbox.hosts")).toBe(true);
  });
}
for (const route of ["search", "import", "create"]) {
  test("opening target clears batch via " + route, async () => {
    const { app } = await loggedIn();
    await app.press("label:Details");
    await app.press("label:Select");
    await app.press("text:Team");
    expect(app.shows("label:Trash · 1")).toBe(true);
    if (route === "search") {
      await app.press("label:Find and replace");
      await app.type("id:global-search", "dev");
      await app.waitFor("label:Dev · 1:5");
      await app.press("label:Dev · 1:5");
    } else if (route === "import") {
      await app.press("label:Settings and backups");
      await app.type("id:backup-json", "{}");
      await app.press("label:Preview import");
      await app.waitFor("label:Merge import");
      await app.press("label:Merge import");
    } else {
      await app.press("label:New");
      await app.type("text:Name", "Added");
      await app.press("Save profile");
    }
    await app.waitFor("label:Select");
    expect(app.accessibility("label:Select")?.pressed).toBe("false");
    expect(app.shows("label:Trash · 1")).toBe(false);
  });
}
test("unmounted language menu releases shortcuts after login", async () => {
  const { app } = await loggedIn(false, false, { syncDelay: 550 });
  await app.press("label:Settings and backups");
  await app.press("label:Disconnect");
  await app.type("text:Access code", "again");
  await app.press("Connect to local service");
  await app.press("label:Language");
  await app.waitFor("label:Dev");
  await app.keyboard.press("mod+n");
  expect(app.shows("Save profile")).toBe(true);
});
test("unmounted context menu releases shortcuts after polling", async () => {
  let deleted = false;
  const { app } = await loggedIn(false, false, {
    poll: () => {
      deleted = true;
    },
    purged: () => deleted,
  });
  await app.rightClick("text:Dev");
  await app.waitFor("Move to trash");
  await app.waitUntil(() => !app.shows("text:Dev"));
  await app.keyboard.press("mod+f");
  expect(app.shows("label:Previous")).toBe(true);
});
test("busy sync disables history writes and editor targets without blocking navigation", async () => {
  const { app, requests } = await loggedIn(false, false, { syncDelay: 1000 });
  await app.press("label:Merged preview");
  await app.press("label:Sync");
  await app.waitUntil(() => requests.length === 2);
  for (const selector of ["label:Reapply", "label:Merged preview", "role:button[Dev]"])
    expect(app.accessibility(selector)?.disabled).toBe(true);
  await app.press("label:History");
  const date = "2026-12-27T01:02:03Z";
  for (const selector of [
    "label:Clear history",
    "label:Delete >> nth=0",
    "label:" + date,
    "label:" + new Date(date).toLocaleString(),
  ])
    expect(app.accessibility(selector)?.disabled).toBe(true);
  await app.waitFor("Success");
  expect(app.accessibility("label:Clear history")?.disabled).toBe(false);
  expect(requests.length).toBe(2);
});
for (const destination of ["history", "return", "stay"]) {
  test("failed preview respects navigation to " + destination, async () => {
    const { app, requests } = await loggedIn(false, false, { previewError: true, delay: 500 });
    await app.press("label:Settings and backups");
    await app.type("id:backup-json", "{}");
    await app.press("label:Preview import");
    await app.waitUntil(() => requests.length === 2);
    if (destination !== "stay") await app.press("label:History");
    if (destination === "return") await app.press("label:Settings and backups");
    await app.waitUntil(
      () =>
        app.accessibility(destination === "history" ? "label:Save limit" : "label:Preview import")
          ?.disabled === false,
    );
    expect(app.shows("id:message-toast")).toBe(destination === "stay");
  });
}
for (const height of [320, 375, 400, 480]) {
  test("rail stays reachable below certificate warning at " + height, async () => {
    const { app } = await loggedIn(false, false, {
      width: 640,
      height,
      remote: { ca_removed: true },
    });
    const rail = "label:Settings and backups";
    if (app.layout(rail)?.clipped) await app.scroll(rail, 300);
    const settings = app.layout(rail)!;
    const workspace = app.layout("id:workspace")!;
    expect(settings.y + settings.height <= workspace.y + workspace.height).toBe(true);
    await app.press(rail);
    expect(app.shows("label:Language")).toBe(true);
  });
}
test("narrow translated status controls stay reachable when out of sync", async () => {
  const { app } = await loggedIn(false, false, { width: 320 });
  await app.press("label:Dev");
  await app.waitFor("Saved");
  await app.press("label:Merged preview");
  await app.setLocaleSettings({ languages: ["fr"] });
  const sync = app.layout("label:Recharger")!;
  expect(sync.x + sync.width <= 320 && !sync.clipped).toBe(true);
  await app.press("label:Recharger");
});
for (const width of [320, 375]) {
  test("form errors leave wrapped delete action reachable at " + width, async () => {
    const { app, requests } = await loggedIn(false, false, { width });
    await app.rightClick("text:Dev");
    await app.press("text:Edit");
    await app.clear("text:Dev");
    await app.press("Save profile");
    await app.waitFor("Enter a name");
    await app.press("label:Move to trash");
    expect(requests[1]).toMatchObject({ action: "delete", id: "1" });
  });
}
test("short editor keeps the matching line visible below search", async () => {
  const { app } = await loggedIn(false, false, { width: 760, height: 320 });
  await app.press("text:Dev");
  await app.press("label:Details");
  await app.keyboard.press("mod+f");
  const body = app.layout("text:::1 dev.test")!;
  const workspace = app.layout("id:workspace")!;
  expect(body.y + body.height <= workspace.y + workspace.height && !body.clipped).toBe(true);
  await app.scroll("label:Regex", 400);
  expect(app.layout("label:Replace all")?.clipped).toBe(false);
});
test("long translations wrap inside the narrow global search panel", async () => {
  const { app } = await loggedIn(false, false, { width: 320 });
  await app.keyboard.press("mod+shift+f");
  await app.setLocaleSettings({ languages: ["pt"] });
  const button = app.layout("label:Substituir todas as correspondências locais")!;
  const input = app.layout("id:global-search")!;
  expect(button.x + button.width <= input.x + input.width).toBe(true);
  expect(button.clipped).toBe(false);
});
test("short navigation fits above the status bar", async () => {
  const { app } = await loggedIn(false, false, { width: 640, height: 320 });
  const settings = app.layout("label:Settings and backups")!;
  const workspace = app.layout("id:workspace")!;
  expect(settings.y + settings.height <= workspace.y + workspace.height).toBe(true);
  await app.press("label:Settings and backups");
});
for (const width of [760, 1060]) {
  test("collapsed trash highlights the visible preview at " + width, async () => {
    const { app } = await loggedIn(false, false, { width });
    await app.press("label:Merged preview");
    await app.press("label:Trash");
    await app.press("label:Profiles >> nth=0");
    expect(app.accessibility("label:Trash")?.pressed).toBe("false");
    expect(app.accessibility("label:Merged preview")?.pressed).toBe("true");
    expect(app.shows("label:Reapply")).toBe(true);
  });
}
test("submitted trim cannot be dismissed while recording", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    hold: (action) => (action === "recording" ? gate.waiting : undefined),
  });
  await app.press("label:History");
  await app.press("Save limit");
  await app.press("label:Confirm");
  await app.waitUntil(() => requests.length === 2);
  try {
    expect(app.accessibility("label:Cancel")?.disabled).toBe(true);
    await expect(app.press("label:Cancel")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });
    await app.keyboard.press("Escape");
    await app.press("id:confirm-backdrop", { position: { x: 5, y: 5 } });
    expect(app.shows("label:Confirm")).toBe(true);
  } finally {
    gate.release();
  }
  await app.waitFor("Saved");
  expect(app.shows("label:Confirm")).toBe(false);
});
test("filtering removes hidden profiles from batch deletion", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:Details");
  await app.press("label:Select");
  await app.press("text:Dev");
  await app.press("label:Search names or domains");
  await app.type("text:Search names or domains", "Team");
  await app.press("text:Team");
  expect(app.shows("label:Trash · 1")).toBe(true);
  await app.press("label:Trash · 1");
  expect(requests[1]).toMatchObject({ action: "delete", id: "2" });
});
for (const back of [true, false]) {
  test("late preview respects navigation, returned to settings: " + back, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      hold: (action) => (action === "preview" ? gate.waiting : undefined),
    });
    await app.press("label:Settings and backups");
    await app.type("id:backup-json", "{}");
    await app.press("label:Preview import");
    await app.waitUntil(() => requests.length === 2);
    await app.press("label:History");
    if (back) await app.press("label:Settings and backups");
    gate.release();
    await app.waitUntil(
      () => !app.accessibility(back ? "label:Preview import" : "label:Save limit")?.disabled,
    );
    expect(app.shows(back ? "id:backup-json" : "id:history-limit")).toBe(true);
    expect(app.shows("label:Dependency")).toBe(false);
  });
}
for (const width of [640, 1060]) {
  test("starting batch selection reveals profiles at " + width, async () => {
    const { app } = await loggedIn(false, false, { width });
    if (width === 1060) await app.press("label:Trash");
    await app.press("label:Details");
    await app.press("label:Select");
    expect(app.shows("label:Cancel")).toBe(true);
    await app.press("text:Dev");
    expect(app.shows("label:Trash · 1")).toBe(true);
  });
}
test("editor exposes case matching inherited from global results", async () => {
  const { app } = await loggedIn(false, false, { content: "Dev dev" });
  await app.press("label:Find and replace");
  await app.type("id:global-search", "Dev");
  await app.waitFor("label:Dev · 1:1");
  await app.press("label:Dev · 1:1");
  await app.waitFor("label:Previous");
  expect(app.accessibility("label:Match case")?.pressed).toBe("true");
  await app.press("label:Match case");
  await app.type("text:Replace with", "X");
  await app.press("label:Replace all");
  await app.waitFor("text:X X");
});
for (const overlay of ["messages", "recovery", "language", "context"]) {
  test("new shortcut waits for " + overlay + " to close", async () => {
    const { app } = await loggedIn(overlay === "recovery");
    if (overlay === "messages") await app.press("label:Messages");
    if (overlay === "language") {
      await app.press("label:Settings and backups");
      await app.press("label:Language");
    }
    if (overlay === "context") await app.rightClick("text:Dev");
    await app.keyboard.press("mod+n");
    expect(app.texts().includes("New profile")).toBe(false);
    if (overlay === "messages" || overlay === "recovery") await app.press("label:Close");
    else await app.keyboard.press("Escape");
    await app.keyboard.press("mod+n");
    expect(app.shows("Save profile")).toBe(true);
  });
}
test("opening merged preview leaves trash and restores Reapply", async () => {
  const { app } = await loggedIn();
  await app.press("label:Trash");
  await app.press("label:Merged preview");
  expect(app.accessibility("label:Trash")?.pressed).toBe("false");
  expect(app.accessibility("label:Merged preview")?.pressed).toBe("true");
  expect(app.accessibility("label:Reapply")?.disabled).toBe(false);
});
test("closing narrow trash restores Reapply for the visible merged preview", async () => {
  const { app } = await loggedIn(false, false, { width: 640 });
  await app.press("label:Merged preview");
  await app.press("label:Profiles");
  await app.press("label:Trash");
  expect(app.shows("label:Reapply")).toBe(false);
  await app.press("label:Profiles >> nth=0");
  expect(app.shows("text:Merged preview")).toBe(true);
  expect(app.accessibility("label:Reapply")?.disabled).toBe(false);
});
test("narrow profiles highlight follows the list without discarding the preview", async () => {
  const { app } = await loggedIn(false, false, { width: 640 });
  await app.press("label:Merged preview");
  await app.press("label:Profiles");
  await app.press("label:Trash");
  const list = "id:workspace >> label:Profiles";
  await app.press(list);
  expect(app.shows("text:Dev")).toBe(true);
  expect(app.accessibility(list)?.pressed).toBe("true");
  expect(app.accessibility("label:Merged preview")?.pressed).toBe("false");
  await app.press("label:Profiles >> nth=0");
  expect(app.shows("label:Reapply")).toBe(true);
});
for (const source of ["details", "sidebar", "shortcut"]) {
  test("narrow editor find reveals the editor from " + source, async () => {
    const { app } = await loggedIn(false, false, { width: 640 });
    if (source === "details") await app.press("label:Details");
    if (source === "shortcut") await app.keyboard.press("mod+f");
    else await app.press(source === "details" ? "id:workspace >> label:Find" : "label:Find");
    expect(app.shows("label:Previous")).toBe(true);
    await app.press("label:Profiles");
    expect(app.accessibility("label:Find")?.pressed).toBe("false");
    await app.press("label:Find");
    expect(app.shows("label:Previous")).toBe(true);
    await app.press("label:Find");
    expect(app.shows("label:Previous")).toBe(false);
  });
}
test("folder disables editor find after a matching profile search", async () => {
  const { app } = await loggedIn(false, false, {
    extra: [{ id: "f", type: "folder", title: "Folder", on: false, children: [] }],
  });
  await app.press("text:Dev");
  await app.keyboard.press("mod+f");
  await app.type("text:Find", "dev");
  expect(app.accessibility("label:Next")?.disabled).toBe(false);
  await app.press("text:Folder");
  await app.keyboard.press("mod+f");
  expect(app.shows("label:Next")).toBe(false);
  expect(app.accessibility("label:Find")?.disabled).toBe(true);
  await app.press("label:Details");
  expect(app.accessibility("id:workspace >> label:Find")?.disabled).toBe(true);
});
test("Details opens from settings even if previously open in the editor", async () => {
  const { app } = await loggedIn();
  await app.press("label:Details");
  await app.waitFor("text:sandbox.hosts");
  await app.press("label:Settings and backups");
  expect(app.accessibility("label:Details")?.pressed).toBe("false");
  await app.press("label:Details");
  expect(app.shows("text:sandbox.hosts")).toBe(true);
  expect(app.accessibility("label:Details")?.pressed).toBe("true");
  await app.press("label:Details");
  expect(app.shows("text:sandbox.hosts")).toBe(false);
});
test("rail selection, search actions and history checkboxes follow the current view", async () => {
  const { app } = await loggedIn();
  await app.press("label:Merged preview");
  await app.press("label:Find and replace");
  expect(app.accessibility("label:Merged preview")?.pressed).toBe("false");
  expect(app.accessibility("label:Find and replace")?.pressed).toBe("true");
  expect(app.accessibility("label:Replace all local matches")?.disabled).toBe(true);
  const regex = app.layout("label:Regex")!;
  expect(app.layout("label:Match case")!.x - regex.x - regex.width >= 8).toBe(true);
  await app.press("label:History");
  const date = "label:2026-12-27T01:02:03Z";
  expect(app.accessibility(date)?.role).toBe("checkbox");
  expect(app.texts().includes("✓")).toBe(false);
  await app.press(date);
  expect(app.accessibility(date)?.checked).toBe("true");
  expect(app.texts().filter((text) => text === "✓").length).toBe(1);
  await app.press(date);
  expect(app.texts().includes("✓")).toBe(false);
});
test("disconnect ignores an outstanding sync", async () => {
  const { app, requests } = await loggedIn(false, false, { syncDelay: 500 });
  await app.keyboard.press("mod+,");
  await app.press("label:Sync");
  await app.waitUntil(() => requests.length === 2);
  await app.press("label:Disconnect");
  await app.waitFor("Connect to local service");
  await new Promise<void>((resolve) => setTimeout(resolve, 600));
  expect(app.shows("label:Dev")).toBe(false);
  await app.waitFor("Connect to local service");
});
test("reconnecting does not wait for an old sync or release a new save", async () => {
  const old = responseGate(),
    current = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    hold: (action, count) =>
      count === 2 ? old.waiting : action === "toggle" ? current.waiting : undefined,
  });
  await app.keyboard.press("mod+,");
  await app.press("label:Sync");
  await app.waitUntil(() => requests.length === 2);
  await app.press("label:Disconnect");
  await app.type("text:Access code", "fixture");
  await app.press("Connect to local service");
  await app.waitFor("label:Dev");
  await app.press("label:Dev");
  await app.waitUntil(() => requests.length === 4);
  old.release();
  await app.wait(150);
  await expect(app.press("label:Sync")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(requests.length).toBe(4);
  current.release();
  await app.waitFor("Saved");
});
test("shared folder disclosure hides descendants without toggling them", async () => {
  const { app, requests } = await loggedIn(false, false, {
    extra: [
      {
        id: "folder",
        type: "folder",
        title: "Folder",
        on: false,
        children: [{ id: "inside", type: "local", title: "Inside", on: false }],
      },
    ],
  });
  await app.waitFor("text:Inside");
  await app.press("label:Collapse");
  await app.waitFor("label:Expand");
  expect(app.shows("text:Inside")).toBe(false);
  await app.press("label:Expand");
  await app.waitFor("text:Inside");
  expect(requests.length).toBe(1);
});
test("overwrite requires explicit confirmation after cancelling a switch", async () => {
  const { app, requests } = await loggedIn(false, false, { overwrite: true });
  await app.press("label:Dev");
  await app.waitFor("label:Confirm");
  await app.press("label:Cancel");
  await app.press("label:Dev");
  await app.waitFor("label:Confirm");
  expect(requests.length).toBe(1);
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "toggle",
    confirm: true,
    id: "1",
  });
});
for (const batch of [true, false]) {
  test("disconnected refresh never reports profiles or continues, batch: " + batch, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      extra: [
        {
          id: "4",
          type: "remote",
          title: "Private",
          url: "https://example.test",
          on: false,
        },
      ],
      hold: (action) => (action === "refresh" ? gate.waiting : undefined),
    });
    if (batch) {
      await app.press("label:Details");
      await app.press("label:Refresh all");
      await app.press("label:Settings and backups");
    } else {
      await app.rightClick("text:Team");
      await app.press("text:Edit");
      await app.press("Save profile");
      await app.waitFor("Saved");
      await app.keyboard.press("mod+,");
    }
    await app.waitUntil(() => requests.length === (batch ? 2 : 3));
    await app.press("label:Disconnect");
    if (!batch) {
      await app.type("text:Access code", "fixture");
      await app.press("Connect to local service");
      await app.waitFor("label:Dev");
    }
    const count = requests.length;
    gate.release();
    await app.wait(150);
    expect(requests.length).toBe(count);
    expect(app.shows("id:message-toast")).toBe(false);
  });
}
test("web sends the requested switch state and revision", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:Dev");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "toggle",
    id: "1",
    on: true,
    rev: 2,
  });
});

test("notices keep the workspace and form actions stable without covering fields", async () => {
  const { app } = await loggedIn();
  const before = app.layout("id:workspace");
  expect(!!before).toBe(true);
  await app.press("label:Dev");
  await app.waitFor("id:message-toast");
  expect(app.layout("id:workspace")).toEqual(before);
  await app.press("label:Dismiss");
  await app.waitUntil(() => !app.shows("id:message-toast"));
  expect(app.layout("id:workspace")).toEqual(before);
  await app.press("label:New");
  await app.waitFor("Save profile");
  const fields = app.layout("id:profile-fields");
  const save = app.layout("label:Save profile")!;
  await app.press("Save profile");
  await app.waitFor("Enter a name");
  const visible = app.layout("id:profile-fields")!;
  const notice = app.layout("id:message-toast")!;
  expect(visible.y + visible.height <= notice.y).toBe(true);
  expect(notice.y + notice.height <= save.y).toBe(true);
  expect(app.layout("label:Save profile")).toEqual(save);
  await app.press("label:Dismiss");
  expect(app.layout("id:profile-fields")).toEqual(fields);
  await app.press("Cancel");
  await app.press("label:Messages");
  await app.waitFor("Messages · 2");
  expect(app.texts()).toContain("Enabled · Dev");
  expect(app.texts()).toContain("Enter a name");
  await app.press("label:Delete >> nth=0");
  await app.waitFor("Messages · 1");
  await app.press("label:Clear messages");
  await app.waitFor("No messages yet");
  await app.press("label:Close");
  expect(app.layout("id:workspace")).toEqual(before);
});
test("interrupted writes can be inspected and reopened without changing the editor", async () => {
  const { app, requests } = await loggedIn(true);
  await app.waitFor("text:Recover system hosts");
  await app.press("label:Close");
  await app.press("label:Recover system hosts");
  await app.waitFor("text:Recover system hosts");
  await app.press("Restore previous content");
  expect(requests[1]).toMatchObject({
    action: "restorePending",
    rev: 2,
    pendingId: "journal-1",
  });
});
test("hover exposes edit and the menu edits the pointed profile without switching it", async () => {
  const { app, requests } = await loggedIn();
  await app.hover("text:Dev");
  await app.waitFor("label:Edit");
  expect(app.layout("label:Edit")!.width).toBe(24);
  await app.rightClick("text:Dev");
  await app.press("text:Edit");
  await app.waitFor("Edit profile");
  await app.press("Save profile");
  await app.waitFor("text:::1 dev.test");
  expect(requests[1]).toMatchObject({
    action: "update",
    id: "1",
    title: "Dev",
  });
});
test("profile menus target the clicked row and only refresh subscriptions", async () => {
  const { app, requests } = await loggedIn();
  await app.rightClick("text:Dev");
  await app.waitFor("Move to trash");
  expect(app.texts().includes("Refresh")).toBe(false);
  await app.press("Move to trash");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ action: "delete", id: "1" });
  await app.rightClick("text:Team");
  await app.waitFor("Refresh");
  await app.press("Refresh");
  await app.waitFor("Saved");
  expect(requests[2]).toMatchObject({ action: "refresh", id: "2" });
});

test("reserved view names remain editable profile IDs with independent content", async () => {
  const names = ["system", "preview", "history"];
  const { app } = await loggedIn(false, false, {
    extra: names.map((id) => ({
      id,
      title: "Local " + id,
      type: "local",
      on: false,
    })),
  });
  await app.waitFor("Read only");
  for (const id of names) {
    await app.press("text:Local " + id);
    await app.waitFor("text:::1 " + id + ".test");
    await app.press("text:System hosts");
    await app.waitFor("Read only");
    expect(app.texts().includes("::1 " + id + ".test")).toBe(false);
  }
});

test("object prototype names are ordinary profile IDs in draft batches", async () => {
  const ids = ["constructor", "toString", "__proto__"];
  const { app, requests } = await loggedIn(false, false, {
    extra: ids.map((id) => ({
      id,
      title: "Local " + id,
      type: "local",
      on: false,
    })),
    storage: {
      [draftStorageKey("one", "__proto__")]: JSON.stringify({
        id: "__proto__",
        base: "::1 __proto__.test",
        text: "changed",
      }),
    },
  });
  await app.press("label:Dev");
  await app.waitUntil(() => requests.length === 2);
  expect(requests[1]).toMatchObject({
    action: "toggle",
    drafts: [{ id: "__proto__", text: "changed" }],
  });
  await app.waitUntil(() => app.storage()[draftStorageKey("one", "__proto__")] === undefined);
});

test("context refresh processes only selected subscriptions despite a failure", async () => {
  const { app, requests } = await loggedIn(false, false, {
    errorCode: "invalid_subscription",
    extra: ["3", "4"].map((id) => ({
      id,
      title: "Remote " + id,
      type: "remote",
      on: false,
    })),
  });
  await app.press("text:Remote 3");
  await app.keyboard.down("ctrl");
  await app.press("text:Team");
  await app.keyboard.up("ctrl");
  await app.rightClick("text:Team");
  await app.press("Refresh");
  await app.waitUntil(() => requests.length === 3);
  expect(requests.slice(1)).toMatchObject([
    { action: "refresh", id: "3" },
    { action: "refresh", id: "2" },
  ]);
});

test("sync removes drafts only after permanent removal, including unopened profiles", async () => {
  const here = draftStorageKey("one", "1"),
    other = draftStorageKey("two", "1");
  const raw = JSON.stringify({ id: "1", base: "::1 dev.test", text: "edit" });
  let removed = false;
  const { app } = await loggedIn(false, false, {
    deleted: true,
    purged: () => removed,
    storage: { [here]: raw, [other]: raw },
  });
  expect(app.storage()[here]).toBe(raw);
  removed = true;
  await app.press("label:Sync");
  await app.waitUntil(() => app.storage()[here] === undefined);
  expect(app.storage()[other]).toBe(raw);
});

test("a second tab's newer draft survives acknowledgement and another reload", async () => {
  const k = draftStorageKey("one", "1");
  const v1 = { id: "1", text: "first", base: "saved" };
  const pending = { ...v1, pending: v1.text };
  const shared = memoryStorage(new Map([[k, JSON.stringify(v1)]]), () => {});
  const a = createDraftStore(shared),
    b = createDraftStore(shared);
  await a.update(k, (raw) =>
    sameDraft(parseDraft(raw, "1"), v1) ? JSON.stringify(pending) : undefined,
  );
  const v2 = { ...pending, text: "second" };
  await b.update(k, () => JSON.stringify(v2));
  await a.update(k, (raw) => acknowledgeDraft(raw, v1, pending));
  expect(await b.get(k)).toBe(JSON.stringify(v2));
  const { app } = await loggedIn(false, false, {
    content: "first",
    storage: { [k]: (await b.get(k))! },
  });
  await app.press("text:Dev");
  await app.waitFor("text:second");
  expect(JSON.parse(app.storage()[k])).toMatchObject({
    base: "first",
    text: "second",
  });
});

test("removing active rows skips folder children and prefers the following profile", () => {
  const rows = flatten([
    { id: "A", title: "A", type: "local", on: false },
    {
      id: "F",
      title: "F",
      type: "folder",
      on: false,
      children: [{ id: "B", title: "B", type: "local", on: false }],
    },
    { id: "C", title: "C", type: "local", on: false },
  ]);
  expect(afterTrash(rows, ["F"], "B")).toBe("C");
  expect(afterTrash(rows, ["F", "C"], "F")).toBe("A");
  expect(afterTrash(rows, ["F"], "A")).toBe(undefined);
  expect(afterTrash(rows, ["F", "C", "A"], "C")).toBe(null);
});

test("links require a hosts comment and exclude trailing punctuation", () => {
  expect(commentLinks("::1 host # (https://example.test/a#fragment).")).toEqual([
    { column: 12, url: "https://example.test/a#fragment" },
  ]);
  expect(commentLinks("::1 host ; https://outside.test/")).toEqual([]);
});

test("partial import removes dependent groups and reselects dependencies", () => {
  const folder: Item = {
    id: "f",
    type: "folder",
    title: "F",
    on: false,
    children: [
      { id: "a", title: "A", on: false, type: "local" },
      { id: "b", title: "B", on: false, type: "local" },
      { id: "g", title: "G", on: false, type: "group", include: ["a"] },
    ],
  };
  const rows = flatten([folder]);
  expect(selectImports(rows, leaves(folder), rows[1], false)).toEqual(["b"]);
  expect(selectImports(rows, [], rows[3], true)).toEqual(["a", "g"]);
});
test("global search addresses individual occurrences and always replaces literally", () => {
  const text = "aa aa\naa";
  const index = searchIndex(
    flatten([{ id: "a", type: "local", title: "A", on: false }]),
    { a: text },
    /(aa)/g,
  ).next();
  if (!index.done) throw Error("unexpected yield");
  const hits = Array.from({ length: index.value.hits.length }, (_, i) => index.value.hits.at(i));
  expect(hits.map((h) => h.anchor)).toEqual([
    { line: 0, column: 0 },
    { line: 0, column: 3 },
    { line: 1, column: 0 },
  ]);
  expect(replaceAt(text, /(aa)/g, "[$1]", hits[1].index)).toBe("aa [$1]\naa");
  expect(replaceAt(text, /aa/g, "$1")).toBe("$1 $1\n$1");
});
test("comment ranges deduplicate lines and omit the end at column zero", () => {
  const at = (line: number) => ({ line, column: 0 });
  const edits = lineEdits("  # a\n# b\nc", [
    { anchor: at(2), head: at(0) },
    { anchor: at(1), head: at(1) },
  ]);
  expect(edits.map((e) => [e.range.start.line, e.range.start.column, e.text])).toEqual([
    [0, 2, ""],
    [1, 0, ""],
  ]);
});

test("discard can be cancelled and leaving for history applies the draft", async () => {
  const { app, requests } = await loggedIn();
  await app.press("text:Dev");
  await app.waitFor("text:::1 dev.test");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("Control+/");
  await app.waitFor("label:Discard draft");
  await app.press("label:Discard draft");
  await app.waitFor("Cancel");
  await app.press("Cancel");
  await app.waitFor("label:Discard draft");
  await app.press("label:History");
  await app.waitFor("Save limit");
  expect(requests[1]).toMatchObject({
    action: "save",
    drafts: [{ id: "1", text: "# ::1 dev.test" }],
  });
});

test("preferences shortcut opens settings from the editor", async () => {
  const { app } = await loggedIn();
  await app.keyboard.press("mod+,");
  await app.waitFor("Appearance");
  expect(app.texts().includes("Save command")).toBe(false);
  expect(app.texts().includes("Data directory")).toBe(false);
});

test("failed draft application prevents opening preferences", async () => {
  const { app } = await loggedIn(false, true);
  await app.press("text:Dev");
  await app.waitFor("text:::1 dev.test");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("mod+/");
  await app.waitFor("label:Discard draft");
  await app.keyboard.press("mod+,");
  await app.waitFor("write failed");
  expect(app.shows("label:Discard draft")).toBe(true);
  expect(app.texts().includes("Appearance")).toBe(false);
});

for (const operation of ["clear", "trim", "delete viewed", "delete other"]) {
  test("viewed snapshot after " + operation, async () => {
    const { app } = await loggedIn();
    await app.press("label:History");
    await app.press("label:" + new Date("2026-12-26T01:02:03Z").toLocaleString());
    await app.waitFor("text:second");
    await app.press("label:History");
    await app.press(
      operation === "clear"
        ? "Clear history"
        : operation === "trim"
          ? "Save limit"
          : operation === "delete viewed"
            ? "label:Delete >> nth=1"
            : "label:Delete >> nth=0",
    );
    await app.press("label:Confirm");
    await app.waitFor("Saved");
    await app.press("label:Dismiss");
    await app.press("label:Back");
    const retained = operation === "delete other";
    expect(app.shows("text:second")).toBe(retained);
    expect(app.shows("label:New from snapshot")).toBe(retained);
  });
}
for (const network of [false, true]) {
  const panel = network ? "label:Settings and backups" : "label:History";
  const field = network ? "text:http://old.test" : "id:history-limit";
  const save = network ? "Save network settings" : "Save limit";
  const edit = network ? "http://edited.test" : "53";
  test("returning during a save shows the committed " + edit, async () => {
    const gate = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      hold: (action) => (action === (network ? "network" : "recording") ? gate.waiting : undefined),
    });
    await app.press(panel);
    await app.type(field, " ");
    await app.keyboard.press("mod+a");
    await app.type(field, edit);
    await app.press(save);
    await app.waitUntil(() => requests.length === 2);
    await app.press(network ? "label:History" : "label:Settings and backups");
    await app.press(panel);
    gate.release();
    await app.waitFor("Saved");
    expect(app.shows("text:" + edit)).toBe(true);
    await app.press(save);
    await app.waitUntil(() => requests.length === 3);
    expect(requests[2]).toMatchObject(network ? { proxy: edit } : { limit: 53 });
  });
  test("reopening the current panel keeps pending " + edit, async () => {
    const { app } = await loggedIn(false, false, { width: network ? 1060 : 640 });
    await app.press(panel);
    await app.type(field, " ");
    await app.keyboard.press("mod+a");
    await app.type(field, edit);
    await app.press("label:Sync");
    await app.waitFor("label:Restore my edits");
    if (!network) await app.press("label:Profiles");
    await app.press(panel);
    expect(app.shows("label:Restore my edits")).toBe(true);
    if (network) await app.keyboard.press("mod+,");
    await app.press("label:Restore my edits");
    expect(app.shows("text:" + edit)).toBe(true);
  });
  test("normalized setting stays saved for " + (network ? "proxy" : "limit"), async () => {
    const { app, requests } = await loggedIn();
    await app.press(panel);
    await app.type(field, " ");
    if (!network) {
      await app.keyboard.press("mod+a");
      await app.type(field, "005");
    }
    await app.press(save);
    await app.waitFor("Saved");
    expect(requests[1]).toMatchObject(network ? { proxy: "http://old.test " } : { limit: 5 });
    await app.waitFor(network ? "text:http://old.test" : "text:5");
    await app.press("label:Sync");
    await app.waitFor("Success");
    expect(app.shows("label:Restore my edits")).toBe(false);
  });
}
test("normalizing a saved proxy preserves later typing", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    hold: (action) => (action === "network" ? gate.waiting : undefined),
  });
  await app.press("label:Settings and backups");
  await app.type("text:http://old.test", " ");
  await app.press("Save network settings");
  await app.waitUntil(() => requests.length === 2);
  await app.type("text:http://old.test", "later");
  gate.release();
  await app.waitFor("Saved");
  await app.waitFor("text:http://old.test later");
});
test("reconnecting to the same directory forgets a deleted snapshot", async () => {
  let deleted = false;
  const { app } = await loggedIn(false, false, { emptyHistory: () => deleted });
  await app.press("label:History");
  await app.press("label:" + new Date("2026-12-27T01:02:03Z").toLocaleString());
  await app.waitFor("text:first");
  await app.press("label:Settings and backups");
  await app.press("label:Disconnect");
  deleted = true;
  await app.type("text:Access code", "fixture");
  await app.press("Connect to local service");
  await app.waitFor("label:Dev");
  expect(app.shows("text:first")).toBe(false);
  expect(app.shows("text:Snapshot")).toBe(false);
  await app.press("label:History");
  expect(app.shows("label:2026-12-27T01:02:03Z")).toBe(false);
});
test("history deletion confirms the exact selection and cancellation sends nothing", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:History");
  await app.waitFor("Save limit");
  await app.press("label:Delete >> nth=0");
  await app.waitFor("Delete · 1?");
  await app.press("Cancel");
  expect(requests.length).toBe(1);
  await app.press("label:2026-12-27T01:02:03Z");
  await app.press("label:2026-12-26T01:02:03Z");
  await app.press("label:Delete · 2");
  await app.waitFor("Delete · 2?");
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "deleteHistory",
    indices: [0, 1],
    confirm: true,
    rev: 2,
  });
});

for (const [locale, label] of [
  ["zh-Hant", "連線至本機服務"],
  ["ja", "ローカルサービスに接続"],
  ["ko", "로컬 서비스에 연결"],
]) {
  test("localizes web sign-in for " + locale, async () => {
    const app = await open("./App.tsx", {
      platform: "web",
      locale,
      width: 900,
      height: 700,
    });
    await app.waitFor(label);
  });
}

test("global replace changes only the chosen occurrence in a profile", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:Find and replace");
  await app.waitFor("Search all saved sources");
  await app.type("text:Search all saved sources", "e");
  await app.type("text:Replace with", "X");
  await app.waitFor("Found 2 matches");
  await app.press("label:Replace >> nth=1");
  await app.waitFor("label:Confirm");
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "replace",
    entries: { "1": "::1 dev.tXst" },
  });
});

test("undo in flight is rebased onto the acknowledged draft and remains clickable", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    hold: (action) => (action === "save" ? gate.waiting : undefined),
  });
  await app.press("text:Dev");
  await app.waitFor("text:::1 dev.test");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("mod+/");
  await app.waitFor("label:Pending");
  const draft = draftStorageKey("one", "1");
  try {
    await app.press("label:History");
    await app.waitUntil(() => requests.length === 2);
    expect(JSON.parse(app.storage()[draft]).pending).toBe("# ::1 dev.test");
    await app.press("text:# ::1 dev.test");
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => JSON.parse(app.storage()[draft]).text === "::1 dev.test");
  } finally {
    gate.release();
  }
  await app.waitUntil(
    () => !!app.storage()[draft] && JSON.parse(app.storage()[draft]).base === "# ::1 dev.test",
  );
  expect(JSON.parse(app.storage()[draft]).text).toBe("::1 dev.test");
  await app.waitUntil(() => app.accessibility("label:Pending")?.disabled === false);
  await app.press("label:Pending");
  await app.waitUntil(() => requests.length === 3);
  expect(requests[2]).toMatchObject({
    action: "save",
    drafts: [{ text: "::1 dev.test", base: "# ::1 dev.test" }],
  });
});
test("draft storage separates directories and a damaged draft can be discarded", async () => {
  const here = draftStorageKey("one", "1"),
    other = draftStorageKey("two", "1");
  const stored = JSON.stringify({
    id: "1",
    text: "unrelated",
    base: "::1 dev.test",
  });
  const old = "draft:sandbox.hosts:1";
  const { app } = await loggedIn(false, false, {
    storage: { [here]: "{", [other]: stored, [old]: stored },
  });
  expect(app.storage()[old]).toBe(stored);
  await app.press("text:Dev");
  await app.waitFor("label:Discard draft");
  await app.press("label:Discard draft");
  await app.press("label:Confirm");
  await app.waitUntil(() => app.storage()[here] === undefined);
  expect(app.storage()[other]).toBe(stored);
});
test("only DNS subscriptions fall back to the legacy URL and explicit names win", () => {
  const item: Item = {
    type: "remote",
    id: "test",
    title: "Test",
    on: false,
    url: "https://Legacy.Test:443/path",
  };
  expect(domainNames(item)).toEqual([]);
  expect(domainNames({ ...item, source: "domain", domains: [" BÜCHER.de "] })).toEqual([
    "xn--bcher-kva.de",
  ]);
  expect(domainNames({ ...item, source: "domain", domains: ["bücher.de/path"] })).toEqual([
    "xn--bcher-kva.de",
  ]);
  expect(domainNames({ ...item, source: "domain" })).toEqual(["legacy.test"]);
  expect(domainNames({ ...item, source: "domain", domains: ["batch.test"] })).toEqual([
    "batch.test",
  ]);
});

test("empty DNS subscriptions do not advertise a refresh interval", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      auto: true,
      domains: [],
      url: "old.test",
      refresh_interval: 60,
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("Auto refresh · Disabled");
  expect(app.texts().includes("Auto refresh · 60 s")).toBe(false);
  expect(app.enabled("label:Refresh")).toBe(false);
  expect(app.enabled("label:Refresh all")).toBe(false);
});

test("file refresh is desktop only and legacy DNS still permits manual refresh", async () => {
  const file: Item = { id: "2", title: "Team", type: "remote", on: false, url: "FILE:///hosts" };
  expect(refreshBlock(file, false)).toBe(undefined);
  expect(refreshBlock({ ...file, source: "domain", url: "legacy.test", auto: false }, true)).toBe(
    undefined,
  );
  const { app } = await loggedIn(false, false, { remote: file });
  await app.press("text:Team");
  await app.press("label:Details");
  expect(app.enabled("label:Refresh")).toBe(false);
  expect(app.enabled("label:Refresh all")).toBe(false);
});

for (const standaloneWeb of [true, false]) {
  test("web file schedule reflects the host mode, standalone: " + standaloneWeb, async () => {
    const { app } = await loggedIn(false, false, {
      standaloneWeb,
      remote: { url: "file:///hosts", auto: true, refresh_interval: 60 },
    });
    await app.press("text:Team");
    await app.press("label:Details");
    await app.waitFor("Auto refresh · " + (standaloneWeb ? "Disabled" : "60 s"));
    expect(app.enabled("label:Refresh")).toBe(false);
  });
}

test("web refresh all skips files and empty DNS subscriptions", async () => {
  const { app, requests } = await loggedIn(false, false, {
    extra: [
      { id: "3", title: "File", type: "remote", on: false, url: "file:///hosts" },
      {
        id: "4",
        title: "Empty",
        type: "remote",
        on: false,
        source: "domain",
        domains: [],
        url: "old.test",
      },
    ],
  });
  await app.press("label:Details");
  await app.press("label:Refresh all");
  await app.waitFor("Desktop only · 1 · File\nEnter at least one domain. · 1 · Empty");
  expect(requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ action: "refresh", id: "2" });
});

for (const clicked of ["Dev", "Team"]) {
  test("mixed selection refresh from " + clicked, async () => {
    const { app, requests } = await loggedIn();
    await app.press("text:Dev");
    await app.keyboard.down("ctrl");
    await app.press("text:Team");
    await app.keyboard.up("ctrl");
    await app.rightClick(clicked === "Dev" ? "text:Dev >> nth=1" : "text:Team");
    await app.press("Refresh");
    await app.waitUntil(() => requests.length === 2);
    expect(requests[1]).toMatchObject({ action: "refresh", id: "2" });
  });
}

test("imported DNS details wait for a complete refresh before showing the interval", async () => {
  const { app } = await loggedIn(false, false, {
    imported: true,
    remote: {
      source: "domain",
      domains: ["a.test", "b.test"],
      domain_refresh_status: "partial",
      refresh_interval: 60,
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("Auto refresh · Waiting for first complete refresh");
  expect(app.texts().includes("Auto refresh · 60 s")).toBe(false);
});

test("already scheduled DNS subscriptions still show the interval on partial failure", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      domains: ["a.test", "b.test"],
      domain_refresh_status: "partial",
      refresh_interval: 60,
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("Auto refresh · 60 s");
});

test("DNS details translate failure codes and HTTP status in the current language", async () => {
  const codes = ["dns_timeout", "dns_network", "dns_no_ipv4", "dns_http"];
  const domains = codes.map((_, i) => "a" + i + ".test");
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      domains,
      domain_results: codes.map((error, i) => ({
        domain: domains[i],
        status: "failed",
        ips: [],
        error,
        error_status: error === "dns_http" ? 503 : undefined,
      })),
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("DNS query timed out. Please retry.");
  await app.press("label:Settings and backups");
  await app.press("label:Language");
  await app.keyboard.press("End");
  await app.keyboard.press("Enter");
  await app.press("label:返回");
  await app.waitFor("DNS 查询超时，请重试。");
  await app.waitFor("DNS 请求失败，请检查网络或在设置中更换 DNS 服务商。");
  await app.waitFor("未找到 IPv4（A）记录。");
  await app.waitFor("DNS 服务返回 HTTP 503。");
});
test("a removed CA identifies the affected subscription and disables scheduled refresh", async () => {
  const { app } = await loggedIn(false, false, {
    remote: { ca_removed: true, auto: false, refresh_interval: 60 },
  });
  await app.waitFor(
    "1 · Invalid CA removed. Review and save the subscription, then refresh manually.",
  );
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("Auto refresh · Disabled");
  expect(app.enabled("label:Refresh")).toBe(false);
  expect(app.enabled("label:Refresh all")).toBe(false);
});

test("CA warnings identify all profiles including nested trash and disable context refresh", async () => {
  const blocked: Item = { id: "3", title: "Blocked", type: "remote", on: false, ca_removed: true };
  const { app } = await loggedIn(false, false, {
    remote: { ca_removed: true },
    extra: [blocked],
    trash: [
      { id: "f", title: "Folder", type: "folder", on: false, children: [{ ...blocked, id: "4" }] },
    ],
  });
  await app.waitFor(
    "3 · Invalid CA removed. Review and save the subscription, then refresh manually.",
  );
  await app.waitFor("Profiles · Blocked, Team");
  await app.waitFor("Trash (restore first) · Folder / Blocked");
  expect(app.layout("text:Trash (restore first) · Folder / Blocked")!.height > 0).toBe(true);
  await app.rightClick("text:Team");
  expect(app.enabled("label:Refresh")).toBe(false);
});

for (const all of [true, false]) {
  test("refresh skips isolated subscriptions and reports them, all: " + all, async () => {
    const { app, requests } = await loggedIn(false, false, {
      remote: { ca_removed: true },
      extra: [{ id: "3", title: "Working", type: "remote", on: false }],
    });
    if (all) {
      await app.press("label:Details");
      await app.press("label:Refresh all");
    } else {
      await app.press("text:Working");
      await app.keyboard.down("ctrl");
      await app.press("text:Team");
      await app.keyboard.up("ctrl");
      await app.rightClick("text:Team");
      await app.press("Refresh");
    }
    await app.waitFor("Skipped due to invalid CA · 1 · Team");
    expect(requests.length).toBe(2);
    expect(requests[1]).toMatchObject({ action: "refresh", id: "3" });
  });
}
test("legacy domain details show the normalized name and DNS failure without a domains array", async () => {
  const { app } = await loggedIn(false, false, { legacyDomain: true });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("legacy.test · Failed");
  await app.waitFor("DNS service returned HTTP 503.");
});

for (const [url, domains, expected] of [
  ["old.test", [], []],
  ["example.org:443/path", undefined, ["example.org"]],
  ["https://bücher.de/path", undefined, ["xn--bcher-kva.de"]],
] as const) {
  test("editing preserves the DNS target for " + url, async () => {
    const { app, requests } = await loggedIn(false, false, {
      imported: true,
      remote: {
        source: "domain",
        url,
        domains: domains ? [...domains] : undefined,
      },
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.waitFor("Save profile");
    await app.press("Save profile");
    await app.waitFor("Saved");
    expect(requests[1]).toMatchObject({
      action: "update",
      domains: expected,
      url: expected[0] ?? "",
    });
  });
}

for (const url of [
  "https://example.test:bad/path",
  "https://first.test/ https://second.test",
  "https://first.test\\@second.test/path",
  "file://first.test/path",
]) {
  test("invalid DNS input stays editable: " + url, async () => {
    const { app, requests } = await loggedIn(false, false, {
      imported: true,
      remote: { source: "domain", url },
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.waitFor("Save profile");
    await app.press("Save profile");
    await app.waitFor("Line 1 is not a valid domain: " + url);
    await app.waitFor("text:" + url);
    expect(requests.length).toBe(1);
  });
}
test("private keys stay out of remote profile requests", async () => {
  const { app, requests } = await loggedIn();
  await app.rightClick("text:Team");
  await app.press("text:Edit");
  await app.type("text:Custom CA certificate (PEM, optional)", "-----BEGIN PRIVATE KEY-----");
  await app.press("Save profile");
  await app.waitFor("Enter PEM-encoded public certificates only, without private keys.");
  expect(requests.length).toBe(1);
  expect(app.shows("Save profile")).toBe(true);
});
for (const backToUrl of [false, true]) {
  test(
    backToUrl
      ? "temporary DNS selection keeps URL certificate settings"
      : "saving as DNS drops URL certificate settings",
    async () => {
      const { app, requests } = await loggedIn(false, false, {
        imported: true,
        remote: {
          source: "url",
          url: "https://old.test",
          custom_ca_pem: "old",
          ignore_certificate_errors: true,
        },
      });
      await app.rightClick("text:Team");
      await app.press("text:Edit");
      await app.press("DNS lookup");
      if (backToUrl) await app.press("Subscription URL");
      else await app.type("text:One domain or URL per line, up to 100", "new.test");
      await app.press("Save profile");
      await app.waitFor("Saved");
      expect(requests[1]).toMatchObject({
        source: backToUrl ? "url" : "domain",
        url: backToUrl ? "https://old.test" : "new.test",
        custom_ca_pem: backToUrl ? "old" : "",
        ignore_certificate_errors: backToUrl,
      });
    },
  );
}

test("DNS batch reports all bad lines, duplicate and normalized counts", async () => {
  const { app, requests } = await loggedIn(false, false, {
    imported: true,
    remote: { source: "domain", domains: [] },
  });
  await app.rightClick("text:Team");
  await app.press("text:Edit");
  await app.type(
    "text:One domain or URL per line, up to 100",
    "First.test\nbad name\n\nfirst.test\nfile://bad.test\nhttps://new.test/path",
  );
  await app.press("Save profile");
  await app.waitFor("Line 2 is not a valid domain: bad name");
  await app.waitFor("Line 5 is not a valid domain: file://bad.test");
  await app.waitFor("1 duplicates merged");
  await app.waitFor("2 entries normalized");
  expect(requests.length).toBe(1);
});

test("DNS batch accepts 100 unique names plus duplicates and updates the compatibility URL", async () => {
  const domains = Array.from({ length: 100 }, (_, i) => "host" + i + ".test");
  const { app, requests } = await loggedIn(false, false, {
    imported: true,
    remote: {
      source: "domain",
      url: "old.test",
      domains: [...domains, "HOST0.TEST"],
    },
  });
  await app.rightClick("text:Team");
  await app.press("text:Edit");
  await app.press("Save profile");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "update",
    domains,
    url: "host0.test",
  });
});

test("DNS batch limit counts unique names", async () => {
  const domains = Array.from({ length: 101 }, (_, i) => "host" + i + ".test");
  const { app, requests } = await loggedIn(false, false, {
    imported: true,
    remote: { source: "domain", domains },
  });
  await app.rightClick("text:Team");
  await app.press("text:Edit");
  await app.press("Save profile");
  await app.waitFor("At most 100 unique domains are allowed. Remove some domains before saving.");
  expect(requests.length).toBe(1);
});

test("DNS targets normalize and deduplicate supported forms", () => {
  const domains = [
    " FIRST.test ",
    "first.test",
    "example.org.",
    "example.org/path",
    "example.org:443/path",
    "https://example.org./path",
    "ftp://example.org/file",
    "ws://example.org/path",
    "wss://example.org",
    "http://user:pass@example.org:8080/a/b",
  ];
  expect(
    domainNames({
      source: "domain",
      domains,
      type: "remote",
      id: "1",
      title: "DNS",
      on: false,
    }),
  ).toEqual(["first.test", "example.org"]);
});
test("DNS details show the first normalized cache record only once", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      domains: [" BÜCHER.de ", "xn--bcher-kva.de"],
      domain_results: [
        { domain: "BÜCHER.de", status: "resolved", ips: ["192.0.2.1"] },
        { domain: "xn--bcher-kva.de", status: "resolved", ips: ["192.0.2.2"] },
      ],
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("192.0.2.1");
  expect(app.texts().filter((t) => t === "192.0.2.1").length).toBe(1);
  expect(app.texts().includes("192.0.2.2")).toBe(false);
});

test("legacy DNS details display the migrated address as cached", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      url: "old.test",
      domain_results: [{ domain: "old.test", status: "stale", ips: ["192.0.2.5"] }],
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("old.test · Using cached addresses");
  await app.waitFor("192.0.2.5");
  await app.press("label:Settings and backups");
  await app.press("label:Language");
  await app.keyboard.press("End");
  await app.keyboard.press("Enter");
  await app.press("label:返回");
  await app.waitFor("old.test · 沿用缓存");
});

test("stale DNS addresses with a failed attempt include the reason", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      domains: ["cached.test"],
      domain_results: [
        { domain: "cached.test", status: "stale", ips: ["192.0.2.1"], error: "dns_timeout" },
      ],
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("cached.test · Lookup failed, using cached addresses");
  await app.waitFor("192.0.2.1 · DNS query timed out. Please retry.");
});

test("DNS details match mixed case and whitespace on both sides", async () => {
  const { app } = await loggedIn(false, false, {
    remote: {
      source: "domain",
      domains: ["  Legacy.Test "],
      domain_results: [
        {
          domain: " legacy.TEST ",
          status: "failed",
          ips: [],
          error: "dns_status",
          error_status: 3,
        },
      ],
    },
  });
  await app.press("text:Team");
  await app.press("label:Details");
  await app.waitFor("legacy.test · Failed");
  await app.waitFor("DNS server returned status 3.");
});

for (const url of [
  " file:///tmp/rules",
  "file:///tmp/rules ",
  "file:///C:/Folder /rules",
  "FILE:///tmp/My Rules",
  "file:///tmp/rules%20",
  "file:///tmp/规则",
  "file:///tmp/规则\u3000A",
  "file:///tmp/规则\u3000",
]) {
  test("renaming a file subscription preserves its target " + JSON.stringify(url), async () => {
    const { app, requests } = await loggedIn(false, false, {
      imported: true,
      remote: { source: "url", url },
    });
    await app.rightClick("text:Team");
    await app.press("text:Edit");
    await app.type("text:Team", "Renamed");
    await app.press("Save profile");
    if (url.includes(" ")) {
      const error = "Invalid or ambiguous file URL. Rename the file or correct the URL.";
      await app.waitFor(url.includes("My Rules") ? error + " · ␠ → %20" : error);
      expect(app.shows("Save profile")).toBe(true);
      expect(requests.length).toBe(1);
    } else {
      await app.waitFor("Saved");
      expect(requests[1]).toMatchObject({ action: "update", url });
    }
  });
}

test("editing an imported remote does not send refresh", async () => {
  const { app, requests } = await loggedIn(false, false, { imported: true });
  await app.rightClick("text:Team");
  await app.press("text:Edit");
  await app.waitFor("Save profile");
  await app.press("Save profile");
  await app.waitFor("Saved");
  expect(requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ action: "update", id: "2" });
});
test("history recording is independent of unapplied retention settings", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:History");
  await app.press("label:Record history");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ action: "recording", disabled: true });
  expect("limit" in (requests[1] as object)).toBe(false);
});
test("retention confirmation keeps the requested limit across edits during a conflict", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    conflict: true,
    hold: (action) => (action === "recording" ? gate.waiting : undefined),
  });
  await app.press("label:History");
  await app.type("id:history-limit", " ");
  await app.keyboard.press("mod+a");
  await app.type("id:history-limit", "2");
  try {
    await app.press("Save limit");
    await app.waitUntil(() => requests.length === 2);
    await app.type("id:history-limit", " ");
    await app.keyboard.press("mod+a");
    await app.type("id:history-limit", "1");
    await app.waitFor("text:1");
  } finally {
    gate.release();
  }
  await app.waitUntil(() => app.texts().some((text) => text.includes("Trim history · Delete 1?")));
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  await app.waitFor("text:1");
  expect(requests[3]).toMatchObject({
    action: "recording",
    rev: 3,
    limit: 2,
    confirm: true,
    trimCount: 1,
  });
});
test("retention conflict asks again with the current removal count", async () => {
  const { app, requests } = await loggedIn(false, false, { conflict: true });
  await app.press("label:History");
  await app.press("Save limit");
  await app.waitFor("Save limit 1\nTrim history · Delete 1?");
  await app.press("label:Confirm");
  await app.waitUntil(() => app.texts().some((text) => text.includes("Trim history · Delete 2?")));
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  expect(requests[3]).toMatchObject({
    action: "recording",
    rev: 3,
    limit: 1,
    confirm: true,
  });
});
test("links retain IPv6 and balanced parentheses", () => {
  expect(
    commentLinks("# https://example.com，https://example.org。结束").map((l) => l.url),
  ).toEqual(["https://example.com", "https://example.org"]);
  expect(
    commentLinks("# http://[::1] (https://example.test/wiki/Foo_(bar)).").map((l) => l.url),
  ).toEqual(["http://[::1]", "https://example.test/wiki/Foo_(bar)"]);
});
test("search index yields, locates distant matches and handles empty regex matches", () => {
  const rows = flatten([{ type: "local", title: "A", id: "a", on: false }]);
  const scan = searchIndex(rows, { a: "x\n".repeat(5000) }, /(?=x)/g);
  expect(scan.next().done).toBe(false);
  let result = scan.next();
  while (!result.done) result = scan.next();
  expect(result.value.hits.length).toBe(5000);
  expect(result.value.hits.at(4876).anchor).toEqual({ line: 4876, column: 0 });
});
test("leaving search remembers query and flags without opening a hit", async () => {
  const { app } = await loggedIn(false, false, {
    storage: { queries: '["old"]' },
  });
  await app.press("label:Find and replace");
  await app.waitFor("label:old");
  await app.press("label:Regex");
  await app.press("label:Match case");
  await app.type("text:Search all saved sources", "DEV");
  await app.press("label:Back");
  await app.waitUntil(() => JSON.parse(app.storage()["queries:one"])[0].value === "DEV");
  expect(JSON.parse(app.storage()["queries:one"])).toEqual([
    { value: "DEV", regex: true, caseSensitive: false },
    { value: "old", regex: false, caseSensitive: true },
  ]);
  expect(JSON.parse(app.storage().searchOptions)).toEqual({
    regex: true,
    caseSensitive: false,
  });
});

test("global results mount only nearby rows for a dense file", async () => {
  const { app } = await loggedIn(false, false, {
    content: "example.test\n".repeat(12000),
  });
  await app.press("label:Find and replace");
  await app.type("text:Search all saved sources", "example");
  await app.waitFor("Found 12000 matches");
  await app.waitFor("Dev · 1:1");
  expect(app.texts().filter((s) => s.startsWith("Dev · ")).length < 100).toBe(true);
});
function testBackup(text: string) {
  return {
    format: "switchhosts-backup",
    version: [5, 0, 0, 0],
    schemaVersion: 1,
    manifest: {
      format: "switchhosts-data",
      schemaVersion: 1,
      root: [
        { id: "d", type: "local", title: "Dependency" },
        { id: "g", type: "group", title: "Dependent", include: ["d"] },
        { id: "u", type: "local", title: "Unrelated" },
      ],
    },
    entries: { d: text, u: "::1 b" },
  };
}

test("preview matches an empty entry but not its group", async () => {
  const { app } = await loggedIn(false, false, { content: "" });
  await app.keyboard.press("mod+,");
  await app.type("id:backup-json", JSON.stringify(testBackup("")));
  await app.press("label:Preview import");
  await app.waitFor("label:Dependency");
  expect(app.texts().filter((text) => text === "Same content").length).toBe(1);
});

for (const [action, edit] of [
  ["Fetch backup", "none"],
  ["Fetch backup", "url"],
  ["Fetch backup", "json"],
  ["Export", "json"],
]) {
  test("late backup response: " + action + ", changed field " + edit, async () => {
    const { app, requests } = await loggedIn(false, false, { delay: 350 });
    const original = testBackup("::1 original");
    const pasted = testBackup("::1 pasted");
    await app.keyboard.press("mod+,");
    if (edit !== "json") await app.type("id:backup-json", JSON.stringify(original));
    await app.type("id:backup-url", "https://example.test/remote.json");
    await app.press("label:" + action);
    await app.waitUntil(() => requests.length === 2);
    if (edit === "url") await app.type("id:backup-url", "?new");
    if (edit === "json") await app.type("id:backup-json", JSON.stringify(pasted));
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
    await app.press("label:Preview import");
    await app.waitFor("label:Dependency");
    const expected =
      edit === "json" ? pasted : edit === "url" ? original : testBackup("::1 fetched");
    expect(requests[2]).toMatchObject({
      action: "preview",
      backup: expected,
    });
    await app.press("label:Merge import");
    await app.waitUntil(() => requests.length === 4);
    expect(requests[3]).toMatchObject({
      action: "import",
      backup: expected,
      folder: edit === "none" ? "remote" : "import",
    });
  });
}

for (const replace of [false, true]) {
  test(
    "editing the backup invalidates an in-flight preview for " + (replace ? "replace" : "merge"),
    async () => {
      const { app, requests } = await loggedIn(false, false, { delay: 500 });
      const original = testBackup("::1 a");
      const changed = {
        ...original,
        entries: { d: "::1 different", u: "::1 b" },
      };
      await app.keyboard.press("mod+,");
      await app.type("id:backup-json", JSON.stringify(original));
      await app.press("label:Preview import");
      await app.waitUntil(() => requests.length === 2);
      await app.type("id:backup-json", " ");
      await app.keyboard.press("mod+a");
      await app.type("id:backup-json", JSON.stringify(changed));
      await app.waitFor("Backup input changed. Preview again.");
      expect(app.texts().includes("Merge import")).toBe(false);
      await app.press("label:Preview import");
      await app.waitFor("label:Dependency");
      if (replace) {
        await app.press("label:Replace all profiles");
        await app.press("label:Replace with import");
        await app.press("label:Confirm");
      } else await app.press("label:Merge import");
      await app.waitUntil(() => requests.length === 4);
      expect(requests[1]).toMatchObject({
        action: "preview",
        backup: original,
      });
      expect(requests[2]).toMatchObject({ action: "preview", backup: changed });
      expect(requests[3]).toMatchObject({
        action: "import",
        backup: changed,
        replace,
      });
    },
  );
}

test("import requires opt-in for the exact missing group members shown", async () => {
  const { app, requests } = await loggedIn(false, false, {
    missing: [["g", "gone"]],
  });
  await app.keyboard.press("mod+,");
  await app.type("text:Paste backup JSON", "{}");
  await app.press("label:Preview import");
  await app.waitFor("Dependent · g → gone");
  expect(requests.length).toBe(2);
  await app.press("label:Skip missing group members");
  await app.press("label:Merge import");
  await app.waitFor("Saved");
  expect(requests[2]).toMatchObject({
    action: "import",
    skipMissing: [["g", "gone"]],
  });
});

test("preview defaults to a new folder and explains removed groups", async () => {
  const { app, requests } = await loggedIn();
  await app.keyboard.press("mod+,");
  await app.type("text:Paste backup JSON", "{}");
  await app.press("label:Preview import");
  await app.waitFor("label:Dependency");
  await app.press("label:Clear selection");
  await app.waitFor("Select profiles to import");
  await app.press("label:Select all");
  await app.press("label:Dependency >> nth=0");
  await app.waitFor("Dependent groups were also deselected.");
  await app.press("label:Merge import");
  await app.waitFor("Saved");
  expect(requests[2]).toMatchObject({
    action: "import",
    selection: ["u"],
    folder: "import",
  });
});

for (const [code, message] of [
  ["no access: pkexec denied", "No permission to write to the Hosts file."],
  ["subscription_too_large", "Subscription exceeds 32 MiB"],
  ["destination_exists", "The destination already contains data"],
]) {
  test("localizes service error " + code, async () => {
    const { app } = await loggedIn(false, false, { errorCode: code });
    await app.rightClick("text:Team");
    await app.press("text:Refresh");
    await app.waitFor(message);
  });
}

for (const transition of ["reconnect", "switch"]) {
  test("backup and URL cleared after " + transition, async () => {
    let scope = "one";
    const { app, requests } = await loggedIn(false, false, {
      scope: () => scope,
    });
    await app.keyboard.press("mod+,");
    await app.press("label:Refresh on startup");
    await app.type("id:backup-url", "https://private.test/data");
    await app.press("label:Export");
    await app.waitUntil(() => requests.length === 2);
    await app.press("label:Preview import");
    await app.waitFor("label:Dependency");
    await app.press("label:Settings and backups");
    if (transition === "reconnect") {
      await app.press("label:Disconnect");
      await app.type("text:Access code", "fixture");
      await app.press("Connect to local service");
      await app.waitFor("label:Dev");
      await app.keyboard.press("mod+,");
    } else {
      scope = "two";
      await app.press("label:Sync");
      await app.waitFor("Success");
    }
    expect(app.shows("label:Restore my edits")).toBe(false);
    await app.waitFor("text:Backup URL");
    await app.waitFor("text:Paste backup JSON");
    expect(app.accessibility("label:Preview import")?.disabled).toBe(true);
    expect(app.accessibility("label:Fetch backup")?.disabled).toBe(true);
    expect(requests.length).toBe(4);
    expect(app.shows("label:Dependency")).toBe(false);
  });
}
test("legacy draft recovery is explicit and leaves the original intact", async () => {
  const k = "draft:sandbox.hosts:1";
  const raw = JSON.stringify({
    id: "1",
    base: "::1 dev.test",
    text: "::1 recovered",
  });
  const { app } = await loggedIn(false, false, { storage: { [k]: raw } });
  await app.press("label:Settings and backups");
  await app.press("label:Restore");
  await app.press("label:Confirm");
  await app.waitFor("text:::1 recovered");
  expect(app.storage()[k]).toBe(raw);
  expect(JSON.parse(app.storage()[draftStorageKey("one", "1")])).toEqual(JSON.parse(raw));
});
test("restart after a lost acknowledgement rebases only onto the submitted content", async () => {
  const k = draftStorageKey("one", "1");
  const { app, requests } = await loggedIn(false, false, {
    content: "B",
    storage: {
      [k]: JSON.stringify({ id: "1", base: "A", text: "C", pending: "B" }),
    },
  });
  await app.press("text:Dev");
  await app.waitFor("text:C");
  await app.press("label:Pending");
  await app.waitUntil(() => requests.length === 2);
  expect(requests[1]).toMatchObject({
    action: "save",
    drafts: [{ id: "1", base: "B", text: "C" }],
  });
});
test("unopened persisted draft prevents global replace", async () => {
  const k = draftStorageKey("one", "1");
  const { app, requests } = await loggedIn(false, false, {
    storage: {
      [k]: JSON.stringify({ id: "1", base: "::1 dev.test", text: "C" }),
    },
  });
  await app.press("label:Find and replace");
  await app.type("text:Search all saved sources", "dev");
  await app.waitFor("Found 1 matches");
  await app.press("label:Replace");
  await app.press("label:Confirm");
  await app.waitFor("Apply or discard the draft first · Dev");
  expect(requests.length).toBe(1);
});
test("search records completed queries in place and skips invalid regex", async () => {
  const { app } = await loggedIn();
  await app.press("label:Find and replace");
  await app.press("label:Regex");
  await app.type("text:Search all saved sources", "D");
  await app.waitUntil(() => !!app.storage()["queries:one"]);
  await app.type("id:global-search", "E");
  await app.waitUntil(() => JSON.parse(app.storage()["queries:one"]).length === 2);
  await app.type("id:global-search", "[");
  await app.press("label:Back");
  expect(JSON.parse(app.storage()["queries:one"]).length).toBe(2);
});

test("previewing trash does not submit a draft and restoring reloads it", async () => {
  const { app, requests } = await loggedIn(false, false, {
    storage: {
      [draftStorageKey("one", "1")]: JSON.stringify({
        id: "1",
        base: "::1 dev.test",
        text: "::1 edited",
      }),
    },
  });
  await app.press("text:Dev");
  await app.waitFor("text:::1 edited");
  await app.rightClick("text:Dev >> nth=1");
  await app.press("Move to trash");
  await app.waitFor("Saved");
  await app.press("label:Trash");
  await app.press("text:Dev");
  await app.waitFor("text:::1 dev.test");
  expect(app.texts().includes("Pending")).toBe(false);
  await app.press("label:Restore");
  await app.waitFor("text:::1 edited");
  await app.waitFor("label:Pending");
  expect(requests.length).toBe(3);
});

test("restoring an unopened profile from trash loads its persisted draft", async () => {
  const { app } = await loggedIn(false, false, {
    deleted: true,
    storage: {
      [draftStorageKey("one", "1")]: JSON.stringify({
        id: "1",
        base: "::1 dev.test",
        text: "::1 recovered",
      }),
    },
  });
  await app.press("label:Trash");
  await app.press("text:Dev");
  await app.waitFor("text:::1 dev.test");
  await app.press("label:Restore");
  await app.waitFor("text:::1 recovered");
  await app.waitFor("label:Pending");
});
test("recovery never rebases over an unrelated external edit", async () => {
  const k = draftStorageKey("one", "1");
  const raw = JSON.stringify({ id: "1", base: "A", text: "C", pending: "B" });
  const { app } = await loggedIn(false, false, {
    content: "external",
    storage: { [k]: raw },
  });
  await app.press("text:Dev");
  await app.waitFor("text:C");
  expect(app.storage()[k]).toBe(raw);
});

test("toggle captures unopened local drafts only from the active directory", async () => {
  const k = draftStorageKey("one", "1"),
    other = draftStorageKey("two", "1");
  const d = { id: "1", base: "::1 dev.test", text: "::1 changed" };
  const { app, requests } = await loggedIn(false, false, {
    storage: { [k]: JSON.stringify(d), [other]: "untouched" },
  });
  await app.press("label:Dev");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ action: "toggle", drafts: [d] });
  expect(app.storage()[k]).toBe(undefined);
  expect(app.storage()[other]).toBe("untouched");
});
test("unopened draft conflict prevents sending the toggle", async () => {
  const k = draftStorageKey("one", "1");
  const d = JSON.stringify({ id: "1", base: "old", text: "::1 changed" });
  const { app, requests } = await loggedIn(false, false, {
    storage: { [k]: d },
  });
  await app.press("label:Dev");
  await app.waitFor("Source changed. Draft retained. · Dev");
  expect(requests.length).toBe(1);
  expect(app.storage()[k]).toBe(d);
});

for (const state of ["inactive", "background"] as const) {
  test("leaving the app cancels pending blur saves: " + state, async () => {
    const { app, requests } = await loggedIn();
    await app.press("label:Search names or domains");
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    await app.setLifecycle(state);
    await app.type("text:Search names or domains", "d");
    await app.setLifecycle("active");
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    expect(requests.length).toBe(1);
    await app.waitFor("label:Pending");
  });
}
for (const background of [true, false]) {
  test("cancel blur during draft validation, background: " + background, async () => {
    const k = draftStorageKey("one", "1");
    const raw = JSON.stringify({
      id: "1",
      base: "A",
      pending: "B",
      text: "C",
    });
    const { app, requests } = await loggedIn(false, false, {
      content: "A",
      storage: { [k]: raw },
      syncDelay: 650,
    });
    await app.press("label:Search names or domains");
    await app.press("text:Dev");
    await app.press("text:C");
    await app.type("text:Search names or domains", "d");
    await app.waitUntil(() => requests.length === 2);
    expect(requests[1]).toMatchObject({ action: "state" });
    if (background) await app.setLifecycle("background");
    else await app.press("text:C");
    await new Promise<void>((resolve) => setTimeout(resolve, 750));
    expect(requests.length).toBe(2);
    expect(app.storage()[k]).toBe(raw);
    await app.waitFor("label:Pending");
  });
}
for (const cancel of [true, false]) {
  test("switch press combines the save unless cancelled: " + cancel, async () => {
    const { app, requests } = await loggedIn();
    await app.press("label:Search names or domains");
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    await app.touch([{ id: 1, actions: [{ type: "down", target: "label:Team" }] }]);
    await app.type("text:Search names or domains", "team");
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    if (cancel) {
      await app.touch([{ id: 1, actions: [{ type: "cancel" }] }]);
      await app.waitFor("Saved");
      expect(requests.length).toBe(2);
      expect(requests[1]).toMatchObject({
        action: "save",
        drafts: [{ id: "1", text: "# ::1 dev.test" }],
      });
      return;
    }
    await app.touch([{ id: 1, actions: [{ type: "up" }] }]);
    await app.press("label:Team");
    await app.waitFor("Saved");
    expect(requests.length).toBe(2);
    expect(requests[1]).toMatchObject({
      action: "toggle",
      id: "2",
      drafts: [{ id: "1", text: "# ::1 dev.test" }],
    });
  });
}
test("leaving the editor for the sidebar filter saves the draft", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:Search names or domains");
  await app.press("text:Dev");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("mod+/");
  await app.waitFor("label:Pending");
  await app.type("text:Search names or domains", "dev");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({
    action: "save",
    drafts: [{ id: "1", text: "# ::1 dev.test" }],
  });
});

test("global regex replacement keeps Unicode code points intact", async () => {
  const { app, requests } = await loggedIn(false, false, { content: "# 😀" });
  await app.press("label:Find and replace");
  await app.press("label:Regex");
  await app.type("id:global-search", ".");
  await app.type("text:Replace with", "X");
  await app.waitFor("Found 3 matches");
  await app.press("label:Replace all local matches");
  await app.press("label:Confirm");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ entries: { "1": "XXX" } });
  expect(JSON.parse(app.storage()["replacements:one"])).toEqual(["X"]);
});
test("previous and next stop at the boundaries and deletion selects the following result", async () => {
  const { app } = await loggedIn(false, false, { content: "a a a" });
  await app.press("label:Find and replace");
  await app.type("id:global-search", "a");
  await app.waitFor("Found 3 matches");
  await app.waitFor("1 / 3");
  await app.press("label:Next");
  await app.waitFor("2 / 3");
  await app.press("label:Next");
  await app.waitFor("3 / 3");
  await app.press("label:Previous");
  await app.waitFor("2 / 3");
  await app.press("label:Replace >> nth=1");
  await app.press("label:Confirm");
  await app.waitFor("2 / 2");
  expect(app.storage()["replacements:one"]).toBe(undefined);
});
test("only the current directory search and replacement history is visible", async () => {
  const { app } = await loggedIn(false, false, {
    storage: {
      "queries:one": JSON.stringify([{ value: "public.test", regex: false, caseSensitive: true }]),
      "queries:two": JSON.stringify([{ value: "private.test", regex: false, caseSensitive: true }]),
      "replacements:one": JSON.stringify(["updated.test", ""]),
      "replacements:two": JSON.stringify(["secret.test"]),
    },
  });
  await app.press("label:Find and replace");
  await app.waitFor("label:public.test");
  await app.waitFor("label:updated.test");
  expect(app.texts().includes("private.test")).toBe(false);
  expect(app.texts().includes("secret.test")).toBe(false);
  expect(app.texts().includes("∅")).toBe(false);
});
test("a search hit follows lines inserted before it in the restored draft", () => {
  const saved = "a\ndev.test";
  const hit = { index: 2, length: 3 };
  expect(draftMatch(saved, "pre\nmore\n" + saved, /dev/gu, hit)).toEqual({
    anchor: { line: 3, column: 0 },
    head: { line: 3, column: 3 },
  });
  expect(draftMatch(saved, "a\nother", /dev/gu, hit)).toBe(undefined);
});

for (const bad of ["{", JSON.stringify({ id: "3", text: "other draft", base: "different" })]) {
  test(
    "failed batch opens the blocking draft without dropping normal edits " + bad.length,
    async () => {
      const a = draftStorageKey("one", "1"),
        b = draftStorageKey("one", "3");
      const good = JSON.stringify({
        id: "1",
        text: "draft A",
        base: "::1 dev.test",
      });
      const { app, requests } = await loggedIn(false, false, {
        secondLocal: true,
        storage: { [a]: good, [b]: bad },
      });
      await app.press("text:Dev");
      await app.waitFor("text:draft A");
      await app.press("text:Other");
      await app.waitFor("label:Find · Other");
      expect(app.storage()[a]).toBe(good);
      expect(app.storage()[b]).toBe(bad);
      await app.press("label:Find · Other");
      await app.waitFor(bad === "{" ? "text:other saved" : "text:other draft");
      await app.press("label:Discard draft");
      await app.press("label:Confirm");
      await app.waitUntil(() => app.storage()[b] === undefined);
      await app.press("text:Dev");
      await app.waitFor("text:draft A");
      expect(app.storage()[a]).toBe(good);
      expect(requests.length).toBe(1);
    },
  );
}
for (const [shortcut, target] of [
  ["mod+f", "label:Previous"],
  ["mod+shift+f", "Search all saved sources"],
  ["mod+n", "New profile"],
  ["Control+s", "Saved"],
  ["mod+s", "Saved"],
]) {
  test("focused editor shortcut " + shortcut, async () => {
    const { app } = await loggedIn();
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    if (target === "Saved") {
      await app.keyboard.press("mod+/");
      await app.waitFor("label:Pending");
    }
    await app.keyboard.press(shortcut);
    await app.waitFor(target);
  });
}
for (const leave of [true, false]) {
  test("a second edit blurred while saving respects app visibility, left: " + leave, async () => {
    const first = responseGate();
    const { app, requests } = await loggedIn(false, false, {
      hold: (action, count) => (action === "save" && count === 2 ? first.waiting : undefined),
    });
    await app.press("label:Search names or domains");
    await app.press("text:Dev");
    await app.press("text:::1 dev.test");
    await app.keyboard.press("mod+/");
    await app.waitFor("label:Pending");
    await app.keyboard.press("mod+s");
    await app.waitUntil(() => requests.length === 2);
    await app.keyboard.press("mod+z");
    await app.type("text:Search names or domains", "dev");
    await app.touch([
      {
        id: 1,
        actions: [{ type: "down", target: "label:Dev" }, { type: "up" }],
      },
    ]);
    if (leave) await app.setLifecycle("background");
    expect(requests.length).toBe(2);
    first.release();
    if (leave) {
      await app.waitFor("Saved");
      await app.setLifecycle("active");
      await new Promise<void>((resolve) => setTimeout(resolve, 180));
      expect(requests.length).toBe(2);
      await app.waitFor("label:Pending");
      return;
    }
    await app.waitUntil(() => requests.length === 3);
    expect(requests[2]).toMatchObject({
      action: "save",
      drafts: [{ id: "1", base: "# ::1 dev.test", text: "::1 dev.test" }],
    });
  });
}
test("replacement conflict reloads results without retrying the write", async () => {
  const { app, requests } = await loggedIn(false, false, {
    replaceConflict: true,
  });
  await app.press("label:Find and replace");
  await app.type("id:global-search", "dev");
  await app.waitFor("Found 1 matches");
  await app.press("label:Replace");
  await app.press("label:Confirm");
  await app.waitFor("Found 2 matches");
  expect(requests[2]).toMatchObject({ action: "state" });
  expect(requests.length).toBe(3);
});
test("switching queries during a replacement keeps the first new hit", async () => {
  const { app, requests } = await loggedIn(false, false, {
    content: "ab ab a ab ab",
    delay: 450,
  });
  await app.press("label:Find and replace");
  await app.type("id:global-search", "a");
  await app.waitFor("Found 5 matches");
  await app.press("label:Replace >> nth=2");
  await app.press("label:Confirm");
  await app.waitUntil(() => requests.length === 2);
  expect(app.accessibility("label:Replace >> nth=0")?.disabled).toBe(true);
  expect(app.accessibility("label:Dev · 1:1")?.disabled).toBe(true);
  await app.type("id:global-search", "b");
  await app.waitFor("Saved");
  await app.waitFor("1 / 4");
});
test("stable namespace imports old scoped drafts and histories once", async () => {
  const old = draftStorageKey("before", "1"),
    active = draftStorageKey("one", "1");
  const raw = JSON.stringify({
    id: "1",
    base: "::1 dev.test",
    text: "recovered",
  });
  const { app } = await loggedIn(false, false, {
    previousScope: "before",
    storage: {
      [old]: raw,
      "queries:before": '["dev"]',
      "replacements:before": '["abc"]',
    },
  });
  expect(app.storage()[active]).toBe(raw);
  expect(app.storage()["queries:one"]).toBe('["dev"]');
  expect(app.storage()["replacements:one"]).toBe('["abc"]');
  await app.press("text:Dev");
  await app.waitFor("text:recovered");
});

test("search result divider restores and saves the dragged width", async () => {
  const { app } = await loggedIn(false, false, {
    storage: { paneWidths: "[268,232,176]" },
  });
  await app.press("label:Find and replace");
  await app.type("id:global-search", "dev");
  await app.waitFor("id:resize-results");
  expect(app.layout("id:result-name")!.width).toBe(176);

  await app.drag("id:resize-results", { x: 30, y: 0 });
  expect(app.storage().paneWidths).toBe("[268,232,206]");
  expect(app.layout("id:result-name")!.width).toBe(206);
});

test("mixed comment selection reverses each line independently", () => {
  const edits = lineEdits("  # 127.0.0.1 a.test\n127.0.0.1 b.test", [
    { anchor: { line: 0, column: 0 }, head: { line: 1, column: 9 } },
  ]);
  expect(edits.map((e) => [e.range.start.column, e.range.end.column, e.text])).toEqual([
    [2, 4, ""],
    [0, 0, "# "],
  ]);
});
test("repeated comment shortcuts advance a single caret", async () => {
  const { app } = await loggedIn(false, false, {
    content: "::1 a.test\n::1 b.test",
  });
  await app.press("text:Dev");
  await app.press("text:::1 a.test");
  await app.keyboard.press("mod+/");
  await app.waitFor("label:Pending");
  await app.keyboard.press("mod+/");
  const k = draftStorageKey("one", "1");
  await app.waitUntil(
    () => !!app.storage()[k] && JSON.parse(app.storage()[k]).text === "# ::1 a.test\n# ::1 b.test",
  );
});
test("Escape while saving cannot close a form that later fails", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, true, {
    hold: (action) => (action === "create" ? gate.waiting : undefined),
  });
  await app.press("label:New");
  await app.type("text:Name", "Keep this");
  await app.press("Save profile");
  await app.waitUntil(() => requests.length === 2);
  await app.keyboard.press("escape");
  gate.release();
  await app.waitFor("write failed");
  await app.waitFor("text:Keep this");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("Save profile"));
});
test("profile save locks the submitted name and reports that snapshot", async () => {
  const gate = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    hold: (action) => (action === "update" ? gate.waiting : undefined),
  });
  await app.rightClick("text:Dev");
  await app.press("text:Edit");
  await app.press("Save profile");
  await app.waitUntil(() => requests.length === 2);
  const error = await app.type("text:Dev", "Not submitted").then(() => "", String);
  expect(error).toContain("not editable");
  await app.press("label:Back");
  await app.waitFor("Save profile");
  expect(app.texts().includes("Not submitted")).toBe(false);
  gate.release();
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ action: "update", title: "Dev" });
  await app.press("label:Messages");
  expect(app.texts()).toContain("Edit profile · Dev");
});

test("profile form keeps input across navigation shortcuts", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:New");
  await app.type("text:Name", "Keep this");
  for (const combo of ["mod+,", "mod+shift+f", "mod+n"]) await app.keyboard.press(combo);
  await app.press("Save profile");
  expect(requests[1]).toMatchObject({ action: "create", title: "Keep this" });
});

function memoryStorage(
  records: Map<string, string>,
  check: (operation: "read" | "write", key: string) => void,
) {
  return {
    keys: async () => [...records.keys()],
    getItem: async (key: string) => {
      check("read", key);
      return records.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      check("write", key);
      records.set(key, value);
    },
    removeItem: async (key: string) => {
      records.delete(key);
    },
  };
}

test("conflict copy uses the visible edit, including empty edits, before shared storage", async () => {
  const shared = new Map([["draft", JSON.stringify({ text: "other tab text" })]]);
  const store = createDraftStore(memoryStorage(shared, () => {}));
  for (const text of ["# ::1 dev.test", ""]) {
    expect(await store.copyText("draft", { id: "1", base: "::1 dev.test", text })).toBe(text);
  }
  expect(await store.copyText("draft")).toBe("other tab text");
  shared.set("draft", "{damaged");
  expect(await store.copyText("draft")).toBe("{damaged");
});

test("rechecking a repaired draft keeps genuine local and server conflicts blocked", () => {
  const edit = { id: "1", text: "new", base: "old" };
  expect(draftConflicts(undefined, undefined, "old")).toBe(false);
  expect(draftConflicts(edit, undefined, "old")).toBe(true);
  expect(draftConflicts(edit, { ...edit, text: "other" }, "old")).toBe(true);
  expect(draftConflicts(undefined, edit, "other")).toBe(true);
  expect(draftConflicts(edit, { ...edit, pending: "new" }, "new")).toBe(false);
});

test("discard a damaged draft only if the inspected bytes still match", async () => {
  const memory = { id: "1", base: "saved", text: "edit" };
  const shared = new Map([["draft", "{bad"]]);
  const store = createDraftStore(memoryStorage(shared, () => {}));
  const broken = await store.get("draft");
  for (const newer of ["{other", JSON.stringify(memory)]) {
    shared.set("draft", newer);
    expect(await store.discard("draft", "1", memory, broken)).toBe(true);
    expect(shared.get("draft")).toBe(newer);
  }
  shared.set("draft", "{bad");
  expect(await store.discard("draft", "1", memory, broken)).toBe(false);
  expect(shared.has("draft")).toBe(false);
});

for (const fault of ["read", "write"])
  test("retry after a failed draft " + fault + " only replaces the observed revision", async () => {
    const initial = { id: "1", base: "saved", text: "v1" };
    const next = { ...initial, text: "v2" };
    for (const original of [undefined, initial]) {
      for (const otherTab of [false, true]) {
        const data = new Map<string, string>();
        if (original) data.set("draft", JSON.stringify(original));
        let fail = true;
        const store = createDraftStore(
          memoryStorage(data, (op) => {
            if (fail && op === fault) throw Error("storage unavailable");
          }),
        );
        const conflict = () => Error("draft conflict");
        const writing = store.save("draft", next, original, conflict).catch(String);
        await store.queued();
        expect(store.failed.has("draft")).toBe(true);
        expect(await writing).toContain("storage unavailable");
        expect(await store.save("draft", next, next, conflict).catch(String)).toContain(
          "storage unavailable",
        );
        fail = false;
        if (otherTab) data.set("draft", JSON.stringify({ ...initial, text: "other" }));
        const retry = await store.save("draft", next, next, conflict).catch(String);
        if (otherTab) expect(retry).toContain("draft conflict");
        expect(JSON.parse(data.get("draft")!).text).toBe(otherTab ? "other" : "v2");
      }
    }
  });

test("late history reads cannot activate a disconnected workspace", async () => {
  const started = responseGate(),
    resume = responseGate();
  const storage = memoryStorage(
    new Map([
      ["replacements:a", '["private"]'],
      ["replacements:b", '["current"]'],
    ]),
    () => {},
  );
  const workspace = createWorkspace(() => {}, {
    ...storage,
    async getItem(key) {
      if (key === "replacements:a") {
        started.release();
        await resume.waiting;
      }
      return storage.getItem(key);
    },
  });
  const old = workspace.activate({ draftScope: "a" });
  await started.waiting;
  workspace.invalidate();
  await workspace.activate({ draftScope: "b" });
  resume.release();
  await old;
  expect(workspace.ready()).toBe("b");
  expect(workspace.replacements()).toEqual(["current"]);
});

test("two workspaces merge simultaneous replacement and query history writes", async () => {
  const records = new Map<string, string>();
  const storage = memoryStorage(records, () => {});
  const a = createWorkspace(() => {}, storage),
    b = createWorkspace(() => {}, storage);
  for (const tab of [a, b]) await tab.activate({ draftScope: "one" });
  const first = { value: "first", regex: true, caseSensitive: false },
    second = { value: "second", regex: false, caseSensitive: true };
  await Promise.all([
    a.remember("first"),
    b.remember("second"),
    a.remember(first),
    b.remember(second),
  ]);
  expect(JSON.parse(records.get("replacements:one")!)).toEqual(["second", "first"]);
  expect(JSON.parse(records.get("queries:one")!)).toEqual([second, first]);
  await a.remember({ ...first, regex: false });
  expect(a.queries()).toEqual([{ ...first, regex: false }, second]);
  records.set("queries:one", "{broken");
  await b.remember(first);
  expect(records.get("queries:one")).toBe("{broken");
  expect(b.canRemember("queries")).toBe(false);
});

for (const kind of ["draft", "queries", "replacements"]) {
  test("delayed scope migration preserves newer " + kind, async () => {
    const key = (scope: string) =>
      kind === "draft" ? draftStorageKey(scope, "1") : kind + ":" + scope;
    const from = key("old"),
      to = key("current");
    const records = new Map([[from, '["old"]']]);
    const base = memoryStorage(records, () => {});
    const data = { draftScope: "current", previousDraftScope: "old" };
    const a = createWorkspace(() => {}, base);
    let paused = false;
    const b = createWorkspace(() => {}, {
      ...base,
      async getItem(k: string) {
        const value = await base.getItem(k);
        if (!paused && k === from) {
          paused = true;
          await a.activate(data);
          expect(records.get(to)).toBe('["old"]');
          await base.setItem(to, '["new"]');
        }
        return value;
      },
    });
    await b.activate(data);
    expect(paused).toBe(true);
    expect(b.failure()).toBe("");
    expect(records.get(to)).toBe('["new"]');
  });
}

test("directory switch publishes the new revision even if draft migration needs a retry", async () => {
  const from = draftStorageKey("old-b", "1"),
    to = draftStorageKey("b", "1");
  const records = new Map([
    [from, "B draft"],
    ["queries:old-b", '["B"]'],
    [draftStorageKey("a", "1"), "A draft"],
  ]);
  let full = true;
  let current = { draftScope: "a", rev: 1 };
  const workspace = createWorkspace<{
    draftScope: string;
    rev: number;
    previousDraftScope?: string;
  }>(
    (value) => {
      current = value;
    },
    memoryStorage(records, (op) => {
      if (op === "write" && full) throw Error("quota");
    }),
  );
  await workspace.activate(current);
  const target = { draftScope: "b", previousDraftScope: "old-b", rev: 2 };
  await workspace.activate(target);
  expect(current).toEqual(target);
  expect(workspace.ready()).toBe("");
  expect(workspace.failure()).toContain("quota");
  expect(records.get(from)).toBe("B draft");
  full = false;
  await workspace.activate({ ...target, rev: 3 });
  expect(workspace.ready()).toBe("b");
  expect(workspace.failure()).toBe("");
  expect(current.rev).toBe(3);
  expect(records.get(to)).toBe("B draft");
  expect(records.get("queries:b")).toBe('["B"]');
  expect(records.get(draftStorageKey("a", "1"))).toBe("A draft");
});
test("preferences cannot dismiss a profile being edited", async () => {
  const { app, requests } = await loggedIn();
  await app.rightClick("text:Dev");
  await app.press("text:Edit");
  await app.waitFor("Edit profile");
  await app.keyboard.press("mod+,");
  await app.press("Save profile");
  await app.waitFor("text:::1 dev.test");
  expect(requests[1]).toMatchObject({
    action: "update",
    id: "1",
    title: "Dev",
  });
});

for (const action of ["network", "update", "create"]) {
  test("late poll cannot advance the edit version of " + action, async () => {
    const resume = responseGate();
    let polling = false;
    const { app, requests } = await loggedIn(false, false, {
      poll: () => {
        polling = true;
      },
      hold: (kind) => (polling && kind === "state" ? resume.waiting : undefined),
    });
    await app.waitUntil(() => polling);
    if (action === "network") {
      await app.keyboard.press("mod+,");
      await app.press("label:Refresh on startup");
    } else if (action === "update") {
      await app.rightClick("text:Team");
      await app.press("text:Edit");
      await app.waitFor("Save profile");
    } else {
      await app.press("label:New");
      await app.type("text:Name", "Fresh");
    }
    resume.release();
    await app.waitFor("text:Updated elsewhere");
    await app.press(action === "network" ? "Save network settings" : "Save profile");
    await app.waitFor("Data changed. Sync and retry.");
    expect(requests[1]).toMatchObject({ action, rev: 2, draftScope: "one" });
    if (action === "network") {
      expect(requests[1]).toMatchObject({
        proxy: "http://old.test",
        dns: "alidns",
        startup: true,
      });
      await app.press("label:Sync");
      await app.waitFor("Success");
      await app.waitFor("text:http://new.test");
      expect(requests.length).toBe(3);
      await app.press("label:Restore my edits");
      await app.press("Save network settings");
      await app.waitFor("Saved");
      expect(requests[3]).toMatchObject({
        action: "network",
        rev: 3,
        draftScope: "one",
        proxy: "http://new.test",
        dns: "google",
        startup: true,
      });
    }
    if (action === "update")
      expect(requests[1]).toMatchObject({
        id: "2",
        url: "https://example.test/hosts",
      });
  });
}
test("late poll clears the batch selection before a different snapshot can be deleted", async () => {
  let started = false;
  const resume = responseGate();
  const { app, requests } = await loggedIn(false, false, {
    poll: () => {
      started = true;
    },
    hold: (kind) => (started && kind === "state" ? resume.waiting : undefined),
  });
  await app.waitUntil(() => started);
  await app.press("label:History");
  await app.press("label:2026-12-27T01:02:03Z");
  await app.waitFor("label:Delete · 1");
  await app.type("id:history-limit", " ");
  await app.keyboard.press("mod+a");
  await app.type("id:history-limit", "5");
  resume.release();
  await app.waitFor("label:2026-12-28T01:02:03Z");
  expect(app.shows("label:Delete · 1")).toBe(false);
  await app.press("Save limit");
  await app.waitFor("Data changed. Sync and retry.");
  expect(requests.length).toBe(1);
  await app.press("label:Sync");
  await app.waitFor("Success");
  await app.waitFor("text:4");
  await app.press("label:Restore my edits");
  await app.press("Save limit");
  await app.waitFor("Saved");
  expect(requests[2]).toMatchObject({
    action: "recording",
    rev: 3,
    draftScope: "one",
    limit: 5,
  });
});

for (const name of ["queries", "replacements"]) {
  test("sync retries global " + name + " migration before publishing ready", async () => {
    const records = new Map([[name, '["legacy"]']]);
    let fail = true;
    const workspace = createWorkspace(
      () => {},
      memoryStorage(records, (op) => {
        if (op === "write" && fail) throw Error("quota");
      }),
    );
    const data = { draftScope: "current" };
    await workspace.activate(data);
    expect(workspace.failure()).toContain("quota");
    expect(workspace.ready()).toBe("");
    expect(records.get(name)).toBe('["legacy"]');
    fail = false;
    await workspace.activate(data);
    expect(workspace.ready()).toBe("current");
    expect(workspace.failure()).toBe("");
    expect(records.has(name)).toBe(false);
    expect(records.get(name + ":current")).toContain("legacy");
  });
}
test("comments precede indentation and remove all spacing after the marker", () => {
  const edits = lineEdits("  ::1 a\n  #    ::1 b\n  ", [
    { anchor: { line: 0, column: 0 }, head: { line: 2, column: 2 } },
  ]);
  expect(edits.map((e) => [e.range.start.column, e.range.end.column, e.text])).toEqual([
    [0, 0, "# "],
    [2, 7, ""],
  ]);
});

test("comment shortcut leaves a blank line caret in place", async () => {
  const { app } = await loggedIn(false, false, { content: "  \n::1 b.test" });
  await app.press("text:Dev");
  await app.press("text:::1 b.test");
  await app.keyboard.press("mod+Home");
  await app.keyboard.press("mod+/");
  await app.keyboard.press("Delete");
  const k = draftStorageKey("one", "1");
  await app.waitUntil(() => !!app.storage()[k]);
  expect(JSON.parse(app.storage()[k]).text).toBe(" \n::1 b.test");
});
test("comment shortcut places the final line caret at the end", async () => {
  const { app } = await loggedIn();
  await app.press("text:Dev");
  await app.press("text:::1 dev.test");
  await app.keyboard.press("Home");
  await app.keyboard.press("mod+/");
  await app.waitFor("label:Pending");
  await app.keyboard.press("Backspace");
  const k = draftStorageKey("one", "1");
  expect(JSON.parse(app.storage()[k]).text).toBe("# ::1 dev.tes");
});

test("broken search history does not block editing or overwrite the original", async () => {
  const { app } = await loggedIn(false, false, {
    storage: { "queries:one": "{bad" },
  });
  await app.press("label:Dev");
  await app.waitFor("Saved");
  await app.press("label:Find and replace");
  await app.type("text:Search all saved sources", "dev");
  await app.press("label:Back");
  expect(app.storage()["queries:one"]).toBe("{bad");
  await app.press("label:Reset damaged search history");
  await app.waitUntil(() => !app.storage()["queries:one"]);
  expect(Object.values(app.storage())).toContain("{bad");
});

for (const failKey of ["legacyHistoryScope", "replacements:a"]) {
  test("global history stays bound to A after a failed write to " + failKey, async () => {
    const records = new Map([
      ["queries", '["first"]'],
      ["replacements", '["private"]'],
    ]);
    let fail = true;
    const open = () =>
      createWorkspace(
        () => {},
        memoryStorage(records, (op, key) => {
          if (op === "write" && fail && key === failKey) throw Error("quota");
        }),
      );
    const a = open();
    await a.activate({ draftScope: "a" });
    expect(a.failure()).toContain("quota");
    for (const action of [
      "toggle",
      "apply",
      "save",
      "replace",
      "delete",
      "deleteMany",
      "move",
      "up",
      "down",
      "settings",
      "restore",
      "create",
      "update",
      "refresh",
      "restorePending",
      "unknown",
    ]) {
      expect(a.canRequest(action)).toBe(false);
    }
    expect(a.canRequest("state")).toBe(true);
    expect(a.canRequest("switchDirectory")).toBe(true);
    const firstWrite = failKey === "legacyHistoryScope";
    expect(records.has("queries:a")).toBe(!firstWrite);
    if (firstWrite) {
      expect(await a.persistHistoryOwner().catch(String)).toContain("quota");
      expect(records.get("queries")).toBe('["first"]');
    }
    fail = false;
    const b = firstWrite ? a : open();
    await b.activate({ draftScope: "b" });
    expect(b.ready()).toBe("b");
    expect(b.canRequest("delete")).toBe(true);
    expect(b.replacements()).toEqual([]);
    expect(b.queries()).toEqual([]);
    expect(records.has("replacements:b")).toBe(false);
    expect(records.get("replacements")).toBe('["private"]');
    expect(records.get("legacyHistoryScope")).toBe("a");
    const restarted = open();
    await restarted.activate({ draftScope: "a" });
    expect(restarted.replacements()).toEqual(["private"]);
    expect(restarted.queries()[0].value).toBe("first");
    expect(records.has("replacements")).toBe(false);
  });
}

test("failed backup leaves damaged replacement history intact and queries writable", async () => {
  const records = new Map([["replacements:a", "[null]"]]);
  const workspace = createWorkspace(
    () => {},
    memoryStorage(records, (op) => {
      if (op === "write") throw Error("quota");
    }),
  );
  await workspace.activate({ draftScope: "a" });
  expect(workspace.canRemember("queries")).toBe(true);
  expect(workspace.canRemember("replacements")).toBe(false);
  expect(await workspace.resetHistory().catch(String)).toContain("quota");
  expect(records.get("replacements:a")).toBe("[null]");
  expect(workspace.ready()).toBe("a");
});

for (const failKey of ["legacyHistoryScope", "queries", "replacements"]) {
  test("switch retries failed history ownership read of " + failKey, async () => {
    const records = new Map([["replacements", '["private"]']]);
    if (failKey !== "replacements") records.set("queries", '["original"]');
    let fail = true;
    const workspace = createWorkspace(
      () => {},
      memoryStorage(records, (op, key) => {
        if (op === "read" && fail && key === failKey) throw Error("read failed");
      }),
    );
    await workspace.activate({ draftScope: "a" });
    expect(workspace.failure()).toContain("read failed");
    expect(await workspace.persistHistoryOwner().catch(String)).toContain("read failed");
    fail = false;
    await workspace.persistHistoryOwner();
    await workspace.activate({ draftScope: "b" });
    expect(workspace.ready()).toBe("b");
    expect(workspace.replacements()).toEqual([]);
    expect(workspace.queries()).toEqual([]);
    expect(records.get("legacyHistoryScope")).toBe("a");
    expect(records.get("replacements")).toBe('["private"]');
    await workspace.activate({ draftScope: "a" });
    expect(workspace.replacements()).toEqual(["private"]);
  });
}
