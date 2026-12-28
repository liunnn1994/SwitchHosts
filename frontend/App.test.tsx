import { expect, open, test } from "nsh/test";
import { afterTrash, commentLinks, flatten, groupText, highlights, type Item } from "./hosts";

test("web requires an access code", async () => {
  const app = await open("./App.tsx", {
    platform: "web",
    locale: "zh-CN",
    width: 1050,
    height: 680,
  });
  await app.press("中文");
  await app.waitFor("连接本机服务");
  expect(app.texts()).toContain("SwitchHosts");
});
test("group previews resolve cycles and each leaf once, even in collapsed folders", () => {
  const tree: Item[] = [
    {
      type: "folder",
      id: "folder",
      title: "folder",
      on: false,
      children: [{ id: "a", type: "local", title: "A", on: false }],
    },
    { type: "group", id: "g", title: "G", on: true, include: ["a", "g", "a", "missing"] },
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
async function loggedIn(pending = false) {
  const requests: unknown[] = [];
  const app = await open("./App.tsx", {
    platform: "web",
    width: 1060,
    height: 700,
    locale: "en",
    network: {
      "POST http://127.0.0.1:*/api/login": () => ({ body: { token: "test" } }),
      "POST http://127.0.0.1:*/api": (req) => {
        const action = JSON.parse(req.body!);
        if (action.action !== "state" || action.rev === undefined) requests.push(action);
        const on = action.action === "toggle";
        return {
          body: {
            root: [
              { type: "local", id: "1", title: "Dev", on },
              { type: "remote", id: "2", title: "Team", url: "https://example.test/hosts", on: false },
            ],
            entries: { "1": "::1 dev.test" },
            rev: on ? 3 : 2,
            pending,
            pendingId: pending ? "journal-1" : null,
            system: "",
            path: "sandbox.hosts",
            history: [],
            trash: [],
            preview: "",
            commands: [],
            providers: {},
          },
        };
      },
    },
  });
  await app.press("EN");
  await app.waitFor("Connect to local service");
  await app.type("text:Access code", "fixture");
  await app.press("Connect to local service");
  await app.waitFor("label:Dev");
  return { app, requests };
}
test("web sends the requested switch state and revision", async () => {
  const { app, requests } = await loggedIn();
  await app.press("label:Dev");
  await app.waitFor("Saved");
  expect(requests[1]).toMatchObject({ action: "toggle", id: "1", on: true, rev: 2 });
});

test("toast and message history leave the workspace and form size unchanged", async () => {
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
  expect(!!fields).toBe(true);
  await app.press("Save profile");
  await app.waitFor("Enter a name");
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
  expect(requests[1]).toMatchObject({ action: "restorePending", rev: 2, pendingId: "journal-1" });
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
  expect(requests[1]).toMatchObject({ action: "update", id: "1", title: "Dev" });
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
  expect(afterTrash(rows, ["F", "C", "A"], "C")).toBe("system");
});

test("links require a hosts comment and exclude trailing punctuation", () => {
  expect(commentLinks("::1 host # (https://example.test/a#fragment).")).toEqual([
    { column: 12, url: "https://example.test/a#fragment" },
  ]);
  expect(commentLinks("::1 host ; https://outside.test/")).toEqual([]);
});
